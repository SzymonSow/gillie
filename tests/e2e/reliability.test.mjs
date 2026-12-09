import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, contextJson, hostPid, nextHost, loaded, uniq, pathOf, poll, sleep } from './m1_helpers.mjs';

const MAY_HAVE_RUN = /may or may not have run|browser.disconnected/i;
const DID_NOT_RUN = /not_started|did not run|not (been )?(started|executed|run)/i;
const IDLE_MS = 1000;

let h, c, tab;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  tab = await agentTab(h, c, `${h.aux.base}/counter.html`);
});
after(async () => { await h?.close(); });

const settle = (p) => p.then((r) => ({ ...r, at: performance.now() }), (e) => ({ rejected: e.message, at: performance.now() }));
const clickLog = (url) => h.aux.log.filter((e) => e.type === 'click' && e.page === url);
const clickBig = () => c.call('computer', { action: 'left_click', tabId: tab.tabId, coordinate: [100, 100] });

async function slowNav(ms) {
  const url = uniq(`${h.aux.base}/counter.html?delay=${ms}`);
  const p = settle(c.call('navigate', { tabId: tab.tabId, url }));
  await poll(() => h.aux.hits(pathOf(url)) >= 1, 'slow navigation reached the server');
  return { url, p };
}

test('the event page and its host survive 3x the 1 s idle timeout while connected', async () => {
  const pid = hostPid(h);
  const starts = h.hostLog().match(/host start /g)?.length;
  const first = contextJson(await c.ok('tabs_context_mcp'));
  await sleep(3 * IDLE_MS);
  const second = contextJson(await c.ok('tabs_context_mcp'));
  assert.deepEqual(second, first, 'same group and tabs: background state survived');
  assert.equal(hostPid(h), pid);
  assert.deepEqual(h.instances().map((i) => i.pid), [pid]);
  assert.equal(h.hostLog().match(/host start /g)?.length, starts, 'no host respawn');
});

test('host killed mid-call: isError within 100 ms, nothing replayed, the next call works', { timeout: 60000 }, async () => {
  const { url, p } = await slowNav(3000);
  await sleep(200);
  const pid = hostPid(h);
  const killedAt = performance.now();
  process.kill(pid, 'SIGKILL');
  const r = await p;
  assert.ok(!r.rejected, r.rejected);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, MAY_HAVE_RUN);
  assert.ok(r.at - killedAt <= 100, `isError after ${Math.round(r.at - killedAt)} ms`);

  await nextHost(h, pid);
  await loaded(h, url);
  const click = await clickBig();
  assert.ok(!click.isError, `first call after the respawn: ${click.text}`);
  await sleep(1500);
  assert.equal(h.aux.hits(pathOf(url)), 1, 'the navigation was not re-sent to the new host');
  assert.equal(clickLog(url).length, 1, 'exactly the one click that was asked for');
});

test('calls queued behind an in-flight call are dropped when the host dies', { timeout: 60000 }, async () => {
  const { url, p } = await slowNav(3000);
  const queued = [1, 2, 3].map(() => settle(clickBig()));
  await sleep(300);
  const pid = hostPid(h);
  process.kill(pid, 'SIGKILL');
  for (const r of [await p, ...(await Promise.all(queued))]) {
    assert.ok(!r.rejected, r.rejected);
    assert.equal(r.isError, true, r.text);
  }
  await nextHost(h, pid);
  await loaded(h, url);
  await sleep(1500);
  assert.deepEqual(clickLog(url), [], 'no queued click ran on the page that finished loading');
  assert.ok(!(await clickBig()).isError);
  // the page reports clicks by an async POST, so the log lags the tool result
  await poll(() => clickLog(url).length >= 1, 'the fresh click reached the log');
  await sleep(500);
  assert.equal(clickLog(url).length, 1, 'the page is live: only the fresh click landed');
});

test('a call whose deadline passes while queued returns not_started and never runs', { timeout: 90000 }, async () => {
  const { url, p } = await slowNav(20000);
  const t0 = performance.now();
  const click = await settle(clickBig());
  assert.ok(!click.rejected, click.rejected);
  assert.equal(click.isError, true, click.text);
  assert.match(click.text, DID_NOT_RUN);
  assert.doesNotMatch(click.text, /may (or may not )?have run/i);
  const waited = click.at - t0;
  assert.ok(waited >= 14000 && waited < 18000, `answered after ${Math.round(waited)} ms; the left_click deadline is 15 s`);

  const nav = await p;
  assert.ok(!nav.isError, nav.text);
  await loaded(h, url);
  await sleep(1500);
  assert.deepEqual(clickLog(url), [], 'the expired click never ran after the queue drained');
});
