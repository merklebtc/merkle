// Signed launch records carried by each launch Ordinal (inside the inscription's metadata, tag 5,
// as one CBOR byte string). Deterministic bytes, integers unsigned big endian.
//
// genesis  : MAGIC(4) ver(1) kind=0(1) scheme(1) rootPk(32) firstKeyHash(32) | sigLen(2) slhSig(7856)
// launch   : MAGIC(4) ver(1) kind=1(1) seq(4) mint(32) nameLen(1) name symLen(1) symbol creator(32)
//            pool(32) slot(8) time(8, unix seconds) nextKeyHash(32) | wotsSig(1088)
// The signed part is everything before the signature; messageHash = sha256(signed part).
// Launch seq n is signed by one time key n, whose hash was committed by genesis (n = 1) or by launch n - 1.
import { createHash } from 'node:crypto';
import bs58 from 'bs58';
import { slh_dsa_sha2_128s } from '@noble/post-quantum/slh-dsa.js';
import * as wots from '../pq/wots.js';
import { SLUG } from '../brand.js';

export const MAGIC = Buffer.from('BTLO', 'ascii');
export const VERSION = 1;
export const KIND_GENESIS = 0;
export const KIND_LAUNCH = 1;
export const SCHEME_SLH_128S = 1;
export const ROOT_SCHEME = 'slh-dsa-sha2-128s';
export const ROOT_PK_BYTES = 32;
export const ROOT_SIG_BYTES = 7856;
export const MAX_NAME = 64;
export const MAX_SYMBOL = 16;
export const SCHEME = 'SLH-DSA-SHA2-128s root key, WOTS+ SHA-256 one time keys (n=16, w=16)';

export class RecordError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RecordError';
    this.code = 'BAD_ORDINAL_RECORD';
  }
}

const sha256 = (b) => createHash('sha256').update(b).digest();
const hex = (b) => Buffer.from(b).toString('hex');

// ---- keys (derived from pqSeed, nothing private is stored) ----
function seed32(pqSeed) {
  const s = Buffer.from(pqSeed);
  if (s.length !== 32) throw new RecordError('pq seed must be 32 bytes');
  return s;
}
export function ordinalSeed(pqSeed) {
  return createHash('sha256').update(`${SLUG}/ordinal/wots\n`).update(seed32(pqSeed)).digest();
}
export function rootKeyFromSeed(pqSeed) {
  const okm = createHash('sha512').update(`${SLUG}/ordinal/slh-root\n`).update(seed32(pqSeed)).digest().subarray(0, 48);
  return slh_dsa_sha2_128s.keygen(new Uint8Array(okm));
}
export const keyHash = (pqSeed, seq) => wots.keygen(ordinalSeed(pqSeed), seq).publicKey;

// ---- field helpers ----
function key32(x, what) {
  let b;
  if (x instanceof Uint8Array) b = Buffer.from(x);
  else if (typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)) b = Buffer.from(x, 'hex');
  else if (typeof x === 'string') {
    try { b = Buffer.from(bs58.decode(x)); } catch { throw new RecordError(what + ' is not base58'); }
  } else throw new RecordError(what + ' missing');
  if (b.length !== 32) throw new RecordError(what + ' must be 32 bytes');
  return b;
}
function text(s, max, what) {
  if (typeof s !== 'string' || s.length === 0) throw new RecordError(what + ' missing');
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new RecordError(what + ' has control characters');
  const b = Buffer.from(s, 'utf8');
  if (b.length > max) throw new RecordError(what + ' longer than ' + max + ' bytes');
  return b;
}
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const head = (kind) => Buffer.concat([MAGIC, Buffer.from([VERSION, kind])]);

/** time in unix seconds (milliseconds are accepted and converted) */
export function toSeconds(t) {
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) throw new RecordError('time must be a non negative number');
  return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

// ---- genesis ----
export function genesisSigningBytes({ rootPublicKey, firstKeyHash }) {
  const pk = Buffer.from(rootPublicKey);
  if (pk.length !== ROOT_PK_BYTES) throw new RecordError('root public key must be 32 bytes');
  const first = Buffer.from(firstKeyHash);
  if (first.length !== 32) throw new RecordError('first key hash must be 32 bytes');
  return Buffer.concat([head(KIND_GENESIS), Buffer.from([SCHEME_SLH_128S]), pk, first]);
}

export function buildGenesis(pqSeed) {
  const root = rootKeyFromSeed(pqSeed);
  const firstKeyHash = keyHash(pqSeed, 1);
  const signed = genesisSigningBytes({ rootPublicKey: root.publicKey, firstKeyHash });
  const sig = slh_dsa_sha2_128s.sign(new Uint8Array(signed), root.secretKey);
  return encodeRecord({ kind: 'genesis', rootPublicKey: root.publicKey, firstKeyHash, rootSignature: sig });
}

// ---- launch ----
export function launchSigningBytes(r) {
  if (!Number.isSafeInteger(r.seq) || r.seq < 1 || r.seq > 0xffffffff) throw new RecordError('seq must be 1..2^32-1');
  const name = text(r.name, MAX_NAME, 'name');
  const symbol = text(r.symbol, MAX_SYMBOL, 'symbol');
  const slot = BigInt(r.slot ?? 0);
  if (slot < 0n || slot >= 1n << 64n) throw new RecordError('slot out of range');
  const next = Buffer.from(r.nextKeyHash || []);
  if (next.length !== 32) throw new RecordError('next key hash must be 32 bytes');
  return Buffer.concat([
    head(KIND_LAUNCH), u32(r.seq), key32(r.mint, 'mint'),
    Buffer.from([name.length]), name, Buffer.from([symbol.length]), symbol,
    key32(r.creator, 'creator'), key32(r.pool, 'pool'), u64(slot), u64(toSeconds(r.time)), next,
  ]);
}

/** Signs launch `seq` with one time key seq and commits to key seq + 1. -> record bytes */
export function buildLaunch(fields, pqSeed) {
  const seed = ordinalSeed(pqSeed);
  const nextKeyHash = wots.keygen(seed, fields.seq + 1).publicKey;
  const signed = launchSigningBytes({ ...fields, nextKeyHash });
  const signature = wots.sign(seed, fields.seq, sha256(signed));
  return Buffer.concat([signed, signature]);
}

// ---- encode / decode ----
export function encodeRecord(r) {
  if (r.kind === 'genesis') {
    const sig = Buffer.from(r.rootSignature);
    if (sig.length !== ROOT_SIG_BYTES) throw new RecordError('root signature must be ' + ROOT_SIG_BYTES + ' bytes');
    const len = Buffer.alloc(2);
    len.writeUInt16BE(sig.length);
    return Buffer.concat([genesisSigningBytes(r), len, sig]);
  }
  if (r.kind === 'launch') {
    const sig = Buffer.from(r.signature || []);
    if (sig.length !== wots.SIG_BYTES) throw new RecordError('signature must be ' + wots.SIG_BYTES + ' bytes');
    return Buffer.concat([launchSigningBytes(r), sig]);
  }
  throw new RecordError('unknown record kind');
}

export function decodeRecord(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new RecordError('record must be bytes');
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const take = (n, what) => {
    if (pos + n > buf.length) throw new RecordError('record too short reading ' + what);
    const out = buf.subarray(pos, pos + n);
    pos += n;
    return out;
  };
  if (!take(4, 'magic').equals(MAGIC)) throw new RecordError('not a launch record');
  const version = take(1, 'version')[0];
  if (version !== VERSION) throw new RecordError('unknown version ' + version);
  const kind = take(1, 'kind')[0];
  if (kind === KIND_GENESIS) {
    const scheme = take(1, 'scheme')[0];
    if (scheme !== SCHEME_SLH_128S) throw new RecordError('unknown root scheme');
    const rootPublicKey = Buffer.from(take(32, 'root public key'));
    const firstKeyHash = Buffer.from(take(32, 'first key hash'));
    const signedLen = pos;
    const sigLen = take(2, 'signature length').readUInt16BE(0);
    if (sigLen !== ROOT_SIG_BYTES) throw new RecordError('bad root signature length');
    const rootSignature = Buffer.from(take(sigLen, 'root signature'));
    if (pos !== buf.length) throw new RecordError('trailing bytes after genesis');
    const signed = Buffer.from(buf.subarray(0, signedLen));
    return { kind: 'genesis', version, seq: 0, rootScheme: ROOT_SCHEME, rootPublicKey, firstKeyHash, rootSignature, signed, bytes: buf.length };
  }
  if (kind !== KIND_LAUNCH) throw new RecordError('unknown kind ' + kind);
  const seq = take(4, 'seq').readUInt32BE(0);
  if (seq === 0) throw new RecordError('launch seq starts at 1');
  const mint = bs58.encode(take(32, 'mint'));
  const name = Buffer.from(take(take(1, 'name length')[0], 'name')).toString('utf8');
  const symbol = Buffer.from(take(take(1, 'symbol length')[0], 'symbol')).toString('utf8');
  const creator = bs58.encode(take(32, 'creator'));
  const pool = bs58.encode(take(32, 'pool'));
  const slot = take(8, 'slot').readBigUInt64BE(0);
  const time = Number(take(8, 'time').readBigUInt64BE(0));
  const nextKeyHash = Buffer.from(take(32, 'next key hash'));
  const signedLen = pos;
  const signature = Buffer.from(take(wots.SIG_BYTES, 'signature'));
  if (pos !== buf.length) throw new RecordError('trailing bytes after launch');
  const signed = Buffer.from(buf.subarray(0, signedLen));
  // canonical check: re-encoding must give the same bytes (rejects non utf8 names and the like)
  const rec = { kind: 'launch', version, seq, mint, name, symbol, creator, pool, slot, time, nextKeyHash, signature, signed, messageHash: sha256(signed), bytes: buf.length };
  if (!encodeRecord(rec).equals(buf)) throw new RecordError('record is not canonical');
  return rec;
}

/** JSON view of a decoded record (BigInt as string, bytes as hex) */
export function recordJson(r) {
  if (r.kind === 'genesis') return { kind: 'genesis', seq: 0, rootScheme: r.rootScheme, rootPublicKey: hex(r.rootPublicKey), firstKeyHash: hex(r.firstKeyHash) };
  return {
    kind: 'launch', seq: r.seq, mint: r.mint, name: r.name, symbol: r.symbol, creator: r.creator, pool: r.pool,
    slot: r.slot.toString(), time: r.time, nextKeyHash: hex(r.nextKeyHash), messageHash: hex(r.messageHash),
  };
}

export function verifyGenesis(g) {
  try {
    return slh_dsa_sha2_128s.verify(new Uint8Array(g.rootSignature), new Uint8Array(g.signed), new Uint8Array(g.rootPublicKey));
  } catch {
    return false;
  }
}

/**
 * records: decoded records or raw record bytes; genesis first, then launches in any order.
 * Walks genesis -> seq 1 -> seq 2 ... and checks every signature and every key hash link.
 * Optional rootPublicKey pins the expected root key. -> { ok, reason?, count, genesis, launches }
 */
export function verifyRecordChain(records, { rootPublicKey } = {}) {
  let list;
  try {
    list = records.map((r) => (r instanceof Uint8Array ? decodeRecord(r) : r));
  } catch (e) {
    return { ok: false, reason: 'malformed record: ' + e.message };
  }
  const g = list.find((r) => r.kind === 'genesis');
  if (!g) return { ok: false, reason: 'no genesis record' };
  if (list.filter((r) => r.kind === 'genesis').length > 1) return { ok: false, reason: 'more than one genesis' };
  if (rootPublicKey && hex(rootPublicKey) !== hex(g.rootPublicKey)) return { ok: false, reason: 'genesis root key is not the expected one' };
  if (!verifyGenesis(g)) return { ok: false, reason: 'genesis root signature is invalid' };
  const launches = list.filter((r) => r.kind === 'launch').sort((a, b) => a.seq - b.seq);
  let expected = g.firstKeyHash;
  for (let i = 0; i < launches.length; i++) {
    const r = launches[i];
    if (r.seq !== i + 1) return { ok: false, reason: 'seq ' + r.seq + ' found where ' + (i + 1) + ' was expected' };
    const mh = sha256(r.signed);
    let pk;
    try { pk = wots.recoverPublicKey(mh, r.signature, r.seq); } catch { return { ok: false, reason: 'signature of seq ' + r.seq + ' is malformed' }; }
    if (!pk.equals(expected)) return { ok: false, reason: 'seq ' + r.seq + ' is not signed by the committed key' };
    expected = r.nextKeyHash;
  }
  return { ok: true, count: launches.length, genesis: g, launches };
}
