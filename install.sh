#!/bin/sh
# Installs the Gillie companion from a GitHub release (Linux, macOS):
#   curl -fsSL https://github.com/SzymonSow/gillie/releases/latest/download/install.sh | sh
#   curl -fsSL https://github.com/SzymonSow/gillie/releases/latest/download/install.sh | sh -s -- --no-claude
# Arguments go to `gillie install`. The variables go after the pipe, on sh:
#   curl -fsSL https://github.com/SzymonSow/gillie/releases/latest/download/install.sh | GILLIE_VERSION=v0.1.0 sh
# GILLIE_VERSION picks a release; GILLIE_BASE_URL (URL or local directory) replaces the download location.
set -eu

# everything sits in main, so a download cut short runs nothing
main() {
    case $(uname -s) in
        Linux)
            case $(uname -m) in
                x86_64 | amd64) asset=gillie-linux-x86_64 ;;
                aarch64 | arm64) asset=gillie-linux-aarch64 ;;
                *) die "no Gillie build for Linux on $(uname -m); build from source: https://github.com/SzymonSow/gillie#installation" ;;
            esac
            ;;
        Darwin) asset=gillie-macos-universal ;;
        *) die "no Gillie build for $(uname -s); on Windows use install.ps1" ;;
    esac

    if [ -n "${GILLIE_BASE_URL:-}" ]; then
        base=${GILLIE_BASE_URL%/}
    elif [ -n "${GILLIE_VERSION:-}" ]; then
        case $GILLIE_VERSION in v*) v=$GILLIE_VERSION ;; *) v=v$GILLIE_VERSION ;; esac
        # no '/', '..' or newline, so the value cannot walk the URL to another repo
        case $v in
            *[!0-9A-Za-z.+-]* | *..*) die "bad GILLIE_VERSION '$GILLIE_VERSION' (want e.g. v0.1.0)" ;;
            v[0-9]*) ;;
            *) die "bad GILLIE_VERSION '$GILLIE_VERSION' (want e.g. v0.1.0)" ;;
        esac
        base=https://github.com/SzymonSow/gillie/releases/download/$v
    else
        base=https://github.com/SzymonSow/gillie/releases/latest/download
    fi

    case $base in http://*) warn "$base is plain http: the download and its SHA256SUMS are not protected by TLS" ;; esac

    tmp=$(mktemp -d "${TMPDIR:-/tmp}/gillie-install.XXXXXX")
    trap 'rm -rf "$tmp"' EXIT
    trap 'exit 130' INT TERM

    say "downloading $base/$asset"
    fetch "$base/$asset" "$tmp/gillie"
    fetch "$base/SHA256SUMS" "$tmp/SHA256SUMS"

    want=$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1 }' "$tmp/SHA256SUMS")
    # exactly one line for the asset, and it is a sha256 (a second line would put a newline in $want)
    case $want in '' | *[!0-9a-f]*) die "SHA256SUMS needs exactly one sha256 line for $asset" ;; esac
    [ ${#want} -eq 64 ] || die "SHA256SUMS needs exactly one sha256 line for $asset"
    if command -v sha256sum >/dev/null 2>&1; then
        got=$(sha256sum "$tmp/gillie" | awk '{ print $1 }')
    else
        got=$(shasum -a 256 "$tmp/gillie" | awk '{ print $1 }')
    fi
    [ "$got" = "$want" ] || die "checksum mismatch for $asset (got $got, want $want); not installing"
    say "sha256 ok: $got"

    chmod +x "$tmp/gillie"
    say "running: gillie install $*"
    # under curl | sh stdin is the script itself; nothing below may read it
    "$tmp/gillie" install "$@" </dev/null
}

say() { printf 'gillie-install: %s\n' "$1"; }
warn() { printf 'gillie-install: warning: %s\n' "$1" >&2; }
die() {
    printf 'gillie-install: error: %s\n' "$1" >&2
    exit 1
}

fetch() {
    case $1 in
        http://* | https://*)
            # https stays https through redirects; plain http only when the base itself is http
            case $1 in https://*) proto='=https' ;; *) proto='=http,https' ;; esac
            if command -v curl >/dev/null 2>&1; then
                curl -fsSL --proto "$proto" --proto-redir "$proto" --tlsv1.2 -o "$2" "$1" || die "download failed: $1"
            elif command -v wget >/dev/null 2>&1; then
                # shortcut: wget has no redirect scheme limit (and BusyBox wget no TLS flags); curl is tried first
                wget -q -O "$2" "$1" || die "download failed: $1"
            else
                die "need curl or wget"
            fi
            ;;
        *) cp "${1#file://}" "$2" || die "cannot read $1" ;;
    esac
}

main "$@"
