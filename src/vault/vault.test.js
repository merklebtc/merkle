import { test } from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import { createMemoryStorage } from '../storage/index.js';
import { createMemoryBacking } from '../storage/memdb.js';
import { walletFromSecret, fromHex, toHex } from '../btc/taproot.js';
import { createVault, depositSecret, verifyPayoutTx, scriptForAddress, payoutVbytes } from './index.js';
import { createTestChain, createTestLightClient } from './testchain.js';

const SECRET = fromHex('11'.repeat(32));
const userA = bs58.encode(fromHex('aa'.repeat(32)));
const userB = bs58.encode(fromHex('bb'.repeat(32)));
const DEST_TR = walletFromSecret(fromHex('22'.repeat(32)), 'mainnet').address;
const DEST_WPKH = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
const quiet = { info() {}, warn() {} };

async function setup({ active = true, backing = createMemoryBacking(), chain = createTestChain(), lc, config = {} } = {}) {
  const storage = await createMemoryStorage({}, backing);
  const lightClient = lc || createTestLightClient(chain);
  const vault = createVault({ storage, config, log: quiet, btc: chain, lightClient, isActive: async () => active, vaultSecret: SECRET });
  return { storage, chain, lightClient, vault, backing };
}

// collects prevouts for a saved payout and checks signatures + amounts independently
async function checkSigned(storage, id, expect) {
  const signed = await storage.kvGet('vault:paytx', id);
  const prevouts = signed.inputs.map((i) => ({ script: scriptForAddress(i.address), sats: BigInt(i.sats) }));
  const r = verifyPayoutTx({ hex: signed.hex, prevouts });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.txid, signed.txid);
  assert.equal(r.feeSats, BigInt(signed.feeSats));
  assert.equal(toHex(r.outputs[0].script), toHex(scriptForAddress(expect.address)));
  assert.equal(r.outputs[0].sats, expect.sats);
  if (r.outputs.length === 2) assert.ok(r.outputs[1].sats > 546n);
  // fee covers the real size at the requested rate
  assert.ok(Number(r.feeSats) >= Math.ceil(r.vsize * signed.feeRate), `fee ${r.feeSats} vs vsize ${r.vsize}`);
  // a wrong prevout amount breaks the signature (BIP341 commits to every input amount)
  const wrongAmounts = prevouts.map((p, i) => ({ ...p, sats: i === 0 ? p.sats + 1n : p.sats }));
  assert.equal(verifyPayoutTx({ hex: signed.hex, prevouts: wrongAmounts }).ok, false);
  return { signed, r };
}

test('deposit addresses are deterministic, distinct, mainnet taproot, and match the child secret', async () => {
  const { vault, storage } = await setup();
  const a1 = (await vault.depositAddress(userA)).address;
  const a2 = (await vault.depositAddress(userA)).address;
  const b = (await vault.depositAddress(userB)).address;
  assert.equal(a1, a2);
  assert.notEqual(a1, b);
  assert.match(a1, /^bc1p[02-9ac-hj-np-z]{58}$/);
  assert.equal(a1, walletFromSecret(depositSecret(SECRET, userA), 'mainnet').address);
  assert.equal(vault.reserveAddress(), walletFromSecret(SECRET, 'mainnet').address);
  assert.notEqual(vault.reserveAddress(), a1);
  // a second vault over fresh storage derives the same address
  const other = await setup();
  assert.equal((await other.vault.depositAddress(userA)).address, a1);
  assert.deepEqual((await storage.kvGet('vault:addr', a1)).owner, userA);
  await assert.rejects(vault.depositAddress('not-a-key'), /invalid Solana address/);
});

test('deposits are recorded once and verified only with SPV ok and enough confirmations', async () => {
  const chain = createTestChain();
  const refuse = new Set();
  const lc = createTestLightClient(chain, { refuse });
  const { vault, storage } = await setup({ chain, lc });
  const addr = (await vault.depositAddress(userA)).address;
  const t1 = chain.fund(addr, 50_000n);
  const t2 = chain.fund(vault.reserveAddress(), 70_000n);
  const t3 = chain.fund(addr, 30_000n);
  refuse.add(t3);

  await vault.scan();
  let pc = await vault.pendingCredits();
  assert.equal(pc.length, 3);
  assert.ok(pc.every((p) => p.verified === false));

  chain.mineBlocks(1); // 1 confirmation: below default 2
  await vault.scan();
  pc = await vault.pendingCredits();
  assert.ok(pc.every((p) => p.verified === false));

  chain.mineBlocks(1);
  await vault.scan();
  await vault.scan(); // second scan writes nothing new
  pc = await vault.pendingCredits();
  const byTx = Object.fromEntries(pc.map((p) => [p.txid, p]));
  assert.equal(byTx[t1].verified, true);
  assert.equal(byTx[t1].owner, userA);
  assert.equal(byTx[t1].sats, 50_000n);
  assert.equal(byTx[t1].confirmations, 2);
  assert.equal(byTx[t2].owner, 'reserve');
  assert.equal(byTx[t2].verified, true);
  assert.equal(byTx[t3].verified, false, 'proof refused by the light client');
  assert.equal((await storage.kvList('vault:dep')).length, 3);
  await assert.rejects(vault.markCredited(`${t3}:0`, { mintSignature: 'sig3' }), /not verified/);
});

test('credit is recorded once only', async () => {
  const { vault, chain, storage } = await setup();
  const addr = (await vault.depositAddress(userA)).address;
  const t = chain.fund(addr, 40_000n);
  chain.mineBlocks(2);
  await vault.scan();
  const id = `${t}:0`;
  const r = await vault.markCredited(id, { mintSignature: 'mintsig1' });
  assert.equal(r.sats, '40000');
  assert.equal((await vault.markCredited(id, { mintSignature: 'mintsig1' })).already, true);
  await assert.rejects(vault.markCredited(id, { mintSignature: 'other' }), /already credited/);
  assert.equal((await vault.pendingCredits()).length, 0);
  assert.equal((await storage.kvGet('vault:credit', id)).mintSignature, 'mintsig1');
  assert.equal((await vault.reserves()).creditedSats, 40_000n);
});

test('payout signs inputs from reserve and deposit addresses, change to reserve, verifies when re parsed', async () => {
  const { vault, chain, storage } = await setup();
  const addr = (await vault.depositAddress(userA)).address;
  chain.fund(addr, 60_000n);
  chain.fund(vault.reserveAddress(), 50_000n);
  chain.mineBlocks(2);
  await vault.scan();
  const res = await vault.payout({ id: 'p1', address: DEST_WPKH, sats: 100_000n, feeRate: 3 });
  assert.match(res.txid, /^[0-9a-f]{64}$/);
  const { signed, r } = await checkSigned(storage, 'p1', { address: DEST_WPKH, sats: 100_000n });
  assert.equal(signed.inputs.length, 2);
  assert.equal(new Set(signed.inputs.map((i) => i.address)).size, 2);
  assert.equal(r.outputs.length, 2);
  assert.equal(toHex(r.outputs[1].script), toHex(scriptForAddress(vault.reserveAddress())));
  assert.equal(res.feeSats, r.feeSats);
  // chain accepted it; change shows up as change, never as a deposit to credit
  chain.mineBlocks(2);
  await vault.scan();
  assert.equal((await vault.pendingCredits()).filter((p) => p.txid === res.txid).length, 0);
  const rs = await vault.reserves();
  assert.equal(rs.paidOutSats, 100_000n);
  assert.equal(rs.sats, r.outputs[1].sats);
  assert.equal(rs.utxos.length, 1);
});

test('payout is idempotent across a simulated restart and rebroadcasts the same raw tx', async () => {
  const chain = createTestChain();
  const backing = createMemoryBacking();
  const one = await setup({ chain, backing });
  chain.fund(one.vault.reserveAddress(), 200_000n);
  chain.mineBlocks(3);
  await one.vault.scan();
  chain.failNextBroadcast(1);
  await assert.rejects(one.vault.payout({ id: 'redeem-9', address: DEST_TR, sats: 25_000n, feeRate: 2 }), /endpoints failed/);
  const saved = await one.storage.kvGet('vault:paytx', 'redeem-9');
  assert.ok(saved?.hex, 'signed tx saved before broadcast');
  assert.equal(await one.storage.kvGet('vault:paysent', 'redeem-9'), null);

  // restart: new storage adapter over the same backing, new vault
  const two = await setup({ chain, backing });
  const r1 = await two.vault.payout({ id: 'redeem-9', address: DEST_TR, sats: 25_000n, feeRate: 2 });
  assert.equal(r1.txid, saved.txid);
  const r2 = await two.vault.payout({ id: 'redeem-9', address: DEST_TR, sats: 25_000n, feeRate: 2 }); // "already" = success
  assert.equal(r2.txid, saved.txid);
  const hexes = new Set(chain.st.broadcasts.map((b) => b.hex));
  assert.equal(hexes.size, 1, 'only one raw tx ever broadcast');
  assert.equal(chain.st.broadcasts.length, 3);
  await assert.rejects(two.vault.payout({ id: 'redeem-9', address: DEST_TR, sats: 26_000n }), /different details/);
  await checkSigned(two.storage, 'redeem-9', { address: DEST_TR, sats: 25_000n });
  assert.equal((await two.vault.reserves()).paidOutSats, 25_000n);
});

test('never spends inscription outputs (<= 1000 sats or flagged in ord:utxo)', async () => {
  const { vault, chain, storage } = await setup();
  const R = vault.reserveAddress();
  const small = chain.fund(R, 1000n);
  const flagged = chain.fund(R, 80_000n);
  const ok = chain.fund(R, 30_000n);
  await storage.kvSet('ord:utxo', `${flagged}:0`, { inscriptionId: `${'cd'.repeat(32)}i0` });
  chain.mineBlocks(2);
  await vault.scan();
  await assert.rejects(vault.payout({ id: 'big', address: DEST_TR, sats: 40_000n, feeRate: 1 }), (e) => e.code === 'INSUFFICIENT_FUNDS' && e.availableSats === 30_000n);
  await vault.payout({ id: 'fits', address: DEST_TR, sats: 20_000n, feeRate: 1 });
  const signed = await storage.kvGet('vault:paytx', 'fits');
  assert.deepEqual(signed.inputs.map((i) => i.txid), [ok]);
  assert.ok(!signed.inputs.some((i) => i.txid === small || i.txid === flagged));
});

test('change above dust goes to reserve; change at or below dust is left to the fee', async () => {
  const { vault, chain, storage } = await setup();
  chain.fund(vault.reserveAddress(), 10_000n);
  chain.mineBlocks(2);
  await vault.scan();
  // 1 input, p2tr dest, no change: vbytes
  const vbNo = payoutVbytes(1, [34]);
  const sats = 10_000n - BigInt(vbNo) - 300n; // leftover 300 sats after fee: would be dust change
  const res = await vault.payout({ id: 'dusty', address: DEST_TR, sats, feeRate: 1 });
  const { r } = await checkSigned(storage, 'dusty', { address: DEST_TR, sats });
  assert.equal(r.outputs.length, 1);
  assert.equal(res.feeSats, 10_000n - sats);
});

test('refuses insufficient funds, unverified funds, bad addresses, inactive gate', async () => {
  const chain = createTestChain();
  const off = await setup({ chain, active: false });
  chain.fund(off.vault.reserveAddress(), 5_000n);
  await off.vault.scan(); // read only scan works while inactive
  await assert.rejects(off.vault.payout({ id: 'x', address: DEST_TR, sats: 1_000n }), /not active/);
  assert.equal(await off.storage.kvGet('vault:pay', 'x'), null);

  const { vault } = await setup({ chain });
  await assert.rejects(vault.payout({ id: 'u', address: DEST_TR, sats: 1_000n, feeRate: 1 }), /insufficient/); // unconfirmed
  chain.mineBlocks(2);
  await vault.scan();
  await assert.rejects(vault.payout({ id: 'v', address: DEST_TR, sats: 4_990n, feeRate: 1 }), /insufficient/);
  await assert.rejects(vault.payout({ id: 'w', address: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', sats: 1_000n }), /invalid Bitcoin address/);
  await assert.rejects(vault.payout({ id: 'w2', address: 'bc1qnotanaddress', sats: 1_000n }), /invalid Bitcoin address/);
  await assert.rejects(vault.payout({ id: 'w3', address: DEST_TR, sats: 500n }), /below dust/);
});

test('two payouts never double spend the same coin; status and tick are plain JSON', async () => {
  const { vault, chain, storage } = await setup();
  chain.fund(vault.reserveAddress(), 30_000n);
  chain.fund(vault.reserveAddress(), 30_000n);
  chain.mineBlocks(2);
  await vault.scan();
  const [a, b] = await Promise.all([
    vault.payout({ id: 'a', address: DEST_TR, sats: 20_000n, feeRate: 1 }),
    vault.payout({ id: 'b', address: DEST_TR, sats: 20_000n, feeRate: 1 }),
  ]);
  assert.notEqual(a.txid, b.txid);
  const ia = (await storage.kvGet('vault:paytx', 'a')).inputs.map((i) => `${i.txid}:${i.vout}`);
  const ib = (await storage.kvGet('vault:paytx', 'b')).inputs.map((i) => `${i.txid}:${i.vout}`);
  assert.equal(ia.filter((x) => ib.includes(x)).length, 0);
  const t = await vault.tick();
  assert.ok(t);
  const st = vault.status();
  JSON.stringify(st);
  assert.equal(typeof st.verifiedSats, 'string');
  assert.equal(st.reserveAddress, vault.reserveAddress());
});

// ---------------------------------------------------------------- reorgs (d)

test('recheck: a verified deposit whose proof stops checking is written as a reorg and leaves every total', async () => {
  const chain = createTestChain();
  const refuse = new Set();
  const lc = createTestLightClient(chain, { refuse });
  const { vault, storage } = await setup({ chain, lc });
  const addr = (await vault.depositAddress(userA)).address;
  const good = chain.fund(addr, 50_000n);
  const bad = chain.fund(addr, 30_000n);
  chain.mineBlocks(2);
  await vault.tick();
  assert.equal((await vault.reserves()).sats, 80_000n);
  await vault.markCredited(`${bad}:0`, { mintSignature: 'mint-bad' });
  // the block holding `bad` is reorged away: the light client no longer proves it
  refuse.add(bad);
  const r1 = await vault.recheckDeposit(`${bad}:0`);
  assert.equal(r1.ok, false);
  assert.equal(await storage.kvGet('vault:reorg', `${bad}:0`), null, 'one failure only holds it');
  await vault.tick(); // second strike in a row
  const rec = await storage.kvGet('vault:reorg', `${bad}:0`);
  assert.ok(rec, 'insert only reorg record');
  assert.equal(rec.credited, true);
  assert.equal(rec.creditedSats, '30000');
  const res = await vault.reserves();
  assert.equal(res.sats, 50_000n, 'left out of verified totals');
  assert.equal(res.reorgedSats, 30_000n);
  const st = vault.status();
  assert.equal(st.reorgs.length, 1);
  assert.equal(st.reorgs[0].id, `${bad}:0`);
  JSON.stringify(st);
  // re verification never resurrects it, it is never spendable, and it can not be credited again
  refuse.delete(bad);
  await vault.tick();
  assert.equal((await vault.reserves()).sats, 50_000n);
  await assert.rejects(vault.payout({ id: 'all', address: DEST_TR, sats: 70_000n, feeRate: 1 }), /insufficient/);
  // final after depositFinalConfirmations: no more light client calls for `good`
  chain.mineBlocks(5);
  await vault.tick();
  assert.ok(await storage.kvGet('vault:final', `${good}:0`));
  const calls = lc.calls;
  await vault.tick();
  assert.equal(lc.calls, calls, 'final deposits are not rechecked');
});

test('recheck: an uncredited deposit that fails re verification is never offered for credit', async () => {
  const chain = createTestChain();
  const refuse = new Set();
  const lc = createTestLightClient(chain, { refuse });
  const { vault } = await setup({ chain, lc, config: { reorgStrikes: 1 } });
  const addr = (await vault.depositAddress(userA)).address;
  const t = chain.fund(addr, 40_000n);
  chain.mineBlocks(2);
  await vault.scan();
  assert.equal((await vault.pendingCredits())[0].verified, true);
  refuse.add(t);
  await vault.recheck();
  const pc = await vault.pendingCredits();
  assert.equal(pc[0].verified, false);
  assert.equal(pc[0].reorged, true);
  await assert.rejects(vault.markCredited(`${t}:0`, { mintSignature: 'm' }), /left the best chain/);
});

// ---------------------------------------------------------------- stuck payouts (e)

test('stuck payouts: listed with txid and age after payoutStuckMs, the saved raw tx is rebroadcast, cleared once confirmed', async () => {
  const chain = createTestChain();
  let t = 1_000_000;
  const storage = await createMemoryStorage({}, createMemoryBacking());
  const vault = createVault({ storage, config: { payoutStuckMs: 60_000 }, log: quiet, now: () => t, btc: chain, lightClient: createTestLightClient(chain), isActive: async () => true, vaultSecret: SECRET });
  chain.fund(vault.reserveAddress(), 100_000n);
  chain.mineBlocks(2);
  await vault.scan();
  const p = await vault.payout({ id: 'slow', address: DEST_TR, sats: 20_000n, feeRate: 1 });
  await vault.tick();
  assert.equal(vault.status().stuckPayouts, undefined);
  assert.equal(vault.status().unconfirmedPayouts, 1);
  t += 61_000;
  const before = chain.st.broadcasts.length;
  await vault.tick();
  const st = vault.status();
  assert.deepEqual(st.stuckPayouts.map((x) => [x.id, x.txid]), [['slow', p.txid]]);
  assert.ok(st.stuckPayouts[0].ageMs >= 61_000);
  assert.ok(chain.st.broadcasts.length > before, 'rebroadcast');
  assert.equal(new Set(chain.st.broadcasts.map((b) => b.hex)).size, 1, 'always the same raw tx');
  chain.mineBlocks(1);
  await vault.tick();
  assert.equal(vault.status().stuckPayouts, undefined);
  assert.equal(vault.status().unconfirmedPayouts, undefined);
  assert.ok(await storage.kvGet('vault:payconf', 'slow'));
});

// ---------------------------------------------------------------- fee inside the budget (g)

test('feeIncluded: the fee comes out of the budget, total leaving the vault is at most the budget, cap refuses before signing', async () => {
  const { vault, chain, storage } = await setup();
  const R = vault.reserveAddress();
  chain.fund(R, 100_000n);
  chain.fund(R, 7_000n);
  chain.mineBlocks(2);
  await vault.scan();
  const own = new Set([R]);
  // quote first (what a caller does before burning)
  const q = await vault.payoutQuote({ address: DEST_WPKH, sats: 10_000n, feeIncluded: true, feeRate: 3 });
  assert.equal(q.ok, true);
  assert.equal(q.sendSats + q.feeSats, 10_000n);
  const r = await vault.payout({ id: 'y1', address: DEST_WPKH, sats: 10_000n, feeIncluded: true, maxFeeSats: 2_000n, feeRate: 3 });
  assert.equal(r.sentSats, q.sendSats);
  assert.equal(r.feeSats, q.feeSats);
  assert.equal(chain.leaving(r.txid, own), 10_000n, 'destination + fee == budget');
  const { r: parsed } = await checkSigned(storage, 'y1', { address: DEST_WPKH, sats: q.sendSats });
  assert.equal(parsed.feeSats, r.feeSats);
  // over the cap: refused, nothing signed, nothing broadcast
  const n = chain.st.broadcasts.length;
  await assert.rejects(vault.payout({ id: 'y2', address: DEST_WPKH, sats: 5_000n, feeIncluded: true, maxFeeSats: 50n, feeRate: 3 }), (e) => e.code === 'FEE_OVER_CAP' && e.feeSats > 50n);
  assert.equal(await storage.kvGet('vault:paytx', 'y2'), null);
  assert.equal(chain.st.broadcasts.length, n);
  assert.equal((await vault.payoutQuote({ address: DEST_WPKH, sats: 5_000n, feeIncluded: true, maxFeeSats: 50n, feeRate: 3 })).code, 'FEE_OVER_CAP');
  // a budget whose fee leaves dust for the destination is refused
  await assert.rejects(vault.payout({ id: 'y3', address: DEST_TR, sats: 700n, feeIncluded: true, feeRate: 3 }), (e) => e.code === 'AMOUNT_TOO_SMALL');
  // property: many budgets and rates, total leaving never exceeds the budget
  for (const sats of [1_000n, 3_333n, 6_999n, 7_000n, 7_100n, 12_345n, 16_000n]) {
    const fresh = await setup();
    fresh.chain.fund(fresh.vault.reserveAddress(), 7_000n);
    fresh.chain.fund(fresh.vault.reserveAddress(), 9_000n);
    fresh.chain.mineBlocks(2);
    await fresh.vault.scan();
    for (const rate of [1, 2, 5]) {
      let res;
      try { res = await fresh.vault.payout({ id: `p${sats}-${rate}`, address: DEST_TR, sats, feeIncluded: true, feeRate: rate }); } catch (e) { assert.ok(['INSUFFICIENT_FUNDS', 'AMOUNT_TOO_SMALL'].includes(e.code), e.message); continue; }
      assert.ok(fresh.chain.leaving(res.txid, new Set([fresh.vault.reserveAddress()])) <= sats);
      assert.equal(res.sentSats + res.feeSats, sats);
      fresh.chain.mineBlocks(2);
      await fresh.vault.scan();
    }
  }
});

test('payout reads chain data only through the btc top level methods (no _api)', async () => {
  const chain = createTestChain();
  const { utxos, broadcast, tipHeight, feeRate, txStatus } = chain;
  const btc = { network: 'mainnet', utxos, broadcast, tipHeight, feeRate, txStatus, _api: new Proxy({}, { get() { throw new Error('reached into _api'); } }) };
  const storage = await createMemoryStorage({}, createMemoryBacking());
  const vault = createVault({ storage, log: quiet, btc, lightClient: createTestLightClient(chain), isActive: async () => true, vaultSecret: SECRET });
  chain.fund(vault.reserveAddress(), 50_000n);
  chain.mineBlocks(2);
  await vault.tick();
  const r = await vault.payout({ id: 'top', address: DEST_TR, sats: 10_000n });
  assert.match(r.txid, /^[0-9a-f]{64}$/);
});

test('fee floor: a payout never uses less than the Bitcoin client floor, even when a lower rate is asked for', async () => {
  const chain = createTestChain({ feeRate: 1 });
  chain.minFeeRate = 3;
  const { vault } = await setup({ chain });
  chain.fund(vault.reserveAddress(), 80_000n);
  chain.mineBlocks(3);
  await vault.scan();
  const asked = await vault.payoutQuote({ address: DEST_WPKH, sats: 10_000n, feeIncluded: true, feeRate: 1 });
  assert.equal(asked.ok, true, asked.code);
  assert.equal(asked.feeRate, 3);
  const live = await vault.payoutQuote({ address: DEST_WPKH, sats: 10_000n, feeIncluded: true });
  assert.equal(live.feeRate, 3);
});

test('owner refund: pays at most what was asked, its change to the reserve is never a new deposit', async () => {
  const { Transaction } = await import('@scure/btc-signer');
  const { vault, chain } = await setup();
  const reserve = vault.reserveAddress();
  const t = chain.fund(reserve, 100_000n);
  chain.mineBlocks(2);
  await vault.scan();
  const script = scriptForAddress(reserve);
  const psbt = (outs) => {
    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid: fromHex(t), index: 0, witnessUtxo: { script, amount: 100_000n } });
    for (const [s, a] of outs) tx.addOutput({ script: s, amount: a });
    return toHex(tx.toPSBT());
  };
  const dest = scriptForAddress(DEST_TR);
  await assert.rejects(vault.signRelayRefund({ psbtHex: psbt([[dest, 60_000n], [script, 39_000n]]), maxOutSats: 59_999n }), /more than asked/);
  await assert.rejects(vault.signRelayRefund({ psbtHex: psbt([[dest, 60_000n], [script, 10_000n]]), maxOutSats: 60_000n }), /fee too high/);
  const sent = await vault.signRelayRefund({ psbtHex: psbt([[dest, 60_000n], [script, 39_000n]]), maxOutSats: 60_000n });
  assert.equal(sent.sentSats, 60_000n); assert.equal(sent.feeSats, 1_000n);
  chain.mineBlocks(2);
  await vault.scan();
  const pc = await vault.pendingCredits();
  assert.ok(!pc.some((p) => p.txid === sent.txid), 'refund change is not offered for minting');
  const r = await vault.reserves();
  assert.equal(BigInt(r.sats), 39_000n);
});

test('relay payout: only free reserve coins, never more than asked, fee capped, signed once', async () => {
  const { Transaction } = await import('@scure/btc-signer');
  const { vault, chain } = await setup();
  const reserve = vault.reserveAddress();
  const t = chain.fund(reserve, 100_000n);
  chain.mineBlocks(2);
  await vault.scan();
  const script = scriptForAddress(reserve), dest = scriptForAddress(DEST_TR);
  const psbt = (outs) => {
    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid: fromHex(t), index: 0, witnessUtxo: { script, amount: 100_000n } });
    for (const [s, a] of outs) tx.addOutput({ script: s, amount: a });
    return toHex(tx.toPSBT());
  };
  const good = psbt([[dest, 30_000n], [script, 68_000n]]); // fee 2,000
  await assert.rejects(vault.signRelayPayout({ id: 'cbtc:a', psbtHex: good, outSats: 29_999n, maxFeeSats: 5_000n }), /more than asked/);
  await assert.rejects(vault.signRelayPayout({ id: 'cbtc:a', psbtHex: good, outSats: 30_000n, maxFeeSats: 1_999n }), /above the cap/);
  const a = await vault.signRelayPayout({ id: 'cbtc:a', psbtHex: good, outSats: 30_000n, maxFeeSats: 2_000n });
  assert.equal(a.sentSats, 30_000n); assert.equal(a.feeSats, 2_000n);
  // a retry rebroadcasts the same tx, even if handed a different PSBT
  const again = await vault.signRelayPayout({ id: 'cbtc:a', psbtHex: psbt([[dest, 50_000n], [script, 48_000n]]), outSats: 50_000n, maxFeeSats: 5_000n });
  assert.equal(again.txid, a.txid);
  // that coin is now spoken for: another payout can not spend it
  await assert.rejects(vault.signRelayPayout({ id: 'cbtc:b', psbtHex: good, outSats: 30_000n, maxFeeSats: 5_000n }), /spoken for/);
  chain.mineBlocks(2);
  await vault.scan();
  assert.equal(BigInt((await vault.reserves()).sats), 68_000n);
  assert.ok(!(await vault.pendingCredits()).some((p) => p.txid === a.txid), 'change is never a deposit');
});
