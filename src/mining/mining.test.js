import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStorage } from '../storage/index.js';
import { createFakeSol, newAddress } from '../solana/fake.js';
import { dsha256, serializeHeader, checkPow, headerHash } from '../lightclient/core.js';
import { checkJob, sealOf, shareHash, zeroBits } from './work.js';
import { createMining } from './index.js';
import { verifyProof } from '../solvency/tree.js';

const REGTEST = (1n << 255n) - 1n;
const disp = (b) => Buffer.from(b).reverse().toString('hex');
const fromDisp = (h) => Buffer.from(h, 'hex').reverse();

function mineHeader({ prevHash, merkleRoot, time }) {
  for (let nonce = 0; ; nonce++) {
    const hex = serializeHeader({ version: 0x20000000, prevHash, merkleRoot, time, bits: 0x207fffff, nonce });
    if (checkPow(hex, REGTEST)) return hex;
  }
}
// a small regtest chain; block `proofAt` holds three transactions, the first one is the vault deposit
function makeChain(n, start = 900_000) {
  const txs = [0, 1, 2].map((i) => disp(dsha256(Buffer.from('tx' + i))));
  const pair = (a, b) => disp(dsha256(Buffer.concat([fromDisp(a), fromDisp(b)])));
  const ab = pair(txs[0], txs[1]), cc = pair(txs[2], txs[2]);
  const depositRoot = pair(ab, cc);
  const headers = [];
  let prev = '00'.repeat(32);
  for (let i = 0; i < n; i++) {
    const hex = mineHeader({ prevHash: prev, merkleRoot: i === 1 ? depositRoot : disp(dsha256(Buffer.from('root' + i))), time: 1_700_000_000 + i * 600 });
    headers.push({ height: start + i, hex, hash: headerHash(hex) });
    prev = headerHash(hex);
  }
  return { headers, deposit: { txid: txs[0], pos: 0, siblings: [txs[1], cc], height: start + 1 }, depositRoot };
}

function fakeLight(chain) {
  let tipIdx = chain.headers.length - 1;
  return {
    setTip(i) { tipIdx = i; },
    tip() { const h = chain.headers[tipIdx]; return { height: h.height, hash: h.hash }; },
    async getHeader(height) { const h = chain.headers.find((x) => x.height === height); return h && h.height <= chain.headers[tipIdx].height ? { height, hex: h.hex, hash: h.hash } : null; },
    async proofFor(txid) {
      if (txid !== chain.deposit.txid) return { ok: false };
      const h = chain.headers.find((x) => x.height === chain.deposit.height);
      return { ok: true, height: h.height, proof: { pos: 0, siblings: chain.deposit.siblings }, headerHex: h.hex, merkleRoot: chain.depositRoot };
    },
  };
}

function findShare(seal, wallet, bits, from = 0n) {
  for (let n = from; ; n++) if (zeroBits(shareHash(seal, wallet, n)) >= bits) return n;
}

async function world({ desk = 1_000_000n, config = {} } = {}) {
  const chain = makeChain(10);
  const light = fakeLight(chain);
  light.setTip(7);
  const storage = await createMemoryStorage();
  const sol = createFakeSol();
  const { mint } = await sol.createMint({ decimals: 8, label: 'btc' });
  const { mint: mk } = await sol.createMint({ decimals: 6, label: 'merkle' });
  await sol.mintTo({ mint, owner: sol.address(), amount: desk, memo: 'desk' });
  const vault = { reserves: async () => ({ utxos: [{ txid: chain.deposit.txid, height: chain.deposit.height, verified: true }] }) };
  let t = 1_000_000;
  const m = createMining({ storage, sol, token: { mint: () => mint }, lightClient: light, vault, merkleMint: async () => mk, now: () => t, config: { miningMinBits: 6, miningSatsPerBlock: 250n, miningDeskFloorSats: 300_000n, miningMinPayoutSats: 100n, ...config } });
  await m.fund({ sats: config.pool ?? 1_000_000n, how: 'desk' });
  return { chain, light, storage, sol, mint, mk, m, advance: (ms) => { t += ms; } };
}

test('work: a job checks out in full, and any tampering is caught', async () => {
  const w = await world();
  await w.m.tick();
  const job = w.m.job();
  const c = checkJob(job, REGTEST);
  assert.equal(c.ok, true);
  assert.equal(c.root, w.chain.depositRoot);
  assert.equal(c.tipHash, w.light.tip().hash);
  assert.deepEqual(sealOf(job.height, c.tipHash, c.root), w.m._seal(), 'the browser seal equals the round seal');
  const bad = JSON.parse(JSON.stringify(job));
  bad.headers[2] = bad.headers[3];
  assert.equal(checkJob(bad, REGTEST).ok, false);
  const bad2 = JSON.parse(JSON.stringify(job)); bad2.proof.siblings[0] = '11'.repeat(32);
  assert.equal(checkJob(bad2, REGTEST).ok, false);
  assert.equal(checkJob(job).ok, false, 'regtest headers fail mainnet difficulty');
});

test('shares: checked, weighted, never counted twice', async () => {
  const w = await world();
  await w.m.tick();
  const seal = w.m._seal(), h = w.m.job().height, alice = newAddress();
  const code = async (p) => { try { await w.m.submit(p); return 'ok'; } catch (e) { return e.code; } };
  const n = findShare(seal, alice, 8);
  let low = 0n; while (zeroBits(shareHash(seal, alice, low)) >= 6) low++;
  assert.equal(await code({ user: alice, height: h, nonce: String(low), bits: 6 }), 'MINE_LOW');
  const r = await w.m.submit({ user: alice, height: h, nonce: String(n), bits: 8 });
  assert.equal(r.weight, '4');
  assert.equal(await code({ user: alice, height: h, nonce: String(n), bits: 8 }), 'MINE_DUP');
  assert.equal(await code({ user: alice, height: h - 1, nonce: '1', bits: 6 }), 'MINE_STALE');
  assert.equal(await code({ user: alice, height: h, nonce: '1', bits: 3 }), 'MINE_BITS');
  assert.equal(await code({ user: w.sol.address(), height: h, nonce: '1', bits: 6 }), 'MINE_SELF');
  assert.equal(await code({ user: 'nope', height: h, nonce: '1', bits: 6 }), 'MINE_BAD_USER');
  assert.equal(await code({ user: alice, height: h, nonce: '-1', bits: 6 }), 'MINE_NONCE');
  // another wallet cannot reuse alice's nonce: the wallet is inside the hash
  const bob = newAddress();
  assert.equal(await code({ user: bob, height: h, nonce: String(n), bits: 52 }), 'MINE_LOW');
});

test('rounds: a new Bitcoin block closes the round, splits the pot by work, boosts holders, posts the root', async () => {
  const w = await world();
  await w.m.tick();
  const seal = w.m._seal(), h = w.m.job().height;
  const a = newAddress(), b = newAddress();
  // a: 1 share at bits 6 (weight 1). b: 3 shares at bits 6 (weight 3) and holds $MERKLE for the boost
  await w.m.submit({ user: a, height: h, nonce: String(findShare(seal, a, 6)), bits: 6 });
  let n = 0n;
  for (let i = 0; i < 3; i++) { n = findShare(seal, b, 6, n); await w.m.submit({ user: b, height: h, nonce: String(n), bits: 6 }); n++; }
  await w.sol.mintTo({ mint: w.mk, owner: b, amount: 100_000_000_000n, memo: 'hold' });
  assert.equal((await w.m.round()).miners, 2);

  w.light.setTip(8);
  await w.m.tick();
  assert.equal(w.m.job().height, h + 1);
  const [r] = await w.m.rounds();
  assert.equal(r.height, h); assert.equal(r.miners, 2);
  // weights 1 and 3 * 1.5 = 4.5 of 5.5 -> 250 * 1/5.5 = 45, 250 * 4.5/5.5 = 204
  const ya = await w.m.walletStats(a), yb = await w.m.walletStats(b);
  assert.equal(ya.earnedSats, '45'); assert.equal(yb.earnedSats, '204'); assert.equal(yb.boosted, true);
  assert.equal(r.potSats, '249');
  assert.ok(r.anchor.memo.startsWith(`merkle-mine:${h}:${r.root.hash}:249`));
  const p = await w.m.proof(h, b);
  assert.equal(p.proof.amount, '204');
  assert.equal(verifyProof(p.proof, p.round.root).ok, true);

  // an empty round spends nothing
  w.light.setTip(9);
  await w.m.tick();
  const [r2] = await w.m.rounds();
  assert.equal(r2.potSats, '0'); assert.equal(r2.anchor, undefined);
});

test('pot: never dips the desk below its floor, counting what is already owed', async () => {
  const w = await world({ desk: 300_100n });
  await w.m.tick();
  const seal = w.m._seal(), h = w.m.job().height, a = newAddress();
  await w.m.submit({ user: a, height: h, nonce: String(findShare(seal, a, 6)), bits: 6 });
  w.light.setTip(8); await w.m.tick();
  assert.equal((await w.m.walletStats(a)).earnedSats, '100');
  const seal2 = w.m._seal();
  await w.m.submit({ user: a, height: h + 1, nonce: String(findShare(seal2, a, 6)), bits: 6 });
  w.light.setTip(9); await w.m.tick();
  assert.equal((await w.m.walletStats(a)).earnedSats, '100', 'nothing left above the floor');
});

test('payouts: batched once a wallet passes the minimum, paid once even after a crash', async () => {
  const w = await world();
  await w.m.tick();
  const a = newAddress();
  for (let i = 8; i <= 9; i++) {
    const seal = w.m._seal(), h = w.m.job().height;
    await w.m.submit({ user: a, height: h, nonce: String(findShare(seal, a, 6)), bits: 6 });
    w.light.setTip(i); await w.m.tick();
  }
  w.advance(4_000_000); await w.m.payBatch(); // the hourly batch: 500 sats owed > 100 minimum
  assert.equal(BigInt(await w.sol.tokenBalance({ mint: w.mint, owner: a })), 500n);
  const st = await w.m.walletStats(a);
  assert.equal(st.paidSats, '500'); assert.equal(st.owedSats, '0');
  // the paid record is lost: the memo on chain stops a second payment
  await w.storage.kvDel('mine:paid', '000001:' + a);
  w.advance(4_000_000);
  await w.m.payBatch(true);
  assert.equal(BigInt(await w.sol.tokenBalance({ mint: w.mint, owner: a })), 500n);
  assert.equal((await w.m.stats()).paidSats, '500');
});

test('restart: an open round is closed from saved work after the tip moves on', async () => {
  const w = await world();
  await w.m.tick();
  const seal = w.m._seal(), h = w.m.job().height, a = newAddress();
  await w.m.submit({ user: a, height: h, nonce: String(findShare(seal, a, 6)), bits: 6 });
  await w.m.tick(); // saves work
  const m2 = createMining({ storage: w.storage, sol: w.sol, token: { mint: () => w.mint }, lightClient: w.light, vault: { reserves: async () => ({ utxos: [] }) }, config: { miningMinBits: 6, miningSatsPerBlock: 250n, miningMinPayoutSats: 1_000_000n } });
  w.light.setTip(9);
  await m2.tick();
  assert.equal((await m2.walletStats(a)).earnedSats, '250');
  assert.equal(m2.job().height, h + 2);
});

test('pool: rewards stop when the funded pool runs dry, and grow back when it is funded', async () => {
  const w = await world({ config: { pool: 300n } });
  await w.m.tick();
  const a = newAddress();
  const mineOne = async (tipIdx) => { const seal = w.m._seal(), h = w.m.job().height; await w.m.submit({ user: a, height: h, nonce: String(findShare(seal, a, 6)), bits: 6 }); w.light.setTip(tipIdx); await w.m.tick(); };
  await mineOne(8);
  assert.equal((await w.m.walletStats(a)).earnedSats, '250');
  assert.equal((await w.m.round()).poolSats, '50');
  await mineOne(9);
  assert.equal((await w.m.walletStats(a)).earnedSats, '300', 'only what was left');
  assert.equal((await w.m.pool()).leftSats, 0n);
  const f = await w.m.fund({ sats: 1000n, how: 'sol' });
  assert.equal(f.pool.leftSats, 1000n);
  assert.equal((await w.m.stats()).fundedSats, '1300');
});

test('worker: the browser hasher matches the layer for any nonce, and finds real shares', async () => {
  const { midstateOf, hashNonce, zeroBitsOf } = await import('../../public/pages/mine-worker.js');
  const { createHash } = await import('node:crypto');
  const seal = createHash('sha256').update('seal').digest();
  const wallet = newAddress();
  const mid = midstateOf(new Uint8Array(Buffer.concat([seal, Buffer.from((await import('bs58')).default.decode(wallet))])));
  const words = (buf) => Array.from({ length: 8 }, (_, i) => buf.readInt32BE(i * 4));
  for (const n of [0n, 1n, 255n, 65536n, 4294967295n, 4294967296n, 123456789012345n, (1n << 64n) - 1n]) {
    const lo = Number(n & 0xffffffffn) | 0, hi = Number(n >> 32n) | 0;
    const got = hashNonce(mid, lo, hi), want = shareHash(seal, wallet, n);
    assert.deepEqual(got, words(want), 'nonce ' + n);
    assert.equal(zeroBitsOf(got), zeroBits(want));
  }
  // speed check: at least 100k hashes a second in plain JS
  const t = Date.now(); let k = 0;
  while (Date.now() - t < 500) { for (let i = 0; i < 10000; i++) hashNonce(mid, k++, 7); }
  assert.ok(k * 2 > 100_000, 'hash rate ' + k * 2);
  console.log('# worker hash rate per thread', k * 2);
});

test('pool: a funding that slipped the price scale is corrected once, by a new record', async () => {
  const w = await world({ config: { pool: 1n } });
  await w.storage.kvSet('mine:fund', '000002', { k: 2, sats: '235457179898', how: 'sol', note: '2 SOL', at: 1 });
  const m2 = createMining({ storage: w.storage, sol: w.sol, token: { mint: () => w.mint }, lightClient: w.light, vault: { reserves: async () => ({ utxos: [] }) }, config: {} });
  assert.equal((await m2.pool()).leftSats, 235_458n);
  const m3 = createMining({ storage: w.storage, sol: w.sol, token: { mint: () => w.mint }, lightClient: w.light, vault: { reserves: async () => ({ utxos: [] }) }, config: {} });
  assert.equal((await m3.pool()).leftSats, 235_458n, 'not corrected twice');
  assert.equal((await w.storage.kvList('mine:fund', { limit: 100 })).length, 3);
});
