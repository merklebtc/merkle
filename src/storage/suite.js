// The storage conformance suite. Both adapters must pass it unchanged:
//   runStorageSuite({ name, open, reopen, cleanup, rawKeys })
import test from 'node:test';
import assert from 'node:assert/strict';

export function runStorageSuite({ name, open, reopen, cleanup = async () => {}, rawKeys }) {
  const t = (title, fn) => test(`${name}: ${title}`, async () => {
    const storage = await open();
    try { await fn(storage, (overrides) => reopen(storage, overrides)); } finally { await cleanup(storage); }
  });

  t('kv: get, set, overwrite, delete, list', async (storage, reopen) => {
    assert.equal(await storage.kvGet('bridge', 'cursor'), null);
    await storage.kvSet('bridge', 'cursor', { slot: 5, amount: 12n });
    await storage.kvSet('bridge', 'cursor', { slot: 6, amount: 13n });
    await storage.kvSet('other', 'cursor', 'x');
    assert.deepEqual(await storage.kvGet('bridge', 'cursor'), { slot: 6, amount: '13' });
    assert.equal(await storage.kvGet('other', 'cursor'), 'x');
    for (const k of ['c:3', 'c:1', 'c:2', 'z']) await storage.kvSet('checkpoints', k, { k });
    const again = await reopen();
    assert.deepEqual((await again.kvList('checkpoints', {})).map((r) => r.key), ['c:1', 'c:2', 'c:3', 'z']);
    assert.deepEqual(await again.kvList('checkpoints', { limit: 2 }), [{ key: 'c:1', value: { k: 'c:1' } }, { key: 'c:2', value: { k: 'c:2' } }]);
    assert.deepEqual((await again.kvList('checkpoints', { desc: true, limit: 1 })).map((r) => r.key), ['z']);
    assert.deepEqual((await again.kvList('checkpoints', { prefix: 'c:' })).map((r) => r.key), ['c:1', 'c:2', 'c:3']);
    assert.deepEqual(await again.kvList('empty'), []);
    await again.kvSet('checkpoints', 'z', undefined);
    await again.kvDel('checkpoints', 'c:1');
    assert.deepEqual((await storage.kvList('checkpoints')).map((r) => r.key), ['c:2', 'c:3']);
    await storage.kvSet('n', 7, 0);
    assert.equal(await storage.kvGet('n', '7'), 0);
    await assert.rejects(storage.kvSet('', 'k', 1), /namespace/);
    await assert.rejects(storage.kvList('checkpoints', { limit: -1 }), /limit/);
  });

  t('backupKey is insert only', async (storage, reopen) => {
    assert.deepEqual(await storage.backupKey({ label: 'vault', publicKey: 'pubA', secret: 'secretA' }), { inserted: true });
    assert.deepEqual(await storage.backupKey({ label: 'vault', publicKey: 'pubA', secret: 'secretA' }), { inserted: false });
    await assert.rejects(storage.backupKey({ label: 'vault', publicKey: 'pubA', secret: 'secretB' }), /never overwritten/);
    await assert.rejects(storage.backupKey({ label: 'vault', publicKey: 'pubB', secret: 'secretA' }), /never overwritten/);
    const again = await reopen();
    assert.deepEqual(await again.backupKey({ label: 'vault', publicKey: 'pubA', secret: 'secretA' }), { inserted: false });
    await assert.rejects(again.backupKey({ label: 'vault', publicKey: 'pubA', secret: 'secretC' }), /never overwritten/);
    assert.deepEqual(await again.backupKey({ label: 'other', publicKey: 'pubB', secret: Buffer.from([1, 2, 3]) }), { inserted: true });
    assert.deepEqual(await again.backupKey({ label: 'other', publicKey: 'pubB', secret: Buffer.from([1, 2, 3]) }), { inserted: false });
    await assert.rejects(storage.backupKey({ label: '', publicKey: 'x', secret: 'y' }), /label/);
    await assert.rejects(storage.backupKey({ label: 'x', publicKey: 'x' }), /secret/);
    if (rawKeys) {
      const rows = await rawKeys(storage);
      assert.equal(rows.length, 2);
      assert.equal(rows.find((r) => r._id === 'vault').secret, 'secretA');
    }
  });

  t('getKey reads back exactly what backupKey stored and never changes it', async (storage, reopen) => {
    assert.equal(await storage.getKey('vault'), null);
    assert.equal(await storage.getKey(''), null);
    assert.equal(await storage.getKey(undefined), null);
    await storage.backupKey({ label: 'vault', publicKey: 'pubA', secret: 'seedA' });
    const first = await storage.getKey('vault');
    assert.equal(first.label, 'vault');
    assert.equal(first.publicKey, 'pubA');
    assert.equal(first.secret, 'seedA');
    assert.ok(first.createdAt);
    await assert.rejects(storage.backupKey({ label: 'vault', publicKey: 'pubB', secret: 'seedB' }), /never overwritten/);
    const again = await reopen();
    assert.deepEqual(await again.getKey('vault'), first);
  });

  t('leases: one holder per name, taken over only after expiry, names are independent', async (storage) => {
    assert.equal(await storage.acquireLease('a', 60_000), true);
    assert.equal(await storage.acquireLease('a', 60_000), true);
    assert.equal(await storage.acquireLease('b', 60_000), false);
    assert.equal(await storage.acquireLease('b', 60_000, 'desk'), true);
    assert.equal(await storage.acquireLease('a', 60_000, 'desk'), false);
    await storage.releaseLease('a');
    assert.equal(await storage.acquireLease('b', 60_000), true);
    assert.equal(await storage.acquireLease('a', 60_000), false);
    await storage.releaseLease('nobody');
    assert.equal(await storage.acquireLease('a', 60_000), false);
  });
}
