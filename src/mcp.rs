use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::net::Shutdown;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::frame::{read_frame, write_frame};
use crate::hooks;
use crate::host::DISCONNECTED;
use crate::ipc::{self, Instance, Stream};
use crate::log::{log, now_ms};
use crate::proto::PROTO;

pub const TOOLS_JSON: &str = include_str!("../extension/tools.json");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const LATE_GRACE: Duration = Duration::from_secs(1);
const EXTEND_CAP_MS: u64 = 120_000;
const DEFAULT_GRACE_MS: f64 = 1000.0;
pub const NO_BROWSER: &str =
    "Firefox not connected — is the Gillie extension installed and enabled? Run `gillie doctor`.";

pub fn tools_hash(tools_json: &str) -> String {
    ipc::hex(&Sha256::digest(tools_json.as_bytes()))
}

pub struct Config {
    pub tools_json: String,
    pub dirs: Vec<PathBuf>,
    pub instance: Option<String>,
}

impl Config {
    pub fn from_env() -> Self {
        Config {
            tools_json: TOOLS_JSON.into(),
            dirs: ipc::runtime_dirs(),
            instance: std::env::var("GILLIE_INSTANCE")
                .ok()
                .filter(|s| !s.is_empty()),
        }
    }
}

pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

// Rule shapes: ARCHITECTURE.md §3.4. Unknown or missing rules count as mutating, so they are never retried.
pub fn readonly(rule: &Value, args: &Value) -> bool {
    match rule {
        Value::Bool(b) => *b,
        Value::Object(o) => {
            let action = args["action"].as_str();
            let in_action = o.get("action_in").is_none_or(|l| {
                l.as_array()
                    .is_some_and(|l| action.is_some_and(|a| l.iter().any(|x| x == a)))
            });
            let unless = o
                .get("unless")
                .and_then(Value::as_array)
                .is_some_and(|l| l.iter().filter_map(Value::as_str).any(|k| truthy(&args[k])));
            in_action && !unless
        }
        _ => false,
    }
}

// Returns (deadline ms, max ms). With `per_char_ms`, `arg` is a count (string length or number) added to the
// default; otherwise `arg` is a duration: value × `arg_scale_ms` + `grace_ms`.
pub fn timeout_ms(rule: &Value, args: &Value) -> (u64, u64) {
    let mut r = rule.as_object().cloned().unwrap_or_default();
    if let Some(sub) = args["action"]
        .as_str()
        .and_then(|a| rule["by_action"].get(a))
        .and_then(Value::as_object)
    {
        r.extend(sub.clone());
    }
    let num = |k: &str| r.get(k).and_then(Value::as_f64).filter(|x| *x >= 0.0);
    let default = num("default_ms").unwrap_or(30_000.0);
    let max = num("max_ms").unwrap_or(default).max(default);
    let arg = r.get("arg").and_then(Value::as_str).map(|a| &args[a]);
    let n = arg.and_then(|v| {
        v.as_str()
            .map(|s| s.chars().count() as f64)
            .or_else(|| v.as_f64())
    });
    let ms = match (num("per_char_ms"), n.filter(|n| *n >= 0.0)) {
        (Some(per), Some(n)) => default + per * n,
        (None, Some(n)) if arg.is_some_and(Value::is_number) => {
            n * num("arg_scale_ms").unwrap_or(1.0) + num("grace_ms").unwrap_or(DEFAULT_GRACE_MS)
        }
        _ => default,
    };
    (ms.clamp(default, max) as u64, max as u64)
}

// Required keys and enums only; the extension checks the rest per action.
pub fn check_args(schema: &Value, args: &Value) -> Option<String> {
    let required = schema["required"].as_array().into_iter().flatten();
    if let Some(k) = required
        .filter_map(Value::as_str)
        .find(|k| args.get(k).is_none_or(Value::is_null))
    {
        return Some(format!("missing required argument \"{k}\"; not executed"));
    }
    args.as_object()?.iter().find_map(|(k, v)| {
        let allowed = schema["properties"][k]["enum"].as_array()?;
        (!allowed.contains(v)).then(|| {
            format!(
                "{k} must be one of {}; got {v}; not executed",
                Value::from(allowed.clone())
            )
        })
    })
}

pub fn tool_error(code: &str, message: &str) -> Value {
    let mut text = if message.is_empty() {
        code.to_string()
    } else {
        message.to_string()
    };
    match code {
        "not_started" if !text.contains("not executed") && !text.contains("did not run") => {
            text.push_str(" (the call did not run; it is safe to retry)")
        }
        "timeout" | "cancelled" | "browser_disconnected"
            if !text.contains("may or may not have run") && !text.contains("may have run") =>
        {
            text.push_str(
                " — the action may or may not have run; check with read_page/screenshot before retrying",
            )
        }
        _ => {}
    }
    json!({"content": [{"type": "text", "text": text}], "isError": true, "_meta": {"gillie/code": code}})
}

fn convert(v: &Value) -> Value {
    if v["ok"] == true {
        return json!({"content": v.get("content").cloned().unwrap_or_else(|| json!([])), "isError": false});
    }
    let e = &v["error"];
    tool_error(
        e["code"].as_str().unwrap_or("internal"),
        e["message"].as_str().unwrap_or(""),
    )
}

struct Link {
    epoch: u64,
    instance: String,
    w: Mutex<Stream>,
    welcome: Value,
    alive: AtomicBool,
}

impl Link {
    fn send(&self, v: &Value) -> io::Result<()> {
        write_frame(
            &mut *self.w.lock().unwrap(),
            &serde_json::to_vec(v).unwrap(),
        )
    }

    fn close(&self) {
        self.alive.store(false, Ordering::SeqCst);
        let _ = self.w.lock().unwrap().shutdown(Shutdown::Both);
    }
}

fn ok_text(text: String) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": false})
}

enum Refused {
    Stale,
    Other(&'static str, String),
}

type Waiters = Mutex<HashMap<String, (u64, Sender<Value>)>>;

struct Shared {
    cfg: Config,
    hash: String,
    tools: Vec<Value>,
    session: String,
    seq: AtomicU64,
    epoch: AtomicU64,
    out: Mutex<Box<dyn Write + Send>>,
    link: Mutex<Option<Arc<Link>>>,
    waiters: Arc<Waiters>,
    calls: Mutex<HashMap<String, Sender<Value>>>,
    pin: Mutex<Option<String>>,
    elicit: AtomicBool,
    asks: Mutex<HashMap<String, Sender<Value>>>,
    ask_seq: AtomicU64,
}

// S20: an approval may also be asked in the MCP client with elicitation/create. Two gates: the client declared the
// capability, and the extension put `elicit` on the progress (its per-profile opt-in, never for protected inputs).
struct Ask<'a> {
    sh: &'a Shared,
    req: Option<String>,
}

impl Ask<'_> {
    fn start(&mut self, v: &Value, tx: &Sender<Value>) {
        let e = &v["elicit"];
        let Some(message) = e["message"].as_str() else {
            return;
        };
        if self.req.is_some()
            || v["kind"] != "approval"
            || e["protected"] == true
            || !self.sh.elicit.load(Ordering::SeqCst)
        {
            return;
        }
        let req = format!(
            "ffa-{}",
            self.sh.ask_seq.fetch_add(1, Ordering::Relaxed) + 1
        );
        self.sh.asks.lock().unwrap().insert(req.clone(), tx.clone());
        self.sh.send(
            &json!({"jsonrpc": "2.0", "id": req, "method": "elicitation/create", "params": {
            "message": message,
            "requestedSchema": {"type": "object", "properties": {"decision": {
                "type": "string", "title": "Decision", "enum": ["once", "always", "deny"],
                "enumNames": ["Allow once", "Always allow on this site", "Deny"]}},
            "required": ["decision"]}}}),
        );
        self.req = Some(req);
    }

    // decline means deny; cancel (dismissed) leaves the decision to the Firefox window.
    fn answer(&mut self, v: &Value) -> Option<&'static str> {
        if v["req"].as_str() != self.req.as_deref() {
            return None;
        }
        self.req = None;
        let r = &v["reply"]["result"];
        match (r["action"].as_str(), r["content"]["decision"].as_str()) {
            (Some("accept"), Some("once")) => Some("once"),
            (Some("accept"), Some("always")) => Some("always"),
            (Some("accept"), Some("deny")) | (Some("decline"), _) => Some("deny"),
            _ => None,
        }
    }

    fn withdraw(&mut self) {
        if let Some(req) = self.req.take() {
            self.sh.asks.lock().unwrap().remove(&req);
            self.sh.send(
                &json!({"jsonrpc": "2.0", "method": "notifications/cancelled",
                "params": {"requestId": req, "reason": "the approval was settled in Firefox"}}),
            );
        }
    }
}

impl Drop for Ask<'_> {
    fn drop(&mut self) {
        self.withdraw();
    }
}

pub fn run() -> i32 {
    serve(
        Config::from_env(),
        io::stdin().lock(),
        Box::new(io::stdout()),
    );
    0
}

pub fn serve(cfg: Config, input: impl BufRead, out: Box<dyn Write + Send>) {
    let parsed: Value = serde_json::from_str(&cfg.tools_json).expect("tools.json parses");
    let tools = parsed["tools"].as_array().cloned().unwrap_or_default();
    let instructions = parsed["instructions"].clone();
    // internal tools (__noop, _ax_probe) stay callable by name for the test harness but are not advertised
    let listed: Vec<&Value> = tools
        .iter()
        .filter(|t| !t["name"].as_str().unwrap_or("").starts_with('_'))
        .collect();
    let listed = json!({ "tools": listed });
    let sh = Arc::new(Shared {
        hash: tools_hash(&cfg.tools_json),
        cfg,
        tools,
        session: ipc::random_hex(8),
        seq: AtomicU64::new(0),
        epoch: AtomicU64::new(0),
        out: Mutex::new(out),
        link: Mutex::new(None),
        waiters: Arc::default(),
        calls: Mutex::new(HashMap::new()),
        pin: Mutex::new(None),
        elicit: AtomicBool::new(false),
        asks: Mutex::new(HashMap::new()),
        ask_seq: AtomicU64::new(0),
    });
    log(&format!("mcp start session={}", sh.session));
    for line in input.lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            sh.reply_err(Value::Null, -32700, "parse error");
            continue;
        };
        let id = msg.get("id").cloned();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        match (msg["method"].as_str(), id) {
            (Some("initialize"), Some(id)) => {
                let version = params["protocolVersion"].as_str().unwrap_or("2025-06-18");
                let mut r = json!({
                    "protocolVersion": version,
                    "capabilities": {"tools": {"listChanged": false}},
                    "serverInfo": {"name": "gillie", "version": VERSION},
                });
                if instructions.is_string() {
                    r["instructions"] = instructions.clone();
                }
                sh.elicit.store(
                    params["capabilities"]["elicitation"].is_object(),
                    Ordering::SeqCst,
                );
                sh.reply(id, r);
            }
            (Some("ping"), Some(id)) => sh.reply(id, json!({})),
            (Some("tools/list"), Some(id)) => sh.reply(id, listed.clone()),
            (Some("tools/call"), Some(id)) => {
                let name = params["name"].as_str().unwrap_or("");
                if !sh.tools.iter().any(|t| t["name"] == name) {
                    sh.reply_err(id, -32602, &format!("Unknown tool: {name}"));
                    continue;
                }
                let (tx, rx) = mpsc::channel();
                sh.calls.lock().unwrap().insert(id.to_string(), tx.clone());
                let sh = sh.clone();
                std::thread::spawn(move || sh.call(id, &params, tx, rx));
            }
            (Some("notifications/cancelled"), None) => {
                let key = params["requestId"].to_string();
                if let Some(tx) = sh.calls.lock().unwrap().get(&key) {
                    let _ = tx.send(json!({"type": "_cancel"}));
                }
            }
            (Some(m), Some(id)) => sh.reply_err(id, -32601, &format!("method not found: {m}")),
            (None, Some(id)) => {
                let tx = id.as_str().and_then(|k| sh.asks.lock().unwrap().remove(k));
                if let Some(tx) = tx {
                    let _ = tx.send(json!({"type": "_elicit", "req": id, "reply": msg}));
                }
            }
            _ => {}
        }
    }
    log(&format!("mcp exit session={}", sh.session));
}

impl Shared {
    fn send(&self, v: &Value) {
        let mut line = serde_json::to_vec(v).unwrap();
        line.push(b'\n');
        let mut out = self.out.lock().unwrap();
        let _ = out.write_all(&line).and_then(|()| out.flush());
    }

    fn reply(&self, id: Value, result: Value) {
        self.send(&json!({"jsonrpc": "2.0", "id": id, "result": result}));
    }

    fn reply_err(&self, id: Value, code: i32, message: &str) {
        self.send(
            &json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}),
        );
    }

    fn call(&self, rpc_id: Value, params: &Value, tx: Sender<Value>, rx: Receiver<Value>) {
        let res = catch_unwind(AssertUnwindSafe(|| self.forward(params, &tx, &rx)));
        self.calls.lock().unwrap().remove(&rpc_id.to_string());
        match res {
            Ok(Some(r)) => self.reply(rpc_id, r),
            Ok(None) => {}
            Err(_) => self.reply(
                rpc_id,
                tool_error("internal", "internal error in gillie mcp"),
            ),
        }
    }

    // None means the client cancelled: MCP says no response is sent then.
    fn forward(&self, params: &Value, tx: &Sender<Value>, rx: &Receiver<Value>) -> Option<Value> {
        let name = params["name"].as_str().unwrap_or("");
        let tool = self.tools.iter().find(|t| t["name"] == name)?;
        let args = match params.get("arguments") {
            None | Some(Value::Null) => json!({}),
            Some(a @ Value::Object(_)) => a.clone(),
            Some(_) => return Some(tool_error("bad_args", "arguments must be an object")),
        };
        if let Some(m) = check_args(&tool["inputSchema"], &args) {
            return Some(tool_error("bad_args", &m));
        }
        let meta = &tool["_meta"];
        let (mut timeout, mut max) = timeout_ms(&meta["gillie/timeout"], &args);
        let token = params["_meta"]["progressToken"].clone();
        match (name, args["deviceId"].as_str()) {
            ("list_connected_browsers", _) => return Some(self.list_browsers()),
            ("select_browser" | "switch_browser", Some(d)) => return Some(self.select(d)),
            ("switch_browser", None) => return self.switch(timeout, max, &token, tx, rx),
            _ => {}
        }
        let args = if name == "file_upload" {
            match hooks::upload_args(&args) {
                Ok(a) => a,
                Err(m) => return Some(tool_error("bad_args", &m)),
            }
        } else {
            args
        };
        let mut ro = readonly(&meta["gillie/readonly"], &args);
        if name == "browser_batch" {
            match hooks::batch(&self.tools, &args) {
                Ok(b) => (timeout, max, ro) = (b.timeout_ms, hooks::BATCH_CAP_MS, b.readonly),
                Err(m) => return Some(tool_error("bad_args", &m)),
            }
        }
        let save = hooks::wants_save(name, &args);
        let gif = hooks::wants_gif(name, &args);
        let mut ask = Ask {
            sh: self,
            req: None,
        };
        let start = Instant::now();
        let deadline_ms = now_ms() + timeout;
        let mut deadline = start + Duration::from_millis(timeout);
        let cap = start + Duration::from_millis(max + EXTEND_CAP_MS);
        let base = self.next_id();
        let mut id = base.clone();
        let mut progress = 0u64;
        let finish = |id: &str, r: Value| {
            let code = r["_meta"]["gillie/code"]
                .as_str()
                .unwrap_or("ok")
                .to_string();
            log(&format!(
                "call {id} {name} -> {code} {}ms",
                start.elapsed().as_millis()
            ));
            Some(r)
        };
        loop {
            let link = match if id == base {
                self.link()
            } else {
                self.link_until(deadline)
            } {
                Ok(l) => l,
                Err(e) => return finish(&id, e),
            };
            if link.welcome["tools_hash"] != self.hash.as_str() {
                return finish(&id, self.mismatch(&link.welcome));
            }
            let registered = {
                let mut w = self.waiters.lock().unwrap();
                let alive = link.alive.load(Ordering::SeqCst);
                if alive {
                    w.insert(id.clone(), (link.epoch, tx.clone()));
                }
                alive
            };
            let frame = json!({"type": "call", "id": id, "session": self.session, "tool": name,
                "args": args, "deadline_ms": deadline_ms});
            let mut connected = registered && link.send(&frame).is_ok();
            while connected {
                let limit = deadline + LATE_GRACE;
                let left = limit.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    let _ = link.send(&json!({"type": "cancel", "id": id}));
                    self.unwait(&id);
                    let msg = format!(
                        "timed out after {} ms waiting for the browser",
                        start.elapsed().as_millis()
                    );
                    return finish(&id, tool_error("timeout", &msg));
                }
                let v = match rx.recv_timeout(left) {
                    Ok(v) => v,
                    Err(RecvTimeoutError::Timeout) => continue,
                    Err(RecvTimeoutError::Disconnected) => break,
                };
                match v["type"].as_str().unwrap_or("") {
                    // The host's own goodbye on exit (ARCHITECTURE §2.3): treat it as the link dropping.
                    "result" if v["error"]["code"] == "browser_disconnected" => {
                        link.alive.store(false, Ordering::SeqCst);
                        connected = false;
                    }
                    "result" => {
                        self.unwait(&id);
                        let mut r = convert(&v);
                        if save {
                            r = hooks::save_shot(r, &hooks::shots_dir()).unwrap_or_else(|e| {
                                tool_error(
                                    "internal",
                                    &format!("could not save the screenshot: {e:#}"),
                                )
                            });
                        }
                        if gif {
                            let hook = &v["host_hook"]["save_gif"];
                            r = hooks::save_gif(r, hook, &hooks::gifs_dir()).unwrap_or_else(|e| {
                                tool_error("internal", &format!("could not write the GIF: {e:#}"))
                            });
                        }
                        return finish(&id, r);
                    }
                    "progress" => {
                        if let Some(ext) = v["extend_ms"].as_u64() {
                            deadline = (deadline + Duration::from_millis(ext)).min(cap);
                        }
                        self.progress(&token, &mut progress, &v);
                        if v["kind"] == "approval" {
                            ask.start(&v, tx);
                        } else {
                            ask.withdraw();
                        }
                    }
                    "_elicit" => {
                        if let Some(d) = ask.answer(&v) {
                            let _ = link
                                .send(&json!({"type": "approval_answer", "id": id, "decision": d}));
                        }
                    }
                    "_cancel" => {
                        let _ = link.send(&json!({"type": "cancel", "id": id}));
                        self.unwait(&id);
                        finish(&id, tool_error("cancelled", "cancelled by the client"));
                        return None;
                    }
                    "_disconnected" if v["epoch"] == link.epoch => connected = false,
                    _ => {}
                }
            }
            self.unwait(&id);
            ask.withdraw();
            if ro && id == base && Instant::now() < deadline {
                id = format!("{base}.r1");
                log(&format!(
                    "call {base} {name}: link lost, retrying readonly call as {id}"
                ));
                continue;
            }
            return finish(&id, tool_error("browser_disconnected", DISCONNECTED));
        }
    }

    fn next_id(&self) -> String {
        format!(
            "{}:{}",
            self.session,
            self.seq.fetch_add(1, Ordering::Relaxed) + 1
        )
    }

    fn progress(&self, token: &Value, n: &mut u64, v: &Value) {
        if token.is_null() {
            return;
        }
        *n += 1;
        let mut p = json!({"progressToken": token, "progress": *n});
        if let Some(m) = v["message"].as_str() {
            p["message"] = json!(m);
        }
        self.send(&json!({"jsonrpc": "2.0", "method": "notifications/progress", "params": p}));
    }

    fn current(&self) -> Option<Arc<Link>> {
        self.link
            .lock()
            .unwrap()
            .clone()
            .filter(|l| l.alive.load(Ordering::SeqCst))
    }

    fn list_browsers(&self) -> Value {
        let insts = ipc::scan(&self.cfg.dirs);
        let pin = self.pin.lock().unwrap().clone();
        let in_use = self.current().map(|l| l.instance.clone()).or(pin);
        ok_text(hooks::browsers(&insts, in_use.as_deref()).to_string())
    }

    // The pin is an instanceId, so it survives host respawns; the link is dropped only when it points elsewhere.
    fn select(&self, want: &str) -> Value {
        let insts = ipc::scan(&self.cfg.dirs);
        let inst = match hooks::find_browser(&insts, want) {
            Ok(i) => i,
            Err(m) => return tool_error("no_browser", &m),
        };
        let id = inst.instance_id().to_string();
        *self.pin.lock().unwrap() = Some(id.clone());
        let old = {
            let mut cur = self.link.lock().unwrap();
            if cur.as_ref().is_some_and(|l| l.instance != id) {
                cur.take()
            } else {
                None
            }
        };
        if let Some(l) = old {
            l.close();
        }
        log(&format!("session {} pinned to {id}", self.session));
        ok_text(format!(
            "Selected browser {}. This session's calls now go to it.",
            inst.describe()
        ))
    }

    // switch_browser without a deviceId: every connected browser asks its user; the first to confirm wins.
    fn switch(
        &self,
        timeout: u64,
        max: u64,
        token: &Value,
        tx: &Sender<Value>,
        rx: &Receiver<Value>,
    ) -> Option<Value> {
        let start = Instant::now();
        let mut deadline = start + Duration::from_millis(timeout);
        let cap = start + Duration::from_millis(max + EXTEND_CAP_MS);
        let deadline_ms = now_ms() + timeout;
        let base = self.next_id();
        let current = self.current();
        let mut mismatch = None;
        let mut links: Vec<(String, Arc<Link>, Instance)> = Vec::new();
        for (k, inst) in ipc::scan(&self.cfg.dirs).into_iter().enumerate() {
            let link = match &current {
                Some(l) if l.instance == inst.instance_id() => l.clone(),
                _ => match self.connect(&inst) {
                    Ok(l) => l,
                    Err(Refused::Stale) => {
                        inst.remove();
                        continue;
                    }
                    Err(Refused::Other(..)) => continue,
                },
            };
            let id = format!("{base}.b{k}");
            if link.welcome["tools_hash"] != self.hash.as_str() {
                mismatch = Some(self.mismatch(&link.welcome));
                links.push((id, link, inst));
                continue;
            }
            let alive = {
                let mut w = self.waiters.lock().unwrap();
                let alive = link.alive.load(Ordering::SeqCst);
                if alive {
                    w.insert(id.clone(), (link.epoch, tx.clone()));
                }
                alive
            };
            let frame = json!({"type": "call", "id": id, "session": self.session, "tool": "switch_browser",
                "args": {}, "deadline_ms": deadline_ms});
            if alive && link.send(&frame).is_ok() {
                links.push((id, link, inst));
            } else {
                self.unwait(&id);
            }
        }
        let mut open: Vec<bool> = links
            .iter()
            .map(|(id, _, _)| self.waiters.lock().unwrap().contains_key(id))
            .collect();
        let (mut last, mut progress) = (None, 0u64);
        let outcome = loop {
            if !open.contains(&true) {
                break Err(last
                    .or(mismatch.clone())
                    .unwrap_or_else(|| tool_error("no_browser", NO_BROWSER)));
            }
            let left = (deadline + LATE_GRACE).saturating_duration_since(Instant::now());
            if left.is_zero() {
                break Err(tool_error(
                    "timeout",
                    "no browser confirmed the switch in time; nothing was switched",
                ));
            }
            let v = match rx.recv_timeout(left) {
                Ok(v) => v,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => {
                    break Err(tool_error("internal", "switch_browser lost its channel"));
                }
            };
            let ty = v["type"].as_str().unwrap_or("");
            let k = links.iter().position(|(id, l, _)| {
                v["id"] == id.as_str() || (ty == "_disconnected" && v["epoch"] == l.epoch)
            });
            match (ty, k) {
                ("_cancel", _) => break Ok(None),
                ("result", Some(k)) if v["ok"] == true => break Ok(Some(k)),
                ("result" | "_disconnected", Some(k)) => {
                    open[k] = false;
                    if ty == "result" {
                        last = Some(convert(&v));
                    }
                }
                ("progress", Some(_)) => {
                    if let Some(ext) = v["extend_ms"].as_u64() {
                        deadline = (deadline + Duration::from_millis(ext)).min(cap);
                    }
                    self.progress(token, &mut progress, &v);
                }
                _ => {}
            }
        };
        let winner = outcome.as_ref().ok().copied().flatten();
        for (k, (id, l, _)) in links.iter().enumerate() {
            self.unwait(id);
            if Some(k) == winner {
                continue;
            }
            if open[k] {
                let _ = l.send(&json!({"type": "cancel", "id": id}));
            }
            let keep = winner.is_none() && current.as_ref().is_some_and(|c| Arc::ptr_eq(c, l));
            if !keep {
                l.close();
            }
        }
        let k = match outcome {
            Ok(Some(k)) => k,
            Ok(None) => return None,
            Err(e) => return Some(e),
        };
        let (_, l, inst) = &links[k];
        *self.pin.lock().unwrap() = Some(l.instance.clone());
        *self.link.lock().unwrap() = Some(l.clone());
        log(&format!(
            "session {} switched to {}",
            self.session, l.instance
        ));
        Some(ok_text(format!(
            "Switched to browser {}. This session's calls now go to it.",
            inst.describe()
        )))
    }

    fn unwait(&self, id: &str) {
        self.waiters.lock().unwrap().remove(id);
    }

    fn mismatch(&self, welcome: &Value) -> Value {
        let ext_hash = welcome["tools_hash"].as_str().unwrap_or("");
        let msg = format!(
            "Gillie binary {VERSION} (tools {}) and extension {} (tools {}) disagree on the tool set; run \"gillie install\" from the matching release, or update the extension",
            &self.hash[..8],
            welcome["ext_version"].as_str().unwrap_or("?"),
            ext_hash.get(..8).unwrap_or(ext_hash),
        );
        tool_error("version_mismatch", &msg)
    }

    fn link_until(&self, deadline: Instant) -> Result<Arc<Link>, Value> {
        loop {
            match self.link() {
                Ok(l) => return Ok(l),
                Err(e) if Instant::now() + Duration::from_millis(50) >= deadline => return Err(e),
                Err(_) => std::thread::sleep(Duration::from_millis(50)),
            }
        }
    }

    fn link(&self) -> Result<Arc<Link>, Value> {
        let mut cur = self.link.lock().unwrap();
        if let Some(l) = &*cur
            && l.alive.load(Ordering::SeqCst)
        {
            return Ok(l.clone());
        }
        *cur = None;
        let mut busy = 0;
        loop {
            let inst = self.pick(ipc::scan(&self.cfg.dirs))?;
            match self.connect(&inst) {
                Ok(l) => {
                    *cur = Some(l.clone());
                    return Ok(l);
                }
                Err(Refused::Stale) => inst.remove(),
                // After a switch away and back, the host may not have retired our previous connection yet.
                Err(Refused::Other("session_in_use", _)) if busy < 20 => {
                    busy += 1;
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(Refused::Other(code, m)) => return Err(tool_error(code, &m)),
            }
        }
    }

    fn pick(&self, mut insts: Vec<Instance>) -> Result<Instance, Value> {
        let list = |insts: &[Instance]| {
            insts
                .iter()
                .map(Instance::describe)
                .collect::<Vec<_>>()
                .join("; ")
        };
        if let Some(pin) = self.pin.lock().unwrap().clone() {
            let hits: Vec<usize> = (0..insts.len())
                .filter(|&i| insts[i].instance_id() == pin)
                .collect();
            return match hits[..] {
                [i] => Ok(insts.swap_remove(i)),
                [_, _, ..] => Err(tool_error(
                    "no_browser",
                    &format!(
                        "several connected browsers share the selected deviceId {pin} (copies of one Firefox profile): {}. Close one of them; calls are not sent to either",
                        list(&insts)
                    ),
                )),
                [] => Err(tool_error(
                    "no_browser",
                    &format!(
                        "the browser selected with select_browser ({pin}) is not connected. Connected: {}",
                        if insts.is_empty() {
                            "none".into()
                        } else {
                            list(&insts)
                        }
                    ),
                )),
            };
        }
        if let Some(want) = &self.cfg.instance {
            for key in ["instanceId", "label"] {
                let hits: Vec<_> = insts.iter().filter(|i| i.str(key) == want).collect();
                if let [one] = hits[..] {
                    return Ok(one.clone());
                }
            }
            let msg = format!(
                "GILLIE_INSTANCE={want:?} matches no single connected browser. Connected: {}",
                if insts.is_empty() {
                    "none".into()
                } else {
                    list(&insts)
                }
            );
            return Err(tool_error("no_browser", &msg));
        }
        match insts.len() {
            0 => Err(tool_error("no_browser", NO_BROWSER)),
            1 => Ok(insts.remove(0)),
            _ => Err(tool_error(
                "no_browser",
                &format!(
                    "Several Firefox browsers are connected: {}. Choose one with select_browser (its deviceId), or by setting GILLIE_INSTANCE to its instanceId or label.",
                    list(&insts)
                ),
            )),
        }
    }

    fn connect(&self, inst: &Instance) -> Result<Arc<Link>, Refused> {
        let s = match ipc::connect(inst) {
            Ok(s) => s,
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::ConnectionRefused | io::ErrorKind::NotFound
                ) =>
            {
                return Err(Refused::Stale);
            }
            Err(e) => {
                return Err(Refused::Other(
                    "no_browser",
                    format!("connect to {}: {e}", inst.describe()),
                ));
            }
        };
        let auth = json!({"type": "auth", "proto": PROTO, "token": inst.str("token"),
            "session": self.session, "client": "gillie-mcp"});
        let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
        let reply = write_frame(&mut &s, &serde_json::to_vec(&auth).unwrap())
            .and_then(|()| read_frame(&mut &s));
        let welcome: Value = match reply {
            Ok(Some(f)) => serde_json::from_slice(&f).unwrap_or(Value::Null),
            _ => Value::Null,
        };
        if welcome["type"] != "welcome" {
            let code = match welcome["code"].as_str() {
                Some("proto_mismatch") => "proto_mismatch",
                Some("session_in_use") => "session_in_use",
                _ => "auth",
            };
            return Err(Refused::Other(
                code,
                format!("browser {} refused the connection: {code}", inst.describe()),
            ));
        }
        let _ = s.set_read_timeout(None);
        let r = s
            .try_clone()
            .map_err(|e| Refused::Other("internal", e.to_string()))?;
        let link = Arc::new(Link {
            epoch: self.epoch.fetch_add(1, Ordering::Relaxed) + 1,
            instance: inst.instance_id().to_string(),
            w: Mutex::new(s),
            welcome,
            alive: AtomicBool::new(true),
        });
        let (l, waiters) = (link.clone(), self.waiters.clone());
        std::thread::spawn(move || read_link(r, &l, &waiters));
        log(&format!("mcp connected to {}", inst.describe()));
        Ok(link)
    }
}

fn read_link(mut r: Stream, link: &Link, waiters: &Waiters) {
    while let Ok(Some(f)) = read_frame(&mut r) {
        let Ok(v) = serde_json::from_slice::<Value>(&f) else {
            continue;
        };
        match v["type"].as_str().unwrap_or("") {
            "result" | "progress" => {
                let id = v["id"].as_str().unwrap_or("");
                match waiters.lock().unwrap().get(id) {
                    Some((_, tx)) => drop(tx.send(v)),
                    None => log(&format!("late frame for {id} dropped")),
                }
            }
            ty => log(&format!("mcp: {ty} frame from host ignored")),
        }
    }
    let w = waiters.lock().unwrap();
    link.alive.store(false, Ordering::SeqCst);
    for (epoch, tx) in w.values() {
        if *epoch == link.epoch {
            let _ = tx.send(json!({"type": "_disconnected", "epoch": link.epoch}));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn omitted_timeout_ms_gets_the_same_deadline_as_the_extension_default() {
        let tools: Value = serde_json::from_str(TOOLS_JSON).unwrap();
        // the extension's own timeout_ms defaults (background/tools.js)
        for (name, js_default) in [("navigate", 30000), ("wait_for", 10000)] {
            let rule = &tools["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["name"] == name)
                .unwrap()["_meta"]["gillie/timeout"];
            assert_eq!(
                timeout_ms(rule, &json!({})),
                timeout_ms(rule, &json!({ "timeout_ms": js_default })),
                "{name}"
            );
        }
    }

    #[test]
    fn timeout_rules() {
        let nav = json!({"default_ms": 30000, "max_ms": 120000, "arg": "timeout_ms"});
        assert_eq!(timeout_ms(&nav, &json!({})), (30000, 120000));
        assert_eq!(timeout_ms(&nav, &json!({"timeout_ms": 60000})).0, 61000);
        let graced =
            json!({"default_ms": 30000, "max_ms": 120000, "arg": "timeout_ms", "grace_ms": 5000});
        assert_eq!(timeout_ms(&graced, &json!({"timeout_ms": 60000})).0, 65000);
        assert_eq!(timeout_ms(&nav, &json!({"timeout_ms": 500})).0, 30000);
        assert_eq!(timeout_ms(&nav, &json!({"timeout_ms": 1e9})).0, 120000);
        assert_eq!(timeout_ms(&nav, &json!({"timeout_ms": -5})).0, 30000);
        assert_eq!(timeout_ms(&nav, &json!({"timeout_ms": "9"})).0, 30000);
        let computer = json!({"default_ms": 10000, "max_ms": 10000, "by_action": {
            "wait": {"default_ms": 5000, "max_ms": 15000, "arg": "duration", "arg_scale_ms": 1000, "grace_ms": 5000},
            "type": {"default_ms": 10000, "max_ms": 120000, "arg": "text", "per_char_ms": 20},
            "key": {"default_ms": 10000, "max_ms": 30000, "arg": "repeat", "per_char_ms": 50},
            "left_click": {"default_ms": 15000, "max_ms": 15000}}});
        assert_eq!(
            timeout_ms(&computer, &json!({"action": "screenshot"})),
            (10000, 10000)
        );
        assert_eq!(
            timeout_ms(&computer, &json!({"action": "left_click"})).0,
            15000
        );
        assert_eq!(
            timeout_ms(&computer, &json!({"action": "wait", "duration": 3})),
            (8000, 15000)
        );
        assert_eq!(
            timeout_ms(&computer, &json!({"action": "wait", "duration": 30})).0,
            15000
        );
        assert_eq!(
            timeout_ms(&computer, &json!({"action": "type", "text": "ąę€"})).0,
            10060
        );
        assert_eq!(
            timeout_ms(
                &computer,
                &json!({"action": "type", "text": "x".repeat(10000)})
            )
            .0,
            120000
        );
        assert_eq!(timeout_ms(&computer, &json!({"action": "type"})).0, 10000);
        assert_eq!(
            timeout_ms(&computer, &json!({"action": "key", "text": "a"})).0,
            10000
        );
        assert_eq!(
            timeout_ms(
                &computer,
                &json!({"action": "key", "text": "a", "repeat": 3})
            )
            .0,
            10150
        );
        assert_eq!(
            timeout_ms(&computer, &json!({"action": "key", "repeat": 1000})).0,
            30000
        );
        assert_eq!(timeout_ms(&Value::Null, &json!({})), (30000, 30000));
    }

    #[test]
    fn readonly_rules() {
        let ctx = json!({"unless": ["createIfEmpty"]});
        assert!(readonly(&ctx, &json!({})));
        assert!(readonly(&ctx, &json!({"createIfEmpty": false})));
        assert!(!readonly(&ctx, &json!({"createIfEmpty": true})));
        let shot = json!({"action_in": ["screenshot", "zoom", "scroll_to", "wait"], "unless": ["save_to_disk"]});
        assert!(readonly(&shot, &json!({"action": "screenshot"})));
        assert!(!readonly(
            &shot,
            &json!({"action": "screenshot", "save_to_disk": true})
        ));
        assert!(!readonly(&shot, &json!({"action": "left_click"})));
        assert!(!readonly(&shot, &json!({})));
        assert!(readonly(&json!(true), &json!({})));
        assert!(!readonly(&json!(false), &json!({})));
        assert!(!readonly(&Value::Null, &json!({})));
        assert!(!readonly(&json!("true"), &json!({})));
    }

    #[test]
    fn error_texts_say_whether_the_call_ran() {
        let t = |c, m| {
            tool_error(c, m)["content"][0]["text"]
                .as_str()
                .unwrap()
                .to_string()
        };
        assert!(t("not_started", "expired in queue").contains("did not run"));
        assert_eq!(
            t("not_started", "duplicate id; not executed again"),
            "duplicate id; not executed again"
        );
        assert!(t("timeout", "x").contains("may or may not have run"));
        assert_eq!(t("browser_disconnected", DISCONNECTED), DISCONNECTED);
        assert_eq!(t("no_such_tab", ""), "no_such_tab");
        assert_eq!(
            tool_error("stale_ref", "m")["_meta"]["gillie/code"],
            "stale_ref"
        );
    }

    #[test]
    fn required_and_enum_args_are_checked() {
        let tools: Value = serde_json::from_str(TOOLS_JSON).unwrap();
        let computer = &tools["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "computer")
            .unwrap()["inputSchema"];
        assert!(
            check_args(computer, &json!({"tabId": 1}))
                .unwrap()
                .contains("\"action\"")
        );
        assert!(
            check_args(computer, &json!({"action": "left_click", "tabId": null}))
                .unwrap()
                .contains("\"tabId\"")
        );
        assert!(
            check_args(computer, &json!({"action": "fly", "tabId": 1}))
                .unwrap()
                .contains("action must be one of")
        );
        assert_eq!(
            check_args(
                computer,
                &json!({"action": "left_click", "tabId": 1, "coordinate": [1, 2]})
            ),
            None
        );
        assert_eq!(
            check_args(&json!({"type": "object"}), &json!({"x": 1})),
            None
        );
    }

    #[test]
    fn hash_matches_sha256() {
        assert_eq!(
            tools_hash("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
