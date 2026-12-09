import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab } from './m1_helpers.mjs';

let h, c, article, app;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  article = await agentTab(h, c, `${h.server.a}/m2/article.html`);
  app = await agentTab(h, c, `${h.server.a}/m2/app.html`);
});
after(async () => { await h?.close(); });

const text = async (tab, args = {}) => (await c.ok('get_page_text', { tabId: tab.tabId, ...args })).text.split('\n\nTab Context:')[0];
const isArticle = (tab) => h.ext(`browser.tabs.get(${tab.tabId}).then((t) => t.isArticle)`);

function parse(t, tab, title) {
  const head = `Title: ${title}\nURL: ${tab.url}\nSource element: `;
  assert.ok(t.startsWith(head), `header:\n${t.slice(0, 300)}`);
  const i = t.indexOf('\n---\n');
  assert.ok(i > 0, t);
  const src = t.slice(head.length, i);
  assert.match(src, /^<[^<>]+>$/, 'TOOLS.md: Source element: <article|main|…|readability>');
  return { source: src.slice(1, -1), body: t.slice(i + 5) };
}

test('article page in a hidden agent tab: Readability path, story text only', async (t) => {
  // measured: Firefox computes tab.isArticle only after a paint, so a hidden agent tab keeps it false (true once activated);
  // the Readability path must not depend on it
  t.diagnostic(`tab.isArticle while hidden: ${await isArticle(article)}`);
  const { source, body } = parse(await text(article), article, 'Lighthouse keepers of the north');
  assert.equal(source, 'readability');
  for (const s of ['Alpha paragraph.', 'Omega paragraph.', 'Automation arrived slowly', '- First lit in 1868']) assert.ok(body.includes(s), `has ${s}:\n${body}`);
  for (const s of ['Site navigation', 'Copyright footer text', 'Related sponsored links']) assert.ok(!body.includes(s), `no ${s}`);
  assert.doesNotMatch(body, /\n{3,}/, 'at most two newlines in a row');
});

test('app page: landmark path with the pure serialiser', async () => {
  const { source, body } = parse(await text(app), app, 'Team dashboard');
  assert.equal(source, 'main');
  for (const s of ['# Dashboard', '## Tasks', '- Write report', '- Review code', 'Owner | Status', 'Ana | Done', 'line one\n    line two', 'Last updated today.']) {
    assert.ok(body.includes(s), `has ${JSON.stringify(s)}:\n${body}`);
  }
  for (const s of ['App header text', 'Nav links text', 'Sidebar text', 'Footer text', 'Hidden note', 'Undisplayed note', 'Decorative text', '/m2/home.html']) {
    assert.ok(!body.includes(s), `no ${s}:\n${body}`);
  }
  assert.ok(body.indexOf('# Dashboard') < body.indexOf('## Tasks') && body.indexOf('## Tasks') < body.indexOf('- Write report'), 'document order');
});

test('offset and max_chars paginate the same text', async () => {
  const full = parse(await text(app), app, 'Team dashboard').body;
  const N = 40;
  assert.ok(full.length > 2 * N, 'fixture text is long enough to page');
  // a page may end early at a line break; the note names the offset where the next page starts
  const note = /\n\n\[output truncated at (\d+) of (\d+) characters\. Pass offset=(\d+) to continue, or a larger max_chars \(default 50000\)\.\]$/;
  const b1 = parse(await text(app, { max_chars: N }), app, 'Team dashboard').body;
  const m1 = b1.match(note);
  assert.ok(m1, `page 1 ends with the truncation note:\n${b1}`);
  const e1 = Number(m1[3]);
  assert.ok(e1 > N / 2 && e1 <= N && Number(m1[1]) === e1 && Number(m1[2]) === full.length, `page 1 stops within max_chars: ${m1[0]}`);
  assert.equal(b1.slice(0, -m1[0].length), full.slice(0, e1).trimEnd());
  const b2 = parse(await text(app, { max_chars: N, offset: e1 }), app, 'Team dashboard').body;
  const m2 = b2.match(note);
  assert.ok(m2, `page 2 also ends with the note:\n${b2}`);
  const e2 = Number(m2[3]);
  assert.ok(e2 > e1 && e2 <= e1 + N, `page 2 advances within max_chars: ${m2[0]}`);
  assert.equal(b2.slice(0, -m2[0].length), full.slice(e1, e2).replace(/^\n+/, '').trimEnd(), 'page 2 continues exactly where page 1 stopped');
});

test('a page without text gives the CiC message', async () => {
  const tab = await agentTab(h, c, `${h.server.a}/m2/empty.html`);
  assert.ok((await text(tab)).startsWith('No text content found. Page may contain only images, videos, or canvas-based content.'));
});

test('get_page_text leaves the page untouched and the tab hidden', async () => {
  const snap = '({ html: document.documentElement.outerHTML, hidden: document.hidden, y: scrollY })';
  for (const tab of [article, app]) {
    const pre = await h.page(tab.ctx, snap);
    await text(tab);
    assert.deepEqual(await h.page(tab.ctx, snap), pre);
    assert.equal(pre.hidden, true);
  }
});
