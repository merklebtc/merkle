// Merkle mining: the work a browser does and how it is checked.
//
// A round follows a Bitcoin block. Its job carries the last few verified Bitcoin headers and the inclusion
// proof of a recent vault deposit. The miner's browser checks every header's proof of work and link, checks
// the deposit proof lands on its header's merkle root, and folds what it computed into the round's seal:
//
//   seal  = sha256( "merkle-mine-v1" || height u32 LE || tip block hash || deposit merkle root )
//           (hashes in internal byte order, as they appear inside Bitcoin data)
//   share = sha256d( seal (32) || miner wallet (32) || nonce u64 LE )
//
// seal || wallet is exactly one SHA-256 block, so a miner hashes one block plus the outer hash per nonce.
// A share is worth 2^(bits - minBits) when its hash starts with at least `bits` zero bits.
import { createHash } from 'node:crypto';
import bs58 from 'bs58';
import { dsha256, parseHeader, checkPow, verifyMerkleProof } from '../lightclient/core.js';

const TAG = Buffer.from('merkle-mine-v1');
const fromDisplay = (h) => Buffer.from(h, 'hex').reverse();

export function walletBytes(w) {
  const b = Buffer.from(bs58.decode(String(w)));
  if (b.length !== 32) throw new Error('mining: wallet must be a 32 byte Solana address');
  return b;
}

// Checks a job's headers and deposit proof. -> { ok, tipHash, root } (both display hex) or { ok: false, reason }
export function checkJob(job, powLimit) {
  const hs = job.headers || [];
  if (!hs.length) return { ok: false, reason: 'no headers' };
  let prev = null, tipHash = null;
  for (const hex of hs) {
    if (!checkPow(hex, powLimit)) return { ok: false, reason: 'header proof of work fails' };
    const h = parseHeader(hex);
    if (prev && h.prevHash !== prev) return { ok: false, reason: 'headers do not link' };
    prev = tipHash = dsha256(Buffer.from(hex, 'hex')).reverse().toString('hex');
  }
  let root = '00'.repeat(32);
  if (job.proof) {
    const p = job.proof;
    if (!checkPow(p.headerHex, powLimit)) return { ok: false, reason: 'proof header fails' };
    const mr = parseHeader(p.headerHex).merkleRoot;
    if (!verifyMerkleProof({ txid: p.txid, pos: p.pos, siblings: p.siblings, merkleRoot: mr })) return { ok: false, reason: 'deposit proof fails' };
    root = mr;
  }
  return { ok: true, tipHash, root };
}

export function sealOf(height, tipHash, root) {
  const h = Buffer.alloc(4); h.writeUInt32LE(height >>> 0);
  return createHash('sha256').update(Buffer.concat([TAG, h, fromDisplay(tipHash), fromDisplay(root)])).digest();
}

export function shareHash(seal, wallet, nonce) {
  const n = Buffer.alloc(8); n.writeBigUInt64LE(BigInt(nonce));
  return dsha256(Buffer.concat([seal, walletBytes(wallet), n]));
}

export function zeroBits(buf) {
  let n = 0;
  for (const b of buf) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; }
  return n;
}
