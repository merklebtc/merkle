// MongoDB adapter: the shared storage logic (store.js) on real collections.
// The cluster is shared with other projects, so this adapter only ever opens the three btclayer_
// collections in config.mongoDb. It never drops a database or a collection and never touches a name
// without the btclayer_ prefix.
import { MongoClient } from 'mongodb';
import { COLLECTIONS, createStore } from './store.js';

const PREFIX = 'btclayer_';
const ALLOWED = new Set(Object.values(COLLECTIONS));

export async function createMongoStorage(config) {
  if (!config || !config.mongoUri) throw new Error('storage: mongoUri is required for the mongo adapter');
  const dbName = config.mongoDb || 'btclayer';
  const client = new MongoClient(config.mongoUri, {
    appName: 'btclayer',
    writeConcern: { w: 'majority', journal: true },
    serverSelectionTimeoutMS: config.mongoSelectTimeoutMs || 15000,
  });
  await client.connect();
  try {
    const db = client.db(dbName);
    return await createStore({
      kind: 'mongo',
      collection(name) {
        if (!name.startsWith(PREFIX) || !ALLOWED.has(name)) throw new Error('storage: refusing to open collection ' + name);
        return db.collection(name);
      },
      close: () => client.close(),
    });
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
}
