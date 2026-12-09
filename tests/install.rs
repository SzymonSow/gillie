// unix sockets, modes, symlinks and the namespace harness; Windows coverage lives in the unit tests.
#![cfg(unix)]

#[path = "support/fake_ext.rs"]
mod fake_ext;

use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::Path;
use std::process::Output;

use fake_ext::{BIN, Client, FakeExt, isolated, isolated_bin};
use serde_json::{Value, json};

// isolated() also gives PATH an empty dir, so even a missing --no-claude could not reach the real claude.
fn ff(root: &Path, args: &[&str]) -> Output {
    isolated(root).args(args).output().unwrap()
}

fn ok(o: &Output) -> String {
    assert_eq!(
        o.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&o.stderr)
    );
    String::from_utf8(o.stdout.clone()).unwrap()
}

fn manifest(p: &Path) -> Value {
    serde_json::from_slice(&fs::read(p).unwrap()).unwrap()
}

#[test]
fn install_and_uninstall_are_exact_and_idempotent() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let bin = home.join(".local/lib/gillie/gillie");
    let nm = home.join(if cfg!(target_os = "macos") {
        "Library/Application Support/Mozilla/NativeMessagingHosts/gillie.json"
    } else {
        ".mozilla/native-messaging-hosts/gillie.json"
    });
    let lw = home.join(".librewolf/native-messaging-hosts/gillie.json");
    let wf = home.join(".waterfox/native-messaging-hosts/gillie.json");

    let out = ok(&ff(
        root.path(),
        &["install", "--no-claude", "--extension-id", "gillie@test"],
    ));
    let want = json!({
        "name": "gillie", "description": "Gillie native host", "path": bin.to_str().unwrap(),
        "type": "stdio", "allowed_extensions": ["gillie@test"],
    });
    assert_eq!(manifest(&nm), want);
    assert_eq!(fs::read(&bin).unwrap(), fs::read(BIN).unwrap());
    assert_eq!(
        fs::metadata(&bin).unwrap().permissions().mode() & 0o777,
        0o755
    );
    assert!(
        out.contains(&format!(
            "run yourself: claude mcp add --scope user gillie -- {} mcp",
            bin.display()
        )),
        "{out}"
    );
    assert!(!lw.exists() && !wf.exists());
    assert!(!home.join(".librewolf").exists() && !home.join(".waterfox").exists());

    // the LibreWolf/Waterfox profile dirs are only looked for on Linux (src/install.rs)
    if cfg!(not(target_os = "macos")) {
        fs::create_dir(home.join(".librewolf")).unwrap();
        ok(&ff(
            root.path(),
            &["install", "--no-claude", "--extension-id", "gillie@test"],
        ));
        assert_eq!(manifest(&nm), want);
        assert_eq!(manifest(&lw), want);
        assert!(!wf.exists());
    }
    let leftovers: Vec<_> = fs::read_dir(bin.parent().unwrap())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(leftovers, ["gillie"]);

    let out = ok(&ff(root.path(), &["uninstall", "--no-claude"]));
    assert!(
        out.contains("run yourself: claude mcp remove --scope user gillie"),
        "{out}"
    );
    assert!(!nm.exists() && !lw.exists() && !bin.exists());
    assert!(!bin.parent().unwrap().exists());
    ok(&ff(root.path(), &["uninstall", "--no-claude"]));
}

#[test]
fn reinstall_while_a_host_runs_from_the_installed_binary() {
    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("home/.local/lib/gillie/gillie");
    ok(&ff(root.path(), &["install", "--no-claude"]));
    let mut old = FakeExt::spawn_cmd(isolated_bin(&bin, root.path()), root.path());
    old.hello("aa", "abc");
    // which file a process runs from is only checked where /proc shows it
    let linux = cfg!(target_os = "linux");
    let exe = |pid: u32| fs::read_link(format!("/proc/{pid}/exe")).unwrap();
    if linux {
        assert_eq!(exe(old.pid()), bin);
    }

    ok(&ff(root.path(), &["install", "--no-claude"]));
    assert!(
        old.child.try_wait().unwrap().is_none(),
        "the old host keeps running"
    );
    if linux {
        assert!(exe(old.pid()).to_string_lossy().ends_with(" (deleted)"));
    }
    let (_c, w) = Client::auth(&old, "0011223344556677");
    assert_eq!(w["type"], "welcome", "the old host still serves");

    let new = FakeExt::spawn_cmd(isolated_bin(&bin, root.path()), root.path());
    if linux {
        assert_eq!(exe(new.pid()), bin, "a new spawn uses the new binary");
        let ino = fs::metadata(format!("/proc/{}/exe", new.pid()))
            .unwrap()
            .ino();
        assert_eq!(ino, fs::metadata(&bin).unwrap().ino());
    }
}

#[test]
fn doctor_reports_manifest_binary_and_instances() {
    let root = tempfile::tempdir().unwrap();
    ok(&ff(root.path(), &["install", "--no-claude"]));
    let out = ff(root.path(), &["doctor"]);
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    assert_eq!(out.status.code(), Some(1), "{text}");
    assert!(
        text.contains("ok   manifest:") && text.contains("ok   binary:"),
        "{text}"
    );
    assert!(text.contains("FAIL instances: none"), "{text}");

    let mut ext = FakeExt::spawn_at(root.path());
    ext.hello("aa", &gillie::mcp::tools_hash(gillie::mcp::TOOLS_JSON));
    let text = ok(&ff(root.path(), &["doctor"]));
    assert!(
        text.contains("ok   instance: aa") && text.contains("\"installType\":\"development\""),
        "{text}"
    );
    assert!(text.contains("ok   reachable: aa"), "{text}");
    assert!(
        text.contains(&format!("info gillie {}", env!("CARGO_PKG_VERSION"))),
        "{text}"
    );
    assert!(
        text.contains("warn claude: no user-scope Gillie server"),
        "{text}"
    );
    let bin = root.path().join("home/.local/lib/gillie/gillie");
    fs::write(
        root.path().join("home/.claude.json"),
        json!({"mcpServers": {"gillie": {"command": bin, "args": ["mcp"]}}}).to_string(),
    )
    .unwrap();
    let text = ok(&ff(root.path(), &["doctor"]));
    assert!(text.contains("ok   claude: Gillie registered"), "{text}");
    assert!(
        ext.recv_type("session_end", fake_ext::T).is_some(),
        "the probe authenticates like a client"
    );

    let run = fake_ext::run_dir(root.path());
    fs::set_permissions(&run, fs::Permissions::from_mode(0o755)).unwrap();
    let out = ff(root.path(), &["doctor"]);
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    assert_eq!(out.status.code(), Some(1), "{text}");
    assert!(text.contains("FAIL runtime dir"), "{text}");
    fs::set_permissions(&run, fs::Permissions::from_mode(0o700)).unwrap();
    drop(ext);

    let mut ext = FakeExt::spawn_at(root.path());
    ext.hello("bb", "ffffffffffff");
    fs::remove_file(root.path().join("home/.local/lib/gillie/gillie")).unwrap();
    let out = ff(root.path(), &["doctor"]);
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    assert_eq!(out.status.code(), Some(1));
    assert!(text.contains("FAIL binary:"), "{text}");
    assert!(text.contains("FAIL version_mismatch"), "{text}");
    assert!(
        !text.contains("instance: aa"),
        "the dead host's files were cleaned: {text}"
    );
}
