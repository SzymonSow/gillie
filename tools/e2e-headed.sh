#!/bin/sh
# make test-e2e-headed (TEST-PLAN.md §4.5): starts a private nested Wayland compositor and runs the given e2e files with
# GILLIE_E2E_WAYLAND_DISPLAY=<absolute socket path>; the harness then drops --headless and points the browser at it.
set -u
cd "$(dirname "$0")/.."

skip() { echo "test-e2e-headed: SKIPPED: $*"; exit 0; }
[ $# -gt 0 ] || { echo "test-e2e-headed: no test files given" >&2; exit 2; }
grep -q GILLIE_E2E_WAYLAND_DISPLAY tests/e2e/harness.mjs || skip "tests/e2e/harness.mjs does not honour GILLIE_E2E_WAYLAND_DISPLAY yet, so the browser would still run headless"
command -v dbus-run-session > /dev/null || skip "dbus-run-session not found (the compositor needs a private session bus)"
sock=ffa-e2e
if command -v kwin_wayland > /dev/null; then set -- kwin_wayland --virtual --socket "$sock" --width 1280 --height 800 -- "$@"
elif command -v weston > /dev/null; then set -- weston --backend=headless --socket="$sock" --width=1280 --height=800 -- "$@"
else skip "no nested compositor found (kwin_wayland --virtual or weston --backend=headless)"
fi
comp=
while [ "$1" != -- ]; do comp="$comp $1"; shift; done
shift

dir=$(mktemp -d -t ffa-headed.XXXXXX)
mkdir -m 700 "$dir/run" "$dir/home"
pid=
cleanup() {
  if [ -n "$pid" ]; then
    kill -TERM -- "-$pid" 2> /dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 -- "-$pid" 2> /dev/null || break; sleep 0.3; done
    kill -KILL -- "-$pid" 2> /dev/null
  fi
  rm -rf "$dir"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

# env -i and a private bus: the compositor must never reach the user's session bus (kwin can --replace the running KWin over D-Bus),
# display or config; setsid makes its pid a process group id that cleanup kills, and nothing else
env -i PATH="$PATH" HOME="$dir/home" XDG_RUNTIME_DIR="$dir/run" XDG_CONFIG_HOME="$dir/home/.config" \
  XDG_CACHE_HOME="$dir/home/.cache" XDG_DATA_HOME="$dir/home/.local/share" XDG_STATE_HOME="$dir/home/.local/state" \
  setsid dbus-run-session -- $comp > "$dir/compositor.log" 2>&1 &
pid=$!
for _ in $(seq 1 100); do [ -S "$dir/run/$sock" ] && break; kill -0 "$pid" 2> /dev/null || break; sleep 0.1; done
if [ ! -S "$dir/run/$sock" ]; then
  cat "$dir/compositor.log" >&2
  echo "test-e2e-headed: compositor ($comp ) did not come up" >&2
  exit 1
fi
echo "test-e2e-headed: compositor$comp at $dir/run/$sock"
GILLIE_E2E_WAYLAND_DISPLAY="$dir/run/$sock" node --test "$@"
st=$?
echo "test-e2e-headed: exit $st"
exit $st
