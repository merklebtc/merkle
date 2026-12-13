import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import bs58 from 'bs58';
import { createMemoryStorage } from '../storage/index.js';
import { createFakeSol, newAddress } from '../solana/fake.js';
import { buildTree, proofFor, verifyProof, leafHash, nodeHash } from './tree.js';
import { createSolvency, anchorMemo, NS_ANCHOR } from './index.js';
import { verifyLiabilityProof, rootOfLeaves, base58Decode } from '../../public/sdk/merkle.js';

const rows = (n, base = 1000n) => Array.from({ length: n }, (_, i) => ({ owner: newAddress(), amount: base + BigInt(i) * 7n }));

test('tree: every proof verifies and the root sums every balance, for 1 to 33 leaves', () => {
  for (let n = 1; n <= 33; n++) {
    const r = rows(n);
    const t = buildTree(r);
    const total = r.reduce((a, x) => a + x.amount, 0n);
    assert.equal(t.root.sum, total, 'sum n=' + n);
    const root = { hash: t.root.hash.toString('hex'), sum: t.root.sum.toString() };
    for (const x of r) {
      const p = proofFor(t, x.owner);
      assert.equal(p.amount, x.amount.toString());
      assert.ok(p.path.length <= Math.ceil(Math.log2(n)) + 1);
      assert.equal(verifyProof(p, root).ok, true, `n=${n}`);
    }
  }
});

test('tree: the hash rules are exactly as written', () => {
  const a = { owner: newAddress(), amount: 5n }, b = { owner: newAddress(), amount: 9n };
  const t = buildTree([a, b]);
  const [l, r] = Buffer.compare(Buffer.from(bs58.decode(a.owner)), Buffer.from(bs58.decode(b.owner))) < 0 ? [a, b] : [b, a];
  const u = (v) => { const x = Buffer.alloc(8); x.writeBigUInt64BE(v); return x; };
  const lh = createHash('sha256').update(Buffer.concat([Buffer.from([0]), Buffer.from(bs58.decode(l.owner)), u(l.amount)])).digest();
  const rh = createHash('sha256').update(Buffer.concat([Buffer.from([0]), Buffer.from(bs58.decode(r.owner)), u(r.amount)])).digest();
  assert.deepEqual(leafHash(l.owner, l.amount), lh);
  const root = createHash('sha256').update(Buffer.concat([Buffer.from([1]), lh, u(l.amount), rh, u(r.amount)])).digest();
  assert.deepEqual(t.root.hash, root);
  assert.deepEqual(nodeHash({ hash: lh, sum: l.amount }, { hash: rh, sum: r.amount }), root);
  assert.equal(t.root.sum, 14n);
});

test('tree: tampering with a balance, a sum, a side or the owner is caught', () => {
  const r = rows(11);
  const t = buildTree(r);
  const root = { hash: t.root.hash.toString('hex'), sum: t.root.sum.toString() };
  const p = proofFor(t, r[4].owner);
  const clone = () => JSON.parse(JSON.stringify(p));
  let q = clone(); q.amount = String(BigInt(q.amount) + 1n); assert.equal(verifyProof(q, root).ok, false);
  q = clone(); q.path[0].sum = String(BigInt(q.path[0].sum) - 1n); assert.equal(verifyProof(q, root).ok, false);
  q = clone(); q.path[0].side = q.path[0].side === 'L' ? 'R' : 'L'; assert.equal(verifyProof(q, root).ok, false);
  q = clone(); q.owner = r[5].owner; assert.equal(verifyProof(q, root).ok, false);
  q = clone(); q.path[0].sum = '-5'; assert.equal(verifyProof(q, root).ok, false);
  q = clone(); q.path.pop(); assert.equal(verifyProof(q, root).ok, false);
  assert.equal(verifyProof(p, { ...root, sum: String(BigInt(root.sum) - 1n) }).ok, false, 'a root claiming less is caught');
});

test('tree: merges one owner, drops zero, rejects negatives, empty is zero', () => {
  const o = newAddress();
  const t = buildTree([{ owner: o, amount: 3n }, { owner: o, amount: 4n }, { owner: newAddress(), amount: 0n }]);
  assert.equal(t.leaves.length, 1); assert.equal(t.root.sum, 7n);
  assert.throws(() => buildTree([{ owner: o, amount: -1n }]));
  assert.throws(() => buildTree([{ owner: 'nope', amount: 1n }]));
  assert.equal(buildTree([]).root.sum, 0n);
  assert.equal(proofFor(t, newAddress()), null);
});

test('sdk: the browser verifier and root builder agree with the layer', async () => {
  const r = rows(19);
  const t = buildTree(r);
  const root = { hash: t.root.hash.toString('hex'), sum: t.root.sum.toString() };
  for (const x of r.slice(0, 6)) assert.equal((await verifyLiabilityProof(proofFor(t, x.owner), root)).ok, true);
  const bad = proofFor(t, r[0].owner); bad.amount = '1';
  assert.equal((await verifyLiabilityProof(bad, root)).ok, false);
  assert.deepEqual(await rootOfLeaves([...r].reverse()), root);
  for (let i = 0; i < 20; i++) { const a = newAddress(); assert.deepEqual(Buffer.from(base58Decode(a)), Buffer.from(bs58.decode(a))); }
  assert.deepEqual(Buffer.from(base58Decode('1111111111111111111111111111111')), Buffer.alloc(31)); // leading zero bytes kept
});

async function world({ reserve = 100_000n, active = true } = {}) {
  const storage = await createMemoryStorage();
  const sol = createFakeSol();
  const { mint } = await sol.createMint({ decimals: 8, label: 'btc-token' });
  let reserveSats = reserve;
  const vault = { reserves: async () => ({ sats: reserveSats.toString() }) };
  const token = { mint: () => mint };
  const lightClient = { tip: () => ({ height: 979672, hash: 'ab'.repeat(32) }) };
  let t = 1_000_000;
  const logs = [];
  const s = createSolvency({ storage, sol, token, vault, lightClient, isActive: async () => active, now: () => t, log: (m) => logs.push(m), snapshot: async (m) => sol.holdersOf(m) });
  return { storage, sol, mint, s, logs, setReserve: (v) => { reserveSats = v; }, advance: (ms) => { t += ms; } };
}

test('solvency: snapshots every balance, posts the root on Solana once, proves each holder', async () => {
  const w = await world();
  const users = [newAddress(), newAddress(), newAddress()];
  await w.sol.mintTo({ mint: w.mint, owner: users[0], amount: 40_000n, memo: 'credit:a' });
  await w.sol.mintTo({ mint: w.mint, owner: users[1], amount: 25_000n, memo: 'credit:b' });
  await w.sol.mintTo({ mint: w.mint, owner: w.sol.address(), amount: 5_000n, memo: 'credit:c' });
  const r = await w.s.tick();
  assert.equal(r.state, 'snapshot'); assert.equal(r.k, 1);
  const st = await w.s.status();
  assert.equal(st.liabilitiesSats, '70000'); assert.equal(st.supplySats, '70000'); assert.equal(st.reserveSats, '100000');
  assert.equal(st.solvent, true); assert.equal(st.holders, 3); assert.equal(st.btcHeight, 979672);
  assert.equal(st.anchor.memo, anchorMemo(st));
  assert.ok(w.sol.txs().some((x) => x.memos.includes(st.anchor.memo)));

  for (const [u, amt] of [[users[0], '40000'], [users[1], '25000']]) {
    const { proof, snapshot } = await w.s.proof(u);
    assert.equal(proof.amount, amt);
    assert.equal(verifyProof(proof, snapshot.root).ok, true);
    assert.equal((await verifyLiabilityProof(proof, snapshot.root)).ok, true);
  }
  assert.equal((await w.s.proof(users[2])).proof, null, 'a wallet with no BTC has no leaf');

  // nothing moved: no new snapshot, no new memo
  const memos = w.sol.txs().length;
  assert.equal((await w.s.tick()).state, 'current');
  assert.equal(w.sol.txs().length, memos);

  // a transfer changes the root: snapshot 2
  w.sol.userTransfer({ from: users[0], mint: w.mint, to: users[2], amount: 1_000n });
  assert.equal((await w.s.tick()).k, 2);
  assert.equal((await w.s.proof(users[2])).proof.amount, '1000');
  assert.equal((await w.s.proof(users[0], 1)).proof.amount, '40000', 'old snapshots stay provable');
  const all = await w.s.leaves(2);
  assert.deepEqual(await rootOfLeaves(all.leaves.map(([owner, amount]) => ({ owner, amount }))), all.snapshot.root);
  assert.equal((await w.s.history()).length, 2);

  // a day later with nothing moved: a fresh snapshot all the same
  w.advance(7 * 3600_000);
  assert.equal((await w.s.tick()).k, 3);
});

test('solvency: flags liabilities above reserves', async () => {
  const w = await world({ reserve: 10_000n });
  await w.sol.mintTo({ mint: w.mint, owner: newAddress(), amount: 12_000n, memo: 'credit:x' });
  await w.s.tick();
  const st = await w.s.status();
  assert.equal(st.solvent, false);
  assert.ok(w.logs.some((l) => /pass reserves/.test(l)));
});

test('solvency: a snapshot that does not match supply is never written', async () => {
  const w = await world();
  await w.sol.mintTo({ mint: w.mint, owner: newAddress(), amount: 500n, memo: 'credit:y' });
  const storage = await createMemoryStorage();
  const s = createSolvency({ storage, sol: w.sol, token: { mint: () => w.mint }, vault: { reserves: async () => ({ sats: '1000' }) }, snapshot: async () => ({ slot: 1, rows: [{ owner: newAddress(), amount: 499n }] }) });
  assert.equal((await s.tick()).state, 'moving');
  assert.deepEqual(await s.history(), []);
});

test('solvency: no memo while the gate is closed, and a crash before the anchor record posts it once later', async () => {
  const w = await world({ active: false });
  await w.sol.mintTo({ mint: w.mint, owner: newAddress(), amount: 900n, memo: 'credit:z' });
  await w.s.tick();
  assert.equal((await w.s.status()).anchor, undefined);
  const before = w.sol.txs().length;

  // the gate opens: the next tick anchors the existing snapshot
  const s2 = createSolvency({ storage: w.storage, sol: w.sol, token: { mint: () => w.mint }, vault: { reserves: async () => ({ sats: '100000' }) }, isActive: async () => true, snapshot: async (m) => w.sol.holdersOf(m), now: () => 1_000_000 });
  await s2.tick();
  assert.equal(w.sol.txs().length, before + 1);
  const a = (await s2.status()).anchor;
  assert.ok(a.signature);

  // the record is lost after the memo landed: the memo on chain is adopted, never sent twice
  await w.storage.kvDel(NS_ANCHOR, '000001');
  await s2.tick();
  assert.equal(w.sol.txs().length, before + 1);
  assert.equal((await s2.status()).anchor.signature, a.signature);
});
