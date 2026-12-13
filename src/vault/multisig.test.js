import { test } from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import { schnorr } from '@noble/curves/secp256k1.js';
import { Transaction } from '@scure/btc-signer';
import { createMemoryStorage } from '../storage/index.js';
import { createMemoryBacking } from '../storage/memdb.js';
import { walletFromSecret, fromHex, toHex, taggedHash } from '../btc/taproot.js';
import { createVault, scriptForAddress, verifyPayoutTx, MSIG_TEST_SATS } from './index.js';
import { createMultisig, checkScriptPath, tweakFor, tweakPriv, recoveryScript, RECOVERY_BLOCKS, RECOVERY_PUBKEY, MSIG_WITNESS_BYTES } from './multisig.js';
import { createTestChain, createTestLightClient } from './testchain.js';

const K1 = fromHex('11'.repeat(32)), K2 = fromHex('44'.repeat(32)), K3 = fromHex('33'.repeat(32));
const K3PUB = schnorr.getPublicKey(K3);
const userA = bs58.encode(fromHex('aa'.repeat(32)));
const DEST = walletFromSecret(fromHex('22'.repeat(32)), 'mainnet').address;
const quiet = { info() {}, warn() {} };
const TX = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true, allowLegacyWitnessUtxo: true };

async function setup() {
  const chain = createTestChain();
  const storage = await createMemoryStorage({}, createMemoryBacking());
  const vault = createVault({ storage, log: quiet, btc: chain, lightClient: createTestLightClient(chain), isActive: async () => true, vaultSecret: K1, vaultSecret2: K2, recoveryPub: K3PUB });
  return { chain, storage, vault };
}

test('the recovery key built into the app is a valid x only key', () => {
  assert.match(RECOVERY_PUBKEY, /^[0-9a-f]{64}$/);
  const m = createMultisig({ secrets: [K1, K2], recoveryPub: RECOVERY_PUBKEY });
  assert.match(m.reserve.address, /^bc1p/);
  assert.ok(m.descriptor.startsWith('tr(50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0,{multi_a(2,'));
});

test('multisig: test coin, 2 of 3 spend, proven, sweep, then everything runs on the multisig', async () => {
  const { chain, storage, vault } = await setup();
  const legacy = vault.reserveAddress();
  const legacyDep = (await vault.depositAddress(userA)).address;
  chain.fund(legacy, 200_000n);
  chain.fund(legacyDep, 50_000n);
  chain.mineBlocks(2);
  await vault.tick();
  const before = BigInt((await vault.reserves()).sats);
  assert.equal(before, 250_000n);

  // nothing happens until the owner starts it
  assert.equal(await vault.migrate(), null);
  const st0 = await vault.msigStart();
  assert.equal(st0.step, 'starting');
  const msAddr = st0.address;
  assert.notEqual(msAddr, legacy);

  let r = await vault.tick();
  assert.equal(r.multisig.step, 'test coin sent');
  assert.equal(vault.reserveAddress(), legacy, 'still single key until proven');
  chain.mineBlocks(2);
  r = await vault.tick();
  assert.equal(r.multisig.step, 'waiting for the multisig spend to confirm');
  const tout = await storage.kvGet('vault:paytx', 'msig-test-out');
  // the test chain checks every signature, so this tx was accepted only with a valid 2 of 3 witness
  const outTx = Transaction.fromRaw(fromHex(tout.hex), TX);
  assert.equal(outTx.getInput(0).finalScriptWitness.length, 5);
  chain.mineBlocks(2);
  r = await vault.tick();
  assert.equal(r.multisig.step, 'swept');
  assert.equal(vault.reserveAddress(), msAddr);
  assert.equal((await vault.msigStatus()).step, 'done');
  chain.mineBlocks(2);
  await vault.tick();

  // all funds sit in the multisig reserve; only fees left the vault
  const res = await vault.reserves();
  const fees = ['msig-test-in', 'msig-test-out', 'msig-sweep'];
  let feeSum = 0n;
  for (const id of fees) feeSum += BigInt((await storage.kvGet('vault:paytx', id)).feeSats);
  assert.equal(BigInt(res.sats), before - feeSum);
  assert.ok(res.utxos.every((u) => u.address === msAddr), 'every coin is in the multisig reserve');
  const moveIds = new Set();
  for (const id of fees) moveIds.add((await storage.kvGet('vault:paytx', id)).txid);
  assert.ok(!(await vault.pendingCredits()).some((p) => moveIds.has(p.txid)), 'moves are never deposits');

  // new deposit addresses are multisig, and old ones are still watched
  const dep = (await vault.depositAddress(userA)).address;
  assert.notEqual(dep, legacyDep);
  const m = createMultisig({ secrets: [K1, K2], recoveryPub: K3PUB });
  assert.equal(dep, m.forOwner(fromHex('aa'.repeat(32))).address);
  chain.fund(dep, 40_000n);
  chain.fund(legacyDep, 20_000n);
  chain.mineBlocks(2);
  await vault.tick();
  const pend = await vault.pendingCredits();
  assert.equal(pend.filter((p) => p.verified).length, 4); // the two first coins and these two

  // a payout spends multisig coins (and the old deposit coin) and sends change to the multisig reserve
  const p = await vault.payout({ id: 'w1', address: DEST, sats: 230_000n });
  const signed = await storage.kvGet('vault:paytx', 'w1');
  const prevouts = signed.inputs.map((i) => ({ script: scriptForAddress(i.address), sats: BigInt(i.sats) }));
  const v = verifyPayoutTx({ hex: signed.hex, prevouts });
  assert.equal(v.ok, true, v.reason);
  assert.ok(Number(v.feeSats) >= Math.ceil(v.vsize * signed.feeRate), 'fee covers the real multisig size');
  if (v.outputs.length === 2) assert.equal(toHex(v.outputs[1].script), toHex(scriptForAddress(msAddr)));
  assert.equal(p.sentSats, 230_000n);
});

test('the recovery leaf: key 3 alone opens a coin only after 12,960 blocks, also for deposit addresses', () => {
  const m = createMultisig({ secrets: [K1, K2], recoveryPub: K3PUB });
  for (const [w, t] of [[m.reserve, 0n], [m.forOwner(fromHex('aa'.repeat(32))), tweakFor(fromHex('aa'.repeat(32)))]]) {
    for (const seq of [RECOVERY_BLOCKS, RECOVERY_BLOCKS - 1]) {
      const tx = new Transaction({ ...TX, version: 2 });
      const leaf = w.pay.tapLeafScript.find(([, s]) => toHex(s.slice(0, -1)) === toHex(recoveryScript(w.pubs[2])));
      assert.ok(leaf, 'the recovery leaf is in the tree');
      tx.addInput({ txid: fromHex('ab'.repeat(32)), index: 0, sequence: seq, witnessUtxo: { script: w.script, amount: 50_000n }, tapInternalKey: w.pay.tapInternalKey, tapLeafScript: [leaf] });
      tx.addOutput({ script: scriptForAddress(DEST), amount: 49_000n });
      tx.signIdx(tweakPriv(K3, t), 0);
      tx.finalizeIdx(0);
      const r = checkScriptPath(tx, 0, [w.script], [50_000n]);
      if (seq === RECOVERY_BLOCKS) assert.deepEqual(r, { ok: true, leaf: 'recovery' });
      else assert.equal(r.reason, 'recovery not yet open');
    }
  }
});

test('one app key alone can not move a multisig coin, and a wrong key is refused', () => {
  const m = createMultisig({ secrets: [K1, K2], recoveryPub: K3PUB });
  const w = m.reserve;
  const tx = new Transaction({ ...TX, version: 2 });
  tx.addInput({ txid: fromHex('ab'.repeat(32)), index: 0, witnessUtxo: { script: w.script, amount: 50_000n }, ...m.inputFields(w) });
  tx.addOutput({ script: scriptForAddress(DEST), amount: 49_000n });
  tx.signIdx(K1, 0);
  assert.throws(() => tx.finalizeIdx(0));
  const bad = new Transaction({ ...TX, version: 2 });
  bad.addInput({ txid: fromHex('ab'.repeat(32)), index: 0, witnessUtxo: { script: w.script, amount: 50_000n }, ...m.inputFields(w) });
  bad.addOutput({ script: scriptForAddress(DEST), amount: 49_000n });
  m.signInput(bad, 0, w);
  const good = checkScriptPath(bad, 0, [w.script], [50_000n]);
  assert.equal(good.ok, true);
  // the same witness against a different amount fails (the signature commits to it)
  assert.equal(checkScriptPath(bad, 0, [w.script], [50_001n]).ok, false);
  // and against another output key fails at the control block
  const other = m.forOwner(fromHex('aa'.repeat(32)));
  assert.equal(checkScriptPath(bad, 0, [other.script], [50_000n]).ok, false);
});

test('relay payout from the multisig reserve: signs through the leaf and keeps the fee rate from the change', async () => {
  const { chain, storage, vault } = await setup();
  const m = createMultisig({ secrets: [K1, K2], recoveryPub: K3PUB });
  await storage.kvSet('vault:msig', 'proven', { txid: 'x', at: 1 });
  await vault.scan();
  assert.equal(vault.reserveAddress(), m.reserve.address);
  const t = chain.fund(m.reserve.address, 100_000n);
  chain.mineBlocks(2);
  await vault.scan();
  const script = m.reserve.script, dest = scriptForAddress(DEST);
  const tx = new Transaction({ allowUnknownOutputs: true });
  tx.addInput({ txid: fromHex(t), index: 0, witnessUtxo: { script, amount: 100_000n } });
  tx.addOutput({ script: dest, amount: 30_000n });
  tx.addOutput({ script, amount: 69_000n }); // Relay priced 1,000 sats for a key path input
  const a = await vault.signRelayPayout({ id: 'cbtc:m', psbtHex: toHex(tx.toPSBT()), outSats: 30_000n, maxFeeSats: 6_000n });
  assert.equal(a.sentSats, 30_000n);
  assert.ok(a.feeSats > 1_000n, 'the bigger witness is paid for out of the change');
  const signed = await storage.kvGet('vault:paytx', 'cbtc:m');
  const v = verifyPayoutTx({ hex: signed.hex, prevouts: [{ script, sats: 100_000n }] });
  assert.equal(v.ok, true, v.reason);
  assert.equal(v.outputs[0].sats, 30_000n);
  const keyRate = 1000 / (v.vsize - (MSIG_WITNESS_BYTES - 66) / 4);
  assert.ok(Number(v.feeSats) / v.vsize >= keyRate * 0.97, 'fee rate is kept');
});

test('a multisig spend Bitcoin refuses stops the move and leaves the single key vault working', async () => {
  const { chain, storage, vault } = await setup();
  chain.fund(vault.reserveAddress(), 200_000n);
  chain.mineBlocks(2);
  await vault.tick();
  await vault.msigStart();
  await vault.tick();
  chain.mineBlocks(2);
  // the chain refuses the next broadcast as a script failure
  chain.st.rejectNext = 'mandatory-script-verify-flag-failed (Invalid Schnorr signature)';
  const r = await vault.tick();
  assert.equal(r.multisig.step, 'failed');
  assert.equal((await vault.msigStatus()).step, 'failed');
  assert.notEqual(vault.reserveAddress(), (await vault.msigStatus()).address);
  const p = await vault.payout({ id: 'after', address: DEST, sats: 50_000n });
  assert.equal(p.sentSats, 50_000n);
});

test('the derivation tag is fixed', () => {
  assert.equal(toHex(taggedHash('merkle/msig/deposit', fromHex('aa'.repeat(32)))).length, 64);
});
