// BTC token: one SPL mint (8 decimals, 1 unit = 1 sat). Minted only for SPV verified vault deposits,
// burned on redemption. Invariant: supply <= verified vault sats.
// kv ns 'token':  mint                      -> { mint }
//                 credit:<id>               -> { id, owner, sats, signature, time }      (insert only, after mint)
//                 credited:<id>             -> { id, time }                               (insert only, after vault.markCredited)
//                 redeem:<signature>        -> { id, signature, btcAddress, sats, from, slot, time }  (insert only, first)
//                 redeem-burn:<signature>   -> { signature: burnSig, time }
//                 redeem-paid:<signature>   -> { txid, feeSats, time }
// Crash safety: every mint and burn carries its idempotency key as memo (credit:<id>, burn:<sig>),
// and the sol adapter returns the existing transaction when that memo is already on chain.
import { Address, NETWORK } from '@scure/btc-signer';

const NS = 'token';
const big = (v) => (typeof v === 'bigint' ? v : BigInt(v));

export function isBtcAddress(a) {
  if (typeof a !== 'string' || a.length < 14 || a.length > 90) return false;
  try { Address(NETWORK).decode(a); return true; } catch { return false; }
}

export function verifiedSatsOf(reserves) {
  if (!reserves) return 0n;
  if (Array.isArray(reserves.utxos)) return reserves.utxos.reduce((s, u) => (u.verified ? s + big(u.sats) : s), 0n);
  return big(reserves.sats ?? 0);
}

export class RedeemError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Relay: native BTC from the reserve -> cbBTC on Solana. -> { psbt, outSats, requestId }
export async function relayBtcToCbbtc({ user, amount, recipient, fetchImpl = globalThis.fetch }) {
  const { SOLANA_CHAIN_ID, BITCOIN_CHAIN_ID, BTC_NATIVE, CBBTC_MINT } = await import('../funding/relay.js');
  const body = { user, originChainId: BITCOIN_CHAIN_ID, destinationChainId: SOLANA_CHAIN_ID, originCurrency: BTC_NATIVE, destinationCurrency: CBBTC_MINT, amount: String(amount), recipient, tradeType: 'EXACT_INPUT' };
  const r = await fetchImpl('https://api.relay.link/quote', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  const q = await r.json().catch(() => ({}));
  const step = q?.steps?.[0];
  const psbt = step?.items?.[0]?.data?.psbt;
  if (!r.ok || !psbt) throw new Error('Relay gave no quote: ' + (q?.message || r.status));
  const out = q?.details?.currencyOut;
  if (!out || out.currency?.address !== CBBTC_MINT || Number(out.currency?.chainId) !== SOLANA_CHAIN_ID) throw new Error('Relay quote is not cbBTC on Solana');
  if (q?.details?.recipient && q.details.recipient !== recipient) throw new Error('Relay quote pays someone else');
  return { psbt, outSats: BigInt(out.amount), requestId: step.requestId || null };
}

export function createToken({ sol, storage, config = {}, log = () => {}, vault, isActive = async () => true, now = Date.now, relayQuote = relayBtcToCbbtc } = {}) {
  const say = (m) => { try { log('[token] ' + m); } catch { /* never stops */ } };
  const minRedeemSats = big(config.minRedeemSats ?? 5000);
  const redeemMaxFeeBps = big(config.redeemMaxFeeBps ?? 2000); // the Bitcoin fee may take at most this share of a redemption
  const strictReserve = config.tokenStrictReserveCheck !== false;
  let mint = null;
  // once the mint program holds the mint authority, deposits are minted by proving them to it
  let minter = null;
  const locks = new Map();
  let last = { credited: 0, redeemed: 0, error: null };

  async function withLock(k, fn) {
    while (locks.has(k)) await locks.get(k).catch(() => {});
    const p = fn();
    locks.set(k, p);
    try { return await p; } finally { locks.delete(k); }
  }

  async function ensureMint() {
    if (mint) return { mint };
    const saved = await storage.kvGet(NS, 'mint');
    if (saved?.mint) { mint = saved.mint; return { mint }; }
    // creating the mint spends from the dev wallet: only once the gate is open
    if (!(await isActive())) throw new Error('token: not active');
    const r = await sol.createMint({ decimals: 8, label: 'btc-token' });
    await storage.kvSet(NS, 'mint', { mint: r.mint });
    mint = r.mint;
    say(`BTC token mint ${mint}`);
    return { mint };
  }

  async function creditDeposits() {
    if (!(await isActive())) return { credited: [], skipped: 'inactive' };
    await ensureMint();
    const items = (await vault.pendingCredits()).filter((c) => c && c.verified && big(c.sats) > 0n);
    const credited = [];
    for (const c of items) {
      await withLock('credit:' + c.id, async () => {
        if (await storage.kvGet(NS, 'credited:' + c.id)) return;
        const owner = c.owner === 'reserve' ? sol.address() : c.owner;
        let rec = await storage.kvGet(NS, 'credit:' + c.id);
        if (!rec) {
          // A crash after the mint landed but before the record was written: adopt the on chain mint.
          const prior = sol.findByMemo ? await sol.findByMemo('credit:' + c.id) : null;
          if (prior) {
            rec = { id: c.id, owner, sats: big(c.sats), signature: prior, time: now() };
            await storage.kvSet(NS, 'credit:' + c.id, rec);
          }
        }
        if (!rec) {
          // re verify at mint time: a deposit whose block left the best chain is never minted
          const chk = await vault.recheckDeposit(c.id);
          if (!chk || chk.ok !== true) {
            say(`credit ${c.id} held: ${chk?.reason || 'deposit did not re verify'}`);
            return;
          }
          if (strictReserve) {
            const supply = await sol.supply(mint);
            const verified = verifiedSatsOf(await vault.reserves());
            if (supply + big(c.sats) > verified) {
              say(`credit ${c.id} held: supply would pass verified reserves`);
              return;
            }
          }
          const viaProgram = minter && await minter.active().catch(() => false);
          let signature;
          if (viaProgram) {
            // one deposit waiting (confirmations, a busy network) never holds up the others
            try { signature = await minter.mint({ txid: c.txid, vout: Number(c.vout), owner: c.owner }); } catch (e) { say(`credit ${c.id} held: ${e.message}`); return; }
          } else {
            ({ signature } = await sol.mintTo({ mint, owner, amount: big(c.sats), memo: 'credit:' + c.id }));
          }
          rec = { id: c.id, owner, sats: big(c.sats), signature, time: now() };
          await storage.kvSet(NS, 'credit:' + c.id, rec);
        }
        await vault.markCredited(c.id, { mintSignature: rec.signature });
        await storage.kvSet(NS, 'credited:' + c.id, { id: c.id, time: now() });
        credited.push({ id: c.id, owner, sats: big(rec.sats), signature: rec.signature });
      });
    }
    last.credited += credited.length;
    return { credited };
  }

  // Validates a user's redeem transaction. Throws RedeemError with a code.
  async function validateRedeem(signature, btcAddress) {
    if (typeof signature !== 'string' || signature.length < 64 || signature.length > 90) throw new RedeemError('bad_signature', 'Invalid transaction signature');
    if (!isBtcAddress(btcAddress)) throw new RedeemError('bad_address', 'Invalid Bitcoin address');
    const tx = await sol.getParsedTx(signature);
    if (!tx) throw new RedeemError('not_found', 'Transaction not found');
    if (tx.err) throw new RedeemError('tx_failed', 'Transaction failed on chain');
    const redeemMemos = tx.memos.filter((m) => typeof m === 'string' && m.startsWith('redeem:'));
    if (redeemMemos.length !== 1 || redeemMemos[0] !== 'redeem:' + btcAddress) throw new RedeemError('bad_memo', 'Memo must be exactly redeem:<your Bitcoin address>');
    const app = sol.address();
    const ins = tx.tokenTransfers.filter((t) => t.mint === mint && t.to === app && t.from && t.from !== app);
    const sats = ins.reduce((s, t) => s + big(t.amount), 0n);
    if (sats <= 0n) throw new RedeemError('no_transfer', 'No BTC token transfer to the redeem account');
    if (sats < minRedeemSats) throw new RedeemError('too_small', `Minimum redemption is ${minRedeemSats} sats`);
    return { sats, from: ins[0].from, slot: tx.slot };
  }

  async function advance(signature) {
    const rec = await storage.kvGet(NS, 'redeem:' + signature);
    if (!rec) return null;
    const sats = big(rec.sats);
    if (!(await isActive())) return { ...rec, sats, state: 'received' };
    const maxFeeSats = (sats * redeemMaxFeeBps) / 10000n;
    let burn = await storage.kvGet(NS, 'redeem-burn:' + signature);
    if (!burn) {
      // The Bitcoin fee comes out of the redeemed amount (the vault never pays out more than is burned).
      // Checked before the burn: when it can not be paid now, nothing is burned and tick retries.
      const q = await vault.payoutQuote({ address: rec.btcAddress, sats, feeIncluded: true, maxFeeSats });
      if (!q || q.ok !== true) {
        say(`redeem ${signature} waiting: ${q?.code || 'payout not possible yet'}`);
        return { ...rec, sats, state: 'received', waiting: q?.code || 'PAYOUT_UNAVAILABLE' };
      }
      const r = await sol.burn({ mint, amount: sats, memo: 'burn:' + signature });
      burn = { signature: r.signature, time: now() };
      await storage.kvSet(NS, 'redeem-burn:' + signature, burn);
    }
    let paid = await storage.kvGet(NS, 'redeem-paid:' + signature);
    if (!paid) {
      const p = await vault.payout({ id: 'redeem:' + signature, address: rec.btcAddress, sats, feeIncluded: true, maxFeeSats });
      paid = { txid: p.txid, feeSats: p.feeSats ?? null, sentSats: p.sentSats ?? null, time: now() };
      await storage.kvSet(NS, 'redeem-paid:' + signature, paid);
      last.redeemed += 1;
    }
    return { ...rec, sats, burnSignature: burn.signature, txid: paid.txid, sentSats: paid.sentSats == null ? null : big(paid.sentSats), feeSats: paid.feeSats == null ? null : big(paid.feeSats), state: 'paid' };
  }

  async function redeem({ signature, btcAddress } = {}) {
    await ensureMint();
    return withLock('redeem:' + signature, async () => {
      const existing = await storage.kvGet(NS, 'redeem:' + signature);
      if (existing) {
        if (existing.btcAddress !== btcAddress) throw new RedeemError('replay', 'This transaction was already redeemed');
        return shape(await advance(signature));
      }
      const v = await validateRedeem(signature, btcAddress);
      const rec = { id: 'redeem:' + signature, signature, btcAddress, sats: v.sats, from: v.from, slot: v.slot, time: now() };
      await storage.kvSet(NS, 'redeem:' + signature, rec);
      return shape(await advance(signature));
    });
  }
  const shape = (r) => {
    const o = { id: r.id, sats: r.sats, state: r.state, btcAddress: r.btcAddress, burnSignature: r.burnSignature ?? null, txid: r.txid ?? null };
    if (r.sentSats != null) o.sentSats = r.sentSats;
    if (r.feeSats != null) o.feeSats = r.feeSats;
    if (r.waiting) o.waiting = r.waiting;
    return o;
  };

  // Resumes redemptions interrupted by a crash or an inactive gate.
  async function tick() {
    try {
      if (!(await isActive())) return;
      await ensureMint();
      await creditDeposits();
      for (const { value } of await storage.kvList(NS, { prefix: 'cbtc:', limit: 500 })) {
        if (!(await storage.kvGet(NS, 'cbtc-paid:' + value.signature))) {
          await withLock('redeem:' + value.signature, () => advanceCbbtc(value.signature)).catch((e) => say(`cbBTC resume ${value.signature}: ${e.message}`));
        }
      }
      const rows = await storage.kvList(NS, { prefix: 'redeem:', limit: 500 });
      for (const { value } of rows) {
        if (!(await storage.kvGet(NS, 'redeem-paid:' + value.signature))) {
          await withLock('redeem:' + value.signature, () => advance(value.signature)).catch((e) => say(`redeem resume ${value.signature}: ${e.message}`));
        }
      }
      last.error = null;
    } catch (e) {
      last.error = e.message;
      say('tick: ' + e.message);
    }
  }

  // supply <= verified vault sats. A deposit minted and later failing re verification (reorg) is out of
  // the verified sats, so the shortfall shows here, with the reorged deposits listed.
  async function invariant() {
    if (!mint) { const saved = await storage.kvGet(NS, 'mint'); if (saved?.mint) mint = saved.mint; }
    const supply = mint ? await sol.supply(mint) : 0n; // no mint yet: nothing was ever minted
    const res = await vault.reserves();
    const verifiedSats = verifiedSatsOf(res);
    const out = { supply, verifiedSats, ok: supply <= verifiedSats };
    if (!out.ok) out.shortfall = supply - verifiedSats;
    const reorged = (res?.reorgs || []).filter((r) => r.credited);
    if (reorged.length) out.reorged = reorged.map((r) => r.id);
    return out;
  }

  // Burns BTC token from the app's own account (fee shares the Ordinal module pays out in native BTC).
  // Idempotent by memo: the same memo never burns twice, across retries and restarts.
  async function burn({ amount, memo } = {}) {
    if (typeof memo !== 'string' || !memo) throw new Error('token: burn needs a memo');
    const a = big(amount);
    if (a <= 0n) throw new Error('token: burn amount must be positive');
    if (!(await isActive())) throw new Error('token: not active');
    await ensureMint();
    return withLock('burn:' + memo, async () => {
      const prior = await storage.kvGet(NS, 'burn:' + memo);
      if (prior) {
        if (big(prior.sats) !== a) throw new Error(`token: burn ${memo} exists with a different amount`);
        return { signature: prior.signature, reused: true };
      }
      const r = await sol.burn({ mint, amount: a, memo });
      await storage.kvSet(NS, 'burn:' + memo, { memo, sats: a, signature: r.signature, time: now() });
      return { signature: r.signature };
    });
  }

  // ---- redeem to cbBTC on Solana: the vault's BTC goes through Relay and lands as cbBTC ----
  //   cbtc:<signature>       -> { id, signature, recipient, sats, from, slot, time }  (insert only, first)
  //   cbtc-burn:<signature>  -> { signature, time }
  //   cbtc-paid:<signature>  -> { txid, sentSats, feeSats, outSats, time }
  const cbbtcMinSats = big(config.cbbtcMinSats ?? 20_000);
  const cbbtcFeeBudget = big(config.cbbtcFeeBudgetSats ?? 6_000); // Bitcoin network fee room, taken from the redeemed sats
  const SOLANA_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  async function psbtFee(hex) {
    try {
      const { Transaction } = await import('@scure/btc-signer');
      const tx = Transaction.fromPSBT(Buffer.from(hex, 'hex'), { allowUnknownOutputs: true, allowUnknownInputs: true });
      let a = 0n, b = 0n;
      for (let i = 0; i < tx.inputsLength; i++) a += BigInt(tx.getInput(i).witnessUtxo.amount);
      for (let i = 0; i < tx.outputsLength; i++) b += BigInt(tx.getOutput(i).amount ?? 0n);
      return a - b;
    } catch { return null; }
  }

  async function validateCbbtc(signature, recipient) {
    if (typeof signature !== 'string' || signature.length < 64 || signature.length > 90) throw new RedeemError('bad_signature', 'Invalid transaction signature');
    if (typeof recipient !== 'string' || !SOLANA_ADDR.test(recipient)) throw new RedeemError('bad_address', 'Invalid Solana wallet');
    const tx = await sol.getParsedTx(signature);
    if (!tx) throw new RedeemError('not_found', 'Transaction not found');
    if (tx.err) throw new RedeemError('tx_failed', 'Transaction failed on chain');
    const ms = tx.memos.filter((m) => typeof m === 'string' && (m.startsWith('redeem:') || m.startsWith('redeem-cbbtc:')));
    if (ms.length !== 1 || ms[0] !== 'redeem-cbbtc:' + recipient) throw new RedeemError('bad_memo', 'Memo must be exactly redeem-cbbtc:<your Solana wallet>');
    const app = sol.address();
    const ins = tx.tokenTransfers.filter((t) => t.mint === mint && t.to === app && t.from && t.from !== app);
    const sats = ins.reduce((a, t) => a + big(t.amount), 0n);
    if (sats <= 0n) throw new RedeemError('no_transfer', 'No BTC token transfer to the redeem account');
    if (sats < cbbtcMinSats) throw new RedeemError('too_small', `Minimum is ${cbbtcMinSats} sats`);
    return { sats, from: ins[0].from, slot: tx.slot };
  }

  async function advanceCbbtc(signature) {
    const rec = await storage.kvGet(NS, 'cbtc:' + signature);
    if (!rec) return null;
    const sats = big(rec.sats);
    if (!(await isActive())) return { ...rec, sats, state: 'received' };
    const send = sats - cbbtcFeeBudget; // what Relay gets; the network fee comes from the rest, any leftover stays in the vault
    let burn = await storage.kvGet(NS, 'cbtc-burn:' + signature);
    let paid = await storage.kvGet(NS, 'cbtc-paid:' + signature);
    if (!burn) {
      // a quote must be possible before anything is burned
      try {
        const q = await relayQuote({ user: vault.reserveAddress(), amount: send, recipient: rec.recipient });
        const f = await psbtFee(q.psbt);
        if (f === null || f > cbbtcFeeBudget) throw new Error('Bitcoin fee ' + f + ' is above ' + cbbtcFeeBudget);
      } catch (e) { say(`cbBTC ${signature} waiting: ${e.message}`); return { ...rec, sats, state: 'received', waiting: 'RELAY' }; }
      const r = await sol.burn({ mint, amount: sats, memo: 'burn-cbbtc:' + signature });
      burn = { signature: r.signature, time: now() };
      await storage.kvSet(NS, 'cbtc-burn:' + signature, burn);
    }
    if (!paid) {
      const id = 'cbtc:' + signature;
      let p;
      try {
        if (await vault.relayPayoutSigned(id)) p = await vault.signRelayPayout({ id }); // rebroadcast the same signed tx
        else {
          // quote with the full fee room, then again with just the fee that quote needs, so the user keeps the rest
          let q = await relayQuote({ user: vault.reserveAddress(), amount: send, recipient: rec.recipient }), out = send;
          const f1 = await psbtFee(q.psbt);
          const tight = sats - f1 - 300n;
          if (f1 !== null && tight > send) {
            const q2 = await relayQuote({ user: vault.reserveAddress(), amount: tight, recipient: rec.recipient }).catch(() => null);
            const f2 = q2 ? await psbtFee(q2.psbt) : null;
            if (q2 && f2 !== null && f2 <= sats - tight) { q = q2; out = tight; }
          }
          p = { ...(await vault.signRelayPayout({ id, psbtHex: q.psbt, outSats: out, maxFeeSats: sats - out })), outSats: q.outSats };
        }
      } catch (e) { say(`cbBTC ${signature} payout waiting: ${e.message}`); return { ...rec, sats, burnSignature: burn.signature, state: 'burned', waiting: 'PAYOUT' }; }
      paid = { txid: p.txid, sentSats: String(p.sentSats), feeSats: String(p.feeSats), outSats: p.outSats != null ? String(p.outSats) : null, time: now() };
      await storage.kvSet(NS, 'cbtc-paid:' + signature, paid);
      last.redeemed += 1;
    }
    return { ...rec, sats, burnSignature: burn.signature, txid: paid.txid, sentSats: big(paid.sentSats), feeSats: big(paid.feeSats), outSats: paid.outSats ? big(paid.outSats) : null, state: 'paid' };
  }

  async function redeemCbbtc({ signature, recipient } = {}) {
    await ensureMint();
    return withLock('redeem:' + signature, async () => {
      if (await storage.kvGet(NS, 'redeem:' + signature)) throw new RedeemError('replay', 'This transaction was already redeemed');
      const existing = await storage.kvGet(NS, 'cbtc:' + signature);
      if (existing) {
        if (existing.recipient !== recipient) throw new RedeemError('replay', 'This transaction was already redeemed');
        return shapeC(await advanceCbbtc(signature));
      }
      const v = await validateCbbtc(signature, recipient);
      const rec = { id: 'cbtc:' + signature, signature, recipient, sats: v.sats, from: v.from, slot: v.slot, time: now() };
      await storage.kvSet(NS, 'cbtc:' + signature, rec);
      return shapeC(await advanceCbbtc(signature));
    });
  }
  const shapeC = (r) => {
    const o = { id: r.id, sats: r.sats, state: r.state, recipient: r.recipient, burnSignature: r.burnSignature ?? null, txid: r.txid ?? null };
    if (r.sentSats != null) o.sentSats = r.sentSats;
    if (r.outSats != null) o.cbbtcSats = r.outSats;
    if (r.waiting) o.waiting = r.waiting;
    return o;
  };

  let timer = null;
  return {
    redeemCbbtc,
    ensureMint,
    creditDeposits,
    redeem,
    validateRedeem,
    invariant,
    burn,
    tick,
    mint: () => mint,
    redeemAddress: () => sol.address(),
    start() {
      if (timer) return;
      const ms = Number(config.tokenTickMs) > 0 ? Number(config.tokenTickMs) : 30_000;
      const run = async () => { await tick(); if (timer) timer = setTimeout(run, ms); };
      timer = setTimeout(run, 0);
    },
    stop() { if (timer) clearTimeout(timer); timer = null; },
    setMinter(m) { minter = m; },
    status() {
      return { mint, minRedeemSats: String(minRedeemSats), credited: last.credited, redeemed: last.redeemed, error: last.error };
    },
  };
}
