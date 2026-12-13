// Desk: SOL <-> BTC token at the oracle price from desk inventory, in one atomic Solana transaction
// that both sides sign. The desk only sells BTC token it already holds (already backed). SOL it takes
// in through swaps (never claimed fees or other SOL in the wallet) above its float is bridged to native BTC at the vault's reserve address (Relay, see bridge.js);
// once the vault verifies that deposit, the token module mints it back into desk inventory.
//
// Records (insert only, one fresh key per record):
//   desk:quote  <quoteId>   the quote as offered
//   desk:build  <quoteId>   the one transaction built for it (user, blockhash, lastValidBlockHeight)
//   desk:fill   <quoteId>   the fill seen on chain (signature, slot)
//   desk:bridge / desk:bstep  bridge intents and steps (bridge.js)
import { randomBytes } from 'node:crypto';
import { createPrice, PriceError, PRICE_SCALE, UNIT, lamportsToSats, satsToLamports } from './price.js';
import { createBridge, NS_BRIDGE, NS_BSTEP } from './bridge.js';

export { createPrice, PriceError, PRICE_SCALE, UNIT, createBridge, NS_BRIDGE, NS_BSTEP };

export const NS_QUOTE = 'desk:quote';
export const NS_BUILD = 'desk:build';
export const NS_FILL = 'desk:fill';
// SPL Memo v2 (the earlier constant here was not a deployed program: every swap would have failed).
export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
export const QUOTE_TTL_MS = 30_000;
const BUILD_OPEN_MS = 150_000; // a built transaction's blockhash is dead well before this
const BPS = 10_000n;

export class DeskError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'DeskError';
    this.code = code;
    Object.assign(this, extra);
  }
}

const big = (v, d = 0n) => { try { return v === null || v === undefined || v === '' ? d : BigInt(v); } catch { return d; } };
const ceilDiv = (a, b) => (a + b - 1n) / b;

export function deskConfig(config = {}) {
  return {
    spreadBps: big(config.deskSpreadBps, 100n),
    fixedSats: big(config.deskFixedSats, 1_000n),
    floatLamports: big(config.deskFloatLamports, 200_000_000n),
    thresholdLamports: big(config.deskRebalanceThresholdLamports, 100_000_000n),
    keepLamports: big(config.deskKeepLamports, 20_000_000n), // fees and rent the wallet always keeps
    minBridgeLamports: big(config.deskMinBridgeLamports, 100_000_000n),
    computeUnits: Number(config.deskComputeUnits) > 0 ? Number(config.deskComputeUnits) : 60_000,
    microLamports: big(config.deskPriorityMicroLamports, 50_000n),
    tickMs: Number(config.deskTickMs) > 0 ? Number(config.deskTickMs) : 15_000,
    quoteTtlMs: Number(config.deskQuoteTtlMs) > 0 ? Number(config.deskQuoteTtlMs) : QUOTE_TTL_MS,
  };
}

// ---- pure quote math (exported for tests) ----
// buy: user pays `lamports`, receives sats. sell: user pays `sats`, receives lamports.
// Fees round in the desk's favour: gross rounds down, fee rounds up.
export function buyFromLamports(lamports, P, bps, fixedSats) {
  const gross = lamportsToSats(lamports, P);
  const fee = ceilDiv(gross * bps, BPS) + fixedSats;
  return { sats: gross > fee ? gross - fee : 0n, feeSats: fee };
}
export function buyForSats(sats, P, bps, fixedSats) {
  let lamports = ceilDiv((sats + fixedSats + 1n) * BPS * UNIT, P * (BPS - bps));
  for (let i = 0; i < 64 && buyFromLamports(lamports, P, bps, fixedSats).sats < sats; i++) lamports += 1n + lamports / 1_000_000n;
  return lamports;
}
export function sellFromSats(sats, P, bps, fixedSats) {
  const gross = satsToLamports(sats, P);
  const fee = ceilDiv(gross * bps, BPS) + ceilDiv(fixedSats * UNIT, P);
  return { lamports: gross > fee ? gross - fee : 0n, feeLamports: fee };
}
export function sellForLamports(lamports, P, bps, fixedSats) {
  const fixedL = ceilDiv(fixedSats * UNIT, P);
  let sats = ceilDiv((lamports + fixedL + 1n) * BPS * P, (BPS - bps) * UNIT);
  for (let i = 0; i < 64 && sellFromSats(sats, P, bps, fixedSats).lamports < lamports; i++) sats += 1n + sats / 1_000_000n;
  return sats;
}

export function createDesk({
  sol, storage, config = {}, log = () => {}, now = Date.now, token, funding = null, vault, price, isActive,
  // optional wiring (the real adapter may provide these; tests inject them)
  web3: web3In = null, spl: splIn = null, connection: connIn = null, keypair: kpIn = null,
  bridge: bridgeIn = null, listSignatures = null, fetchImpl = globalThis.fetch,
  reserved = async () => 0n,
} = {}) {
  void funding; // the funding loop is separate; the desk bridges through its own records
  const c = deskConfig(config);
  const say = (m) => { try { log('[desk] ' + m); } catch { /* logging never stops the desk */ } };
  const prices = price || createPrice({ fetchImpl, now });

  let web3 = web3In, spl = splIn, connection = connIn || (sol && sol.connection) || null, keypair = kpIn, bridge = bridgeIn;
  let timer = null, stopped = true, busy = null, lastErr = null, lastRebalance = null;
  const seenSigs = new Set();

  async function active() {
    if (typeof isActive !== 'function') return false;
    try { return Boolean(await isActive()); } catch { return false; }
  }
  async function gate() { if (!(await active())) throw new DeskError('DESK_INACTIVE', 'the desk opens once the coin is live'); }

  // The desk wallet is the app wallet: key and connection come from the Solana adapter (sol.keypair,
  // sol.connection). Tests may inject both.
  async function libs() {
    if (!web3) web3 = await import('@solana/web3.js');
    if (!spl) spl = await import('@solana/spl-token');
    if ((!keypair || !connection) && sol && typeof sol.ready === 'function') await sol.ready();
    if (!keypair) {
      if (!sol || !sol.keypair) throw new DeskError('DESK_KEY', 'the Solana adapter has no wallet key');
      keypair = sol.keypair;
    }
    if (sol && typeof sol.address === 'function' && keypair.publicKey.toBase58() !== sol.address()) throw new DeskError('DESK_KEY', 'desk key does not match the app wallet');
    if (!connection) connection = (sol && sol.connection) || null;
    if (!connection) throw new DeskError('DESK_NO_RPC', 'no Solana connection');
    if (!bridge) bridge = createBridge({ storage, config, log, now, web3, connection, keypair, fetchImpl });
    return { web3, spl, keypair, connection, bridge };
  }

  const deskAddress = () => (sol && typeof sol.address === 'function' ? sol.address() : keypair.publicKey.toBase58());
  async function mint() { const m = await token.ensureMint(); return m.mint || m; }

  // Open builds not yet filled: their amounts are already promised.
  async function openBuilds() {
    const rows = await storage.kvList(NS_BUILD, { desc: true, limit: 200 });
    const out = [];
    for (const { value: b } of rows) {
      if (now() - Number(b.at) > BUILD_OPEN_MS) continue;
      if ((await storage.kvGet(NS_FILL, b.quoteId)) !== null) continue;
      out.push(b);
    }
    return out;
  }
  async function committed() {
    let sats = 0n, lamports = 0n;
    for (const b of await openBuilds()) { if (b.side === 'buy') sats += big(b.sats); else lamports += big(b.lamports); }
    return { sats, lamports };
  }
  async function inventory() {
    const [m, bal, com] = [await mint(), await sol.balance(), await committed()];
    const tok = await sol.tokenBalance({ mint: m, owner: deskAddress() });
    let held = 0n;
    try { held = big(await reserved()); } catch { held = 0n; } // BTC set aside elsewhere (the mining pool), never sold
    const invSats = tok > com.sats + held ? tok - com.sats - held : 0n;
    const spare = bal - c.keepLamports - com.lamports;
    return { mint: m, tokenSats: tok, inventorySats: invSats, solLamports: bal, payableLamports: spare > 0n ? spare : 0n };
  }

  // ---- quote ----
  async function quote({ side, solLamports, sats } = {}) {
    await gate();
    if (side !== 'buy' && side !== 'sell') throw new DeskError('DESK_BAD_SIDE', 'side must be buy or sell');
    const hasL = solLamports !== undefined && solLamports !== null && solLamports !== '';
    const hasS = sats !== undefined && sats !== null && sats !== '';
    if (hasL === hasS) throw new DeskError('DESK_BAD_AMOUNT', 'give exactly one of solLamports or sats');
    const amt = big(hasL ? solLamports : sats, -1n);
    if (amt <= 0n) throw new DeskError('DESK_BAD_AMOUNT', 'amount must be a positive whole number');
    const p = await prices.btcSol();
    const P = big(p.satsPerSol);
    const inv = await inventory();
    let outSats, inLamports, inSats, outLamports, maxSats;
    if (side === 'buy') {
      inLamports = hasL ? amt : buyForSats(amt, P, c.spreadBps, c.fixedSats);
      outSats = buyFromLamports(inLamports, P, c.spreadBps, c.fixedSats).sats;
      maxSats = inv.inventorySats;
      if (outSats <= 0n) throw new DeskError('DESK_TOO_SMALL', 'amount is below the smallest trade');
      if (outSats > maxSats) throw new DeskError('DESK_CAP', 'amount is above what the desk holds', { maxSats: maxSats.toString() });
    } else {
      inSats = hasS ? amt : sellForLamports(amt, P, c.spreadBps, c.fixedSats);
      outLamports = sellFromSats(inSats, P, c.spreadBps, c.fixedSats).lamports;
      // largest sell whose payout fits the float
      maxSats = inv.payableLamports > 0n ? sellForLamports(inv.payableLamports, P, c.spreadBps, c.fixedSats) : 0n;
      while (maxSats > 0n && sellFromSats(maxSats, P, c.spreadBps, c.fixedSats).lamports > inv.payableLamports) maxSats -= 1n + maxSats / 1_000_000n;
      if (outLamports <= 0n) throw new DeskError('DESK_TOO_SMALL', 'amount is below the smallest trade');
      if (outLamports > inv.payableLamports) throw new DeskError('DESK_CAP', 'amount is above what the desk can pay', { maxSats: (maxSats > 0n ? maxSats : 0n).toString() });
    }
    const id = randomBytes(12).toString('hex');
    const t = now();
    const rec = side === 'buy'
      ? { id, side, lamports: inLamports, sats: outSats }
      : { id, side, sats: inSats, lamports: outLamports };
    Object.assign(rec, { satsPerSol: P, feeBps: Number(c.spreadBps), fixedSats: c.fixedSats, mint: inv.mint, createdAt: t, expiresAt: t + c.quoteTtlMs });
    if ((await storage.kvGet(NS_QUOTE, id)) !== null) throw new DeskError('DESK_QUOTE_ID', 'quote id collision');
    await storage.kvSet(NS_QUOTE, id, rec);
    return {
      quoteId: id, side, sats: rec.sats, lamports: rec.lamports, feeBps: rec.feeBps, fixedSats: c.fixedSats,
      satsPerSol: P, expiresAt: rec.expiresAt, inventorySats: inv.inventorySats, maxSats: maxSats > 0n ? maxSats : 0n,
    };
  }

  // The exact instruction list for a stored quote. Built only here, from the stored record.
  function instructionsFor({ q, user, desk, mintPk }) {
    const { PublicKey, SystemProgram, ComputeBudgetProgram, TransactionInstruction } = web3;
    const userPk = new PublicKey(user);
    const sats = big(q.sats), lamports = big(q.lamports);
    const userAta = spl.getAssociatedTokenAddressSync(mintPk, userPk, true);
    const deskAta = spl.getAssociatedTokenAddressSync(mintPk, desk, true);
    const ixs = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: c.computeUnits }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: c.microLamports }),
    ];
    if (q.side === 'buy') {
      // user leg: SOL to the desk
      ixs.push(SystemProgram.transfer({ fromPubkey: userPk, toPubkey: desk, lamports }));
      // desk leg: user's token account (idempotent, user pays rent) then BTC token from the desk
      ixs.push(spl.createAssociatedTokenAccountIdempotentInstruction(userPk, userAta, userPk, mintPk));
      ixs.push(spl.createTransferCheckedInstruction(deskAta, mintPk, userAta, desk, sats, 8));
    } else {
      // user leg: BTC token to the desk
      ixs.push(spl.createTransferCheckedInstruction(userAta, mintPk, deskAta, userPk, sats, 8));
      // desk leg: SOL to the user
      ixs.push(SystemProgram.transfer({ fromPubkey: desk, toPubkey: userPk, lamports }));
    }
    ixs.push(new TransactionInstruction({ programId: new PublicKey(MEMO_PROGRAM_ID), keys: [], data: Buffer.from('desk:' + q.id, 'utf8') }));
    return ixs;
  }

  async function buildSwapTx({ user, side, amount, quoteId } = {}) {
    await gate();
    await libs();
    const q = await storage.kvGet(NS_QUOTE, String(quoteId || ''));
    if (!q) throw new DeskError('DESK_NO_QUOTE', 'quote not found');
    if (now() > Number(q.expiresAt)) throw new DeskError('DESK_QUOTE_EXPIRED', 'quote expired, ask for a new one');
    if (side !== q.side) throw new DeskError('DESK_MISMATCH', 'side differs from the quote');
    const pays = q.side === 'buy' ? big(q.lamports) : big(q.sats);
    if (big(amount, -1n) !== pays) throw new DeskError('DESK_MISMATCH', 'amount differs from the quote');
    let userPk;
    try { userPk = new web3.PublicKey(String(user)); } catch { throw new DeskError('DESK_BAD_USER', 'user is not a Solana address'); }
    const desk = keypair.publicKey;
    if (userPk.equals(desk)) throw new DeskError('DESK_SELF', 'the desk wallet cannot swap with itself');
    if ((await storage.kvGet(NS_BUILD, q.id)) !== null) throw new DeskError('DESK_QUOTE_USED', 'quote already used, ask for a new one');
    // inventory may have moved since the quote
    const inv = await inventory();
    if (q.side === 'buy' && big(q.sats) > inv.inventorySats) throw new DeskError('DESK_CAP', 'amount is above what the desk holds');
    if (q.side === 'sell' && big(q.lamports) > inv.payableLamports) throw new DeskError('DESK_CAP', 'amount is above what the desk can pay');
    if (String(q.mint) !== String(inv.mint)) throw new DeskError('DESK_MISMATCH', 'token differs from the quote');

    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
    const ixs = instructionsFor({ q, user: userPk.toBase58(), desk, mintPk: new web3.PublicKey(q.mint) });
    // insert only: one transaction per quote (so a fortiori once per blockhash); written before the desk signs
    await storage.kvSet(NS_BUILD, q.id, { quoteId: q.id, side: q.side, user: userPk.toBase58(), sats: big(q.sats), lamports: big(q.lamports), blockhash, lastValidBlockHeight, at: now() });
    const tx = new web3.Transaction({ feePayer: userPk, blockhash, lastValidBlockHeight });
    tx.add(...ixs);
    tx.partialSign(keypair);
    const b64 = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64');
    return { tx: b64, quoteId: q.id, side: q.side, sats: big(q.sats), lamports: big(q.lamports), lastValidBlockHeight };
  }

  // ---- fills ----
  async function signaturesToCheck() {
    if (typeof listSignatures === 'function') return listSignatures();
    const rows = await sol.signaturesFor(deskAddress(), { limit: 100 });
    return rows.filter((r) => !r.err).map((r) => (typeof r === 'string' ? r : r.signature));
  }

  // token transfers may be reported by owner wallet or by token account; accept either
  function matchesFill(tx, b, m, desk) {
    if (!tx || tx.err) return false;
    const mintPk = new web3.PublicKey(m);
    const deskAta = spl.getAssociatedTokenAddressSync(mintPk, new web3.PublicKey(desk), true).toBase58();
    const userAta = spl.getAssociatedTokenAddressSync(mintPk, new web3.PublicKey(b.user), true).toBase58();
    const isDesk = (a) => a === desk || a === deskAta;
    const isUser = (a) => a === b.user || a === userAta;
    const memo = 'desk:' + b.quoteId;
    if (!(tx.memos || []).some((x) => x === memo || String(x).endsWith(memo))) return false;
    if (!(tx.signers || []).includes(desk) || !(tx.signers || []).includes(b.user)) return false;
    const sats = big(b.sats), lamports = big(b.lamports);
    const tt = tx.tokenTransfers || [], st = tx.solTransfers || [];
    if (b.side === 'buy') {
      return st.some((s) => s.from === b.user && s.to === desk && big(s.lamports) === lamports)
        && tt.some((t) => t.mint === m && isDesk(t.from) && isUser(t.to) && big(t.amount) === sats);
    }
    return tt.some((t) => t.mint === m && isUser(t.from) && isDesk(t.to) && big(t.amount) === sats)
      && st.some((s) => s.from === desk && s.to === b.user && big(s.lamports) === lamports);
  }

  async function reconcile() {
    await libs();
    const open = await openBuilds();
    if (!open.length) return { fills: 0 };
    const m = await mint();
    const desk = deskAddress();
    let fills = 0;
    for (const sig of await signaturesToCheck()) {
      if (seenSigs.has(sig)) continue;
      const tx = await sol.getParsedTx(sig);
      if (!tx) continue; // not visible yet, look again next pass
      seenSigs.add(sig);
      for (const b of open) {
        if (!matchesFill(tx, b, m, desk)) continue;
        if ((await storage.kvGet(NS_FILL, b.quoteId)) !== null) continue;
        await storage.kvSet(NS_FILL, b.quoteId, { quoteId: b.quoteId, side: b.side, user: b.user, sats: big(b.sats), lamports: big(b.lamports), signature: sig, slot: tx.slot ?? null, blockTime: tx.blockTime ?? null, at: now() });
        say(`fill ${b.side} ${b.quoteId}`);
        fills++;
      }
    }
    return { fills };
  }

  // ---- rebalance ----
  // SOL the desk took in through swaps and has not bridged yet. Only bridges the desk itself started
  // (source 'desk') count against it, so Ordinal top ups and the launch bridge never hide swap income.
  async function deskEarnedLamports() {
    let earned = 0n;
    for (const { value: f } of await storage.kvList(NS_FILL, { limit: 1e9 })) {
      if (f.side === 'buy') earned += big(f.lamports); else earned -= big(f.lamports);
    }
    for (const { value: b } of await storage.kvList(NS_BRIDGE, { limit: 1e9 })) {
      if (b.source === 'desk') earned -= big(b.lamportsIn);
    }
    return earned > 0n ? earned : 0n;
  }

  async function rebalance() {
    if (!(await active())) return { action: 'idle' };
    await libs();
    const resumed = await bridge.resume();
    if (resumed) return (lastRebalance = resumed);
    const bal = await sol.balance();
    const com = await committed();
    const recipient = await vault.reserveAddress();
    if (!recipient) throw new DeskError('DESK_NO_RESERVE', 'reserve address unavailable');
    // Only SOL the desk itself took in through swaps is bridged. Anything else in the wallet (claimed
    // fees, funding) is never touched: earned = SOL in from buys - SOL out on sells - SOL already bridged.
    const earned = await deskEarnedLamports();
    const spare = bal - com.lamports - c.floatLamports;
    const excess = earned < spare ? earned : spare;
    if (excess <= c.thresholdLamports || excess < c.minBridgeLamports) return (lastRebalance = { action: 'idle', solLamports: bal, earnedLamports: earned });
    say(`bridging ${excess} lamports to the reserve`);
    return (lastRebalance = await bridge.begin({ lamports: excess, recipient, source: 'desk' }));
  }

  // ---- loop ----
  async function tickOnce() {
    const r = await reconcile();
    let b;
    try { b = await rebalance(); } catch (err) { b = { action: 'error', error: err && err.message }; if (!(err instanceof Error)) throw err; say('rebalance failed: ' + err.message); }
    return { ...r, rebalance: b };
  }
  async function tick() {
    if (!(await active())) return { action: 'idle' };
    if (busy) return { action: 'busy' };
    busy = (async () => { await libs(); return tickOnce(); })();
    try { const r = await busy; lastErr = null; return r; } catch (err) {
      const k = String((err && err.code) || '') + (err && err.message);
      if (k !== lastErr) { lastErr = k; say('pass failed: ' + (err && err.message)); }
      return { action: 'error', error: err && err.message };
    } finally { busy = null; }
  }
  async function start() {
    if (!stopped) return;
    stopped = false;
    const loop = async () => { if (stopped) return; await tick(); if (!stopped) { timer = setTimeout(loop, c.tickMs); timer.unref?.(); } };
    loop();
  }
  async function stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; if (busy) await busy.catch(() => {}); }

  async function status() {
    const out = { spreadBps: Number(c.spreadBps), fixedSats: c.fixedSats.toString(), floatTargetLamports: c.floatLamports.toString() };
    try {
      const inv = await inventory();
      if (inv.inventorySats > 0n) out.inventorySats = inv.inventorySats.toString();
      if (inv.solLamports > 0n) out.solFloatLamports = inv.solLamports.toString();
    } catch { /* leave out */ }
    try { if (!bridge) await libs(); } catch { /* no RPC yet */ }
    try { out.inFlight = bridge ? (await bridge.inFlight()).map((x) => ({ ...x, lamports: String(x.lamports) })) : []; } catch { out.inFlight = []; }
    try { const f = await storage.kvList(NS_FILL, { limit: 1000 }); if (f.length) out.fills = f.length; } catch { /* leave out */ }
    if (!(await active())) out.state = 'idle'; else out.state = 'running';
    return out;
  }

  return { quote, buildSwapTx, rebalance, reconcile, status, start, stop, tick, instructionsFor };
}
