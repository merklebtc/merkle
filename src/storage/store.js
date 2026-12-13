// Storage logic shared by the memory adapter and the MongoDB adapter. It is written once against the
// MongoDB driver's collection API; the memory adapter supplies in process collections (memdb.js) with
// the same API.
//
//   kv     side tables: kvGet, kvSet, kvDel, kvList. Values are stored as JSON text (BigInt as a decimal
//          string), so what comes back is exactly what was written and keys are never Mongo field names.
//   keys   backupKey / getKey. Insert only: a label is written once and never changed afterwards.
//   lease  acquireLease / releaseLease. One runner per name across instances.
import bs58 from 'bs58';

export const COLLECTIONS = {
  kv: 'btclayer_kv',
  keys: 'btclayer_keys',
  meta: 'btclayer_meta',
};

function toJson(value) {
  const text = JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  if (text === undefined) throw new Error('storage: value is not JSON');
  return text;
}
const fromJson = (text) => JSON.parse(text);

function isDuplicate(err) {
  return Boolean(err) && (err.code === 11000 || (Array.isArray(err.writeErrors) && err.writeErrors.some((w) => w.code === 11000)));
}

function pageLimit(limit, fallback) {
  if (limit === undefined || limit === null) return fallback;
  const n = Number(limit);
  if (!Number.isInteger(n) || n < 0) throw new Error('storage: limit must be a non negative integer');
  return n;
}

function kvId(ns, key) {
  if (typeof ns !== 'string' || ns.length === 0 || ns.length > 100) throw new Error('storage: kv namespace must be a non empty string');
  if (typeof key !== 'string' && typeof key !== 'number') throw new Error('storage: kv key must be a string or number');
  return JSON.stringify([ns, String(key)]);
}

function leaseId(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 100) throw new Error('storage: lease name must be a non empty string');
  return name === 'lease' ? 'lease' : 'lease:' + name;
}

export async function createStore({ kind, collection, close }) {
  const kv = collection(COLLECTIONS.kv);
  const keys = collection(COLLECTIONS.keys);
  const meta = collection(COLLECTIONS.meta);
  let closed = false;
  const open = () => { if (closed) throw new Error('storage: closed'); };

  await kv.createIndex({ ns: 1, k: 1 });

  return {
    kind,

    // One runner per lease name. Returns true when `owner` holds it until now + ttlMs.
    async acquireLease(owner, ttlMs, name = 'lease') {
      open();
      const _id = leaseId(name);
      const now = Date.now();
      try {
        await meta.insertOne({ _id, owner, until: now + ttlMs });
        return true;
      } catch (err) {
        if (!isDuplicate(err)) throw err;
      }
      const row = await meta.findOne({ _id });
      if (!row) return false;
      if (row.owner !== owner && Number(row.until) >= now) return false;
      const r = await meta.updateOne({ _id, owner: row.owner, until: row.until }, { $set: { owner, until: now + ttlMs } });
      return Boolean(r && r.matchedCount === 1);
    },

    async releaseLease(owner, name = 'lease') {
      if (closed) return;
      await meta.updateOne({ _id: leaseId(name), owner }, { $set: { until: 0 } });
    },

    async kvGet(ns, key) {
      open();
      const row = await kv.findOne({ _id: kvId(ns, key) });
      return row ? fromJson(row.v) : null;
    },

    // value undefined removes the entry.
    async kvSet(ns, key, value) {
      open();
      const _id = kvId(ns, key);
      if (value === undefined) {
        await kv.deleteOne({ _id });
        return;
      }
      await kv.updateOne({ _id }, { $set: { ns, k: String(key), v: toJson(value) } }, { upsert: true });
    },

    async kvDel(ns, key) {
      open();
      await kv.deleteOne({ _id: kvId(ns, key) });
    },

    // -> [{ key, value }] sorted by key (byte order). Options: limit (default 1000), desc, prefix.
    async kvList(ns, { limit, desc = false, prefix } = {}) {
      open();
      kvId(ns, '');
      const max = pageLimit(limit, 1000);
      if (max === 0) return [];
      const rows = await kv.find({ ns }, { sort: { k: desc ? -1 : 1 } }).toArray();
      const out = [];
      for (const row of rows) {
        if (prefix && !row.k.startsWith(prefix)) continue;
        out.push({ key: row.k, value: fromJson(row.v) });
        if (out.length >= max) break;
      }
      return out;
    },

    // Insert only. A label is written once and never changed afterwards.
    async backupKey({ label, publicKey, secret } = {}) {
      open();
      if (typeof label !== 'string' || label.length === 0 || label.length > 200) throw new Error('storage: backupKey needs a label');
      if (typeof publicKey !== 'string' || publicKey.length === 0) throw new Error('storage: backupKey needs a publicKey');
      const text = typeof secret === 'string' ? secret : secret instanceof Uint8Array ? bs58.encode(secret) : '';
      if (text.length === 0) throw new Error('storage: backupKey needs a secret (base58 string or bytes)');
      try {
        await keys.insertOne({ _id: label, publicKey, secret: text, createdAt: new Date().toISOString() });
        return { inserted: true };
      } catch (err) {
        if (!isDuplicate(err)) throw err;
      }
      const existing = await keys.findOne({ _id: label });
      if (existing && existing.secret === text && existing.publicKey === publicKey) return { inserted: false };
      throw new Error(`storage: a different key is already backed up under "${label}"; backups are never overwritten`);
    },

    // -> { label, publicKey, secret, createdAt } | null. Read only; keys are never changed.
    async getKey(label) {
      open();
      if (typeof label !== 'string' || label.length === 0) return null;
      const row = await keys.findOne({ _id: label });
      if (!row) return null;
      return { label: row._id, publicKey: row.publicKey, secret: row.secret, createdAt: row.createdAt };
    },

    async close() {
      if (closed) return;
      closed = true;
      if (close) await close();
    },
  };
}
