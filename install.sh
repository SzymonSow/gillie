#!/bin/sh
# Installs the Gillie companion from a GitHub release (Linux, macOS):
#   curl -fsSL https://github.com/SzymonSow/gillie/releases/latest/download/install.sh | sh
#   curl -fsSL https://github.com/SzymonSow/gillie/releases/latest/download/install.sh | sh -s -- --no-claude
# Arguments go to `gillie install`. GILLIE_VERSION=v0.1.0 picks a release; GILLIE_BASE_URL (URL or local directory) replaces the download location.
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
        base=https://github.com/SzymonSow/gillie/releases/download/$v
    else
        base=https://github.com/SzymonSow/gillie/releases/latest/download
    fi

    tmp=$(mktemp -d "${TMPDIR:-/tmp}/gillie-install.XXXXXX")
    trap 'rm -rf "$tmp"' EXIT
    trap 'exit 130' INT TERM

    say "downloading $base/$asset"
    fetch "$base/$asset" "$tmp/gillie"
    fetch "$base/SHA256SUMS" "$tmp/SHA256SUMS"

    want=$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1 }' "$tmp/SHA256SUMS")
    [ -n "$want" ] || die "SHA256SUMS has no entry for $asset"
    if command -v sha256sum >/dev/null 2>&1; then
        got=$(sha256sum "$tmp/gillie" | awk '{ print $1 }')
    else
        got=$(shasum -a 256 "$tmp/gillie" | awk '{ print $1 }')
    fi
    [ "$got" = "$want" ] || die "checksum mismatch for $asset (got $got, want $want); not installing"
    say "sha256 ok: $got"

    chmod +x "$tmp/gillie"
    say "running: gillie install $*"
    "$tmp/gillie" install "$@"
}

say() { printf 'gillie-install: %s\n' "$1"; }
die() {
    printf 'gillie-install: error: %s\n' "$1" >&2
    exit 1
}

fetch() {
    case $1 in
        http://* | https://*)
            if command -v curl >/dev/null 2>&1; then
                curl -fsSL --proto '=https,http' -o "$2" "$1" || die "download failed: $1"
            elif command -v wget >/dev/null 2>&1; then
                wget -q -O "$2" "$1" || die "download failed: $1"
            else
                die "need curl or wget"
            fi
            ;;
        *) cp "${1#file://}" "$2" || die "cannot read $1" ;;
    esac
}

main "$@"
