// unix sockets, modes, symlinks and the namespace harness; Windows coverage lives in the unit tests.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use gillie::hooks::{
    UPLOAD_MAX, browsers, find_browser, gif_name, save_gif, sniff, upload_args, wants_gif,
};
use gillie::ipc;
use serde_json::{Value, json};

fn file(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
    let p = dir.join(name);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(&p, bytes).unwrap();
    p
}

fn upload(paths: &[&Path]) -> Result<Value, String> {
    let paths: Vec<_> = paths.iter().map(|p| p.to_str().unwrap()).collect();
    upload_args(&json!({"paths": paths, "ref": "ref_3", "tabId": 7}))
}

#[test]
fn file_upload_accepts_valid_files_and_keeps_paths_for_the_approval_only() {
    let d = tempfile::tempdir().unwrap();
    let png = file(d.path(), "shot.png", b"\x89PNG\r\n\x1a\nrest-of-a-png");
    let txt = file(d.path(), "notes", "zażółć\n".as_bytes());
    let link = d.path().join("report.pdf");
    let target = file(d.path(), "blob-1234", b"%PDF-1.7 ...");
    symlink(&target, &link).unwrap();
    let out = upload(&[&png, &txt, &link]).unwrap();
    assert_eq!(out["ref"], "ref_3");
    assert_eq!(out["tabId"], 7);
    assert!(out.get("paths").is_none(), "paths are replaced by files");
    let files = out["files"].as_array().unwrap();
    let got: Vec<_> = files
        .iter()
        .map(|f| {
            (
                f["name"].as_str().unwrap(),
                f["type"].as_str().unwrap(),
                f["size"].as_u64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            ("shot.png", "image/png", 21),
            ("notes", "text/plain", "zażółć\n".len() as u64),
            ("report.pdf", "application/pdf", 12),
        ]
    );
    assert_eq!(
        files[2]["path"].as_str().unwrap(),
        target.canonicalize().unwrap().to_str().unwrap(),
        "the approval window shows the canonical path"
    );
    let public = file(d.path(), "keys/id_ed25519.pub", b"ssh-ed25519 AAAA");
    assert!(upload(&[&public]).is_ok(), "a public key is not a secret");
    assert_eq!(
        STANDARD.decode(files[1]["b64"].as_str().unwrap()).unwrap(),
        "zażółć\n".as_bytes()
    );
}

#[test]
fn file_upload_size_limit_is_inclusive() {
    let d = tempfile::tempdir().unwrap();
    let max = UPLOAD_MAX as usize;
    let exact = file(d.path(), "exact.bin", &vec![7u8; max]);
    let out = upload(&[&exact]).unwrap();
    assert_eq!(out["files"][0]["size"], UPLOAD_MAX);
    assert_eq!(out["files"][0]["type"], "application/octet-stream");

    let over = file(d.path(), "over.bin", &vec![7u8; max + 1]);
    let e = upload(&[&over]).unwrap_err();
    assert!(
        e.contains("the files total 10485761 bytes, over the 10 MB upload limit (10485760 bytes); nothing was uploaded"),
        "{e}"
    );
    assert!(e.ends_with("; not executed"), "{e}");

    let half = file(d.path(), "half.bin", &vec![1u8; max / 2 + 1]);
    let e = upload(&[&half, &half]).unwrap_err();
    assert!(e.contains("upload limit"), "the total counts: {e}");
}

#[test]
fn file_upload_refuses_credentials_links_and_odd_paths() {
    let d = tempfile::tempdir().unwrap();
    let ssh_key = file(d.path(), "home/.ssh/id_ed25519", b"secret");
    let disguised = d.path().join("holiday.jpg");
    symlink(&ssh_key, &disguised).unwrap();
    for (p, needle) in [
        (file(d.path(), ".env", b"A=1"), "credential-like"),
        (file(d.path(), "app/.env.local", b"A=1"), "credential-like"),
        (file(d.path(), "server.PEM", b"x"), "credential-like"),
        (file(d.path(), "tls.key", b"x"), "credential-like"),
        (ssh_key.clone(), "credential-like"),
        (
            file(d.path(), "home/.gnupg/pubring.kbx", b"x"),
            "credential-like",
        ),
        (
            file(
                d.path(),
                "home/.mozilla/firefox/p.default/logins.json",
                b"{}",
            ),
            "credential-like",
        ),
        (
            file(d.path(), "home/.mozilla/firefox/p.default/key4.db", b"x"),
            "credential-like",
        ),
        (
            file(d.path(), "home/.config/firedragon/p/cookies.sqlite", b"x"),
            "credential-like",
        ),
        (
            file(d.path(), "home/.aws/credentials", b"x"),
            "credential-like",
        ),
        (
            file(d.path(), "home/.claude/.credentials.json", b"{}"),
            "credential-like",
        ),
        (
            file(d.path(), "home/.claude.json", b"{}"),
            "credential-like",
        ),
        (
            file(d.path(), "home/.config/gh/hosts.yml", b"x"),
            "credential-like",
        ),
        (file(d.path(), "home/.netrc", b"x"), "credential-like"),
        (
            file(d.path(), "home/.git-credentials", b"x"),
            "credential-like",
        ),
        (file(d.path(), "keys/id_ed25519", b"x"), "credential-like"),
        (file(d.path(), "app/prod.env", b"x"), "credential-like"),
        (file(d.path(), "app/.envrc", b"x"), "credential-like"),
        (file(d.path(), "vault.kdbx", b"x"), "credential-like"),
        (file(d.path(), "cert.p12", b"x"), "credential-like"),
        (file(d.path(), "cert.pfx", b"x"), "credential-like"),
        (
            file(d.path(), "home/.docker/config.json", b"{}"),
            "credential-like",
        ),
        (file(d.path(), "home/.kube/config", b"x"), "credential-like"),
        (
            file(d.path(), "home/.password-store/bank.gpg", b"x"),
            "credential-like",
        ),
        (
            file(d.path(), "home/.local/share/keyrings/login.keyring", b"x"),
            "credential-like",
        ),
        (
            file(
                d.path(),
                "home/AppData/Roaming/Mozilla/Firefox/Profiles/p/key4.db",
                b"x",
            ),
            "credential-like",
        ),
        (
            file(
                d.path(),
                "home/appdata/local/Google/Chrome/User Data/Default/Login Data",
                b"x",
            ),
            "credential-like",
        ),
        (
            file(
                d.path(),
                "home/AppData/Local/Microsoft/Edge/User Data/Default/Cookies",
                b"x",
            ),
            "credential-like",
        ),
        (
            file(
                d.path(),
                "home/Library/Application Support/Firefox/Profiles/p/logins.json",
                b"{}",
            ),
            "credential-like",
        ),
        (
            file(
                d.path(),
                "home/Library/Thunderbird/Profiles/p/key4.db",
                b"x",
            ),
            "credential-like",
        ),
        (
            file(d.path(), "home/Library/Keychains/login.keychain-db", b"x"),
            "credential-like",
        ),
        (
            file(d.path(), "exported.keychain-db", b"x"),
            "credential-like",
        ),
        (disguised, "credential-like"),
        (d.path().join("missing.txt"), "No such file"),
        (d.path().to_path_buf(), "not a regular file"),
    ] {
        let e = upload(&[&p]).unwrap_err();
        assert!(e.contains(needle), "{p:?}: {e}");
        assert!(e.ends_with("; not executed"), "{e}");
    }

    let a = file(d.path(), "a.txt", b"x");
    fs::hard_link(&a, d.path().join("b.txt")).unwrap();
    let e = upload(&[&a]).unwrap_err();
    assert!(e.contains("2 hard links"), "{e}");

    let long = format!("/{}", "a".repeat(1024));
    for bad in [long.as_str(), "/tmp/a\nb.txt", "/tmp/\u{7}.txt"] {
        let e = upload_args(&json!({"paths": [bad], "ref": "r", "tabId": 1})).unwrap_err();
        assert!(e.contains("control characters"), "{e}");
    }
    let e = upload_args(&json!({"paths": ["rel/a.txt"], "ref": "r", "tabId": 1})).unwrap_err();
    assert!(e.contains("absolute"), "{e}");
    for bad in [json!([]), json!("x"), json!([1])] {
        assert!(upload_args(&json!({"paths": bad, "ref": "r", "tabId": 1})).is_err());
    }
}

#[test]
fn file_upload_never_blocks_on_a_fifo() {
    let d = tempfile::tempdir().unwrap();
    let fifo = d.path().join("pipe.txt");
    let c = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
    let e = upload(&[&fifo]).unwrap_err();
    assert!(e.contains("not a regular file"), "{e}");
}

#[test]
fn mime_sniffing() {
    assert_eq!(sniff(b"\xff\xd8\xff\xe0", "x"), "image/jpeg");
    assert_eq!(sniff(b"GIF89a....", "x.bin"), "image/gif");
    assert_eq!(sniff(b"RIFF\0\0\0\0WEBPVP8 ", "x"), "image/webp");
    assert_eq!(sniff(b"PK\x03\x04", "a.docx"), "application/zip");
    assert_eq!(sniff(b"a,b\n1,2\n", "t.csv"), "text/csv");
    assert_eq!(sniff(b"{}", "t.JSON"), "application/json");
    assert_eq!(sniff(b"\0\x01\x02", "blob"), "application/octet-stream");
    assert_eq!(sniff(b"plain", "README"), "text/plain");
}

#[test]
fn gif_export_is_written_0600_and_the_path_returned() {
    let d = tempfile::tempdir().unwrap();
    let dir = d.path().join("rt/gifs");
    fs::create_dir(d.path().join("rt")).unwrap();
    fs::set_permissions(d.path().join("rt"), fs::Permissions::from_mode(0o700)).unwrap();
    let gif = b"GIF89a\x01\x00\x01\x00;";
    let r = json!({"content": [{"type": "text", "text": "Exported GIF (3 frames, 800x450, 1 KB)\n\nTab Context:\n- Executed on tabId: 4"}],
        "isError": false});
    let hook = json!({"filename": "demo.gif", "data": STANDARD.encode(gif)});
    let out = save_gif(r, &hook, &dir).unwrap();
    let path = dir.join("demo.gif");
    assert_eq!(
        out["content"],
        json!([{"type": "text", "text": format!(
            "Exported GIF (3 frames, 800x450, 1 KB) to {}\n\nTab Context:\n- Executed on tabId: 4", path.display())}])
    );
    assert_eq!(fs::read(&path).unwrap(), gif);
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
        0o700
    );

    let escape = json!({"filename": "../../evil.gif", "data": STANDARD.encode(gif)});
    let ok = json!({"content": [{"type": "text", "text": "Exported GIF"}], "isError": false});
    save_gif(ok.clone(), &escape, &dir).unwrap();
    assert!(dir.join("evil.gif").exists() && !d.path().join("evil.gif").exists());

    let downloaded = json!({"content": [{"type": "text", "text": "Exported GIF (3 frames) to /home/u/Downloads/gillie/x.gif"}], "isError": false});
    assert_eq!(
        save_gif(downloaded.clone(), &Value::Null, &dir).unwrap(),
        downloaded
    );
    let err = json!({"content": [{"type": "text", "text": "no frames"}], "isError": true});
    assert_eq!(save_gif(err.clone(), &hook, &dir).unwrap(), err);
    assert!(save_gif(ok, &json!({"filename": "x.gif", "data": "!!"}), &dir).is_err());
}

#[test]
fn gif_names_stay_inside_the_dir() {
    let n = |f: Value| gif_name(&json!({"action": "export", "filename": f}));
    assert_eq!(n(json!("demo.gif")), "demo.gif");
    assert_eq!(n(json!("demo")), "demo.gif");
    assert!(n(json!("../../.bashrc.gif")).starts_with("recording-"));
    assert!(n(json!("../../.bashrc")).starts_with("recording-"));
    assert_eq!(n(json!("/etc/cron.d/x.GIF")), "x.GIF");
    assert!(n(json!("a\nb.gif")).starts_with("recording-"));
    assert!(n(json!("..")).starts_with("recording-"));
    assert!(gif_name(&json!({})).starts_with("recording-"));
    assert!(gif_name(&json!({})).ends_with(".gif"));

    assert!(wants_gif("gif_creator", &json!({"action": "export"})));
    assert!(!wants_gif(
        "gif_creator",
        &json!({"action": "export", "download": true})
    ));
    assert!(!wants_gif(
        "gif_creator",
        &json!({"action": "stop_recording"})
    ));
}

fn fake_instance(dir: &Path, pid: u32, id: &str, label: &str) {
    let body = json!({"proto": 1, "pid": pid, "token": "00", "instanceId": id, "label": label,
        "browser": {"name": "FireDragon", "version": "13.14"}, "caps": {"tabGroups": true},
        "started_at": pid});
    ipc::write_private_atomic(
        &dir.join(format!("{pid}.json")),
        &serde_json::to_vec(&body).unwrap(),
    )
    .unwrap();
}

#[test]
fn browsers_are_listed_and_found_over_instance_files() {
    let d = tempfile::tempdir().unwrap();
    let dir = d.path().join("gillie");
    ipc::ensure_private_dir(&dir).unwrap();
    let (me, parent) = (std::process::id(), std::os::unix::process::parent_id());
    fake_instance(&dir, me, "aaaa", "default-release");
    fake_instance(&dir, parent, "bbbb", "work");
    fake_instance(&dir, 999_999_999, "dead", "gone");
    let insts = ipc::scan(std::slice::from_ref(&dir));
    assert!(
        !dir.join("999999999.json").exists(),
        "dead pids are cleaned"
    );

    let list = browsers(&insts, Some("bbbb"));
    let mut rows: Vec<_> = list.as_array().unwrap().iter().collect();
    rows.sort_by_key(|r| r["deviceId"].as_str().unwrap().to_string());
    assert_eq!(rows.len(), 2);
    assert_eq!(
        *rows[0],
        json!({"deviceId": "aaaa", "name": "default-release", "browser": "FireDragon", "version": "13.14",
            "os": std::env::consts::OS, "isLocal": true, "onThisComputer": true, "inUse": false, "pid": me,
            "caps": {"tabGroups": true}})
    );
    assert_eq!(rows[1]["inUse"], true);
    assert_eq!(rows[1]["pid"], parent);

    assert_eq!(find_browser(&insts, "aaaa").unwrap().pid, me);
    assert_eq!(find_browser(&insts, "work").unwrap().instance_id(), "bbbb");
    let e = find_browser(&insts, "nope").unwrap_err();
    assert!(e.contains("aaaa") && e.contains("bbbb"), "{e}");
    assert!(
        find_browser(&[], "x")
            .unwrap_err()
            .contains("Connected: none")
    );
}

#[test]
fn copies_of_one_profile_are_both_listed_and_never_merged() {
    let d = tempfile::tempdir().unwrap();
    let dir = d.path().join("gillie");
    ipc::ensure_private_dir(&dir).unwrap();
    let (me, parent) = (std::process::id(), std::os::unix::process::parent_id());
    let write = |pid: u32, label: &str, browser_pid: u32| {
        let body = json!({"proto": 1, "pid": pid, "token": "00", "instanceId": "same-id", "label": label,
            "browser": {"name": "FireDragon", "version": "13.14"}, "caps": {}, "started_at": pid, "browser_pid": browser_pid});
        ipc::write_private_atomic(
            &dir.join(format!("{pid}.json")),
            &serde_json::to_vec(&body).unwrap(),
        )
        .unwrap();
    };
    write(me, "profile-A", 11);
    write(parent, "profile-B", 22);
    let insts = ipc::scan(std::slice::from_ref(&dir));
    assert_eq!(insts.len(), 2, "two browsers, one copied instanceId");
    assert_eq!(find_browser(&insts, "profile-A").unwrap().pid, me);
    assert!(
        find_browser(&insts, "same-id").is_err(),
        "an ambiguous deviceId is refused"
    );

    write(me, "profile-A", 22);
    let insts = ipc::scan(std::slice::from_ref(&dir));
    assert_eq!(
        insts.len(),
        1,
        "an extension reload in one browser leaves one entry"
    );
    assert_eq!(insts[0].pid, me.max(parent));
}
