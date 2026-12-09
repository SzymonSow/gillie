use std::ffi::OsString;
use std::process::exit;

use gillie::{doctor, host, install, mcp};

const USAGE: &str = "usage: gillie <mcp | install [--extension-id ID] [--no-claude] [--dry-run] | uninstall [--no-claude] | doctor | --version>
(the native-messaging host role is started by Firefox as: gillie <absolute manifest path>.json <extension id>)";

fn usage() -> ! {
    eprintln!("{USAGE}");
    exit(2)
}

fn main() {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let refs: Vec<&std::ffi::OsStr> = args.iter().map(|a| a.as_os_str()).collect();
    if host::is_host_argv(&refs) {
        exit(host::run(&args[1].to_string_lossy()));
    }
    let Some(args) = args
        .into_iter()
        .map(|a| a.into_string().ok())
        .collect::<Option<Vec<String>>>()
    else {
        usage()
    };
    let Some((cmd, rest)) = args.split_first() else {
        usage()
    };
    let code = match (cmd.as_str(), rest) {
        ("--version", []) => {
            println!("gillie {}", env!("CARGO_PKG_VERSION"));
            0
        }
        ("install", rest) => install::run(rest).unwrap_or_else(|e| {
            eprintln!("gillie install: {e:#}");
            2
        }),
        ("uninstall", rest) => install::uninstall(rest).unwrap_or_else(|e| {
            eprintln!("gillie uninstall: {e:#}");
            2
        }),
        ("mcp", []) => mcp::run(),
        ("doctor", []) => doctor::run(),
        _ => usage(),
    };
    exit(code)
}
