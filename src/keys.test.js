import test from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import { createMemoryStorage } from './storage/index.js';
import { ensureKeys, loadOrCreate, publicOf, devSeed, KEY_LABELS } from './keys.js';

// A memory storage that reports itself as persistent, so the create path runs.
async function persistent(backing) {
  const s = await createMemoryStorage({}, backing);
  return Object.assign(Object.create(s), { kind: 'mongo', _backing: s._backing });
}

test('memory storage: fixed public dev seeds, nothing is created or saved', async () => {
  const storage = await createMemoryStorage();
  const logs = [];
  const k = await ensureKeys({ storage, log: (l) => logs.push(l) });
  assert.equal(k.dev, true);
  assert.deepEqual(k.created, []);
  assert.deepEqual(Buffer.from(k.vaultSecret), devSeed(KEY_LABELS.vault));
  assert.notDeepEqual(k.vaultSecret, k.ordinalSecret);
  assert.equal(await storage.getKey(KEY_LABELS.vault), null);
  assert.equal(logs.length, 0);
});

test('persistent storage: three keys are created once, saved before use, and reused unchanged', async () => {
  const storage = await persistent();
  const logs = [];
  const a = await ensureKeys({ storage, log: (l) => logs.push(l) });
  assert.deepEqual(a.created.sort(), ['btc-ordinal', 'btc-vault', 'btc-vault-2', 'pq-root']);
  assert.equal(a.dev, false);
  assert.match(a.addresses.vault, /^bc1p/);
  assert.match(a.addresses.ordinal, /^bc1p/);
  assert.notEqual(a.addresses.vault, a.addresses.ordinal);
  for (const label of Object.values(KEY_LABELS)) {
    const row = await storage.getKey(label);
    assert.equal(bs58.decode(row.secret).length, 32);
    assert.equal(row.publicKey, publicOf(label, Buffer.from(bs58.decode(row.secret))));
  }
  // no secret reaches the log
  const text = logs.join('\n');
  for (const label of Object.values(KEY_LABELS)) assert.ok(!text.includes((await storage.getKey(label)).secret));
  // a restart (new adapter, same disk) reads the same keys and creates nothing
  const b = await ensureKeys({ storage: await persistent(storage._backing), log: () => {} });
  assert.deepEqual(b.created, []);
  assert.deepEqual(b.vaultSecret, a.vaultSecret);
  assert.deepEqual(b.ordinalSecret, a.ordinalSecret);
  assert.deepEqual(b.pqSeed, a.pqSeed);
});

test('two instances booting together end up with the same key', async () => {
  const storage = await persistent();
  const other = await persistent(storage._backing);
  const [a, b] = await Promise.all([loadOrCreate(storage, 'btc-vault'), loadOrCreate(other, 'btc-vault')]);
  assert.deepEqual(a.seed, b.seed);
  assert.equal([a.created, b.created].filter(Boolean).length, 1);
});

test('a saved key that reads back wrong stops the boot and is never replaced', async () => {
  const storage = await persistent();
  await storage.backupKey({ label: 'btc-vault', publicKey: 'bc1pwrong', secret: bs58.encode(Buffer.alloc(32, 7)) });
  await assert.rejects(ensureKeys({ storage, log: () => {} }), /does not match its public half; refusing to replace it/);
  assert.equal((await storage.getKey('btc-vault')).publicKey, 'bc1pwrong');
  const s2 = await persistent();
  await s2.backupKey({ label: 'pq-root', publicKey: 'fp:00', secret: 'notbase58!!' });
  await storage.getKey('pq-root');
  await assert.rejects(loadOrCreate(s2, 'pq-root'), /refusing to replace it/);
});

test('an unusable random value is never saved', async () => {
  const storage = await persistent();
  let n = 0;
  const random = () => (n++ === 0 ? Buffer.alloc(32, 0) : Buffer.alloc(32, 9));   // all zero is not a valid secp256k1 secret
  const k = await loadOrCreate(storage, 'btc-vault', 'mainnet', random);
  assert.deepEqual(k.seed, Buffer.alloc(32, 9));
});
