// In-process collections that implement the small part of the MongoDB driver's
// collection API that src/storage/store.js uses. The memory adapter runs the
// exact same storage logic as the Mongo adapter on top of these, so the two
// adapters cannot drift apart.
//
// Supported: findOne, find(filter, { sort, limit }).toArray(), insertOne,
// insertMany, replaceOne, updateOne ($set / $setOnInsert, upsert), bulkWrite
// (replaceOne, deleteOne), deleteOne, deleteMany, countDocuments, createIndex
// (unique indexes on a single field are enforced).
// Filters: equality (array fields match when they contain the value), $in,
// $gt, $gte, $lt, $lte, $ne, $or.

function dupError(field, value) {
  const err = new Error(`E11000 duplicate key error: ${field} ${JSON.stringify(value)}`);
  err.code = 11000;
  return err;
}

function compare(a, b) {
  if (typeof a === 'string' && typeof b === 'string') return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  if (a === b) return 0;
  if (a === undefined || a === null) return -1;
  if (b === undefined || b === null) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function matchCond(actual, cond) {
  if (cond !== null && typeof cond === 'object' && !Array.isArray(cond)) {
    for (const [op, want] of Object.entries(cond)) {
      if (op === '$in') {
        const hit = Array.isArray(actual) ? actual.some((x) => want.includes(x)) : want.includes(actual);
        if (!hit) return false;
      } else if (op === '$ne') {
        if (actual === want) return false;
      } else if (op === '$gt' || op === '$gte' || op === '$lt' || op === '$lte') {
        if (actual === undefined || actual === null || typeof actual !== typeof want) return false;
        const c = compare(actual, want);
        if (op === '$gt' && !(c > 0)) return false;
        if (op === '$gte' && !(c >= 0)) return false;
        if (op === '$lt' && !(c < 0)) return false;
        if (op === '$lte' && !(c <= 0)) return false;
      } else {
        throw new Error('memdb: unsupported operator ' + op);
      }
    }
    return true;
  }
  if (Array.isArray(actual)) return actual.includes(cond);
  return actual === cond;
}

function matches(doc, filter) {
  for (const [field, cond] of Object.entries(filter || {})) {
    if (field === '$or') {
      if (!cond.some((sub) => matches(doc, sub))) return false;
    } else if (field.startsWith('$')) {
      throw new Error('memdb: unsupported operator ' + field);
    } else if (!matchCond(doc[field], cond)) return false;
  }
  return true;
}

class MemCollection {
  constructor(name) {
    this.name = name;
    this.docs = new Map(); // _id -> doc
    this.indexes = new Map(); // field -> { unique, map: Map(value -> Set(_id)) }
    this.allIntIds = true;
    this.minId = Infinity;
    this.maxId = -Infinity;
  }

  _indexValues(doc, field) {
    const value = doc[field];
    const list = Array.isArray(value) ? value : [value];
    return list.filter((x) => typeof x === 'string' || typeof x === 'number');
  }

  _scan(filter) {
    const fields = Object.keys(filter || {});
    if (fields.length === 1 && fields[0] === '_id') {
      const id = filter._id;
      if (id === null || typeof id !== 'object') {
        const doc = this.docs.get(id);
        return doc ? [doc] : [];
      }
      if (Object.keys(id).length === 1 && Array.isArray(id.$in)) {
        const out = [];
        for (const one of new Set(id.$in)) {
          const doc = this.docs.get(one);
          if (doc) out.push(doc);
        }
        return out;
      }
    }
    let candidates = this.docs.values();
    for (const field of fields) {
      const cond = filter[field];
      const index = this.indexes.get(field);
      if (index && (typeof cond === 'string' || typeof cond === 'number')) {
        candidates = [...(index.map.get(cond) || [])].map((id) => this.docs.get(id));
        break;
      }
    }
    const out = [];
    for (const doc of candidates) if (matches(doc, filter)) out.push(doc);
    return out;
  }

  _checkUnique(doc, replacingId) {
    for (const [field, index] of this.indexes) {
      if (!index.unique) continue;
      for (const value of this._indexValues(doc, field)) {
        const owners = index.map.get(value);
        if (!owners) continue;
        for (const owner of owners) if (owner !== replacingId) throw dupError(field, value);
      }
    }
  }

  _put(doc, replacingId) {
    this._checkUnique(doc, replacingId);
    if (replacingId !== undefined) this._remove(replacingId);
    const copy = structuredClone(doc);
    this.docs.set(copy._id, copy);
    if (Number.isInteger(copy._id)) {
      if (copy._id < this.minId) this.minId = copy._id;
      if (copy._id > this.maxId) this.maxId = copy._id;
    } else this.allIntIds = false;
    for (const [field, index] of this.indexes) {
      for (const value of this._indexValues(copy, field)) {
        if (!index.map.has(value)) index.map.set(value, new Set());
        index.map.get(value).add(copy._id);
      }
    }
  }

  _remove(id) {
    const doc = this.docs.get(id);
    if (!doc) return false;
    for (const [field, index] of this.indexes) {
      for (const value of this._indexValues(doc, field)) {
        const owners = index.map.get(value);
        if (!owners) continue;
        owners.delete(id);
        if (owners.size === 0) index.map.delete(value);
      }
    }
    this.docs.delete(id);
    return true;
  }

  // Only the first field of an index is used for lookups; unique needs one field.
  async createIndex(spec, options = {}) {
    const fields = Object.keys(spec);
    if (options.unique && fields.length !== 1) throw new Error('memdb: unique indexes must be on one field');
    const field = fields[0];
    const existing = this.indexes.get(field);
    if (existing) {
      if (options.unique) existing.unique = true;
      return fields.join('_');
    }
    const index = { unique: Boolean(options.unique), map: new Map() };
    this.indexes.set(field, index);
    for (const doc of this.docs.values()) {
      for (const value of this._indexValues(doc, field)) {
        if (!index.map.has(value)) index.map.set(value, new Set());
        index.map.get(value).add(doc._id);
      }
    }
    return fields.join('_');
  }

  // Fast path for collections keyed by integers (blocks by height): walk the
  // id range in order instead of scanning and sorting everything.
  _walkIntIds(filter, options) {
    const sortKeys = Object.keys(options.sort || {});
    const filterKeys = Object.keys(filter || {});
    if (!this.allIntIds || this.docs.size === 0) return null;
    if (sortKeys.length !== 1 || sortKeys[0] !== '_id') return null;
    if (filterKeys.length > 1 || (filterKeys.length === 1 && filterKeys[0] !== '_id')) return null;
    let lo = this.minId;
    let hi = this.maxId;
    const cond = filterKeys.length === 1 ? filter._id : {};
    if (cond === null || typeof cond !== 'object') return null;
    for (const [op, want] of Object.entries(cond)) {
      if (!Number.isInteger(want)) return null;
      if (op === '$gte') lo = Math.max(lo, want);
      else if (op === '$gt') lo = Math.max(lo, want + 1);
      else if (op === '$lte') hi = Math.min(hi, want);
      else if (op === '$lt') hi = Math.min(hi, want - 1);
      else return null;
    }
    const rows = [];
    const max = options.limit || Infinity;
    if (options.sort._id < 0) {
      for (let id = hi; id >= lo && rows.length < max; id--) if (this.docs.has(id)) rows.push(this.docs.get(id));
    } else {
      for (let id = lo; id <= hi && rows.length < max; id++) if (this.docs.has(id)) rows.push(this.docs.get(id));
    }
    return rows;
  }

  async findOne(filter, options = {}) {
    const rows = await this.find(filter, { ...options, limit: 1 }).toArray();
    return rows[0] || null;
  }

  find(filter, options = {}) {
    const run = () => {
      const walked = this._walkIntIds(filter, options);
      if (walked) return walked.map((d) => structuredClone(d));
      let rows = this._scan(filter);
      if (options.sort) {
        const order = Object.entries(options.sort);
        rows = rows.slice().sort((a, b) => {
          for (const [field, dir] of order) {
            const c = compare(a[field], b[field]);
            if (c !== 0) return dir < 0 ? -c : c;
          }
          return 0;
        });
      }
      if (options.limit) rows = rows.slice(0, options.limit);
      return rows.map((d) => structuredClone(d));
    };
    return {
      toArray: async () => run(),
      async *[Symbol.asyncIterator]() {
        for (const row of run()) yield row;
      },
    };
  }

  async countDocuments(filter) {
    return this._scan(filter).length;
  }

  async insertOne(doc) {
    if (doc._id === undefined) throw new Error('memdb: _id is required');
    if (this.docs.has(doc._id)) throw dupError('_id', doc._id);
    this._put(doc);
    return { acknowledged: true, insertedId: doc._id };
  }

  async insertMany(docs) {
    for (const doc of docs) await this.insertOne(doc);
    return { acknowledged: true, insertedCount: docs.length };
  }

  async replaceOne(filter, replacement, options = {}) {
    const [found] = this._scan(filter);
    if (found) {
      this._put({ ...replacement, _id: found._id }, found._id);
      return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
    }
    if (!options.upsert) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    const id = replacement._id !== undefined ? replacement._id : filter._id;
    await this.insertOne({ ...replacement, _id: id });
    return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
  }

  async updateOne(filter, update, options = {}) {
    for (const op of Object.keys(update)) {
      if (op !== '$set' && op !== '$setOnInsert') throw new Error('memdb: unsupported update ' + op);
    }
    const [found] = this._scan(filter);
    if (found) {
      this._put({ ...found, ...(update.$set || {}), _id: found._id }, found._id);
      return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
    }
    if (!options.upsert) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    const base = {};
    for (const [k, v] of Object.entries(filter)) if (v === null || typeof v !== 'object') base[k] = v;
    await this.insertOne({ ...base, ...(update.$setOnInsert || {}), ...(update.$set || {}) });
    return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
  }

  async deleteOne(filter) {
    const [found] = this._scan(filter);
    if (!found) return { deletedCount: 0 };
    this._remove(found._id);
    return { deletedCount: 1 };
  }

  async deleteMany(filter) {
    const found = this._scan(filter);
    for (const doc of found) this._remove(doc._id);
    return { deletedCount: found.length };
  }

  async bulkWrite(ops) {
    for (const op of ops) {
      if (op.replaceOne) await this.replaceOne(op.replaceOne.filter, op.replaceOne.replacement, { upsert: op.replaceOne.upsert });
      else if (op.deleteOne) await this.deleteOne(op.deleteOne.filter);
      else throw new Error('memdb: unsupported bulk op ' + Object.keys(op)[0]);
    }
    return { ok: 1 };
  }
}

// A backing store is the "disk" of the memory adapter. Passing the same backing
// to a second memory storage simulates a process restart in tests.
export function createMemoryBacking() {
  const collections = new Map();
  return {
    collection(name) {
      if (!collections.has(name)) collections.set(name, new MemCollection(name));
      return collections.get(name);
    },
    names() {
      return [...collections.keys()];
    },
  };
}
