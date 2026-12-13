// Native perps on the BTC token. Markets BTC and SOL against USD, margin in the BTC token (8 decimals,
// 1 unit = 1 sat). The app wallet is the house: margin goes into its BTC token account in a transaction
// the user signs, and payouts come back from it with sol.transfer (deduped by memo).
//
// Records (insert only, a finished record is never rewritten):
//   perp:intent <id>         the quote and terms, written before the user signs
//   perp:sig    <signature>  { id } a margin transaction backs exactly one position
//   perp:pos    <id>         the position once its margin is seen on chain (status open or refunded)
//   perp:close  <id>         the close (or liquidation) decided at a price, written before any payment
//   perp:paid   <id>         { signature } the payout or refund that went out
import { randomBytes, createPublicKey, verify as edVerify } from 'node:crypto';
import bs58 from 'bs58';

export const NS_INTENT = 'perp:intent';
export const NS_SIG = 'perp:sig';
export const NS_POS = 'perp:pos';
export const NS_CLOSE = 'perp:close';
export const NS_PAID = 'perp:paid';
export const MARKETS = ['BTC', 'SOL'];
export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const ED_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const SAT = 1e8;
const PENDING_SCAN_MS = 60 * 60 * 1000; // pending intents are looked for on chain this long
const NO_TX_GRACE_MS = 120_000;          // a blockhash is dead well before this

export class PerpError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = 'PerpError';
    this.code = code;
    Object.assign(this, extra);
  }
}

const big = (v, d = 0n) => { try { return v === null || v === undefined || v === '' ? d : BigInt(v); } catch { return d; } };
const ceilDiv = (a, b) => (a + b - 1n) / b;
const round2 = (x) => Math.round(x * 100) / 100;
const roundPx = (x) => (x >= 1000 ? round2(x) : Math.round(x * 1e4) / 1e4);

export function perpConfig(config = {}) {
  const n = (v, d) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    minMarginSats: big(config.perpsMinMarginSats, 5000n),
    maxLeverage: n(config.perpsMaxLeverage, 5),
    feeBps: n(config.perpsFeeBps, 10),
    maintenanceBps: n(config.perpsMaintenanceBps, 1000),
    maxPayoutMult: n(config.perpsMaxPayoutMult, 5),
    quoteTtlMs: n(config.perpsQuoteTtlMs, 20_000),
    houseRiskBps: n(config.perpsHouseRiskBps, 5000),
    computeUnits: n(config.perpsComputeUnits, 80_000),
    microLamports: n(config.perpsPriorityMicroLamports, 50_000),
  };
}

// ---- pure math (exported for tests) ----
export const markOf = (market, p) => (market === 'BTC' ? p.BTC : p.SOL);
export function openFeeSats(marginSats, leverage, feeBps) { return ceilDiv(big(marginSats) * BigInt(leverage) * BigInt(feeBps), 10_000n); }
export function sizeUsdOf(marginAfterFee, btcUsd, leverage) { return (Number(marginAfterFee) / SAT) * btcUsd * leverage; }
export function pnlUsdOf(pos, mark) { return pos.sizeUsd * (mark / pos.entryUsd - 1) * (pos.side === 'long' ? 1 : -1); }
export function marginAfterFee(pos) { return big(pos.marginSats) - big(pos.feeSats); }
export function equitySatsOf(pos, mark, btcNow) {
  return marginAfterFee(pos) + BigInt(Math.round((pnlUsdOf(pos, mark) / btcNow) * SAT));
}
export function maintenanceSats(pos, maintenanceBps) { return (marginAfterFee(pos) * BigInt(maintenanceBps)) / 10_000n; }
// close fee: feeBps of the notional at the mark, in sats at the current BTC price; rounds up
export function closeFeeSats(pos, mark, btcNow, feeBps) {
  const notionalSats = (pos.sizeUsd * (mark / pos.entryUsd) / btcNow) * SAT;
  return BigInt(Math.ceil((notionalSats * feeBps) / 10_000));
}
// Mark at which equity falls to maintenance. On the BTC market the margin's own value moves with the mark.
export function liqUsdOf({ market, side, entryUsd, leverage }, maintenanceBps) {
  const k = (1 - maintenanceBps / 10_000) / leverage;
  const dir = side === 'long' ? 1 : -1;
  return market === 'BTC' ? entryUsd / (1 + dir * k) : entryUsd * (1 - dir * k);
}
export function payoutSatsOf(pos, mark, btcNow, c) {
  const eq = equitySatsOf(pos, mark, btcNow);
  const fee = closeFeeSats(pos, mark, btcNow, c.feeBps);
  let out = eq - fee;
  if (out < 0n) out = 0n;
  const cap = big(pos.marginSats) * BigInt(c.maxPayoutMult);
  return { equitySats: eq, closeFeeSats: fee, payoutSats: out > cap ? cap : out };
}

export const closeMessage = (id) => `merkle-perp-close:${id}`;
function sigBytes(sig) {
  if (sig instanceof Uint8Array) return sig.length === 64 ? Buffer.from(sig) : null;
  if (Array.isArray(sig)) {
    if (sig.length !== 64 || !sig.every((x) => Number.isInteger(x) && x >= 0 && x < 256)) return null;
    return Buffer.from(sig);
  }
  const s = String(sig || '').trim();
  if (!s) return null;
  if (/^[0-9a-fA-F]{128}$/.test(s)) return Buffer.from(s, 'hex');
  try { const b = Buffer.from(bs58.decode(s)); if (b.length === 64) return b; } catch { /* next */ }
  const b = Buffer.from(s, 'base64');
  return b.length === 64 ? b : null;
}
export function verifyCloseSignature({ user, id, signature }) {
  try {
    const pub = Buffer.from(bs58.decode(String(user)));
    const sig = sigBytes(signature);
    if (pub.length !== 32 || !sig) return false;
    const key = createPublicKey({ key: Buffer.concat([ED_SPKI, pub]), format: 'der', type: 'spki' });
    return edVerify(null, Buffer.from(closeMessage(id), 'utf8'), key, sig);
  } catch { return false; }
}

export function createPerps({ storage, sol, token, config = {}, log = () => {}, now = Date.now, isActive, price, web3: web3In = null, spl: splIn = null } = {}) {
  const c = perpConfig(config);
  const say = (m) => { try { log('[perps] ' + m); } catch { /* never stops the loop */ } };
  let web3 = web3In, spl = splIn;
  const seenSigs = new Set();
  const locks = new Map();
  let busy = false;

  async function libs() {
    if (!web3) web3 = await import('@solana/web3.js');
    if (!spl) spl = await import('@solana/spl-token');
    return { web3, spl };
  }
  async function active() {
    if (typeof isActive !== 'function') return false;
    try { return Boolean(await isActive()); } catch { return false; }
  }
  async function gate() { if (!(await active())) throw new PerpError('PERP_INACTIVE', 'perps open once the coin is live'); }
  async function mint() { const m = await token.ensureMint(); return m.mint || m; }
  const house = () => sol.address();
  async function prices() {
    try { const p = await price.usd(); if (!(p && p.BTC > 0 && p.SOL > 0)) throw new Error('no price'); return p; } catch (e) {
      if (e && e.code === 'PERP_PRICE') throw e;
      throw new PerpError('PERP_PRICE', 'prices unavailable: ' + (e && e.message));
    }
  }
  // one operation per position at a time
  async function locked(id, fn) {
    while (locks.has(id)) await locks.get(id).catch(() => {});
    const p = (async () => fn())();
    locks.set(id, p);
    try { return await p; } finally { locks.delete(id); }
  }
  async function insert(ns, key, value) {
    if ((await storage.kvGet(ns, key)) !== null) return false;
    await storage.kvSet(ns, key, value);
    return true;
  }
  const all = async (ns) => (await storage.kvList(ns, { limit: 1e9 })).map((r) => r.value);

  // Margin promised to positions that may still pay out: open positions without a close, and live intents.
  async function reservedSats() {
    let used = 0n;
    const mult = BigInt(Math.max(0, c.maxPayoutMult - 1));
    const posIds = new Set();
    for (const p of await all(NS_POS)) {
      posIds.add(p.id);
      if (p.status !== 'open') continue;
      if ((await storage.kvGet(NS_CLOSE, p.id)) !== null) continue;
      used += big(p.marginSats) * mult;
    }
    for (const i of await all(NS_INTENT)) {
      if (posIds.has(i.id) || now() > Number(i.expiresAt)) continue;
      used += big(i.marginSats) * mult;
    }
    return used;
  }
  async function capSats(m) {
    const bal = big(await sol.tokenBalance({ mint: m, owner: house() }));
    return (bal * BigInt(c.houseRiskBps)) / 10_000n;
  }

  // ---- open ----
  async function open({ user, market, side, marginSats, leverage } = {}) {
    await gate();
    await libs();
    let userPk;
    try { userPk = new web3.PublicKey(String(user)); if (userPk.toBase58() !== String(user)) throw new Error('x'); } catch { throw new PerpError('PERP_BAD_USER', 'user is not a Solana address'); }
    if (!MARKETS.includes(market)) throw new PerpError('PERP_BAD_MARKET', 'market must be BTC or SOL');
    if (side !== 'long' && side !== 'short') throw new PerpError('PERP_BAD_SIDE', 'side must be long or short');
    const lev = Number(leverage);
    if (!Number.isInteger(lev) || lev < 1 || lev > c.maxLeverage) throw new PerpError('PERP_BAD_LEVERAGE', 'leverage out of range');
    const margin = big(marginSats, -1n);
    if (margin < c.minMarginSats) throw new PerpError('PERP_TOO_SMALL', 'margin below the minimum');
    const me = house();
    if (String(user) === me) throw new PerpError('PERP_SELF', 'the house cannot trade with itself');
    const m = await mint();
    // a wallet without the margin would only sign a transaction that fails on chain
    if (typeof sol.tokenBalance === 'function') {
      let bal = null;
      try { bal = big(await sol.tokenBalance({ mint: m, owner: userPk.toBase58() }), null); } catch { /* unknown: the chain decides */ }
      if (bal !== null && bal < margin) throw new PerpError('PERP_NO_BTC', 'not enough BTC token for this margin');
    }
    const p = await prices();
    const need = margin * BigInt(Math.max(0, c.maxPayoutMult - 1));
    if ((await reservedSats()) + need > (await capSats(m))) throw new PerpError('PERP_CAP', 'over the house risk cap');

    const id = randomBytes(16).toString('hex');
    const t = now();
    const feeSats = openFeeSats(margin, lev, c.feeBps);
    const entryUsd = markOf(market, p);
    const sizeUsd = sizeUsdOf(margin - feeSats, p.BTC, lev);
    const intent = {
      id, user: userPk.toBase58(), market, side, leverage: lev, marginSats: margin.toString(), mint: m,
      entryUsd, btcUsd: p.BTC, feeSats: feeSats.toString(), sizeUsd, liqUsd: liqUsdOf({ market, side, entryUsd, leverage: lev }, c.maintenanceBps),
      expiresAt: t + c.quoteTtlMs, createdAt: t,
    };
    if (!(await insert(NS_INTENT, id, intent))) throw new PerpError('PERP_NO_INTENT', 'intent id collision');

    if (typeof sol.ready === 'function' && !sol.connection) await sol.ready();
    const connection = sol.connection;
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
    const { PublicKey, ComputeBudgetProgram, TransactionInstruction, Transaction } = web3;
    const mintPk = new PublicKey(m), housePk = new PublicKey(me);
    const userAta = spl.getAssociatedTokenAddressSync(mintPk, userPk, true);
    const houseAta = spl.getAssociatedTokenAddressSync(mintPk, housePk, true);
    const tx = new Transaction({ feePayer: userPk, blockhash, lastValidBlockHeight });
    tx.add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: c.computeUnits }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: c.microLamports }),
      spl.createAssociatedTokenAccountIdempotentInstruction(userPk, houseAta, housePk, mintPk),
      spl.createTransferCheckedInstruction(userAta, mintPk, houseAta, userPk, margin, 8),
      new TransactionInstruction({ programId: new PublicKey(MEMO_PROGRAM_ID), keys: [], data: Buffer.from('perp:' + id, 'utf8') }),
    );
    const b64 = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64');
    return { id, tx: b64, quote: quoteView(intent) };
  }

  function quoteView(i) {
    return {
      market: i.market, side: i.side, leverage: i.leverage, marginSats: String(i.marginSats),
      entryUsd: roundPx(i.entryUsd), sizeUsd: round2(i.sizeUsd), liqUsd: roundPx(i.liqUsd), feeSats: String(i.feeSats), expiresAt: i.expiresAt,
    };
  }

  // ---- confirm ----
  function matches(tx, intent, houseAta, userAta) {
    if (!tx || tx.err) return false;
    const memo = 'perp:' + intent.id;
    if (!(tx.memos || []).some((x) => x === memo || String(x).endsWith(memo))) return false;
    if (!(tx.signers || []).includes(intent.user)) return false;
    const me = house();
    const isHouse = (a) => a === me || a === houseAta;
    const isUser = (a) => a === intent.user || a === userAta;
    return (tx.tokenTransfers || []).some((t) => t.mint === intent.mint
      && (isUser(t.from) || isUser(t.fromAccount)) && (isHouse(t.to) || isHouse(t.toAccount))
      && big(t.amount, -1n) === big(intent.marginSats));
  }
  async function atas(intent) {
    await libs();
    const mintPk = new web3.PublicKey(intent.mint);
    return {
      houseAta: spl.getAssociatedTokenAddressSync(mintPk, new web3.PublicKey(house()), true).toBase58(),
      userAta: spl.getAssociatedTokenAddressSync(mintPk, new web3.PublicKey(intent.user), true).toBase58(),
    };
  }

  async function confirm({ id, signature } = {}) {
    const intent = await storage.kvGet(NS_INTENT, String(id || ''));
    if (!intent) throw new PerpError('PERP_NO_INTENT', 'no such intent');
    return locked(intent.id, async () => {
      const have = await storage.kvGet(NS_POS, intent.id);
      if (have) return view(have, await prices().catch(() => null));
      const sig = String(signature || '');
      const used = await storage.kvGet(NS_SIG, sig);
      if (used && used.id !== intent.id) throw new PerpError('PERP_USED', 'signature already backs another position');
      const tx = await sol.getParsedTx(sig);
      if (!tx) {
        if (now() > Number(intent.expiresAt) + NO_TX_GRACE_MS) throw new PerpError('PERP_EXPIRED', 'quote expired and no transaction was seen');
        throw new PerpError('PERP_PENDING', 'transaction not visible yet');
      }
      const { houseAta, userAta } = await atas(intent);
      if (!matches(tx, intent, houseAta, userAta)) throw new PerpError('PERP_BAD_TX', 'transaction does not match');
      if (!used) await storage.kvSet(NS_SIG, sig, { id: intent.id, at: now() });
      const late = tx.blockTime != null && Number(tx.blockTime) * 1000 > Number(intent.expiresAt) + 5000;
      const pos = late
        ? { ...intent, status: 'refunded', openSig: sig, refundedAt: now() }
        : { ...intent, status: 'open', openSig: sig, openedAt: now() };
      if (!(await insert(NS_POS, intent.id, pos))) return view(await storage.kvGet(NS_POS, intent.id));
      if (late) {
        say(`late margin for ${intent.id}, refunding`);
        await payRefund(pos);
        return view(pos);
      }
      say(`open ${pos.side} ${pos.market} ${pos.leverage}x ${pos.marginSats} sats ${pos.id}`);
      return view(pos, await prices().catch(() => null));
    });
  }

  async function payRefund(pos) {
    if ((await storage.kvGet(NS_PAID, pos.id)) !== null) return;
    const r = await sol.transfer({ mint: pos.mint, to: pos.user, amount: big(pos.marginSats), memo: `perp:refund:${pos.id}` });
    await insert(NS_PAID, pos.id, { signature: r.signature, sats: String(pos.marginSats), kind: 'refund', at: now() });
  }
  async function payClose(pos, cl) {
    if ((await storage.kvGet(NS_PAID, pos.id)) !== null) return;
    const sats = big(cl.payoutSats);
    let signature = null;
    if (sats > 0n) signature = (await sol.transfer({ mint: pos.mint, to: pos.user, amount: sats, memo: `perp:close:${pos.id}` })).signature;
    await insert(NS_PAID, pos.id, { signature, sats: sats.toString(), kind: 'close', at: now() });
  }

  // ---- close ----
  function closeRecord(pos, p, reason) {
    const mark = markOf(pos.market, p);
    const r = payoutSatsOf(pos, mark, p.BTC, c);
    return {
      id: pos.id, reason, markUsd: mark, btcUsd: p.BTC, equitySats: r.equitySats.toString(), closeFeeSats: r.closeFeeSats.toString(),
      payoutSats: reason === 'liquidated' ? '0' : r.payoutSats.toString(), closedAt: now(),
    };
  }

  async function close({ id, signature } = {}) {
    const pos = await storage.kvGet(NS_POS, String(id || ''));
    if (!pos) throw new PerpError('PERP_NOT_FOUND', 'no such position');
    if (!verifyCloseSignature({ user: pos.user, id: pos.id, signature })) throw new PerpError('PERP_BAD_SIG', 'bad close signature');
    if (pos.status === 'refunded') throw new PerpError('PERP_CLOSED', 'position was refunded');
    return locked(pos.id, async () => {
      let cl = await storage.kvGet(NS_CLOSE, pos.id);
      if (!cl) {
        const rec = closeRecord(pos, await prices(), 'closed');
        if (!(await insert(NS_CLOSE, pos.id, rec))) cl = await storage.kvGet(NS_CLOSE, pos.id);
        else { cl = rec; say(`close ${pos.id} pays ${rec.payoutSats} sats`); }
      }
      await payClose(pos, cl);
      return view(pos);
    });
  }

  // ---- views ----
  async function view(pos, p = null) {
    const out = { id: pos.id, user: pos.user, ...quoteView(pos), btcUsd: roundPx(pos.btcUsd), createdAt: pos.createdAt };
    delete out.expiresAt;
    if (!pos.status) return { ...out, status: 'pending', expiresAt: pos.expiresAt };
    out.openSig = pos.openSig;
    if (pos.status === 'refunded') {
      const paid = await storage.kvGet(NS_PAID, pos.id);
      return { ...out, status: 'refunded', refundSats: String(pos.marginSats), refundSig: paid ? paid.signature : null, closedAt: pos.refundedAt };
    }
    out.openedAt = pos.openedAt;
    const cl = await storage.kvGet(NS_CLOSE, pos.id);
    if (cl) {
      const paid = await storage.kvGet(NS_PAID, pos.id);
      const eq = big(cl.equitySats);
      return {
        ...out, status: cl.reason === 'liquidated' ? 'liquidated' : 'closed', markUsd: roundPx(cl.markUsd),
        equitySats: eq.toString(), pnlSats: (eq - marginAfterFee(pos)).toString(), payoutSats: String(cl.payoutSats),
        payoutSig: paid ? paid.signature : null, closedAt: cl.closedAt,
      };
    }
    out.status = 'open';
    if (p) {
      const mark = markOf(pos.market, p);
      const eq = equitySatsOf(pos, mark, p.BTC);
      Object.assign(out, { markUsd: roundPx(mark), equitySats: eq.toString(), pnlSats: (eq - marginAfterFee(pos)).toString() });
    }
    return out;
  }

  async function positions(owner) {
    const o = String(owner || '');
    const mine = (await all(NS_POS)).filter((x) => x.user === o);
    const ids = new Set(mine.map((x) => x.id));
    const pending = (await all(NS_INTENT)).filter((i) => i.user === o && !ids.has(i.id) && now() <= Number(i.expiresAt));
    let p = null;
    if (mine.some((x) => x.status === 'open')) p = await prices().catch(() => null);
    const out = [];
    for (const x of [...mine, ...pending]) out.push(await view(x, p));
    out.sort((a, b) => b.createdAt - a.createdAt);
    return { owner: o, positions: out };
  }

  async function markets() {
    const p = await prices();
    const out = {
      markets: MARKETS.map((m) => ({ market: m, priceUsd: roundPx(markOf(m, p)) })),
      btcUsd: roundPx(p.BTC), maxLeverage: c.maxLeverage, minMarginSats: c.minMarginSats.toString(), feeBps: c.feeBps,
      maintenanceBps: c.maintenanceBps, maxPayoutMult: c.maxPayoutMult,
    };
    let max = 0n;
    try {
      const room = (await capSats(await mint())) - (await reservedSats());
      const mult = BigInt(Math.max(1, c.maxPayoutMult - 1));
      max = room > 0n ? room / mult : 0n;
    } catch { /* no mint or balance yet */ }
    out.maxMarginSats = (max >= c.minMarginSats ? max : 0n).toString();
    return out;
  }

  async function status() {
    let open = 0, longs = 0, shorts = 0, oi = 0;
    for (const p of await all(NS_POS)) {
      if (p.status !== 'open' || (await storage.kvGet(NS_CLOSE, p.id)) !== null) continue;
      open++; if (p.side === 'long') longs++; else shorts++;
      oi += Number(p.sizeUsd) || 0;
    }
    return { open, longs, shorts, openInterestUsd: round2(oi) };
  }

  // ---- loop ----
  async function scanPending() {
    const posIds = new Set((await all(NS_POS)).map((p) => p.id));
    const waiting = (await all(NS_INTENT)).filter((i) => !posIds.has(i.id) && now() - Number(i.createdAt) < PENDING_SCAN_MS);
    if (!waiting.length) return 0;
    const byId = new Map(waiting.map((i) => [i.id, i]));
    const { houseAta } = await atas(waiting[0]);
    const rows = await sol.signaturesFor(houseAta, { limit: 100 });
    let n = 0;
    for (const r of rows || []) {
      const sig = typeof r === 'string' ? r : r && r.signature;
      if (!sig || seenSigs.has(sig) || (r && r.err)) continue;
      if ((await storage.kvGet(NS_SIG, sig)) !== null) { seenSigs.add(sig); continue; }
      const tx = await sol.getParsedTx(sig);
      if (!tx) continue;
      seenSigs.add(sig);
      for (const memo of tx.memos || []) {
        const m = /perp:([0-9a-f]{32})$/.exec(String(memo));
        if (!m || !byId.has(m[1])) continue;
        try { await confirm({ id: m[1], signature: sig }); n++; } catch (e) { say(`auto confirm ${m[1]}: ${e.message}`); }
      }
    }
    return n;
  }

  async function tick() {
    if (!(await active())) return { state: 'idle' };
    if (busy) return { state: 'busy' };
    busy = true;
    try {
      // finish payments a crash left behind
      for (const pos of await all(NS_POS)) {
        if (pos.status === 'refunded') { await payRefund(pos); continue; }
        const cl = await storage.kvGet(NS_CLOSE, pos.id);
        if (cl) await locked(pos.id, () => payClose(pos, cl));
      }
      const confirmed = await scanPending();
      const p = await prices();
      let liquidated = 0;
      for (const pos of await all(NS_POS)) {
        if (pos.status !== 'open') continue;
        await locked(pos.id, async () => {
          if ((await storage.kvGet(NS_CLOSE, pos.id)) !== null) return;
          const eq = equitySatsOf(pos, markOf(pos.market, p), p.BTC);
          if (eq > maintenanceSats(pos, c.maintenanceBps)) return;
          const rec = closeRecord(pos, p, 'liquidated');
          if (await insert(NS_CLOSE, pos.id, rec)) { liquidated++; say(`liquidated ${pos.id} at ${rec.markUsd}`); }
          await payClose(pos, rec);
        });
      }
      return { state: 'ok', confirmed, liquidated };
    } finally { busy = false; }
  }

  return { open, confirm, close, positions, markets, status, tick, config: c };
}
