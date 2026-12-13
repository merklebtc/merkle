// Read only mainnet check: derive a deposit address and read its (empty) history. Skips when offline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import bs58 from 'bs58';
import { createBtc } from '../btc/index.js';
import { createMemoryStorage } from '../storage/index.js';
import { createVault } from './index.js';

test('live mainnet: fresh deposit address has an empty history', async (t) => {
  const btc = createBtc({ network: 'mainnet' });
  let tip;
  try { tip = await btc.tipHeight(); } catch (e) { t.skip(`offline: ${e.message}`); return; }
  assert.ok(tip > 900_000);
  const storage = await createMemoryStorage();
  const lightClient = { async verifyTx() { return { ok: false, reason: 'not used' }; } };
  const vault = createVault({ storage, log: { info() {}, warn() {} }, btc, lightClient, isActive: async () => false, vaultSecret: new Uint8Array(randomBytes(32)) });
  const { address } = await vault.depositAddress(bs58.encode(randomBytes(32)));
  assert.match(address, /^bc1p/);
  const res = await vault.scan();
  assert.equal(res.tip, tip);
  assert.equal(res.utxos, 0);
  const r = await vault.reserves();
  assert.equal(r.sats, 0n);
  assert.deepEqual(r.utxos, []);
});
