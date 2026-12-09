#!/bin/sh
# addons-linter without system npm: a pinned npm tarball (sha256) runs `npm ci` on the committed lockfile, which checks
# every package's integrity; everything lands in the ignored .tools/ and nothing reads or writes the user's npm config.
set -eu
cd "$(dirname "$0")/.."

NPM_VERSION=12.2.3
NPM_SHA256=fa0711dd513fa1386bbad3962a292cb813461cb57dedf07d6eb7efe76dffe897

xpi=${1:-dist/gillie.xpi}
report=${2:-dist/amo-lint.json}
expected=${3:-}
tools=$PWD/.tools
npm_dir=$tools/npm-$NPM_VERSION
lint_dir=$tools/amo-lint

[ -f "$xpi" ] || { echo "amo-lint: $xpi not found" >&2; exit 2; }
mkdir -p "$tools"
: > "$tools/npmrc-user"
: > "$tools/npmrc-global"
export npm_config_userconfig="$tools/npmrc-user" npm_config_globalconfig="$tools/npmrc-global" \
  npm_config_cache="$tools/npm-cache" npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false

if [ ! -f "$npm_dir/bin/npm-cli.js" ]; then
  tgz=$tools/npm-$NPM_VERSION.tgz
  curl -sSfL -o "$tgz.part" "https://registry.npmjs.org/npm/-/npm-$NPM_VERSION.tgz"
  echo "$NPM_SHA256  $tgz.part" | sha256sum -c --quiet || { rm -f "$tgz.part"; echo "amo-lint: npm tarball checksum mismatch" >&2; exit 1; }
  rm -rf "$npm_dir" && mkdir -p "$npm_dir"
  tar -xzf "$tgz.part" -C "$npm_dir" --strip-components=1
  rm -f "$tgz.part"
fi

# the stamp is written only after a complete install, so an interrupted npm ci is redone
if ! cmp -s tools/amo-lint/package-lock.json "$lint_dir/.installed-lock"; then
  rm -rf "$lint_dir" && mkdir -p "$lint_dir"
  cp tools/amo-lint/package.json tools/amo-lint/package-lock.json "$lint_dir/"
  (cd "$lint_dir" && node "$npm_dir/bin/npm-cli.js" ci --ignore-scripts --no-audit --no-fund --loglevel=error)
  cp tools/amo-lint/package-lock.json "$lint_dir/.installed-lock"
fi

mkdir -p "$(dirname "$report")"
set +e
node "$lint_dir/node_modules/addons-linter/bin/addons-linter" --output json "$xpi" > "$report"
status=$?
set -e
node -e '
const [report, xpi, version, status, expected] = process.argv.slice(1);
const fs = require("fs");
const j = JSON.parse(fs.readFileSync(report, "utf8"));
for (const t of ["errors", "warnings", "notices"]) for (const m of j[t]) console.log(`${t.slice(0, -1).padEnd(7)} ${m.code} ${m.file ?? ""}${m.line ? ":" + m.line : ""} ${m.message}`);
const s = j.summary;
console.log(`amo-lint: addons-linter ${version} on ${xpi}: ${s.errors} errors, ${s.warnings} warnings, ${s.notices} notices (exit ${status}); full report ${report}`);
if (expected) {
  // "code file" per warning, as a multiset: the reviewer notes explain exactly this list
  const got = j.warnings.map((m) => `${m.code} ${m.file ?? ""}`).sort();
  const want = fs.readFileSync(expected, "utf8").split("\n").filter(Boolean).sort();
  const take = (a, b) => { const r = [...b]; return a.filter((x) => { const i = r.indexOf(x); return i < 0 || !r.splice(i, 1); }); };
  const extra = take(got, want), missing = take(want, got);
  for (const x of extra) console.log(`amo-lint: unexpected warning ${x}`);
  for (const x of missing) console.log(`amo-lint: expected warning gone ${x}`);
  if (extra.length || missing.length) { console.log(`amo-lint: warnings differ from ${expected}; explain them in docs/AMO.md section 3 and update the list`); process.exit(1); }
}
' "$report" "$xpi" "$(node -p "require('$lint_dir/node_modules/addons-linter/package.json').version")" "$status" "$expected"
exit $status
