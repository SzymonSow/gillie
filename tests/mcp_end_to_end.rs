// harness = false: every test runs under one deadline, so a hang fails the run instead of stalling cargo test.
// unix-only like the fake extension it drives; harness = false still needs a main elsewhere.
#[cfg(unix)]
#[path = "support/fake_ext.rs"]
mod fake_ext;

#[cfg(not(unix))]
fn main() {}

#[cfg(unix)]
fn main() {
    suite::main()
}

#[cfg(unix)]
mod suite {

    use std::io::{BufRead, BufReader, Write};
    use std::path::Path;
    use std::process::{Child, Stdio};
    use std::sync::mpsc::{self, Receiver};
    use std::time::{Duration, Instant};

    use super::fake_ext::{self, FakeExt, T, isolated};
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use gillie::mcp;
    use serde_json::{Value, json};

    fn hash() -> String {
        mcp::tools_hash(mcp::TOOLS_JSON)
    }

    // Real tools picked for their retry rule: read_page is readonly, tabs_create_mcp mutating, tabs_context_mcp readonly
    // unless createIfEmpty, and computer wait takes its deadline from `duration` (5 s floor).
    const RO: &str = "read_page";
    const MUT: &str = "tabs_create_mcp";
    const CTX: &str = "tabs_context_mcp";
    const SLOW: &str = "computer";

    fn ro() -> Value {
        json!({"tabId": 1})
    }

    fn slow(duration: u64) -> Value {
        json!({"action": "wait", "duration": duration, "tabId": 1})
    }

    struct Mcp {
        child: Child,
        w: Box<dyn Write + Send>,
        rx: Receiver<Value>,
        next: u64,
        pub notes: Vec<Value>,
    }

    impl Mcp {
        fn start(root: &Path, instance: Option<&str>) -> Mcp {
            Self::start_with(root, instance, json!({}))
        }

        fn start_with(root: &Path, instance: Option<&str>, capabilities: Value) -> Mcp {
            let mut m = Self::spawn(root, instance);
            let init = m.request(
            "initialize",
            json!({"protocolVersion": "2025-06-18", "capabilities": capabilities, "clientInfo": {"name": "t", "version": "0"}}),
        );
            assert_eq!(m.wait(init, T)["result"]["serverInfo"]["name"], "gillie");
            m.notify("notifications/initialized", json!({}));
            m
        }

        fn spawn(root: &Path, instance: Option<&str>) -> Mcp {
            let mut cmd = isolated(root);
            if let Some(i) = instance {
                cmd.env("GILLIE_INSTANCE", i);
            }
            let mut child = cmd
                .arg("mcp")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let w = Box::new(child.stdin.take().unwrap());
            let out = child.stdout.take().unwrap();
            let (tx, rx) = mpsc::channel();
            std::thread::spawn(move || {
                for line in BufReader::new(out).lines() {
                    let Ok(line) = line else { return };
                    if tx.send(serde_json::from_str(&line).unwrap()).is_err() {
                        return;
                    }
                }
            });
            Mcp {
                child,
                w,
                rx,
                next: 0,
                notes: vec![],
            }
        }

        fn close_stdin(&mut self) -> Option<std::process::ExitStatus> {
            self.w = Box::new(std::io::sink());
            fake_ext::wait_timeout(&mut self.child, T)
        }

        fn notify(&mut self, method: &str, params: Value) {
            let line = json!({"jsonrpc": "2.0", "method": method, "params": params});
            writeln!(self.w, "{line}").unwrap();
        }

        fn request(&mut self, method: &str, params: Value) -> u64 {
            self.next += 1;
            let line =
                json!({"jsonrpc": "2.0", "id": self.next, "method": method, "params": params});
            writeln!(self.w, "{line}").unwrap();
            self.next
        }

        fn try_wait(&mut self, id: u64, limit: Duration) -> Option<Value> {
            let end = Instant::now() + limit;
            loop {
                let v = self
                    .rx
                    .recv_timeout(end.saturating_duration_since(Instant::now()))
                    .ok()?;
                if v["id"] == id {
                    return Some(v);
                }
                self.notes.push(v);
            }
        }

        fn wait(&mut self, id: u64, limit: Duration) -> Value {
            self.try_wait(id, limit)
                .unwrap_or_else(|| panic!("no response to {id}"))
        }

        fn respond(&mut self, id: &Value, result: Value) {
            let line = json!({"jsonrpc": "2.0", "id": id, "result": result});
            writeln!(self.w, "{line}").unwrap();
        }

        // Server-to-client requests and notifications: from the notes already collected, then from the stream.
        fn note(&mut self, limit: Duration, f: impl Fn(&Value) -> bool) -> Option<Value> {
            if let Some(i) = self.notes.iter().position(&f) {
                return Some(self.notes.remove(i));
            }
            let end = Instant::now() + limit;
            loop {
                let v = self
                    .rx
                    .recv_timeout(end.saturating_duration_since(Instant::now()))
                    .ok()?;
                if f(&v) {
                    return Some(v);
                }
                self.notes.push(v);
            }
        }

        fn start_call(&mut self, name: &str, args: Value) -> u64 {
            self.request("tools/call", json!({"name": name, "arguments": args}))
        }

        fn call(&mut self, name: &str, args: Value) -> Value {
            let id = self.start_call(name, args);
            self.wait(id, Duration::from_secs(10))["result"].clone()
        }
    }

    impl Drop for Mcp {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    fn code(r: &Value) -> &str {
        r["_meta"]["gillie/code"].as_str().unwrap_or("ok")
    }

    fn text(r: &Value) -> &str {
        r["content"][0]["text"].as_str().unwrap_or("")
    }

    fn host(root: &Path, instance_id: &str) -> FakeExt {
        let mut e = FakeExt::spawn_at(root);
        e.hello(instance_id, &hash());
        e
    }

    fn reply(ext: &mut FakeExt, call: &Value, text: &str) {
        ext.send(&json!({"type": "result", "id": call["id"], "ok": true, "content": [{"type": "text", "text": text}]}));
    }

    fn tools_list_and_noop_through_the_real_binary() {
        let root = tempfile::tempdir().unwrap();
        let real =
            std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/extension/tools.json"))
                .unwrap();
        assert_eq!(
            real,
            mcp::TOOLS_JSON,
            "rebuild: the binary embeds a stale tools.json"
        );
        let mut ext = host(root.path(), "aa");
        let mut m = Mcp::spawn(root.path(), None);
        let parsed: Value = serde_json::from_str(&real).unwrap();
        let id = m.request("initialize", json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}));
        assert_eq!(
            m.wait(id, T)["result"]["instructions"],
            parsed["instructions"]
        );
        let id = m.request("tools/list", json!({}));
        let listed = m.wait(id, T)["result"]["tools"].clone();
        let public: Vec<&Value> = parsed["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| !t["name"].as_str().unwrap().starts_with('_'))
            .collect();
        assert_eq!(listed, json!(public), "every public tool, in file order");
        assert!(
            !listed.to_string().contains("\"__noop\"")
                && !listed.to_string().contains("\"_ax_probe\""),
            "internal tools are not listed"
        );
        let id = m.request(
            "tools/call",
            json!({"name": "no_such_tool", "arguments": {}}),
        );
        assert_eq!(m.wait(id, T)["error"]["code"], -32602);

        for (args, needle) in [
            (json!({"tabId": 1}), "missing required argument \"action\""),
            (
                json!({"action": "left_click"}),
                "missing required argument \"tabId\"",
            ),
            (
                json!({"action": "fly", "tabId": 1}),
                "action must be one of",
            ),
        ] {
            let r = m.call("computer", args);
            assert_eq!(code(&r), "bad_args");
            assert!(text(&r).contains(needle), "{r}");
        }
        assert!(
            ext.recv(Duration::from_millis(200)).is_none(),
            "bad args are never forwarded"
        );

        let before = gillie::log::now_ms();
        let id = m.start_call("__noop", json!({}));
        let call = ext
            .recv_type("call", T)
            .expect("call reaches the extension");
        assert_eq!(call["tool"], "__noop");
        let sid = call["session"].as_str().unwrap();
        assert_eq!(call["id"], format!("{sid}:1"));
        let dl = call["deadline_ms"].as_u64().unwrap();
        assert!(
            dl >= before + 4900 && dl <= before + 6000,
            "deadline {dl} vs {before}"
        );
        reply(&mut ext, &call, "noop");
        let r = m.wait(id, T)["result"].clone();
        assert_eq!(
            r,
            json!({"content": [{"type": "text", "text": "noop"}], "isError": false})
        );

        assert_eq!(m.close_stdin().unwrap().code(), Some(0));
        assert_eq!(ext.recv_type("session_end", T).unwrap()["session"], sid);
    }

    fn no_browser_is_immediate() {
        let root = tempfile::tempdir().unwrap();
        let mut m = Mcp::start(root.path(), None);
        let t = Instant::now();
        let r = m.call(RO, ro());
        assert!(t.elapsed() < Duration::from_millis(500));
        assert_eq!(r["isError"], true);
        assert_eq!(code(&r), "no_browser");
        assert!(text(&r).contains("gillie doctor"));
    }

    fn results_pass_through() {
        let root = tempfile::tempdir().unwrap();
        let mut ext = host(root.path(), "aa");
        let mut m = Mcp::start(root.path(), None);

        let id = m.start_call(RO, ro());
        let c = ext.recv_type("call", T).unwrap();
        let content = json!([{"type": "text", "text": "shot"}, {"type": "image", "data": "AAAA", "mimeType": "image/jpeg"}]);
        ext.send(&json!({"type": "result", "id": c["id"], "ok": true, "content": content, "meta": {"ms": 3}}));
        assert_eq!(
            m.wait(id, T)["result"],
            json!({"content": content, "isError": false})
        );

        for (err, want_code, needle) in [
            (
                json!({"code": "no_such_element", "message": "No element found with reference: \"ref_42\"."}),
                "no_such_element",
                "No element found",
            ),
            (
                json!({"code": "not_started", "message": "queued call expired"}),
                "not_started",
                "did not run",
            ),
            (
                json!({"code": "timeout", "message": "timed out in the browser"}),
                "timeout",
                "may or may not have run",
            ),
        ] {
            let id = m.start_call(MUT, json!({}));
            let c = ext.recv_type("call", T).unwrap();
            ext.send(&json!({"type": "result", "id": c["id"], "ok": false, "error": err}));
            let r = m.wait(id, T)["result"].clone();
            assert_eq!(r["isError"], true);
            assert_eq!(code(&r), want_code);
            assert!(text(&r).contains(err["message"].as_str().unwrap()), "{r}");
            assert!(text(&r).contains(needle), "{r}");
        }

        let id = m.request("tools/call", json!({"name": RO, "arguments": [1]}));
        assert_eq!(code(&m.wait(id, T)["result"]), "bad_args");
    }

    fn deadline_comes_from_args_and_cancel_reaches_the_extension() {
        let root = tempfile::tempdir().unwrap();
        let mut ext = host(root.path(), "aa");
        let mut m = Mcp::start(root.path(), None);
        let before = gillie::log::now_ms();
        let t = Instant::now();
        let id = m.start_call(SLOW, slow(1));
        let c = ext.recv_type("call", T).unwrap();
        let dl = c["deadline_ms"].as_u64().unwrap();
        assert!(
            dl >= before + 6000 && dl <= before + 6200,
            "{dl} vs {before}"
        );
        let r = m.wait(id, Duration::from_secs(10))["result"].clone();
        let took = t.elapsed();
        assert!(
            took >= Duration::from_millis(6950) && took < Duration::from_millis(7800),
            "deadline + 1 s: {took:?}"
        );
        assert_eq!(code(&r), "timeout");
        assert!(text(&r).contains("may or may not have run"));
        let cancel = ext.recv_type("cancel", T).unwrap();
        assert_eq!(cancel["id"], c["id"]);
        ext.send(&json!({"type": "result", "id": c["id"], "ok": true, "content": []}));

        let t = Instant::now();
        let id = m.start_call(SLOW, slow(0));
        let c = ext.recv_type("call", T).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        ext.send(&json!({"type": "result", "id": c["id"], "ok": false, "error": {"code": "timeout", "message": "navigation did not finish within 300 ms"}}));
        let r = m.wait(id, T)["result"].clone();
        assert!(
            t.elapsed() < Duration::from_millis(1000),
            "the extension's own deadline reply wins"
        );
        assert!(text(&r).contains("navigation did not finish"));
    }

    fn client_cancel_becomes_cancel() {
        let root = tempfile::tempdir().unwrap();
        let mut ext = host(root.path(), "aa");
        let mut m = Mcp::start(root.path(), None);
        let id = m.start_call(MUT, json!({}));
        let c = ext.recv_type("call", T).unwrap();
        m.notify(
            "notifications/cancelled",
            json!({"requestId": id, "reason": "user"}),
        );
        assert_eq!(ext.recv_type("cancel", T).unwrap()["id"], c["id"]);
        ext.send(&json!({"type": "result", "id": c["id"], "ok": true, "content": []}));
        assert!(
            m.try_wait(id, Duration::from_millis(300)).is_none(),
            "no response after a cancel"
        );
        let id = m.start_call(RO, ro());
        let c = ext.recv_type("call", T).unwrap();
        reply(&mut ext, &c, "fine");
        assert_eq!(text(&m.wait(id, T)["result"]), "fine");
    }

    fn sigkill(a: &mut FakeExt) {
        a.kill();
    }

    // The usual death: Firefox closes the port, the host fails pending ids and exits cleanly.
    fn stdin_eof(a: &mut FakeExt) {
        a.close_stdin();
        assert_eq!(
            fake_ext::wait_timeout(&mut a.child, T).unwrap().code(),
            Some(0)
        );
    }

    fn kill_mid_call(name: &str, args: Value) -> (Value, Value, Vec<Value>) {
        end_host_mid_call(name, args, sigkill)
    }

    // End the host while `name` is in flight; returns the result and every frame the replacement host saw.
    fn end_host_mid_call(
        name: &str,
        args: Value,
        end: fn(&mut FakeExt),
    ) -> (Value, Value, Vec<Value>) {
        let root = tempfile::tempdir().unwrap();
        let mut a = host(root.path(), "aa");
        let mut m = Mcp::start(root.path(), None);
        let id = m.start_call(name, args);
        let first = a.recv_type("call", T).unwrap();
        end(&mut a);
        let mut b = host(root.path(), "aa");
        let mut seen = vec![];
        let end = Instant::now() + 3 * T;
        let r = loop {
            assert!(Instant::now() < end, "no result after the host was killed");
            if let Some(v) = m.try_wait(id, Duration::from_millis(20)) {
                break v["result"].clone();
            }
            if let Some(c) = b.recv(Duration::from_millis(20)) {
                if c["type"] == "call" {
                    reply(&mut b, &c, "retried");
                }
                seen.push(c);
            }
        };
        let id = m.start_call(RO, ro());
        let c = b.recv_type("call", T).unwrap();
        reply(&mut b, &c, "next");
        assert_eq!(
            text(&m.wait(id, T)["result"]),
            "next",
            "the call after a reconnect succeeds"
        );
        seen.push(c);
        (first, r, seen)
    }

    fn no_replay_and_readonly_retry_under_r1() {
        let (first, r, seen) = kill_mid_call(RO, ro());
        assert_eq!(text(&r), "retried");
        let r1 = format!("{}.r1", first["id"].as_str().unwrap());
        assert_eq!(seen[0]["id"], r1);
        assert_eq!(
            seen[0]["deadline_ms"], first["deadline_ms"],
            "the retry keeps the deadline"
        );

        let (first, r, seen) = kill_mid_call(MUT, json!({}));
        assert_eq!(code(&r), "browser_disconnected");
        assert!(text(&r).contains("may or may not have run"));
        let old = first["id"].as_str().unwrap();
        assert!(
            seen.iter()
                .all(|f| !f["id"].as_str().unwrap_or("").starts_with(old)),
            "mutating call replayed: {seen:?}"
        );
        assert_eq!(seen.len(), 1);

        let (first, r, seen) = end_host_mid_call(RO, ro(), stdin_eof);
        assert_eq!(
            text(&r),
            "retried",
            "a clean host exit retries readonly calls too"
        );
        assert_eq!(
            seen[0]["id"],
            format!("{}.r1", first["id"].as_str().unwrap())
        );
        let (first, r, seen) = end_host_mid_call(MUT, json!({}), stdin_eof);
        assert_eq!(code(&r), "browser_disconnected");
        let old = first["id"].as_str().unwrap();
        assert!(
            seen.iter()
                .all(|f| !f["id"].as_str().unwrap_or("").starts_with(old))
        );

        let (_, r, _) = kill_mid_call(CTX, json!({"createIfEmpty": true}));
        assert_eq!(
            code(&r),
            "browser_disconnected",
            "createIfEmpty makes it mutating"
        );
        let (first, r, seen) = kill_mid_call(CTX, json!({"createIfEmpty": false}));
        assert_eq!(text(&r), "retried");
        assert_eq!(
            seen[0]["id"],
            format!("{}.r1", first["id"].as_str().unwrap())
        );
    }

    fn version_mismatch() {
        let root = tempfile::tempdir().unwrap();
        let mut ext = FakeExt::spawn_at(root.path());
        let mut h = fake_ext::hello("aa");
        h["tools_hash"] = json!("ffffffffffffffff");
        h["ext_version"] = json!("9.9.9");
        ext.send(&h);
        assert!(fake_ext::wait_for(&ext.instance_file(), T));
        let mut m = Mcp::start(root.path(), None);
        for (name, args) in [(RO, ro()), (MUT, json!({}))] {
            let r = m.call(name, args);
            assert_eq!(code(&r), "version_mismatch");
            let t = text(&r);
            assert!(
                t.contains(env!("CARGO_PKG_VERSION"))
                    && t.contains("9.9.9")
                    && t.contains("ffffffff")
                    && t.contains(&hash()[..8]),
                "{t}"
            );
        }
        assert!(
            ext.recv(Duration::from_millis(200)).is_none(),
            "nothing is forwarded on a mismatch"
        );
    }

    fn extend_ms_extends_the_deadline_and_emits_progress() {
        let root = tempfile::tempdir().unwrap();
        let mut ext = host(root.path(), "aa");
        let mut m = Mcp::start(root.path(), None);
        let id = m.request(
            "tools/call",
            json!({"name": SLOW, "arguments": slow(0), "_meta": {"progressToken": "tok"}}),
        );
        let c = ext.recv_type("call", T).unwrap();
        ext.send(&json!({"type": "progress", "id": c["id"], "kind": "approval", "message": "waiting for approval in the Firefox window \"Gillie approval\"", "extend_ms": 2000}));
        std::thread::sleep(Duration::from_millis(6500));
        reply(&mut ext, &c, "approved");
        let r = m.wait(id, T)["result"].clone();
        assert_eq!(
            text(&r),
            "approved",
            "answered after the 5 s + 1 s cutoff the extension moved"
        );
        let p = m
            .notes
            .iter()
            .find(|n| n["method"] == "notifications/progress")
            .expect("progress");
        assert_eq!(p["params"]["progressToken"], "tok");
        assert_eq!(p["params"]["progress"], 1);
        assert!(
            p["params"]["message"]
                .as_str()
                .unwrap()
                .contains("Gillie approval")
        );
    }

    fn instance_selection_and_dedupe() {
        let root = tempfile::tempdir().unwrap();
        let mut a = host(root.path(), "aaaa");
        let mut b = FakeExt::spawn_at(root.path());
        let mut hb = fake_ext::hello("bbbb");
        hb["tools_hash"] = json!(hash());
        hb["label"] = json!("work");
        b.send(&hb);
        assert!(fake_ext::wait_for(&b.instance_file(), T));

        let r = Mcp::start(root.path(), None).call(RO, ro());
        assert_eq!(code(&r), "no_browser");
        assert!(
            text(&r).contains("aaaa")
                && text(&r).contains("bbbb")
                && text(&r).contains("GILLIE_INSTANCE"),
            "{r}"
        );

        for pick in ["bbbb", "work"] {
            let mut m = Mcp::start(root.path(), Some(pick));
            let id = m.start_call(RO, ro());
            let c = b.recv_type("call", T).unwrap();
            reply(&mut b, &c, "b");
            assert_eq!(text(&m.wait(id, T)["result"]), "b");
        }
        let r = Mcp::start(root.path(), Some("nope")).call(RO, ro());
        assert_eq!(code(&r), "no_browser");

        std::thread::sleep(Duration::from_millis(5));
        let mut a2 = host(root.path(), "aaaa");
        let mut m = Mcp::start(root.path(), Some("aaaa"));
        let id = m.start_call(RO, ro());
        let c = a2
            .recv_type("call", T)
            .expect("the newest host of an instanceId wins");
        reply(&mut a2, &c, "a2");
        assert_eq!(text(&m.wait(id, T)["result"]), "a2");
        assert!(a.recv(Duration::from_millis(100)).is_none());

        a2.kill();
        a.kill();
        let mut a3 = host(root.path(), "aaaa");
        let id = m.start_call(RO, ro());
        let c = a3
            .recv_type("call", T)
            .expect("the pin survives a host respawn");
        reply(&mut a3, &c, "a3");
        assert_eq!(text(&m.wait(id, T)["result"]), "a3");
    }

    fn every_runtime_dir_is_scanned() {
        let root = tempfile::tempdir().unwrap();
        let mut cmd = isolated(root.path());
        cmd.env_remove("XDG_RUNTIME_DIR");
        let mut ext = FakeExt::spawn_cmd(cmd, root.path());
        let mut h = fake_ext::hello("aa");
        h["tools_hash"] = json!(hash());
        ext.send(&h);
        let uid = std::os::unix::fs::MetadataExt::uid(&std::fs::metadata(root.path()).unwrap());
        // macOS has no XDG fallback: the runtime dir is always TMPDIR/gillie
        let file = if cfg!(target_os = "macos") {
            fake_ext::run_dir(root.path()).join(format!("{}.json", ext.pid()))
        } else {
            root.path()
                .join(format!("tmp/gillie-{uid}/{}.json", ext.pid()))
        };
        assert!(fake_ext::wait_for(&file, T), "no instance file in {file:?}");
        let mut m = Mcp::start(root.path(), None);
        let id = m.start_call(RO, ro());
        let c = ext.recv_type("call", T).unwrap();
        reply(&mut ext, &c, "fallback");
        assert_eq!(text(&m.wait(id, T)["result"]), "fallback");
    }

    fn labelled(root: &Path, id: &str, label: &str) -> FakeExt {
        let mut e = FakeExt::spawn_at(root);
        let mut h = fake_ext::hello(id);
        h["tools_hash"] = json!(hash());
        h["label"] = json!(label);
        e.send(&h);
        assert!(fake_ext::wait_for(&e.instance_file(), T));
        e
    }

    fn routed_to(m: &mut Mcp, ext: &mut FakeExt, tag: &str) {
        let id = m.start_call(RO, ro());
        let c = ext
            .recv_type("call", T)
            .unwrap_or_else(|| panic!("call did not reach {tag}"));
        reply(ext, &c, tag);
        assert_eq!(text(&m.wait(id, T)["result"]), tag);
    }

    fn browser_selection_tools() {
        let root = tempfile::tempdir().unwrap();
        let mut a = labelled(root.path(), "aaaa", "default-release");
        let mut b = labelled(root.path(), "bbbb", "work");
        let mut m = Mcp::start(root.path(), None);

        let list = |m: &mut Mcp| -> Vec<Value> {
            let r = m.call("list_connected_browsers", json!({}));
            let mut v: Vec<Value> = serde_json::from_str(text(&r)).unwrap();
            v.sort_by_key(|r| r["deviceId"].as_str().unwrap().to_string());
            v
        };
        let rows = list(&mut m);
        assert_eq!(rows.len(), 2);
        assert_eq!(
            (&rows[0]["deviceId"], &rows[1]["name"]),
            (&json!("aaaa"), &json!("work"))
        );
        assert!(
            rows.iter()
                .all(|r| r["inUse"] == false && r["isLocal"] == true)
        );
        let r = m.call(RO, ro());
        assert_eq!(code(&r), "no_browser");
        assert!(text(&r).contains("select_browser"), "{r}");

        let r = m.call("select_browser", json!({"deviceId": "bbbb"}));
        assert_eq!(r["isError"], false, "{r}");
        routed_to(&mut m, &mut b, "b");
        assert_eq!(list(&mut m)[1]["inUse"], true);

        m.call("select_browser", json!({"deviceId": "aaaa"}));
        assert!(
            b.recv_type("session_end", T).is_some(),
            "the old link is closed"
        );
        routed_to(&mut m, &mut a, "a");
        m.call("select_browser", json!({"deviceId": "work"}));
        routed_to(&mut m, &mut b, "b again");
        let r = m.call("select_browser", json!({"deviceId": "nope"}));
        assert_eq!(code(&r), "no_browser");
        routed_to(&mut m, &mut b, "the pin is kept after a bad select");

        let r = m.call("switch_browser", json!({"deviceId": "aaaa"}));
        assert_eq!(r["isError"], false, "{r}");
        routed_to(&mut m, &mut a, "switch with an id is select");

        let id = m.request(
            "tools/call",
            json!({"name": "switch_browser", "arguments": {}, "_meta": {"progressToken": 5}}),
        );
        let ca = a.recv_type("call", T).unwrap();
        let cb = b.recv_type("call", T).unwrap();
        for c in [&ca, &cb] {
            assert_eq!(c["tool"], "switch_browser");
            assert_eq!(c["args"], json!({}));
        }
        assert_ne!(ca["id"], cb["id"]);
        b.send(&json!({"type": "progress", "id": cb["id"], "kind": "approval", "message": "confirm in the Gillie popup", "extend_ms": 1000}));
        reply(&mut b, &cb, "confirmed");
        let r = m.wait(id, T)["result"].clone();
        assert_eq!(r["isError"], false, "{r}");
        assert!(text(&r).contains("bbbb"), "{r}");
        assert!(
            m.notes
                .iter()
                .any(|n| n["params"]["message"] == "confirm in the Gillie popup")
        );
        assert_eq!(a.recv_type("cancel", T).unwrap()["id"], ca["id"]);
        assert!(a.recv_type("session_end", T).is_some());
        routed_to(&mut m, &mut b, "switched");

        let id = m.start_call("switch_browser", json!({}));
        for e in [&mut a, &mut b] {
            let c = e.recv_type("call", T).unwrap();
            e.send(&json!({"type": "result", "id": c["id"], "ok": false, "error": {"code": "permission_denied", "message": "the user did not confirm"}}));
        }
        let r = m.wait(id, T)["result"].clone();
        assert_eq!(code(&r), "permission_denied");
        routed_to(&mut m, &mut b, "a failed switch keeps the link");
    }

    fn reassemble(ext: &mut FakeExt) -> Value {
        let mut bytes = Vec::new();
        loop {
            let c = ext.recv_type("chunk", T).expect("chunk frame");
            bytes.extend(STANDARD.decode(c["b64"].as_str().unwrap()).unwrap());
            if c["seq"].as_u64().unwrap() + 1 == c["total"].as_u64().unwrap() {
                return serde_json::from_slice(&bytes).unwrap();
            }
        }
    }

    fn file_upload_reads_and_chunks() {
        let root = tempfile::tempdir().unwrap();
        let mut ext = host(root.path(), "aa");
        let mut m = Mcp::start(root.path(), None);
        let data: Vec<u8> = (0..3_000_000u32).map(|i| (i % 251) as u8).collect();
        let p = root.path().join("home/big.bin");
        std::fs::write(&p, &data).unwrap();
        let id = m.start_call(
            "file_upload",
            json!({"paths": [p], "ref": "ref_2", "tabId": 1}),
        );
        let call = reassemble(&mut ext);
        assert_eq!(call["tool"], "file_upload");
        assert!(call["args"].get("paths").is_none());
        let f = &call["args"]["files"][0];
        assert_eq!(
            (&f["name"], &f["size"]),
            (&json!("big.bin"), &json!(3_000_000))
        );
        assert_eq!(f["type"], "application/octet-stream");
        assert_eq!(STANDARD.decode(f["b64"].as_str().unwrap()).unwrap(), data);
        reply(
            &mut ext,
            &call,
            "Uploaded 1 file(s) to ref_2: big.bin (2930 KB)",
        );
        assert!(text(&m.wait(id, T)["result"]).starts_with("Uploaded 1 file"));

        let env = root.path().join("home/.env");
        std::fs::write(&env, "A=1").unwrap();
        let r = m.call(
            "file_upload",
            json!({"paths": [env], "ref": "ref_2", "tabId": 1}),
        );
        assert_eq!(code(&r), "bad_args");
        assert!(text(&r).contains("credential-like"));
        assert!(
            ext.recv(Duration::from_millis(200)).is_none(),
            "nothing forwarded"
        );
    }

    fn gif_export_is_written_by_the_host() {
        let root = tempfile::tempdir().unwrap();
        let mut ext = host(root.path(), "aa");
        let mut m = Mcp::start(root.path(), None);
        let gif = b"GIF89a\x01\x00\x01\x00;";
        let id = m.start_call(
            "gif_creator",
            json!({"action": "export", "tabId": 1, "filename": "demo"}),
        );
        let c = ext.recv_type("call", T).unwrap();
        ext.send(&json!({"type": "result", "id": c["id"], "ok": true,
        "content": [{"type": "text", "text": "Exported GIF (2 frames, 10x10, 1 KB)"}],
        "host_hook": {"save_gif": {"filename": "demo.gif", "data": STANDARD.encode(gif)}}}));
        let r = m.wait(id, T)["result"].clone();
        let path = fake_ext::run_dir(root.path()).join("gifs/demo.gif");
        assert_eq!(
            r["content"],
            json!([{"type": "text", "text": format!("Exported GIF (2 frames, 10x10, 1 KB) to {}", path.display())}])
        );
        assert_eq!(std::fs::read(&path).unwrap(), gif);

        let id = m.start_call(
            "gif_creator",
            json!({"action": "export", "tabId": 1, "download": true}),
        );
        let c = ext.recv_type("call", T).unwrap();
        reply(
            &mut ext,
            &c,
            "Exported GIF (2 frames, 10x10, 1 KB) to /dl/x.gif",
        );
        assert_eq!(
            text(&m.wait(id, T)["result"]),
            "Exported GIF (2 frames, 10x10, 1 KB) to /dl/x.gif"
        );
    }

    fn approval_progress(ext: &mut FakeExt, c: &Value, protected: bool) {
        ext.send(
            &json!({"type": "progress", "id": c["id"], "kind": "approval", "extend_ms": 2000,
        "message": "waiting for approval in the Firefox window \"Gillie approval\"",
        "elicit": {"message": "Allow click on shop.example?", "protected": protected}}),
        );
    }

    fn elicitation_is_gated_twice() {
        let elicit = |v: &Value| v["method"] == "elicitation/create";
        let root = tempfile::tempdir().unwrap();
        let mut ext = host(root.path(), "aa");
        let mut m = Mcp::start_with(root.path(), None, json!({"elicitation": {}}));

        let id = m.start_call(MUT, json!({}));
        let c = ext.recv_type("call", T).unwrap();
        approval_progress(&mut ext, &c, false);
        let q = m.note(T, elicit).expect("elicitation/create");
        assert_eq!(q["params"]["message"], "Allow click on shop.example?");
        assert_eq!(
            q["params"]["requestedSchema"]["properties"]["decision"]["enum"],
            json!(["once", "always", "deny"])
        );
        m.respond(
            &q["id"],
            json!({"action": "accept", "content": {"decision": "always"}}),
        );
        let a = ext.recv_type("approval_answer", T).unwrap();
        assert_eq!((&a["id"], &a["decision"]), (&c["id"], &json!("always")));
        reply(&mut ext, &c, "clicked");
        assert_eq!(text(&m.wait(id, T)["result"]), "clicked");

        let id = m.start_call(MUT, json!({}));
        let c = ext.recv_type("call", T).unwrap();
        approval_progress(&mut ext, &c, false);
        let q = m.note(T, elicit).unwrap();
        reply(&mut ext, &c, "answered in Firefox");
        m.wait(id, T);
        let cancel = m
            .note(T, |v| v["method"] == "notifications/cancelled")
            .expect("the elicitation is withdrawn");
        assert_eq!(cancel["params"]["requestId"], q["id"]);

        let id = m.start_call(MUT, json!({}));
        let c = ext.recv_type("call", T).unwrap();
        approval_progress(&mut ext, &c, false);
        let q = m.note(T, elicit).unwrap();
        m.respond(&q["id"], json!({"action": "decline"}));
        assert_eq!(
            ext.recv_type("approval_answer", T).unwrap()["decision"],
            "deny"
        );
        reply(&mut ext, &c, "x");
        m.wait(id, T);

        let id = m.start_call(MUT, json!({}));
        let c = ext.recv_type("call", T).unwrap();
        approval_progress(&mut ext, &c, true);
        reply(&mut ext, &c, "protected");
        m.wait(id, T);
        assert!(
            m.note(Duration::from_millis(200), elicit).is_none(),
            "never for protected inputs"
        );

        let mut plain = Mcp::start(root.path(), None);
        let id = plain.start_call(MUT, json!({}));
        let c = ext.recv_type("call", T).unwrap();
        approval_progress(&mut ext, &c, false);
        reply(&mut ext, &c, "no capability");
        plain.wait(id, T);
        assert!(
            plain.note(Duration::from_millis(200), elicit).is_none(),
            "client without the capability"
        );
    }

    const RUN_LIMIT: Duration = Duration::from_secs(60);

    pub fn main() {
        let tests: &[(&str, fn())] = &[
            (
                "tools_list_and_noop_through_the_real_binary",
                tools_list_and_noop_through_the_real_binary,
            ),
            ("no_browser_is_immediate", no_browser_is_immediate),
            ("results_pass_through", results_pass_through),
            (
                "deadline_comes_from_args_and_cancel_reaches_the_extension",
                deadline_comes_from_args_and_cancel_reaches_the_extension,
            ),
            ("client_cancel_becomes_cancel", client_cancel_becomes_cancel),
            (
                "no_replay_and_readonly_retry_under_r1",
                no_replay_and_readonly_retry_under_r1,
            ),
            ("version_mismatch", version_mismatch),
            (
                "extend_ms_extends_the_deadline_and_emits_progress",
                extend_ms_extends_the_deadline_and_emits_progress,
            ),
            (
                "instance_selection_and_dedupe",
                instance_selection_and_dedupe,
            ),
            ("every_runtime_dir_is_scanned", every_runtime_dir_is_scanned),
            ("browser_selection_tools", browser_selection_tools),
            ("file_upload_reads_and_chunks", file_upload_reads_and_chunks),
            (
                "gif_export_is_written_by_the_host",
                gif_export_is_written_by_the_host,
            ),
            ("elicitation_is_gated_twice", elicitation_is_gated_twice),
        ];
        let filter: Vec<String> = std::env::args()
            .skip(1)
            .filter(|a| !a.starts_with('-'))
            .collect();
        let (tx, rx) = mpsc::channel();
        let mut pending: Vec<&str> = vec![];
        for &(n, f) in tests
            .iter()
            .filter(|(n, _)| filter.is_empty() || filter.iter().any(|f| n.contains(f.as_str())))
        {
            let tx = tx.clone();
            pending.push(n);
            std::thread::spawn(move || {
                let ok = std::panic::catch_unwind(f).is_ok();
                let _ = tx.send((n, ok));
            });
        }
        let end = Instant::now() + RUN_LIMIT;
        let mut failed = 0;
        while !pending.is_empty() {
            let Ok((n, ok)) = rx.recv_timeout(end.saturating_duration_since(Instant::now())) else {
                break;
            };
            pending.retain(|p| *p != n);
            println!("test {n} ... {}", if ok { "ok" } else { "FAILED" });
            failed += usize::from(!ok);
        }
        for n in &pending {
            println!("test {n} ... TIMED OUT after {RUN_LIMIT:?}");
        }
        failed += pending.len();
        println!("mcp_end_to_end: {failed} failed");
        std::process::exit(i32::from(failed > 0));
    }
}
