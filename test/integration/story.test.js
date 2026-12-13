// The whole story across the real modules: gate, deposit and mint, desk inventory, launch and
// inscription, fees to the Ordinal holder, Ordinal transfer, redemption, restarts mid flow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as web3 from '@solana/web3.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { Transaction } from '@scure/btc-signer';
import { walletFromSecret, fromHex, toHex } from '../../src/btc/taproot.js';
import { scriptForAddress } from '../../src/vault/index.js';
import { claimMessage, decodeOrdinal, verifyInscriptions } from '../../src/ordinal/index.js';
import * as V from '../../src/launch/dbc.js';
import { createChains, createWorld, BTC_SECRET, VAULT_SECRET } from './world.js';

const TX_OPTS = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true, allowLegacyWitnessUtxo: true };
const btcAddr = (byte) => walletFromSecret(fromHex(byte.repeat(32)), 'mainnet').address;
const HOLDER_A = btcAddr('a1');
const HOLDER_B = btcAddr('b2');
const REDEEM_TO = btcAddr('c3');
const pad = (n) => String(n).padStart(10, '0');

function signClaim(kp, mint, btcAddress) {
  return toHex(ed25519.sign(new TextEncoder().encode(claimMessage(mint, btcAddress)), kp.secretKey.slice(0, 32)));
}
/** every output a payout pays to, from the saved signed tx */
function outputsOf(hex) {
  const tx = Transaction.fromRaw(fromHex(hex), TX_OPTS);
  const out = [];
  for (let i = 0; i < tx.outputsLength; i++) out.push({ script: toHex(tx.getOutput(i).script), sats: tx.getOutput(i).amount });
  return out;
}

test('integration: the whole story across the real modules, with restarts mid flow', async (t) => {
  const C = createChains();
  let W = await createWorld(C);
  const { sol, vchain, ochain, dbc } = C;
  const user = web3.Keypair.generate().publicKey.toBase58();
  const creator = web3.Keypair.generate();
  const vaultOwn = new Set([walletFromSecret(VAULT_SECRET, 'mainnet').address]);
  const memoTxs = (prefix) => sol.txs().filter((x) => !x.err && x.memos.some((m) => m.startsWith(prefix)));
  const uniqueBroadcasts = () => new Set(vchain.st.broadcasts.map((b) => b.hex)).size;
  const assertInvariant = async (label) => {
    const inv = await W.token.invariant();
    assert.equal(inv.ok, true, `${label}: supply ${inv.supply} <= verified ${inv.verifiedSats}`);
    return inv;
  };

  // The Ordinal wallet is funded for inscription fees, on its own key.
  assert.notEqual(W.ordinals.address, W.vault.reserveAddress());
  ochain.fund(W.ordinals.address, 400_000);

  // ------------------------------------------------------------------ 1. gate off
  await t.test('1. gate off: nothing mints, launches, inscribes, pays or bridges', async () => {
    const dep = (await W.vault.depositAddress(user)).address;
    assert.ok(vaultOwn.add(dep));
    vchain.fund(dep, 1_000_000n);
    vchain.mineBlocks(2);
    await W.vault.tick(); // reading the chain is allowed
    await W.token.tick();
    assert.equal((await W.token.creditDeposits()).skipped, 'inactive');
    await assert.rejects(W.token.ensureMint(), /not active/);
    await assert.rejects(W.launcher.ensureVenue(), /inactive|not active/);
    assert.deepEqual(await W.launcher.tick(), { skipped: 'inactive' });
    await assert.rejects(W.ordinals.inscribeLaunch({ mint: user, name: 'x', symbol: 'X', creator: user, pool: user }), { code: 'INACTIVE' });
    assert.deepEqual(await W.ordinals.tick(), { active: false });
    await assert.rejects(W.vault.payout({ id: 'gate', address: HOLDER_A, sats: 10_000n }), /not active/);
    await assert.rejects(W.desk.quote({ side: 'buy', solLamports: 1_000_000_000n }), (e) => e.code === 'DESK_INACTIVE');
    assert.deepEqual(await W.desk.rebalance(), { action: 'idle' });
    assert.deepEqual(await W.desk.tick(), { action: 'idle' });
    assert.equal(sol.txs().length, 0, 'no Solana transaction at all');
    assert.equal(vchain.st.broadcasts.length, 0, 'no vault Bitcoin transaction');
    assert.equal(ochain.state.broadcasts.length, 0, 'no inscription');
    assert.equal(C.bridgeCalls.length, 0, 'no bridge');
    assert.deepEqual(await W.token.invariant(), { supply: 0n, verifiedSats: 1_000_000n, ok: true });
  });

  C.gate.on = true;
  let mint;

  // ------------------------------------------------------------------ 2. deposit and mint
  await t.test('2. gate on: a verified deposit mints exactly once to its owner', async () => {
    await W.vault.tick();
    await W.token.tick();
    mint = W.token.mint();
    assert.ok(mint);
    assert.equal(await sol.tokenBalance({ mint, owner: user }), 1_000_000n);
    assert.equal(await sol.supply(mint), 1_000_000n);
    await W.token.tick();
    await W.vault.tick();
    await W.token.tick();
    assert.equal(await sol.supply(mint), 1_000_000n, 'minted once');
    assert.equal(memoTxs('credit:').length, 1);
    assert.equal((await W.vault.pendingCredits()).length, 0);
    await assertInvariant('after deposit');
  });

  // ------------------------------------------------------------------ 3. reserve deposit -> desk
  await t.test('3. a reserve deposit mints into desk inventory; quote and build are capped by it', async () => {
    vchain.fund(W.vault.reserveAddress(), 500_000n);
    vchain.mineBlocks(2);
    await W.vault.tick();
    await W.token.tick();
    assert.equal(await sol.tokenBalance({ mint, owner: sol.address() }), 500_000n);
    assert.equal(await sol.supply(mint), 1_500_000n);
    await assertInvariant('after reserve deposit');
    const buyer = web3.Keypair.generate().publicKey.toBase58();
    const q = await W.desk.quote({ side: 'buy', solLamports: 1_000_000_000n });
    assert.equal(q.sats, 122_750n);
    assert.equal(q.inventorySats, 500_000n);
    const built = await W.desk.buildSwapTx({ user: buyer, side: 'buy', amount: q.lamports, quoteId: q.quoteId });
    const tx = web3.Transaction.from(Buffer.from(built.tx, 'base64'));
    const sigs = Object.fromEntries(tx.signatures.map((x) => [x.publicKey.toBase58(), x.signature]));
    assert.ok(sigs[sol.address()], 'desk side signed with the app wallet');
    assert.equal(sigs[buyer], null, 'user signs later');
    await assert.rejects(W.desk.quote({ side: 'buy', solLamports: 10_000_000_000n }), (e) => e.code === 'DESK_CAP' && BigInt(e.maxSats) === 500_000n - 122_750n);
  });

  // ------------------------------------------------------------------ 4. launch and inscription
  let coin, ins;
  await t.test('4. a coin is launched and confirmed; the Ordinal module inscribes it, genesis first', async () => {
    const { configAddress } = await W.launcher.ensureVenue();
    assert.equal(dbc.quoteMint, mint, 'the venue quote is the BTC token');
    const built = await W.launcher.buildLaunchTx({ creator: creator.publicKey.toBase58(), name: 'Granite Moon', symbol: 'GRAN', uri: 'https://example.com/gran.json' });
    // the creator signs and sends; the program creates the pool
    const { signature } = await sol.sendAndConfirm({ signers: [creator.publicKey.toBase58(), built.mint], memos: [] });
    dbc.accounts.set(built.pool, { kind: 'pool', address: built.pool, v: { config: configAddress, creator: creator.publicKey.toBase58(), baseMint: built.mint, quoteReserve: 0n, baseReserve: 0n, sqrtPrice: BigInt(V.curveParams().sqrtStartPrice.toString()), isMigrated: 0, partnerQuoteFee: 0n, partnerBaseFee: 0n } });
    coin = await W.launcher.confirmLaunch({ mint: built.mint, signature });
    assert.equal(coin.creator, creator.publicKey.toBase58());
    await W.ordinals.tick(); // finds the launch and inscribes it
    const g = await W.storage.kvGet('ord:genesis', 'ins');
    ins = await W.storage.kvGet('ord:ins', coin.mint);
    assert.ok(g && ins);
    const order = ochain.state.broadcasts;
    assert.ok(order.indexOf(g.revealTxid) < order.indexOf(ins.commitTxid), 'genesis before the coin');
    const coinHex = await ochain.txHex(ins.revealTxid);
    const d = decodeOrdinal(coinHex);
    for (const k of ['mint', 'name', 'symbol', 'creator', 'pool']) assert.equal(d.record[k], coin[k], k);
    assert.equal(d.record.slot, BigInt(coin.slot));
    assert.equal(d.record.seq, 1);
    const v = await W.ordinals.verifyInscription(coinHex);
    assert.equal(v.ok, true, v.reason);
    assert.deepEqual(verifyInscriptions([await ochain.txHex(g.revealTxid), coinHex]), { ok: true, count: 1 });
    await W.ordinals.tick();
    assert.equal((await W.storage.kvList('ord:ins', { limit: 10 })).length, 1, 'never inscribed twice');
    assert.equal(vchain.st.broadcasts.length, 0, 'the vault paid nothing for it');
  });

  // a trade on the curve: the user pays BTC token into the pool, the partner fee accrues there
  const trade = (sats) => {
    const pool = dbc.accounts.get(coin.pool);
    sol.userTransfer({ from: user, mint, to: coin.pool, amount: sats });
    const fee = (sats * 200n) / 10_000n;
    pool.v.partnerQuoteFee += (fee * 80n) / 100n; // Meteora keeps 20%
    pool.v.quoteReserve += sats - fee;
  };

  // ------------------------------------------------------------------ 5 (+ 8a). fees to the Ordinal holder
  await t.test('5. fees accrue, wait while unclaimed, then burn and pay the claimed holder once (restart mid payout)', async () => {
    trade(250_000n); // fee 5000, partner 4000, creator share 2000
    trade(250_000n);
    await W.ordinals.accrue();
    assert.equal((await W.launcher.feeTotals(coin.mint)).creatorSats, 4_000n);
    assert.equal((await W.ordinals.forCoin(coin.mint)).accruedSats, '4000');
    assert.equal(await sol.tokenBalance({ mint, owner: sol.address() }), 500_000n + 8_000n, 'claimed fees landed in the app account');
    await W.ordinals.distribute();
    assert.equal(memoTxs('yield:').length, 0, 'nothing burned while the app holds the Ordinal');
    assert.equal(vchain.st.broadcasts.length, 0, 'nothing paid while unclaimed');

    await W.ordinals.claimOrdinal({ mint: coin.mint, btcAddress: HOLDER_A, signature: signClaim(creator, coin.mint, HOLDER_A) });
    assert.equal((await W.ordinals.locate(ins.inscriptionId)).address, HOLDER_A);

    const supply0 = await sol.supply(mint);
    const vault0 = (await W.vault.reserves()).sats;
    // 8a: the payout broadcast dies; the process restarts
    vchain.failNextBroadcast(1);
    await W.ordinals.distribute();
    assert.equal(memoTxs('yield:').length, 1, 'burned');
    assert.equal(await sol.supply(mint), supply0 - 4_000n);
    assert.ok(await W.storage.kvGet('vault:paytx', `yield:${coin.mint}:1`), 'signed payout saved before broadcast');
    assert.equal(await W.storage.kvGet('ord:step', `${coin.mint}:${pad(1)}:paid`), null);

    W = await createWorld(C); // restart
    await W.ordinals.distribute();
    await W.ordinals.distribute();
    await W.ordinals.tick();
    assert.equal(memoTxs('yield:').length, 1, 'no second burn');
    assert.equal(await sol.supply(mint), supply0 - 4_000n);
    const signed = await W.storage.kvGet('vault:paytx', `yield:${coin.mint}:1`);
    assert.equal(vchain.st.broadcasts.filter((b) => b.hex === signed.hex).length >= 2, true, 'rebroadcast of the same raw tx');
    assert.equal(vchain.st.txs.has(signed.txid), true, 'accepted once');
    assert.equal(uniqueBroadcasts(), 1, 'one payout transaction');
    const outs = outputsOf(signed.hex);
    assert.equal(outs[0].script, toHex(scriptForAddress(HOLDER_A)));
    assert.equal(outs[0].sats + BigInt(signed.feeSats), 4_000n, 'holder amount + fee == burned');
    assert.equal(vchain.leaving(signed.txid, vaultOwn), 4_000n, 'total leaving the vault == burned');
    const vault1 = (await W.vault.reserves()).sats;
    assert.equal(vault0 - vault1, 4_000n, 'vault sats drop by the burned amount');
    await assertInvariant('after the Ordinal payout');
    const fc = await W.ordinals.forCoin(coin.mint);
    assert.equal(fc.holder, HOLDER_A);
    assert.equal(fc.paidSats, String(outs[0].sats));
    assert.equal(fc.accruedSats, undefined);
    vchain.mineBlocks(2);
    await W.vault.tick();
    assert.equal((await W.vault.reserves()).sats, vault1, 'the change, once verified, counts the same');
    await assertInvariant('after mining the payout');
  });

  // ------------------------------------------------------------------ 6. Ordinal transfer
  await t.test('6. the Ordinal moves to a new address; the next payout goes to the new holder', async () => {
    const loc = await W.ordinals.locate(ins.inscriptionId);
    ochain.addTx({ vin: [{ txid: loc.txid, vout: loc.vout }], vout: [{ value: loc.value, address: HOLDER_B }] });
    assert.equal((await W.ordinals.locate(ins.inscriptionId)).address, HOLDER_B);
    trade(400_000n); // partner 6400, creator 3200
    await W.ordinals.accrue();
    await W.ordinals.distribute();
    const signed = await W.storage.kvGet('vault:paytx', `yield:${coin.mint}:2`);
    assert.ok(signed);
    assert.equal(outputsOf(signed.hex)[0].script, toHex(scriptForAddress(HOLDER_B)));
    assert.equal(vchain.leaving(signed.txid, vaultOwn), 3_200n);
    assert.equal(memoTxs('yield:').length, 2);
    assert.equal((await W.ordinals.forCoin(coin.mint)).holder, HOLDER_B);
    await assertInvariant('after the second holder payout');
  });

  // ------------------------------------------------------------------ 7 (+ 8b). redemption
  await t.test('7. a user redeems: burned, paid once, replay refused (restart mid redemption)', async () => {
    const supply0 = await sol.supply(mint);
    const vault0 = (await W.vault.reserves()).sats;
    const { signature } = sol.userTransfer({ from: user, mint, to: sol.address(), amount: 60_000n, memo: 'redeem:' + REDEEM_TO });
    vchain.failNextBroadcast(1); // 8b: dies after the burn, at the payout broadcast
    await assert.rejects(W.token.redeem({ signature, btcAddress: REDEEM_TO }), /endpoints failed/);
    assert.equal(memoTxs('burn:').length, 1);
    W = await createWorld(C); // restart
    await W.token.tick(); // resumes the redemption
    const r = await W.token.redeem({ signature, btcAddress: REDEEM_TO });
    assert.equal(r.state, 'paid');
    assert.equal(memoTxs('burn:').length, 1, 'burned once');
    assert.equal(await sol.supply(mint), supply0 - 60_000n);
    const signed = await W.storage.kvGet('vault:paytx', 'redeem:' + signature);
    assert.equal(r.txid, signed.txid);
    assert.equal(vchain.st.broadcasts.filter((b) => b.txid === signed.txid || b.hex === signed.hex).length >= 2, true);
    assert.equal(outputsOf(signed.hex)[0].script, toHex(scriptForAddress(REDEEM_TO)));
    assert.equal(vchain.leaving(signed.txid, vaultOwn), 60_000n, 'fee from the redeemed amount');
    assert.equal(vault0 - (await W.vault.reserves()).sats, 60_000n);
    await assert.rejects(W.token.redeem({ signature, btcAddress: HOLDER_A }), (e) => e.code === 'replay');
    const again = await W.token.redeem({ signature, btcAddress: REDEEM_TO });
    assert.equal(again.txid, r.txid);
    assert.equal(uniqueBroadcasts(), 3, 'two yield payouts and one redemption, nothing else');
    await assertInvariant('after redemption');
  });

  // ------------------------------------------------------------------ 8. full restart, every loop twice
  await t.test('8. after a full restart every loop runs twice and nothing is minted, burned or paid again', async () => {
    vchain.mineBlocks(3);
    const before = { sol: sol.txs().length, vb: uniqueBroadcasts(), ob: ochain.state.broadcasts.length, supply: await sol.supply(mint) };
    W = await createWorld(C);
    for (let i = 0; i < 2; i++) {
      await W.vault.tick();
      await W.token.tick();
      await W.launcher.tick();
      await W.ordinals.tick();
      await W.desk.reconcile();
    }
    assert.equal(await sol.supply(mint), before.supply);
    assert.equal(sol.txs().length, before.sol, 'no new Solana transaction (claims find nothing new)');
    assert.equal(uniqueBroadcasts(), before.vb);
    assert.equal(ochain.state.broadcasts.length, before.ob);
    assert.equal(memoTxs('credit:').length, 2);
    const inv = await assertInvariant('final');
    const res = await W.vault.reserves();
    // books: deposits in, payouts out
    assert.equal(res.creditedSats, 1_500_000n);
    assert.equal(inv.verifiedSats, 1_500_000n - 4_000n - 3_200n - 60_000n);
    assert.equal(inv.supply, 1_500_000n - 4_000n - 3_200n - 60_000n);
    const st = W.vault.status();
    assert.equal(st.stuckPayouts, undefined);
    assert.equal(st.reorgs, undefined);
    JSON.stringify(await W.ordinals.status());
    JSON.stringify(st);
  });
});
