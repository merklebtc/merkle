// Bitcoin mainnet SPV light client. Every header is checked for proof of work, linkage to its parent,
// the 2016 block difficulty rule, median time past and a sane timestamp before it is stored. Tx
// inclusion is proven by recomputing the merkle root against a header this client verified itself.
import { DEFAULT_ENDPOINTS } from '../btc/index.js';
import {
  parseHeader, serializeHeader, headerHash, bitsToTarget, targetToBits, checkPow, nextBits,
  verifyMerkleProof, workOf, txidOfRaw, RETARGET_INTERVAL,
} from './core.js';

export { parseHeader, serializeHeader, headerHash, bitsToTarget, targetToBits, checkPow, nextBits, verifyMerkleProof, workOf, txidOfRaw };

// Retarget boundary checkpoint (975744 = 484 * 2016). Fetched from mempool.space and blockstream.info
// on 2026-12-10; both returned this exact header. Chainwork below is counted from this block.
export const CHECKPOINT = Object.freeze({
  height: 975744,
  hash: '0000000000000000000123e2681e2f82acdcb9430a15eec24cc85b400691d479',
  hex: '00800820d8d0cab226457cc80a9c4fdc0aa45c33090948b566d001000000000000000000bf9072bf5d103441e0e44e084403b61cebd2303fbfa75b681273e699076b00a47aebf76a7316021700d87f1c',
});

const NS_H = 'lc:h';      // pad(height) -> header record
const NS_HX = 'lc:hx';    // hash -> height
const NS_TIP = 'lc:tip';  // 'tip' -> { height, hash, chainwork }
const NS_PROOF = 'lc:proof';
const pad = (h) => String(h).padStart(10, '0');
const TXID = /^[0-9a-f]{64}$/i;

class VerifyError extends Error {}

/** Small polite Esplora reader: round robin across endpoints, per host spacing, cool down on errors. */
export function createHeaderFetcher({ endpoints, fetchImpl = globalThis.fetch, log = () => {}, now = Date.now, timeoutMs = 10000, minGapMs = 250, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const hosts = endpoints.map((e) => ({ base: e.replace(/\/+$/, ''), coolUntil: 0, nextAt: 0 }));
  let rr = 0;
  const cache = new Map();
  async function once(host, path, type, notFoundNull) {
    const wait = host.nextAt - now();
    host.nextAt = Math.max(now(), host.nextAt) + minGapMs;
    if (wait > 0) await sleep(wait);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(host.base + path, { signal: ctrl.signal });
      const text = await res.text();
      if (res.status === 404 && notFoundNull) return null;
      if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.status = res.status; throw e; }
      return type === 'json' ? JSON.parse(text) : text.trim();
    } finally { clearTimeout(timer); }
  }
  async function get(path, { type = 'json', notFoundNull = false, cacheMs = 0 } = {}) {
    const hit = cacheMs && cache.get(path);
    if (hit && now() - hit.at < cacheMs) return hit.value;
    let lastErr;
    for (let round = 0; round < 2; round++) {
      for (let k = 0; k < hosts.length; k++) {
        const host = hosts[(rr + k) % hosts.length];
        if (host.coolUntil > now()) continue;
        try {
          const value = await once(host, path, type, notFoundNull);
          rr = (rr + k + 1) % hosts.length; // spread the next request onto the next host
          if (cacheMs) { cache.set(path, { at: now(), value }); if (cache.size > 500) cache.clear(); }
          return value;
        } catch (e) {
          lastErr = e;
          host.coolUntil = now() + (e.status === 429 ? 60_000 : 15_000);
          log(`bitcoin endpoint ${host.base} failed: ${e.message}`);
        }
      }
      if (round === 0 && hosts.every((h) => h.coolUntil > now())) {
        const soonest = Math.min(...hosts.map((h) => h.coolUntil)) - now();
        if (soonest > 20_000) break;
        await sleep(Math.max(0, soonest));
      }
    }
    throw new Error(`all Bitcoin endpoints failed: ${lastErr?.message || 'resting'}`);
  }
  return { get };
}

export function createLightClient({ storage, config = {}, log = () => {}, now = Date.now, fetchImpl = globalThis.fetch, endpoints, checkpoint = CHECKPOINT, sleep, powLimit } = {}) {
  // powLimit is only overridden by tests (regtest style easy work); production uses the mainnet limit.
  if (!storage) throw new Error('lightclient needs storage');
  const cp = { ...checkpoint, ...parseHeader(checkpoint.hex) };
  if (cp.hash !== checkpoint.hash) throw new Error('checkpoint hex does not hash to checkpoint hash');
  if (cp.height % RETARGET_INTERVAL !== 0) throw new Error('checkpoint must sit on a retarget boundary');
  const eps = endpoints?.length ? endpoints : config.btcEndpoints?.length ? config.btcEndpoints : DEFAULT_ENDPOINTS.mainnet;
  const net = createHeaderFetcher({ endpoints: eps, fetchImpl, log, now, minGapMs: config.lightClientGapMs ?? 250, sleep });
  const parallel = Math.max(1, Math.min(eps.length, config.lightClientParallel ?? 4));
  const maxPerSync = config.lightClientMaxHeaders ?? 20_000;
  const maxReorg = config.lightClientMaxReorg ?? 144;
  const intervalMs = config.lightClientIntervalMs ?? 60_000;

  const mem = new Map(); // height -> record (recent window)
  let tipRec = null;
  let syncing = null;
  let timer = null;
  const stats = { lastSyncAt: null, lastError: null, headersAdded: 0, reorgs: 0 };

  const toRec = (r) => r && { ...r, chainwork: BigInt(r.chainwork) };
  const toStore = (r) => ({ height: r.height, hash: r.hash, hex: r.hex, merkleRoot: r.merkleRoot, prevHash: r.prevHash, time: r.time, bits: r.bits, chainwork: r.chainwork.toString() });

  async function byHeight(h) {
    if (mem.has(h)) return mem.get(h);
    const r = toRec(await storage.kvGet(NS_H, pad(h)));
    if (r) remember(r);
    return r;
  }
  function remember(r) {
    mem.set(r.height, r);
    if (mem.size > 4200) { const cut = (tipRec?.height ?? r.height) - 4100; for (const k of mem.keys()) if (k < cut) mem.delete(k); }
  }
  async function byHash(hash) {
    const h = await storage.kvGet(NS_HX, String(hash).toLowerCase());
    if (h === null || h === undefined) return null;
    const r = await byHeight(Number(h));
    return r && r.hash === String(hash).toLowerCase() ? r : null;
  }

  async function init() {
    if (tipRec) return;
    const t = await storage.kvGet(NS_TIP, 'tip');
    if (t) {
      const r = await byHeight(t.height);
      if (r && r.hash === t.hash) { tipRec = r; return; }
      log('light client tip record did not match stored header, starting from checkpoint');
    }
    const rec = { height: cp.height, hash: cp.hash, hex: cp.hex, merkleRoot: cp.merkleRoot, prevHash: cp.prevHash, time: cp.time, bits: cp.bits, chainwork: workOf(cp.bits) };
    if (!checkPow(cp.hex, powLimit)) throw new Error('checkpoint fails proof of work');
    await writeRecs([rec]);
    await setTip(rec);
  }

  async function writeRecs(recs) {
    for (const r of recs) {
      await storage.kvSet(NS_H, pad(r.height), toStore(r));
      await storage.kvSet(NS_HX, r.hash, r.height);
      remember(r);
    }
  }
  async function setTip(r) {
    await storage.kvSet(NS_TIP, 'tip', { height: r.height, hash: r.hash, chainwork: r.chainwork.toString() });
    tipRec = r;
  }

  /** Verify one header against its parent. lookup(height) reads the branch being built first. */
  async function verifyNext(prev, hex, lookup) {
    const h = parseHeader(hex);
    const height = prev.height + 1;
    if (h.prevHash !== prev.hash) throw new VerifyError(`header ${height} does not link to ${prev.hash}`);
    if (!checkPow(hex, powLimit)) throw new VerifyError(`header ${height} fails proof of work`);
    let expected;
    if (height % RETARGET_INTERVAL === 0) {
      const first = await lookup(height - RETARGET_INTERVAL);
      if (!first) throw new VerifyError(`missing period start for retarget at ${height}`);
      expected = nextBits({ height, prevBits: prev.bits, firstTime: first.time, lastTime: prev.time, powLimit });
    } else expected = prev.bits;
    if (h.bits !== expected) throw new VerifyError(`header ${height} bits ${h.bits.toString(16)} expected ${expected.toString(16)}`);
    if (height - 11 >= cp.height) {
      const times = [];
      for (let k = 1; k <= 11; k++) times.push((await lookup(height - k)).time);
      times.sort((a, b) => a - b);
      if (h.time <= times[5]) throw new VerifyError(`header ${height} time is not above median time past`);
    }
    if (h.time > Math.floor(now() / 1000) + 2 * 3600) throw new VerifyError(`header ${height} time is too far ahead`);
    return { height, hash: h.hash, hex: h.hex, merkleRoot: h.merkleRoot, prevHash: h.prevHash, time: h.time, bits: h.bits, chainwork: prev.chainwork + workOf(h.bits) };
  }

  /** Headers for heights [from, to] (inclusive, at most 10), from Esplora block lists, hash checked. */
  async function fetchRange(from, to) {
    const list = await net.get(`/blocks/${to}`);
    const out = new Map();
    for (const b of Array.isArray(list) ? list : []) {
      if (b.height < from || b.height > to) continue;
      const hex = serializeHeader({ version: b.version, prevHash: b.previousblockhash, merkleRoot: b.merkle_root, time: b.timestamp, bits: b.bits, nonce: b.nonce });
      if (headerHash(hex) !== b.id) throw new Error(`block ${b.height} fields do not hash to its id`);
      out.set(b.height, hex);
    }
    const hexes = [];
    for (let h = from; h <= to; h++) {
      let hex = out.get(h);
      if (!hex) {
        const hash = await net.get(`/block-height/${h}`, { type: 'text' });
        hex = await net.get(`/block/${hash}/header`, { type: 'text' });
        if (headerHash(hex) !== hash) throw new Error(`header ${h} does not hash to ${hash}`);
      }
      hexes.push(hex);
    }
    return hexes;
  }

  /** Fetch and verify headers after `start` up to `toHeight`. onBatch(recs) is called per verified batch. */
  async function extend(start, toHeight, lookup, onBatch) {
    let prev = start;
    while (prev.height < toHeight) {
      const ranges = [];
      for (let i = 0, f = prev.height + 1; i < parallel && f <= toHeight; i++, f += 10) ranges.push([f, Math.min(f + 9, toHeight)]);
      const results = await Promise.allSettled(ranges.map(([a, b]) => fetchRange(a, b)));
      let progressed = false;
      for (const res of results) {
        if (res.status !== 'fulfilled') { if (!progressed) throw res.reason; break; }
        const recs = [];
        try {
          for (const hex of res.value) {
            const rec = await verifyNext(prev, hex, (h) => (h === prev.height ? prev : recs.find((r) => r.height === h) || lookup(h)));
            recs.push(rec);
            prev = rec;
          }
        } catch (e) {
          if (recs.length) await onBatch(recs); // keep the verified prefix
          throw e;
        }
        await onBatch(recs);
        progressed = true;
      }
    }
    return prev;
  }

  async function handleFork(netTip) {
    let h = tipRec.height;
    let depth = 0;
    while (h > cp.height) {
      const netHash = await net.get(`/block-height/${h}`, { type: 'text', notFoundNull: true });
      const mine = await byHeight(h);
      if (netHash && mine && netHash === mine.hash) break;
      h -= 1;
      if (++depth > maxReorg) throw new Error(`reorg deeper than ${maxReorg} blocks`);
    }
    const ancestor = await byHeight(h);
    const fresh = Number(await net.get('/blocks/tip/height', { type: 'text' }));
    if (Number.isInteger(fresh) && fresh > netTip) netTip = Math.min(fresh, ancestor.height + maxPerSync);
    const branch = [];
    const lookup = async (x) => branch.find((r) => r.height === x) || (x <= ancestor.height ? byHeight(x) : null);
    const end = await extend(ancestor, netTip, lookup, async (recs) => { branch.push(...recs); });
    if (end.chainwork <= tipRec.chainwork) {
      log(`competing branch from ${ancestor.height} has no more work, keeping current tip ${tipRec.height}`);
      return false;
    }
    const oldTip = tipRec.height;
    await writeRecs(branch);
    for (let x = end.height + 1; x <= oldTip; x++) { const r = await byHeight(x); if (r) { await storage.kvDel(NS_HX, r.hash); await storage.kvDel(NS_H, pad(x)); mem.delete(x); } }
    await setTip(end);
    stats.reorgs += 1;
    log(`reorg: replaced ${oldTip - ancestor.height} headers above ${ancestor.height}, new tip ${end.height}`);
    return true;
  }

  async function syncOnce() {
    await init();
    const netTip = Number(await net.get('/blocks/tip/height', { type: 'text', cacheMs: 10_000 }));
    if (!Number.isInteger(netTip) || netTip < cp.height) throw new Error('bad tip height from Bitcoin endpoints');
    if (netTip <= tipRec.height) {
      const netHash = await net.get(`/block-height/${netTip}`, { type: 'text', notFoundNull: true });
      const mine = await byHeight(netTip);
      if (netHash && mine && netHash !== mine.hash) await handleFork(netTip);
      return;
    }
    const target = Math.min(netTip, tipRec.height + maxPerSync);
    try {
      await extend(tipRec, target, byHeight, async (recs) => {
        await writeRecs(recs);
        await setTip(recs[recs.length - 1]);
        stats.headersAdded += recs.length;
      });
    } catch (e) {
      if (e instanceof VerifyError && /does not link/.test(e.message) && tipRec.height > cp.height) {
        // the first new header does not sit on our tip: the network moved to another branch
        const first = parseHeader((await fetchRange(tipRec.height + 1, tipRec.height + 1))[0]);
        if (first.prevHash !== tipRec.hash) { await handleFork(target); return; }
      }
      throw e;
    }
  }

  function sync() {
    if (syncing) return syncing;
    syncing = (async () => {
      try { await syncOnce(); stats.lastError = null; }
      catch (e) { stats.lastError = e.message; log(`light client sync: ${e.message}`); throw e; }
      finally { stats.lastSyncAt = now(); syncing = null; }
      return tip();
    })();
    return syncing;
  }

  function tip() {
    if (!tipRec) return null;
    return { height: tipRec.height, hash: tipRec.hash, time: tipRec.time, chainwork: tipRec.chainwork.toString() };
  }

  async function getHeader(heightOrHash) {
    await init();
    let r = null;
    if (typeof heightOrHash === 'number' || /^\d{1,9}$/.test(String(heightOrHash))) r = await byHeight(Number(heightOrHash));
    else if (TXID.test(String(heightOrHash))) r = await byHash(String(heightOrHash).toLowerCase());
    if (!r || r.height > tipRec.height) return null;
    return { height: r.height, hash: r.hash, hex: r.hex, merkleRoot: r.merkleRoot, time: r.time, bits: r.bits };
  }

  async function verifyTx(txidIn) {
    const txid = String(txidIn || '').toLowerCase();
    const fail = (reason, extra = {}) => ({ ok: false, reason, txid, ...extra });
    if (!TXID.test(txid)) return fail('bad txid');
    await init();
    const st = await net.get(`/tx/${txid}/status`, { notFoundNull: true });
    if (!st) return fail('transaction not found');
    if (!st.confirmed || !TXID.test(st.block_hash || '')) return fail('not confirmed');
    let rec = await byHash(st.block_hash);
    if (!rec && Number(st.block_height) > tipRec.height) { try { await sync(); } catch { /* fall through */ } rec = await byHash(st.block_hash); }
    if (!rec) return fail('block is not in the verified chain', { blockHash: st.block_hash });
    const mp = await net.get(`/tx/${txid}/merkle-proof`, { notFoundNull: true });
    if (!mp || !Array.isArray(mp.merkle)) return fail('no merkle proof');
    const siblings = mp.merkle.map((s) => String(s).toLowerCase());
    const proof = { pos: Number(mp.pos), siblings };
    if (!verifyMerkleProof({ txid, pos: proof.pos, siblings, merkleRoot: rec.merkleRoot })) return fail('merkle proof does not match the verified header', { blockHash: rec.hash });
    // bind the txid to real bytes and refuse 64 byte transactions (merkle node ambiguity)
    const raw = await net.get(`/tx/${txid}/hex`, { type: 'text', notFoundNull: true });
    let parsed;
    try { parsed = raw && txidOfRaw(raw); } catch { parsed = null; }
    if (!parsed || parsed.txid !== txid) return fail('raw transaction does not hash to txid');
    if (parsed.strippedSize === 64) return fail('64 byte transaction refused');
    return {
      ok: true, txid, blockHash: rec.hash, height: rec.height,
      confirmations: tipRec.height - rec.height + 1, proof, headerHex: rec.hex, merkleRoot: rec.merkleRoot, txHex: raw,
    };
  }

  async function proofFor(txidIn) {
    const txid = String(txidIn || '').toLowerCase();
    if (!TXID.test(txid)) return { ok: false, reason: 'bad txid', txid };
    await init();
    const c = await storage.kvGet(NS_PROOF, txid);
    if (c) {
      const r = await byHeight(c.height);
      if (r && r.hash === c.blockHash && verifyMerkleProof({ txid, pos: c.proof.pos, siblings: c.proof.siblings, merkleRoot: r.merkleRoot })) {
        return { ok: true, txid, blockHash: r.hash, height: r.height, confirmations: tipRec.height - r.height + 1, proof: c.proof, headerHex: r.hex, merkleRoot: r.merkleRoot };
      }
    }
    const v = await verifyTx(txid);
    if (v.ok) await storage.kvSet(NS_PROOF, txid, { blockHash: v.blockHash, height: v.height, proof: v.proof });
    const { txHex, ...out } = v;
    return out;
  }

  return {
    sync,
    tick: () => sync().catch(() => null),
    start() { if (!timer) { this.tick(); timer = setInterval(() => this.tick(), intervalMs); timer.unref?.(); } },
    stop() { if (timer) clearInterval(timer); timer = null; },
    tip,
    getHeader,
    verifyTx,
    proofFor,
    status() {
      return {
        checkpoint: { height: cp.height, hash: cp.hash },
        tip: tip(),
        syncing: !!syncing,
        lastSyncAt: stats.lastSyncAt,
        lastError: stats.lastError,
        headersAdded: stats.headersAdded,
        reorgs: stats.reorgs,
      };
    },
  };
}
