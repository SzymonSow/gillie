#!/usr/bin/env node
// Renames the product: rewrites product.json and every tracked or new non-ignored text file from the identity in product.json to the given one.
//   node tools/rename.mjs --name Gillie [--id gillie] [--gecko-id gillie@gillie] [--dry-run] [--root DIR]
// A line containing "rename:keep", or lines between "rename:off" and "rename:on", are left as they are.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs, isDeepStrictEqual } from "node:util";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// vendor is unmodified upstream; .svg is brand artwork whose drawn wordmark a text rewrite cannot redraw (the shipped extension/pages/mark*.svg are decorative, alt="", so they carry no name); the tool's own fixtures name the codename on purpose
const SKIP = [/^product\.json$/, /^extension\/vendor\//, /\.svg$/, /^tools\/rename\.mjs$/, /^tests\/js\/rename[^/]*\.test\.mjs$/];
// quoted-alone occurrences that are visible text, not ids: manifest name and toolbar title, the GIF watermark, the group-title prefix
const DISPLAY = [/^\s*"(?:name|default_title)": "$/, /Text\("$/, /c\[1\] === "$/, /startsWith\('$/];

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function derive({ name, id = slug(name), geckoId = `${id}@${id}` }) {
  const snake = id.replaceAll("-", "_");
  return {
    name, id, geckoId, hostName: snake, mcpServer: id, binary: id,
    groupTitle: `${name}·`, runtimeDir: id, logDir: `${id}/logs`, envPrefix: `${snake.toUpperCase()}_`,
  };
}

const forms = (p) => ({
  kebab: p.id,
  snake: p.hostName,
  screaming: p.envPrefix.slice(0, -1),
  camel: p.id.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase()),
});

export function validate(from, to) {
  const errs = [];
  if (!isDeepStrictEqual(derive(from), from)) errs.push("product.json does not match derive(name, id, geckoId); it was edited by hand, so fix it before renaming");
  if (!/^[A-Za-z][A-Za-z0-9]*(?: [A-Za-z0-9]+)*$/.test(to.name)) errs.push(`name ${JSON.stringify(to.name)}: letters, digits and single spaces only`);
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(to.id)) errs.push(`id ${JSON.stringify(to.id)}: lowercase words joined by single hyphens`);
  if (!/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$/.test(to.geckoId)) errs.push(`gecko id ${JSON.stringify(to.geckoId)}: must look like name@domain`);
  if (/claude/i.test(to.name + to.id + to.geckoId)) errs.push("the product name must not contain \"Claude\" (trademark)");
  if (!from.id.includes("-") && to.id.includes("-")) errs.push(`${from.id} is one word, so its kebab, snake and camel forms are the same string and cannot be told apart for ${to.id}; pick a one-word id`);
  return errs;
}

// only needed while name and id are the same string (the codename): visible text gets the new name, everything else the new id
function display(before, after, md) {
  if (after[0] === "·") return true;
  const regexStart = /(?:^|[\s(,=!&|:?])\/$/.test(before);
  if ((!regexStart && /[\w/.@$\\~-]$/.test(before)) || /^(?:[\w/@\\-]|\.\w)/.test(after)) return false;
  if (/^ (?:mcp|install|uninstall|doctor|--)(?![\w-])|^ [<{]/.test(after) || /--scope user $/.test(before)) return false;
  if (md && before.endsWith("`")) return false; // inline code in docs is a command, a path or an id
  if (DISPLAY.some((r) => r.test(before))) return true;
  const q = before.at(-1);
  return !(q && "\"'`".includes(q) && after[0] === q);
}

export function rewriter(from, to) {
  const f = forms(from), t = forms(to);
  const parts = [["gecko", esc(from.geckoId)]];
  if (from.name !== from.id) parts.push(["name", `(?<![A-Za-z0-9])${esc(from.name)}(?![A-Za-z0-9])`]);
  parts.push(["screaming", `(?<![A-Za-z0-9])${esc(f.screaming)}(?![A-Za-z0-9])`]);
  if (f.snake !== f.kebab) parts.push(["snake", `(?<![A-Za-z0-9])${esc(f.snake)}(?![A-Za-z0-9])`]);
  parts.push(["kebab", `(?<![A-Za-z0-9])${esc(f.kebab)}(?![A-Za-z0-9])`]);
  // after kebab: a one-word id is caught there alone, and here only as the head of a camelCase name
  parts.push(["camel", `(?<![A-Za-z0-9])${esc(f.camel)}(?![a-z0-9])`]);
  const re = new RegExp(parts.map(([k, p]) => `(?<${k}>${p})`).join("|"), "g");
  return (line, hit, md = false) => line.replace(re, (m, ...a) => {
    const g = a.at(-1), off = a.at(-3);
    const rep = g.gecko !== undefined ? to.geckoId
      : g.name !== undefined ? to.name
      : g.screaming !== undefined ? t.screaming
      : g.snake !== undefined ? t.snake
      : g.camel !== undefined ? t.camel
      : from.name === from.id && display(line.slice(0, off), line.slice(off + m.length), md) ? to.name : to.id;
    if (rep !== m) hit(m, rep, off);
    return rep;
  });
}

export function transform(text, rw, md = false) {
  let off = false;
  const hits = [];
  const out = text.split("\n").map((line, i) => {
    if (line.includes("rename:off")) off = true;
    else if (line.includes("rename:on")) off = false;
    if (off || line.includes("rename:keep")) return line;
    return rw(line, (old, rep, col) => hits.push({ line: i + 1, col: col + 1, old, rep }), md);
  });
  return { text: out.join("\n"), hits };
}

export function files(root) {
  return execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" })
    .split("\0")
    .filter((f) => f && !SKIP.some((r) => r.test(f)) && fs.lstatSync(path.join(root, f), { throwIfNoEntry: false })?.isFile())
    .sort();
}

export function rename(root, args, { dryRun = false, log = console.log } = {}) {
  const from = JSON.parse(fs.readFileSync(path.join(root, "product.json"), "utf8"));
  const to = derive(args);
  const errs = validate(from, to);
  if (errs.length) throw new Error(errs.join("\n"));
  const rw = rewriter(from, to);
  const changed = [];
  let total = 0;
  for (const f of files(root)) {
    const p = path.join(root, f);
    const buf = fs.readFileSync(p);
    if (buf.includes(0)) continue;
    const { text, hits } = transform(buf.toString("utf8"), rw, f.endsWith(".md"));
    if (!hits.length) continue;
    changed.push(f);
    total += hits.length;
    log(`${f}  ${hits.length}`);
    if (dryRun) for (const h of hits) log(`  ${h.line}:${h.col}  ${h.old} -> ${h.rep}`);
    else fs.writeFileSync(p, text);
  }
  if (!dryRun) {
    fs.writeFileSync(path.join(root, "product.json"), JSON.stringify(to, null, 2) + "\n");
    // shorter or longer names move line widths, and make test runs cargo fmt --check
    if (changed.some((f) => f.endsWith(".rs")) && fs.existsSync(path.join(root, "Cargo.toml"))) {
      try {
        execFileSync("cargo", ["fmt"], { cwd: root, stdio: "inherit" });
      } catch (e) {
        log(`warning: cargo fmt failed (${e.message}); run it before make test`);
      }
    }
  }
  log(`${total} replacements in ${changed.length} files${dryRun ? " (dry run, nothing written)" : ""}: ${from.name} / ${from.id} -> ${to.name} / ${to.id}`);
  return { from, to, changed, total };
}

if (import.meta.main) {
  const { values: v } = parseArgs({
    options: { name: { type: "string" }, id: { type: "string" }, "gecko-id": { type: "string" }, "dry-run": { type: "boolean" }, root: { type: "string" } },
  });
  if (!v.name) {
    console.error("usage: node tools/rename.mjs --name <Display Name> [--id <kebab-id>] [--gecko-id <id@domain>] [--dry-run] [--root <repo>]");
    process.exit(2);
  }
  try {
    rename(path.resolve(v.root ?? ROOT), { name: v.name, id: v.id, geckoId: v["gecko-id"] }, { dryRun: v["dry-run"] });
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
}
