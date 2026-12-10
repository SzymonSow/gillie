#!/usr/bin/env node
// Regenerates extension/vendor/ from pinned upstream files; this script is also the AMO "build instructions".
//   node tools/vendor.mjs          fetch, verify sha256, convert, write extension/vendor/*
//   node tools/vendor.mjs --check  same, but compare with the files on disk; exit 1 on any difference
// Routes (docs/AX-TREE.md §0, ARCHITECTURE.md §1.3):
//   pw-roleutils.js  Playwright TS sources from the tagged GitHub tree, types erased with node:module
//                    stripTypeScriptTypes (strip mode: erasable syntax only, so enums/namespaces fail loudly),
//                    each ES module turned into a scoped IIFE, imports rebound, .shadowRoot patched.
//   Readability.js   upstream classic script, byte-identical.
//   Readability-readerable.js  same (isProbablyReaderable: hidden tabs never get tab.isArticle, DECISIONS.md).
//   gifenc.js        upstream CommonJS dist build, byte-identical; background/gifenc-shim.js supplies its `exports`.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

const GH = "https://raw.githubusercontent.com";
const PW = `${GH}/microsoft/playwright/v1.65.2`;
const RD = `${GH}/mozilla/readability/0.6.0`;
const GE = `${GH}/mattdesl/gifenc/v1.0.3`;

export const PINS = {
  cssTokenizer: { url: `${PW}/packages/isomorphic/cssTokenizer.ts`, sha256: "beffbe943b63c10af3cfa325e163e7593f91f0824e18a5f7f77062b119e386bc" },
  domUtils: { url: `${PW}/packages/injected/src/domUtils.ts`, sha256: "a34199b6815641a087691032344fc896cd9affc8ce9323bdda9271ec3524920c" },
  roleUtils: { url: `${PW}/packages/injected/src/roleUtils.ts`, sha256: "22688aca454066235628d2f41dea4f0e9af045f6389375808d4c33039fb3d9b3" },
  pwLicense: { url: `${PW}/LICENSE`, sha256: "45873d00a0dd243596deb4aa23b2493b3d1f0671921bf2538ea431d7380220eb" },
  pwNotice: { url: `${PW}/NOTICE`, sha256: "6d602191187b35b9b01d2cffa01c8469c2c8d9de8a96f1bf868e0f264f51c81d" },
  readability: { url: `${RD}/Readability.js`, sha256: "34dcab3d0832d0019f02990eed6b6124e029e8c32b9f0c6f2550544ff8dff174" },
  readerable: { url: `${RD}/Readability-readerable.js`, sha256: "a98d28805804c1986ceed470678a3f409f150ee7f1d227f8c8239c005d21de65" },
  readabilityLicense: { url: `${RD}/LICENSE.md`, sha256: "a5b1e8181751ce05b85b7bfaa832b785e87086250a5148e679d17ca9bdcfa958" },
  gifenc: { url: `${GE}/dist/gifenc.js`, sha256: "ab1ff6a05a05ddb85f642ae4c3f96d9e69e56fcfc472982172b088344e0fdb59" },
  gifencLicense: { url: `${GE}/LICENSE.md`, sha256: "47bc590c39d8ccccfc544875a9faebf44bafa828ef20315b396b5d0629f0cfd6" },
};

export const SHADOW_PATCHES = 4;
export const SLOT_PATCHES = 3;
export const SENSITIVE_GUARD = "if (globalThis.__ffa?.ax?.sensitive?.(element)) { options.visitedElements.add(element); return emptyCompositeString(); }";

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function fetchPinned({ url, sha256: want }) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const got = sha256(buf);
  if (got !== want) throw new Error(`${url}: sha256 ${got}, pinned ${want}`);
  return buf.toString("utf8");
}

function moduleScope(name, ts) {
  const exported = [];
  const js = stripTypeScriptTypes(ts)
    .replace(/^import \* as (\w+) from '[^']*\/(\w+)';$/gm, "const $1 = __$2;")
    .replace(/^import \{([^}]+)\} from '[^']*\/(\w+)';$/gm, "const {$1} = __$2;")
    .replace(/^export\s+(?=(?:function|class|const|let)\s+(\w+))/gm, (_, n) => (exported.push(n), ""));
  if (/^\s*(import|export)\b/m.test(js)) throw new Error(`${name}: unhandled import/export after conversion`);
  return { exported, code: `const __${name} = (() => {\n${js}\nreturn { ${exported.join(", ")} };\n})();\n` };
}

// Firefox has no openOrClosedAssignedSlot for content scripts (probed on 161), so the slot is found through the host's closed root
const ASSIGNED_SLOT =
  "const __assignedSlot = (n) => n.assignedSlot ?? [...(n.parentElement?.openOrClosedShadowRoot?.querySelectorAll(\"slot\") ?? [])].find((s) => s.assignedNodes().includes(n)) ?? null;\n";

function buildRoleUtils(src) {
  const mods = ["cssTokenizer", "domUtils", "roleUtils"].map((n) => moduleScope(n, src[n]));
  const [, dom, role] = mods;
  const clash = dom.exported.filter((n) => role.exported.includes(n));
  if (clash.length) throw new Error(`domUtils and roleUtils both export ${clash}`);
  let patches = 0;
  let slots = 0;
  let body = mods
    .map((m) => m.code)
    .join("")
    .replace(/\b((?:\w+\.)*\w+)\.shadowRoot\b/g, (_, e) => (patches++, `(${e}.openOrClosedShadowRoot ?? ${e}.shadowRoot)`))
    .replace(/\(([\w.]+(?:\s+)?)\)\.assignedSlot\b|\b((?:\w+\.)*\w+)\.assignedSlot\b/g, (_, a, b) => {
      const e = (a ?? b).trim();
      slots++;
      return `__assignedSlot(${e})`;
    });
  // closed shadow roots are only reachable through the Firefox content-script-only openOrClosedShadowRoot; likewise a node
  // slotted into a closed root reports assignedSlot null, so it would count as unslotted and hidden
  if (patches !== SHADOW_PATCHES) throw new Error(`expected ${SHADOW_PATCHES} .shadowRoot patches, made ${patches}: upstream changed`);
  if (slots !== SLOT_PATCHES) throw new Error(`expected ${SLOT_PATCHES} .assignedSlot patches, made ${slots}: upstream changed`);
  // AccName 2C reads an embedded textbox's .value into the name of its label, button, row or labelledby target; a
  // password, one-time-code or card field contributes nothing instead (AX-TREE.md §3.6)
  const at = "if (!!options.embeddedInLabel || !!options.embeddedInLabelledBy || options.embeddedInTargetElement === 'descendant') {";
  if (body.split(at).length !== 2) throw new Error("expected one AccName 2C embedded-control block: upstream changed");
  body = body.replace(at, `${at}\n    ${SENSITIVE_GUARD}`);
  return (
    "// Generated by tools/vendor.mjs from microsoft/playwright v1.65.2 (Apache-2.0, see NOTICE). Do not edit.\n" +
    "// packages/isomorphic/cssTokenizer.ts + packages/injected/src/{domUtils,roleUtils}.ts: types stripped, each module\n" +
    "// scoped in an IIFE, every shadow-root and assigned-slot read patched to also see closed roots, sensitive embedded\n" +
    "// fields kept out of names (see NOTICE).\n" +
    '(() => {\n"use strict";\n' +
    ASSIGNED_SLOT +
    body +
    "(globalThis.__ffa ??= {}).roleUtils = { ...__domUtils, ...__roleUtils };\n})();\n" +
    'if (typeof module === "object") module.exports = globalThis.__ffa.roleUtils;\n'
  );
}

function buildNotice(src, roleUtils) {
  const pin = (k) => `  ${PINS[k].url}\n    sha256 ${PINS[k].sha256}\n`;
  return `Third-party code in extension/vendor/, generated by tools/vendor.mjs from the pinned upstream files below.

1. pw-roleutils.js: Playwright v1.65.2, https://github.com/microsoft/playwright, Apache License 2.0 (text in section 4)
${pin("cssTokenizer")}${pin("domUtils")}${pin("roleUtils")}  Modified: TypeScript types erased (node:module stripTypeScriptTypes), ES imports/exports
  replaced by per-module IIFE scopes in one classic script, and every \`.shadowRoot\` read replaced by
  \`(e.openOrClosedShadowRoot ?? e.shadowRoot)\` so closed shadow roots are walked, and every \`.assignedSlot\` read
  replaced by \`__assignedSlot(e)\` (a one-line helper at the top of the file that also finds slots inside closed
  roots), so nodes slotted into closed roots count as slotted. In getTextAlternativeInternal's embedded-control step
  (AccName 2C) a field that ffa.ax.sensitive() redacts (password, one-time-code, card number/csc/expiry) contributes an
  empty string, so its value never reaches the name of a label, button, row or aria-labelledby target.
  Generated pw-roleutils.js sha256 ${createHash("sha256").update(roleUtils).digest("hex")}

--- Playwright NOTICE ---
${src.pwNotice}
2. Readability.js, Readability-readerable.js: Mozilla Readability 0.6.0, https://github.com/mozilla/readability, Apache License 2.0 (text in section 4)
${pin("readability")}${pin("readerable")}  Unmodified.

--- Readability LICENSE.md ---
${src.readabilityLicense}
3. gifenc.js: gifenc 1.0.3, https://github.com/mattdesl/gifenc, MIT License
${pin("gifenc")}  Unmodified. Upstream ships no classic-script build, so the extension loads this CommonJS build as a
  classic script right after its own background/gifenc-shim.js, which supplies the global \`exports\` it fills.

--- gifenc LICENSE.md ---
${src.gifencLicense}
4. Apache License 2.0 (Playwright LICENSE file, applies to sections 1 and 2)
${pin("pwLicense")}
${src.pwLicense}`;
}

export async function build() {
  const src = Object.fromEntries(await Promise.all(Object.entries(PINS).map(async ([k, p]) => [k, await fetchPinned(p)])));
  const roleUtils = buildRoleUtils(src);
  return {
    "pw-roleutils.js": roleUtils,
    "Readability.js": src.readability,
    "Readability-readerable.js": src.readerable,
    "gifenc.js": src.gifenc,
    NOTICE: buildNotice(src, roleUtils),
  };
}

if (import.meta.main) {
  const dir = fileURLToPath(new URL("../extension/vendor/", import.meta.url));
  const out = await build();
  if (process.argv.includes("--check")) {
    const bad = Object.keys(out).filter((f) => {
      try {
        return readFileSync(dir + f, "utf8") !== out[f];
      } catch {
        return true;
      }
    });
    if (bad.length) {
      console.error(`vendor: out of date or edited: ${bad.join(", ")}; run node tools/vendor.mjs`);
      process.exit(1);
    }
    console.log("vendor: extension/vendor matches the pinned upstream");
  } else {
    mkdirSync(dir, { recursive: true });
    for (const [f, text] of Object.entries(out)) writeFileSync(dir + f, text);
    console.log(`vendor: wrote ${Object.keys(out).join(", ")}`);
  }
}
