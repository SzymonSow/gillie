use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde_json::Value;

#[cfg(windows)]
pub use std::net::{TcpListener as Listener, TcpStream as Stream};
#[cfg(unix)]
pub use std::os::unix::net::{UnixListener as Listener, UnixStream as Stream};

#[cfg(unix)]
pub fn uid() -> u32 {
    unsafe { libc::getuid() }
}

#[cfg(target_os = "macos")]
pub fn runtime_dir() -> PathBuf {
    std::env::temp_dir().join("gillie")
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn runtime_dir() -> PathBuf {
    crate::log::env_path("XDG_RUNTIME_DIR").map_or_else(fallback_runtime_dir, |d| d.join("gillie"))
}

#[cfg(windows)]
pub fn runtime_dir() -> PathBuf {
    crate::log::env_path("LOCALAPPDATA")
        .unwrap_or_else(std::env::temp_dir)
        .join("gillie")
        .join("run")
}

#[cfg(windows)]
pub fn fallback_runtime_dir() -> PathBuf {
    runtime_dir()
}

// TMPDIR is honoured so a test run with a temp TMPDIR can never reach a real browser's host through /tmp.
#[cfg(unix)]
pub fn fallback_runtime_dir() -> PathBuf {
    crate::log::env_path("TMPDIR")
        .unwrap_or_else(|| PathBuf::from("/tmp"))
        .join(format!("gillie-{}", uid()))
}

pub fn runtime_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![runtime_dir()];
    if !dirs.contains(&fallback_runtime_dir()) {
        dirs.push(fallback_runtime_dir());
    }
    dirs
}

#[cfg(unix)]
pub fn private_rule() -> String {
    format!("owned by uid {} with mode 0700", uid())
}

// Windows: the per-user ACL that %LOCALAPPDATA% passes down keeps the dir private; it is not re-checked on open.
#[cfg(windows)]
pub fn private_rule() -> String {
    "that is not a link, under %LOCALAPPDATA% (its inherited ACL keeps it to this user)".into()
}

pub fn ensure_private_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    let made = DirBuilder::new().mode(0o700).create(dir);
    #[cfg(windows)]
    let made = DirBuilder::new().recursive(true).create(dir);
    match made {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e).with_context(|| format!("create {}", dir.display())),
    }
    if !is_private_dir(dir) {
        bail!("{} must be a directory {}", dir.display(), private_rule());
    }
    Ok(())
}

#[cfg(unix)]
pub fn is_private_dir(dir: &Path) -> bool {
    fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir() && m.uid() == uid() && m.mode() & 0o077 == 0)
}

#[cfg(windows)]
pub fn is_private_dir(dir: &Path) -> bool {
    fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir())
}

pub fn instance_path(dir: &Path, pid: u32) -> PathBuf {
    dir.join(format!("{pid}.json"))
}

pub fn socket_path(dir: &Path, pid: u32) -> PathBuf {
    dir.join(format!("{pid}.sock"))
}

pub fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    write_atomic(path, bytes, 0o600)
}

#[cfg_attr(windows, allow(unused_variables))]
pub fn write_atomic(path: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    let _ = fs::remove_file(&tmp);
    let mut o = OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    o.mode(mode);
    let mut f = o
        .open(&tmp)
        .with_context(|| format!("create {}", tmp.display()))?;
    f.write_all(bytes)?;
    f.sync_all()?;
    fs::rename(&tmp, path).with_context(|| format!("rename to {}", path.display()))
}

pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    #[cfg(unix)]
    fs::File::open("/dev/urandom")
        .and_then(|mut f| io::Read::read_exact(&mut f, &mut buf))
        .expect("read /dev/urandom");
    #[cfg(windows)]
    crate::win::fill_random(&mut buf);
    hex(&buf)
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn ct_eq(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0, |acc, (x, y)| acc | (x ^ y))
            == 0
}

#[cfg(windows)]
pub fn pid_alive(pid: u32) -> bool {
    crate::win::pid_alive(pid)
}

#[cfg(unix)]
pub fn pid_alive(pid: u32) -> bool {
    pid != 0
        && i32::try_from(pid).is_ok_and(|p| {
            let rc = unsafe { libc::kill(p, 0) };
            rc == 0 || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
        })
}

#[cfg(unix)]
pub fn parent_pid() -> u32 {
    std::os::unix::process::parent_id()
}

// shortcut: Windows reports 0, so two browsers on copies of one profile are listed as one; upgrade to a Toolhelp32 lookup if that case shows up there.
#[cfg(windows)]
pub fn parent_pid() -> u32 {
    0
}

#[cfg(unix)]
pub fn connect(i: &Instance) -> io::Result<Stream> {
    Stream::connect(i.socket())
}

// The port is read from the instance file: whoever can rewrite that file can already read its token.
#[cfg(windows)]
pub fn connect(i: &Instance) -> io::Result<Stream> {
    let port = i.info["port"]
        .as_u64()
        .and_then(|p| u16::try_from(p).ok())
        .filter(|&p| p != 0)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "instance file has no port"))?;
    let s = Stream::connect((std::net::Ipv4Addr::LOCALHOST, port))?;
    // a stale instance file outlives its host (no tmpfs, no signal cleanup), and another local user may have taken the port:
    // the listener must be the instance's pid and run as us before the token goes out
    if crate::win::peer_pid(&s).ok() != Some(i.pid) || !crate::win::peer_is_us(&s).unwrap_or(false)
    {
        return Err(io::Error::new(
            io::ErrorKind::ConnectionRefused,
            "the port is not held by this instance's host",
        ));
    }
    // a frame is two writes; Nagle plus delayed ACK would stall every call by up to 200 ms
    s.set_nodelay(true)?;
    Ok(s)
}

#[cfg(unix)]
pub fn bind(sock: &Path, _info: &mut Value) -> Result<Listener> {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::remove_file(sock);
    let l = Listener::bind(sock).with_context(|| format!("bind {}", sock.display()))?;
    fs::set_permissions(sock, fs::Permissions::from_mode(0o600))?;
    Ok(l)
}

#[cfg(windows)]
pub fn bind(_sock: &Path, info: &mut Value) -> Result<Listener> {
    let l = Listener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).context("bind 127.0.0.1")?;
    info["port"] = l.local_addr()?.port().into();
    Ok(l)
}

#[cfg(unix)]
pub fn admit(s: &Stream) -> Result<(), String> {
    match peer_uid(s) {
        Ok(u) if u == uid() => Ok(()),
        other => Err(format!("peer uid {other:?}")),
    }
}

// Loopback is open to every local user, so the peer's process token must carry our user SID.
#[cfg(windows)]
pub fn admit(s: &Stream) -> Result<(), String> {
    let _ = s.set_nodelay(true);
    match crate::win::peer_is_us(s) {
        Ok(true) => Ok(()),
        other => Err(format!("peer user {other:?}")),
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
pub fn peer_uid(s: &Stream) -> io::Result<u32> {
    use std::os::fd::AsRawFd;
    let mut cred = libc::ucred {
        pid: 0,
        uid: u32::MAX,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            s.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&raw mut cred).cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(cred.uid)
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "android"))))]
pub fn peer_uid(s: &Stream) -> io::Result<u32> {
    use std::os::fd::AsRawFd;
    let (mut u, mut g) = (u32::MAX, 0);
    if unsafe { libc::getpeereid(s.as_raw_fd(), &mut u, &mut g) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(u)
}

#[derive(Clone, Debug)]
pub struct Instance {
    pub dir: PathBuf,
    pub pid: u32,
    pub info: Value,
}

impl Instance {
    pub fn file(&self) -> PathBuf {
        instance_path(&self.dir, self.pid)
    }

    // The socket path is derived, never read from the file, so a rewritten file cannot redirect the connect.
    pub fn socket(&self) -> PathBuf {
        socket_path(&self.dir, self.pid)
    }

    pub fn str(&self, key: &str) -> &str {
        self.info[key].as_str().unwrap_or("")
    }

    pub fn instance_id(&self) -> &str {
        self.str("instanceId")
    }

    pub fn started_at(&self) -> u64 {
        self.info["started_at"].as_u64().unwrap_or(0)
    }

    pub fn describe(&self) -> String {
        let b = &self.info["browser"];
        format!(
            "{} (label {:?}, {} {}, pid {})",
            self.instance_id(),
            self.str("label"),
            b["name"].as_str().unwrap_or("?"),
            b["version"].as_str().unwrap_or("?"),
            self.pid
        )
    }

    pub fn remove(&self) {
        let _ = fs::remove_file(self.socket());
        let _ = fs::remove_file(self.file());
    }
}

// Deletes files of dead pids; keeps only the newest live host per instanceId and browser process (an extension reload
// leaves the old host for up to 3 s). Two browsers on copies of one profile share an instanceId and are both listed.
pub fn scan(dirs: &[PathBuf]) -> Vec<Instance> {
    let mut found: Vec<Instance> = Vec::new();
    for dir in dirs.iter().filter(|d| is_private_dir(d)) {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for e in entries.flatten() {
            let name = e.file_name();
            let Some(pid) = name
                .to_str()
                .and_then(|n| n.strip_suffix(".json"))
                .and_then(|n| n.parse::<u32>().ok())
            else {
                continue;
            };
            let inst = Instance {
                dir: dir.clone(),
                pid,
                info: Value::Null,
            };
            if !pid_alive(pid) {
                inst.remove();
                continue;
            }
            let Some(info) = read_instance(&inst.file()) else {
                continue;
            };
            if info["pid"].as_u64() != Some(pid as u64) {
                continue;
            }
            found.push(Instance { info, ..inst });
        }
    }
    found.sort_by_key(|i| std::cmp::Reverse(i.started_at()));
    let mut seen = std::collections::HashSet::new();
    found.retain(|i| seen.insert((i.instance_id().to_string(), i.info["browser_pid"].as_u64())));
    found
}

#[cfg(unix)]
fn read_instance(path: &Path) -> Option<Value> {
    let f = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .ok()?;
    let m = f.metadata().ok()?;
    if !m.is_file() || m.uid() != uid() || m.mode() & 0o077 != 0 {
        return None;
    }
    serde_json::from_reader(f).ok()
}

#[cfg(windows)]
fn read_instance(path: &Path) -> Option<Value> {
    use std::os::windows::fs::OpenOptionsExt;
    let f = OpenOptions::new()
        .read(true)
        .custom_flags(crate::win::FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()?;
    if !f.metadata().ok()?.is_file() {
        return None;
    }
    serde_json::from_reader(f).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn peer_uid_is_ours() {
        let (a, _b) = Stream::pair().unwrap();
        assert_eq!(peer_uid(&a).unwrap(), uid());
        assert_eq!(admit(&a), Ok(()));
    }

    #[cfg(windows)]
    #[test]
    fn loopback_peer_is_ours() {
        let mut info = Value::Null;
        let l = bind(Path::new("unused"), &mut info).unwrap();
        let port = info["port"].as_u64().unwrap();
        assert_eq!(port, u64::from(l.local_addr().unwrap().port()));
        let i = Instance {
            dir: runtime_dir(),
            pid: std::process::id(),
            info,
        };
        let _c = connect(&i).unwrap();
        let (s, _) = l.accept().unwrap();
        assert_eq!(admit(&s), Ok(()));
    }

    #[test]
    fn both_runtime_dirs_are_scanned() {
        let d = runtime_dirs();
        assert_eq!(d[0], runtime_dir());
        assert_eq!(*d.last().unwrap(), fallback_runtime_dir());
    }

    #[test]
    fn helpers() {
        assert!(ct_eq("abc", "abc") && !ct_eq("abc", "abd") && !ct_eq("abc", "ab"));
        assert_eq!(random_hex(16).len(), 32);
        assert_ne!(random_hex(8), random_hex(8));
        assert!(pid_alive(std::process::id()) && !pid_alive(0) && !pid_alive(999_999_999));
    }
}
