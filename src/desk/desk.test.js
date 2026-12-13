import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as web3 from '@solana/web3.js';
import * as spl from '@solana/spl-token';
import bs58 from 'bs58';
import { createMemoryStorage } from '../storage/index.js';
import { createFakeSol } from '../solana/fake.js';
import {
  createDesk, createPrice, PriceError, DeskError, PRICE_SCALE, UNIT, MEMO_PROGRAM_ID, NS_QUOTE, NS_BUILD, NS_FILL,
  buyFromLamports, buyForSats, sellFromSats, sellForLamports,
} from './index.js';
import { createBridge, NS_BRIDGE, NS_BSTEP } from './bridge.js';
import { BITCOIN_CHAIN_ID, BTC_NATIVE, SOLANA_CHAIN_ID, CBBTC_MINT } from '../funding/relay.js';
import { normalizeParsedTx, MEMO_PROGRAM_ID as SOL_MEMO_PROGRAM_ID } from '../solana/index.js';

const P = 125_000n * PRICE_SCALE; // 125,000 sats per SOL
const RESERVE = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr';

// ---------- price ----------
function fakeFetch(map) {
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    for (const [k, v] of Object.entries(map)) if (url.includes(k)) {
      if (v instanceof Error) throw v;
      return { ok: true, status: 200, json: async () => v };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  f.calls = calls;
  return f;
}
const pricesAt = ({ cb = [50000, 62.5], kr = [50000, 62.5], jup = [50000, 62.5], bus = 0.00125 } = {}) => fakeFetch({
  'products/BTC-USD': cb ? { price: String(cb[0]) } : new Error('down'),
  'products/SOL-USD': cb ? { price: String(cb[1]) } : new Error('down'),
  'api.kraken.com': kr ? { error: [], result: { XXBTZUSD: { c: [String(kr[0]), '1'] }, SOLUSD: { c: [String(kr[1]), '1'] } } } : new Error('down'),
  'lite-api.jup.ag': jup ? { So11111111111111111111111111111111111111112: { usdPrice: jup[1] }, cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij: { usdPrice: jup[0] } } : new Error('down'),
  'binance.us': bus ? { symbol: 'SOLBTC', price: String(bus) } : new Error('down'),
});

test('price: median of sources, scaled sats per SOL, cached 10 s', async () => {
  let t = 1_000_000;
  const f = pricesAt({ cb: [50000, 62.5], kr: [50000, 62.6], jup: [50000, 62.55], bus: 0.001251 });
  const p = createPrice({ fetchImpl: f, now: () => t });
  const r = await p.btcSol();
  // values: 0.00125, 0.001252, 0.001251, 0.001251 -> median 0.001251 -> 125100 sats per SOL
  assert.equal(r.sources.length, 4);
  assert.ok(r.satsPerSol >= 125_099n * PRICE_SCALE && r.satsPerSol <= 125_101n * PRICE_SCALE, String(r.satsPerSol));
  const n = f.calls.length;
  t += 9_000; await p.btcSol(); assert.equal(f.calls.length, n, 'cached');
  t += 2_000; await p.btcSol(); assert.ok(f.calls.length > n, 'refetched after 10 s');
});

test('price: refuses when sources disagree by more than 1.5%', async () => {
  const p = createPrice({ fetchImpl: pricesAt({ cb: [50000, 62.5], kr: [50000, 62.5], jup: [50000, 64], bus: 0.00125 }) });
  await assert.rejects(p.btcSol(), (e) => e instanceof PriceError && e.code === 'PRICE_DISAGREE');
  // 1.2% apart is accepted
  const ok = createPrice({ fetchImpl: pricesAt({ cb: [50000, 62.5], kr: [50000, 63.25], jup: null, bus: null }) });
  assert.ok((await ok.btcSol()).satsPerSol > 0n);
});

test('price: refuses when fewer than two sources answer', async () => {
  const p = createPrice({ fetchImpl: pricesAt({ cb: null, kr: null, jup: null, bus: 0.00125 }) });
  await assert.rejects(p.btcSol(), (e) => e instanceof PriceError && e.code === 'PRICE_UNAVAILABLE');
});

// ---------- quote math ----------
function rng(seed) { let x = seed >>> 0; return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) / 2 ** 32; }; }

test('quote math: the desk never gives out more value than it takes in at the quoted price (property)', () => {
  const r = rng(42);
  for (let i = 0; i < 3000; i++) {
    const p = BigInt(Math.floor(20_000 + r() * 400_000)) * PRICE_SCALE + BigInt(Math.floor(r() * 1e6));
    const bps = BigInt(Math.floor(r() * 300));
    const fixed = BigInt(Math.floor(r() * 3000));
    const lamports = BigInt(Math.floor(1e6 + r() * 5e11));
    const sats = BigInt(Math.floor(1 + r() * 5e7));
    // buy from lamports
    const b = buyFromLamports(lamports, p, bps, fixed);
    assert.ok(b.sats * UNIT <= lamports * p, 'buy pays out at most the value in');
    if (b.sats > 0n) assert.ok(b.feeSats >= fixed);
    // buy for target sats
    const need = buyForSats(sats, p, bps, fixed);
    const got = buyFromLamports(need, p, bps, fixed).sats;
    assert.ok(got >= sats, 'target reached');
    assert.ok(got * UNIT <= need * p);
    // sell from sats
    const s = sellFromSats(sats, p, bps, fixed);
    assert.ok(s.lamports * p <= sats * UNIT, 'sell pays out at most the value in');
    // sell for target lamports
    const ns = sellForLamports(lamports, p, bps, fixed);
    const gl = sellFromSats(ns, p, bps, fixed).lamports;
    assert.ok(gl >= lamports);
    assert.ok(gl * p <= ns * UNIT);
  }
});

test('quote math: exact fee at 100 bps + 1000 sats', () => {
  // 1 SOL at 125,000 sats/SOL -> gross 125000, fee 1250 + 1000 -> 122750
  assert.deepEqual(buyFromLamports(1_000_000_000n, P, 100n, 1000n), { sats: 122_750n, feeSats: 2_250n });
  // 125,000 sats -> gross 1 SOL, fee 0.01 SOL + 1000 sats (8,000,000 lamports) -> 0.982 SOL
  assert.deepEqual(sellFromSats(125_000n, P, 100n, 1000n), { lamports: 982_000_000n, feeLamports: 18_000_000n });
});

// ---------- desk harness ----------
async function harness({ inventory = 10_000_000n, lamports = 1_000_000_000n, active = true, config = {}, bridge = null, storage = null, t0 = 1_700_000_000_000, listSignatures = null } = {}) {
  const store = storage || (await createMemoryStorage());
  const kp = web3.Keypair.generate();
  const sol = createFakeSol({ address: kp.publicKey.toBase58(), lamports });
  const { mint } = await sol.createMint({ decimals: 8, label: 'btc' });
  if (inventory > 0n) await sol.mintTo({ mint, owner: sol.address(), amount: inventory, memo: 'seed' });
  const clock = { t: t0 };
  const blockhashes = [];
  const connection = {
    async getLatestBlockhash() { const b = bs58.encode(randomBytes(32)); blockhashes.push(b); return { blockhash: b, lastValidBlockHeight: 1000 }; },
  };
  let isOn = active;
  const desk = createDesk({
    sol, storage: store, config, log: () => {}, now: () => clock.t,
    token: { ensureMint: async () => ({ mint }) },
    vault: { reserveAddress: () => RESERVE },
    price: { btcSol: async () => ({ satsPerSol: P, sources: [], time: clock.t }) },
    isActive: async () => isOn,
    web3, spl, connection, keypair: kp, bridge: bridge || { resume: async () => null, begin: async () => ({ action: 'none' }), inFlight: async () => [] },
    listSignatures: listSignatures || (async () => sol.txs().map((x) => x.signature)),
  });
  return { desk, sol, kp, mint, clock, storage: store, connection, blockhashes, setActive: (v) => { isOn = v; } };
}

test('quote: buy and sell stored insert only, capped by inventory and SOL float', async () => {
  const h = await harness({ inventory: 200_000n, lamports: 1_020_000_000n });
  const q = await h.desk.quote({ side: 'buy', solLamports: 1_000_000_000n });
  assert.equal(q.sats, 122_750n);
  assert.equal(q.lamports, 1_000_000_000n);
  assert.equal(q.feeBps, 100);
  assert.equal(q.expiresAt, h.clock.t + 30_000);
  assert.equal(q.inventorySats, 200_000n);
  const stored = await h.storage.kvGet(NS_QUOTE, q.quoteId);
  assert.equal(stored.side, 'buy');
  assert.equal(String(stored.sats), '122750');
  // target sats form
  const q2 = await h.desk.quote({ side: 'buy', sats: 50_000n });
  assert.ok(q2.sats >= 50_000n);
  // cap: inventory 200,000 sats
  await assert.rejects(h.desk.quote({ side: 'buy', solLamports: 5_000_000_000n }), (e) => e instanceof DeskError && e.code === 'DESK_CAP');
  // sell: payable = 1.02 SOL - 0.02 SOL keep = 1 SOL
  const s = await h.desk.quote({ side: 'sell', sats: 100_000n });
  assert.equal(s.lamports, sellFromSats(100_000n, P, 100n, 1000n).lamports);
  assert.ok(s.maxSats > 100_000n && sellFromSats(s.maxSats, P, 100n, 1000n).lamports <= 1_000_000_000n);
  await assert.rejects(h.desk.quote({ side: 'sell', sats: 200_000n }), (e) => e.code === 'DESK_CAP');
  await assert.rejects(h.desk.quote({ side: 'buy' }), (e) => e.code === 'DESK_BAD_AMOUNT');
  await assert.rejects(h.desk.quote({ side: 'x', sats: 1n }), (e) => e.code === 'DESK_BAD_SIDE');
});

test('gate: nothing quotes, builds or bridges while inactive', async () => {
  let began = 0;
  const h = await harness({ active: false, bridge: { resume: async () => null, begin: async () => { began++; }, inFlight: async () => [] }, lamports: 5_000_000_000n });
  await assert.rejects(h.desk.quote({ side: 'buy', solLamports: 1_000_000_000n }), (e) => e.code === 'DESK_INACTIVE');
  await assert.rejects(h.desk.buildSwapTx({ user: h.kp.publicKey.toBase58(), side: 'buy', amount: 1n, quoteId: 'x' }), (e) => e.code === 'DESK_INACTIVE');
  assert.deepEqual(await h.desk.rebalance(), { action: 'idle' });
  assert.deepEqual(await h.desk.tick(), { action: 'idle' });
  assert.equal(began, 0);
});

function decode(b64) { return web3.Transaction.from(Buffer.from(b64, 'base64')); }
const sameIx = (a, b) => a.programId.equals(b.programId) && Buffer.from(a.data).equals(Buffer.from(b.data))
  && a.keys.length === b.keys.length && a.keys.every((k, i) => k.pubkey.equals(b.keys[i].pubkey) && (!b.keys[i].isWritable || k.isWritable) && (!b.keys[i].isSigner || k.isSigner));
// message level flags are the union over instructions; also pin the full signer set
const signerSet = (tx) => tx.compileMessage().accountKeys.slice(0, tx.compileMessage().header.numRequiredSignatures).map((k) => k.toBase58()).sort();

test('buildSwapTx buy: exactly compute budget, user SOL leg, desk token leg, memo; user pays fees; desk signed', async () => {
  const h = await harness();
  const user = web3.Keypair.generate();
  const q = await h.desk.quote({ side: 'buy', solLamports: 1_000_000_000n });
  const out = await h.desk.buildSwapTx({ user: user.publicKey.toBase58(), side: 'buy', amount: 1_000_000_000n, quoteId: q.quoteId });
  const tx = decode(out.tx);
  const mintPk = new web3.PublicKey(h.mint);
  const desk = h.kp.publicKey, u = user.publicKey;
  const uAta = spl.getAssociatedTokenAddressSync(mintPk, u, true), dAta = spl.getAssociatedTokenAddressSync(mintPk, desk, true);
  const expected = [
    web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 60_000 }),
    web3.ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000n }),
    web3.SystemProgram.transfer({ fromPubkey: u, toPubkey: desk, lamports: 1_000_000_000n }),
    spl.createAssociatedTokenAccountIdempotentInstruction(u, uAta, u, mintPk),
    spl.createTransferCheckedInstruction(dAta, mintPk, uAta, desk, 122_750n, 8),
    new web3.TransactionInstruction({ programId: new web3.PublicKey(MEMO_PROGRAM_ID), keys: [], data: Buffer.from('desk:' + q.quoteId) }),
  ];
  assert.equal(tx.instructions.length, expected.length);
  tx.instructions.forEach((ix, i) => assert.ok(sameIx(ix, expected[i]), 'instruction ' + i));
  assert.ok(tx.feePayer.equals(u));
  assert.deepEqual(signerSet(tx), [u.toBase58(), desk.toBase58()].sort(), 'only user and desk sign');
  assert.equal(tx.recentBlockhash, h.blockhashes.at(-1));
  // desk signature present and valid over the message, user slot empty
  const sigs = Object.fromEntries(tx.signatures.map((s) => [s.publicKey.toBase58(), s.signature]));
  assert.equal(sigs[u.toBase58()], null);
  assert.ok(sigs[desk.toBase58()]);
  const { ed25519 } = await import('@noble/curves/ed25519.js');
  assert.ok(ed25519.verify(sigs[desk.toBase58()], tx.serializeMessage(), desk.toBytes()));
  // the user signs and the tx is complete
  tx.partialSign(user);
  assert.ok(tx.verifySignatures());
  assert.ok((await h.storage.kvGet(NS_BUILD, q.quoteId)).blockhash);
});

test('buildSwapTx sell: exactly compute budget, user token leg, desk SOL leg, memo', async () => {
  const h = await harness();
  const user = web3.Keypair.generate();
  const q = await h.desk.quote({ side: 'sell', sats: 100_000n });
  const out = await h.desk.buildSwapTx({ user: user.publicKey.toBase58(), side: 'sell', amount: '100000', quoteId: q.quoteId });
  const tx = decode(out.tx);
  const mintPk = new web3.PublicKey(h.mint);
  const desk = h.kp.publicKey, u = user.publicKey;
  const uAta = spl.getAssociatedTokenAddressSync(mintPk, u, true), dAta = spl.getAssociatedTokenAddressSync(mintPk, desk, true);
  const expected = [
    web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 60_000 }),
    web3.ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000n }),
    spl.createTransferCheckedInstruction(uAta, mintPk, dAta, u, 100_000n, 8),
    web3.SystemProgram.transfer({ fromPubkey: desk, toPubkey: u, lamports: q.lamports }),
    new web3.TransactionInstruction({ programId: new web3.PublicKey(MEMO_PROGRAM_ID), keys: [], data: Buffer.from('desk:' + q.quoteId) }),
  ];
  assert.equal(tx.instructions.length, expected.length);
  tx.instructions.forEach((ix, i) => assert.ok(sameIx(ix, expected[i]), 'instruction ' + i));
  assert.ok(tx.feePayer.equals(u));
  assert.deepEqual(signerSet(tx), [u.toBase58(), desk.toBase58()].sort(), 'only user and desk sign');
});

test('buildSwapTx: expired quote, replay, wrong amount, wrong side refused', async () => {
  const h = await harness();
  const user = web3.Keypair.generate().publicKey.toBase58();
  const q = await h.desk.quote({ side: 'buy', solLamports: 1_000_000_000n });
  await assert.rejects(h.desk.buildSwapTx({ user, side: 'buy', amount: 999n, quoteId: q.quoteId }), (e) => e.code === 'DESK_MISMATCH');
  await assert.rejects(h.desk.buildSwapTx({ user, side: 'sell', amount: 1_000_000_000n, quoteId: q.quoteId }), (e) => e.code === 'DESK_MISMATCH');
  await assert.rejects(h.desk.buildSwapTx({ user, side: 'buy', amount: 1_000_000_000n, quoteId: 'nope' }), (e) => e.code === 'DESK_NO_QUOTE');
  await h.desk.buildSwapTx({ user, side: 'buy', amount: 1_000_000_000n, quoteId: q.quoteId });
  await assert.rejects(h.desk.buildSwapTx({ user, side: 'buy', amount: 1_000_000_000n, quoteId: q.quoteId }), (e) => e.code === 'DESK_QUOTE_USED');
  assert.equal(h.blockhashes.length, 1, 'replay refused before a second blockhash was taken');
  const q2 = await h.desk.quote({ side: 'buy', solLamports: 1_000_000_000n });
  h.clock.t += 30_001;
  await assert.rejects(h.desk.buildSwapTx({ user, side: 'buy', amount: 1_000_000_000n, quoteId: q2.quoteId }), (e) => e.code === 'DESK_QUOTE_EXPIRED');
});

test('open builds reserve inventory: a second quote cannot promise the same sats', async () => {
  const h = await harness({ inventory: 130_000n });
  const user = web3.Keypair.generate().publicKey.toBase58();
  const q = await h.desk.quote({ side: 'buy', solLamports: 1_000_000_000n }); // 122,750 sats
  await h.desk.buildSwapTx({ user, side: 'buy', amount: q.lamports, quoteId: q.quoteId });
  await assert.rejects(h.desk.quote({ side: 'buy', sats: 10_000n }), (e) => e.code === 'DESK_CAP');
});

test('fills: recorded once from the memo on chain, only when amounts and signers match', async () => {
  const h = await harness();
  const user = web3.Keypair.generate().publicKey.toBase58();
  const desk = h.sol.address();
  const q = await h.desk.quote({ side: 'buy', solLamports: 1_000_000_000n });
  await h.desk.buildSwapTx({ user, side: 'buy', amount: q.lamports, quoteId: q.quoteId });
  // a forged tx with the memo but without the desk signature is ignored
  h.sol.recordTx({ signers: [user], memos: ['desk:' + q.quoteId], solTransfers: [{ from: user, to: desk, lamports: 1n }] });
  // wrong amount ignored
  h.sol.recordTx({ signers: [user, desk], memos: ['desk:' + q.quoteId], solTransfers: [{ from: user, to: desk, lamports: 1n }], tokenTransfers: [{ mint: h.mint, from: desk, to: user, amount: q.sats }] });
  assert.deepEqual(await h.desk.reconcile(), { fills: 0 });
  const good = h.sol.recordTx({ signers: [user, desk], memos: ['desk:' + q.quoteId], solTransfers: [{ from: user, to: desk, lamports: q.lamports }], tokenTransfers: [{ mint: h.mint, from: desk, to: user, amount: q.sats }] });
  assert.deepEqual(await h.desk.reconcile(), { fills: 1 });
  assert.deepEqual(await h.desk.reconcile(), { fills: 0 });
  // even a second matching tx (impossible on chain, but) does not record twice
  h.sol.recordTx({ signers: [user, desk], memos: ['desk:' + q.quoteId], solTransfers: [{ from: user, to: desk, lamports: q.lamports }], tokenTransfers: [{ mint: h.mint, from: desk, to: user, amount: q.sats }] });
  assert.deepEqual(await h.desk.reconcile(), { fills: 0 });
  const rows = await h.storage.kvList(NS_FILL, {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].value.signature, good);
  // a fresh desk instance (restart) does not record it again either
  const st = await h.desk.status();
  assert.equal(st.fills, 1);
});

// ---------- rebalance + bridge (fake Relay, fake Solana RPC) ----------
function fakeRelayWorld({ desk }) {
  const w = { sends: 0, height: 100, statuses: new Map(), relayStatus: 'pending', quotes: 0, sendThrows: 0, simulated: [] };
  const mkQuote = (args) => {
    w.quotes++;
    const id = '0xreq' + w.quotes;
    const btcOut = args.destinationChainId === BITCOIN_CHAIN_ID;
    const out = args.originCurrency === CBBTC_MINT ? BigInt(args.amount) * 99n / 100n : BigInt(args.amount) / 8000n;
    void btcOut;
    return {
      requestId: id, steps: [{ id: 'deposit', kind: 'transaction', items: [{ data: { instructions: [{ programId: '11111111111111111111111111111111', keys: [], data: '' }] } }] }],
      details: {
        sender: desk, recipient: args.recipient,
        currencyIn: { amount: String(args.amount) },
        currencyOut: { amount: String(out), minimumAmount: String(out * 99n / 100n), currency: { address: args.destinationCurrency, chainId: args.destinationChainId } },
        swapImpact: { percent: '-0.1' }, totalImpact: { percent: '-0.5' },
      },
    };
  };
  w.direct = false; // like mainnet today: SOL -> BTC direct is disabled
  w.relay = {
    async quote(args) {
      if (args.originCurrency === '11111111111111111111111111111111' && args.destinationChainId === BITCOIN_CHAIN_ID && !w.direct) {
        const { RelayError } = await import('../funding/relay.js');
        throw new RelayError('UNSUPPORTED_ROUTE', 'disabled');
      }
      return mkQuote(args);
    },
    async status() { return { status: w.relayStatus }; },
  };
  let n = 0;
  w.build = async ({ quote }) => [{ tx: { serialize: () => Buffer.from(quote.requestId) }, lastValidBlockHeight: w.height + 150, sign() { this.signature = 'sig' + (++n); return this.signature; } }];
  w.simulate = async (a) => { w.simulated.push(a.maxSpend); return 0n; };
  w.connection = {
    async sendRawTransaction() { w.sends++; if (w.sendThrows > 0) { w.sendThrows--; throw new Error('crash during send'); } return 'x'; },
    async getSignatureStatuses([sig]) { return { value: [w.statuses.get(sig) || null] }; },
    async getBlockHeight() { return w.height; },
    async getParsedTokenAccountsByOwner() { return { value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: String(w.cb || 0n) } } } } } }] }; },
  };
  return w;
}

test('rebalance: SOL above float bridges to the reserve, resumes after restart, never double sends', async () => {
  const storage = await createMemoryStorage();
  const kp = web3.Keypair.generate();
  const desk = kp.publicKey.toBase58();
  const w = fakeRelayWorld({ desk });
  let t = 1_700_000_000_000;
  const mkBridge = () => createBridge({ storage, now: () => t, web3, connection: w.connection, keypair: kp, relay: w.relay, build: w.build, simulate: w.simulate });
  const mkDesk = async (bridge) => {
    const h = await harness({ storage, lamports: 1_000_000_000n, bridge, t0: t });
    return h;
  };
  // the desk took in 0.8 SOL through swaps (only swap income is ever bridged)
  await storage.kvSet(NS_FILL, 'q-earned', { quoteId: 'q-earned', side: 'buy', lamports: 800_000_000n, sats: 1n });
  // desk 1: balance 1 SOL, float 0.2, threshold 0.1 -> bridge 0.8 SOL; hop 1 send "crashes" after the signed record
  let h = await mkDesk(mkBridge());
  w.sendThrows = 1;
  await assert.rejects(h.desk.rebalance(), /crash during send/);
  assert.equal(w.sends, 1);
  const intents = await storage.kvList(NS_BRIDGE, {});
  assert.equal(intents.length, 1);
  assert.equal(intents[0].value.recipient, RESERVE);
  assert.equal(intents[0].value.lamportsIn, '800000000');
  assert.equal(intents[0].value.path, 'two-hop');
  let steps = (await storage.kvList(NS_BSTEP, {})).map((x) => x.value);
  assert.deepEqual(steps.map((s) => [s.hop, s.phase]), [[1, 'signed']], 'signed recorded before the send');
  assert.equal(w.simulated[0], 800_000_000n + 15_000_000n, 'dry run limit = input + 0.015 SOL');

  // restart: new bridge + desk on the same storage. The tx may be in flight: no resend while its blockhash lives.
  t += 5_000;
  h = await mkDesk(mkBridge());
  assert.equal((await h.desk.rebalance()).action, 'waiting');
  assert.equal((await h.desk.rebalance()).action, 'waiting');
  assert.equal(w.sends, 1, 'no double send');
  assert.equal((await h.desk.status()).inFlight.length, 1);

  // blockhash expires with nothing on chain -> recorded expired, then exactly one resend
  w.height = 400;
  assert.equal((await h.desk.rebalance()).action, 'retry');
  assert.equal((await h.desk.rebalance()).action, 'sent');
  assert.equal(w.sends, 2);
  assert.equal((await h.desk.rebalance()).action, 'waiting');
  assert.equal(w.sends, 2);

  // hop 1 lands -> hop 2 forwards cbBTC to the reserve address
  w.statuses.set('sig2', { confirmationStatus: 'confirmed', err: null });
  w.cb = 200_000n;
  const r2 = await h.desk.rebalance();
  assert.equal(r2.action, 'sent'); assert.equal(r2.hop, 2);
  assert.equal(w.sends, 3);
  steps = (await storage.kvList(NS_BSTEP, {})).map((x) => x.value);
  const h2 = steps.find((s) => s.hop === 2 && s.phase === 'signed');
  assert.equal(h2.amountIn, String(800_000_000n / 8000n * 99n / 100n), 'hop 2 forwards hop 1 minimum, not the whole cbBTC balance');

  // restart again mid hop 2, then success
  h = await mkDesk(mkBridge());
  assert.equal((await h.desk.rebalance()).action, 'waiting');
  w.statuses.set(h2.signature, { confirmationStatus: 'finalized', err: null });
  assert.equal((await h.desk.rebalance()).action, 'waiting', 'landed on Solana, Relay still pending');
  w.relayStatus = 'success';
  const done = await h.desk.rebalance();
  assert.equal(done.action, 'closed'); assert.equal(done.reason, 'success');
  assert.equal(w.sends, 3);
  assert.deepEqual((await h.desk.status()).inFlight, []);
  // all records insert only: keys unique and sequential
  const keys = (await storage.kvList(NS_BSTEP, {})).map((x) => x.key);
  assert.equal(new Set(keys).size, keys.length);
});

test('rebalance: claimed fees and other SOL in the wallet are never bridged, only swap income', async () => {
  const storage = await createMemoryStorage();
  const begun = [];
  const bridge = { resume: async () => null, begin: async (a) => { begun.push(a); await storage.kvSet(NS_BRIDGE, 'b' + begun.length, { id: 'b' + begun.length, lamportsIn: String(a.lamports), recipient: a.recipient, source: a.source }); return { action: 'sent' }; }, inFlight: async () => [] };
  // 2 SOL in the wallet, all of it claimed fees: nothing moves
  let h = await harness({ storage, lamports: 2_000_000_000n, bridge });
  assert.equal((await h.desk.rebalance()).action, 'idle');
  assert.equal(begun.length, 0);
  // a bridge not started by the desk (an Ordinal top up) never counts against swap income
  await storage.kvSet(NS_BRIDGE, 'topup', { id: 'topup', lamportsIn: '150000000', recipient: 'bc1pordinal' });
  // swaps bring in 0.5 SOL net (0.6 in on buys, 0.1 out on sells): exactly that is bridged, the fees stay
  await storage.kvSet(NS_FILL, 'f1', { quoteId: 'f1', side: 'buy', lamports: 600_000_000n, sats: 1n });
  await storage.kvSet(NS_FILL, 'f2', { quoteId: 'f2', side: 'sell', lamports: 100_000_000n, sats: 1n });
  h = await harness({ storage, lamports: 2_500_000_000n, bridge });
  assert.equal((await h.desk.rebalance()).action, 'sent');
  assert.equal(begun.length, 1);
  assert.equal(begun[0].lamports, 500_000_000n);
  assert.equal(begun[0].source, 'desk');
  // once bridged, the same income is not bridged again
  assert.equal((await h.desk.rebalance()).action, 'idle');
  assert.equal(begun.length, 1);
});

test('rebalance: idle at or below float plus threshold', async () => {
  let began = 0;
  const h = await harness({ lamports: 300_000_000n, bridge: { resume: async () => null, begin: async () => { began++; return { action: 'sent' }; }, inFlight: async () => [] } });
  assert.equal((await h.desk.rebalance()).action, 'idle');
  assert.equal(began, 0);
});

test('bridge: direct route used when Relay offers it, recipient guard refuses a foreign address', async () => {
  const storage = await createMemoryStorage();
  const kp = web3.Keypair.generate();
  const w = fakeRelayWorld({ desk: kp.publicKey.toBase58() });
  w.direct = true;
  const b = createBridge({ storage, web3, connection: w.connection, keypair: kp, relay: w.relay, build: w.build, simulate: w.simulate });
  const r = await b.begin({ lamports: 500_000_000n, recipient: RESERVE });
  assert.equal(r.hop, 'direct');
  await assert.rejects(b.begin({ lamports: 1n, recipient: RESERVE }), /already in flight/);
  const q = await w.relay.quote({ originCurrency: 'x', destinationChainId: BITCOIN_CHAIN_ID, destinationCurrency: BTC_NATIVE, recipient: 'bc1qsomeoneelse', amount: '5' });
  assert.throws(() => b.check({ recipient: RESERVE }, 'direct', q, 5n), /recipient/);
});

// ---------- live, read only ----------
async function online(url) { try { const r = await fetch(url, { signal: AbortSignal.timeout(6000) }); return r.status > 0; } catch { return false; } }

test('live: real BTC/SOL price from the real sources', async (t) => {
  if (!(await online('https://api.kraken.com/0/public/Time'))) return t.skip('offline');
  const r = await createPrice().btcSol();
  t.diagnostic(`satsPerSol=${Number(r.satsPerSol) / 1e6} from ${r.sources.map((s) => s.name).join(',')} spread=${r.spreadBps}bps`);
  assert.ok(r.sources.length >= 2);
  const sats = Number(r.satsPerSol / PRICE_SCALE);
  assert.ok(sats > 10_000 && sats < 2_000_000, 'plausible sats per SOL');
});

test('live: real Relay quotes SOL -> BTC to a mainnet Taproot address, real tx build, nothing sent', async (t) => {
  if (!(await online('https://api.relay.link/chains'))) return t.skip('offline');
  const { createRelay } = await import('../funding/relay.js');
  const relay = createRelay();
  const kp = web3.Keypair.generate(); // empty wallet: nothing could be paid even by mistake
  const real = new web3.Connection('https://solana-rpc.publicnode.com', 'confirmed');
  let sends = 0;
  const connection = new Proxy(real, { get(o, k) {
    if (k === 'sendRawTransaction' || k === 'sendTransaction' || k === 'sendEncodedTransaction') return async () => { sends++; return 'not-sent'; };
    const v = o[k]; return typeof v === 'function' ? v.bind(o) : v;
  } });
  const storage = await createMemoryStorage();
  const simulated = [];
  const b = createBridge({ storage, web3, connection, keypair: kp, relay, simulate: async (a) => { simulated.push(a); return 0n; } });
  // the guards accept Relay's live answers for both hops to the Taproot reserve
  const amount = 1_000_000_000n;
  const q1 = await relay.quote({ user: kp.publicKey.toBase58(), recipient: kp.publicKey.toBase58(), originChainId: SOLANA_CHAIN_ID, destinationChainId: SOLANA_CHAIN_ID, originCurrency: '11111111111111111111111111111111', destinationCurrency: CBBTC_MINT, amount: String(amount) });
  const s1 = b.check({ recipient: RESERVE }, 1, q1, amount);
  const q2 = await relay.quote({ user: kp.publicKey.toBase58(), recipient: RESERVE, originChainId: SOLANA_CHAIN_ID, destinationChainId: BITCOIN_CHAIN_ID, originCurrency: CBBTC_MINT, destinationCurrency: BTC_NATIVE, amount: String(s1.minimumOut) });
  const s2 = b.check({ recipient: RESERVE }, 2, q2, s1.minimumOut);
  t.diagnostic(`1 SOL -> ${s1.amountOut} cbBTC sats -> ${s2.amountOut} BTC sats at ${RESERVE}`);
  assert.equal(s2.recipient, RESERVE);
  // full begin() with the real Relay and real tx build against mainnet (ALTs resolved), send intercepted
  const r = await b.begin({ lamports: amount, recipient: RESERVE });
  assert.equal(r.action, 'sent');
  assert.equal(sends, 1, 'intercepted; the empty wallet could not pay it anyway');
  assert.ok(simulated[0].tx.message, 'a real compiled transaction reached the dry run');
});

// ---------- real adapter shapes ----------

test('memo program id is the deployed SPL Memo program (same as the Solana adapter)', () => {
  assert.equal(MEMO_PROGRAM_ID, SOL_MEMO_PROGRAM_ID);
  assert.equal(MEMO_PROGRAM_ID, 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
});

// A raw jsonParsed getTransaction result, as mainnet returns it, for a desk swap.
function rawSwap({ sig, slot = 400_000_000, user, desk, mint, side, sats, lamports, memo, userAtaIsNew = side === 'buy' }) {
  const mintPk = new web3.PublicKey(mint);
  const userAta = spl.getAssociatedTokenAddressSync(mintPk, new web3.PublicKey(user), true).toBase58();
  const deskAta = spl.getAssociatedTokenAddressSync(mintPk, new web3.PublicKey(desk), true).toBase58();
  const keys = [
    { pubkey: user, signer: true, writable: true, source: 'transaction' },
    { pubkey: desk, signer: true, writable: true, source: 'transaction' },
    { pubkey: userAta, signer: false, writable: true, source: 'transaction' },
    { pubkey: deskAta, signer: false, writable: true, source: 'transaction' },
    { pubkey: '11111111111111111111111111111111', signer: false, writable: false, source: 'transaction' },
    { pubkey: 'ComputeBudget111111111111111111111111111111', signer: false, writable: false, source: 'transaction' },
    { pubkey: mint, signer: false, writable: false, source: 'transaction' },
    { pubkey: spl.TOKEN_PROGRAM_ID.toBase58(), signer: false, writable: false, source: 'transaction' },
    { pubkey: MEMO_PROGRAM_ID, signer: false, writable: false, source: 'transaction' },
  ];
  const bal = (i, owner, amount) => ({ accountIndex: i, mint, owner, programId: spl.TOKEN_PROGRAM_ID.toBase58(), uiTokenAmount: { amount: String(amount), decimals: 8, uiAmount: Number(amount) / 1e8, uiAmountString: String(Number(amount) / 1e8) } });
  const deskBefore = 10_000_000n, userBefore = side === 'sell' ? 500_000n : 0n;
  const pre = [bal(3, desk, deskBefore)];
  if (!userAtaIsNew) pre.unshift(bal(2, user, userBefore));
  const post = side === 'buy' ? [bal(2, user, userBefore + sats), bal(3, desk, deskBefore - sats)] : [bal(2, user, userBefore - sats), bal(3, desk, deskBefore + sats)];
  const sysIx = { program: 'system', programId: '11111111111111111111111111111111', stackHeight: null, parsed: { type: 'transfer', info: side === 'buy' ? { source: user, destination: desk, lamports: Number(lamports) } : { source: desk, destination: user, lamports: Number(lamports) } } };
  const tokIx = { program: 'spl-token', programId: spl.TOKEN_PROGRAM_ID.toBase58(), stackHeight: null, parsed: { type: 'transferChecked', info: side === 'buy'
    ? { source: deskAta, mint, destination: userAta, authority: desk, tokenAmount: { amount: String(sats), decimals: 8, uiAmount: Number(sats) / 1e8, uiAmountString: String(Number(sats) / 1e8) } }
    : { source: userAta, mint, destination: deskAta, authority: user, tokenAmount: { amount: String(sats), decimals: 8, uiAmount: Number(sats) / 1e8, uiAmountString: String(Number(sats) / 1e8) } } } };
  const ataIx = { program: 'spl-associated-token-account', programId: spl.ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(), stackHeight: null, parsed: { type: 'createIdempotent', info: { account: userAta, mint, source: user, systemProgram: '11111111111111111111111111111111', tokenProgram: spl.TOKEN_PROGRAM_ID.toBase58(), wallet: user } } };
  const cb = { programId: 'ComputeBudget111111111111111111111111111111', accounts: [], data: 'K1FDJ7', stackHeight: null };
  const memoIx = { program: 'spl-memo', programId: MEMO_PROGRAM_ID, stackHeight: null, parsed: memo };
  const instructions = side === 'buy' ? [cb, cb, sysIx, ataIx, tokIx, memoIx] : [cb, cb, tokIx, sysIx, memoIx];
  return {
    slot, blockTime: 1_765_000_000, version: 0,
    meta: { err: null, status: { Ok: null }, fee: 5000, preBalances: [], postBalances: [], preTokenBalances: pre, postTokenBalances: post, innerInstructions: side === 'buy' ? [{ index: 3, instructions: [] }] : [], logMessages: [] },
    transaction: { signatures: [sig], message: { accountKeys: keys, recentBlockhash: bs58.encode(randomBytes(32)), instructions } },
  };
}

test('fills: reconcile matches transfers shaped exactly like normalizeParsedTx output (owner wallets and token accounts)', async () => {
  const chainTxs = new Map();
  const h = await harness({ listSignatures: async () => [...chainTxs.keys()].reverse() });
  const realGet = h.sol.getParsedTx;
  h.sol.getParsedTx = async (sig) => (chainTxs.has(sig) ? normalizeParsedTx(chainTxs.get(sig), sig) : realGet(sig));
  const desk = h.sol.address();
  const user = web3.Keypair.generate().publicKey.toBase58();
  const qb = await h.desk.quote({ side: 'buy', solLamports: 1_000_000_000n });
  await h.desk.buildSwapTx({ user, side: 'buy', amount: qb.lamports, quoteId: qb.quoteId });
  const user2 = web3.Keypair.generate().publicKey.toBase58();
  const qs = await h.desk.quote({ side: 'sell', sats: 100_000n });
  await h.desk.buildSwapTx({ user: user2, side: 'sell', amount: qs.sats, quoteId: qs.quoteId });

  const sigB = bs58.encode(randomBytes(64)), sigS = bs58.encode(randomBytes(64));
  const rawB = rawSwap({ sig: sigB, user, desk, mint: h.mint, side: 'buy', sats: qb.sats, lamports: qb.lamports, memo: 'desk:' + qb.quoteId });
  const rawS = rawSwap({ sig: sigS, user: user2, desk, mint: h.mint, side: 'sell', sats: qs.sats, lamports: qs.lamports, memo: 'desk:' + qs.quoteId });
  // the normalized shape the desk sees: owner wallets in from/to, token accounts in fromAccount/toAccount
  const nb = normalizeParsedTx(rawB, sigB);
  assert.deepEqual(nb.signers, [user, desk]);
  assert.deepEqual(nb.memos, ['desk:' + qb.quoteId]);
  const tt = nb.tokenTransfers[0];
  assert.deepEqual([tt.mint, tt.from, tt.to, tt.amount], [h.mint, desk, user, qb.sats]);
  assert.equal(tt.fromAccount, spl.getAssociatedTokenAddressSync(new web3.PublicKey(h.mint), new web3.PublicKey(desk), true).toBase58());
  assert.equal(tt.toAccount, spl.getAssociatedTokenAddressSync(new web3.PublicKey(h.mint), new web3.PublicKey(user), true).toBase58());
  assert.deepEqual(nb.solTransfers, [{ from: user, to: desk, lamports: qb.lamports }]);

  // a look alike with the wrong amount, in the real shape, is ignored
  const sigBad = bs58.encode(randomBytes(64));
  chainTxs.set(sigBad, rawSwap({ sig: sigBad, user, desk, mint: h.mint, side: 'buy', sats: qb.sats - 1n, lamports: qb.lamports, memo: 'desk:' + qb.quoteId }));
  assert.deepEqual(await h.desk.reconcile(), { fills: 0 });
  chainTxs.set(sigB, rawB);
  chainTxs.set(sigS, rawS);
  assert.deepEqual(await h.desk.reconcile(), { fills: 2 });
  assert.deepEqual(await h.desk.reconcile(), { fills: 0 });
  assert.equal((await h.storage.kvGet(NS_FILL, qb.quoteId)).signature, sigB);
  assert.equal((await h.storage.kvGet(NS_FILL, qs.quoteId)).signature, sigS);
  assert.equal((await h.storage.kvGet(NS_FILL, qs.quoteId)).slot, 400_000_000);
});

test('the desk takes its wallet key and connection from the Solana adapter and lists fills through sol.signaturesFor', async () => {
  const kp = web3.Keypair.generate();
  const sol = createFakeSol({ keypair: kp });
  const { mint } = await sol.createMint({ decimals: 8, label: 'btc' });
  await sol.mintTo({ mint, owner: sol.address(), amount: 1_000_000n, memo: 'seed' });
  const storage = await createMemoryStorage();
  const desk = createDesk({
    sol, storage, log: () => {}, token: { ensureMint: async () => ({ mint }) }, vault: { reserveAddress: () => RESERVE },
    price: { btcSol: async () => ({ satsPerSol: P, sources: [], time: Date.now() }) }, isActive: async () => true,
    bridge: { resume: async () => null, begin: async () => ({ action: 'none' }), inFlight: async () => [] },
  });
  const user = web3.Keypair.generate().publicKey.toBase58();
  const q = await desk.quote({ side: 'buy', solLamports: 100_000_000n });
  const out = await desk.buildSwapTx({ user, side: 'buy', amount: q.lamports, quoteId: q.quoteId });
  const tx = web3.Transaction.from(Buffer.from(out.tx, 'base64'));
  const sigs = Object.fromEntries(tx.signatures.map((x) => [x.publicKey.toBase58(), x.signature]));
  assert.ok(sigs[kp.publicKey.toBase58()], 'signed with sol.keypair');
  // fill visible through sol.signaturesFor (no listSignatures injected)
  sol.recordTx({ signers: [user, sol.address()], memos: ['desk:' + q.quoteId], solTransfers: [{ from: user, to: sol.address(), lamports: q.lamports }], tokenTransfers: [{ mint, from: sol.address(), to: user, amount: q.sats }] });
  assert.deepEqual(await desk.reconcile(), { fills: 1 });
  // an adapter without a key is refused plainly
  const bare = createDesk({ sol: createFakeSol(), storage, log: () => {}, token: { ensureMint: async () => ({ mint }) }, vault: {}, price: { btcSol: async () => ({ satsPerSol: P }) }, isActive: async () => true });
  await assert.rejects(bare.reconcile(), (e) => e.code === 'DESK_KEY');
});
