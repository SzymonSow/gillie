import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startM1, openMcp, agentTab, refOf, poll } from './m1_helpers.mjs';

let h, c, roles, all;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  roles = await agentTab(h, c, `${h.server.a}/m2/roles.html`);
  all = await read(roles, { filter: 'all' });
});
after(async () => { await h?.close(); });

const read = async (tab, args = {}) => (await c.ok('read_page', { tabId: tab.tabId, ...args })).text.split('\n\nTab Context:')[0];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const indent = (l) => l.match(/^ */)[0].length;
const REF = String.raw`\[(ref_(?:f\d+_)?\d+)\]`;

function lineOf(text, role, name) {
  const re = new RegExp(`^ *${role}${name == null ? '' : ` "${esc(name)}"`}(?: |$)`);
  const l = text.split('\n').find((x) => re.test(x));
  assert.ok(l, `no ${role} "${name}" line in:\n${text}`);
  return l;
}
const flagged = (text, role, name, ...flags) => {
  const l = lineOf(text, role, name);
  for (const f of flags) assert.ok(l.includes(f), `${role} "${name}" lacks ${f}: ${l}`);
  return l;
};

// lines nested under the first line matching re (deeper indent, up to the next sibling)
function block(text, re) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => re.test(l));
  assert.ok(i >= 0, `no line ${re} in:\n${text}`);
  const out = [];
  for (const l of lines.slice(i + 1)) {
    if (indent(l) <= indent(lines[i])) break;
    out.push(l);
  }
  return { line: lines[i], kids: out };
}

function findCtx(tree, pred) {
  for (const t of tree) {
    if (pred(t)) return t.context;
    const k = findCtx(t.children ?? [], pred);
    if (k) return k;
  }
  return null;
}

test('roles, names, states and values', () => {
  lineOf(all, 'banner');
  lineOf(all, 'navigation', 'Primary');
  lineOf(all, 'main');
  lineOf(all, 'form', 'Preferences');
  flagged(all, 'heading', 'Roles fixture', '[level=1]');
  flagged(all, 'heading', 'Controls', '[level=2]');
  flagged(all, 'button', 'Bold', '[pressed]');
  flagged(all, 'button', 'Menu', '[collapsed]', '[haspopup=menu]');
  flagged(all, 'button', 'Details', '[expanded]');
  flagged(all, 'button', 'Disabled action', '[disabled]');
  flagged(all, 'checkbox', 'I agree', '[checked]');
  flagged(all, 'checkbox', 'Select all', '[checked=mixed]');
  lineOf(all, 'radiogroup', 'Size');
  flagged(all, 'radio', '42', '[checked]');
  flagged(all, 'radio', '43', '[disabled]');
  flagged(all, 'textbox', 'Full name', 'value="Ada Lovelace"', '[required]');
  flagged(all, 'textbox', 'Email', '[invalid]');
  flagged(all, 'textbox', 'Account id', 'value="A-17"', '[readonly]');
  lineOf(all, 'textbox', 'Billing address');
  flagged(all, 'slider', 'Volume', 'value="30"');
  flagged(all, 'searchbox', 'Site search', 'placeholder="Search…"');
  flagged(all, 'spinbutton', 'Quantity', 'value="2"');
  flagged(all, 'button', 'Accent colour', 'type="color"', 'value="#336699"');
  lineOf(all, 'group', 'Shipping');
  flagged(all, 'textbox', 'Street', '[disabled]');
  flagged(all, 'button', 'Ship it', '[disabled]');
  assert.match(all, /^ *button \[ref_\d+\] \[hint=close\]$/m, 'unnamed icon button carries a hint');
  lineOf(all, 'button', 'Favourite');
  lineOf(all, 'img', 'Company logo');
  for (const m of all.split('\n').slice(1)) if (!/^ *(text|…|option) /.test(m)) assert.match(m, new RegExp(REF), `element line without a ref: ${m}`);
  const nums = [...all.matchAll(/\[ref_(\d+)\]/g)].map((m) => m[1]);
  assert.equal(new Set(nums).size, nums.length, 'every ref is unique');
});

test('select options: up to 10 listed with selection and value, more collapse to a count', () => {
  const colour = block(all, /^ *combobox "Colour" \[ref_\d+\] value="Black"/);
  assert.deepEqual(colour.kids.map((l) => l.trim()), ['option "Black" (selected) value="blk"', 'option "White" value="wht"', 'option "Red" value="red"']);
  flagged(all, 'combobox', 'Country', 'value="Country 7"', '[options=250]');
  assert.doesNotMatch(all, /option "Country 1"/);
});

test('links: same-origin path, cross-origin URL, no javascript: href', () => {
  flagged(all, 'link', 'Find page', 'href="/m2/find.html"');
  flagged(all, 'link', 'External docs', 'href="http://example.invalid/docs?a=1"');
  assert.doesNotMatch(lineOf(all, 'link', 'Script link'), /href=/);
});

test('sensitive values are redacted, never emitted', async () => {
  flagged(all, 'textbox', 'Password', 'type="password"', '[value redacted]');
  flagged(all, 'textbox', 'One-time code', '[value redacted]');
  assert.deepEqual(await h.page(roles.ctx, '[pw.value, document.querySelector("[autocomplete]").value]'), ['hunter2-secret', '864213'], 'page truth: the values are in the DOM');
  for (const secret of ['hunter2-secret', '864213']) assert.ok(!all.includes(secret), `${secret} leaked`);
});

test('tables, grids, scroll containers and sibling compression', async () => {
  lineOf(all, 'table', 'People');
  assert.match(all, /^ *row "Name \| Age \| City"/m);
  assert.match(all, /^ *row "Alice \| 30 \| Paris"/m);
  const lines = all.split('\n');
  const link = lines.findIndex((l) => /^ *link "Bob page" \[ref_\d+\] href="\/m2\/bob\.html"$/.test(l));
  assert.ok(link > 0, 'the link inside a table row is listed');
  const parent = lines.slice(0, link).findLast((l) => indent(l) < indent(lines[link]));
  assert.match(parent, /^ *row\b.*\[ref_\d+\]/, 'a row with an interactive cell is emitted as a row line with its interactive descendants');
  flagged(all, 'grid', 'Orders', '[rows=5000]');
  flagged(all, 'region', 'Activity', '[scroll]');

  const many = block(all, /^ *list "Many items" \[ref_\d+\]/);
  const listRef = many.line.match(/\[(ref_\d+)\]/)[1];
  const items = many.kids.filter((l) => /^ *listitem /.test(l));
  assert.equal(items.length, 30, `first 30 of 60 items:\n${many.kids.join('\n')}`);
  assert.match(items[0], /listitem \[ref_\d+\] "Item 1"$/);
  assert.match(many.kids.at(-1).trim(), new RegExp(`^… 30 more listitem \\(use ref_id=${listRef} to expand\\)$`));
  const expanded = await read(roles, { ref_id: listRef });
  assert.match(expanded, /listitem \[ref_\d+\] "Item 60"/, 'ref_id on the list expands every item');
});

test('visibility: hidden content pruned, AT-visible and visually visible content kept', () => {
  for (const kept of ['Reshown child', 'Visible but aria hidden', 'Transparent text', 'Screen reader only', 'More info', 'Content visibility text']) {
    assert.ok(all.includes(kept), `kept: ${kept}`);
  }
  for (const gone of ['Gone display none', 'Hidden parent text', 'Gone hidden attr', 'Details body', 'Inert button', 'Pixel']) {
    assert.ok(!all.includes(gone), `pruned: ${gone}`);
  }
});

test('states follow the live DOM', async () => {
  await h.page(roles.ctx, '(agree.checked = false, colour.value = "red", document.querySelector("[aria-pressed]").setAttribute("aria-pressed", "false"))');
  const now = await read(roles, { filter: 'all' });
  assert.doesNotMatch(lineOf(now, 'checkbox', 'I agree'), /\[checked\]/);
  assert.doesNotMatch(lineOf(now, 'button', 'Bold'), /\[pressed\]/);
  flagged(now, 'combobox', 'Colour', 'value="Red"');
  assert.match(now, /^ *option "Red" \(selected\) value="red"$/m);
  assert.equal(refOf(now, 'I agree', 'checkbox'), refOf(all, 'I agree', 'checkbox'), 'a state change keeps the ref');
  await h.page(roles.ctx, '(agree.checked = true, colour.value = "blk", document.querySelector("[aria-pressed]").setAttribute("aria-pressed", "true"))');
});

test('filter interactive: controls, headings and context, no text lines', async () => {
  const t = await read(roles, { filter: 'interactive', scope: 'page' });
  for (const [role, name] of [['button', 'Bold'], ['textbox', 'Full name'], ['link', 'Find page'], ['heading', 'Data'], ['form', 'Preferences'], ['navigation', 'Primary'], ['radiogroup', 'Size'], ['group', 'Shipping'], ['button', 'Far button']]) {
    lineOf(t, role, name);
  }
  assert.match(t, /\[ref_\d+\].*Open tile|Open tile.*\[ref_\d+\]/, 'cursor:pointer + onclick div is listed (heuristic interactivity)');
  assert.match(t, /\[ref_\d+\].*Custom toggle|Custom toggle.*\[ref_\d+\]/, 'focusable custom element is listed');
  assert.doesNotMatch(t, /^ *text /m);
  for (const gone of ['Transparent text', 'Item 1"', 'Far paragraph', 'Event one']) assert.ok(!t.includes(gone), `no text: ${gone}`);
});

test('viewport scope by default; scope page and filter all widen it', async () => {
  const vp = await h.page(roles.ctx, '({ w: innerWidth, h: innerHeight, sh: document.documentElement.scrollHeight })');
  const def = await read(roles);
  assert.match(def.split('\n')[0], new RegExp(`\\| viewport ${vp.w}x${vp.h} @ 0,0 of ${vp.sh} \\| scope: viewport; filter:"all" or scope:"page" for whole page`));
  assert.match(def, /heading "Roles fixture"/);
  assert.ok(!def.includes('Far button') && !def.includes('Far heading'), 'below-the-fold content is out of the default scope');
  const inter = await read(roles, { filter: 'interactive' });
  assert.match(inter.split('\n')[0], /\| scope: viewport; /);
  assert.ok(inter.includes('"Bold"') && !inter.includes('Far button'));
  assert.match((await read(roles, { filter: 'interactive', scope: 'page' })).split('\n')[0], /\| scope: page$|\| scope: page \|/);
  assert.match(all.split('\n')[0], /\| scope: page$|\| scope: page \|/);
  assert.ok(all.includes('Far button'));

  const sy = Math.round(await h.page(roles.ctx, '(document.getElementById("farbtn").scrollIntoView({ block: "center" }), scrollY)'));
  assert.ok(sy > 1000, `scrolled to ${sy}`);
  try {
    const low = await read(roles);
    assert.match(low.split('\n')[0], new RegExp(`@ 0,${sy} of ${vp.sh} \\|`), 'header states the live scroll position');
    lineOf(low, 'button', 'Far button');
    assert.ok(!low.includes('Roles fixture'), 'the top of the page is now out of scope');
  } finally {
    await h.page(roles.ctx, 'scrollTo(0, 0)');
  }
});

test('depth limits emitted levels and points at the subtree', async () => {
  const t = await read(roles, { filter: 'all', depth: 2 });
  const lines = t.split('\n').slice(1);
  assert.ok(lines.every((l) => indent(l) <= 2), 'nothing deeper than depth');
  const deep = lines.filter((l) => indent(l) === 2);
  assert.ok(deep.length > 0 && deep.every((l) => /^ {2}… \(\d+ nodes deeper; use ref_id=ref_\d+\)$/.test(l)), deep.join('\n'));
  lineOf(t, 'form', 'Preferences');
  assert.ok(!t.includes('"Bold"'), 'level-2 content is behind the marker');
});

test('ref_id scopes to a subtree with a breadcrumb', async () => {
  const size = refOf(all, 'Size', 'radiogroup');
  const t = await read(roles, { ref_id: size });
  const lines = t.split('\n');
  assert.match(lines[0], new RegExp(`\\| scope: subtree of ${size}`));
  assert.equal(lines[1], '# in: main > form "Preferences"');
  assert.match(lines[2], new RegExp(`^radiogroup "Size" \\[${size}\\]$`));
  assert.deepEqual(lines.slice(3).map((l) => l.replace(/ \[ref_\d+\]/, '')), [' radio "42" [checked]', ' radio "43" [disabled]']);
  assert.equal(refOf(t, '42', 'radio'), refOf(all, '42', 'radio'), 'a subtree read keeps refs');
});

test('max_chars cuts at a line boundary with the CiC footer and narrowing hints', async () => {
  const t = await read(roles, { filter: 'all', max_chars: 600 });
  const m = t.match(/\n\[output truncated at (\d+) of (\d+) characters\. Pass a larger max_chars \(default 50000\) to see more, or use ref_id or a smaller depth to focus\.\]/);
  assert.ok(m, t);
  const kept = t.slice(0, m.index);
  assert.ok(kept.length <= 600 && Number(m[1]) === kept.length, `kept ${kept.length}, footer says ${m[1]}`);
  assert.ok(all.startsWith(kept + '\n'), 'the kept part is whole lines of the full output');
  assert.equal(Number(m[2]), all.length, 'footer names the full size');
  assert.match(t, /\n# narrow with ref_id on: .*banner \[ref_\d+\].*main \[ref_\d+\]/);
});

test('focused element: header and flag', async () => {
  await h.page(roles.ctx, 'fullname.focus()');
  try {
    const t = await read(roles, { filter: 'all' });
    const ref = refOf(t, 'Full name', 'textbox');
    assert.match(t.split('\n')[0], new RegExp(` \\| focused ${ref}(?: |$)`));
    flagged(t, 'textbox', 'Full name', '[focused]');
  } finally {
    await h.page(roles.ctx, 'fullname.blur()');
  }
});

test('modal dialog: only the dialog is listed; aria-modal is flagged but keeps the page', async () => {
  const tab = await agentTab(h, c, `${h.server.a}/m2/modal.html`);
  await h.page(tab.ctx, 'dlg.showModal()');
  const t = await read(tab, { filter: 'all' });
  assert.match(t.split('\n')[0], / \| modal: page behind dialog is inert$/);
  lineOf(t, 'dialog', 'Confirm delete');
  lineOf(t, 'button', 'Delete');
  lineOf(t, 'button', 'Cancel');
  assert.ok(!t.includes('Behind'), t);

  await h.page(tab.ctx, '(dlg.close(), soft.hidden = false)');
  const soft = await read(tab, { filter: 'all' });
  assert.doesNotMatch(soft.split('\n')[0], /modal:/);
  flagged(soft, 'dialog', 'Soft modal', '[modal]');
  lineOf(soft, 'button', 'Behind button');
});

test('stacked modals: only the topmost is listed, light or shadow; owned content outside it stays out', async () => {
  const tab = await agentTab(h, c, `${h.server.a}/m2/modal.html`);
  await h.page(tab.ctx, '(lower.showModal(), upper.showModal())');
  const both = await h.page(tab.ctx, '({ modals: document.querySelectorAll("dialog:modal").length, top: document.elementFromPoint(innerWidth / 2, innerHeight / 2).closest("dialog")?.id })');
  assert.deepEqual(both, { modals: 2, top: 'upper' }, 'page truth: two modals, the upper one on top');
  for (const args of [{ filter: 'all' }, {}]) {
    const t = await read(tab, args);
    lineOf(t, 'dialog', 'Upper');
    lineOf(t, 'button', 'Upper button');
    assert.ok(!t.includes('Lower'), t);
  }
  assert.match((await c.ok('find', { tabId: tab.tabId, query: 'Upper button' })).text, /button "Upper button"/);

  await h.page(tab.ctx, '(upper.close(), window.__shadowModal(true))');
  const sh = await read(tab, { filter: 'all' });
  lineOf(sh, 'button', 'Shadow top button');
  assert.ok(!sh.includes('Lower'), `a closed-shadow modal on top of a light one wins:\n${sh}`);

  await h.page(tab.ctx, 'window.__shadowModal(false)');
  const low = await read(tab, { filter: 'all' });
  lineOf(low, 'button', 'Lower button');
  lineOf(low, 'listbox', 'Lower list');
  assert.ok(!low.includes('Outside option'), `aria-owns does not pull content from behind the modal:\n${low}`);
  assert.equal(await h.page(tab.ctx, 'outside.checkVisibility()'), true, 'page truth: the owned option is rendered behind the modal');
  await h.page(tab.ctx, 'lower.close()');
});

test('unrendered text: content-visibility:hidden, until-found and closed details; inert content reached through aria-owns', async () => {
  const tab = await agentTab(h, c, `${h.server.a}/m2/prune.html`);
  const t = await read(tab, { filter: 'all' });
  flagged(t, 'button', 'Closed details', '[collapsed]');
  lineOf(t, 'button', 'Open details');
  assert.ok(t.includes('Open details text'));
  const owner = block(t, /^ *listbox "Owner" \[ref_\d+\]/);
  assert.deepEqual(owner.kids.map((l) => l.trim().replace(/ \[ref_\d+\]/, '')), ['option "Live owned option"']);
  const gone = ['CV hidden', 'Details direct secret text', 'Details para secret', 'Details button', 'Until found secret text', 'UF button', 'Inert owned option', 'Display none owned option'];
  const body = await h.page(tab.ctx, 'document.body.textContent');
  for (const g of gone) {
    assert.ok(body.includes(g), `page truth: ${g} is in the DOM`);
    assert.ok(!t.includes(g), `not rendered, not listed: ${g}\n${t}`);
  }
});

test('values of redacted fields never reach a name, a row or find', async () => {
  const tab = await agentTab(h, c, `${h.server.a}/m2/leak.html`);
  const secrets = ['hunter2-secret', '4111111111111111', '913377', 'labelpw-secret', 'btnpw-secret', 'pinpw-secret', '1131-secret', '0101-secret'];
  const values = await h.page(tab.ctx, '[...document.querySelectorAll("input, select")].map((e) => e.value + " " + [...(e.options ?? [])].map((o) => o.text).join(" ")).join(" ")');
  for (const s of secrets) assert.ok(values.includes(s), `page truth: ${s} is a field value`);
  const out = [];
  for (const args of [{ filter: 'all' }, {}, { filter: 'interactive', scope: 'page' }]) out.push(await read(tab, args));
  for (const query of ['password', 'remember', 'show', 'PIN', 'card row', 'expires', 'note', 'secret'])
    out.push((await c.call('find', { tabId: tab.tabId, query })).text);
  const all = out.join('\n');
  for (const s of secrets) assert.ok(!all.includes(s), `${s} leaked:\n${all}`);
  const t = out[0];
  lineOf(t, 'checkbox', 'Remember');
  lineOf(t, 'button', 'Show');
  lineOf(t, 'textbox', 'PIN');
  assert.match(t, /^ *row "Password \|" \[ref_\d+\]$/m);
});

test('the recorded unit fixture still matches the live collector (golden ax.all.frames)', async () => {
  const tab = await agentTab(h, c, `${h.server.a}/m2/ax.html`);
  const t = await poll(async () => {
    const x = await read(tab, { filter: 'all' });
    return (x.match(/button "Grand button"/g) ?? []).length === 2 && x;
  }, 'both child frames and their grandchildren');
  const norm = (s) => {
    const ks = new Map();
    // the document height depends on the fonts installed, like the viewport size
    return s.replace(/^# \S+ \|/, '# URL |').replace(/viewport \d+x\d+/, 'viewport WxH').replace(/ of \d+ \| scope:/, ' of H | scope:').replace(/ref_f(\d+)_/g, (_, k) => `ref_f${ks.get(k) ?? ks.set(k, ks.size + 1).get(k)}_`);
  };
  const golden = fs.readFileSync(new URL('../js/golden/ax.all.frames.txt', import.meta.url), 'utf8').trimEnd();
  assert.equal(norm(t), norm(golden), 'tests/js/fixtures/raw/ax.json no longer reflects what the collector emits for m2/ax.html; re-record it and refresh the goldens');
});

test('shadow DOM: closed and nested roots, slots, fallback; refs inside act', async () => {
  const tab = await agentTab(h, c, `${h.server.a}/m2/shadow.html`);
  const t = await read(tab, { filter: 'all' });
  lineOf(t, 'button', 'Open action');
  flagged(t, 'heading', 'Slotted label', '[level=2]');
  lineOf(t, 'button', 'Closed action');
  flagged(t, 'link', 'Nested link', 'href="/m2/find.html"');
  lineOf(t, 'textbox', 'Nested field');
  assert.ok(t.includes('Fallback text'), 'slot fallback renders when nothing is assigned');
  for (const gone of ['Label fallback', 'Unslotted text']) assert.ok(!t.includes(gone), `not rendered: ${gone}`);
  assert.ok(t.indexOf('Slotted label') < t.indexOf('Closed action'), 'flat-tree order');
  assert.equal(await h.page(tab.ctx, 'window.__closedRoot.mode'), 'closed', 'page truth: the root really is closed');

  await c.ok('computer', { action: 'left_click', tabId: tab.tabId, ref: refOf(t, 'Closed action', 'button') });
  await c.ok('computer', { action: 'left_click', tabId: tab.tabId, ref: refOf(t, 'Nested link', 'link') });
  assert.deepEqual(await h.page(tab.ctx, 'window.__clicks'), { closed: 1, nested: 1 });
});

test('frames: same-origin, cross-origin, srcdoc, sandboxed and nested frames with frame refs', async () => {
  const tab = await agentTab(h, c, `${h.server.a}/m2/frames.html?xo=${encodeURIComponent(h.server.b)}`);
  const tree = () => h.bidi.contexts();
  await poll(async () => findCtx(await tree(), (x) => x.url.includes('label=Deep')), 'nested cross-origin frame');
  const t = await read(tab, { filter: 'all' });
  assert.match(lineOf(t, 'button', 'Top button'), /\[ref_\d+\]$/);
  const ks = new Map();
  for (const [title, label] of [['Same frame', 'Same'], ['Cross frame', 'Cross'], ['Srcdoc frame', 'Srcdoc'], ['Sandboxed frame', 'Sandboxed'], ['Deep frame', 'Deep']]) {
    const b = block(t, new RegExp(`^ *iframe "${title}" ${REF}`));
    const hit = b.kids.map((l) => l.match(new RegExp(`^ *button "${label} button" \\[ref_f(\\d+)_(\\d+)\\]$`))).find(Boolean);
    assert.ok(hit, `${title} lists its button with a frame ref:\n${b.line}\n${b.kids.join('\n')}`);
    ks.set(title, hit[1]);
  }
  assert.equal(new Set(ks.values()).size, ks.size, `each document has its own frame ordinal: ${JSON.stringify([...ks])}`);
  const nest = block(t, new RegExp(`^ *iframe "Nest frame" ${REF}`));
  assert.ok(nest.kids.some((l) => /^ *iframe "Deep frame" \[ref_f\d+_\d+\]/.test(l)), 'the deep frame is composed inside the nest frame');
  const refused = block(t, new RegExp(`^ *iframe "Refused frame" ${REF}`));
  assert.match(refused.line, /\[unavailable\]$/);
  assert.deepEqual(refused.kids, []);
  assert.ok(!t.includes('Pixel'), '0×0 frames are dropped');

  const cross = t.match(/button "Cross button" \[(ref_f\d+_\d+)\]/)[1];
  const deep = t.match(/button "Deep button" \[(ref_f\d+_\d+)\]/)[1];
  await c.ok('computer', { action: 'left_click', tabId: tab.tabId, ref: cross });
  await c.ok('computer', { action: 'left_click', tabId: tab.tabId, ref: deep });
  const now = await tree();
  assert.equal(await h.page(findCtx(now, (x) => x.url.includes('label=Cross')), 'window.__clicks'), 1, 'page truth: the cross-origin button was clicked');
  assert.equal(await h.page(findCtx(now, (x) => x.url.includes('label=Deep')), 'window.__clicks'), 1, 'page truth: the nested button was clicked');
  assert.equal(await h.page(tab.ctx, 'window.__clicks'), 0, 'the top document saw no click');

  const flat = await read(tab, { filter: 'all', frames: false });
  lineOf(flat, 'iframe', 'Cross frame');
  assert.doesNotMatch(flat, /ref_f\d+_/);
  assert.ok(!flat.includes('Cross button'), 'frames:false leaves frame content out');
});

test('hidden agent tab: read_page works without visibility and leaves every tab as it was', async () => {
  const pre = await h.page(roles.ctx, '({ hidden: document.hidden, focus: document.hasFocus(), html: document.documentElement.outerHTML, y: scrollY })');
  assert.equal(pre.hidden, true);
  assert.equal(pre.focus, false);
  for (const args of [{}, { filter: 'interactive' }, { filter: 'all' }]) await read(roles, args);
  const post = await h.page(roles.ctx, '({ hidden: document.hidden, focus: document.hasFocus(), html: document.documentElement.outerHTML, y: scrollY })');
  assert.deepEqual(post, pre, 'no DOM mutation, no scroll, still hidden');
  assert.equal(await h.activeTabId(), h.userTabId, 'the user tab stays selected');
  const user = await h.userState();
  assert.equal(user.hasFocus, h.userBaseline.hasFocus);
  assert.deepEqual(user.events, h.userBaseline.events, 'no focus, blur or visibility events on the user tab');
});
