use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};

use crate::ipc::{self, Instance};
use crate::mcp::{check_args, readonly, timeout_ms, truthy};

pub const BATCH_CAP_MS: u64 = 300_000;
const SOLO: [&str; 6] = [
    "file_upload",
    "list_connected_browsers",
    "select_browser",
    "switch_browser",
    "request_user_tab",
    "browser_batch",
];
const SUFFIX: &str = "\n\nTab Context:";

#[derive(Debug, PartialEq)]
pub struct Batch {
    pub timeout_ms: u64,
    pub readonly: bool,
}

fn label(name: &str, input: &Value) -> String {
    input["action"]
        .as_str()
        .map_or_else(|| name.to_string(), |a| format!("{name}:{a}"))
}

// TOOLS.md browser_batch: same rules as extension/shared/batch.js validate(), which also checks the shared tabId.
pub fn batch(tools: &[Value], args: &Value) -> Result<Batch, String> {
    let bad = |m: String| Err(format!("{m}; nothing was executed"));
    let Some(items) = args["actions"].as_array().filter(|a| !a.is_empty()) else {
        return bad("actions must be a non-empty array of {name, input}".into());
    };
    let (mut total, mut ro) = (0u64, true);
    for (i, it) in items.iter().enumerate() {
        let Some(name) = it["name"].as_str() else {
            return bad(format!("actions[{i}]: name must be a tool name"));
        };
        let input = match it.get("input") {
            None | Some(Value::Null) => json!({}),
            Some(v @ Value::Object(_)) => v.clone(),
            Some(_) => return bad(format!("actions[{i}] ({name}): input must be an object")),
        };
        let solo = SOLO.contains(&name)
            || (name == "computer" && truthy(&input["save_to_disk"]))
            || (name == "gif_creator" && input["action"] == "export" && input["download"] != true);
        if solo {
            return bad(format!(
                "actions[{i}]: {name} is not allowed in browser_batch; call it on its own"
            ));
        }
        let Some(tool) = tools.iter().find(|t| t["name"] == name) else {
            return bad(format!("actions[{i}]: unknown tool {name}"));
        };
        if let Some(m) = check_args(&tool["inputSchema"], &input) {
            let m = m.trim_end_matches("; not executed");
            return bad(format!("actions[{i}] ({}): {m}", label(name, &input)));
        }
        let meta = &tool["_meta"];
        total += timeout_ms(&meta["gillie/timeout"], &input).0;
        ro &= readonly(&meta["gillie/readonly"], &input);
    }
    Ok(Batch {
        timeout_ms: total.min(BATCH_CAP_MS),
        readonly: ro,
    })
}

pub fn wants_save(tool: &str, args: &Value) -> bool {
    tool == "computer"
        && truthy(&args["save_to_disk"])
        && matches!(args["action"].as_str(), Some("screenshot" | "zoom"))
}

pub fn wants_gif(tool: &str, args: &Value) -> bool {
    tool == "gif_creator" && args["action"] == "export" && args["download"] != true
}

pub fn shots_dir() -> PathBuf {
    ipc::runtime_dir().join("shots")
}

pub fn gifs_dir() -> PathBuf {
    ipc::runtime_dir().join("gifs")
}

// Removes the first image item; returns its bytes and the first text item.
fn take_image(r: &mut Value) -> Result<(Vec<u8>, String)> {
    let content = r["content"]
        .as_array_mut()
        .context("result has no content")?;
    let at = content
        .iter()
        .position(|c| c["type"] == "image")
        .context("result has no image")?;
    let img = content.remove(at);
    let bytes = STANDARD
        .decode(img["data"].as_str().unwrap_or(""))
        .context("image is not base64")?;
    let text = content
        .iter()
        .find_map(|c| c["text"].as_str())
        .unwrap_or("")
        .to_string();
    Ok((bytes, text))
}

fn write_private(dir: &Path, file: &str, bytes: &[u8]) -> Result<PathBuf> {
    if let Some(parent) = dir.parent() {
        ipc::ensure_private_dir(parent)?;
    }
    ipc::ensure_private_dir(dir)?;
    let path = dir.join(file);
    ipc::write_private_atomic(&path, bytes)?;
    Ok(path)
}

fn set_text(r: &mut Value, text: String) {
    let content = r["content"].as_array_mut().expect("checked by the caller");
    let t = json!({"type": "text", "text": text});
    match content.iter().position(|c| c["type"] == "text") {
        Some(i) => content[i] = t,
        None => content.insert(0, t),
    }
}

// Replaces the result's image with a 0600 file under `dir` and the text with `Screenshot saved to: <path>`.
pub fn save_shot(mut r: Value, dir: &Path) -> Result<Value> {
    if r["isError"] == true {
        return Ok(r);
    }
    let (bytes, text) = take_image(&mut r)?;
    let ext = if bytes.starts_with(b"\x89PNG") {
        "png"
    } else {
        "jpg"
    };
    let id = text
        .find("ID: ss_")
        .map(|i| &text[i + 4..])
        .and_then(|s| s.get(..11))
        .filter(|s| s[3..].bytes().all(|b| b.is_ascii_alphanumeric()))
        .map_or_else(|| format!("ss_{}", ipc::random_hex(4)), str::to_string);
    let path = write_private(dir, &format!("{id}.{ext}"), &bytes)?;
    let suffix = text.find(SUFFIX).map_or("", |i| &text[i..]);
    set_text(
        &mut r,
        format!("Screenshot saved to: {}{suffix}", path.display()),
    );
    Ok(r)
}

// `filename` from the model names a file inside `dir` only; anything path-like is reduced to its last component.
pub fn gif_name(args: &Value) -> String {
    let given = args["filename"]
        .as_str()
        .and_then(|f| Path::new(f).file_name())
        .and_then(|f| f.to_str())
        .filter(|f| !f.starts_with('.') && !f.chars().any(char::is_control) && f.len() <= 200);
    match given {
        Some(f) if f.to_ascii_lowercase().ends_with(".gif") => f.to_string(),
        Some(f) => format!("{f}.gif"),
        None => format!("recording-{}.gif", crate::log::now_ms()),
    }
}

// extension/background/gif.js puts the bytes in `host_hook.save_gif {filename, data}`; they become a 0600 file and the
// first text gains ` to <path>` before the Tab Context suffix. Without the hook (download, drop) the result is unchanged.
pub fn save_gif(mut r: Value, hook: &Value, dir: &Path) -> Result<Value> {
    if r["isError"] == true || hook.is_null() {
        return Ok(r);
    }
    let bytes = STANDARD
        .decode(hook["data"].as_str().unwrap_or(""))
        .context("save_gif data is not base64")?;
    let path = write_private(dir, &gif_name(hook), &bytes)?;
    let content = r["content"]
        .as_array_mut()
        .context("result has no content")?;
    let text = content
        .iter()
        .find_map(|c| c["text"].as_str())
        .unwrap_or("Exported GIF")
        .to_string();
    let cut = text.find(SUFFIX).unwrap_or(text.len());
    let t = format!("{} to {}{}", &text[..cut], path.display(), &text[cut..]);
    set_text(&mut r, t);
    Ok(r)
}

pub const UPLOAD_MAX: u64 = 10 * 1024 * 1024;
const PATH_MAX: usize = 1024;

// keys, .env files, browser profiles and credential stores on Linux, macOS and Windows; also checked on the canonical path,
// so a link cannot hide one. Compared case-insensitively: macOS and Windows file systems are.
fn credential_like(p: &Path) -> bool {
    const DIRS: &[&str] = &[
        ".ssh",
        ".gnupg",
        ".mozilla",
        ".librewolf",
        ".thunderbird",
        ".aws",
        ".azure",
        ".claude",
        ".docker",
        ".kube",
        ".password-store",
        ".pki",
        "keyrings",
    ];
    // consecutive path components, anywhere in the path
    const SEQS: &[&[&str]] = &[
        &[".config", "firedragon"],
        &[".config", "gh"],
        &[".config", "gcloud"],
        &[".config", "chromium"],
        &[".config", "google-chrome"],
        &[".config", "bravesoftware"],
        &["appdata", "roaming", "mozilla"],
        &["appdata", "roaming", "thunderbird"],
        &["appdata", "roaming", "librewolf"],
        &["appdata", "local", "google", "chrome", "user data"],
        &["appdata", "local", "microsoft", "edge", "user data"],
        &["appdata", "local", "bravesoftware"],
        &["appdata", "local", "chromium", "user data"],
        &["library", "application support", "firefox"],
        &["library", "application support", "librewolf"],
        &["library", "application support", "google", "chrome"],
        &["library", "application support", "bravesoftware"],
        &["library", "application support", "microsoft edge"],
        &["library", "thunderbird"],
        &["library", "keychains"],
    ];
    const NAMES: &[&str] = &[
        ".netrc",
        ".git-credentials",
        ".claude.json",
        ".envrc",
        ".pgpass",
        ".npmrc",
        ".pypirc",
    ];
    let name = p
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let comps: Vec<String> = p
        .components()
        .filter_map(|c| c.as_os_str().to_str())
        .map(str::to_ascii_lowercase)
        .collect();
    name.ends_with(".env")
        || name.starts_with(".env.")
        || NAMES.contains(&name.as_str())
        || (name.starts_with("id_") && ext != "pub")
        || matches!(
            ext.as_str(),
            "pem" | "key" | "kdbx" | "p12" | "pfx" | "jks" | "keystore" | "keychain-db"
        )
        || comps.iter().any(|c| DIRS.contains(&c.as_str()))
        || SEQS.iter().any(|seq| {
            comps
                .windows(seq.len())
                .any(|w| w.iter().zip(seq.iter()).all(|(a, b)| a == b))
        })
}

// Windows: a UNC, device or \\?\ path would be opened (SMB with the user's NTLM credentials) before any approval; only
// drive-letter paths pass.
#[cfg(windows)]
fn local_disk(p: &Path) -> bool {
    use std::path::{Component, Prefix};
    matches!(p.components().next(), Some(Component::Prefix(x)) if matches!(x.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
}

#[cfg(not(windows))]
fn local_disk(_: &Path) -> bool {
    true
}

pub fn sniff(bytes: &[u8], name: &str) -> &'static str {
    const MAGIC: &[(&[u8], &str)] = &[
        (b"\x89PNG\r\n\x1a\n", "image/png"),
        (b"\xff\xd8\xff", "image/jpeg"),
        (b"GIF87a", "image/gif"),
        (b"GIF89a", "image/gif"),
        (b"%PDF-", "application/pdf"),
        (b"PK\x03\x04", "application/zip"),
        (b"\x1f\x8b", "application/gzip"),
    ];
    if let Some((_, m)) = MAGIC.iter().find(|(sig, _)| bytes.starts_with(sig)) {
        return m;
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "txt" | "log" | "md" => "text/plain",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "json" => "application/json",
        "xml" => "application/xml",
        "svg" => "image/svg+xml",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        _ if std::str::from_utf8(bytes)
            .is_ok_and(|t| t.chars().all(|c| !c.is_control() || c.is_whitespace())) =>
        {
            "text/plain"
        }
        _ => "application/octet-stream",
    }
}

// TOOLS.md file_upload: the paths become `files: [{name, type, size, b64}]` (extension/background/upload.js); the page never
// sees a local path.
pub fn upload_args(args: &Value) -> Result<Value, String> {
    fn bad<T>(m: String) -> Result<T, String> {
        Err(format!("{m}; not executed"))
    }
    let Some(paths) = args["paths"].as_array().filter(|p| !p.is_empty()) else {
        return bad("paths must be a non-empty array of absolute file paths".into());
    };
    let mut opened = Vec::new();
    for p in paths {
        let Some(raw) = p.as_str() else {
            return bad(format!("paths: {p} is not a string"));
        };
        if raw.len() > PATH_MAX || raw.chars().any(char::is_control) {
            return bad(format!(
                "paths: {:?} is longer than {PATH_MAX} bytes or contains control characters",
                raw.chars().take(80).collect::<String>()
            ));
        }
        let given = Path::new(raw);
        if !given.is_absolute() {
            return bad(format!("{raw}: paths must be absolute"));
        }
        if !local_disk(given) {
            return bad(format!(
                "{raw}: only paths on a local drive letter are accepted"
            ));
        }
        let real = given
            .canonicalize()
            .or_else(|e| bad(format!("{raw}: {e}")))?;
        if !local_disk(&real) {
            return bad(format!(
                "{raw}: resolves to {}, which is not on a local drive letter",
                real.display()
            ));
        }
        if credential_like(given) || credential_like(&real) {
            return bad(format!(
                "{raw}: refusing to upload a credential-like file (keys, .env files, browser profiles, credential stores such as .ssh/, .gnupg/, .aws/)"
            ));
        }
        let (f, size) = open_regular(&real).or_else(|m| bad(format!("{raw}: {m}")))?;
        let name = given.file_name().and_then(|n| n.to_str()).unwrap_or("file");
        opened.push((real.display().to_string(), name.to_string(), f, size));
    }
    let total: u64 = opened.iter().map(|o| o.3).sum();
    if total > UPLOAD_MAX {
        return bad(format!(
            "the files total {total} bytes, over the {} MB upload limit ({UPLOAD_MAX} bytes); nothing was uploaded",
            UPLOAD_MAX >> 20
        ));
    }
    let mut files = Vec::new();
    for (raw, name, f, size) in opened {
        use std::io::Read;
        let mut bytes = Vec::with_capacity(size as usize);
        f.take(size + 1)
            .read_to_end(&mut bytes)
            .or_else(|e| bad(format!("{raw}: {e}")))?;
        if bytes.len() as u64 != size {
            return bad(format!("{raw}: the file changed while it was read"));
        }
        // `path` is shown in the approval window only; extension/background/upload.js never passes it to the page
        files.push(json!({"name": name, "path": raw, "type": sniff(&bytes, &name), "size": size, "b64": STANDARD.encode(&bytes)}));
    }
    let mut out = args.clone();
    let o = out.as_object_mut().expect("checked: args is an object");
    o.remove("paths");
    o.insert("files".into(), Value::Array(files));
    Ok(out)
}

// shortcut: Windows cannot read a link count on stable Rust, so the hard-link check below is unix-only.
#[cfg(windows)]
fn open_regular(path: &Path) -> Result<(std::fs::File, u64), String> {
    use std::os::windows::fs::OpenOptionsExt;
    let f = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(crate::win::FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|e| e.to_string())?;
    let m = f.metadata().map_err(|e| e.to_string())?;
    if !m.is_file() {
        return Err("not a regular file".into());
    }
    Ok((f, m.len()))
}

#[cfg(unix)]
fn open_regular(path: &Path) -> Result<(std::fs::File, u64), String> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let f = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|e| e.to_string())?;
    let m = f.metadata().map_err(|e| e.to_string())?;
    if !m.is_file() {
        return Err("not a regular file".into());
    }
    // A second hard link can give a credential file an innocent name.
    if m.nlink() > 1 {
        return Err(format!("refusing a file with {} hard links", m.nlink()));
    }
    Ok((f, m.len()))
}

pub fn browsers(insts: &[Instance], in_use: Option<&str>) -> Value {
    insts
        .iter()
        .map(|i| {
            let b = &i.info["browser"];
            json!({
                "deviceId": i.instance_id(), "name": i.str("label"),
                "browser": b["name"], "version": b["version"],
                "os": std::env::consts::OS, "isLocal": true, "onThisComputer": true,
                "inUse": in_use == Some(i.instance_id()), "pid": i.pid, "caps": i.info["caps"],
            })
        })
        .collect()
}

// A deviceId is an instanceId; a label is accepted when it names exactly one browser.
pub fn find_browser<'a>(insts: &'a [Instance], want: &str) -> Result<&'a Instance, String> {
    for key in ["instanceId", "label"] {
        if let [one] = insts
            .iter()
            .filter(|i| i.str(key) == want)
            .collect::<Vec<_>>()[..]
        {
            return Ok(one);
        }
    }
    let list: Vec<String> = insts.iter().map(Instance::describe).collect();
    Err(format!(
        "no single connected browser has deviceId {want:?}. Connected: {}",
        if list.is_empty() {
            "none".into()
        } else {
            list.join("; ")
        }
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn upload_refuses_unc_and_device_paths_before_opening_them() {
        for p in [
            r"\\evil.example\s\a.png",
            r"\\?\UNC\evil.example\s\a.png",
            r"\\.\pipe\x",
            r"\\?\GLOBALROOT\Device\x",
        ] {
            let e = upload_args(&json!({ "paths": [p] })).unwrap_err();
            assert!(
                e.contains("local drive letter") || e.contains("must be absolute"),
                "{p}: {e}"
            );
        }
        assert!(local_disk(Path::new(r"C:\x\a.png")));
        assert!(local_disk(Path::new(r"\\?\C:\x\a.png")));
    }

    fn tools() -> Vec<Value> {
        let t: Value = serde_json::from_str(crate::mcp::TOOLS_JSON).unwrap();
        t["tools"].as_array().unwrap().clone()
    }

    fn walk(actions: Value) -> Result<Batch, String> {
        batch(&tools(), &json!({ "actions": actions }))
    }

    #[test]
    fn batch_timeout_is_the_sum_capped() {
        let shot = json!({"name": "computer", "input": {"action": "screenshot", "tabId": 1}});
        let wait =
            json!({"name": "computer", "input": {"action": "wait", "duration": 8, "tabId": 1}});
        assert_eq!(
            walk(json!([shot, wait])).unwrap(),
            Batch {
                timeout_ms: 10_000 + 13_000,
                readonly: true
            }
        );
        let many: Vec<Value> = (0..40).map(|_| wait.clone()).collect();
        assert_eq!(walk(json!(many)).unwrap().timeout_ms, BATCH_CAP_MS);
        let click = json!({"name": "computer", "input": {"action": "left_click", "coordinate": [1, 2], "tabId": 1}});
        assert!(!walk(json!([shot, click])).unwrap().readonly);
    }

    #[test]
    fn batch_rejects_host_items_and_bad_schemas() {
        let e = walk(
            json!([{"name": "computer", "input": {"action": "screenshot", "tabId": 1}},
            {"name": "file_upload", "input": {"paths": ["/x"], "ref": "ref_1", "tabId": 1}}]),
        )
        .unwrap_err();
        assert!(
            e.starts_with(
                "actions[1]: file_upload is not allowed in browser_batch; call it on its own"
            ),
            "{e}"
        );
        for bad in [
            json!({"name": "computer", "input": {"action": "screenshot", "tabId": 1, "save_to_disk": true}}),
            json!({"name": "gif_creator", "input": {"action": "export", "tabId": 1}}),
            json!({"name": "browser_batch", "input": {"actions": []}}),
            json!({"name": "select_browser", "input": {"deviceId": "x"}}),
        ] {
            assert!(
                walk(json!([bad]))
                    .unwrap_err()
                    .contains("is not allowed in browser_batch")
            );
        }
        let e = walk(json!([{"name": "computer", "input": {"action": "fly", "tabId": 1}}]))
            .unwrap_err();
        assert!(
            e.starts_with("actions[0] (computer:fly): action must be one of"),
            "{e}"
        );
        assert!(e.ends_with("; nothing was executed"), "{e}");
        assert!(
            walk(json!([{"name": "nope", "input": {}}]))
                .unwrap_err()
                .contains("unknown tool nope")
        );
        assert!(walk(json!([])).is_err());
        assert!(batch(&tools(), &json!({})).is_err());
    }

    #[test]
    fn save_shot_writes_0600_and_replaces_the_image() {
        let tmp = std::env::temp_dir().join(format!("gillie-hooks-{}", ipc::random_hex(4)));
        let dir = tmp.join("shots");
        let r = json!({"content": [
            {"type": "text", "text": "Successfully captured screenshot (10x10, jpeg) - ID: ss_0a1b2c3d\n\nTab Context:\n- Executed on tabId: 3"},
            {"type": "image", "data": STANDARD.encode([0xff, 0xd8, 1, 2]), "mimeType": "image/jpeg"}],
            "isError": false});
        let out = save_shot(r, &dir).unwrap();
        let file = dir.join("ss_0a1b2c3d.jpg");
        assert_eq!(out["content"].as_array().unwrap().len(), 1);
        assert_eq!(
            out["content"][0]["text"],
            format!(
                "Screenshot saved to: {}\n\nTab Context:\n- Executed on tabId: 3",
                file.display()
            )
        );
        assert_eq!(std::fs::read(&file).unwrap(), [0xff, 0xd8, 1, 2]);
        #[cfg(unix)]
        assert_eq!(
            std::os::unix::fs::PermissionsExt::mode(
                &std::fs::metadata(&file).unwrap().permissions()
            ) & 0o777,
            0o600
        );
        let err = json!({"content": [], "isError": true});
        assert_eq!(save_shot(err.clone(), &dir).unwrap(), err);
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn save_applies_to_screenshot_and_zoom_only() {
        assert!(wants_save(
            "computer",
            &json!({"action": "zoom", "save_to_disk": true})
        ));
        assert!(!wants_save(
            "computer",
            &json!({"action": "scroll", "save_to_disk": true})
        ));
        assert!(!wants_save("computer", &json!({"action": "screenshot"})));
    }
}
