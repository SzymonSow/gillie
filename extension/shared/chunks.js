(() => {
  const ffa = (globalThis.__ffa ??= {});

  function createAssembler() {
    const pending = new Map();

    function fail(cid, msg) {
      pending.delete(cid);
      throw new Error(`chunk cid=${cid}: ${msg}`);
    }

    function push({ cid, seq, total, b64 }) {
      if (!Number.isInteger(total) || total < 1) fail(cid, `bad total ${total}`);
      if (!Number.isInteger(seq) || seq < 0 || seq >= total) fail(cid, `bad seq ${seq}/${total}`);
      if (typeof b64 !== "string") fail(cid, "missing b64");
      let p = pending.get(cid);
      if (!p) {
        if (seq !== 0) fail(cid, `out of order: got ${seq}, expected 0`);
        p = { total, parts: [], size: 0 };
        pending.set(cid, p);
      }
      if (total !== p.total) fail(cid, `total changed ${p.total}→${total}`);
      if (seq < p.parts.length) fail(cid, `duplicate seq ${seq}`);
      if (seq > p.parts.length) fail(cid, `out of order: got ${seq}, expected ${p.parts.length}`);
      let bytes;
      try {
        bytes = Uint8Array.fromBase64(b64);
      } catch {
        fail(cid, `bad base64 at seq ${seq}`);
      }
      p.parts.push(bytes);
      p.size += bytes.length;
      if (p.parts.length < total) return null;
      pending.delete(cid);
      const out = new Uint8Array(p.size);
      let off = 0;
      for (const part of p.parts) {
        out.set(part, off);
        off += part.length;
      }
      return out;
    }

    return { push, clear: () => pending.clear(), get pendingCount() { return pending.size; } };
  }

  const decode = (bytes) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));

  ffa.chunks = { createAssembler, decode };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.chunks;
