import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const chunks = require("../../extension/shared/chunks.js");
const { createPort, BACKOFF_MS } = require("../../extension/background/port.js");

function fakePort() {
  const msg = [];
  const disc = [];
  return {
    sent: [],
    dead: false,
    error: null,
    onMessage: { addListener: (f) => msg.push(f) },
    onDisconnect: { addListener: (f) => disc.push(f) },
    postMessage(m) {
      if (this.dead) throw new Error("Attempt to postMessage on disconnected port");
      this.sent.push(m);
    },
    disconnect() {
      this.dead = true;
    },
    emit(m) {
      msg.forEach((f) => f(m));
    },
    drop() {
      this.dead = true;
      this.error = { message: "host exited" };
      disc.forEach((f) => f(this));
    },
  };
}

const flush = () => new Promise((r) => setImmediate(r));
const quiet = { error() {}, warn() {} };

function setup({ hello = async () => ({ type: "hello" }) } = {}) {
  const ports = [];
  const frames = [];
  const downs = [];
  const p = createPort({
    connect: () => {
      const fp = fakePort();
      ports.push(fp);
      return fp;
    },
    hello,
    onFrame: (m) => frames.push(m),
    onDown: (e) => downs.push(e),
    log: quiet,
  });
  return { p, ports, frames, downs };
}

beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"] }));
afterEach(() => mock.timers.reset());

test("start connects once and sends hello first", async () => {
  const { p, ports } = setup();
  p.start();
  p.start();
  assert.equal(ports.length, 1);
  await flush();
  assert.deepEqual(ports[0].sent, [{ type: "hello" }]);
  assert.equal(p.connected, true);
});

test("ping is answered with pong carrying the nonce, not forwarded", async () => {
  const { p, ports, frames } = setup();
  p.start();
  await flush();
  ports[0].emit({ type: "ping", nonce: 7 });
  assert.deepEqual(ports[0].sent.at(-1), { type: "pong", nonce: 7 });
  assert.deepEqual(frames, []);
});

test("chunk frames are reassembled before onFrame", async () => {
  const { p, ports, frames } = setup();
  p.start();
  const call = { type: "call", id: "s:1", args: { t: "é".repeat(40) } };
  const bytes = new TextEncoder().encode(JSON.stringify(call));
  ports[0].emit({ type: "chunk", cid: 1, seq: 0, total: 2, b64: bytes.subarray(0, 21).toBase64() });
  assert.deepEqual(frames, []);
  ports[0].emit({ type: "chunk", cid: 1, seq: 1, total: 2, b64: bytes.subarray(21).toBase64() });
  assert.deepEqual(frames, [call]);
  ports[0].emit({ type: "chunk", cid: 2, seq: 1, total: 2, b64: "" });
  assert.equal(frames.length, 1);
});

test("backoff escalates 100 ms to 30 s and caps at 30 s", () => {
  assert.deepEqual(BACKOFF_MS, [100, 300, 1000, 2000, 5000, 10000, 30000]);
  const { p, ports, downs } = setup();
  p.start();
  for (const [i, delay] of [...BACKOFF_MS, 30000, 30000].entries()) {
    ports.at(-1).drop();
    mock.timers.tick(delay - 1);
    assert.equal(ports.length, i + 1, `no reconnect before ${delay} ms`);
    p.start();
    assert.equal(ports.length, i + 1, "watchdog start does not bypass a pending backoff");
    mock.timers.tick(1);
    assert.equal(ports.length, i + 2, `reconnect at ${delay} ms`);
  }
  assert.equal(downs[0].message, "host exited");
});

test("each scheduled retry is reported with its delay, so the page can arm a wake-up alarm", () => {
  const retries = [];
  let n = 0;
  const p = createPort({
    connect: () => { if (n++ < 3) throw new Error("boom"); return fakePort(); },
    hello: async () => ({}), onFrame() {}, onRetry: (ms) => retries.push(ms), log: quiet,
  });
  p.start();
  for (const d of [100, 300, 1000]) mock.timers.tick(d);
  assert.deepEqual(retries, [100, 300, 1000]);
  assert.equal(p.connected, true);
});

test("a missing companion warns once per outage, not per retry, and onUp ends the outage", () => {
  const warns = [];
  const ups = [];
  let live = false;
  const ports = [];
  const p = createPort({
    connect: () => {
      const fp = fakePort();
      ports.push(fp);
      if (!live) queueMicrotask(() => fp.drop());
      return fp;
    },
    hello: async () => ({}), onFrame() {}, onUp: () => ups.push(1), log: { error() {}, warn: (...a) => warns.push(a.join(" ")) },
  });
  p.start();
  return (async () => {
    for (const d of BACKOFF_MS) {
      await flush();
      mock.timers.tick(d);
    }
    await flush();
    assert.equal(ports.length, BACKOFF_MS.length + 1);
    assert.equal(warns.length, 1, "one warning for the whole outage");
    assert.match(warns[0], /host exited/);
    live = true;
    mock.timers.tick(30000);
    mock.timers.tick(4999);
    assert.deepEqual(ups, [], "not up before 5 s");
    mock.timers.tick(1);
    assert.deepEqual(ups, [1]);
    ports.at(-1).drop();
    assert.equal(warns.length, 2, "a new outage warns again");
    mock.timers.tick(100);
    assert.equal(ports.length, BACKOFF_MS.length + 3, "and its backoff starts at 100 ms again");
  })();
});

test("start(from) resumes the backoff of an earlier page life without warning again", () => {
  const warns = [];
  const retries = [];
  const ports = [];
  const p = createPort({
    connect: () => (ports.push(fakePort()), ports.at(-1)),
    hello: async () => ({}), onFrame() {}, onRetry: (ms, n) => retries.push([ms, n]),
    log: { error() {}, warn: () => warns.push(1) },
  });
  p.start(5);
  p.start();
  assert.equal(ports.length, 1, "a watchdog start does not connect twice");
  ports[0].drop();
  assert.deepEqual(retries, [[BACKOFF_MS[5], 6]], "the seeded step is kept, not reset by start()");
  assert.deepEqual(warns, [], "the outage was already logged before the restart");
});

test("backoff resets only after the port stayed up for 5 s", () => {
  const { p, ports } = setup();
  p.start();
  for (const d of [100, 300, 1000]) {
    ports.at(-1).drop();
    mock.timers.tick(d);
  }
  mock.timers.tick(4999);
  ports.at(-1).drop();
  mock.timers.tick(1999);
  assert.equal(ports.length, 4, "up 4999 ms: backoff keeps escalating");
  mock.timers.tick(1);
  assert.equal(ports.length, 5);

  mock.timers.tick(5000);
  ports.at(-1).drop();
  mock.timers.tick(100);
  assert.equal(ports.length, 6, "up 5000 ms: backoff resets to 100 ms");
});

test("events from a replaced port are ignored", async () => {
  const { p, ports, frames } = setup();
  p.start();
  const old = ports[0];
  old.drop();
  mock.timers.tick(100);
  await flush();
  old.emit({ type: "call", id: "x:1" });
  old.drop();
  mock.timers.tick(10_000);
  assert.equal(ports.length, 2);
  assert.deepEqual(frames, []);
  assert.equal(p.connected, true);
});

test("send returns false when disconnected", () => {
  const { p, ports } = setup();
  assert.equal(p.send({ type: "x" }), false);
  p.start();
  ports[0].dead = true;
  assert.equal(p.send({ type: "x" }), false);
});

test("hello failure disconnects and retries", async () => {
  let n = 0;
  const { p, ports } = setup({
    hello: async () => {
      if (n++ === 0) throw new Error("fetch failed");
      return { type: "hello" };
    },
  });
  p.start();
  await flush();
  assert.equal(ports[0].dead, true);
  mock.timers.tick(100);
  await flush();
  assert.deepEqual(ports[1].sent, [{ type: "hello" }]);
});

test("connectNative throwing is retried with backoff", () => {
  let n = 0;
  const ports = [];
  const p = createPort({
    connect: () => {
      if (n++ === 0) throw new Error("boom");
      const fp = fakePort();
      ports.push(fp);
      return fp;
    },
    hello: async () => ({}),
    onFrame() {},
    log: quiet,
  });
  p.start();
  assert.equal(ports.length, 0);
  mock.timers.tick(100);
  assert.equal(ports.length, 1);
});

test("chunks module is shared via globalThis.__ffa", () => {
  assert.equal(globalThis.__ffa.chunks, chunks);
});
