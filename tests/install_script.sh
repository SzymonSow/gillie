#!/bin/sh
# End-to-end test of install.sh (Linux, macOS) against a local release directory, with an isolated HOME.
#   tests/install_script.sh <release-dir>   a dir with the gillie-* assets and SHA256SUMS (the CI smoke job)
#   tests/install_script.sh                 lays one out from target/release/gillie (make test-install-script)
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
version=$(sed -n 's/^version = "\(.*\)"$/\1/p' "$root/Cargo.toml" | head -n 1)
work=$(mktemp -d "${TMPDIR:-/tmp}/gillie-install-test.XXXXXX")
trap 'rm -rf "$work"' EXIT

fail() {
    printf 'FAIL: %s\n' "$1" >&2
    exit 1
}
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

if [ $# -ge 1 ]; then
    rel=$(cd "$1" && pwd)
else
    case $(uname -s)/$(uname -m) in
        Linux/x86_64) asset=gillie-linux-x86_64 ;;
        Linux/aarch64) asset=gillie-linux-aarch64 ;;
        Darwin/*) asset=gillie-macos-universal ;;
        *) fail "unsupported host $(uname -s)/$(uname -m)" ;;
    esac
    rel=$work/release
    mkdir "$rel"
    cp "$root/target/release/gillie" "$rel/$asset"
    (cd "$rel" && sha "$asset" >SHA256SUMS)
fi

if [ "$(uname -s)" = Darwin ]; then
    manifest="Library/Application Support/Mozilla/NativeMessagingHosts/gillie.json"
else
    manifest=.mozilla/native-messaging-hosts/gillie.json
fi

# fresh HOME and runtime dir per run; PATH keeps the system tools, --no-claude keeps the real claude untouched
run_install() {
    h=$work/home-$1
    shift
    mkdir -p "$h/run"
    env HOME="$h" XDG_RUNTIME_DIR="$h/run" XDG_STATE_HOME="$h/state" XDG_CONFIG_HOME="$h/config" XDG_DATA_HOME="$h/data" \
        GILLIE_BASE_URL="$1" sh "$root/install.sh" --no-claude
}

out=$(run_install ok "$rel") || fail "install.sh failed: $out"
printf '%s\n' "$out"
h=$work/home-ok
bin=$h/.local/lib/gillie/gillie
[ -x "$bin" ] || fail "no executable at $bin"
[ -f "$h/$manifest" ] || fail "no manifest at $h/$manifest"
grep -q "\"path\": \"$bin\"" "$h/$manifest" || fail "manifest does not point at $bin"
got=$("$bin" --version)
[ "$got" = "gillie $version" ] || fail "--version printed '$got', want 'gillie $version'"
# no browser is connected here, so doctor exits non-zero; the install half must still be ok
doc=$(HOME=$h XDG_RUNTIME_DIR=$h/run XDG_STATE_HOME=$h/state "$bin" doctor 2>&1) || true
printf '%s\n' "$doc"
printf '%s\n' "$doc" | grep -q "^ok   manifest: " || fail "doctor does not report the manifest as ok"
printf '%s\n' "$doc" | grep -q "^ok   binary: $bin" || fail "doctor does not report the binary as ok"
leftover=$(find "${TMPDIR:-/tmp}" -maxdepth 1 -name 'gillie-install.*' -newer "$work" 2>/dev/null)
[ -z "$leftover" ] || fail "install.sh left its temp dir: $leftover"

# a binary that does not match SHA256SUMS must be refused before anything is written
bad=$work/tampered
cp -R "$rel" "$bad"
for f in "$bad"/gillie-*; do printf x >>"$f"; done
if out=$(run_install bad "file://$bad" 2>&1); then fail "install.sh accepted a tampered binary: $out"; fi
printf '%s\n' "$out" | grep -q "checksum mismatch" || fail "tampered binary refused without the checksum message: $out"
[ ! -e "$work/home-bad/.local/lib/gillie" ] || fail "tampered install still wrote the binary"

echo "install.sh: ok (gillie $version)"
