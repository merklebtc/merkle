import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStorage } from '../storage/index.js';
import { createHolders, splitRound, NS_ROUND, NS_PAID } from './index.js';
const NOB = { holdersBonusSats: 0n };

test('splitRound: pro rata, rounds down, skips dust, never over the pool', () => {
  const out = splitRound([{ owner: 'a', amount: 600n }, { owner: 'b', amount: 300n }, { owner: 'c', amount: 100n }], 10_000n, 1_500n);
  assert.deepEqual(out, [{ owner: 'a', sats: 6000n }, { owner: 'b', sats: 3000n }]);
  assert.ok(out.reduce((s, p) => s + p.sats, 0n) <= 10_000n);
});

function world({ platformSats = 20_000n, held = 1_000_000n, active = 'CA' } = {}) {
  const sent = [];
  const sol = {
    ready: async () => {}, address: () => 'DEV',
    tokenBalance: async () => held - sent.reduce((s, x) => s + x.amount, 0n),
    transfer: async (a) => { if (sent.some((x) => x.memo === a.memo)) return { signature: 'dup' }; sent.push(a); return { signature: 'sig' + sent.length }; },
  };
  const launcher = { coins: async () => [{ mint: 'COIN1' }], feeTotals: async () => ({ platformSats }) };
  const token = { ensureMint: async () => ({ mint: 'BTCMINT' }) };
  const merkleCoin = { activeCa: async () => active };
  const snapshot = async () => [{ owner: 'DEV', amount: 999_000_000_000_000n }, { owner: 'alice', amount: 300_000_000_000n }, { owner: 'bob', amount: 100_000_000_000n }, { owner: 'dust', amount: 1n }];
  return { sent, sol, launcher, token, merkleCoin, snapshot };
}

test('holders: pays the protocol share to holders, skips the dev wallet and dust holders, once', async () => {
  const storage = await createMemoryStorage();
  const w = world();
  const h = createHolders({ storage, ...w, snapshot: w.snapshot, config: NOB });
  const r = await h.tick();
  assert.equal(r.state, 'paid');
  assert.deepEqual(w.sent.map((s) => [s.to, s.amount]), [['alice', 15_000n], ['bob', 5_000n]]);
  assert.ok(w.sent.every((s) => s.mint === 'BTCMINT' && s.memo.startsWith('holders:1:')));
  // nothing new earned: nothing paid again
  assert.equal((await h.tick()).state, 'waiting');
  assert.equal(w.sent.length, 2);
  const st = await h.status();
  assert.equal(st.paidSats, '20000'); assert.equal(st.holdersPaid, 2);
  assert.equal((await h.paidTo('alice')).paidSats, '15000');
});

test('holders: a crash mid round finishes the same round without paying anyone twice', async () => {
  const storage = await createMemoryStorage();
  const w = world();
  let fail = true;
  const orig = w.sol.transfer;
  w.sol.transfer = async (a) => { if (fail && a.to === 'bob') { fail = false; throw new Error('rpc down'); } return orig(a); };
  const h = createHolders({ storage, ...w, snapshot: w.snapshot, config: NOB });
  assert.equal((await h.tick()).state, 'error');
  assert.equal(w.sent.length, 1);
  await h.tick();
  assert.deepEqual(w.sent.map((s) => s.to), ['alice', 'bob']);
  assert.equal((await storage.kvList(NS_ROUND, {})).length, 1);
  assert.equal((await storage.kvList(NS_PAID, {})).length, 2);
});

test('holders: idle until the coin is live, never pays more than the wallet holds', async () => {
  const storage = await createMemoryStorage();
  let w = world({ active: null });
  assert.equal((await createHolders({ storage, ...w, snapshot: w.snapshot, config: NOB }).tick()).state, 'idle');
  w = world({ held: 4_000n });
  await createHolders({ storage, ...w, snapshot: w.snapshot, config: NOB }).tick();
  assert.ok(w.sent.reduce((s, x) => s + x.amount, 0n) <= 4_000n);
});

test('holders: small shares build up across rounds and are paid once they pass the minimum', async () => {
  const storage = await createMemoryStorage();
  let platform = 600n;
  const w = world();
  w.launcher.feeTotals = async () => ({ platformSats: platform });
  const h = createHolders({ storage, ...w, snapshot: w.snapshot, config: { holdersBonusSats: 0n } });
  // 600 sats: alice 450, bob 150, both under 500: credited, not paid
  let r = await h.tick();
  assert.equal(r.state, 'paid'); assert.equal(r.paid, 0);
  assert.equal(w.sent.length, 0);
  // another 600: alice now owed 900, paid in full; bob 300, still waiting
  platform = 1200n;
  r = await h.tick();
  assert.deepEqual(w.sent.map((s) => [s.to, s.amount]), [['alice', 900n]]);
  platform = 2400n;
  await h.tick();
  // bob reaches 600 and is paid everything owed; alice gets her new 900
  const byTo = (o) => w.sent.filter((s) => s.to === o).reduce((a, s) => a + s.amount, 0n);
  assert.equal(byTo('bob'), 600n);
  assert.equal(byTo('alice'), 1800n);
  // nothing new: nothing paid twice
  const n = w.sent.length;
  await h.tick();
  assert.equal(w.sent.length, n);
});

test('holders: the one time bonus is added to the pool once', async () => {
  const storage = await createMemoryStorage();
  const w = world({ platformSats: 7_700n });
  const h = createHolders({ storage, ...w, snapshot: w.snapshot, config: { holdersBonusSats: 7_700n } });
  await h.tick();
  assert.equal(w.sent.reduce((a, s) => a + s.amount, 0n), 15_400n);
  await h.tick();
  assert.equal(w.sent.reduce((a, s) => a + s.amount, 0n), 15_400n);
});
