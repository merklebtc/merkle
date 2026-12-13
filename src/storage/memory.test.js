import test from 'node:test';
import assert from 'node:assert/strict';
import { createStorage } from './index.js';
import { createMemoryStorage } from './memory.js';
import { runStorageSuite } from './suite.js';

runStorageSuite({
  name: 'memory',
  open: () => createStorage({ mongoUri: '' }),
  reopen: (storage) => createMemoryStorage({}, storage._backing),
  rawKeys: (storage) => storage._backing.collection('btclayer_keys').find({}).toArray(),
});

test('memory: createStorage picks the memory adapter without a mongoUri and only uses btclayer_ collections', async () => {
  const storage = await createStorage({});
  assert.equal(storage.kind, 'memory');
  await storage.kvSet('ns', 'k', 1);
  await storage.backupKey({ label: 'l', publicKey: 'p', secret: 's' });
  await storage.acquireLease('me', 1000);
  const names = storage._backing.names();
  assert.equal(names.length, 3);
  for (const name of names) assert.ok(name.startsWith('btclayer_'), name);
  await storage.close();
  await assert.rejects(storage.kvSet('ns', 'k', 2), /closed/);
});

test('memory: two separate storages do not share data', async () => {
  const one = await createStorage({});
  const two = await createStorage({});
  await one.kvSet('ns', 'k', 1);
  assert.equal(await two.kvGet('ns', 'k'), null);
});
