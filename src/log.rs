use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

// XDG says relative values must be ignored; a relative root would also scatter files under the cwd.
pub fn env_path(var: &str) -> Option<PathBuf> {
    let p = PathBuf::from(std::env::var_os(var)?);
    p.is_absolute().then_some(p)
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn log_dir() -> Option<PathBuf> {
    let state =
        env_path("XDG_STATE_HOME").or_else(|| Some(env_path("HOME")?.join(".local/state")))?;
    Some(state.join("gillie/logs"))
}

#[cfg(target_os = "macos")]
pub fn log_dir() -> Option<PathBuf> {
    Some(env_path("HOME")?.join("Library/Logs/gillie"))
}

#[cfg(windows)]
pub fn log_dir() -> Option<PathBuf> {
    Some(env_path("LOCALAPPDATA")?.join("gillie").join("logs"))
}

fn private_append() -> OpenOptions {
    let mut o = OpenOptions::new();
    o.create(true).append(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    o
}

const KEEP: u32 = 7;

// Daily rolling, KEEP files: a gillie.log last written on an earlier UTC day becomes gillie.log.1, older ones shift up.
fn rotate(dir: &Path) {
    let day = |t: SystemTime| {
        t.duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs() / 86_400)
    };
    let cur = dir.join("gillie.log");
    match fs::metadata(&cur).and_then(|m| m.modified()) {
        Ok(m) if day(m) < day(SystemTime::now()) => {}
        _ => return,
    }
    for n in (1..KEEP - 1).rev() {
        let _ = fs::rename(
            dir.join(format!("gillie.log.{n}")),
            dir.join(format!("gillie.log.{}", n + 1)),
        );
    }
    let _ = fs::rename(&cur, dir.join("gillie.log.1"));
}

pub fn log(line: &str) {
    let line = format!("{} {} {line}\n", now_ms(), std::process::id());
    if let Some(dir) = log_dir()
        && fs::create_dir_all(&dir).is_ok()
    {
        rotate(&dir);
        if let Ok(mut f) = private_append().open(dir.join("gillie.log")) {
            let _ = f.write_all(line.as_bytes());
        }
    }
    // eprint! panics on EPIPE; diagnostics must never take the process down.
    let _ = std::io::stderr().write_all(format!("Gillie: {line}").as_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn rotate_keeps_seven_daily_files() {
        let d = tempfile::tempdir().unwrap();
        let p = |n: &str| d.path().join(n);
        let old = SystemTime::now() - Duration::from_secs(2 * 86_400);
        let write = |name: &str, body: &str, t: SystemTime| {
            fs::write(p(name), body).unwrap();
            fs::File::options()
                .write(true)
                .open(p(name))
                .unwrap()
                .set_modified(t)
                .unwrap();
        };
        for n in 1..KEEP {
            write(&format!("gillie.log.{n}"), &format!("day-{n}"), old);
        }
        write("gillie.log", "today-1", SystemTime::now());
        rotate(d.path());
        assert_eq!(fs::read_to_string(p("gillie.log")).unwrap(), "today-1");

        write("gillie.log", "day-0", old);
        rotate(d.path());
        assert!(!p("gillie.log").exists());
        assert_eq!(fs::read_to_string(p("gillie.log.1")).unwrap(), "day-0");
        assert_eq!(fs::read_to_string(p("gillie.log.6")).unwrap(), "day-5");
        assert!(
            !p("gillie.log.7").exists(),
            "the seventh day back is dropped"
        );
    }
}
