import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeSol } from '../solana/fake.js';
import { createMemoryStorage } from '../storage/index.js';
import { createToken } from './index.js';

const BTC_ADDR = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';

function standInVault() {
  const credits = [];
  const credited = new Map();
  const payouts = [];
  const utxos = [];
  let failMark = 0;
  return {
    credits, credited, payouts, utxos,
    addDeposit({ id, owner, sats, verified = true }) {
      credits.push({ id, txid: id, vout: 0, sats: BigInt(sats), owner, confirmations: 3, verified });
      if (verified) utxos.push({ txid: id, vout: 0, sats: BigInt(sats), verified: true });
    },
    failMarkOnce() { failMark += 1; },
    async pendingCredits() { return credits.filter((c) => !credited.has(c.id)); },
    async markCredited(id, { mintSignature }) {
      if (failMark > 0) { failMark -= 1; throw new Error('simulated crash before markCredited'); }
      if (credited.has(id)) throw new Error('insert only: already credited');
      credited.set(id, mintSignature);
    },
    refuse: new Set(), quoteCode: null,
    async recheckDeposit(id) { return this.refuse.has(id) ? { ok: false, reason: 'block left the best chain' } : { ok: true, confirmations: 3 }; },
    async payoutQuote({ sats, feeIncluded }) {
      if (this.quoteCode) return { ok: false, code: this.quoteCode };
      return { ok: true, feeSats: 200n, sendSats: feeIncluded ? BigInt(sats) - 200n : BigInt(sats), totalSats: feeIncluded ? BigInt(sats) : BigInt(sats) + 200n };
    },
    async payout({ id, address, sats, feeIncluded }) {
      const prior = payouts.find((p) => p.id === id);
      if (prior) return { txid: prior.txid, feeSats: 200n, sentSats: prior.sentSats };
      const p = { id, address, sats, feeIncluded, sentSats: feeIncluded ? BigInt(sats) - 200n : BigInt(sats), txid: 'f'.repeat(63) + payouts.length };
      payouts.push(p);
      return { txid: p.txid, feeSats: 200n, sentSats: p.sentSats };
    },
    reorgs: [],
    async reserves() { const ok = utxos.filter((u) => !this.reorgs.some((r) => r.id === u.txid)); return { sats: ok.reduce((s, u) => s + u.sats, 0n), utxos: ok, reorgs: this.reorgs }; },
  };
}

async function setup(cfg = {}) {
  const sol = createFakeSol();
  const storage = await createMemoryStorage();
  const vault = standInVault();
  const token = createToken({ sol, storage, vault, config: cfg, isActive: async () => true });
  const { mint } = await token.ensureMint();
  return { sol, storage, vault, token, mint };
}

test('ensureMint creates once, 8 decimals, kept in kv', async () => {
  const { sol, storage, token, mint } = await setup();
  assert.equal((await token.ensureMint()).mint, mint);
  assert.equal(await sol.decimals(mint), 8);
  assert.equal((await storage.kvGet('token', 'mint')).mint, mint);
  const token2 = createToken({ sol, storage, vault: standInVault() });
  assert.equal((await token2.ensureMint()).mint, mint);
});

test('credit mints once even across a crash between mint and markCredited', async () => {
  const { sol, vault, token, mint } = await setup();
  const user = sol.newAddress();
  vault.addDeposit({ id: 'd1', owner: user, sats: 50_000 });
  vault.addDeposit({ id: 'd2', owner: 'reserve', sats: 20_000 });
  vault.addDeposit({ id: 'd3', owner: user, sats: 9_999, verified: false });
  vault.failMarkOnce();
  await assert.rejects(token.creditDeposits(), /simulated crash/);
  assert.equal(await sol.supply(mint), 50_000n);
  // "restart": new token instance on the same storage and chain
  const r = await token.creditDeposits();
  assert.equal(await sol.supply(mint), 70_000n);
  assert.equal(await sol.tokenBalance({ mint, owner: user }), 50_000n);
  assert.equal(await sol.tokenBalance({ mint, owner: sol.address() }), 20_000n);
  assert.deepEqual([...vault.credited.keys()].sort(), ['d1', 'd2']);
  assert.equal(r.credited.length, 2);
  await token.creditDeposits();
  assert.equal(await sol.supply(mint), 70_000n);
});

test('crash after mint but before the credit record: adopts the on chain mint', async () => {
  const { sol, storage, vault, mint } = await setup();
  const user = sol.newAddress();
  vault.addDeposit({ id: 'dx', owner: user, sats: 30_000 });
  await sol.mintTo({ mint, owner: user, amount: 30_000n, memo: 'credit:dx' }); // landed, process died
  const token = createToken({ sol, storage, vault });
  await token.creditDeposits();
  assert.equal(await sol.supply(mint), 30_000n);
  assert.ok(vault.credited.has('dx'));
});

test('credit is held when it would pass verified reserves', async () => {
  const { sol, vault, token, mint } = await setup();
  vault.credits.push({ id: 'ghost', txid: 'x', vout: 0, sats: 10_000n, owner: sol.newAddress(), confirmations: 3, verified: true });
  await token.creditDeposits();
  assert.equal(await sol.supply(mint), 0n);
});

test('inactive gate: no mint', async () => {
  const sol = createFakeSol();
  const storage = await createMemoryStorage();
  const vault = standInVault();
  const token = createToken({ sol, storage, vault, isActive: async () => false });
  vault.addDeposit({ id: 'd1', owner: sol.newAddress(), sats: 50_000 });
  const r = await token.creditDeposits();
  assert.equal(r.skipped, 'inactive');
  await token.tick();
  assert.deepEqual(await token.invariant(), { supply: 0n, verifiedSats: 50_000n, ok: true });
  assert.equal(sol.txs().length, 0, 'not even the mint is created while inactive');
});

async function funded() {
  const s = await setup();
  const user = s.sol.newAddress();
  s.vault.addDeposit({ id: 'd1', owner: user, sats: 100_000 });
  await s.token.creditDeposits();
  return { ...s, user };
}

test('redeem: burns and pays out once; replay returns the same result', async () => {
  const { sol, vault, token, mint, user } = await funded();
  const { signature } = sol.userTransfer({ from: user, mint, amount: 40_000n, memo: 'redeem:' + BTC_ADDR });
  const r = await token.redeem({ signature, btcAddress: BTC_ADDR });
  assert.equal(r.state, 'paid');
  assert.equal(r.sats, 40_000n);
  assert.equal(await sol.supply(mint), 60_000n);
  assert.equal(vault.payouts.length, 1);
  // the Bitcoin fee comes out of the redeemed amount: the vault pays out at most what was burned
  assert.deepEqual({ ...vault.payouts[0] }, { id: 'redeem:' + signature, address: BTC_ADDR, sats: 40_000n, feeIncluded: true, sentSats: 39_800n, txid: vault.payouts[0].txid });
  assert.equal(r.sentSats, 39_800n);
  assert.equal(r.feeSats, 200n);
  const again = await token.redeem({ signature, btcAddress: BTC_ADDR });
  assert.equal(again.txid, r.txid);
  assert.equal(await sol.supply(mint), 60_000n);
  assert.equal(vault.payouts.length, 1);
  await assert.rejects(token.redeem({ signature, btcAddress: '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2' }), (e) => e.code === 'replay');
  const inv = await token.invariant();
  assert.equal(inv.ok, true);
});

test('redeem validation: wrong memo, wrong mint, failed tx, too small, wrong recipient, bad address', async () => {
  const { sol, token, mint, user, vault } = await funded();
  const codeOf = async (p) => { try { await p; return 'ok'; } catch (e) { return e.code; } };

  let s = sol.userTransfer({ from: user, mint, amount: 10_000n, memo: 'redeem:bc1qother' }).signature;
  assert.equal(await codeOf(token.redeem({ signature: s, btcAddress: BTC_ADDR })), 'bad_memo');
  s = sol.userTransfer({ from: user, mint, amount: 10_000n, memo: 'hello' }).signature;
  assert.equal(await codeOf(token.redeem({ signature: s, btcAddress: BTC_ADDR })), 'bad_memo');

  const other = await sol.createMint({ decimals: 8, label: 'other' });
  await sol.mintTo({ mint: other.mint, owner: user, amount: 50_000n });
  s = sol.userTransfer({ from: user, mint: other.mint, amount: 10_000n, memo: 'redeem:' + BTC_ADDR }).signature;
  assert.equal(await codeOf(token.redeem({ signature: s, btcAddress: BTC_ADDR })), 'no_transfer');

  s = sol.userTransfer({ from: user, mint, amount: 10_000n, memo: 'redeem:' + BTC_ADDR, err: { InstructionError: [0, 'Custom'] } }).signature;
  assert.equal(await codeOf(token.redeem({ signature: s, btcAddress: BTC_ADDR })), 'tx_failed');

  s = sol.userTransfer({ from: user, mint, amount: 4_999n, memo: 'redeem:' + BTC_ADDR }).signature;
  assert.equal(await codeOf(token.redeem({ signature: s, btcAddress: BTC_ADDR })), 'too_small');

  s = sol.userTransfer({ from: user, mint, to: sol.newAddress(), amount: 10_000n, memo: 'redeem:' + BTC_ADDR }).signature;
  assert.equal(await codeOf(token.redeem({ signature: s, btcAddress: BTC_ADDR })), 'no_transfer');

  s = sol.userTransfer({ from: user, mint, amount: 10_000n, memo: 'redeem:notanaddress' }).signature;
  assert.equal(await codeOf(token.redeem({ signature: s, btcAddress: 'notanaddress' })), 'bad_address');

  assert.equal(await codeOf(token.redeem({ signature: '1'.repeat(88), btcAddress: BTC_ADDR })), 'not_found');
  assert.equal(vault.payouts.length, 0);
});

test('redeem resumes after a crash between burn and payout without burning twice', async () => {
  const { sol, storage, vault, token, mint, user } = await funded();
  const { signature } = sol.userTransfer({ from: user, mint, amount: 20_000n, memo: 'redeem:' + BTC_ADDR });
  const payout = vault.payout;
  vault.payout = async () => { throw new Error('simulated crash at payout'); };
  await assert.rejects(token.redeem({ signature, btcAddress: BTC_ADDR }), /simulated crash/);
  assert.equal(await sol.supply(mint), 80_000n);
  vault.payout = payout;
  const token2 = createToken({ sol, storage, vault });
  await token2.tick();
  assert.equal(vault.payouts.length, 1);
  assert.equal(await sol.supply(mint), 80_000n);
});

test('invariant compares supply with verified reserve sats', async () => {
  const { sol, vault, token, mint } = await funded();
  let inv = await token.invariant();
  assert.deepEqual(inv, { supply: 100_000n, verifiedSats: 100_000n, ok: true });
  vault.utxos[0].verified = false;
  inv = await token.invariant();
  assert.equal(inv.ok, false);
  await sol.mintTo({ mint, owner: sol.newAddress(), amount: 1n });
  assert.equal((await token.invariant()).supply, 100_001n);
});

test('mint time re verification: a deposit that no longer re verifies is held, never minted', async () => {
  const { sol, vault, token, mint } = await setup();
  const user = sol.newAddress();
  vault.addDeposit({ id: 'r1', owner: user, sats: 30_000 });
  vault.refuse.add('r1');
  await token.creditDeposits();
  assert.equal(await sol.supply(mint), 0n);
  assert.equal(vault.credited.size, 0);
  vault.refuse.delete('r1');
  await token.creditDeposits();
  assert.equal(await sol.supply(mint), 30_000n);
});

test('invariant shows the shortfall when an already minted deposit was reorged away', async () => {
  const { vault, token } = await funded();
  vault.reorgs.push({ id: vault.utxos[0].txid, credited: true, reason: 'merkle proof mismatch' });
  const inv = await token.invariant();
  assert.equal(inv.ok, false);
  assert.equal(inv.shortfall, inv.supply - inv.verifiedSats);
  assert.ok(inv.shortfall > 0n);
  assert.deepEqual(inv.reorged, [vault.utxos[0].txid]);
});

test('redeem waits without burning while the payout can not be made within the fee cap', async () => {
  const { sol, vault, token, mint, user } = await funded();
  const { signature } = sol.userTransfer({ from: user, mint, amount: 40_000n, memo: 'redeem:' + BTC_ADDR });
  vault.quoteCode = 'FEE_OVER_CAP';
  const r = await token.redeem({ signature, btcAddress: BTC_ADDR });
  assert.equal(r.state, 'received');
  assert.equal(r.waiting, 'FEE_OVER_CAP');
  assert.equal(await sol.supply(mint), 100_000n, 'nothing burned');
  assert.equal(vault.payouts.length, 0);
  vault.quoteCode = null;
  await token.tick();
  assert.equal(await sol.supply(mint), 60_000n);
  assert.equal(vault.payouts.length, 1);
});

test('burn({ amount, memo }) burns from the app account once per memo, gated', async () => {
  const sol = createFakeSol();
  const storage = await createMemoryStorage();
  let on = false;
  const token = createToken({ sol, storage, vault: standInVault(), isActive: async () => on });
  await assert.rejects(token.ensureMint(), /not active/);
  on = true;
  const { mint } = await token.ensureMint();
  on = false;
  await sol.mintTo({ mint, owner: sol.address(), amount: 10_000n, memo: 'seed' });
  await assert.rejects(token.burn({ amount: 3_000n, memo: 'yield:x:1' }), /not active/);
  on = true;
  const a = await token.burn({ amount: 3_000n, memo: 'yield:x:1' });
  const b = await token.burn({ amount: 3_000n, memo: 'yield:x:1' });
  assert.equal(a.signature, b.signature);
  assert.equal(await sol.supply(mint), 7_000n);
  await assert.rejects(token.burn({ amount: 4_000n, memo: 'yield:x:1' }), /different amount/);
  // a crash after the chain burn but before the record: the adapter finds the memo on chain
  const lost = await createMemoryStorage(); // the burn record never got written
  await lost.kvSet('token', 'mint', { mint });
  const t2 = createToken({ sol, storage: lost, vault: standInVault(), isActive: async () => true });
  const c = await t2.burn({ amount: 3_000n, memo: 'yield:x:1' });
  assert.equal(c.signature, a.signature);
  assert.equal(await sol.supply(mint), 7_000n);
  await assert.rejects(token.burn({ amount: 1n, memo: '' }), /memo/);
});

// ---- redeem to cbBTC ----
async function cbWorld({ fee = 2_000n, failQuotes = 0 } = {}) {
  const { Transaction } = await import('@scure/btc-signer');
  const { sol, storage, vault, mint } = await setup();
  const RELAY = Uint8Array.from([0, 20, ...new Array(20).fill(2)]), RESERVE = Uint8Array.from([0, 20, ...new Array(20).fill(3)]);
  const quotes = [];
  let fails = failQuotes;
  const relayQuote = async ({ amount, recipient }) => {
    if (fails > 0) { fails -= 1; throw new Error('Relay gave no quote: busy'); }
    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid: new Uint8Array(32).fill(7), index: 0, witnessUtxo: { script: RESERVE, amount: 1_000_000n } });
    tx.addOutput({ script: RELAY, amount: BigInt(amount) });
    tx.addOutput({ script: RESERVE, amount: 1_000_000n - BigInt(amount) - fee });
    quotes.push({ amount: BigInt(amount), recipient });
    return { psbt: Buffer.from(tx.toPSBT()).toString('hex'), outSats: (BigInt(amount) * 99n) / 100n };
  };
  vault.signed = new Map();
  vault.reserveAddress = () => 'bc1preserve';
  vault.relayPayoutSigned = async (id) => vault.signed.has(id);
  vault.signRelayPayout = async ({ id, psbtHex, outSats, maxFeeSats }) => {
    if (vault.signed.has(id)) return { ...vault.signed.get(id), rebroadcast: true };
    const tx = Transaction.fromPSBT(Buffer.from(psbtHex, 'hex'), { allowUnknownOutputs: true });
    const sent = tx.getOutput(0).amount, f = 1_000_000n - sent - tx.getOutput(1).amount;
    assert.ok(sent <= outSats, 'never more than asked'); assert.ok(f <= maxFeeSats, 'fee within the cap');
    const r = { txid: 'c'.repeat(63) + vault.signed.size, sentSats: sent, feeSats: f };
    vault.signed.set(id, r);
    return r;
  };
  const token = createToken({ sol, storage, vault, isActive: async () => true, relayQuote });
  await token.ensureMint();
  const user = (await import('../solana/fake.js')).newAddress();
  await sol.mintTo({ mint, owner: user, amount: 100_000n, memo: 'credit:cb' });
  return { sol, storage, vault, token, mint, user, quotes };
}

test('redeem to cbBTC: burns once, pays through Relay keeping only the real Bitcoin fee', async () => {
  const w = await cbWorld();
  const { signature } = w.sol.userTransfer({ from: w.user, mint: w.mint, amount: 50_000n, memo: 'redeem-cbbtc:' + w.user });
  const r = await w.token.redeemCbbtc({ signature, recipient: w.user });
  assert.equal(r.state, 'paid');
  assert.equal(await w.sol.supply(w.mint), 50_000n);
  // first quote with the full fee room, then tightened to the 2,000 sat fee plus a 300 sat margin
  assert.equal(r.sentSats, 50_000n - 2_000n - 300n);
  assert.equal(r.cbbtcSats, ((50_000n - 2_300n) * 99n) / 100n);
  const again = await w.token.redeemCbbtc({ signature, recipient: w.user });
  assert.equal(again.txid, r.txid);
  assert.equal(await w.sol.supply(w.mint), 50_000n);
  assert.equal(w.vault.signed.size, 1);
  // the same transaction can not be cashed out as Bitcoin too
  await assert.rejects(w.token.redeem({ signature, btcAddress: BTC_ADDR }), (e) => e.code === 'bad_memo' || e.code === 'replay');
  await assert.rejects(w.token.redeemCbbtc({ signature, recipient: (await import('../solana/fake.js')).newAddress() }), (e) => e.code === 'replay');
});

test('redeem to cbBTC: nothing burns while Relay cannot quote, or the fee is above the room', async () => {
  const w = await cbWorld({ failQuotes: 1 });
  const { signature } = w.sol.userTransfer({ from: w.user, mint: w.mint, amount: 30_000n, memo: 'redeem-cbbtc:' + w.user });
  const r = await w.token.redeemCbbtc({ signature, recipient: w.user });
  assert.equal(r.state, 'received'); assert.equal(r.waiting, 'RELAY');
  assert.equal(await w.sol.supply(w.mint), 100_000n, 'not burned');
  const r2 = await w.token.redeemCbbtc({ signature, recipient: w.user });
  assert.equal(r2.state, 'paid');

  const hi = await cbWorld({ fee: 9_000n });
  const t = hi.sol.userTransfer({ from: hi.user, mint: hi.mint, amount: 30_000n, memo: 'redeem-cbbtc:' + hi.user });
  const r3 = await hi.token.redeemCbbtc({ signature: t.signature, recipient: hi.user });
  assert.equal(r3.waiting, 'RELAY');
  assert.equal(await hi.sol.supply(hi.mint), 100_000n);
});

test('redeem to cbBTC: memo, minimum and wallet are checked', async () => {
  const w = await cbWorld();
  const code = async (p) => { try { await w.token.redeemCbbtc(p); return 'ok'; } catch (e) { return e.code; } };
  const a = w.sol.userTransfer({ from: w.user, mint: w.mint, amount: 30_000n, memo: 'redeem:' + BTC_ADDR });
  assert.equal(await code({ signature: a.signature, recipient: w.user }), 'bad_memo');
  const b = w.sol.userTransfer({ from: w.user, mint: w.mint, amount: 19_999n, memo: 'redeem-cbbtc:' + w.user });
  assert.equal(await code({ signature: b.signature, recipient: w.user }), 'too_small');
  assert.equal(await code({ signature: b.signature, recipient: 'nope' }), 'bad_address');
});

test('btc token info: the Metaplex instruction is laid out as CreateMetadataAccountV3 expects', async () => {
  const { createMetadataIx, readMetadata, metadataPda, METAPLEX } = await import('./metadata.js');
  const { newAddress } = await import('../solana/fake.js');
  const mint = newAddress(), auth = newAddress();
  const ix = createMetadataIx({ mint, authority: auth, uri: 'https://merklebtc.fun/btc-token.json' });
  assert.equal(ix.programId.toBase58(), METAPLEX.toBase58());
  assert.equal(ix.data[0], 33);
  assert.equal(ix.keys[0].pubkey.toBase58(), metadataPda(mint).toBase58());
  assert.equal(ix.keys[2].isSigner, true); assert.equal(ix.keys[3].isWritable, true);
  // the account the program writes has key(1), update authority(32), mint(32), then the same strings
  const fake = Buffer.concat([Buffer.from([4]), Buffer.alloc(64), ix.data.subarray(1)]);
  assert.deepEqual(readMetadata(fake), { name: 'Merkle BTC', symbol: 'MBTC', uri: 'https://merklebtc.fun/btc-token.json' });
});

test('through the mint program a waiting deposit never holds up the others', async () => {
  const { createMemoryStorage } = await import('../storage/memory.js');
  const storage = await createMemoryStorage();
  await storage.kvSet('token', 'mint', { mint: 'M' });
  const credited = [];
  const vault = {
    pendingCredits: async () => [{ id: 'a:0', txid: 'a', vout: 0, sats: 5n, owner: 'X', verified: true }, { id: 'b:0', txid: 'b', vout: 0, sats: 7n, owner: 'Y', verified: true }],
    recheckDeposit: async () => ({ ok: true }), markCredited: async (id) => credited.push(id), reserves: async () => ({}),
  };
  const sol = { address: () => 'APP', mintTo: async () => { throw new Error('the app wallet must not mint once the program does'); } };
  const t = createToken({ sol, storage, vault, config: { tokenStrictReserveCheck: false } });
  t.setMinter({ active: async () => true, mint: async (c) => { if (c.txid === 'a') throw new Error('waiting for 6 Bitcoin confirmations'); return 'SIG-' + c.txid; } });
  const r = await t.creditDeposits();
  assert.deepEqual(r.credited.map((x) => x.id), ['b:0']);
  assert.deepEqual(credited, ['b:0']);
});
