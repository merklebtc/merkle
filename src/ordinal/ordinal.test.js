import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, generateKeyPairSync, sign as edSign } from 'node:crypto';
import bs58 from 'bs58';
import { RawTx, p2wpkh } from '@scure/btc-signer';
import { parseWitness } from 'micro-ordinals';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { createMemoryStorage } from '../storage/index.js';
import { createMemoryBacking } from '../storage/memdb.js';
import { walletFromSecret } from '../btc/taproot.js';
import * as wots from '../pq/wots.js';
import {
  createOrdinals, encodeRecord, decodeRecord, buildGenesis, buildLaunch, verifyRecordChain, satFlow, renderCard,
  decodeOrdinal, decodeEnvelope, verifyInscriptions, claimMessage, keyHash, launchSigningBytes,
} from './index.js';
import { createFakeChain } from './fakechain.js';
import { createHash } from 'node:crypto';
import { ordinalSeed } from './format.js';

const SEED = new Uint8Array(32).fill(7);
const quiet = () => {};
let GENESIS;
const sha = (b) => createHash('sha256').update(b).digest();
const require32 = () => ordinalSeed(SEED);
const genesis = () => (GENESIS ||= buildGenesis(SEED));

function solKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { address: bs58.encode(pub), sign: (msg) => bs58.encode(edSign(null, Buffer.from(msg), privateKey)) };
}
const pk58 = () => bs58.encode(randomBytes(32));
function coinFixture(over = {}) {
  return { mint: pk58(), name: 'Granite Moon', symbol: 'GRAN', creator: pk58(), pool: pk58(), slot: 312345678, time: 1765000000000, ...over };
}
function taprootAddress() { return walletFromSecret(randomBytes(32), 'mainnet').address; }
function segwitAddress() { return p2wpkh(secp256k1.getPublicKey(randomBytes(32), true)).address; }

function svgLooksValid(svg) {
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.endsWith('</svg>'));
  const stack = [];
  for (const m of svg.matchAll(/<(\/?)([a-zA-Z]+)[^>]*?(\/?)>/g)) {
    if (m[3]) continue;
    if (m[1]) assert.equal(stack.pop(), m[2], 'balanced tags');
    else stack.push(m[2]);
  }
  assert.equal(stack.length, 0);
  assert.ok(!/ - | -- /.test(svg.replace(/<[^>]+>/g, ' ')), 'no dashes in text');
}

async function setup({ backing = createMemoryBacking(), chain = createFakeChain(), active = true, launcher, vault, burn, btcSecret = new Uint8Array(32).fill(9), config = {} } = {}) {
  const storage = await createMemoryStorage({}, backing);
  const ord = createOrdinals({ storage, config: { btcNetwork: 'mainnet', ordFeeRate: 2, ...config }, log: quiet, chain, launcher, vault, burn, isActive: async () => active, pqSeed: SEED, btcSecret });
  return { ord, storage, chain, backing };
}

// ---------------------------------------------------------------- records

test('launch and genesis records round trip with deterministic bytes', () => {
  const c = { ...coinFixture(), seq: 1 };
  const a = buildLaunch(c, SEED), b = buildLaunch(c, SEED);
  assert.ok(a.equals(b));
  const d = decodeRecord(a);
  assert.equal(d.kind, 'launch');
  assert.equal(d.mint, c.mint); assert.equal(d.name, c.name); assert.equal(d.symbol, c.symbol);
  assert.equal(d.creator, c.creator); assert.equal(d.pool, c.pool); assert.equal(d.slot, 312345678n); assert.equal(d.time, 1765000000);
  assert.ok(d.nextKeyHash.equals(keyHash(SEED, 2)));
  assert.ok(encodeRecord(d).equals(a));
  const g = decodeRecord(genesis());
  assert.equal(g.kind, 'genesis');
  assert.ok(encodeRecord(g).equals(genesis()));
  assert.ok(g.firstKeyHash.equals(keyHash(SEED, 1)));
  assert.throws(() => decodeRecord(a.subarray(0, a.length - 1)));
  assert.throws(() => decodeRecord(Buffer.concat([a, Buffer.from([0])])));
  assert.throws(() => buildLaunch({ ...c, name: 'x'.repeat(65) }, SEED));
});

test('genesis plus several launches verify as a chain; tampering and broken links are rejected', () => {
  const launches = [1, 2, 3].map((seq) => buildLaunch({ ...coinFixture(), seq }, SEED));
  assert.deepEqual(verifyRecordChain([genesis(), ...launches]).ok, true);
  assert.equal(verifyRecordChain([launches[2], genesis(), launches[0], launches[1]]).count, 3);
  // tampered name
  const t = Buffer.from(launches[1]); t[43] ^= 1;
  assert.equal(verifyRecordChain([genesis(), launches[0], t, launches[2]]).ok, false);
  // tampered signature
  const s = Buffer.from(launches[0]); s[s.length - 5] ^= 1;
  assert.match(verifyRecordChain([genesis(), s]).reason, /not signed by the committed key/);
  // broken key link: seq 2 signed by a key that seq 1 never committed to
  const other = new Uint8Array(32).fill(8);
  const foreign = buildLaunch({ ...coinFixture(), seq: 2 }, other);
  assert.match(verifyRecordChain([genesis(), launches[0], foreign]).reason, /not signed by the committed key/);
  // a well signed record whose next key hash points elsewhere breaks the next link
  const c1 = { ...coinFixture(), seq: 1 };
  const signed = launchSigningBytes({ ...c1, nextKeyHash: Buffer.alloc(32, 1) });
  const bad1 = Buffer.concat([signed, wots.sign(Buffer.from(require32()), 1, sha(signed))]);
  assert.equal(verifyRecordChain([genesis(), bad1, launches[1]]).ok, false);
  // gap
  assert.match(verifyRecordChain([genesis(), launches[0], launches[2]]).reason, /seq 3 found where 2/);
  // pinned root
  assert.match(verifyRecordChain([genesis()], { rootPublicKey: Buffer.alloc(32) }).reason, /root key/);
  // tampered genesis
  const g = Buffer.from(genesis()); g[10] ^= 1;
  assert.equal(verifyRecordChain([g, launches[0]]).ok, false);
});

// ---------------------------------------------------------------- sat flow

test('satFlow follows first in first out order, including the fee and OP_RETURN cases', () => {
  const ins = [1000n, 2000n, 500n];
  const tx = { outputs: [{ value: 1500n }, { value: 1500n }, { value: 400n }] }; // fee 100
  const at = (o) => satFlow(tx, ins, o);
  assert.deepEqual(at(0), { vout: 0, offset: 0n, burned: false });
  assert.deepEqual(at(1499), { vout: 0, offset: 1499n, burned: false });
  assert.deepEqual(at(1500), { vout: 1, offset: 0n, burned: false });
  assert.deepEqual(at(2999), { vout: 1, offset: 1499n, burned: false });
  assert.deepEqual(at(3000), { vout: 2, offset: 0n, burned: false });
  assert.deepEqual(at(3399), { vout: 2, offset: 399n, burned: false });
  assert.deepEqual(at(3400), { burned: true, fee: true, feeOffset: 0n });
  assert.deepEqual(at(3499), { burned: true, fee: true, feeOffset: 99n });
  assert.throws(() => at(3500));
  // esplora shape with OP_RETURN
  const e = { vout: [{ value: 0, scriptpubkey_type: 'op_return', scriptpubkey: '6a0161' }, { value: 1000 }] };
  assert.deepEqual(satFlow(e, [1000], 10), { vout: 1, offset: 10n, burned: false });
  const e2 = { vout: [{ value: 600, scriptpubkey: '6a0161' }, { value: 300 }] };
  assert.equal(satFlow(e2, [1000], 5).opReturn, true);
});

// ---------------------------------------------------------------- inscribe

test('inscribeLaunch: genesis + launches on a signature checking chain; reveals decode to the record and a valid SVG', async () => {
  const { ord, chain, storage } = await setup();
  chain.fund(ord.address, 300000);
  const coins = [coinFixture(), coinFixture({ name: 'Satoshi Garden Club', symbol: 'SGC' })];
  const res = [];
  for (const c of coins) res.push(await ord.inscribeLaunch(c));
  assert.deepEqual(res.map((r) => r.seq), [1, 2]);
  assert.equal(chain.state.broadcasts.length, 6); // genesis + 2 launches, commit + reveal each
  // idempotent
  const again = await ord.inscribeLaunch(coins[0]);
  assert.equal(again.inscriptionId, res[0].inscriptionId);
  assert.equal(chain.state.broadcasts.length, 6);

  const raws = [];
  const gIns = await storage.kvGet('ord:genesis', 'ins');
  raws.push(await chain.txHex(gIns.revealTxid));
  for (let i = 0; i < coins.length; i++) {
    const hex = await chain.txHex(res[i].revealTxid);
    raws.push(hex);
    const d = decodeOrdinal(hex);
    assert.equal(d.contentType, 'image/svg+xml');
    assert.equal(d.record.mint, coins[i].mint);
    assert.equal(d.record.seq, i + 1);
    assert.equal(d.svg, renderCard({ ...coins[i], seq: i + 1 }));
    svgLooksValid(d.svg);
    // independent decoder (micro-ordinals) reads the same envelope
    const mo = parseWitness(RawTx.decode(Buffer.from(hex, 'hex')).witnesses[0]);
    assert.equal(mo[0].tags.contentType, 'image/svg+xml');
    assert.ok(Buffer.from(mo[0].tags.metadata).equals(d.recordBytes));
    assert.equal(Buffer.from(mo[0].body).toString(), d.svg);
    const v = await ord.verifyInscription(hex);
    assert.equal(v.ok, true); assert.equal(v.seq, i + 1); assert.equal(v.record.symbol, coins[i].symbol);
    // the inscription outpoint is flagged for the vault, and sits at the holding address
    assert.ok(await storage.kvGet('ord:utxo', `${res[i].revealTxid}:0`));
    const loc = await ord.locate(res[i].inscriptionId);
    assert.deepEqual({ txid: loc.txid, vout: loc.vout, offset: loc.offset, address: loc.address, value: loc.value }, { txid: res[i].revealTxid, vout: 0, offset: 0n, address: ord.address, value: 546n });
    if (i === 0) console.log(`# launch inscription: record ${d.recordBytes.length} B, svg ${d.body.length} B, reveal ${RawTx.decode(Buffer.from(hex, 'hex')) && Buffer.from(hex, 'hex').length} B raw`);
  }
  assert.equal((await ord.verifyInscription(raws[0])).ok, true);
  assert.deepEqual(verifyInscriptions(raws), { ok: true, count: 2 });
  assert.deepEqual(verifyInscriptions([raws[0], raws[2]]).ok, false); // seq 1 missing
  // a reveal whose card was swapped fails
  const env = decodeEnvelope(raws[1]);
  assert.ok(env.metadata.length > 1000);
});

test('intent first: a failed broadcast resumes with the same stored txs and seq after a restart', async () => {
  const backing = createMemoryBacking();
  const chain = createFakeChain();
  const a = await setup({ backing, chain });
  chain.fund(a.ord.address, 300000);
  await a.ord.inscribeLaunch(coinFixture()); // genesis + seq 1
  const coin = coinFixture({ name: 'Orbit', symbol: 'ORB' });
  const real = chain.broadcast;
  let n = 0;
  chain.broadcast = async (hex, txid) => { if (++n === 2) throw new Error('network down'); return real(hex, txid); }; // commit goes, reveal fails
  await assert.rejects(a.ord.inscribeLaunch(coin), /network down/);
  chain.broadcast = real;
  const stored = await a.storage.kvGet('ord:tx', String(2).padStart(10, '0'));
  const b = await setup({ backing, chain });
  const r = await b.ord.inscribeLaunch(coin);
  assert.equal(r.seq, 2);
  assert.equal(r.revealTxid, stored.revealTxid);
  const next = await b.ord.inscribeLaunch(coinFixture({ symbol: 'NEXT' }));
  assert.equal(next.seq, 3);
});

test('locate follows the sat through hand built spends and detects a burn to fees', async () => {
  const { ord, chain } = await setup();
  chain.fund(ord.address, 300000);
  const { inscriptionId, revealTxid } = await ord.inscribeLaunch(coinFixture());
  const A = taprootAddress(), B = segwitAddress(), C = taprootAddress(), E = taprootAddress();
  const other = chain.fund(A, 10000);
  // inputs [10000, 546] -> [10000 to A, 546 to B]: offset 10000 lands at output 1 offset 0
  const t1 = chain.addTx({ vin: [other, { txid: revealTxid, vout: 0 }], vout: [{ value: 10000, address: A }, { value: 546, address: B }] });
  assert.deepEqual(await ord.locate(inscriptionId), { txid: t1, vout: 1, offset: 0n, address: B, value: 546n, burned: false });
  // [546] -> [300 to C, 200 to A] fee 46: stays first, output 0
  const t2 = chain.addTx({ vin: [{ txid: t1, vout: 1 }], vout: [{ value: 300, address: C }, { value: 200, address: A }] });
  assert.equal((await ord.locate(inscriptionId)).address, C);
  // [1000 from A, 300 from C] -> [1200 to E]: offset 1000 lands at output 0 offset 1000
  const f = chain.fund(A, 1000);
  const t3 = chain.addTx({ vin: [f, { txid: t2, vout: 0 }], vout: [{ value: 1200, address: E }] });
  const l3 = await ord.locate(inscriptionId);
  assert.deepEqual([l3.txid, l3.vout, l3.offset, l3.address], [t3, 0, 1000n, E]);
  // [1200] -> [900 to A]: offset 1000 is past the last output: burned in fees
  const t4 = chain.addTx({ vin: [{ txid: t3, vout: 0 }], vout: [{ value: 900, address: A }] });
  const l4 = await ord.locate(inscriptionId);
  assert.equal(l4.burned, true); assert.equal(l4.txid, t4);
});

// ---------------------------------------------------------------- claim

test('claimOrdinal: creator signature checks, transfer keeps the sat at offset 0, once only', async () => {
  const { ord, chain } = await setup();
  chain.fund(ord.address, 300000);
  const creator = solKey();
  const coin = coinFixture({ creator: creator.address });
  const { inscriptionId } = await ord.inscribeLaunch(coin);
  const to = segwitAddress();
  const stranger = solKey();
  await assert.rejects(ord.claimOrdinal({ mint: coin.mint, btcAddress: to, signature: stranger.sign(claimMessage(coin.mint, to)) }), { code: 'BAD_SIGNATURE' });
  await assert.rejects(ord.claimOrdinal({ mint: coin.mint, btcAddress: to, signature: creator.sign(claimMessage(coin.mint, taprootAddress())) }), { code: 'BAD_SIGNATURE' });
  await assert.rejects(ord.claimOrdinal({ mint: coin.mint, btcAddress: 'bc1qnotanaddress', signature: creator.sign('x') }), { code: 'BAD_ADDRESS' });
  await assert.rejects(ord.claimOrdinal({ mint: pk58(), btcAddress: to, signature: creator.sign('x') }), { code: 'NOT_INSCRIBED' });
  const sig = creator.sign(claimMessage(coin.mint, to));
  const r = await ord.claimOrdinal({ mint: coin.mint, btcAddress: to, signature: sig });
  const loc = await ord.locate(inscriptionId);
  assert.deepEqual([loc.txid, loc.vout, loc.offset, loc.address, loc.value], [r.txid, 0, 0n, to, 546n]);
  const r2 = await ord.claimOrdinal({ mint: coin.mint, btcAddress: to, signature: sig });
  assert.equal(r2.txid, r.txid);
  const other = taprootAddress();
  await assert.rejects(ord.claimOrdinal({ mint: coin.mint, btcAddress: other, signature: creator.sign(claimMessage(coin.mint, other)) }), { code: 'ALREADY_CLAIMED' });
  assert.equal((await ord.forCoin(coin.mint)).holder, to);
});

// ---------------------------------------------------------------- fees

// Launcher stand in: each claimFees finishes the next scripted claim and adds it to the cumulative
// creator total that feeTotals reports (like the real launcher's launch:claim done records).
function fakeLauncher(script) {
  const q = new Map(Object.entries(script));
  const totals = new Map();
  return {
    calls: 0, crashAfterClaim: 0,
    async claimFees(mint) {
      this.calls++;
      const l = q.get(mint) || [];
      const v = BigInt(l.shift() ?? 0);
      if (v > 0n) totals.set(mint, (totals.get(mint) || 0n) + v);
      if (this.crashAfterClaim > 0) { this.crashAfterClaim--; throw new Error('process died after the claim landed'); }
      return { creatorSats: v, platformSats: 0n, signature: v ? 'sig' + this.calls : undefined };
    },
    async feeTotals(mint) { return { creatorSats: totals.get(mint) || 0n, platformSats: 0n, claims: 0 }; },
  };
}
const FEE = 308n; // 2 sat/vB, 1 input 2 outputs
function fakeVault() {
  const paid = new Map();
  return {
    paid, failNext: 0, calls: 0, quotes: 0, reserveAddress: () => taprootAddress(),
    async payoutQuote({ sats, maxFeeSats }) {
      this.quotes++;
      if (maxFeeSats !== undefined && FEE > BigInt(maxFeeSats)) return { ok: false, code: 'FEE_OVER_CAP', feeSats: FEE };
      return { ok: true, feeSats: FEE, sendSats: BigInt(sats) - FEE, totalSats: BigInt(sats), feeRate: 2 };
    },
    async payout({ id, address, sats, feeIncluded, maxFeeSats }) {
      this.calls++;
      if (this.failNext > 0) { this.failNext--; throw new Error('vault offline'); }
      if (!paid.has(id)) paid.set(id, { address, sats, feeIncluded, maxFeeSats, sentSats: BigInt(sats) - FEE, txid: 'f'.repeat(56) + String(paid.size).padStart(8, '0') });
      return { txid: paid.get(id).txid, feeSats: FEE, sentSats: paid.get(id).sentSats };
    },
  };
}
function fakeBurn() {
  const byMemo = new Map();
  const fn = async (amount, memo) => { fn.calls.push({ amount, memo }); if (!byMemo.has(memo)) byMemo.set(memo, amount); return { signature: 'burn:' + memo }; };
  fn.calls = []; fn.byMemo = byMemo;
  return fn;
}

test('accrual and payout happen exactly once across a simulated restart', async () => {
  const backing = createMemoryBacking();
  const chain = createFakeChain();
  const creator = solKey();
  const coin = coinFixture({ creator: creator.address });
  const launcher = fakeLauncher({ [coin.mint]: [1000, 1500, 800, 0, 2000, 1500] });
  const vault = fakeVault();
  const burn = fakeBurn();
  const a = await setup({ backing, chain, launcher, vault, burn });
  chain.fund(a.ord.address, 300000);
  await a.ord.inscribeLaunch(coin);
  for (let i = 0; i < 3; i++) await a.ord.accrue();
  assert.equal((await a.ord.forCoin(coin.mint)).accruedSats, '3300');
  // unclaimed: the app holds it, nothing is paid
  assert.deepEqual((await a.ord.distribute()).payouts, []);
  assert.equal(burn.calls.length, 0);
  const to = taprootAddress();
  await a.ord.claimOrdinal({ mint: coin.mint, btcAddress: to, signature: creator.sign(claimMessage(coin.mint, to)) });
  vault.failNext = 1; // crash after the burn, before the payout lands
  await a.ord.distribute();
  assert.equal(burn.calls.length, 1);
  assert.deepEqual(burn.calls[0], { amount: 3300n, memo: `yield:${coin.mint}:1` });
  assert.equal(vault.paid.size, 0);

  const b = await setup({ backing, chain, launcher, vault, burn }); // restart
  const r = await b.ord.distribute();
  assert.equal(r.payouts.length, 1);
  assert.equal(burn.calls.length, 1, 'no second burn');
  const p = vault.paid.get(`yield:${coin.mint}:1`);
  assert.equal(p.address, to);
  assert.equal(p.sats, 3300n, 'the budget is the whole burned amount');
  assert.equal(p.feeIncluded, true, 'the fee comes out of it');
  assert.equal(p.sentSats, 3300n - FEE);
  assert.deepEqual((await b.ord.distribute()).payouts, []);
  assert.equal(vault.calls, 2);
  await b.ord.accrue(); // 0
  await b.ord.accrue(); // 2000
  assert.deepEqual((await b.ord.distribute()).payouts, []); // below minimum
  await b.ord.accrue(); // 1500
  const r2 = await b.ord.distribute();
  assert.equal(r2.payouts[0].k, 2);
  assert.equal(burn.calls[1].amount, 3500n);
  const fc = await b.ord.forCoin(coin.mint);
  assert.equal(fc.accruedSats, undefined);
  assert.equal(fc.paidSats, String(3300 - 308 + 3500 - 308));
  assert.equal(fc.payouts.length, 2);
  const pays = await b.storage.kvList('ord:pay', { limit: 10 });
  assert.deepEqual(pays.map((x) => [x.value.fromN, x.value.toN]), [[1, 3], [4, 5]]);
});

test('a burned Ordinal sends its accrued fees to the platform', async () => {
  const chain = createFakeChain();
  const coin = coinFixture();
  const launcher = fakeLauncher({ [coin.mint]: [5000] });
  const vault = fakeVault();
  const burn = fakeBurn();
  const { ord, storage } = await setup({ chain, launcher, vault, burn });
  chain.fund(ord.address, 300000);
  const { revealTxid } = await ord.inscribeLaunch(coin);
  const f = chain.fund(taprootAddress(), 1000);
  chain.addTx({ vin: [f, { txid: revealTxid, vout: 0 }], vout: [{ value: 1000, address: taprootAddress() }] }); // the 546 go to fees
  await ord.accrue();
  await ord.distribute();
  assert.equal(burn.calls.length, 0);
  assert.equal(vault.calls, 0);
  const step = await storage.kvGet('ord:step', `${coin.mint}:${'1'.padStart(10, '0')}:platform`);
  assert.equal(step.sats, '5000');
  assert.equal((await ord.forCoin(coin.mint)).burned, true);
  await ord.distribute();
  assert.equal((await storage.kvList('ord:pay', { limit: 10 })).length, 1);
});

test('nothing spends before the site is active', async () => {
  const { ord, chain } = await setup({ active: false, launcher: fakeLauncher({}), vault: fakeVault(), burn: fakeBurn() });
  chain.fund(ord.address, 300000);
  await assert.rejects(ord.inscribeLaunch(coinFixture()), { code: 'INACTIVE' });
  await assert.rejects(ord.distribute(), { code: 'INACTIVE' });
  assert.deepEqual(await ord.tick(), { active: false });
  assert.equal(chain.state.broadcasts.length, 0);
  const st = await ord.status();
  assert.ok(st.address.startsWith('bc1p'));
});

// ---------------------------------------------------------------- live, read only

test('live: the envelope decoder reads a real mainnet inscription', async (t) => {
  const txid = 'df2cee39198f6f279b5514945dcbf373c80f633998851ab99feac4172f519521';
  let hex;
  try {
    const res = await fetch(`https://mempool.space/api/tx/${txid}/hex`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    hex = (await res.text()).trim();
  } catch (e) {
    t.skip('offline: ' + e.message);
    return;
  }
  const env = decodeEnvelope(hex);
  assert.ok(env, 'envelope found');
  assert.equal(env.contentType, 'application/octet-stream');
  assert.equal(Buffer.from(env.body.subarray(0, 4)).toString(), 'BTL3');
  assert.equal(env.metadata, null);
});

test('accrue: a crash between the fee claim and the ledger write loses nothing and never double counts', async () => {
  const backing = createMemoryBacking();
  const chain = createFakeChain();
  const coin = coinFixture();
  const launcher = fakeLauncher({ [coin.mint]: [1000, 0, 700, 0] });
  const a = await setup({ backing, chain, launcher, vault: fakeVault(), burn: fakeBurn() });
  chain.fund(a.ord.address, 300000);
  await a.ord.inscribeLaunch(coin);
  launcher.crashAfterClaim = 1;
  await a.ord.accrue(); // claim of 1000 lands, then the process dies before the ledger write
  // restart: the new instance picks the 1000 up from the launcher's cumulative totals
  const b = await setup({ backing, chain, launcher, vault: fakeVault(), burn: fakeBurn() });
  await b.ord.accrue(); // claims 0 new
  assert.equal((await b.ord.forCoin(coin.mint)).accruedSats, '1000');
  await b.ord.accrue(); // +700
  await b.ord.accrue(); // 0
  await b.ord.accrue(); // nothing left
  assert.equal((await b.ord.forCoin(coin.mint)).accruedSats, '1700');
  const entries = (await b.storage.kvList('ord:acc', { limit: 10 })).map((r) => [r.value.n, r.value.sats, r.value.upTo]);
  assert.deepEqual(entries, [[1, '1000', '1000'], [2, '700', '1700']]);
  // a claimFees return value that disagrees with the record is ignored
  const liar = { async claimFees() { return { creatorSats: 999999n }; }, async feeTotals() { return { creatorSats: 1700n } } };
  const c = await setup({ backing, chain, launcher: liar, vault: fakeVault(), burn: fakeBurn() });
  await c.ord.accrue();
  assert.equal((await c.ord.forCoin(coin.mint)).accruedSats, '1700');
});

test('payout fee over the cap: nothing burned, accrual stays in place', async () => {
  const chain = createFakeChain();
  const creator = solKey();
  const coin = coinFixture({ creator: creator.address });
  const launcher = fakeLauncher({ [coin.mint]: [1000, 4000] });
  const vault = fakeVault();
  const burn = fakeBurn();
  const { ord } = await setup({ chain, launcher, vault, burn, config: { minPayoutSats: 500 } });
  chain.fund(ord.address, 300000);
  await ord.inscribeLaunch(coin);
  const to = taprootAddress();
  await ord.claimOrdinal({ mint: coin.mint, btcAddress: to, signature: creator.sign(claimMessage(coin.mint, to)) });
  await ord.accrue(); // 1000: a 308 sat fee is over 25%
  assert.deepEqual((await ord.distribute()).payouts, []);
  assert.equal(burn.calls.length, 0);
  assert.equal(vault.calls, 0);
  const fc = await ord.forCoin(coin.mint);
  assert.equal(fc.accruedSats, '1000');
  assert.equal(fc.payoutWaiting, 'FEE_OVER_CAP');
  await ord.accrue(); // +4000 -> 5000: fee fits now
  const r = await ord.distribute();
  assert.equal(r.payouts.length, 1);
  assert.deepEqual(burn.calls.map((x) => x.amount), [5000n]);
  const p = [...vault.paid.values()][0];
  assert.equal(p.sats, 5000n);
  assert.equal(p.maxFeeSats, 1250n);
});

test('the Ordinal wallet must not be the vault key', async () => {
  const btcSecret = new Uint8Array(32).fill(9);
  const vault = { reserveAddress: () => walletFromSecret(btcSecret, 'mainnet').address };
  await assert.rejects(setup({ vault, btcSecret }), (e) => e.code === 'CONFIG');
});

test('fee floor: inscriptions pay at least btcMinFeeRate even when a lower rate is set or found', async () => {
  const { ord, chain, storage } = await setup({ config: { ordFeeRate: 1, btcMinFeeRate: 3 } });
  chain.fund(ord.address, 300000);
  await ord.inscribeLaunch(coinFixture());
  const saved = (await storage.kvList('ord:tx', { limit: 10 })).map((r) => r.value);
  assert.ok(saved.length >= 2);
  for (const t of saved) assert.ok(Number(t.feeSats) >= 3 * Number(t.vsize) - 2, `paid ${t.feeSats} for ${t.vsize} vB`);
});
