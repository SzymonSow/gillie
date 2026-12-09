import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openMcp } from './m1_helpers.mjs';
import { startM4, openExtPage } from './site/m4/m4_lib.mjs';

// shortcuts_list / shortcuts_execute (TOOLS.md §3, degraded stubs): snippets saved in the popup, returned as text.
// Assumed storage contract: storage.local.shortcuts = [{id, command, description, prompt}].
const SNIPPETS = [
  { id: 'sc-1', command: 'summarize', description: 'Summarise the page', prompt: 'Read the page and write a three-line summary.' },
  { id: 'sc-2', command: 'check-links', description: 'Check every link', prompt: 'Open each link on the page and report the broken ones.' },
];
let h, c;
before(async () => {
  h = await startM4();
  c = await openMcp(h);
  const pop = await openExtPage(h);
  await h.page(pop, `browser.storage.local.set({ shortcuts: ${JSON.stringify(SNIPPETS)} })`);
  await h.bidi.closeContext(pop);
});
after(async () => { await h?.close(); });

test('shortcuts_list returns both snippets in the CiC shape', async () => {
  const r = await c.ok('shortcuts_list');
  const list = JSON.parse(r.text.slice(r.text.indexOf('['), r.text.lastIndexOf(']') + 1));
  assert.deepEqual(list.map(({ id, command, description, isWorkflow }) => ({ id, command, description, isWorkflow })),
    SNIPPETS.map(({ id, command, description }) => ({ id, command, description, isWorkflow: false })));
});

test('shortcuts_execute by shortcutId and by command returns the snippet text', async () => {
  assert.ok((await c.ok('shortcuts_execute', { shortcutId: 'sc-2' })).text.includes(SNIPPETS[1].prompt));
  assert.ok((await c.ok('shortcuts_execute', { command: 'summarize' })).text.includes(SNIPPETS[0].prompt));
});

test('an unknown shortcut is an error', async () => {
  for (const args of [{ shortcutId: 'sc-404' }, { command: 'nope' }]) {
    const r = await c.call('shortcuts_execute', args);
    assert.equal(r.isError, true, `${JSON.stringify(args)}: ${r.text}`);
  }
});
