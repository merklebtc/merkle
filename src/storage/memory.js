// Memory adapter: the shared storage logic (store.js) on in process collections.
// Nothing survives a process exit. `backing` is the adapter's "disk"; tests pass the same backing to a
// second adapter to simulate a restart.
import { createMemoryBacking } from './memdb.js';
import { createStore } from './store.js';

export async function createMemoryStorage(_config = {}, backing = createMemoryBacking()) {
  const storage = await createStore({ kind: 'memory', collection: (name) => backing.collection(name) });
  storage._backing = backing;
  return storage;
}
