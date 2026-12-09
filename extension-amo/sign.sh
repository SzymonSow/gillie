#!/bin/sh
# AMO unlisted signing through a pinned web-ext (docs/AMO.md). Keys only from the environment, never from argv or files.
#   extension-amo/sign.sh --check-env           exit 2 unless AMO_JWT_ISSUER and AMO_JWT_SECRET are set
#   extension-amo/sign.sh <amo.xpi> <source.zip> sign the xpi's contents on the unlisted channel; signed xpi in dist/signed/
# Same npm bootstrap as tools/amo-lint.sh (sha256-pinned npm, npm ci on the committed lockfile, empty npm configs, .tools/).
set -eu
cd "$(dirname "$0")/.."

if [ -z "${AMO_JWT_ISSUER:-}" ] || [ -z "${AMO_JWT_SECRET:-}" ]; then
  echo "sign-unlisted: AMO_JWT_ISSUER and AMO_JWT_SECRET must be set (AMO > Developer Hub > Manage API Keys); refusing to run" >&2
  exit 2
fi
[ "${1:-}" = "--check-env" ] && exit 0

NPM_VERSION=12.2.3
NPM_SHA256=fa0711dd513fa1386bbad3962a292cb813461cb57dedf07d6eb7efe76dffe897

xpi=${1:?usage: sign.sh <amo.xpi> <source.zip>}
src=${2:?usage: sign.sh <amo.xpi> <source.zip>}
tools=$PWD/.tools
npm_dir=$tools/npm-$NPM_VERSION
sign_dir=$tools/amo-sign

[ -f "$xpi" ] || { echo "sign-unlisted: $xpi not found" >&2; exit 2; }
[ -f "$src" ] || { echo "sign-unlisted: $src not found" >&2; exit 2; }
mkdir -p "$tools"
: > "$tools/npmrc-user"
: > "$tools/npmrc-global"
export npm_config_userconfig="$tools/npmrc-user" npm_config_globalconfig="$tools/npmrc-global" \
  npm_config_cache="$tools/npm-cache" npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false

if [ ! -f "$npm_dir/bin/npm-cli.js" ]; then
  tgz=$tools/npm-$NPM_VERSION.tgz
  curl -sSfL -o "$tgz.part" "https://registry.npmjs.org/npm/-/npm-$NPM_VERSION.tgz"
  echo "$NPM_SHA256  $tgz.part" | sha256sum -c --quiet || { rm -f "$tgz.part"; echo "sign-unlisted: npm tarball checksum mismatch" >&2; exit 1; }
  rm -rf "$npm_dir" && mkdir -p "$npm_dir"
  tar -xzf "$tgz.part" -C "$npm_dir" --strip-components=1
  rm -f "$tgz.part"
fi

# the stamp is written only after a complete install, so an interrupted npm ci is redone
if ! cmp -s extension-amo/sign/package-lock.json "$sign_dir/.installed-lock"; then
  rm -rf "$sign_dir" && mkdir -p "$sign_dir"
  cp extension-amo/sign/package.json extension-amo/sign/package-lock.json "$sign_dir/"
  (cd "$sign_dir" && node "$npm_dir/bin/npm-cli.js" ci --ignore-scripts --no-audit --no-fund --loglevel=error)
  cp extension-amo/sign/package-lock.json "$sign_dir/.installed-lock"
fi

# web-ext signs a directory, so it gets exactly the files of the linted xpi
stage=$(mktemp -d "$PWD/dist/.sign-stage-XXXXXX")
trap 'rm -rf "$stage"' EXIT INT TERM
unzip -q "$xpi" -d "$stage"

WEB_EXT_API_KEY=$AMO_JWT_ISSUER WEB_EXT_API_SECRET=$AMO_JWT_SECRET \
  node "$sign_dir/node_modules/web-ext/bin/web-ext.js" sign --no-input \
  --channel unlisted --source-dir "$stage" --artifacts-dir dist/signed --upload-source-code "$src"
