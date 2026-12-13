// Launch Ordinals: every coin launch is inscribed on Bitcoin as an SVG card whose metadata carries a
// record signed with a WOTS+ one time key; the keys chain back to an SLH-DSA root inscribed once (genesis).
// The inscribed sat is the coin's fee right: the creator share of curve fees is paid in native BTC to
// whoever holds it.
//
// kv namespaces (insert only unless noted):
//   ord:genesis  'intent' { record }  'tx' built txs  'ins' { inscriptionId, ... }
//   ord:seq      <seq>   launch intent { seq, mint, name, ..., unsigned, messageHash }   (written first)
//   ord:coin     <mint>  seq pointer
//   ord:signed   <seq>   { record }   signed record bytes (hex)
//   ord:tx       <seq>   { commitHex, revealHex, commitTxid, revealTxid, inputs, ... }   saved before any broadcast
//   ord:ins      <mint>  { inscriptionId, commitTxid, revealTxid, seq, feeSats, bytes }
//   ord:utxo     <txid:vout>  flags the vault must never spend (inscriptions, coins being spent here)
//   ord:claim    <mint>  { btcAddress, signature, hex, txid } saved before broadcast
//   ord:acc      <mint>:<n>   fee accrual ledger entry { n, sats, signature?, time }
//   ord:pay      <mint>:<k>   payout intent { k, fromN, toN, accruedSats, holder, burned, payoutSats, feeSats }
//   ord:step     <mint>:<k>:burn|paid|platform   step results; ':burning' marks a burn in flight
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';
import bs58 from 'bs58';
import { walletFromSecret } from '../btc/taproot.js';
import * as fmt from './format.js';
import * as wots from '../pq/wots.js';
import { decodeEnvelope, CONTENT_TYPE } from './envelope.js';
import { renderCard, renderGenesisCard } from './card.js';
import { satFlow, inputOffset } from './satflow.js';
import { buildInscriptionTxs, buildTransfer, addressScript } from './txbuild.js';
import { createEsploraChain } from './chain.js';

export { satFlow, inputOffset } from './satflow.js';
export { renderCard, renderGenesisCard } from './card.js';
export { decodeEnvelope, parseEnvelope, envelopeScript, cborBytes, cborBytesDecode, CONTENT_TYPE } from './envelope.js';
export { buildInscriptionTxs, buildTransfer, addressScript, scriptAddress, keyPathVbytes, POSTAGE } from './txbuild.js';
export { createEsploraChain } from './chain.js';
export {
  encodeRecord, decodeRecord, buildGenesis, buildLaunch, launchSigningBytes, verifyRecordChain, verifyGenesis,
  recordJson, keyHash, rootKeyFromSeed, RecordError, SCHEME,
} from './format.js';

const NS = {
  genesis: 'ord:genesis', seq: 'ord:seq', coin: 'ord:coin', signed: 'ord:signed', tx: 'ord:tx', ins: 'ord:ins',
  utxo: 'ord:utxo', claim: 'ord:claim', acc: 'ord:acc', pay: 'ord:pay', step: 'ord:step',
};
const pad = (n) => String(n).padStart(10, '0');
const hex = (b) => Buffer.from(b).toString('hex');
const sha256 = (b) => createHash('sha256').update(b).digest();
const te = new TextEncoder();
const ED_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const ALL = 100000;

export class OrdinalError extends Error {
  constructor(code, message, data) {
    super(message || code);
    this.name = 'OrdinalError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

// ---- pure helpers ----

export const claimMessage = (mint, btcAddress) => `claim-ordinal:${mint}:${btcAddress}`;

function sigBytes(sig) {
  if (sig instanceof Uint8Array) return Buffer.from(sig);
  const s = String(sig || '').trim();
  if (/^[0-9a-fA-F]{128}$/.test(s)) return Buffer.from(s, 'hex');
  try { const b = Buffer.from(bs58.decode(s)); if (b.length === 64) return b; } catch { /* next */ }
  const b = Buffer.from(s, 'base64');
  return b.length === 64 ? b : null;
}

/** ed25519 check of a Solana wallet's signMessage output (base58, base64 or hex) */
export function verifyClaimSignature({ creator, mint, btcAddress, signature }) {
  try {
    const pub = Buffer.from(bs58.decode(creator));
    const sig = sigBytes(signature);
    if (pub.length !== 32 || !sig) return false;
    const key = createPublicKey({ key: Buffer.concat([ED_SPKI, pub]), format: 'der', type: 'spki' });
    return edVerify(null, Buffer.from(claimMessage(mint, btcAddress), 'utf8'), key, sig);
  } catch {
    return false;
  }
}

/** raw reveal tx hex | witness -> { contentType, body, svg, record (decoded), recordBytes } | null */
export function decodeOrdinal(rawRevealHexOrWitness) {
  const env = decodeEnvelope(rawRevealHexOrWitness);
  if (!env || !env.metadata) return null;
  let record;
  try { record = fmt.decodeRecord(env.metadata); } catch { return null; }
  return { contentType: env.contentType, body: env.body, svg: Buffer.from(env.body).toString('utf8'), record, recordBytes: Buffer.from(env.metadata) };
}

/**
 * Anyone can re check a set of launch Ordinals: raw reveal txs (hex) or witnesses, genesis included, any order.
 * -> { ok, reason?, count }
 */
export function verifyInscriptions(raws, opts) {
  const recs = [];
  for (const r of raws) {
    const d = decodeOrdinal(r);
    if (!d) return { ok: false, reason: 'not a launch Ordinal' };
    if (d.record.kind === 'launch' && d.svg !== cardFor(d.record)) return { ok: false, reason: 'card of seq ' + d.record.seq + ' does not match its record' };
    recs.push(d.record);
  }
  const v = fmt.verifyRecordChain(recs, opts);
  return v.ok ? { ok: true, count: v.count } : { ok: false, reason: v.reason };
}

const cardFor = (r) => renderCard({ name: r.name, symbol: r.symbol, mint: r.mint, seq: r.seq });

function bytes32(x, what) {
  if (x instanceof Uint8Array && x.length === 32) return new Uint8Array(x);
  if (typeof x === 'string' && /^[0-9a-fA-F]{64}$/.test(x)) return new Uint8Array(Buffer.from(x, 'hex'));
  throw new OrdinalError('CONFIG', 'ordinal: ' + what + ' must be 32 bytes');
}

function makeLog(log) {
  if (typeof log === 'function') return { info: log, warn: log, error: log };
  const l = log || console;
  const pick = (k) => (typeof l[k] === 'function' ? l[k].bind(l) : () => {});
  return { info: pick('info'), warn: pick('warn'), error: pick('error') };
}

// ---- service ----

/**
 * createOrdinals({ storage, config, log, now, btc, chain, vault, launcher, token, burn, isActive, pqSeed, btcSecret })
 *  btcSecret: 32 byte key of the Bitcoin wallet that pays for inscriptions and holds unclaimed Ordinals
 *  chain: Esplora shaped reader { tx, txHex, outspend, utxos, feeEstimates, broadcast } (default: public Esplora)
 *  burn(amount: bigint, memo: string) -> { signature }  burns BTC token from the app's account; must be idempotent by memo
 */
export function createOrdinals({
  storage, config = {}, log, now = Date.now, btc, chain, vault, launcher, token, burn, isActive = async () => false, pqSeed, btcSecret,
} = {}) {
  if (!storage || typeof storage.kvGet !== 'function') throw new OrdinalError('CONFIG', 'ordinal: storage is required');
  const L = makeLog(log);
  const network = config.btcNetwork || btc?.network || 'mainnet';
  const seed = bytes32(pqSeed, 'pqSeed');
  const secret = bytes32(btcSecret, 'btcSecret');
  const wallet = walletFromSecret(secret, network);
  const ch = chain || createEsploraChain({ network, endpoints: config.btcEndpoints, fetchImpl: config.fetchImpl });
  const minPayoutSats = BigInt(config.minPayoutSats ?? 3000);
  const maxPayoutFeeBps = BigInt(config.ordMaxPayoutFeeBps ?? 2500); // the Bitcoin fee may take at most this share of a payout
  const maxFeeRate = Number(config.ordMaxFeeRate ?? 100);
  // Never below the floor, even when the fee comes from the fallback lookup or from ordFeeRate.
  const minFeeRate = Math.max(1, Math.ceil(Number(btc?.minFeeRate ?? config.btcMinFeeRate ?? 1) || 1));
  const tickMs = Number(config.ordTickMs ?? 120000);
  const maxHops = Number(config.ordMaxHops ?? 1000);
  const followUnconfirmed = !!config.ordFollowUnconfirmed;
  const rootPublicKey = fmt.rootKeyFromSeed(seed).publicKey;
  const burnFn = burn || (token && typeof token.burn === 'function' ? (amount, memo) => token.burn({ amount, memo }) : null);
  // The Ordinal wallet (btcSecret) and the vault (vaultSecret) are separate keys and must never share coins.
  if (vault && typeof vault.reserveAddress === 'function' && vault.reserveAddress() === wallet.address) {
    throw new OrdinalError('CONFIG', 'ordinal: btcSecret must differ from the vault key');
  }

  let queue = Promise.resolve();
  const serial = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };
  let need = null;
  let lastError = null;
  const waiting = new Map(); // mint -> why its payout waits (fee over cap, vault short)
  let timer = null;
  let stopped = true;

  async function insertOnce(ns, key, value) {
    const existing = await storage.kvGet(ns, key);
    if (existing !== null && existing !== undefined) return existing;
    await storage.kvSet(ns, key, value);
    return value;
  }
  async function gate() {
    if (!(await isActive())) throw new OrdinalError('INACTIVE', 'not active yet');
  }

  // ---- wallet ----
  const flagged = async (txid, vout) => !!(await storage.kvGet(NS.utxo, `${txid}:${vout}`));
  const flag = (txid, vout, info) => insertOnce(NS.utxo, `${txid}:${vout}`, { ...info, at: now() });

  async function spendable() {
    const list = (await ch.utxos(wallet.address)) || [];
    const out = [];
    for (const u of list) {
      const value = BigInt(u.value);
      if (value <= 1000n) continue; // anything this small may carry an inscription
      if (await flagged(u.txid, u.vout)) continue;
      out.push({ txid: u.txid, vout: u.vout, value });
    }
    return out;
  }

  async function feeRate() {
    let r = Number(config.ordFeeRate || 0);
    if (!r) {
      try {
        if (btc && typeof btc.feeRate === 'function' && !btc.isFake) r = Number(await btc.feeRate());
        else { const e = await ch.feeEstimates(); r = Number(e?.['6'] ?? e?.['3'] ?? e?.['1'] ?? 1); }
      } catch { r = 0; }
    }
    r = Math.max(minFeeRate, Math.ceil(Number.isFinite(r) ? r : 1));
    if (r > maxFeeRate) throw new OrdinalError('FEE_TOO_HIGH', `Bitcoin fees are ${r} sat/vB, waiting for them to drop below ${maxFeeRate}`);
    return r;
  }

  // Builds once (saved before broadcast), then (re)broadcasts the saved txs. Never builds twice for one key.
  async function sendInscription(txKey, { body, metadata }, info) {
    let built = await storage.kvGet(NS.tx, txKey);
    if (!built) {
      const rate = await feeRate();
      const utxos = await spendable();
      let b;
      try {
        b = buildInscriptionTxs({ secret, network, body, metadata, contentType: CONTENT_TYPE, utxos, feeRate: rate });
      } catch (e) {
        if (e.code === 'INSUFFICIENT_FUNDS') {
          need = { needSats: e.data.needSats, address: wallet.address };
          L.warn(`[ordinal] fund ${wallet.address} with at least ${e.data.needSats} sats to inscribe launches`);
        }
        throw e;
      }
      built = await insertOnce(NS.tx, txKey, {
        commitHex: b.commitHex, revealHex: b.revealHex, commitTxid: b.commitTxid, revealTxid: b.revealTxid,
        feeSats: b.feeSats.toString(), inputs: b.inputs.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value.toString() })),
        changeVout: b.changeVout, bytes: body.length + (metadata ? metadata.length : 0), vsize: b.commitVsize + b.revealVsize, createdAt: now(),
      });
      need = null;
    }
    for (const u of built.inputs) await flag(u.txid, u.vout, { reason: 'spending', for: txKey });
    await flag(built.revealTxid, 0, { reason: 'inscription', inscriptionId: built.revealTxid + 'i0', ...info });
    await ch.broadcast(built.commitHex, built.commitTxid);
    await ch.broadcast(built.revealHex, built.revealTxid);
    return built;
  }

  // ---- genesis ----
  async function genesisRecord() {
    const intent = await insertOnce(NS.genesis, 'intent', { record: hex(fmt.buildGenesis(seed)), createdAt: now() });
    return Buffer.from(intent.record, 'hex');
  }
  async function ensureGenesis() {
    const done = await storage.kvGet(NS.genesis, 'ins');
    if (done) return done;
    const record = await genesisRecord();
    const svg = renderGenesisCard({ rootKeyHex: hex(rootPublicKey) });
    const built = await sendInscription('genesis', { body: te.encode(svg), metadata: record }, { mint: 'genesis' });
    const ins = { inscriptionId: built.revealTxid + 'i0', commitTxid: built.commitTxid, revealTxid: built.revealTxid, seq: 0, feeSats: built.feeSats, bytes: built.bytes, createdAt: now() };
    await insertOnce(NS.genesis, 'ins', ins);
    L.info('[ordinal] genesis inscribed ' + ins.inscriptionId);
    return ins;
  }

  // ---- launches ----
  async function intentFor(mint) {
    const seq = await storage.kvGet(NS.coin, mint);
    return seq ? storage.kvGet(NS.seq, pad(seq)) : null;
  }

  // Reserves the next seq with the full intent (insert only), then points the mint at it. Only the newest
  // seq can be left without a pointer by a crash; it is repaired here, so seqs never get a gap.
  async function reserveIntent(coin) {
    const last = (await storage.kvList(NS.seq, { limit: 1, desc: true }))[0];
    if (last) {
      const owner = last.value.mint;
      if (!(await storage.kvGet(NS.coin, owner))) await storage.kvSet(NS.coin, owner, last.value.seq);
      if (owner === coin.mint) return last.value;
    }
    const seq = last ? last.value.seq + 1 : 1;
    const fields = { seq, mint: coin.mint, name: coin.name, symbol: coin.symbol, creator: coin.creator, pool: coin.pool, slot: BigInt(coin.slot ?? 0), time: fmt.toSeconds(coin.time ?? 0) };
    const nextKeyHash = fmt.keyHash(seed, seq + 1);
    const unsigned = fmt.launchSigningBytes({ ...fields, nextKeyHash });
    const intent = await insertOnce(NS.seq, pad(seq), {
      seq, mint: coin.mint, name: coin.name, symbol: coin.symbol, creator: coin.creator, pool: coin.pool,
      slot: fields.slot.toString(), time: fields.time, unsigned: hex(unsigned), messageHash: hex(sha256(unsigned)), createdAt: now(),
    });
    await storage.kvSet(NS.coin, intent.mint, intent.seq);
    return intent;
  }

  // The one time key for a seq signs only the stored intent bytes (deterministic signature).
  async function signedRecord(intent) {
    const stored = await storage.kvGet(NS.signed, pad(intent.seq));
    if (stored) return Buffer.from(stored.record, 'hex');
    const unsigned = Buffer.from(intent.unsigned, 'hex');
    if (hex(sha256(unsigned)) !== intent.messageHash) throw new OrdinalError('CORRUPT', 'stored intent ' + intent.seq + ' is corrupt');
    const sig = wots.sign(fmt.ordinalSeed(seed), intent.seq, sha256(unsigned));
    const rec = Buffer.concat([unsigned, sig]);
    const saved = await insertOnce(NS.signed, pad(intent.seq), { record: hex(rec), createdAt: now() });
    return Buffer.from(saved.record, 'hex');
  }

  async function inscribeLaunchNow(coin) {
    if (!coin || typeof coin.mint !== 'string') throw new OrdinalError('BAD_COIN', 'coin.mint is required');
    const done = await storage.kvGet(NS.ins, coin.mint);
    if (done) return done;
    let intent = await intentFor(coin.mint);
    if (!intent) {
      // validate before reserving a seq: a coin that can not be encoded must never take a key
      fmt.launchSigningBytes({ seq: 1, mint: coin.mint, name: coin.name, symbol: coin.symbol, creator: coin.creator, pool: coin.pool, slot: BigInt(coin.slot ?? 0), time: coin.time ?? 0, nextKeyHash: Buffer.alloc(32) });
      intent = await reserveIntent(coin);
    }
    await ensureGenesis();
    const record = await signedRecord(intent);
    const svg = renderCard({ name: intent.name, symbol: intent.symbol, mint: intent.mint, seq: intent.seq });
    const built = await sendInscription(pad(intent.seq), { body: te.encode(svg), metadata: record }, { mint: intent.mint });
    const ins = { inscriptionId: built.revealTxid + 'i0', commitTxid: built.commitTxid, revealTxid: built.revealTxid, seq: intent.seq, feeSats: built.feeSats, bytes: built.bytes, createdAt: now() };
    const saved = await insertOnce(NS.ins, intent.mint, ins);
    L.info(`[ordinal] ${intent.symbol} inscribed ${saved.inscriptionId}`);
    return saved;
  }

  async function inscribeLaunch(coin) {
    await gate();
    const r = await serial(() => inscribeLaunchNow(coin));
    return { inscriptionId: r.inscriptionId, commitTxid: r.commitTxid, revealTxid: r.revealTxid, seq: r.seq };
  }

  // ---- verification against our own stored chain ----
  async function verifyInscription(raw) {
    const d = decodeOrdinal(raw);
    if (!d) return { ok: false, reason: 'not a launch Ordinal' };
    const r = d.record;
    if (r.kind === 'genesis') {
      const ok = fmt.verifyGenesis(r) && hex(r.rootPublicKey) === hex(rootPublicKey);
      return ok ? { ok, record: fmt.recordJson(r), seq: 0 } : { ok: false, reason: 'genesis does not verify against the root key', seq: 0 };
    }
    if (d.svg !== cardFor(r)) return { ok: false, reason: 'card does not match the record', seq: r.seq };
    const chainRecs = [await genesisRecord()];
    for (let s = 1; s < r.seq; s++) {
      const st = await storage.kvGet(NS.signed, pad(s));
      if (!st) return { ok: false, reason: 'record ' + s + ' is not known yet', seq: r.seq };
      chainRecs.push(Buffer.from(st.record, 'hex'));
    }
    chainRecs.push(r);
    const v = fmt.verifyRecordChain(chainRecs, { rootPublicKey });
    return v.ok ? { ok: true, record: fmt.recordJson(r), seq: r.seq } : { ok: false, reason: v.reason, seq: r.seq };
  }

  // ---- locate ----
  async function locate(inscriptionId) {
    const m = /^([0-9a-f]{64})i(\d+)$/.exec(String(inscriptionId || ''));
    if (!m) throw new OrdinalError('BAD_ID', 'not an inscription id');
    if (m[2] !== '0') throw new OrdinalError('BAD_ID', 'only the first inscription of a reveal is tracked');
    let txid = m[1];
    const tx0 = await ch.tx(txid);
    if (!tx0) return null;
    let k = 0;
    for (; k < tx0.vin.length; k++) if (tx0.vin[k].witness && decodeEnvelope(tx0.vin[k].witness)) break;
    if (k === tx0.vin.length) k = 0;
    const vals0 = tx0.vin.map((v) => BigInt(v.prevout.value));
    let pos = satFlow(tx0, vals0, inputOffset(vals0, k, 0n));
    let tx = tx0;
    for (let hop = 0; hop <= maxHops; hop++) {
      if (pos.burned) return { txid, vout: pos.vout ?? null, offset: pos.offset ?? null, address: null, burned: true };
      const out = { txid, vout: pos.vout, offset: pos.offset, address: tx.vout[pos.vout].scriptpubkey_address || null, value: BigInt(tx.vout[pos.vout].value), burned: false };
      const os = await ch.outspend(txid, pos.vout);
      if (!os || !os.spent) return out;
      if (!followUnconfirmed && os.status && os.status.confirmed === false) return { ...out, moving: os.txid };
      const next = await ch.tx(os.txid);
      if (!next) return { ...out, moving: os.txid };
      let vin = Number.isInteger(os.vin) ? os.vin : next.vin.findIndex((v) => v.txid === txid && v.vout === pos.vout);
      const vals = next.vin.map((v) => BigInt(v.prevout.value));
      pos = satFlow(next, vals, inputOffset(vals, vin, pos.offset));
      txid = os.txid;
      tx = next;
    }
    throw new OrdinalError('TOO_MANY_HOPS', 'inscription moved too many times to follow');
  }

  // ---- claim ----
  async function claimOrdinal({ mint, btcAddress, signature } = {}) {
    const intent = await intentFor(mint);
    if (!intent || !(await storage.kvGet(NS.ins, mint))) throw new OrdinalError('NOT_INSCRIBED', 'this coin has no Ordinal yet');
    try { addressScript(btcAddress, network); } catch { throw new OrdinalError('BAD_ADDRESS', 'not a valid Bitcoin address'); }
    if (!verifyClaimSignature({ creator: intent.creator, mint, btcAddress, signature })) throw new OrdinalError('BAD_SIGNATURE', 'signature does not match the coin creator');
    return sendOrdinal({ mint, btcAddress, label: String(signature) });
  }

  // Sends the Ordinal the app holds to a Bitcoin address, once (the creator's claim, or a market sale)
  async function sendOrdinal({ mint, btcAddress, label }) {
    const intent = await intentFor(mint);
    const ins = intent && (await storage.kvGet(NS.ins, mint));
    if (!ins) throw new OrdinalError('NOT_INSCRIBED', 'this coin has no Ordinal yet');
    let toScript;
    try { toScript = addressScript(btcAddress, network); } catch { throw new OrdinalError('BAD_ADDRESS', 'not a valid Bitcoin address'); }
    const signature = label;
    await gate();
    return serial(async () => {
      let rec = await storage.kvGet(NS.claim, mint);
      if (rec && rec.btcAddress !== btcAddress) throw new OrdinalError('ALREADY_CLAIMED', 'this Ordinal was already claimed');
      if (!rec) {
        const loc = await locate(ins.inscriptionId);
        if (!loc || loc.burned || loc.address !== wallet.address || loc.moving) throw new OrdinalError('NOT_HELD', 'the Ordinal is not held by the app');
        const rate = await feeRate();
        const funding = (await spendable()).filter((u) => !(u.txid === loc.txid && u.vout === loc.vout));
        let t;
        try {
          t = buildTransfer({ secret, network, inscription: { txid: loc.txid, vout: loc.vout, value: loc.value }, funding, toScript, feeRate: rate });
        } catch (e) {
          if (e.code === 'INSUFFICIENT_FUNDS') need = { needSats: e.data.needSats, address: wallet.address };
          throw e;
        }
        rec = await insertOnce(NS.claim, mint, { btcAddress, signature: String(signature), hex: t.hex, txid: t.txid, feeSats: t.feeSats.toString(), inputs: t.inputs.map((u) => ({ txid: u.txid, vout: u.vout })), createdAt: now() });
        if (rec.btcAddress !== btcAddress) throw new OrdinalError('ALREADY_CLAIMED', 'this Ordinal was already claimed');
      }
      for (const u of rec.inputs.slice(1)) await flag(u.txid, u.vout, { reason: 'spending', for: 'claim:' + mint });
      await ch.broadcast(rec.hex, rec.txid);
      L.info(`[ordinal] ${intent.symbol} Ordinal sent to ${btcAddress}`);
      return { inscriptionId: ins.inscriptionId, txid: rec.txid, btcAddress };
    });
  }

  // ---- fees ----
  async function coinsInscribed() {
    return (await storage.kvList(NS.ins, { limit: ALL })).map((r) => ({ mint: r.key, ...r.value }));
  }
  async function accEntries(mint) {
    return (await storage.kvList(NS.acc, { prefix: mint + ':', limit: ALL })).map((r) => r.value);
  }
  async function payIntents(mint) {
    return (await storage.kvList(NS.pay, { prefix: mint + ':', limit: ALL })).map((r) => r.value);
  }

  // Creator share accrual. The ledger never trusts claimFees' return value (a crash between the claim and
  // the ledger write would lose it): it counts launcher.feeTotals(mint).creatorSats, the launcher's own
  // cumulative record of finished claims, minus what this ledger already holds. Nothing lost, nothing twice.
  async function accrue() {
    await gate();
    if (!launcher || typeof launcher.claimFees !== 'function' || typeof launcher.feeTotals !== 'function') return { accrued: [] };
    return serial(async () => {
      const out = [];
      for (const c of await coinsInscribed()) {
        try { await launcher.claimFees(c.mint); } catch (e) { L.warn(`[ordinal] fee claim for ${c.mint} failed: ${e.message}`); }
        let totals;
        try { totals = await launcher.feeTotals(c.mint); } catch (e) { L.warn(`[ordinal] fee totals for ${c.mint} unavailable: ${e.message}`); continue; }
        const cumulative = BigInt(totals?.creatorSats ?? 0);
        const entries = await accEntries(c.mint);
        const counted = entries.reduce((s2, e) => s2 + BigInt(e.sats), 0n);
        if (cumulative <= counted) continue;
        const n = entries.length ? entries[entries.length - 1].n + 1 : 1;
        const sats = cumulative - counted;
        const e = { n, sats: sats.toString(), upTo: cumulative.toString(), claims: Number(totals?.claims ?? 0), time: now() };
        const saved = await insertOnce(NS.acc, `${c.mint}:${pad(n)}`, e);
        out.push({ mint: c.mint, n, sats: saved.sats });
      }
      return { accrued: out };
    });
  }

  async function runPayout(mint, p) {
    const key = `${mint}:${pad(p.k)}`;
    if (p.burned) {
      await insertOnce(NS.step, key + ':platform', { sats: p.accruedSats, at: now() });
      return { mint, k: p.k, platformSats: p.accruedSats };
    }
    let b = await storage.kvGet(NS.step, key + ':burn');
    if (!b) {
      if (!burnFn) throw new OrdinalError('CONFIG', 'no burn function');
      await insertOnce(NS.step, key + ':burning', { at: now() });
      const r = await burnFn(BigInt(p.accruedSats), `yield:${mint}:${p.k}`);
      b = await insertOnce(NS.step, key + ':burn', { signature: r?.signature || null, sats: p.accruedSats, at: now() });
    }
    let paid = await storage.kvGet(NS.step, key + ':paid');
    if (!paid) {
      // the whole burned amount is the budget: the Bitcoin fee comes out of it, never on top of it
      const r = await vault.payout({ id: `yield:${mint}:${p.k}`, address: p.holder, sats: BigInt(p.payoutSats), feeIncluded: true, maxFeeSats: BigInt(p.maxFeeSats), feeRate: p.feeRate });
      const sent = r.sentSats !== undefined && r.sentSats !== null ? BigInt(r.sentSats) : BigInt(p.payoutSats) - BigInt(r.feeSats ?? 0);
      paid = await insertOnce(NS.step, key + ':paid', { txid: r.txid, sats: sent.toString(), feeSats: BigInt(r.feeSats ?? 0).toString(), budgetSats: p.payoutSats, at: now() });
      L.info(`[ordinal] paid ${sent} sats to the holder of ${mint}`);
    }
    return { mint, k: p.k, txid: paid.txid, sats: p.payoutSats };
  }

  async function distribute() {
    await gate();
    return serial(async () => {
      const out = [];
      for (const c of await coinsInscribed()) {
        try {
          const pays = await payIntents(c.mint);
          const last = pays[pays.length - 1];
          if (last) {
            const key = `${c.mint}:${pad(last.k)}`;
            const fin = await storage.kvGet(NS.step, key + (last.burned ? ':platform' : ':paid'));
            if (!fin) { out.push(await runPayout(c.mint, last)); continue; }
          }
          const from = last ? last.toN : 0;
          const entries = (await accEntries(c.mint)).filter((e) => e.n > from);
          if (!entries.length) continue;
          const total = entries.reduce((s, e) => s + BigInt(e.sats), 0n);
          if (total < minPayoutSats) continue;
          const loc = await locate(c.inscriptionId);
          if (!loc) continue;
          if (!loc.burned && loc.address === wallet.address) continue; // not claimed yet: keeps accruing
          const k = last ? last.k + 1 : 1;
          const p = { k, fromN: from + 1, toN: entries[entries.length - 1].n, accruedSats: total.toString(), burned: !!loc.burned, createdAt: now() };
          if (!loc.burned) {
            if (!loc.address) continue;
            try { addressScript(loc.address, network); } catch { continue; }
            // Fee checked with the vault BEFORE anything is burned: over the cap (or not payable now) the
            // accrual stays in place and keeps growing.
            const maxFee = (total * maxPayoutFeeBps) / 10000n;
            const q = await vault.payoutQuote({ address: loc.address, sats: total, feeIncluded: true, maxFeeSats: maxFee });
            if (!q || q.ok !== true) { waiting.set(c.mint, q?.code || 'PAYOUT_UNAVAILABLE'); continue; }
            waiting.delete(c.mint);
            Object.assign(p, {
              holder: loc.address, payoutSats: total.toString(), sendSats: BigInt(q.sendSats).toString(), feeSats: BigInt(q.feeSats).toString(),
              maxFeeSats: maxFee.toString(), feeRate: q.feeRate, at: { txid: loc.txid, vout: loc.vout },
            });
          }
          const saved = await insertOnce(NS.pay, `${c.mint}:${pad(k)}`, p);
          out.push(await runPayout(c.mint, saved));
        } catch (e) {
          lastError = e.message;
          L.warn(`[ordinal] payout for ${c.mint} paused: ${e.message}`);
        }
      }
      return { payouts: out };
    });
  }

  async function forCoin(mint) {
    const ins = await storage.kvGet(NS.ins, mint);
    if (!ins) return null;
    const out = { mint, inscriptionId: ins.inscriptionId, seq: ins.seq };
    try {
      const loc = await locate(ins.inscriptionId);
      if (loc?.burned) out.burned = true;
      else if (loc?.address && loc.address !== wallet.address) out.holder = loc.address;
    } catch { /* holder left out */ }
    const claim = await storage.kvGet(NS.claim, mint);
    if (claim) out.claimTxid = claim.txid;
    if (waiting.has(mint)) out.payoutWaiting = waiting.get(mint);
    const accTotal = (await accEntries(mint)).reduce((s, e) => s + BigInt(e.sats), 0n);
    const pays = await payIntents(mint);
    let covered = 0n, paidSats = 0n;
    const payouts = [];
    for (const p of pays) {
      covered += BigInt(p.accruedSats);
      if (p.burned) continue;
      const st = await storage.kvGet(NS.step, `${mint}:${pad(p.k)}:paid`);
      if (st) { paidSats += BigInt(st.sats); payouts.push({ txid: st.txid, sats: st.sats, time: st.at }); }
    }
    const accrued = accTotal - covered;
    if (accrued > 0n) out.accruedSats = accrued.toString();
    if (paidSats > 0n) out.paidSats = paidSats.toString();
    if (payouts.length) out.payouts = payouts;
    return out;
  }

  // ---- loop ----
  async function syncLaunches() {
    if (!launcher || typeof launcher.coins !== 'function') return;
    const coins = (await launcher.coins({ limit: 1000 })) || [];
    for (const coin of coins) {
      if (await storage.kvGet(NS.ins, coin.mint)) continue;
      await serial(() => inscribeLaunchNow(coin));
    }
  }

  async function tick() {
    if (!(await isActive())) return { active: false };
    const res = { active: true };
    for (const [name, fn] of [['inscribe', syncLaunches], ['accrue', accrue], ['distribute', distribute]]) {
      try { res[name] = await fn(); } catch (e) { lastError = e.message; L.warn(`[ordinal] ${name}: ${e.message}`); }
    }
    return res;
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(async () => { try { await tick(); } catch { /* logged */ } schedule(); }, tickMs);
    if (timer.unref) timer.unref();
  }

  async function status() {
    const out = { network, address: wallet.address, scheme: fmt.SCHEME, rootPublicKey: hex(rootPublicKey) };
    const g = await storage.kvGet(NS.genesis, 'ins');
    if (g) out.genesisInscriptionId = g.inscriptionId;
    const n = (await storage.kvList(NS.ins, { limit: ALL })).length;
    if (n) out.inscribed = n;
    if (need) out.needSats = need.needSats.toString();
    if (lastError) out.lastError = lastError;
    return out;
  }

  return {
    address: wallet.address,
    rootPublicKey: hex(rootPublicKey),
    inscribeLaunch,
    verifyInscription,
    locate,
    claimOrdinal,
    sendOrdinal,
    async creatorOf(mint) { const i = await intentFor(mint); return i ? i.creator : null; },
    async heldByApp(mint) {
      const ins = await storage.kvGet(NS.ins, mint);
      if (!ins || (await storage.kvGet(NS.claim, mint))) return false;
      const loc = await locate(ins.inscriptionId);
      return !!(loc && !loc.burned && !loc.moving && loc.address === wallet.address);
    },
    accrue,
    distribute,
    forCoin,
    status,
    tick,
    async start() { if (!stopped) return; stopped = false; try { await tick(); } catch { /* logged */ } schedule(); },
    async stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; await queue; },
  };
}
