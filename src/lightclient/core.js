// Pure Bitcoin SPV math: header parsing, proof of work, difficulty retarget, merkle proofs.
// Hex conventions: hashes are given and returned in display order (reversed bytes, as explorers show).
import { createHash } from 'node:crypto';

export const RETARGET_INTERVAL = 2016;
export const TARGET_TIMESPAN = 14 * 24 * 60 * 60; // two weeks in seconds
export const POW_LIMIT = 0x00000000ffffffffffffffffffffffffffffffffffffffffffffffffffffffffn;
export const POW_LIMIT_BITS = 0x1d00ffff;

const HEX = /^[0-9a-f]*$/i;
const isHash = (h) => typeof h === 'string' && h.length === 64 && HEX.test(h);

export function dsha256(buf) {
  return createHash('sha256').update(createHash('sha256').update(buf).digest()).digest();
}
const rev = (buf) => Buffer.from(buf).reverse();
const toDisplay = (buf) => rev(buf).toString('hex');
const fromDisplay = (hex) => rev(Buffer.from(hex, 'hex'));

function headerBytes(hexOrBytes) {
  const b = typeof hexOrBytes === 'string'
    ? (HEX.test(hexOrBytes) && hexOrBytes.length === 160 ? Buffer.from(hexOrBytes, 'hex') : null)
    : Buffer.from(hexOrBytes);
  if (!b || b.length !== 80) throw new Error('header must be 80 bytes');
  return b;
}

/** 80 byte header hex -> fields. prevHash and merkleRoot in display order. */
export function parseHeader(hex) {
  const b = headerBytes(hex);
  return {
    version: b.readInt32LE(0),
    prevHash: toDisplay(b.subarray(4, 36)),
    merkleRoot: toDisplay(b.subarray(36, 68)),
    time: b.readUInt32LE(68),
    bits: b.readUInt32LE(72),
    nonce: b.readUInt32LE(76),
    hash: toDisplay(dsha256(b)),
    hex: b.toString('hex'),
  };
}

/** Rebuild the 80 byte header from Esplora block fields. */
export function serializeHeader({ version, prevHash, merkleRoot, time, bits, nonce }) {
  const b = Buffer.alloc(80);
  b.writeInt32LE(version | 0, 0);
  fromDisplay(prevHash || '0'.repeat(64)).copy(b, 4);
  fromDisplay(merkleRoot).copy(b, 36);
  b.writeUInt32LE(time >>> 0, 68);
  b.writeUInt32LE(bits >>> 0, 72);
  b.writeUInt32LE(nonce >>> 0, 76);
  return b.toString('hex');
}

/** double sha256 of the header, displayed reversed */
export function headerHash(hex) {
  return toDisplay(dsha256(headerBytes(hex)));
}

/** compact bits -> target (BigInt). Negative or overflowing encodings throw. */
export function bitsToTarget(bits) {
  bits = Number(bits) >>> 0;
  const exp = bits >>> 24;
  const mant = bits & 0x007fffff;
  if (bits & 0x00800000 && mant !== 0) throw new Error('negative target');
  let t = exp <= 3 ? BigInt(mant >>> (8 * (3 - exp))) : BigInt(mant) << BigInt(8 * (exp - 3));
  if (mant !== 0 && (exp > 34 || (mant > 0xff && exp > 33) || (mant > 0xffff && exp > 32))) throw new Error('target overflow');
  return t;
}

/** target -> compact bits, same rounding as Bitcoin Core's GetCompact */
export function targetToBits(target) {
  target = BigInt(target);
  if (target <= 0n) return 0;
  let size = Math.ceil(target.toString(16).length / 2);
  let compact = size <= 3 ? Number(target << BigInt(8 * (3 - size))) : Number(target >> BigInt(8 * (size - 3)));
  if (compact & 0x00800000) { compact >>>= 8; size += 1; }
  return ((size << 24) | compact) >>> 0;
}

/** hash (display hex) <= target from bits, and target within the mainnet limit */
export function checkPow(hex, powLimit = POW_LIMIT) {
  const h = parseHeader(hex);
  let target;
  try { target = bitsToTarget(h.bits); } catch { return false; }
  if (target <= 0n || target > powLimit) return false;
  return BigInt('0x' + h.hash) <= target;
}

/** expected work for a header with these bits: 2^256 / (target + 1) */
export function workOf(bits) {
  const t = bitsToTarget(bits);
  if (t <= 0n) return 0n;
  return (1n << 256n) / (t + 1n);
}

/**
 * Mainnet difficulty rule for the block at `height`.
 * prevBits: bits of block height-1. At a retarget height (height % 2016 == 0) also pass
 * firstTime (time of block height-2016) and lastTime (time of block height-1). Bitcoin's well known
 * off by one: the timespan covers 2015 intervals, not 2016.
 */
export function nextBits({ height, prevBits, firstTime, lastTime, powLimit = POW_LIMIT }) {
  if (height % RETARGET_INTERVAL !== 0) return Number(prevBits) >>> 0;
  if (!Number.isFinite(firstTime) || !Number.isFinite(lastTime)) throw new Error('retarget needs firstTime and lastTime');
  let span = lastTime - firstTime;
  if (span < TARGET_TIMESPAN / 4) span = TARGET_TIMESPAN / 4;
  if (span > TARGET_TIMESPAN * 4) span = TARGET_TIMESPAN * 4;
  let t = bitsToTarget(prevBits) * BigInt(span) / BigInt(TARGET_TIMESPAN);
  if (t > powLimit) t = powLimit;
  return targetToBits(t);
}

/**
 * Recompute a Bitcoin merkle root from txid, position and sibling hashes (all display order hex,
 * as Esplora's /merkle-proof returns them) and compare with merkleRoot (display order).
 */
export function verifyMerkleProof({ txid, pos, siblings, merkleRoot }) {
  if (!isHash(txid) || !isHash(merkleRoot) || !Array.isArray(siblings) || !siblings.every(isHash)) return false;
  if (!Number.isInteger(pos) || pos < 0 || siblings.length > 32 || pos >= 2 ** siblings.length) return false;
  let node = fromDisplay(txid);
  let idx = pos;
  for (const s of siblings) {
    const sib = fromDisplay(s);
    node = dsha256(idx & 1 ? Buffer.concat([sib, node]) : Buffer.concat([node, sib]));
    idx >>>= 1;
  }
  return toDisplay(node) === merkleRoot.toLowerCase();
}

/**
 * Raw tx hex -> { txid, strippedSize } where txid hashes the non witness serialization.
 * Used to refuse 64 byte transactions (the known merkle tree ambiguity) and to bind a txid to real bytes.
 */
export function txidOfRaw(hex) {
  const b = Buffer.from(hex, 'hex');
  let o = 0;
  const need = (n) => { if (o + n > b.length) throw new Error('truncated tx'); };
  const varint = () => {
    need(1); const f = b[o++];
    if (f < 0xfd) return f;
    if (f === 0xfd) { need(2); const v = b.readUInt16LE(o); o += 2; return v; }
    if (f === 0xfe) { need(4); const v = b.readUInt32LE(o); o += 4; return v; }
    need(8); const v = Number(b.readBigUInt64LE(o)); o += 8; return v;
  };
  need(4); o = 4;
  const segwit = b[4] === 0 && b[5] === 1;
  if (segwit) o += 2;
  const ioStart = o;
  const nIn = varint();
  for (let i = 0; i < nIn; i++) { need(36); o += 36; const l = varint(); need(l + 4); o += l + 4; }
  const nOut = varint();
  for (let i = 0; i < nOut; i++) { need(8); o += 8; const l = varint(); need(l); o += l; }
  const ioEnd = o;
  if (segwit) for (let i = 0; i < nIn; i++) { const n = varint(); for (let k = 0; k < n; k++) { const l = varint(); need(l); o += l; } }
  need(4);
  if (o + 4 !== b.length) throw new Error('trailing bytes in tx');
  const stripped = Buffer.concat([b.subarray(0, 4), b.subarray(ioStart, ioEnd), b.subarray(o, o + 4)]);
  return { txid: toDisplay(dsha256(stripped)), strippedSize: stripped.length };
}
