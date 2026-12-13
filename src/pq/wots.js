// WOTS+ one-time signatures over SHA-256 (the "simple" tweakable hash construction of SPHINCS+ / FIPS 205
// instantiated with SHA-256, no bitmasks). Parameters:
//   n = 16 bytes (128-bit security, the same level as SLH-DSA-SHA2-128s and Bitcoin's SHRINCS proposal)
//   w = 16 (4 bits per digit)
//   message = 32 byte hash  -> len1 = 64 digits
//   checksum = sum(15 - d) <= 960 < 16^3          -> len2 = 3 digits
//   len = 67 chains, signature = pubSeed(16) || 67 * 16 = 1088 bytes
// Every one-time key is derived from (seed, seq); nothing private is ever stored.
import { createHash } from 'node:crypto';
import { SLUG } from '../brand.js';

export const N = 16;
export const W = 16;
export const LEN1 = 64;
export const LEN2 = 3;
export const LEN = LEN1 + LEN2;
export const SIG_BYTES = N + LEN * N;
export const PK_HASH_BYTES = 32;
export const SCHEME = 'wots+sha256-n16-w16';

const TAG_SK = Buffer.from(`${SLUG}/anchor/wots/sk\n`);
const TAG_PUBSEED = Buffer.from(`${SLUG}/anchor/wots/pubseed\n`);
const TAG_PK = Buffer.from(`${SLUG}/anchor/wots/pk\n`);

export class WotsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WotsError';
    this.code = 'BAD_WOTS';
  }
}

function u64(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}

function checkSeq(seq) {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new WotsError('seq must be a non negative safe integer');
}

function checkSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.length < 32) throw new WotsError('seed must be at least 32 bytes');
}

// 16 byte address: seq u64 | chain u32 | step u32.
function address(seq, chain, step) {
  const a = Buffer.alloc(16);
  a.writeBigUInt64BE(BigInt(seq), 0);
  a.writeUInt32BE(chain, 8);
  a.writeUInt32BE(step, 12);
  return a;
}

// F(pubSeed, adrs, x) = sha256(pubSeed || adrs || x)[0..16]
function F(pubSeed, seq, chain, step, x) {
  return createHash('sha256').update(pubSeed).update(address(seq, chain, step)).update(x).digest().subarray(0, N);
}

// Apply `steps` hash steps starting at position `start`.
function chainHash(pubSeed, seq, chain, x, start, steps) {
  let out = x;
  for (let s = start; s < start + steps; s++) out = F(pubSeed, seq, chain, s, out);
  return out;
}

function pubSeedOf(seed, seq) {
  return createHash('sha256').update(TAG_PUBSEED).update(seed).update(u64(seq)).digest().subarray(0, N);
}

function secretChain(seed, seq, i) {
  const idx = Buffer.alloc(4);
  idx.writeUInt32BE(i);
  return createHash('sha256').update(TAG_SK).update(seed).update(u64(seq)).update(idx).digest().subarray(0, N);
}

// 32 byte message hash -> 67 base-16 digits (64 message digits, 3 checksum digits, big endian nibbles).
export function digits(messageHash) {
  const m = toBytes(messageHash, 32, 'message hash');
  const d = new Array(LEN);
  let csum = 0;
  for (let i = 0; i < 32; i++) {
    d[2 * i] = m[i] >> 4;
    d[2 * i + 1] = m[i] & 15;
  }
  for (let i = 0; i < LEN1; i++) csum += W - 1 - d[i];
  d[64] = (csum >> 8) & 15;
  d[65] = (csum >> 4) & 15;
  d[66] = csum & 15;
  return d;
}

function toBytes(x, len, what) {
  let b;
  if (typeof x === 'string' && /^[0-9a-f]*$/.test(x)) b = Buffer.from(x, 'hex');
  else if (x instanceof Uint8Array) b = Buffer.from(x.buffer, x.byteOffset, x.byteLength);
  else throw new WotsError(what + ' must be bytes or lowercase hex');
  if (b.length !== len) throw new WotsError(what + ' must be ' + len + ' bytes');
  return b;
}

function compress(pubSeed, seq, ends) {
  const h = createHash('sha256').update(TAG_PK).update(pubSeed).update(u64(seq));
  for (const e of ends) h.update(e);
  return h.digest();
}

// -> { publicKey: 32 byte Buffer (the compressed public key hash), pubSeed }
export function keygen(seed, seq) {
  checkSeed(seed);
  checkSeq(seq);
  const pubSeed = pubSeedOf(seed, seq);
  const ends = [];
  for (let i = 0; i < LEN; i++) ends.push(chainHash(pubSeed, seq, i, secretChain(seed, seq, i), 0, W - 1));
  return { publicKey: compress(pubSeed, seq, ends), pubSeed };
}

export function sign(seed, seq, messageHash) {
  checkSeed(seed);
  checkSeq(seq);
  const d = digits(messageHash);
  const pubSeed = pubSeedOf(seed, seq);
  const parts = [pubSeed];
  for (let i = 0; i < LEN; i++) parts.push(chainHash(pubSeed, seq, i, secretChain(seed, seq, i), 0, d[i]));
  return Buffer.concat(parts);
}

// -> 32 byte public key hash the signature belongs to. Throws WotsError on malformed input.
export function recoverPublicKey(messageHash, signature, seq) {
  checkSeq(seq);
  const sig = toBytes(signature, SIG_BYTES, 'signature');
  const d = digits(messageHash);
  const pubSeed = sig.subarray(0, N);
  const ends = [];
  for (let i = 0; i < LEN; i++) {
    const part = sig.subarray(N + i * N, N + (i + 1) * N);
    ends.push(chainHash(pubSeed, seq, i, part, d[i], W - 1 - d[i]));
  }
  return compress(pubSeed, seq, ends);
}

export function verify(messageHash, signature, seq, publicKey) {
  try {
    const pk = toBytes(publicKey, PK_HASH_BYTES, 'public key');
    return recoverPublicKey(messageHash, signature, seq).equals(pk);
  } catch {
    return false;
  }
}
