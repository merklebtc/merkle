// Bitcoin side of the anchor: taproot wallet, Esplora client with fallback, inscribe, read back.
import { BtcError } from './errors.js';
import {
  walletFromSecret, buildInscription, decodeInscription as decodeRaw, revealVbytes, commitVbytes,
  scriptLength, INSCRIPTION_VALUE, DUST_LIMIT, DEFAULT_CONTENT_TYPE, fromHex,
} from './taproot.js';

export { BtcError };

export const DEFAULT_ENDPOINTS = {
  mainnet: ['https://mempool.space/api', 'https://blockstream.info/api', 'https://mempool.emzy.de/api', 'https://mempool.ninja/api'],
  testnet4: ['https://mempool.space/testnet4/api'],
  signet: ['https://mempool.space/signet/api', 'https://blockstream.info/signet/api'],
  regtest: ['http://127.0.0.1:3002'],
};
const EXPLORER = { mainnet: 'https://mempool.space', testnet4: 'https://mempool.space/testnet4', signet: 'https://mempool.space/signet', regtest: 'https://mempool.space/regtest' };

/** Pure: raw tx hex (or Uint8Array) or a single witness array -> { contentType, body } | null */
export function decodeInscription(rawTxHexOrWitness) {
  const r = decodeRaw(rawTxHexOrWitness);
  return r ? { contentType: r.contentType, body: r.body } : null;
}

const ALREADY = /already (in|known)|txn-already|already in block ?chain|txn-already-in-mempool|Transaction already in block chain|bad-txns-inputs-missingorspent.*already|outputs already in utxo set/i;

export function createEsplora({ endpoints, fetchImpl = globalThis.fetch, timeoutMs = 10000, log = () => {}, polite = false, now = Date.now }) {
  if (!endpoints?.length) throw new Error('no Bitcoin endpoints');
  let preferred = 0;
  // polite mode (on for the real network): reads are cached and shared, and an endpoint that fails or
  // rate limits us is left alone for a while. Without it every page view turned into Bitcoin API calls
  // and the public endpoints blocked the app.
  const cache = new Map(); // path -> { at, ttl, promise }
  const coolUntil = endpoints.map(() => 0);
  const ttlFor = (path) => (path === '/blocks/tip/height' ? 30_000 : path === '/fee-estimates' ? 60_000 : path.endsWith('/utxo') ? 20_000 : path.endsWith('/hex') ? 600_000 : 15_000);
  function request(path, opts = {}) {
    const method = opts.method || 'GET';
    if (!polite) return rawRequest(path, opts);
    if (method !== 'GET') { cache.clear(); return rawRequest(path, opts); }
    const t = now(), hit = cache.get(path);
    if (hit && t - hit.at < hit.ttl) return hit.promise;
    const entry = { at: t, ttl: ttlFor(path), promise: null };
    entry.promise = rawRequest(path, opts).then(
      (v) => { if (v === null) entry.ttl = 15_000; return v; },
      (e) => { entry.ttl = 5_000; throw e; },
    );
    entry.promise.catch(() => {});
    cache.set(path, entry);
    if (cache.size > 400) for (const [k, v] of cache) { if (t - v.at >= v.ttl) cache.delete(k); }
    return entry.promise;
  }
  async function rawRequest(path, { method = 'GET', body, type = 'json', notFoundNull = false } = {}) {
    let lastErr;
    for (let k = 0; k < endpoints.length; k++) {
      const idx = (preferred + k) % endpoints.length;
      const base = endpoints[idx].replace(/\/+$/, '');
      if (polite && method === 'GET' && coolUntil[idx] > now()) { lastErr = lastErr || new Error('endpoints are resting after errors'); continue; }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetchImpl(base + path, { method, body, signal: ctrl.signal, headers: body ? { 'content-type': 'text/plain' } : undefined });
        const text = await res.text();
        if (res.status === 404 && notFoundNull) { preferred = idx; return null; }
        if (res.status === 400 && method === 'POST') {
          // deterministic rejection: the tx itself. "already known" counts as success.
          if (ALREADY.test(text)) { preferred = idx; return { already: true, text }; }
          const e = new BtcError('REJECTED', text.slice(0, 300), { endpoint: base });
          lastErr = e;
          continue; // another node may still have the parent; try next
        }
        if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 120)}`);
        preferred = idx;
        return type === 'json' ? JSON.parse(text) : text;
      } catch (e) {
        lastErr = e;
        if (polite) {
          const wasCool = coolUntil[idx] > now();
          coolUntil[idx] = now() + (/HTTP 429/.test(e.message) ? 120_000 : 45_000);
          if (!wasCool) log(`bitcoin endpoint ${base} failed: ${e.message}`);
        } else log(`bitcoin endpoint ${base} failed: ${e.message}`);
      } finally { clearTimeout(timer); }
    }
    if (lastErr instanceof BtcError) throw lastErr;
    throw new BtcError('NETWORK', `all Bitcoin endpoints failed: ${lastErr?.message}`);
  }
  return {
    endpoints,
    /** generic read: get('/tx/<id>/merkle-proof', { type: 'json' | 'text', notFoundNull }) */
    get: (path, { type = 'json', notFoundNull = false } = {}) => {
      if (typeof path !== 'string' || !path.startsWith('/')) throw new BtcError('BAD_PATH', 'path must start with /');
      return request(path, { type, notFoundNull });
    },
    utxos: (a) => request(`/address/${a}/utxo`),
    tx: (id) => request(`/tx/${id}`, { notFoundNull: true }),
    txHex: (id) => request(`/tx/${id}/hex`, { type: 'text', notFoundNull: true }),
    txStatus: (id) => request(`/tx/${id}/status`, { notFoundNull: true }),
    tipHeight: async () => Number(await request('/blocks/tip/height', { type: 'text' })),
    feeEstimates: () => request('/fee-estimates'),
    async broadcast(hex, txid) {
      const r = await request('/tx', { method: 'POST', body: hex, type: 'text' });
      if (r && r.already) return txid;
      return (r || '').trim() || txid;
    },
  };
}

export function createBtc({ network = 'mainnet', endpoints, fetchImpl, log = () => {}, timeoutMs, polite = !fetchImpl && network !== 'regtest', minFeeRate = 1 } = {}) {
  // Lowest fee rate (sat/vB) the app pays. At 1 sat/vB transactions sat unconfirmed and chained past Bitcoin's
  // 25 unconfirmed limit; at 3 they confirmed in the next block.
  const feeFloor = Math.max(1, Math.ceil(Number(minFeeRate) || 1));
  if (!DEFAULT_ENDPOINTS[network]) throw new BtcError('BAD_NETWORK', `unknown network ${network}`);
  const api = createEsplora({ endpoints: endpoints?.length ? endpoints : DEFAULT_ENDPOINTS[network], fetchImpl: fetchImpl || globalThis.fetch, log, timeoutMs, polite });

  // our own bookkeeping, so back-to-back inscriptions never double-spend
  const spent = new Set(); // "txid:vout" we have spent in a broadcast tx
  const pendingOutputs = new Map(); // "txid:vout" -> { txid, vout, value } our change not yet visible
  const inscriptionOutputs = new Set(); // "txid:vout" holding inscriptions: never spend
  const unsentReveals = []; // reveals whose commit went out but whose own broadcast failed
  let chain = Promise.resolve(); // serialise inscribe calls

  const addressFromSecret = (secretKey32) => {
    try {
      const w = walletFromSecret(secretKey32, network);
      return { address: w.address, xOnlyPubkeyHex: Buffer.from(w.xonly).toString('hex') };
    } catch (e) { throw new BtcError('BAD_KEY', e.message); }
  };

  async function spendable(address) {
    const list = await api.utxos(address);
    const seen = new Set();
    const out = [];
    for (const u of list) {
      const id = `${u.txid}:${u.vout}`;
      seen.add(id);
      if (spent.has(id) || inscriptionOutputs.has(id)) continue;
      const value = BigInt(u.value);
      if (value <= DUST_LIMIT) continue; // never touch dust-sized outputs: they may carry inscriptions
      out.push({ txid: u.txid, vout: u.vout, value, confirmed: !!u.status?.confirmed });
      pendingOutputs.delete(id);
    }
    for (const [id, p] of pendingOutputs) if (!seen.has(id) && !spent.has(id)) out.push({ ...p, confirmed: false });
    return out;
  }

  async function getBalance(address) {
    const list = await spendable(address);
    let confirmed = 0n, unconfirmed = 0n;
    for (const u of list) { if (u.confirmed) confirmed += u.value; else unconfirmed += u.value; }
    return { confirmed, unconfirmed };
  }

  async function feeRate() {
    try {
      const est = await api.feeEstimates();
      const r = Number(est?.['6'] ?? est?.['3'] ?? est?.['2'] ?? est?.['1'] ?? 1);
      return Math.max(feeFloor, Math.ceil(Number.isFinite(r) ? r : 1));
    } catch { return feeFloor; }
  }

  // Default shape: commit (inputs -> 1 envelope output) + reveal (1 output = wallet change). Fees only, nothing stranded.
  // legacy: the dust fallback shape (commit with change + 330-sat reveal output).
  function estimateInscription({ bytes = 0, contentType = DEFAULT_CONTENT_TYPE, feeRate: fr = 1, inputs = 1, legacy = false } = {}) {
    const rate = Math.max(1, Number(fr) || 1);
    const cVb = commitVbytes(inputs, legacy ? 2 : 1);
    const rVb = revealVbytes(scriptLength(bytes, contentType));
    const fees = BigInt(Math.ceil(cVb * rate)) + BigInt(Math.ceil(rVb * rate));
    return { sats: legacy ? fees + INSCRIPTION_VALUE : fees, vbytes: cVb + rVb };
  }
  // what the wallet must hold for one inscription (fees plus a change coin above dust)
  const needFor = (o) => estimateInscription(o).sats + DUST_LIMIT;

  async function retryUnsent() {
    while (unsentReveals.length) {
      const r = unsentReveals[0];
      await api.broadcast(r.hex, r.txid);
      unsentReveals.shift();
    }
  }

  async function inscribeNow({ secretKey32, contentType = DEFAULT_CONTENT_TYPE, body, feeRate: fr }) {
    const bodyBytes = body instanceof Uint8Array ? body : new Uint8Array(body ?? []);
    const w = walletFromSecret(secretKey32, network);
    try { await retryUnsent(); } catch (e) { log(`earlier reveal still not accepted: ${e.message}`); }
    const rate = Math.max(1, Number(fr ?? (await feeRate())) || 1);
    const utxos = await spendable(w.address);
    // confirmed first, then largest first
    utxos.sort((a, b) => (a.confirmed === b.confirmed ? (b.value > a.value ? 1 : b.value < a.value ? -1 : 0) : a.confirmed ? -1 : 1));
    const have = utxos.reduce((s, u) => s + u.value, 0n);
    const chosen = [];
    let sum = 0n;
    let built = null;
    for (const u of utxos) {
      chosen.push(u);
      sum += u.value;
      const need = estimateInscription({ bytes: bodyBytes.length, contentType, feeRate: rate, inputs: chosen.length, legacy: true }).sats;
      if (sum >= need - BigInt(Math.ceil(43 * rate))) { // enough for at least the fallback shape
        try { built = buildInscription({ secret: secretKey32, network, contentType, body: bodyBytes, utxos: chosen, feeRate: rate }); break; }
        catch { /* not enough yet, keep adding */ }
      }
    }
    if (!built) {
      const needSats = needFor({ bytes: bodyBytes.length, contentType, feeRate: rate, inputs: Math.max(1, utxos.length) });
      throw new BtcError('INSUFFICIENT_FUNDS', 'Bitcoin balance too low for this inscription', { needSats, haveSats: have, address: w.address });
    }
    await api.broadcast(built.commitHex, built.commitTxid);
    for (const u of chosen) { spent.add(`${u.txid}:${u.vout}`); pendingOutputs.delete(`${u.txid}:${u.vout}`); }
    spent.add(`${built.commitTxid}:0`);
    if (built.withChange) pendingOutputs.set(`${built.commitTxid}:1`, { txid: built.commitTxid, vout: 1, value: built.change });
    if (built.carry) pendingOutputs.set(`${built.revealTxid}:0`, { txid: built.revealTxid, vout: 0, value: built.revealOut });
    else inscriptionOutputs.add(`${built.revealTxid}:0`); // fallback 330-sat output: never spend
    try {
      await api.broadcast(built.revealHex, built.revealTxid);
    } catch (e) {
      unsentReveals.push({ hex: built.revealHex, txid: built.revealTxid });
      throw new BtcError('REVEAL_PENDING', 'commit sent, reveal will be retried', { commitTxid: built.commitTxid, revealTxid: built.revealTxid, cause: e.message });
    }
    return {
      commitTxid: built.commitTxid, revealTxid: built.revealTxid, feeSats: built.feeSats,
      vbytes: built.commitVsize + built.revealVsize, commitHex: built.commitHex, revealHex: built.revealHex,
    };
  }

  function inscribe(args) {
    const p = chain.then(() => inscribeNow(args));
    chain = p.catch(() => {});
    return p;
  }

  async function getInscription(revealTxid) {
    if (!/^[0-9a-f]{64}$/i.test(String(revealTxid || ''))) return null;
    const tx = await api.tx(revealTxid);
    if (!tx) return null;
    let dec = null;
    for (const vin of tx.vin || []) {
      if (vin.witness?.length) { dec = decodeRaw(vin.witness); if (dec) break; }
    }
    if (!dec) {
      const hex = await api.txHex(revealTxid);
      if (hex) dec = decodeRaw(hex);
    }
    if (!dec) return null;
    const out = { contentType: dec.contentType, body: dec.body, confirmations: 0 };
    const st = tx.status;
    if (st?.confirmed) {
      const tip = await api.tipHeight();
      Object.assign(out, { confirmations: Math.max(1, tip - st.block_height + 1), blockHeight: st.block_height, blockHash: st.block_hash, blockTime: st.block_time });
    }
    return out;
  }

  return {
    network,
    minFeeRate: feeFloor,
    addressFromSecret,
    getBalance,
    feeRate,
    estimateInscription,
    inscribe,
    getInscription,
    tipHeight: () => api.tipHeight(),
    /** Esplora utxo list of an address: [{ txid, vout, value, status: { confirmed, block_height } }] */
    utxos: (address) => api.utxos(address),
    /** broadcast a raw tx; "already known" counts as success. Returns the txid. */
    broadcast: (hex, txid) => api.broadcast(hex, txid),
    /** { confirmed, block_height, block_hash } | null when unknown */
    txStatus: (txid) => api.txStatus(txid),
    explorerTxUrl: (txid) => `${EXPLORER[network]}/tx/${txid}`,
    explorerAddressUrl: (a) => `${EXPLORER[network]}/address/${a}`,
    _api: api,
  };
}

export { fromHex };
