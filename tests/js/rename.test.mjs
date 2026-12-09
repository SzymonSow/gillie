import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { derive, validate, rewriter, transform, files, rename } from "../../tools/rename.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");
const CODENAME = derive({ name: "ff-agent", id: "ff-agent", geckoId: "ff-agent@codename" });
const GILLIE = derive({ name: "Gillie" });
const line = (from, to, s, md = false) => rewriter(from, to)(s, () => {}, md);

test("derive fills every identity string from name, id and gecko id", () => {
  assert.deepEqual(GILLIE, {
    name: "Gillie", id: "gillie", geckoId: "gillie@gillie", hostName: "gillie", mcpServer: "gillie", binary: "gillie",
    groupTitle: "Gillie·", runtimeDir: "gillie", logDir: "gillie/logs", envPrefix: "GILLIE_",
  });
  assert.equal(derive({ name: "Quill Mate" }).hostName, "quill_mate");
});

test("the codename splits into visible name and id by context", () => {
  const cases = [
    ['  "name": "ff-agent",', '  "name": "Gillie",'],
    ['    "default_title": "ff-agent",', '    "default_title": "Gillie",'],
    ['"serverInfo": {"name": "ff-agent", "version": VERSION},', '"serverInfo": {"name": "gillie", "version": VERSION},'],
    ['  "name": "ff-agent-amo-lint",', '  "name": "gillie-amo-lint",'],
    ["const title = (sid) => `ff-agent·${sid.slice(0, 4)}`;", "const title = (sid) => `Gillie·${sid.slice(0, 4)}`;"],
    ["path.join(h.dirs.run, 'ff-agent')", "path.join(h.dirs.run, 'gillie')"],
    ['g.fillText("ff-agent", W - w - 10, 18);', 'g.fillText("Gillie", W - w - 10, 18);'],
    ["run `ff-agent install`", "run `gillie install`"],
    ["claude mcp add --scope user ff-agent -- <binary> mcp", "claude mcp add --scope user gillie -- <binary> mcp"],
    ['"run yourself: claude mcp remove --scope user ff-agent"', '"run yourself: claude mcp remove --scope user gillie"'],
    ['println!("ff-agent {}", env!("CARGO_PKG_VERSION"));', 'println!("gillie {}", env!("CARGO_PKG_VERSION"));'],
    ['"ff-agent/timeout": 5000', '"gillie/timeout": 5000'],
    ["use ff_agent::ipc;", "use gillie::ipc;"],
    ["process.env.FF_AGENT_FIREFOX", "process.env.GILLIE_FIREFOX"],
    ["CARGO_BIN_EXE_ff-agent", "CARGO_BIN_EXE_gillie"],
    ["export const ffAgentBin = x;", "export const gillieBin = x;"],
    ['"id": "ff-agent@codename"', '"id": "gillie@gillie"'],
    ["harness-probe@ff-agent", "harness-probe@gillie"],
    ["~/.local/lib/ff-agent/ff-agent and ff_agent.json", "~/.local/lib/gillie/gillie and gillie.json"],
    ["$XDG_STATE_HOME/ff-agent/logs/ff-agent.log", "$XDG_STATE_HOME/gillie/logs/gillie.log"],
    ['`ff-agent needs approval: ${x}`', '`Gillie needs approval: ${x}`'],
    ["<title>ff-agent approval</title>", "<title>Gillie approval</title>"],
    ["blocked in ff-agent settings.", "blocked in Gillie settings."],
    ["mcp__ff-agent__navigate", "mcp__gillie__navigate"],
    ["assert.match(m, /ff-agent: share a tab/);", "assert.match(m, /Gillie: share a tab/);"],
  ];
  for (const [a, b] of cases) assert.equal(line(CODENAME, GILLIE, a), b, a);
  assert.equal(line(CODENAME, GILLIE, "`ff-agent mpc` and `ff-agent·<sid4>`; ff-agent's hook", true), "`gillie mpc` and `Gillie·<sid4>`; Gillie's hook");
});

test("a two-word name maps every case form", () => {
  const to = derive({ name: "Quill Mate" });
  assert.equal(
    line(CODENAME, to, "ff-agent·1 ff_agent FF_AGENT_X ffAgentBin 'ff-agent' ff-agent@codename"),
    "Quill Mate·1 quill_mate QUILL_MATE_X quillMateBin 'quill-mate' quill-mate@quill-mate",
  );
});

test("after the rename the name and the id are told apart by case", () => {
  const to = derive({ name: "Wren" });
  assert.equal(line(GILLIE, to, "Gillie· gillie gillieBin GILLIE_X gillie@gillie gillie-amo"), "Wren· wren wrenBin WREN_X wren@wren wren-amo");
  assert.equal(line(GILLIE, GILLIE, "Gillie· gillie gillieBin GILLIE_X"), "Gillie· gillie gillieBin GILLIE_X");
});

test("rename:keep and rename:off/on leave lines alone", () => {
  const rw = rewriter(CODENAME, GILLIE);
  const src = "ff-agent\nold ff-agent <!-- rename:keep -->\n<!-- rename:off -->\nff_agent\n<!-- rename:on -->\nff-agent";
  const { text, hits } = transform(src, rw);
  assert.equal(text, "Gillie\nold ff-agent <!-- rename:keep -->\n<!-- rename:off -->\nff_agent\n<!-- rename:on -->\nGillie");
  assert.equal(hits.length, 2);
});

test("validate refuses bad targets and a hand-edited product.json", () => {
  assert.deepEqual(validate(CODENAME, GILLIE), []);
  assert.match(validate(CODENAME, derive({ name: "Claudette" })).join(), /Claude/);
  assert.match(validate(GILLIE, derive({ name: "Quill Mate" })).join(), /one word/);
  assert.match(validate({ ...CODENAME, hostName: "x" }, GILLIE).join(), /edited by hand/);
  assert.match(validate(CODENAME, derive({ name: "Gil.lie", id: "gillie" })).join(), /name/);
});

test("rename on a temp repo: dry run writes nothing, the run is idempotent, vendor, svg and binaries are skipped", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rename-test-"));
  try {
    const put = (f, s) => (fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }), fs.writeFileSync(path.join(root, f), s));
    put("product.json", JSON.stringify(CODENAME));
    put("src/main.rs", 'println!("ff-agent {}", v);\n');
    put("README.md", "# ff-agent\n\nRun `ff-agent doctor`.\n");
    put("extension/vendor/x.js", "ff-agent\n");
    put("assets/logo.svg", "<title>ff-agent</title>\n");
    put("icon.png", Buffer.from([0, 1, ...Buffer.from("ff-agent")]));
    put("ignored/out.txt", "ff-agent\n");
    put(".gitignore", "ignored/\n");
    execFileSync("git", ["init", "-q", root]);
    const snap = () => Object.fromEntries(["product.json", ...files(root), "extension/vendor/x.js", "assets/logo.svg", "ignored/out.txt"].map((f) => [f, fs.readFileSync(path.join(root, f), "latin1")]));
    const before = snap();
    const quiet = { log: () => {} };
    assert.equal(rename(root, { name: "Gillie" }, { ...quiet, dryRun: true }).total, 3);
    assert.deepEqual(snap(), before);
    const r = rename(root, { name: "Gillie" }, quiet);
    assert.deepEqual(r.changed, ["README.md", "src/main.rs"]);
    const after = snap();
    assert.equal(after["README.md"], "# Gillie\n\nRun `gillie doctor`.\n");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "product.json"), "utf8")), GILLIE);
    for (const f of ["extension/vendor/x.js", "assets/logo.svg", "icon.png", "ignored/out.txt"]) assert.equal(after[f], before[f], f);
    assert.equal(rename(root, { name: "Gillie" }, quiet).total, 0);
    assert.deepEqual(snap(), after);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("product.json is consistent and the rename reaches every spelling of the current id in the repo", () => {
  const from = JSON.parse(fs.readFileSync(path.join(ROOT, "product.json"), "utf8"));
  assert.deepEqual(derive(from), from);
  const to = derive({ name: from.id === "zzq" ? "Qqz" : "Zzq" });
  const rw = rewriter(from, to);
  const any = new RegExp(from.id.split("-").join("[-_ ]?"), "i");
  const left = [];
  for (const f of files(ROOT)) {
    const buf = fs.readFileSync(path.join(ROOT, f));
    if (buf.includes(0)) continue;
    let off = false;
    transform(buf.toString("utf8"), rw, f.endsWith(".md")).text.split("\n").forEach((l, i) => {
      if (l.includes("rename:off")) off = true;
      else if (l.includes("rename:on")) off = false;
      if (!off && !l.includes("rename:keep") && any.test(l)) left.push(`${f}:${i + 1}: ${l.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(left, []);
});

test("the svgs shipped in extension/ carry no product name, since the rename skips every .svg", () => {
  const { name, id } = JSON.parse(fs.readFileSync(path.join(ROOT, "product.json"), "utf8"));
  const svgs = execFileSync("git", ["ls-files", "extension/*.svg"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
  assert.ok(svgs.length > 0);
  for (const f of svgs) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), "utf8"), new RegExp(`${name}|${id}`, "i"), f);
});
