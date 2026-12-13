// Real vault + real token: a reorg after the mint shows as an invariant shortfall; a reorg before the
// mint means it never mints.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as web3 from '@solana/web3.js';
import { createChains, createWorld } from './world.js';

test('integration: reorged deposits, real vault and token', async () => {
  const C = createChains();
  C.gate.on = true;
  const W = await createWorld(C);
  const { sol, vchain, refuse } = C;
  const a = web3.Keypair.generate().publicKey.toBase58();
  const b = web3.Keypair.generate().publicKey.toBase58();
  const ta = vchain.fund((await W.vault.depositAddress(a)).address, 300_000n);
  const tb = vchain.fund((await W.vault.depositAddress(b)).address, 200_000n);
  vchain.mineBlocks(2);
  // b's block is reorged away before the token gets to it: verified at scan, refused at mint time
  await W.vault.scan();
  refuse.add(tb);
  await W.token.creditDeposits();
  const mint = W.token.mint();
  assert.equal(await sol.tokenBalance({ mint, owner: a }), 300_000n);
  assert.equal(await sol.tokenBalance({ mint, owner: b }), 0n, 'never minted');
  // a's block is reorged away after its mint
  refuse.add(ta);
  await W.vault.tick();
  await W.vault.tick();
  const inv = await W.token.invariant();
  assert.equal(inv.ok, false);
  assert.equal(inv.supply, 300_000n);
  assert.equal(inv.verifiedSats, 0n);
  assert.equal(inv.shortfall, 300_000n);
  assert.deepEqual(inv.reorged, [`${ta}:0`]);
  assert.deepEqual(W.vault.status().reorgs.map((r) => [r.id, r.credited]).sort(), [[`${ta}:0`, true], [`${tb}:0`, false]].sort());
  // nothing more mints, and b stays out even when its proof checks again
  refuse.delete(tb);
  await W.vault.tick();
  await W.token.tick();
  assert.equal(await sol.supply(mint), 300_000n);
  await assert.rejects(W.vault.payout({ id: 'x', address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', sats: 10_000n }), /insufficient/);
});
