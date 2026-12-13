// Storage entry point. Memory when config.mongoUri is empty, MongoDB otherwise.
// Both adapters run the same logic (store.js) and expose the same interface:
//   kind, kvGet, kvSet, kvDel, kvList, backupKey, getKey, acquireLease, releaseLease, close
import { createMemoryStorage } from './memory.js';

export async function createStorage(config = {}) {
  if (!config.mongoUri) return createMemoryStorage(config);
  const { createMongoStorage } = await import('./mongo.js');
  return createMongoStorage(config);
}

export { createMemoryStorage };
export { COLLECTIONS } from './store.js';
