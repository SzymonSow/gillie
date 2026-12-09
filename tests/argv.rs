// unix sockets, modes, symlinks and the namespace harness; Windows coverage lives in the unit tests.
#![cfg(unix)]

#[path = "support/fake_ext.rs"]
mod fake_ext;

use std::process::{Output, Stdio};
use std::time::Duration;

use fake_ext::isolated;

fn run(root: &std::path::Path, args: &[&str]) -> Output {
    // stdin stays an open pipe: a binary that wrongly reads it would hang and trip the timeout.
    let mut child = isolated(root)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let stdin = child.stdin.take();
    fake_ext::wait_timeout(&mut child, Duration::from_secs(5))
        .unwrap_or_else(|| panic!("{args:?} blocked"));
    drop(stdin);
    child.wait_with_output().unwrap()
}

fn paths_under(p: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(p).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() {
            out.extend(paths_under(&p));
        }
        out.push(p);
    }
    out.sort();
    out
}

#[test]
fn non_host_argv_prints_usage_and_exits_2() {
    let root = tempfile::tempdir().unwrap();
    let abs = root.path().join("gillie.json");
    let abs = abs.to_str().unwrap();
    let abs_txt = root.path().join("gillie.txt");
    for args in [
        vec![],
        vec!["mpc"],
        vec!["foo.json"],
        vec!["foo.json", "gillie@test"],
        vec![abs],
        vec![abs, "gillie@test", "extra"],
        vec![abs, "not-an-id"],
        vec![abs, "@"],
        vec![abs_txt.to_str().unwrap(), "gillie@test"],
        vec!["--version", "extra"],
        vec!["mcp", "extra"],
    ] {
        let o = run(root.path(), &args);
        assert_eq!(o.status.code(), Some(2), "{args:?}");
        assert!(
            String::from_utf8_lossy(&o.stderr).contains("usage:"),
            "{args:?}"
        );
        assert!(o.stdout.is_empty(), "{args:?}");
    }
}

#[test]
fn version() {
    let root = tempfile::tempdir().unwrap();
    let o = run(root.path(), &["--version"]);
    assert_eq!(o.status.code(), Some(0));
    assert_eq!(
        String::from_utf8(o.stdout).unwrap(),
        format!("gillie {}\n", env!("CARGO_PKG_VERSION"))
    );
}

#[test]
fn mcp_exits_on_stdin_eof_and_doctor_reports_missing_manifest() {
    let root = tempfile::tempdir().unwrap();
    let o = isolated(root.path())
        .arg("mcp")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert_eq!(o.status.code(), Some(0));
    assert!(o.stdout.is_empty());

    let o = run(root.path(), &["doctor"]);
    assert_eq!(o.status.code(), Some(1));
    let out = String::from_utf8_lossy(&o.stdout);
    assert!(out.contains("FAIL manifest: missing"), "{out}");
    assert!(out.contains("FAIL instances: none"), "{out}");

    for bad in [
        &["uninstall", "--bogus"][..],
        &["uninstall", "--no-claude", "x"],
    ] {
        let o = run(root.path(), bad);
        assert_eq!(o.status.code(), Some(2), "{bad:?}");
    }
}

#[test]
fn uuid_extension_id_enters_host_role() {
    let root = tempfile::tempdir().unwrap();
    let abs = root.path().join("gillie.json");
    let mut child = isolated(root.path())
        .args([
            abs.to_str().unwrap(),
            "{0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0}",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let status = fake_ext::wait_timeout(&mut child, Duration::from_secs(5))
        .expect("host exits on stdin EOF");
    assert_eq!(status.code(), Some(0));
    let err = child.wait_with_output().unwrap().stderr;
    assert!(String::from_utf8_lossy(&err).contains("host start"));
}

#[test]
fn install_dry_run_prints_manifest_under_home_and_writes_nothing() {
    let root = tempfile::tempdir().unwrap();
    isolated(root.path());
    let before = paths_under(root.path());
    let o = run(
        root.path(),
        &[
            "install",
            "--no-claude",
            "--extension-id",
            "gillie@gillie",
            "--dry-run",
        ],
    );
    assert_eq!(
        o.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&o.stderr)
    );
    let out = String::from_utf8(o.stdout).unwrap();
    let (path, json) = out.split_once('\n').unwrap();
    let home = root.path().join("home");
    let nmh = if cfg!(target_os = "macos") {
        "Library/Application Support/Mozilla/NativeMessagingHosts/gillie.json"
    } else {
        ".mozilla/native-messaging-hosts/gillie.json"
    };
    assert_eq!(path, home.join(nmh).to_str().unwrap());
    let m: serde_json::Value = serde_json::from_str(json).unwrap();
    assert_eq!(m["name"], "gillie");
    assert_eq!(
        m["path"],
        home.join(".local/lib/gillie/gillie").to_str().unwrap()
    );
    assert_eq!(
        m["allowed_extensions"],
        serde_json::json!(["gillie@gillie"])
    );
    assert_eq!(paths_under(root.path()), before, "dry run wrote something");

    for bad in [
        &["install", "--bogus"][..],
        &["install", "--extension-id", "--dry-run"],
        &["install", "--dry-run", "--extension-id", ""],
        &[
            "install",
            "--dry-run",
            "--extension-id",
            "a@b",
            "--extension-id",
            "c@d",
        ],
    ] {
        let o = run(root.path(), bad);
        assert_eq!(o.status.code(), Some(2), "{bad:?}");
        assert!(o.stdout.is_empty(), "{bad:?}");
    }
    assert_eq!(paths_under(root.path()), before);
}

#[test]
fn relative_env_roots_are_ignored() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().join("cwd");
    std::fs::create_dir(&cwd).unwrap();
    let manifest = root.path().join("gillie.json");
    let mut child = isolated(root.path())
        .env("HOME", "")
        .env("XDG_STATE_HOME", "state")
        .env("XDG_RUNTIME_DIR", "rel")
        .current_dir(&cwd)
        .args([manifest.to_str().unwrap(), "gillie@test"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let status = fake_ext::wait_timeout(&mut child, Duration::from_secs(5)).expect("exits");
    assert_eq!(status.code(), Some(0));
    let err = String::from_utf8(child.wait_with_output().unwrap().stderr).unwrap();
    // macOS: the per-user TMPDIR is already private, so the runtime dir carries no uid (src/ipc.rs)
    let fallback = if cfg!(target_os = "macos") {
        root.path().join("tmp/gillie")
    } else {
        root.path()
            .join(format!("tmp/gillie-{}", unsafe { libc::getuid() }))
    };
    assert!(
        err.contains(&format!("runtime={}\n", fallback.display())),
        "{err}"
    );
    assert!(paths_under(&cwd).is_empty(), "{:?}", paths_under(&cwd));

    let o = isolated(root.path())
        .env("HOME", "rel")
        .current_dir(&cwd)
        .args(["install", "--dry-run"])
        .output()
        .unwrap();
    assert_eq!(o.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&o.stderr).contains("HOME"));
}
