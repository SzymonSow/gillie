// Shared by several test crates; each uses a subset.
#![allow(dead_code)]

use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::TempDir;

pub const BIN: &str = env!("CARGO_BIN_EXE_gillie");
pub const EXT_ID: &str = "gillie@test";
pub const T: Duration = Duration::from_secs(5);

// where the binary under isolated() keeps its runtime files: src/ipc.rs runtime_dir()
pub fn run_dir(root: &Path) -> PathBuf {
    root.join(if cfg!(target_os = "macos") {
        "tmp/gillie"
    } else {
        "run/gillie"
    })
}

// Never inherit the developer's HOME or runtime dirs: the binary must only ever see the temp root.
pub fn isolated(root: &Path) -> Command {
    isolated_bin(BIN, root)
}

pub fn isolated_bin(bin: impl AsRef<std::ffi::OsStr>, root: &Path) -> Command {
    for d in ["home", "run", "state", "tmp", "local"] {
        std::fs::create_dir_all(root.join(d)).unwrap();
    }
    std::fs::set_permissions(
        root.join("run"),
        std::os::unix::fs::PermissionsExt::from_mode(0o700),
    )
    .unwrap();
    let mut c = Command::new(bin);
    c.env_clear()
        .env("PATH", root.join("local"))
        .env("HOME", root.join("home"))
        .env("XDG_RUNTIME_DIR", root.join("run"))
        .env("XDG_STATE_HOME", root.join("state"))
        .env("TMPDIR", root.join("tmp"))
        .env("LOCALAPPDATA", root.join("local"));
    c
}

pub fn wait_timeout(child: &mut Child, limit: Duration) -> Option<ExitStatus> {
    let end = Instant::now() + limit;
    while Instant::now() < end {
        if let Some(s) = child.try_wait().unwrap() {
            return Some(s);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    None
}

pub fn wait_for(path: &Path, limit: Duration) -> bool {
    wait_until(limit, || path.exists())
}

pub fn wait_until(limit: Duration, mut f: impl FnMut() -> bool) -> bool {
    let end = Instant::now() + limit;
    while Instant::now() < end {
        if f() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    false
}

pub fn frame(msg: &Value) -> Vec<u8> {
    let body = serde_json::to_vec(msg).unwrap();
    let mut f = (body.len() as u32).to_ne_bytes().to_vec();
    f.extend(body);
    f
}

pub fn read_msg(r: &mut impl Read) -> Option<Value> {
    let mut hdr = [0u8; 4];
    r.read_exact(&mut hdr).ok()?;
    let mut body = vec![0; u32::from_ne_bytes(hdr) as usize];
    r.read_exact(&mut body).ok()?;
    Some(serde_json::from_slice(&body).unwrap_or_else(|_| json!({"__bad": body.len()})))
}

pub struct FakeExt {
    pub root: PathBuf,
    _tmp: Option<TempDir>,
    pub child: Child,
    stdin: Option<ChildStdin>,
    rx: Receiver<Value>,
    stalled: Arc<AtomicBool>,
}

impl FakeExt {
    pub fn spawn() -> Self {
        Self::spawn_in(tempfile::tempdir().unwrap())
    }

    pub fn spawn_in(root: TempDir) -> Self {
        let mut e = Self::spawn_cmd(isolated(root.path()), root.path());
        e._tmp = Some(root);
        e
    }

    pub fn spawn_at(root: &Path) -> Self {
        Self::spawn_cmd(isolated(root), root)
    }

    pub fn spawn_cmd(mut cmd: Command, root: &Path) -> Self {
        let manifest = root.join("gillie.json");
        let mut child = cmd
            .args([manifest.as_os_str(), EXT_ID.as_ref()])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take();
        let mut out = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        let stalled = Arc::new(AtomicBool::new(false));
        let stall = stalled.clone();
        std::thread::spawn(move || {
            while let Some(v) = read_msg(&mut out) {
                while stall.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(10));
                }
                if tx.send(v).is_err() {
                    return;
                }
            }
            let mut rest = Vec::new();
            let _ = out.read_to_end(&mut rest);
            if !rest.is_empty() {
                let _ = tx.send(json!({"__bad": rest.len()}));
            }
        });
        FakeExt {
            root: root.to_path_buf(),
            _tmp: None,
            child,
            stdin,
            rx,
            stalled,
        }
    }

    // a browser that stops reading the host's stdout (a wedged port): the pipe fills up
    pub fn stall(&self) {
        self.stalled.store(true, Ordering::Relaxed);
    }

    pub fn keep(mut self, root: TempDir) -> Self {
        self._tmp = Some(root);
        self
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn runtime_dir(&self) -> PathBuf {
        run_dir(&self.root)
    }

    pub fn instance_file(&self) -> PathBuf {
        self.runtime_dir().join(format!("{}.json", self.pid()))
    }

    pub fn socket(&self) -> PathBuf {
        self.runtime_dir().join(format!("{}.sock", self.pid()))
    }

    pub fn log_file(&self) -> PathBuf {
        // src/log.rs log_dir()
        self.root.join(if cfg!(target_os = "macos") {
            "home/Library/Logs/gillie/gillie.log"
        } else {
            "state/gillie/logs/gillie.log"
        })
    }

    pub fn log(&self) -> String {
        std::fs::read_to_string(self.log_file()).unwrap_or_default()
    }

    pub fn instance(&self) -> Value {
        serde_json::from_slice(&std::fs::read(self.instance_file()).unwrap()).unwrap()
    }

    pub fn send_raw(&mut self, bytes: &[u8]) {
        let w = self.stdin.as_mut().expect("stdin open");
        w.write_all(bytes).unwrap();
        w.flush().unwrap();
    }

    pub fn send(&mut self, msg: &Value) {
        self.send_raw(&frame(msg));
    }

    pub fn hello(&mut self, instance_id: &str, tools_hash: &str) {
        let mut h = hello(instance_id);
        h["tools_hash"] = json!(tools_hash);
        self.send(&h);
        assert!(wait_for(&self.instance_file(), T), "no instance file");
    }

    pub fn recv(&self, limit: Duration) -> Option<Value> {
        self.rx.recv_timeout(limit).ok()
    }

    // Answers pings on the way, like the real port does.
    pub fn recv_type(&mut self, ty: &str, limit: Duration) -> Option<Value> {
        let end = Instant::now() + limit;
        loop {
            let v = self.recv(end.saturating_duration_since(Instant::now()))?;
            if v["type"] == ty {
                return Some(v);
            }
            if v["type"] == "ping" {
                self.send(&json!({"type": "pong", "nonce": v["nonce"]}));
            }
        }
    }

    pub fn close_stdin(&mut self) {
        self.stdin = None;
    }

    pub fn kill(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    // Returns every frame the host wrote that the test did not consume.
    pub fn finish(&mut self) -> (ExitStatus, Vec<Value>, String) {
        self.close_stdin();
        let status = wait_timeout(&mut self.child, T).expect("host exits after stdin EOF");
        let mut frames = Vec::new();
        while let Ok(v) = self.rx.recv_timeout(Duration::from_millis(200)) {
            frames.push(v);
        }
        let mut err = String::new();
        if let Some(mut e) = self.child.stderr.take() {
            e.read_to_string(&mut err).unwrap();
        }
        (status, frames, err)
    }
}

impl Drop for FakeExt {
    fn drop(&mut self) {
        self.kill();
    }
}

pub fn hello(instance_id: &str) -> Value {
    json!({
        "type": "hello", "proto": 1, "ext_version": "0.1.0", "tools_hash": "abc",
        "instanceId": instance_id, "label": "default-release", "flavor": "dev",
        "browser": {"name": "FireDragon", "version": "13.14", "gecko": "161.0"},
        "caps": {"documentIds": true, "installType": "development"},
    })
}

pub struct Client {
    pub s: UnixStream,
}

impl Client {
    pub fn connect(ext: &FakeExt) -> Client {
        let s = UnixStream::connect(ext.socket()).unwrap();
        s.set_read_timeout(Some(T)).unwrap();
        Client { s }
    }

    pub fn auth(ext: &FakeExt, session: &str) -> (Client, Value) {
        let mut c = Client::connect(ext);
        let token = ext.instance()["token"].as_str().unwrap().to_string();
        c.send(&json!({"type": "auth", "proto": 1, "token": token, "session": session, "client": "test"}));
        let w = c.recv().expect("auth reply");
        (c, w)
    }

    pub fn send(&mut self, msg: &Value) {
        self.s.write_all(&frame(msg)).unwrap();
    }

    pub fn recv(&mut self) -> Option<Value> {
        read_msg(&mut self.s)
    }

    pub fn call(&mut self, id: &str, session: &str) {
        self.send(&json!({"type": "call", "id": id, "session": session, "tool": "__noop", "args": {}, "deadline_ms": 4_000_000_000_000u64}));
    }
}
