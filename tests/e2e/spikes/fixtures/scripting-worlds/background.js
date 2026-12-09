const run = (tabId, func, args = [], extra = {}) => browser.scripting.executeScript({ target: { tabId }, func, args, ...extra });

const SPIKES = {
  async S3(tabId) {
    const [file] = await browser.scripting.executeScript({ target: { tabId }, files: ['agent.js'] });
    const [a] = await run(tabId, () => ({ marker: globalThis.__ffa?.marker ?? null, same: globalThis.__ffa?.global === globalThis, calls: ++globalThis.__ffa.calls }));
    const [b] = await run(tabId, () => ++globalThis.__ffa.calls);
    await run(tabId, () => { globalThis.__ffaFromFunc = { ok: true }; });
    const [file2] = await browser.scripting.executeScript({ target: { tabId }, files: ['agent2.js'] });
    const [m] = await run(tabId, () => typeof globalThis.__ffa, [], { world: 'MAIN' });
    const [p] = await run(tabId, () => typeof window.wrappedJSObject.__ffa);
    return {
      fileMarker: file.result, funcSees: a.result.marker, sameGlobal: a.result.same, stateAfterTwoCalls: b.result,
      fileSeesFuncGlobal: file2.result, mainSees: m.result, pageSees: p.result,
      documentIds: [file, a, b, file2, p].map((x) => x.documentId),
    };
  },

  async S4(tabId) {
    const probe = (inputId, ceId) => {
      const reset = () => { document.body.dataset.events = '[]'; };
      const one = (el, read) => {
        reset();
        el.focus();
        const ok = document.execCommand('insertText', false, 'abc');
        return { ok, value: read(el), active: document.activeElement?.id ?? null, hasFocus: document.hasFocus(), hidden: document.hidden, events: JSON.parse(document.body.dataset.events) };
      };
      return {
        input: one(document.getElementById(inputId), (el) => el.value),
        contenteditable: one(document.getElementById(ceId), (el) => el.textContent),
      };
    };
    const [main] = await run(tabId, probe, ['i2', 'ce2'], { world: 'MAIN' });
    const [iso] = await run(tabId, probe, ['i1', 'ce1']);
    return { isolated: iso.result, main: main.result };
  },

  async S10(tabId) {
    const frames = await browser.webNavigation.getAllFrames({ tabId });
    const injected = await browser.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const id = (t) => { try { return browser.runtime.getFrameId(t); } catch (e) { return `error: ${e.message}`; } };
        return {
          name: window.name, href: location.href, origin: location.origin,
          self: id(window), parent: window.parent === window ? null : id(window.parent),
          children: [...document.querySelectorAll('iframe')].map((f) => ({ name: f.name, id: id(f), contentWindow: id(f.contentWindow) })),
        };
      },
    });
    const perFrame = [];
    for (const f of frames) {
      try {
        const [r] = await browser.scripting.executeScript({ target: { tabId, frameIds: [f.frameId] }, func: () => window.name });
        perFrame.push({ frameId: f.frameId, ok: true, name: r.result });
      } catch (e) {
        perFrame.push({ frameId: f.frameId, ok: false, error: String(e) });
      }
    }
    return {
      frames: frames.map((f) => ({ frameId: f.frameId, parentFrameId: f.parentFrameId, url: f.url })),
      injected: injected.map((i) => ({ frameId: i.frameId, documentId: i.documentId, result: i.result, error: i.error && String(i.error) })),
      perFrame,
    };
  },

  async S11(tabId) {
    const [r] = await run(tabId, () => Object.fromEntries(['idl', 'attr', 'listener', 'none'].map((id) => {
      const el = document.getElementById(id);
      let callable = null;
      try { if (typeof el.onclick === 'function') { el.onclick.call(el); callable = document.body.dataset.clicked ?? null; } } catch (e) { callable = `error: ${e.message}`; }
      return [id, { xray: typeof el.onclick, hasAttr: el.hasAttribute('onclick'), unwrapped: typeof el.wrappedJSObject.onclick, callable }];
    })));
    return r.result;
  },

  async S19(tabId) {
    const bytes = (n) => {
      const u = new Uint8Array(n);
      let sum = 0;
      for (let i = 0; i < n; i++) { u[i] = (i * 31) & 255; sum = (sum + u[i]) >>> 0; }
      return { u, sum };
    };
    const runs = [];
    const { u: small } = bytes(1024);
    for (const [kind, arg] of [['Uint8Array', small], ['ArrayBuffer', small.buffer]]) {
      try {
        const [r] = await run(tabId, (b) => ({ type: Object.prototype.toString.call(b), json: JSON.stringify(b).slice(0, 40) }), [arg]);
        runs.push({ kind, mb: 0.001, ok: true, type: r.result.type, json: r.result.json });
      } catch (e) {
        runs.push({ kind, mb: 0.001, ok: false, error: String(e) });
      }
    }
    await run(tabId, () => {
      browser.runtime.onMessage.addListener((m) => {
        let sum = 0;
        for (let i = 0; i < m.length; i++) sum = (sum + m[i]) >>> 0;
        return Promise.resolve({ type: Object.prototype.toString.call(m), len: m.length, sum });
      });
    });
    for (const kind of ['base64', 'sendMessage']) {
      for (const mb of [1, 4, 8, 10, 16, 32]) {
        const n = mb * 1024 * 1024;
        const { u, sum } = bytes(n);
        const t0 = performance.now();
        try {
          let v;
          if (kind === 'base64') {
            const b64 = u.toBase64();
            const [r] = await run(tabId, async (s) => {
              const t0 = performance.now();
              const f = new File([Uint8Array.fromBase64(s)], 'payload.bin');
              const decodeMs = Math.round(performance.now() - t0);
              const b = new Uint8Array(await f.arrayBuffer());
              let sum = 0;
              for (let i = 0; i < b.length; i++) sum = (sum + b[i]) >>> 0;
              return { type: Object.prototype.toString.call(f), len: f.size, sum, decodeMs };
            }, [b64]);
            v = { ...r.result, chars: b64.length };
          } else {
            v = await browser.tabs.sendMessage(tabId, u, { frameId: 0 });
          }
          runs.push({ kind, mb, ok: true, ms: Math.round(performance.now() - t0), ...v, lenOk: v.len === n, sumOk: v.sum === sum });
        } catch (e) {
          runs.push({ kind, mb, ok: false, ms: Math.round(performance.now() - t0), error: String(e) });
          break;
        }
      }
    }
    return { runs };
  },
};

const seen = new Set();
browser.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete' || !tab.url) return;
  const u = new URL(tab.url);
  const spike = u.searchParams.get('spike');
  const nonce = u.searchParams.get('nonce');
  if (!u.pathname.startsWith('/spikes/scripting-worlds/') || !SPIKES[spike] || seen.has(nonce)) return;
  seen.add(nonce);
  let result;
  try { result = await SPIKES[spike](tabId, u); } catch (e) { result = { error: `${e}\n${e?.stack ?? ''}` }; }
  await fetch(`${u.origin}/log`, { method: 'POST', body: JSON.stringify({ type: 'scripting-worlds', spike, nonce, result }) });
});
