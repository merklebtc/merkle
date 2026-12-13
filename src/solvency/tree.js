// Merkle sum tree for proof of liabilities.
//
// Every BTC token balance on Solana is one leaf. Each node carries a hash and the sum of the sats below it,
// so the root commits to every balance and to their total at once. A holder checks their own balance is in
// the root with a short path, and anyone checks the root total against the BTC in the vault.
//
//   leaf  = sha256( 0x00 || owner (32 bytes) || amount (u64, big endian) )
//   node  = sha256( 0x01 || left hash || left sum (u64 BE) || right hash || right sum (u64 BE) )
//   sum   = left sum + right sum
//
// Leaves are ordered by owner bytes. A level with an odd count carries its last node up unchanged (never
// duplicated, so nothing is counted twice). A path step is { hash, sum, side } where side is the side the
// sibling sits on: 'L' means the sibling is the left child.
import { createHash } from 'node:crypto';
import bs58 from 'bs58';

const U64_MAX = (1n << 64n) - 1n;

function u64be(v) {
  const n = BigInt(v);
  if (n < 0n || n > U64_MAX) throw new Error('solvency: amount out of range');
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(n);
  return b;
}
const sha = (...parts) => createHash('sha256').update(Buffer.concat(parts)).digest();

export function ownerBytes(owner) {
  const b = Buffer.from(bs58.decode(owner));
  if (b.length !== 32) throw new Error('solvency: owner must be a 32 byte Solana address');
  return b;
}

export function leafHash(owner, amount) {
  return sha(Buffer.from([0]), ownerBytes(owner), u64be(amount));
}

export function nodeHash(l, r) {
  return sha(Buffer.from([1]), l.hash, u64be(l.sum), r.hash, u64be(r.sum));
}

function join(l, r) {
  const sum = l.sum + r.sum;
  if (sum > U64_MAX) throw new Error('solvency: sum out of range');
  return { hash: nodeHash(l, r), sum };
}

// rows: [{ owner, amount }] -> { root: { hash, sum }, leaves, levels }
// Balances of the same owner are merged; zero balances are left out.
export function buildTree(rows) {
  const merged = new Map();
  for (const r of rows) {
    const a = BigInt(r.amount);
    if (a < 0n) throw new Error('solvency: negative balance');
    if (a === 0n) continue;
    ownerBytes(r.owner);
    merged.set(r.owner, (merged.get(r.owner) || 0n) + a);
  }
  const leaves = [...merged]
    .map(([owner, amount]) => ({ owner, amount, key: ownerBytes(owner) }))
    .sort((a, b) => Buffer.compare(a.key, b.key))
    .map(({ owner, amount }) => ({ owner, amount }));
  if (!leaves.length) return { root: { hash: Buffer.alloc(32), sum: 0n }, leaves, levels: [] };
  const levels = [leaves.map((l) => ({ hash: leafHash(l.owner, l.amount), sum: l.amount }))];
  while (levels[levels.length - 1].length > 1) {
    const cur = levels[levels.length - 1], next = [];
    for (let i = 0; i < cur.length; i += 2) next.push(i + 1 < cur.length ? join(cur[i], cur[i + 1]) : cur[i]);
    levels.push(next);
  }
  return { root: levels[levels.length - 1][0], leaves, levels };
}

// The path for leaf i, bottom up.
export function pathFor(tree, i) {
  if (!tree.levels.length || i < 0 || i >= tree.leaves.length) return null;
  const path = [];
  let idx = i;
  for (let l = 0; l < tree.levels.length - 1; l++) {
    const row = tree.levels[l];
    const sib = idx % 2 === 0 ? idx + 1 : idx - 1;
    if (sib < row.length) path.push({ hash: row[sib].hash.toString('hex'), sum: row[sib].sum.toString(), side: idx % 2 === 0 ? 'R' : 'L' });
    idx = Math.floor(idx / 2);
  }
  return path;
}

export function proofFor(tree, owner) {
  const i = tree.leaves.findIndex((l) => l.owner === owner);
  if (i < 0) return null;
  return { owner, amount: tree.leaves[i].amount.toString(), index: i, path: pathFor(tree, i) };
}

// Recomputes the root from a proof. -> { ok, hash, sum, reason? }
export function verifyProof(proof, root) {
  try {
    let cur = { hash: leafHash(proof.owner, proof.amount), sum: BigInt(proof.amount) };
    if (cur.sum <= 0n) return { ok: false, reason: 'empty balance' };
    for (const s of proof.path || []) {
      if (!/^[0-9a-f]{64}$/.test(s.hash)) return { ok: false, reason: 'bad step' };
      const sib = { hash: Buffer.from(s.hash, 'hex'), sum: BigInt(s.sum) };
      if (sib.sum < 0n) return { ok: false, reason: 'negative sum' };
      if (s.side === 'L') cur = join(sib, cur);
      else if (s.side === 'R') cur = join(cur, sib);
      else return { ok: false, reason: 'bad side' };
    }
    const hash = cur.hash.toString('hex');
    if (root && (hash !== String(root.hash) || cur.sum.toString() !== String(root.sum))) return { ok: false, hash, sum: cur.sum.toString(), reason: 'root does not match' };
    return { ok: true, hash, sum: cur.sum.toString() };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
}
