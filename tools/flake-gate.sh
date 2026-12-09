#!/bin/sh
# MILESTONES.md M5 flake gate: `make e2e-layer` N times in a row, stopping at the first failure.
# The summary is rewritten after every run, so an interrupted gate still says how far it got.
set -u
cd "$(dirname "$0")/.."

n=${1:-20}
case $n in '' | *[!0-9]* | 0) echo "flake-gate: N must be a positive integer, got '$n'" >&2; exit 2 ;; esac
out=tests/e2e/out
summary=$out/flake-gate.md
log=$out/flake-gate-run.log
faillog=$out/flake-gate-fail.log
mkdir -p "$out"
rm -f "$faillog"

rev=$(git rev-parse --short HEAD 2>/dev/null || echo unknown)
[ -n "$(git status --porcelain 2>/dev/null)" ] && rev="$rev (dirty tree)"
started=$(date -Iseconds)
rows=
write() {
  { printf '# e2e flake gate\n\n- commit: %s\n- started: %s\n- runs requested: %s\n- result: %s\n\n| run | result | seconds |\n|---|---|---|\n' \
      "$rev" "$started" "$n" "$1"
    printf '%b' "$rows"; } > "$summary"
}

write "in progress"
i=1
while [ "$i" -le "$n" ]; do
  t0=$(date +%s)
  if make --no-print-directory e2e-layer > "$log" 2>&1; then r=pass; else r=FAIL; fi
  secs=$(( $(date +%s) - t0 ))
  rows="$rows| $i | $r | $secs |\n"
  echo "flake-gate: run $i/$n $r (${secs}s)"
  if [ "$r" = FAIL ]; then
    mv "$log" "$faillog"
    write "FAILED at run $i of $n ($((i - 1)) consecutive green); log: $faillog"
    tail -n 40 "$faillog"
    echo "flake-gate: FAILED at run $i of $n; summary $summary, log $faillog"
    exit 1
  fi
  write "in progress: $i/$n green"
  i=$((i + 1))
done
rm -f "$log"
write "PASS: $n/$n consecutive green runs"
echo "flake-gate: PASS $n/$n; summary $summary"
