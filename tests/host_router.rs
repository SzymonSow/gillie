// unix sockets, modes, symlinks and the namespace harness; Windows coverage lives in the unit tests.
#![cfg(unix)]

#[path = "support/fake_ext.rs"]
mod fake_ext;

use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::time::Duration;

use base64::Engine;
use fake_ext::{Client, FakeExt, T, hello, isolated, wait_for, wait_until};
use serde_json::{Value, json};

const S1: &str = "9f3a1c0b2e4d5a61";
const S2: &str = "0011223344556677";

fn live() -> FakeExt {
    let mut ext = FakeExt::spawn();
    ext.hello("0123456789abcdef0123456789abcdef", "abc");
    ext
}

#[test]
fn hello_creates_socket_and_instance_file_and_eof_removes_them() {
    let mut ext = FakeExt::spawn();
    std::thread::sleep(Duration::from_millis(150));
    assert!(
        !ext.runtime_dir().exists(),
        "nothing may appear before hello"
    );

    let body = serde_json::to_vec(&hello("0123456789abcdef0123456789abcdef")).unwrap();
    ext.send_raw(&(body.len() as u32).to_ne_bytes());
    std::thread::sleep(Duration::from_millis(50));
    ext.send_raw(&body);

    let inst = ext.instance_file();
    assert!(
        wait_for(&inst, T),
        "instance file {} not written",
        inst.display()
    );
    assert!(
        ext.socket().exists(),
        "socket must exist once the file does"
    );
    let m = fs::symlink_metadata(&inst).unwrap();
    assert_eq!(m.permissions().mode() & 0o777, 0o600);
    assert_eq!(m.uid(), fs::metadata(&ext.root).unwrap().uid());
    assert_eq!(
        fs::metadata(ext.runtime_dir())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );

    let v = ext.instance();
    assert_eq!(v["proto"], 1);
    assert_eq!(v["pid"], ext.pid());
    assert_eq!(v["socket"], ext.socket().to_str().unwrap());
    let token = v["token"].as_str().unwrap();
    assert!(token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit()));
    assert_eq!(v["instanceId"], "0123456789abcdef0123456789abcdef");
    assert_eq!(v["ext_version"], "0.1.0");
    assert_eq!(v["tools_hash"], "abc");
    assert_eq!(v["label"], "default-release");
    assert_eq!(v["browser"]["gecko"], "161.0");
    assert_eq!(v["caps"]["installType"], "development");
    assert!(v["started_at"].as_u64().unwrap() > 0);
    let mut names: Vec<_> = fs::read_dir(ext.runtime_dir())
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    assert_eq!(
        names,
        [format!("{}.json", ext.pid()), format!("{}.sock", ext.pid())],
        "temp file left behind"
    );
    assert!(
        ext.log()
            .contains("hello instanceId=0123456789abcdef0123456789abcdef")
    );

    let (status, frames, _) = ext.finish();
    assert_eq!(status.code(), Some(0));
    assert!(frames.is_empty(), "unexpected frames {frames:?}");
    assert!(!inst.exists(), "instance file must be removed on EOF");
    assert!(!ext.socket().exists(), "socket must be removed on EOF");
}

#[test]
fn junk_before_hello_is_ignored() {
    let mut ext = FakeExt::spawn();
    let junk = b"{not json";
    let mut f = (junk.len() as u32).to_ne_bytes().to_vec();
    f.extend(junk);
    ext.send_raw(&f);
    ext.send(&json!({"type": "pong", "nonce": 1}));
    ext.send(&json!({"type": "hello", "proto": 1}));
    let mut wrong = hello("aa");
    wrong["proto"] = json!(2);
    ext.send(&wrong);

    ext.send(&hello("bb"));
    assert!(wait_for(&ext.instance_file(), T));
    assert_eq!(ext.instance()["instanceId"], "bb");
    ext.send(&hello("cc"));
    let log = ext.log();
    assert!(log.contains("bad frame"), "{log}");
    assert!(log.contains("hello refused: proto 2"), "{log}");
    assert!(!log.contains("hello instanceId=aa"), "{log}");
    let (status, frames, _) = ext.finish();
    assert_eq!(status.code(), Some(0));
    assert!(frames.is_empty());
    assert!(ext.log().contains("second hello ignored"));
}

#[test]
fn oversize_length_drops_the_link() {
    let mut ext = FakeExt::spawn();
    ext.send_raw(&((64u32 << 20) + 1).to_ne_bytes());
    let status =
        fake_ext::wait_timeout(&mut ext.child, T).expect("host must exit, not wait for 64 MiB");
    assert_eq!(status.code(), Some(1));
}

#[test]
fn eof_mid_frame_exits_nonzero_and_cleans_up() {
    let mut ext = live();
    ext.send_raw(&100u32.to_ne_bytes());
    ext.send_raw(b"{\"type\"");
    let (status, frames, _) = ext.finish();
    assert_eq!(status.code(), Some(1));
    assert!(frames.is_empty());
    assert!(!ext.instance_file().exists());
    assert!(!ext.socket().exists());
}

#[test]
fn closed_stderr_does_not_skip_cleanup() {
    let mut ext = live();
    drop(ext.child.stderr.take());
    ext.send_raw(&100u32.to_ne_bytes());
    ext.send_raw(b"{\"t");
    ext.close_stdin();
    let status = fake_ext::wait_timeout(&mut ext.child, T).expect("host exits");
    assert_eq!(status.code(), Some(1));
    assert!(!ext.instance_file().exists());
    let log = ext.log();
    assert!(log.contains("dropping link"), "{log}");
    assert!(log.contains("host exit code=1"), "{log}");
}

#[test]
fn insecure_runtime_dir_is_refused() {
    let root = tempfile::tempdir().unwrap();
    let dir = fake_ext::run_dir(root.path());
    fs::create_dir_all(&dir).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
    let mut ext = FakeExt::spawn_in(root);
    ext.send(&hello("dd"));
    assert!(wait_until(T, || ext.log().contains("hello not recorded")));
    assert!(!ext.instance_file().exists());
    assert!(!ext.socket().exists());
}

#[test]
fn wrong_token_gets_nothing_right_token_gets_welcome() {
    let ext = live();
    let mut c = Client::connect(&ext);
    c.send(&json!({"type": "auth", "proto": 1, "token": "00000000000000000000000000000000", "session": S1}));
    assert_eq!(c.recv(), None, "wrong token must close without a reply");

    let mut c = Client::connect(&ext);
    c.send(&json!({"type": "call", "id": format!("{S1}:1"), "session": S1, "tool": "__noop", "args": {}, "deadline_ms": 1}));
    assert_eq!(c.recv(), None, "a call before auth must close the link");

    let (_c, w) = Client::auth(&ext, S1);
    assert_eq!(w["type"], "welcome");
    assert_eq!(w["proto"], 1);
    assert_eq!(w["instanceId"], "0123456789abcdef0123456789abcdef");
    assert_eq!(w["tools_hash"], "abc");
    assert_eq!(w["ext_version"], "0.1.0");
    assert_eq!(w["browser"]["name"], "FireDragon");
    assert_eq!(w["caps"]["documentIds"], true);
    assert!(ext.log().contains("wrong token"));
}

#[test]
fn proto_mismatch_is_reported_after_a_valid_token() {
    let ext = live();
    let mut c = Client::connect(&ext);
    let token = ext.instance()["token"].clone();
    c.send(&json!({"type": "auth", "proto": 2, "token": token, "session": S1}));
    assert_eq!(
        c.recv().unwrap(),
        json!({"type": "error", "code": "proto_mismatch"})
    );
    assert_eq!(c.recv(), None);
}

#[test]
fn two_clients_get_only_their_results_and_disconnect_ends_the_session() {
    let mut ext = live();
    let (mut a, _) = Client::auth(&ext, S1);
    let (mut b, _) = Client::auth(&ext, S2);
    a.call(&format!("{S1}:1"), S1);
    b.call(&format!("{S2}:1"), S2);
    let mut ids = vec![];
    for _ in 0..2 {
        let c = ext.recv_type("call", T).unwrap();
        ids.push(c["id"].as_str().unwrap().to_string());
    }
    ids.sort();
    assert_eq!(ids, [format!("{S2}:1"), format!("{S1}:1")]);
    for id in [format!("{S2}:1"), format!("{S1}:1")] {
        ext.send(&json!({"type": "result", "id": id, "ok": true, "content": [{"type": "text", "text": id}]}));
    }
    let ra = a.recv().unwrap();
    let rb = b.recv().unwrap();
    assert_eq!(ra["id"], format!("{S1}:1"));
    assert_eq!(ra["content"][0]["text"], format!("{S1}:1"));
    assert_eq!(rb["id"], format!("{S2}:1"));

    ext.send(&json!({"type": "progress", "id": format!("{S1}:9"), "kind": "working"}));
    ext.send(&json!({"type": "event", "name": "stop", "data": {"session": S2}}));
    assert_eq!(b.recv().unwrap()["name"], "stop");
    a.s.set_read_timeout(Some(Duration::from_millis(200)))
        .unwrap();
    assert_eq!(
        a.recv(),
        None,
        "a must not see b's event or unknown progress"
    );

    drop(b);
    let end = ext.recv_type("session_end", T).unwrap();
    assert_eq!(end, json!({"type": "session_end", "session": S2}));
    let (_, frames, _) = ext.finish();
    assert!(
        frames.iter().all(|f| f["session"] != S1),
        "a's session must not end: {frames:?}"
    );
}

#[test]
fn foreign_ids_and_duplicate_sessions_are_refused() {
    let mut ext = live();
    let (mut a, _) = Client::auth(&ext, S1);
    a.call(&format!("{S2}:1"), S2);
    let r = a.recv().unwrap();
    assert_eq!(r["ok"], false);
    assert_eq!(r["id"], format!("{S2}:1"));
    assert_eq!(r["error"]["code"], "auth");
    a.call(&format!("{S1}x:1"), S1);
    assert_eq!(a.recv().unwrap()["error"]["code"], "auth");
    a.send(&json!({"type": "cancel", "id": format!("{S2}:1")}));

    let (mut dup, w) = Client::auth(&ext, S1);
    assert_eq!(w, json!({"type": "error", "code": "session_in_use"}));
    assert_eq!(dup.recv(), None);

    a.call(&format!("{S1}:2"), S1);
    let c = ext.recv_type("call", T).unwrap();
    assert_eq!(
        c["id"],
        format!("{S1}:2"),
        "only the owned call reaches the browser"
    );
    drop(a);
    ext.recv_type("session_end", T).unwrap();
    let (_, frames, _) = ext.finish();
    assert!(frames.is_empty(), "{frames:?}");
}

#[test]
fn stdin_eof_fails_pending_calls() {
    let mut ext = live();
    let (mut a, _) = Client::auth(&ext, S1);
    a.call(&format!("{S1}:1"), S1);
    ext.recv_type("call", T).unwrap();
    let (status, _, _) = ext.finish();
    assert_eq!(status.code(), Some(0));
    let r = a.recv().unwrap();
    assert_eq!(r["id"], format!("{S1}:1"));
    assert_eq!(r["ok"], false);
    assert_eq!(r["error"]["code"], "browser_disconnected");
    assert!(
        r["error"]["message"]
            .as_str()
            .unwrap()
            .contains("may or may not have run")
    );
    assert_eq!(a.recv(), None);
    assert!(!ext.instance_file().exists() && !ext.socket().exists());
}

#[test]
fn late_results_are_dropped() {
    let mut ext = live();
    let (mut a, _) = Client::auth(&ext, S1);
    ext.send(&json!({"type": "result", "id": format!("{S1}:7"), "ok": true}));
    a.s.set_read_timeout(Some(Duration::from_millis(200)))
        .unwrap();
    assert_eq!(a.recv(), None);
    assert!(wait_until(T, || ext
        .log()
        .contains(&format!("late result {S1}:7 dropped"))));
}

#[test]
fn sigterm_cleans_up() {
    let mut ext = live();
    let (mut a, _) = Client::auth(&ext, S1);
    a.call(&format!("{S1}:1"), S1);
    ext.recv_type("call", T).unwrap();
    unsafe { libc::kill(ext.pid() as i32, libc::SIGTERM) };
    let st = fake_ext::wait_timeout(&mut ext.child, T).expect("exits on SIGTERM");
    assert_eq!(st.code(), Some(0));
    assert_eq!(a.recv().unwrap()["error"]["code"], "browser_disconnected");
    assert!(!ext.instance_file().exists() && !ext.socket().exists());
}

fn with_ping(ms: &str) -> FakeExt {
    let root = tempfile::tempdir().unwrap();
    let mut cmd = isolated(root.path());
    cmd.env("GILLIE_PING_MS", ms);
    let mut ext = FakeExt::spawn_cmd(cmd, root.path()).keep(root);
    ext.hello("ab", "abc");
    ext
}

#[test]
fn two_missed_pongs_make_the_host_exit() {
    let mut ext = with_ping("100");
    let p = ext.recv(T).unwrap();
    assert_eq!(p["type"], "ping");
    let st = fake_ext::wait_timeout(&mut ext.child, T).expect("host exits after 2 missed pongs");
    assert_eq!(st.code(), Some(1));
    assert!(!ext.instance_file().exists());
    assert!(ext.log().contains("2 pings unanswered"));
}

#[test]
fn a_browser_that_stops_reading_cannot_wedge_the_host() {
    let mut ext = with_ping("300");
    let (mut a, _) = Client::auth(&ext, S1);
    ext.stall();
    let big = "x".repeat(2_000_000);
    a.send(&json!({"type": "call", "id": format!("{S1}:1"), "session": S1, "tool": "__noop", "args": {"text": big}, "deadline_ms": 1}));
    let st = fake_ext::wait_timeout(&mut ext.child, T)
        .expect("the ping still ends the host while a write is blocked");
    assert_eq!(st.code(), Some(1));
    assert!(ext.log().contains("2 pings unanswered"));
}

#[test]
fn answered_pings_keep_the_host_alive() {
    let mut ext = with_ping("50");
    let end = std::time::Instant::now() + Duration::from_millis(600);
    let mut pings = 0;
    while std::time::Instant::now() < end {
        if let Some(p) = ext.recv(Duration::from_millis(100))
            && p["type"] == "ping"
        {
            pings += 1;
            ext.send(&json!({"type": "pong", "nonce": p["nonce"]}));
        }
    }
    assert!(pings >= 5, "{pings} pings");
    assert!(ext.child.try_wait().unwrap().is_none());
}

#[test]
fn stale_instance_files_are_cleaned_up() {
    let root = tempfile::tempdir().unwrap();
    let dir = fake_ext::run_dir(root.path());
    fs::create_dir_all(&dir).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    let dead = 999_999_999u32;
    fs::write(
        dir.join(format!("{dead}.json")),
        json!({"pid": dead}).to_string(),
    )
    .unwrap();
    fs::write(dir.join(format!("{dead}.sock")), "").unwrap();
    let mut ext = FakeExt::spawn_in(root);
    ext.hello("ab", "abc");
    assert!(!dir.join(format!("{dead}.json")).exists());
    assert!(!dir.join(format!("{dead}.sock")).exists());
}

#[test]
fn a_3mb_call_arrives_as_chunks() {
    let ext = live();
    let (mut a, _) = Client::auth(&ext, S1);
    let big: String = "zażółć gęślą jaźń "
        .chars()
        .cycle()
        .take(2_500_000)
        .collect();
    let call = json!({"type": "call", "id": format!("{S1}:1"), "session": S1, "tool": "__noop", "args": {"text": big}, "deadline_ms": 1});
    a.send(&call);
    let mut bytes = Vec::new();
    let mut seen = 0;
    loop {
        let c = ext.recv(T).expect("chunk");
        assert_eq!(c["type"], "chunk", "{}", c["type"]);
        assert_eq!(c["seq"], seen);
        seen += 1;
        bytes.extend(
            base64::engine::general_purpose::STANDARD
                .decode(c["b64"].as_str().unwrap())
                .unwrap(),
        );
        if seen == c["total"].as_u64().unwrap() {
            break;
        }
    }
    assert!(bytes.len() > 3_000_000);
    let back: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(back, call);
}

fn test_config_case(
    mode: u32,
    symlink: bool,
    file_secret: &str,
    env_secret: &str,
    home: Option<&str>,
) -> (bool, String) {
    let root = tempfile::tempdir().unwrap();
    let mut cmd = isolated(root.path());
    let real = root.path().join("home/tc.json");
    fs::write(
        &real,
        json!({"run_secret": file_secret, "auto_approve": ["127.0.0.1", "localhost"], "approval_timeout_ms": 3000, "ax_probe": true}).to_string(),
    )
    .unwrap();
    fs::set_permissions(&real, fs::Permissions::from_mode(mode)).unwrap();
    let path = if symlink {
        let l = root.path().join("home/link.json");
        std::os::unix::fs::symlink(&real, &l).unwrap();
        l
    } else {
        real
    };
    cmd.env("GILLIE_TEST", "1");
    if !file_secret.is_empty() {
        cmd.env("GILLIE_TEST_CONFIG", &path)
            .env("GILLIE_TEST_SECRET", env_secret);
    }
    if let Some(h) = home {
        cmd.env("HOME", h);
    }
    let mut ext = FakeExt::spawn_cmd(cmd, root.path());
    ext.hello("ab", "abc");
    let got = ext.recv(Duration::from_millis(300));
    let log = ext.log();
    drop(ext);
    match got {
        Some(v) => {
            assert_eq!(
                v,
                json!({"type": "test_config", "auto_approve": ["127.0.0.1", "localhost"], "approval_timeout_ms": 3000, "ax_probe": true})
            );
            (true, log)
        }
        None => (false, log),
    }
}

#[test]
fn test_config_needs_both_gates() {
    let s = "0123456789abcdef0123456789abcdef";
    let other = "fedcba9876543210fedcba9876543210";
    assert!(test_config_case(0o600, false, s, s, None).0);
    assert!(
        !test_config_case(0o600, false, "", "", None).0,
        "GILLIE_TEST=1 alone"
    );
    let (sent, log) = test_config_case(0o644, false, s, s, None);
    assert!(!sent && log.contains("0600"), "{log}");
    assert!(!test_config_case(0o600, true, s, s, None).0, "symlink");
    let (sent, log) = test_config_case(0o600, false, s, other, None);
    assert!(!sent && log.contains("run_secret"), "{log}");
    let pw = unsafe { std::ffi::CStr::from_ptr((*libc::getpwuid(libc::getuid())).pw_dir) }
        .to_str()
        .unwrap()
        .to_string();
    let (sent, log) = test_config_case(0o600, false, s, s, Some(&pw));
    assert!(!sent, "passwd home");
    // on macOS the log follows HOME to the real ~/Library/Logs, out of the temp root
    if cfg!(not(target_os = "macos")) {
        assert!(log.contains("passwd home"), "{log}");
    }
}
