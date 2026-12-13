import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as edSign, randomBytes } from 'node:crypto';
import bs58 from 'bs58';
import * as web3 from '@solana/web3.js';
import * as spl from '@solana/spl-token';
import { createMemoryStorage } from '../storage/index.js';
import { createPerps, NS_INTENT, NS_POS, NS_CLOSE, NS_PAID, liqUsdOf, equitySatsOf, MEMO_PROGRAM_ID } from './index.js';
import { createPerpPrice } from './price.js';

const addr = () => web3.Keypair.generate().publicKey.toBase58();

function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const address = bs58.encode(raw);
  return { address, sign: (msg) => edSign(null, Buffer.from(msg, 'utf8'), privateKey) };
}

async function world({ houseSats = 10_000_000n, active = true, prices = { BTC: 100_000, SOL: 200 }, config = {} } = {}) {
  const storage = await createMemoryStorage();
  const HOUSE = addr(), MINT = addr();
  const txs = new Map();
  const sent = [];
  let t = 1_800_000_000_000;
  const now = () => t;
  const p = { ...prices };
  const sol = {
    address: () => HOUSE,
    ready: async () => {},
    connection: { getLatestBlockhash: async () => ({ blockhash: bs58.encode(randomBytes(32)), lastValidBlockHeight: 1000 }) },
    tokenBalance: async () => houseSats,
    transfer: async (a) => {
      const prior = sent.find((x) => x.memo === a.memo);
      if (prior) return { signature: prior.signature, reused: true };
      const signature = 'pay' + sent.length;
      sent.push({ ...a, signature });
      return { signature };
    },
    getParsedTx: async (s) => txs.get(s) || null,
    signaturesFor: async () => [...txs.keys()].map((signature) => ({ signature, err: null })),
  };
  const token = { ensureMint: async () => ({ mint: MINT }) };
  const price = { usd: async () => ({ ...p, at: t }) };
  let isOn = active;
  const perps = createPerps({ storage, sol, token, config, now, isActive: async () => isOn, price, web3, spl });
  // a user's margin transaction as the parsed tx adapter reports it
  const pay = ({ id, user, amount, memo = 'perp:' + id, signer = user, blockTime = Math.floor(t / 1000), err = null, to = HOUSE }) => {
    const sig = bs58.encode(randomBytes(64));
    txs.set(sig, { err, signers: [signer], memos: [memo], blockTime, tokenTransfers: [{ mint: MINT, from: user, to, amount: BigInt(amount) }] });
    return sig;
  };
  return {
    storage, sol, perps, p, sent, HOUSE, MINT, pay, txs,
    advance: (ms) => { t += ms; }, setActive: (v) => { isOn = v; },
  };
}

async function openPos(w, user, opts) {
  const o = await w.perps.open({ user, market: 'SOL', side: 'long', marginSats: 100_000n, leverage: 2, ...opts });
  const sig = w.pay({ id: o.id, user, amount: o.quote.marginSats });
  const pos = await w.perps.confirm({ id: o.id, signature: sig });
  return { o, sig, pos };
}

test('open: records an intent and builds a user signed tx with the margin transfer and memo', async () => {
  const w = await world();
  const user = addr();
  const r = await w.perps.open({ user, market: 'SOL', side: 'long', marginSats: 100_000n, leverage: 3 });
  assert.match(r.id, /^[0-9a-f]{32}$/);
  assert.equal(r.quote.marginSats, '100000');
  assert.equal(r.quote.feeSats, '300'); // 0.1% of 300,000 notional sats
  assert.equal(r.quote.entryUsd, 200);
  assert.equal(r.quote.sizeUsd, 299.1); // 99,700 sats * $100k * 3
  const tx = web3.Transaction.from(Buffer.from(r.tx, 'base64'));
  assert.equal(tx.feePayer.toBase58(), user);
  const memo = tx.instructions.find((i) => i.programId.toBase58() === MEMO_PROGRAM_ID);
  assert.equal(memo.data.toString('utf8'), 'perp:' + r.id);
  const xfer = tx.instructions.find((i) => i.programId.equals(spl.TOKEN_PROGRAM_ID));
  const d = spl.decodeTransferCheckedInstruction(xfer);
  assert.equal(d.data.amount, 100_000n);
  assert.equal(d.data.decimals, 8);
  assert.equal(d.keys.owner.pubkey.toBase58(), user);
  const houseAta = spl.getAssociatedTokenAddressSync(new web3.PublicKey(w.MINT), new web3.PublicKey(w.HOUSE), true);
  assert.ok(d.keys.destination.pubkey.equals(houseAta));
  const intent = await w.storage.kvGet(NS_INTENT, r.id);
  assert.equal(intent.user, user);
  const list = await w.perps.positions(user);
  assert.equal(list.positions[0].status, 'pending');
});

test('open: validation, self, gate and risk cap', async () => {
  const w = await world({ houseSats: 1_000_000n }); // cap 500,000 sats of payout room
  const user = addr();
  const code = async (args) => { try { await w.perps.open({ user, market: 'SOL', side: 'long', marginSats: 10_000n, leverage: 2, ...args }); return 'ok'; } catch (e) { return e.code; } };
  assert.equal(await code({ market: 'ETH' }), 'PERP_BAD_MARKET');
  assert.equal(await code({ side: 'up' }), 'PERP_BAD_SIDE');
  assert.equal(await code({ leverage: 6 }), 'PERP_BAD_LEVERAGE');
  assert.equal(await code({ leverage: 1.5 }), 'PERP_BAD_LEVERAGE');
  assert.equal(await code({ marginSats: 4999n }), 'PERP_TOO_SMALL');
  assert.equal(await code({ user: w.HOUSE }), 'PERP_SELF');
  assert.equal(await code({ user: 'nope' }), 'PERP_BAD_USER');
  assert.equal(await code({ marginSats: 125_001n }), 'PERP_CAP'); // 125,001 * 4 > 500,000
  assert.equal(await code({ marginSats: 100_000n }), 'ok');
  assert.equal(await code({ marginSats: 30_000n }), 'PERP_CAP'); // the live intent holds 400,000
  const m = await w.perps.markets();
  assert.equal(m.maxMarginSats, '25000');
  assert.equal(m.btcUsd, 100000);
  w.setActive(false);
  assert.equal(await code({}), 'PERP_INACTIVE');
  assert.deepEqual(await w.perps.tick(), { state: 'idle' });
});

test('confirm: only a matching on chain transfer opens; signatures are single use', async () => {
  const w = await world();
  const user = addr(), other = addr();
  const o = await w.perps.open({ user, market: 'BTC', side: 'long', marginSats: 50_000n, leverage: 1 });
  const tryC = async (signature) => { try { await w.perps.confirm({ id: o.id, signature }); return 'ok'; } catch (e) { return e.code; } };
  assert.equal(await tryC(w.pay({ id: o.id, user, amount: 49_999n })), 'PERP_BAD_TX');
  assert.equal(await tryC(w.pay({ id: o.id, user, amount: 50_000n, memo: 'perp:' + 'f'.repeat(32) })), 'PERP_BAD_TX');
  assert.equal(await tryC(w.pay({ id: o.id, user, amount: 50_000n, signer: other })), 'PERP_BAD_TX');
  assert.equal(await tryC(w.pay({ id: o.id, user, amount: 50_000n, to: other })), 'PERP_BAD_TX');
  assert.equal(await tryC(w.pay({ id: o.id, user, amount: 50_000n, err: { x: 1 } })), 'PERP_BAD_TX');
  assert.equal(await tryC('missing'), 'PERP_PENDING');
  const good = w.pay({ id: o.id, user, amount: 50_000n });
  const pos = await w.perps.confirm({ id: o.id, signature: good });
  assert.equal(pos.status, 'open');
  assert.equal(pos.openSig, good);
  // idempotent
  assert.equal((await w.perps.confirm({ id: o.id, signature: good })).status, 'open');
  // the same signature can not back a second position
  const o2 = await w.perps.open({ user, market: 'BTC', side: 'long', marginSats: 50_000n, leverage: 1 });
  try { await w.perps.confirm({ id: o2.id, signature: good }); assert.fail('reused'); } catch (e) { assert.equal(e.code, 'PERP_USED'); }
  assert.equal((await w.perps.status()).open, 1);
});

test('confirm: a transaction landing after the quote expired is refunded once', async () => {
  const w = await world();
  const user = addr();
  const o = await w.perps.open({ user, market: 'SOL', side: 'short', marginSats: 20_000n, leverage: 2 });
  w.advance(60_000);
  const sig = w.pay({ id: o.id, user, amount: 20_000n });
  const r = await w.perps.confirm({ id: o.id, signature: sig });
  assert.equal(r.status, 'refunded');
  assert.equal(r.refundSats, '20000');
  assert.equal(w.sent.length, 1);
  assert.deepEqual([w.sent[0].to, w.sent[0].amount, w.sent[0].memo], [user, 20_000n, 'perp:refund:' + o.id]);
  await w.perps.confirm({ id: o.id, signature: sig });
  await w.perps.tick();
  assert.equal(w.sent.length, 1);
});

test('pnl: long and short on SOL and BTC markets', async () => {
  const w = await world();
  const user = addr();
  const solLong = (await openPos(w, user, { market: 'SOL', side: 'long', leverage: 2 })).pos;
  const solShort = (await openPos(w, user, { market: 'SOL', side: 'short', leverage: 2 })).pos;
  const btcLong = (await openPos(w, user, { market: 'BTC', side: 'long', leverage: 2 })).pos;
  const btcShort = (await openPos(w, user, { market: 'BTC', side: 'short', leverage: 2 })).pos;
  // margin after fee: 100,000 - 200 = 99,800
  w.p.SOL = 220; // +10%
  let v = Object.fromEntries((await w.perps.positions(user)).positions.map((x) => [x.id, x]));
  assert.equal(v[solLong.id].pnlSats, '19960');   // +20% of 99,800
  assert.equal(v[solShort.id].pnlSats, '-19960');
  assert.equal(v[solLong.id].markUsd, 220);
  assert.equal(v[btcLong.id].pnlSats, '0');
  w.p.SOL = 200; w.p.BTC = 110_000; // BTC +10%
  v = Object.fromEntries((await w.perps.positions(user)).positions.map((x) => [x.id, x]));
  // long: pnl $19,960*... in sats at the new BTC price: 99,800 * 2 * 0.1 * 100k / 110k
  assert.equal(v[btcLong.id].pnlSats, String(Math.round(19_960 * 100_000 / 110_000)));
  assert.equal(v[btcShort.id].pnlSats, String(-Math.round(19_960 * 100_000 / 110_000)));
  // SOL position pnl is measured in sats, so a BTC move leaves a flat SOL position flat
  assert.equal(v[solLong.id].pnlSats, '0');
  const st = await w.perps.status();
  assert.deepEqual([st.open, st.longs, st.shorts], [4, 2, 2]);
});

test('liquidation at maintenance, liq price is where equity hits 10%', async () => {
  const w = await world();
  const user = addr();
  const { pos } = await openPos(w, user, { market: 'SOL', side: 'long', leverage: 5 });
  assert.equal(pos.liqUsd, 164); // 200 * (1 - 0.9/5)
  const sp = { market: 'BTC', side: 'short', entryUsd: 100_000, leverage: 2 };
  const liq = liqUsdOf(sp, 1000);
  const ip = { ...sp, marginSats: '100000', feeSats: '0', sizeUsd: 200 };
  assert.ok(Math.abs(Number(equitySatsOf(ip, liq, liq)) - 10_000) <= 1);
  w.p.SOL = 165;
  assert.equal((await w.perps.tick()).liquidated, 0);
  w.p.SOL = 163.9;
  assert.equal((await w.perps.tick()).liquidated, 1);
  const v = (await w.perps.positions(user)).positions[0];
  assert.equal(v.status, 'liquidated');
  assert.equal(v.payoutSats, '0');
  assert.equal(w.sent.length, 0);
  assert.equal((await w.perps.tick()).liquidated, 0);
  assert.equal((await w.perps.status()).open, 0);
});

test('close: valid wallet signature pays equity minus fee, once; bad signature refused', async () => {
  const w = await world();
  const u = wallet();
  const { pos } = await openPos(w, u.address, { market: 'SOL', side: 'long', leverage: 2 });
  w.p.SOL = 210; // +5% -> +10% of 99,800 = 9,980
  const bad = wallet().sign('merkle-perp-close:' + pos.id);
  await assert.rejects(w.perps.close({ id: pos.id, signature: bs58.encode(bad) }), (e) => e.code === 'PERP_BAD_SIG');
  await assert.rejects(w.perps.close({ id: pos.id, signature: bs58.encode(u.sign('merkle-perp-close:x')) }), (e) => e.code === 'PERP_BAD_SIG');
  const sig = u.sign('merkle-perp-close:' + pos.id);
  const r = await w.perps.close({ id: pos.id, signature: bs58.encode(sig) });
  // equity 109,780; close fee 0.1% of notional at the mark: 199,600 * 1.05 * 0.001 = 209.58 -> 210
  assert.equal(r.status, 'closed');
  assert.equal(r.equitySats, '109780');
  assert.equal(r.payoutSats, '109570');
  assert.equal(r.payoutSig, 'pay0');
  assert.deepEqual([w.sent[0].to, w.sent[0].amount, w.sent[0].memo, w.sent[0].mint], [u.address, 109_570n, 'perp:close:' + pos.id, w.MINT]);
  // base64 and number array forms, second close pays nothing new
  w.p.SOL = 300;
  const again = await w.perps.close({ id: pos.id, signature: Array.from(sig) });
  assert.equal(again.payoutSats, '109570');
  await w.perps.close({ id: pos.id, signature: Buffer.from(sig).toString('base64') });
  assert.equal(w.sent.length, 1);
  await assert.rejects(w.perps.close({ id: 'f'.repeat(32), signature: bs58.encode(sig) }), (e) => e.code === 'PERP_NOT_FOUND');
});

test('close: payout capped at 5x margin; crash after the close record is paid by tick', async () => {
  const w = await world();
  const u = wallet();
  const { pos } = await openPos(w, u.address, { market: 'SOL', side: 'long', leverage: 5 });
  w.p.SOL = 400; // +100% * 5x
  const orig = w.sol.transfer;
  w.sol.transfer = async () => { throw new Error('rpc down'); };
  await assert.rejects(w.perps.close({ id: pos.id, signature: bs58.encode(u.sign('merkle-perp-close:' + pos.id)) }));
  assert.ok(await w.storage.kvGet(NS_CLOSE, pos.id));
  assert.equal(await w.storage.kvGet(NS_PAID, pos.id), null);
  w.sol.transfer = orig;
  await w.perps.tick();
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].amount, 500_000n);
  await w.perps.tick();
  assert.equal(w.sent.length, 1);
  const v = (await w.perps.positions(u.address)).positions[0];
  assert.equal(v.payoutSats, '500000');
  assert.equal(v.payoutSig, 'pay0');
});

test('tick auto confirms a pending intent from the house token account history', async () => {
  const w = await world();
  const user = addr();
  const o = await w.perps.open({ user, market: 'SOL', side: 'long', marginSats: 10_000n, leverage: 1 });
  w.pay({ id: o.id, user, amount: 10_000n });
  const r = await w.perps.tick();
  assert.equal(r.confirmed, 1);
  assert.equal((await w.storage.kvGet(NS_POS, o.id)).status, 'open');
});

test('price: median per asset, refuses on spread or too few sources', async () => {
  const src = (name, BTC, SOL) => ({ name, usd: async () => ({ BTC, SOL }) });
  const ok = createPerpPrice({ sources: [src('a', 100_000, 200), src('b', 100_500, 201), src('c', 100_200, 199)] });
  const r = await ok.usd();
  assert.equal(r.BTC, 100_200);
  assert.equal(r.SOL, 200);
  const wide = createPerpPrice({ sources: [src('a', 100_000, 200), src('b', 100_000, 210)] });
  await assert.rejects(wide.usd(), (e) => e.code === 'PERP_PRICE');
  const few = createPerpPrice({ sources: [src('a', 100_000, 200), { name: 'x', usd: async () => { throw new Error('down'); } }] });
  await assert.rejects(few.usd(), (e) => e.code === 'PERP_PRICE');
});

test('api: perps routes', async () => {
  const { createApi } = await import('../api/index.js');
  const http = await import('node:http');
  const w = await world();
  const app = createApi({ isActive: async () => true, perps: w.perps, health: async () => ({}) });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  try {
    const m = await call('GET', '/api/perps/markets');
    assert.equal(m.status, 200);
    assert.deepEqual(m.body.markets.map((x) => x.market), ['BTC', 'SOL']);
    const u = wallet();
    assert.equal((await call('POST', '/api/perps/open', { user: u.address, market: 'SOL', side: 'long', marginSats: '100', leverage: 2 })).body.error, 'The smallest position is 5,000 sats of margin');
    assert.equal((await call('POST', '/api/perps/open', { user: u.address, market: 'SOL', side: 'long', marginSats: '10000', leverage: 9 })).body.error, 'Leverage is 1x to 5x');
    const o = await call('POST', '/api/perps/open', { user: u.address, market: 'SOL', side: 'long', marginSats: '10000', leverage: 2 });
    assert.equal(o.status, 200);
    assert.equal(typeof o.body.tx, 'string');
    const sig = w.pay({ id: o.body.id, user: u.address, amount: 10_000n });
    const c = await call('POST', '/api/perps/confirm', { id: o.body.id, signature: sig });
    assert.equal(c.body.status, 'open');
    const list = await call('GET', '/api/perps/positions/' + u.address);
    assert.equal(list.body.positions[0].equitySats, '9980');
    const cl = await call('POST', '/api/perps/close', { id: o.body.id, signature: bs58.encode(u.sign('merkle-perp-close:' + o.body.id)) });
    assert.equal(cl.body.status, 'closed');
  } finally { server.close(); }
});

test('open: a wallet without the margin in BTC is told before it signs anything', async () => {
  const w = await world();
  const poor = addr(), rich = addr();
  w.sol.tokenBalance = async ({ owner }) => (owner === w.HOUSE ? 10_000_000n : owner === rich ? 50_000n : 4_000n);
  const code = async (user, marginSats) => { try { await w.perps.open({ user, market: 'BTC', side: 'long', marginSats, leverage: 2 }); return 'ok'; } catch (e) { return e.code; } };
  assert.equal(await code(poor, 10_000n), 'PERP_NO_BTC');
  assert.equal(await code(rich, 50_001n), 'PERP_NO_BTC');
  assert.equal(await code(rich, 50_000n), 'ok');
  // a balance read that fails leaves the decision to the chain
  w.sol.tokenBalance = async ({ owner }) => { if (owner !== w.HOUSE) throw new Error('rpc down'); return 10_000_000n; };
  assert.equal(await code(poor, 10_000n), 'ok');
});
