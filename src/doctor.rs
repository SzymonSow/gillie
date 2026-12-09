use std::fs;
use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};

use crate::frame::{read_frame, write_frame};
use crate::install::{HOST_NAME, installed_binary, is_executable, manifest_path};
use crate::ipc::{self, Instance};
use crate::mcp::{TOOLS_JSON, tools_hash};
use crate::proto::PROTO;

// Authenticates like `gillie mcp` would, under a throwaway session, and returns the welcome.
fn probe(i: &Instance) -> Result<Value, String> {
    let s = ipc::connect(i).map_err(|e| format!("connect: {e}"))?;
    let _ = s.set_read_timeout(Some(Duration::from_secs(3)));
    let auth = json!({"type": "auth", "proto": PROTO, "token": i.str("token"),
        "session": ipc::random_hex(8), "client": "gillie-doctor"});
    write_frame(&mut &s, &serde_json::to_vec(&auth).unwrap()).map_err(|e| e.to_string())?;
    let w: Value = match read_frame(&mut &s) {
        Ok(Some(f)) => serde_json::from_slice(&f).unwrap_or(Value::Null),
        _ => Value::Null,
    };
    match w["type"].as_str() {
        Some("welcome") => Ok(w),
        Some("error") => Err(format!("refused: {}", w["code"])),
        _ => Err("no welcome (wrong token or host stuck)".into()),
    }
}

fn claude_registration() -> Option<String> {
    let home = crate::log::env_path(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?;
    let cfg: Value = serde_json::from_slice(&fs::read(home.join(".claude.json")).ok()?).ok()?;
    cfg["mcpServers"]["gillie"]["command"]
        .as_str()
        .map(str::to_string)
}

pub fn run() -> i32 {
    let mut ok = true;
    let mut bad = |line: String| {
        println!("FAIL {line}");
        ok = false;
    };
    println!("info gillie {}", env!("CARGO_PKG_VERSION"));
    match manifest_path() {
        Err(e) => bad(format!("manifest: {e:#}")),
        Ok(p) => match fs::read(&p)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        {
            None => bad(format!(
                "manifest: missing or unreadable at {}; run `gillie install`",
                p.display()
            )),
            Some(m) => {
                println!(
                    "ok   manifest: {} (allowed_extensions {})",
                    p.display(),
                    m["allowed_extensions"]
                );
                if m["name"] != HOST_NAME {
                    bad(format!("manifest: name is {}, want {HOST_NAME}", m["name"]));
                }
                if !m["allowed_extensions"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty() && a.iter().all(Value::is_string))
                {
                    bad("manifest: allowed_extensions must list the extension id; run `gillie install`".into());
                }
                #[cfg(windows)]
                match crate::install::registered_manifest() {
                    Some(r) if Path::new(&r) == p => {
                        println!("ok   registry: HKCU\\{}", crate::install::REG_SUBKEY)
                    }
                    r => bad(format!(
                        "registry: HKCU\\{} is {r:?}, want {:?}; Firefox finds the manifest only through it; run `gillie install`",
                        crate::install::REG_SUBKEY,
                        p.display().to_string()
                    )),
                }
                let bin = m["path"].as_str().unwrap_or("");
                if is_executable(Path::new(bin)) {
                    println!("ok   binary: {bin}");
                } else {
                    bad(format!(
                        "binary: the manifest points at {bin:?}, which does not exist or is not executable; run `gillie install`"
                    ));
                }
            }
        },
    }
    match (claude_registration(), installed_binary()) {
        (Some(cmd), Ok(bin)) if cmd == bin.to_string_lossy() => {
            println!("ok   claude: Gillie registered ({cmd})")
        }
        (Some(cmd), _) => println!(
            "warn claude: Gillie is registered with {cmd:?}, not the installed binary; run `gillie install`"
        ),
        (None, _) => println!(
            "warn claude: no user-scope Gillie server in ~/.claude.json; run `claude mcp add --scope user gillie -- <binary> mcp` (project-scope setups can ignore this)"
        ),
    }
    sandbox_notes();
    if let Some(d) = crate::log::log_dir() {
        println!("info log: {}", d.join("gillie.log").display());
    }
    let dirs = ipc::runtime_dirs();
    let shown: Vec<_> = dirs.iter().map(|d| d.display().to_string()).collect();
    println!("info scanned: {}", shown.join(", "));
    for d in dirs
        .iter()
        .filter(|d| d.exists() && !ipc::is_private_dir(d))
    {
        bad(format!(
            "runtime dir {} must be a directory {}; hosts and clients ignore it",
            d.display(),
            ipc::private_rule()
        ));
    }
    let insts = ipc::scan(&dirs);
    if insts.is_empty() {
        bad("instances: none; is Firefox running with the Gillie extension enabled?".into());
    }
    let ours = tools_hash(TOOLS_JSON);
    for i in &insts {
        println!(
            "ok   instance: {} ext_version {} caps {}",
            i.describe(),
            i.str("ext_version"),
            i.info["caps"]
        );
        match probe(i) {
            Ok(_) => println!("ok   reachable: {}", i.instance_id()),
            Err(e) => bad(format!(
                "reachable: {} did not accept a connection ({e}); reload the extension or restart Firefox",
                i.describe()
            )),
        }
        if i.str("tools_hash") != ours {
            bad(format!(
                "version_mismatch: binary {} (tools {}) and extension {} (tools {}) disagree on the tool set; run `gillie install` from the matching release, or update the extension",
                env!("CARGO_PKG_VERSION"),
                &ours[..8],
                i.str("ext_version"),
                i.str("tools_hash").get(..8).unwrap_or("?"),
            ));
        }
        if dirs.len() > 1 && i.dir != dirs[0] {
            println!(
                "warn instance {} found only under {}: Firefox and Claude Code see different XDG_RUNTIME_DIR values",
                i.instance_id(),
                i.dir.display()
            );
        }
    }
    i32::from(!ok)
}

// Sandboxed Firefox packages cannot spawn a host binary themselves (ARCHITECTURE.md §11).
#[cfg(all(unix, not(target_os = "macos")))]
fn sandbox_notes() {
    let Some(home) = crate::log::env_path("HOME") else {
        return;
    };
    if home.join(".var/app/org.mozilla.firefox").is_dir() {
        println!(
            "warn flatpak: Flatpak Firefox found (~/.var/app/org.mozilla.firefox); its sandbox cannot start the native host, so that Firefox will not connect. Use Firefox from your distribution or mozilla.org"
        );
    }
    if home.join("snap/firefox").is_dir() {
        println!(
            "warn snap: Snap Firefox found (~/snap/firefox); it can start the host only through the xdg-desktop-portal WebExtensions portal (a portal build that has it, such as Ubuntu's, plus widget.use-xdg-desktop-portal.native-messaging = 1 in about:config; it asks once and uses the manifest above). If it still does not connect, use a non-Snap Firefox"
        );
    }
}

#[cfg(not(all(unix, not(target_os = "macos"))))]
fn sandbox_notes() {}
