use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs;
use std::io;
use std::net::Shutdown;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use anyhow::Result;
use serde_json::{Value, json};

use crate::frame::{read_frame, write_frame, write_to_browser};
use crate::ipc::{self, Listener, Stream, ct_eq, ensure_private_dir, instance_path, socket_path};
use crate::log::{log, now_ms};
use crate::proto::{Msg, PROTO};

pub fn is_host_argv(args: &[&OsStr]) -> bool {
    let [manifest, ext_id] = args else {
        return false;
    };
    let manifest = Path::new(manifest);
    manifest.is_absolute()
        && manifest.extension() == Some(OsStr::new("json"))
        && ext_id.to_str().is_some_and(is_extension_id)
}

pub fn is_extension_id(id: &str) -> bool {
    (id.starts_with('{') && id.ends_with('}') && id.len() > 2)
        || id
            .split_once('@')
            .is_some_and(|(a, b)| !a.is_empty() && !b.is_empty())
}

// Hex only: the extension keys objects by session, so names like __proto__ must never get through.
pub fn is_session(s: &str) -> bool {
    (1..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub const DISCONNECTED: &str = "browser disconnected; the action may or may not have run — check with read_page/screenshot before retrying";

enum Ev {
    Ext(Vec<u8>),
    ExtEnd(i32),
    #[cfg_attr(windows, allow(dead_code))]
    Signal,
    Authed(u64, String, Stream),
    Conn(u64, Vec<u8>),
    Gone(u64),
}

struct Live {
    sock: PathBuf,
    inst: PathBuf,
    welcome: Vec<u8>,
}

struct Router {
    tx: Sender<Ev>,
    out: Sender<(Vec<u8>, u64)>,
    dir: PathBuf,
    cid: u64,
    live: Option<Live>,
    conns: HashMap<u64, (String, Stream)>,
    pending: HashMap<String, u64>,
    ping_every: Duration,
    next_ping: Instant,
    nonce: u64,
    outstanding: bool,
    missed: u32,
}

pub fn run(ext_id: &str) -> i32 {
    let dir = ipc::runtime_dir();
    log(&format!(
        "host start ext={ext_id} runtime={}",
        dir.display()
    ));
    let (tx, rx) = mpsc::channel();
    #[cfg(unix)]
    {
        let sigs = block_term_signals();
        let t = tx.clone();
        std::thread::spawn(move || {
            let mut sig = 0;
            if unsafe { libc::sigwait(&sigs, &mut sig) } == 0 {
                let _ = t.send(Ev::Signal);
            }
        });
    }
    let t = tx.clone();
    std::thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        loop {
            match read_frame(&mut stdin) {
                Ok(Some(f)) => {
                    if t.send(Ev::Ext(f)).is_err() {
                        return;
                    }
                }
                Ok(None) => return drop(t.send(Ev::ExtEnd(0))),
                Err(e) => {
                    log(&format!("dropping link: {e}"));
                    return drop(t.send(Ev::ExtEnd(1)));
                }
            }
        }
    });
    // a browser that stops reading blocks this writer, never the router: pings keep running and end the host
    let (out, writes) = mpsc::channel::<(Vec<u8>, u64)>();
    std::thread::spawn(move || {
        for (payload, cid) in writes {
            if let Err(e) = write_to_browser(&mut io::stdout().lock(), &payload, cid) {
                log(&format!("write to browser failed: {e}"));
            }
        }
    });
    let ping_every = Duration::from_millis(
        std::env::var("GILLIE_PING_MS")
            .ok()
            .and_then(|v| v.parse().ok())
            .filter(|&ms| ms > 0)
            .unwrap_or(20_000),
    );
    let mut r = Router {
        tx,
        out,
        dir,
        cid: 0,
        live: None,
        conns: HashMap::new(),
        pending: HashMap::new(),
        ping_every,
        next_ping: Instant::now(),
        nonce: 0,
        outstanding: false,
        missed: 0,
    };
    let code = loop {
        let wait = if r.live.is_some() {
            r.next_ping.saturating_duration_since(Instant::now())
        } else {
            Duration::from_secs(3600)
        };
        let step = match rx.recv_timeout(wait) {
            Ok(ev) => r.handle(ev),
            Err(RecvTimeoutError::Timeout) if r.live.is_some() => r.tick(),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => Some(1),
        };
        if let Some(code) = step {
            break code;
        }
    };
    r.shutdown();
    log(&format!("host exit code={code}"));
    code
}

#[cfg(unix)]
fn block_term_signals() -> libc::sigset_t {
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        libc::sigaddset(&mut set, libc::SIGTERM);
        libc::sigaddset(&mut set, libc::SIGINT);
        libc::sigaddset(&mut set, libc::SIGHUP);
        libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
        set
    }
}

impl Router {
    fn handle(&mut self, ev: Ev) -> Option<i32> {
        match ev {
            Ev::Ext(f) => self.on_ext(&f),
            Ev::ExtEnd(code) => return Some(code),
            Ev::Signal => {
                log("terminated by signal");
                return Some(0);
            }
            Ev::Authed(id, session, s) => self.authed(id, session, s),
            Ev::Conn(id, f) => self.on_conn(id, &f),
            Ev::Gone(id) => self.drop_conn(id),
        }
        None
    }

    fn tick(&mut self) -> Option<i32> {
        if self.outstanding {
            self.missed += 1;
            if self.missed >= 2 {
                log("2 pings unanswered; exiting");
                return Some(1);
            }
        }
        self.nonce += 1;
        self.outstanding = true;
        self.next_ping = Instant::now() + self.ping_every;
        self.send_ext(&serde_json::to_vec(&Msg::Ping { nonce: self.nonce }).unwrap());
        None
    }

    fn send_ext(&mut self, payload: &[u8]) {
        self.cid += 1;
        let _ = self.out.send((payload.to_vec(), self.cid));
    }

    fn send_conn(&mut self, id: u64, payload: &[u8]) {
        let Some((_, s)) = self.conns.get(&id) else {
            return;
        };
        if let Err(e) = write_frame(&mut &*s, payload) {
            log(&format!("conn {id}: write failed: {e}"));
            self.drop_conn(id);
        }
    }

    fn on_ext(&mut self, f: &[u8]) {
        let Ok(v) = serde_json::from_slice::<Value>(f) else {
            return log(&format!("bad frame ({} B)", f.len()));
        };
        let ty = v["type"].as_str().unwrap_or("");
        if ty == "hello" {
            return self.hello(f);
        }
        if self.live.is_none() {
            return log(&format!("ignored {ty} frame ({} B) before hello", f.len()));
        }
        let id = v["id"].as_str().unwrap_or("");
        match ty {
            "result" => match self.pending.remove(id) {
                Some(c) => self.send_conn(c, f),
                None => log(&format!("late result {id} dropped")),
            },
            "progress" => match self.pending.get(id) {
                Some(&c) => self.send_conn(c, f),
                None => log(&format!("progress for unknown id {id} dropped")),
            },
            "event" => {
                let target = v["data"]["session"].as_str();
                let ids: Vec<u64> = self
                    .conns
                    .iter()
                    .filter(|(_, (s, _))| target.is_none_or(|t| t == s))
                    .map(|(&c, _)| c)
                    .collect();
                for c in ids {
                    self.send_conn(c, f);
                }
            }
            "pong" => {
                self.outstanding = false;
                self.missed = 0;
            }
            _ => log(&format!("ignored {ty} frame ({} B)", f.len())),
        }
    }

    fn hello(&mut self, f: &[u8]) {
        let msg = match serde_json::from_slice::<Msg>(f) {
            Ok(m) => m,
            Err(e) => return log(&format!("bad hello ({} B): {e}", f.len())),
        };
        let Msg::Hello {
            proto,
            instance_id,
            ext_version,
            tools_hash,
            label,
            flavor,
            browser,
            caps,
        } = msg
        else {
            return;
        };
        if proto != PROTO {
            return log(&format!(
                "hello refused: proto {proto}, host speaks {PROTO}"
            ));
        }
        if self.live.is_some() {
            return log("second hello ignored");
        }
        let pid = std::process::id();
        let welcome = serde_json::to_vec(&json!({
            "type": "welcome", "proto": PROTO, "instanceId": instance_id, "browser": browser,
            "caps": caps, "ext_version": ext_version, "tools_hash": tools_hash,
        }))
        .unwrap();
        let token = ipc::random_hex(16);
        let sock = socket_path(&self.dir, pid);
        let inst = instance_path(&self.dir, pid);
        let mut body = json!({
            "proto": PROTO, "pid": pid, "socket": sock, "token": token, "instanceId": instance_id,
            "browser": browser, "ext_version": ext_version, "tools_hash": tools_hash, "label": label,
            "flavor": flavor, "caps": caps, "started_at": now_ms(),
            // the browser that spawned this host: instanceId lives in the profile, so a copied profile repeats it
            "browser_pid": ipc::parent_pid(),
        });
        let listener = match self.listen(&sock, &inst, &mut body) {
            Ok(l) => l,
            Err(e) => {
                let _ = fs::remove_file(&sock);
                return log(&format!("hello not recorded: {e:#}"));
            }
        };
        let tx = self.tx.clone();
        std::thread::spawn(move || accept(listener, token, tx));
        log(&format!(
            "hello instanceId={instance_id} ext_version={ext_version} -> {}",
            inst.display()
        ));
        self.live = Some(Live {
            sock,
            inst,
            welcome,
        });
        self.next_ping = Instant::now() + self.ping_every;
        if let Some(tc) = test_config() {
            log("test_config sent");
            self.send_ext(&serde_json::to_vec(&tc).unwrap());
        }
    }

    fn listen(&self, sock: &Path, inst: &Path, body: &mut Value) -> Result<Listener> {
        ensure_private_dir(&self.dir)?;
        ipc::scan(std::slice::from_ref(&self.dir));
        let l = ipc::bind(sock, body)?;
        ipc::write_private_atomic(inst, &serde_json::to_vec(body)?)?;
        Ok(l)
    }

    fn authed(&mut self, id: u64, session: String, s: Stream) {
        let welcome = match &self.live {
            Some(l) => l.welcome.clone(),
            None => return,
        };
        if self.conns.values().any(|(x, _)| *x == session) {
            log(&format!("conn {id}: session {session} already connected"));
            let _ = write_frame(&mut &s, br#"{"type":"error","code":"session_in_use"}"#);
            let _ = s.shutdown(Shutdown::Both);
            return;
        }
        // A client that stops reading must not stall routing for every other session.
        let _ = s.set_write_timeout(Some(Duration::from_secs(10)));
        log(&format!("conn {id}: session {session} authenticated"));
        self.conns.insert(id, (session, s));
        self.send_conn(id, &welcome);
    }

    fn on_conn(&mut self, c: u64, f: &[u8]) {
        let Some((session, _)) = self.conns.get(&c) else {
            return;
        };
        let session = session.clone();
        let Ok(v) = serde_json::from_slice::<Value>(f) else {
            return log(&format!("conn {c}: bad frame ({} B)", f.len()));
        };
        let ty = v["type"].as_str().unwrap_or("");
        let id = v["id"].as_str().unwrap_or("");
        let owned = id
            .strip_prefix(&session)
            .is_some_and(|rest| rest.starts_with(':'));
        match ty {
            "call" if owned && v["session"].as_str() == Some(&session) => {
                self.pending.insert(id.to_string(), c);
                self.send_ext(f);
            }
            "call" => {
                log(&format!(
                    "conn {c}: call {id} refused: not session {session}"
                ));
                let r = json!({"type": "result", "id": id, "ok": false,
                    "error": {"code": "auth", "message": format!("call id {id:?} does not belong to session {session}")}});
                self.send_conn(c, &serde_json::to_vec(&r).unwrap());
            }
            "cancel" | "approval_answer" if owned => self.send_ext(f),
            _ => log(&format!("conn {c}: {ty} {id} dropped")),
        }
    }

    fn drop_conn(&mut self, c: u64) {
        let Some((session, s)) = self.conns.remove(&c) else {
            return;
        };
        let _ = s.shutdown(Shutdown::Both);
        self.pending.retain(|_, v| *v != c);
        log(&format!("conn {c}: session {session} ended"));
        self.send_ext(&serde_json::to_vec(&Msg::SessionEnd { session }).unwrap());
    }

    // Files go first so a client that reconnects on the synthetic result cannot pick this dying host again.
    fn shutdown(&mut self) {
        if let Some(l) = &self.live {
            let _ = fs::remove_file(&l.sock);
            let _ = fs::remove_file(&l.inst);
        }
        for (id, c) in std::mem::take(&mut self.pending) {
            let r = json!({"type": "result", "id": id, "ok": false,
                "error": {"code": "browser_disconnected", "message": DISCONNECTED}});
            if let Some((_, s)) = self.conns.get(&c) {
                let _ = write_frame(&mut &*s, &serde_json::to_vec(&r).unwrap());
            }
        }
        for (_, s) in self.conns.values() {
            let _ = s.shutdown(Shutdown::Both);
        }
    }
}

fn accept(listener: Listener, token: String, tx: Sender<Ev>) {
    for (n, s) in listener.incoming().enumerate() {
        let Ok(s) = s else { continue };
        let (token, tx) = (token.clone(), tx.clone());
        std::thread::spawn(move || conn(n as u64, s, &token, &tx));
    }
}

fn conn(id: u64, s: Stream, token: &str, tx: &Sender<Ev>) {
    if let Err(e) = ipc::admit(&s) {
        return log(&format!("conn {id}: refused {e}"));
    }
    let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
    let Ok(Some(f)) = read_frame(&mut &s) else {
        return log(&format!("conn {id}: no auth frame"));
    };
    let Ok(Msg::Auth {
        proto,
        token: t,
        session,
        ..
    }) = serde_json::from_slice(&f)
    else {
        return log(&format!("conn {id}: first frame is not auth"));
    };
    if !ct_eq(&t, token) {
        return log(&format!("conn {id}: wrong token"));
    }
    if proto != PROTO {
        let _ = write_frame(&mut &s, br#"{"type":"error","code":"proto_mismatch"}"#);
        return log(&format!("conn {id}: proto {proto} refused"));
    }
    if !is_session(&session) {
        return log(&format!("conn {id}: malformed session"));
    }
    let _ = s.set_read_timeout(None);
    let Ok(w) = s.try_clone() else { return };
    if tx.send(Ev::Authed(id, session, w)).is_err() {
        return;
    }
    loop {
        match read_frame(&mut &s) {
            Ok(Some(f)) => {
                if tx.send(Ev::Conn(id, f)).is_err() {
                    return;
                }
            }
            _ => return drop(tx.send(Ev::Gone(id))),
        }
    }
}

// The harness and both gates are unix-only, so the test hooks can never switch on in a Windows host.
#[cfg(not(unix))]
fn test_config() -> Option<Value> {
    None
}

// Both gates of ARCHITECTURE.md §7.8: a temp HOME and a private, secret-bearing file written by the harness.
#[cfg(unix)]
fn test_config() -> Option<Value> {
    let path = crate::log::env_path("GILLIE_TEST_CONFIG")?;
    match read_test_config(&path) {
        Ok(v) => Some(v),
        Err(e) => {
            log(&format!("test_config not sent: {e:#}"));
            None
        }
    }
}

#[cfg(unix)]
fn read_test_config(path: &Path) -> Result<Value> {
    use crate::ipc::uid;
    use crate::log::env_path;
    use anyhow::{Context, bail};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let secret = std::env::var("GILLIE_TEST_SECRET").context("GILLIE_TEST_SECRET unset")?;
    let home = env_path("HOME").context("HOME unset")?.canonicalize()?;
    let pw = passwd_home().context("no passwd entry")?;
    if pw.canonicalize().unwrap_or(pw) == home {
        bail!("HOME is the passwd home");
    }
    let f = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .with_context(|| format!("open {}", path.display()))?;
    let m = f.metadata()?;
    if !m.is_file() || m.uid() != uid() || m.mode() & 0o777 != 0o600 {
        bail!(
            "{} must be a regular 0600 file owned by uid {}",
            path.display(),
            uid()
        );
    }
    if !path.canonicalize()?.starts_with(&home) {
        bail!("{} is not under HOME", path.display());
    }
    let v: Value = serde_json::from_reader(f)?;
    let o = v.as_object().context("not an object")?;
    if let Some(k) = o.keys().find(|k| {
        ![
            "run_secret",
            "auto_approve",
            "approval_timeout_ms",
            "ax_probe",
        ]
        .contains(&k.as_str())
    }) {
        bail!("unknown key {k:?}");
    }
    let is_hex32 = |s: &str| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit());
    let run = o["run_secret"].as_str().unwrap_or("");
    if !is_hex32(&secret) || !ct_eq(run, &secret) {
        bail!("run_secret does not match");
    }
    let hosts = o
        .get("auto_approve")
        .and_then(Value::as_array)
        .context("auto_approve must be an array")?;
    if !hosts.iter().all(|h| {
        h.as_str().is_some_and(|h| {
            !h.is_empty()
                && h.len() <= 253
                && h.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        })
    }) {
        bail!("auto_approve holds a non-hostname");
    }
    let timeout = o
        .get("approval_timeout_ms")
        .and_then(Value::as_u64)
        .filter(|t| (1000..=120_000).contains(t))
        .context("approval_timeout_ms must be 1000..120000")?;
    let ax = o
        .get("ax_probe")
        .and_then(Value::as_bool)
        .context("ax_probe must be a boolean")?;
    Ok(
        json!({"type": "test_config", "auto_approve": hosts, "approval_timeout_ms": timeout, "ax_probe": ax}),
    )
}

#[cfg(unix)]
fn passwd_home() -> Option<PathBuf> {
    use std::ffi::CStr;
    let mut pw: libc::passwd = unsafe { std::mem::zeroed() };
    let mut buf = vec![0 as libc::c_char; 16384];
    let mut out = std::ptr::null_mut();
    let rc =
        unsafe { libc::getpwuid_r(ipc::uid(), &mut pw, buf.as_mut_ptr(), buf.len(), &mut out) };
    if rc != 0 || out.is_null() || pw.pw_dir.is_null() {
        return None;
    }
    let dir = unsafe { CStr::from_ptr(pw.pw_dir) };
    Some(PathBuf::from(
        <OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(dir.to_bytes()),
    ))
}

#[cfg(test)]
mod tests {
    #[test]
    fn session_ids_are_hex() {
        assert!(super::is_session("9f3a1c0b2e4d5a61"));
        for bad in [
            "",
            "__proto__",
            "constructor",
            "toString",
            "a-b",
            &"a".repeat(65),
        ] {
            assert!(!super::is_session(bad), "{bad}");
        }
    }
}
