// Runs the same conformance suite against a real MongoDB. Skipped unless TEST_MONGO_URI is set.
import test from 'node:test';
import { MongoClient } from 'mongodb';
import { createMongoStorage } from './mongo.js';
import { runStorageSuite } from './suite.js';

const uri = process.env.TEST_MONGO_URI || '';
if (!uri) {
  test('mongo: conformance suite (set TEST_MONGO_URI to run)', { skip: true }, () => {});
} else {
  let n = 0;
  const dbs = new WeakMap();
  const opened = [];
  runStorageSuite({
    name: 'mongo',
    open: async () => { const mongoDb = 'btclayer_test_' + process.pid + '_' + (n++); const s = await createMongoStorage({ mongoUri: uri, mongoDb }); dbs.set(s, mongoDb); opened.push(s); return s; },
    reopen: async (storage) => { const s = await createMongoStorage({ mongoUri: uri, mongoDb: dbs.get(storage) }); opened.push(s); return s; },
    // every adapter a test opened is closed, so the test process can exit
    cleanup: async () => { for (const s of opened.splice(0)) await s.close(); },
    rawKeys: async (storage) => { const c = new MongoClient(uri); await c.connect(); const rows = await c.db(dbs.get(storage)).collection('btclayer_keys').find({}).toArray(); await c.close(); return rows; },
  });
}
