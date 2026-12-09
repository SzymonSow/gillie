use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};
use serde_json::{Value, json};

use crate::host::is_extension_id;
use crate::ipc::write_atomic;

pub const HOST_NAME: &str = "gillie";
pub const DEFAULT_EXTENSION_ID: &str = "gillie@gillie";
// Firefox on Windows finds the manifest only through this key's default value.
#[cfg(windows)]
pub const REG_SUBKEY: &str = r"Software\Mozilla\NativeMessagingHosts\gillie";

#[derive(Debug, PartialEq)]
pub struct Opts {
    pub extension_id: String,
    pub no_claude: bool,
    pub dry_run: bool,
}

pub fn parse(args: &[String]) -> Result<Opts> {
    let mut o = Opts {
        extension_id: DEFAULT_EXTENSION_ID.into(),
        no_claude: false,
        dry_run: false,
    };
    let mut seen = Vec::new();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if seen.contains(a) {
            bail!("install option {a:?} given twice");
        }
        seen.push(a.clone());
        match a.as_str() {
            "--no-claude" => o.no_claude = true,
            "--dry-run" => o.dry_run = true,
            "--extension-id" => {
                let v = it
                    .next()
                    .filter(|v| !v.starts_with("--"))
                    .context("--extension-id needs a value")?;
                if !is_extension_id(v) {
                    bail!("invalid extension id {v:?} (want name@domain or {{uuid}})");
                }
                o.extension_id = v.clone();
            }
            other => bail!("unknown install option {other:?}"),
        }
    }
    Ok(o)
}

fn home() -> Result<PathBuf> {
    crate::log::env_path("HOME").context("HOME is not set to an absolute path")
}

#[cfg(target_os = "macos")]
pub fn manifest_path() -> Result<PathBuf> {
    Ok(home()?
        .join("Library/Application Support/Mozilla/NativeMessagingHosts")
        .join(format!("{HOST_NAME}.json")))
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn manifest_path() -> Result<PathBuf> {
    Ok(home()?
        .join(".mozilla/native-messaging-hosts")
        .join(format!("{HOST_NAME}.json")))
}

#[cfg(windows)]
fn app_dir() -> Result<PathBuf> {
    Ok(crate::log::env_path("LOCALAPPDATA")
        .context("LOCALAPPDATA is not set to an absolute path")?
        .join("gillie"))
}

#[cfg(windows)]
pub fn manifest_path() -> Result<PathBuf> {
    Ok(app_dir()?.join(format!("{HOST_NAME}.json")))
}

#[cfg(unix)]
pub fn installed_binary() -> Result<PathBuf> {
    Ok(home()?.join(".local/lib/gillie/gillie"))
}

// A running .exe can be neither replaced nor renamed over, so every build gets its own directory (ARCHITECTURE.md §1).
#[cfg(windows)]
pub fn installed_binary() -> Result<PathBuf> {
    use sha2::{Digest, Sha256};
    let exe = std::env::current_exe().context("locate the running binary")?;
    let bytes = fs::read(&exe).with_context(|| format!("read {}", exe.display()))?;
    let hash = crate::ipc::hex(&Sha256::digest(&bytes));
    Ok(app_dir()?
        .join("bin")
        .join(format!("{}-{}", env!("CARGO_PKG_VERSION"), &hash[..8]))
        .join("gillie.exe"))
}

#[cfg(windows)]
pub fn registered_manifest() -> Option<String> {
    crate::win::hkcu_default(REG_SUBKEY)
}

#[cfg(windows)]
fn reg(args: &[&str]) -> Result<()> {
    let o = Command::new("reg")
        .args(args)
        .stdin(Stdio::null())
        .output()
        .context("run reg.exe")?;
    if !o.status.success() {
        bail!(
            "reg {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&o.stderr).trim()
        );
    }
    Ok(())
}

pub fn manifest(binary: &str, extension_id: &str) -> Value {
    json!({
        "name": HOST_NAME,
        "description": "Gillie native host",
        "path": binary,
        "type": "stdio",
        "allowed_extensions": [extension_id],
    })
}

pub fn manifest_paths() -> Result<Vec<PathBuf>> {
    let mut v = vec![manifest_path()?];
    if cfg!(all(unix, not(target_os = "macos"))) {
        let h = home()?;
        for d in [".librewolf", ".waterfox"] {
            if h.join(d).is_dir() {
                v.push(
                    h.join(d)
                        .join("native-messaging-hosts")
                        .join(format!("{HOST_NAME}.json")),
                );
            }
        }
    }
    Ok(v)
}

pub fn run(args: &[String]) -> Result<i32> {
    let o = parse(args)?;
    let bin = installed_binary()?;
    let paths = manifest_paths()?;
    let m = serde_json::to_string_pretty(&manifest(&bin.to_string_lossy(), &o.extension_id))?;
    if o.dry_run {
        println!("{}", paths[0].display());
        println!("{m}");
        return Ok(0);
    }
    let exe = std::env::current_exe().context("locate the running binary")?;
    copy_binary(&exe, &bin)?;
    println!("binary: {}", bin.display());
    for p in &paths {
        let dir = p.parent().context("manifest dir")?;
        fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
        write_atomic(p, format!("{m}\n").as_bytes(), 0o644)?;
        println!("manifest: {}", p.display());
    }
    #[cfg(windows)]
    {
        let key = format!(r"HKCU\{REG_SUBKEY}");
        reg(&[
            "add",
            &key,
            "/ve",
            "/t",
            "REG_SZ",
            "/d",
            &paths[0].to_string_lossy(),
            "/f",
        ])?;
        println!("registry: {key}");
        prune_versions(&bin);
    }
    let bin = bin.to_string_lossy();
    claude(
        o.no_claude,
        &["mcp", "remove", "--scope", "user", "gillie"],
        true,
    );
    let ok = claude(
        o.no_claude,
        &["mcp", "add", "--scope", "user", "gillie", "--", &bin, "mcp"],
        false,
    );
    Ok(if ok { 0 } else { 1 })
}

pub fn uninstall(args: &[String]) -> Result<i32> {
    let no_claude = match args {
        [] => false,
        [a] if a == "--no-claude" => true,
        _ => bail!("usage: gillie uninstall [--no-claude]"),
    };
    #[cfg(unix)]
    {
        let h = home()?;
        let mut paths = vec![manifest_path()?];
        for d in [".librewolf", ".waterfox"] {
            paths.push(
                h.join(d)
                    .join("native-messaging-hosts")
                    .join(format!("{HOST_NAME}.json")),
            );
        }
        for p in &paths {
            remove_if_present(p)?;
        }
        let bin = installed_binary()?;
        remove_if_present(&bin)?;
        let dir = bin.parent().context("binary dir")?;
        if let Ok(entries) = fs::read_dir(dir) {
            for e in entries.flatten() {
                if e.file_name().to_string_lossy().starts_with("gillie.new-") {
                    remove_if_present(&e.path())?;
                }
            }
        }
        let _ = fs::remove_dir(dir);
    }
    #[cfg(windows)]
    {
        remove_if_present(&manifest_path()?)?;
        if registered_manifest().is_some() {
            let key = format!(r"HKCU\{REG_SUBKEY}");
            reg(&["delete", &key, "/f"])?;
            println!("removed: {key}");
        }
        let bin = app_dir()?.join("bin");
        match fs::remove_dir_all(&bin) {
            Ok(()) => println!("removed: {}", bin.display()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => println!(
                "left: {} ({e}); a running Gillie still holds it, delete it once Firefox and Claude Code have exited",
                bin.display()
            ),
        }
        // %LOCALAPPDATA% is not cleared at logout like XDG_RUNTIME_DIR: saved screenshots, GIFs and the logs go too;
        // run\<pid>.json of a host still running stays, so the app dir goes only when empty
        let app = app_dir()?;
        for d in [
            app.join("run").join("shots"),
            app.join("run").join("gifs"),
            app.join("logs"),
        ] {
            match fs::remove_dir_all(&d) {
                Ok(()) => println!("removed: {}", d.display()),
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => println!("left: {} ({e})", d.display()),
            }
        }
        let _ = fs::remove_dir(app.join("run"));
        let _ = fs::remove_dir(&app);
    }
    let ok = claude(
        no_claude,
        &["mcp", "remove", "--scope", "user", "gillie"],
        false,
    );
    Ok(if ok { 0 } else { 1 })
}

fn remove_if_present(p: &Path) -> Result<()> {
    match fs::remove_file(p) {
        Ok(()) => {
            println!("removed: {}", p.display());
            Ok(())
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e).with_context(|| format!("remove {}", p.display())),
    }
}

// The directory name carries the content hash, so an existing file is this very build, possibly running and locked.
#[cfg(windows)]
fn copy_binary(src: &Path, dst: &Path) -> Result<()> {
    if dst.is_file() {
        return Ok(());
    }
    let dir = dst.parent().context("binary dir")?;
    fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let tmp = dir.join(format!("gillie.new-{}", std::process::id()));
    let _ = fs::remove_file(&tmp);
    fs::copy(src, &tmp).with_context(|| format!("copy to {}", tmp.display()))?;
    fs::rename(&tmp, dst).with_context(|| format!("rename to {}", dst.display()))
}

// Directories still locked by a running host or `gillie mcp` stay until a later install.
#[cfg(windows)]
fn prune_versions(current: &Path) {
    let Some(keep) = current.parent() else { return };
    let Some(root) = keep.parent() else { return };
    for e in fs::read_dir(root).into_iter().flatten().flatten() {
        if e.path() != keep {
            let _ = fs::remove_dir_all(e.path());
        }
    }
}

// Running processes keep the old inode, so the rename never hits ETXTBSY (ARCHITECTURE.md §1).
#[cfg(unix)]
fn copy_binary(src: &Path, dst: &Path) -> Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let dir = dst.parent().context("binary dir")?;
    fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let tmp = dir.join(format!("gillie.new-{}", std::process::id()));
    let _ = fs::remove_file(&tmp);
    let mut from = fs::File::open(src).with_context(|| format!("open {}", src.display()))?;
    let mut to = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o755)
        .open(&tmp)
        .with_context(|| format!("create {}", tmp.display()))?;
    io::copy(&mut from, &mut to)?;
    to.sync_all()?;
    fs::rename(&tmp, dst).with_context(|| format!("rename to {}", dst.display()))
}

fn claude(no_claude: bool, args: &[&str], quiet: bool) -> bool {
    let shown = format!("claude {}", args.join(" "));
    let Some(exe) = on_path("claude").filter(|_| !no_claude) else {
        if !quiet {
            println!("run yourself: {shown}");
        }
        return true;
    };
    let st = Command::new(exe)
        .args(args)
        .stdout(if quiet {
            Stdio::null()
        } else {
            Stdio::inherit()
        })
        .stderr(if quiet {
            Stdio::null()
        } else {
            Stdio::inherit()
        })
        .status();
    match st {
        Ok(s) if s.success() || quiet => true,
        other => {
            eprintln!("Gillie: `{shown}` failed: {other:?}");
            false
        }
    }
}

// Windows: the native installer ships claude.exe, npm a claude.cmd shim; Command::new would find neither by bare name.
fn on_path(cmd: &str) -> Option<PathBuf> {
    let names = if cfg!(windows) {
        vec![format!("{cmd}.exe"), format!("{cmd}.cmd")]
    } else {
        vec![cmd.to_string()]
    };
    std::env::split_paths(&std::env::var_os("PATH")?)
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|p| is_executable(p))
}

#[cfg(unix)]
pub fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(windows)]
pub fn is_executable(p: &Path) -> bool {
    p.is_file()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn parses_options() {
        let o = parse(&s(&["--no-claude", "--extension-id", "x@y", "--dry-run"])).unwrap();
        assert_eq!(
            o,
            Opts {
                extension_id: "x@y".into(),
                no_claude: true,
                dry_run: true
            }
        );
        assert_eq!(parse(&[]).unwrap().extension_id, DEFAULT_EXTENSION_ID);
        assert!(parse(&s(&["--extension-id"])).is_err());
        assert!(parse(&s(&["--extension-id", "--dry-run"])).is_err());
        assert!(parse(&s(&["--extension-id", ""])).is_err());
        assert!(parse(&s(&["--extension-id", "not-an-id"])).is_err());
        assert!(parse(&s(&["--extension-id", "a@b", "--extension-id", "c@d"])).is_err());
        assert!(parse(&s(&["--dry-run", "--dry-run"])).is_err());
        assert_eq!(
            parse(&s(&["--extension-id", "{0f1e2d3c}"]))
                .unwrap()
                .extension_id,
            "{0f1e2d3c}"
        );
        assert!(parse(&s(&["--bogus"])).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn registry_key_names_the_host() {
        assert!(REG_SUBKEY.ends_with(&format!(r"\{HOST_NAME}")));
        assert!(
            manifest_path()
                .unwrap()
                .ends_with(format!("{HOST_NAME}.json"))
        );
        let bin = installed_binary().unwrap();
        assert!(bin.starts_with(app_dir().unwrap().join("bin")));
    }

    #[cfg(windows)]
    #[test]
    fn registry_default_round_trips_a_non_ascii_path() {
        let sub = format!(r"Software\gillie-test-{}", crate::ipc::random_hex(4));
        let key = format!(r"HKCU\{sub}");
        let want = r"C:\Users\Łukasz Żółć\AppData\Local\gillie\gillie.json";
        reg(&["add", &key, "/ve", "/t", "REG_SZ", "/d", want, "/f"]).unwrap();
        let got = crate::win::hkcu_default(&sub);
        reg(&["delete", &key, "/f"]).unwrap();
        assert_eq!(got.as_deref(), Some(want));
        assert_eq!(crate::win::hkcu_default(&sub), None);
    }

    #[test]
    fn manifest_shape() {
        let m = manifest("/h/.local/lib/gillie/gillie", "gillie@gillie");
        assert_eq!(m["name"], "gillie");
        assert_eq!(m["type"], "stdio");
        assert_eq!(m["path"], "/h/.local/lib/gillie/gillie");
        assert_eq!(m["allowed_extensions"], json!(["gillie@gillie"]));
    }
}
