// Proof of reserves and liabilities.
//
// Reserves: the sats in the Bitcoin vault, each one checked by the SPV light client.
// Liabilities: every BTC token balance on Solana, put into a Merkle sum tree (tree.js). The root commits to
// every balance and the total. The total must equal the token's on chain supply at the same slot, and the
// supply may never pass the verified reserves.
//
// Each snapshot is written once and its root is posted on Solana in a memo from the app wallet:
//   merkle-por:<k>:<root hash>:<liabilities sats>:<reserve sats>:<bitcoin height>
// The memo is the idempotency key too, so a retry after a crash finds the memo already on chain.
//
// Records (insert only):
//   solvency:snap    <k>   { k, slot, at, root, liabilitiesSats, supplySats, reserveSats, btcHeight, btcHash, holders }
//   solvency:leaves  <k>   [[owner, sats], ...]   every leaf, so anyone can rebuild the tree
//   solvency:anchor  <k>   { signature, memo, at }
import { buildTree, proofFor, verifyProof } from './tree.js';

export const NS_SNAP = 'solvency:snap';
export const NS_LEAVES = 'solvency:leaves';
export const NS_ANCHOR = 'solvency:anchor';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const pad = (k) => String(k).padStart(6, '0');
const big = (v) => { try { return BigInt(v ?? 0); } catch { return 0n; } };

export function anchorMemo(s) {
  return `merkle-por:${s.k}:${s.root.hash}:${s.liabilitiesSats}:${s.reserveSats}:${s.btcHeight ?? 0}`;
}

export function createSolvency({ storage, sol, token, vault, lightClient = null, isActive = async () => true, config = {}, log = () => {}, now = Date.now, web3 = null, snapshot = null }) {
  const say = (m) => { try { log('[solvency] ' + m); } catch { /* never stops the loop */ } };
  const anchorOn = config.solvencyAnchor !== false;
  const refreshMs = Number(config.solvencyRefreshMs ?? 6 * 3600_000); // a new snapshot at least this often
  const tries = Number(config.solvencySnapshotTries ?? 3);
  let last = null, busy = false;
  const trees = new Map(); // k -> tree, rebuilt from the stored leaves on demand

  async function btcMint() {
    const m = token.mint ? token.mint() : null;
    if (m) return m;
    try { const r = await token.ensureMint(); return r.mint || r; } catch { return null; }
  }

  // Every token account of the mint at one slot -> { slot, rows: [{ owner, amount }] }
  async function holdersAt(mint) {
    if (snapshot) return snapshot(mint);
    const W = web3 || (await import('@solana/web3.js'));
    await sol.ready();
    const res = await sol.connection.getProgramAccounts(new W.PublicKey(TOKEN_PROGRAM), {
      commitment: 'confirmed', withContext: true, filters: [{ dataSize: 165 }, { memcmp: { offset: 0, bytes: mint } }],
    });
    const list = res.value || res;
    const rows = [];
    for (const r of list) {
      const d = r.account.data;
      const amount = d.readBigUInt64LE(64);
      if (amount > 0n) rows.push({ owner: new W.PublicKey(d.subarray(32, 64)).toBase58(), amount });
    }
    return { slot: res.context ? res.context.slot : null, rows };
  }

  async function snaps() { return (await storage.kvList(NS_SNAP, { limit: 1e9 })).map((r) => r.value); }
  async function latest() { const r = await storage.kvList(NS_SNAP, { limit: 1, desc: true }); return r.length ? r[0].value : null; }

  // Supply and balances are read in two calls. Only a pair that agrees is kept.
  async function consistentHolders(mint) {
    for (let i = 0; i < tries; i++) {
      const before = big(await sol.supply(mint));
      const snap = await holdersAt(mint);
      const after = big(await sol.supply(mint));
      const total = snap.rows.reduce((a, r) => a + big(r.amount), 0n);
      if (before === after && total === after) return { ...snap, supply: after };
    }
    return null;
  }

  async function tick() {
    if (busy) return last;
    busy = true;
    try {
      const mint = await btcMint();
      if (!mint) return (last = { state: 'idle', at: now() });
      // finish an anchor a crash left behind
      const prev = await latest();
      if (prev) await anchor(prev);

      const r = await vault.reserves();
      const reserveSats = big(r.sats);
      const snap = await consistentHolders(mint);
      if (!snap) { say('balances moved during the snapshot, trying next round'); return (last = { state: 'moving', at: now() }); }
      const tree = buildTree(snap.rows);
      const root = { hash: tree.root.hash.toString('hex'), sum: tree.root.sum.toString() };
      const fresh = !prev || prev.root.hash !== root.hash || String(prev.reserveSats) !== reserveSats.toString() || now() - prev.at >= refreshMs;
      if (!fresh) return (last = { state: 'current', k: prev.k, at: now() });

      const tip = lightClient && typeof lightClient.tip === 'function' ? lightClient.tip() : null;
      const k = prev ? prev.k + 1 : 1;
      if (await storage.kvGet(NS_SNAP, pad(k))) throw new Error('solvency: snapshot already exists');
      const rec = {
        k, slot: snap.slot, at: now(), root,
        liabilitiesSats: root.sum, supplySats: snap.supply.toString(), reserveSats: reserveSats.toString(),
        btcHeight: tip?.height ?? null, btcHash: tip?.hash ?? null, holders: tree.leaves.length,
      };
      await storage.kvSet(NS_LEAVES, pad(k), tree.leaves.map((l) => [l.owner, l.amount.toString()]));
      await storage.kvSet(NS_SNAP, pad(k), rec);
      trees.set(k, tree);
      if (big(rec.liabilitiesSats) > reserveSats) say(`snapshot ${k}: liabilities ${rec.liabilitiesSats} pass reserves ${reserveSats}`);
      else say(`snapshot ${k}: ${rec.holders} balances, ${rec.liabilitiesSats} sats owed, ${reserveSats} sats held`);
      await anchor(rec);
      return (last = { state: 'snapshot', k, at: now() });
    } catch (e) {
      say('paused: ' + (e?.message || e));
      return (last = { state: 'error', error: String(e?.message || e), at: now() });
    } finally { busy = false; }
  }

  async function anchor(rec) {
    if (!anchorOn || !(await isActive())) return null;
    const have = await storage.kvGet(NS_ANCHOR, pad(rec.k));
    if (have) return have;
    const memo = anchorMemo(rec);
    const prior = sol.findByMemo ? await sol.findByMemo(memo) : null;
    const signature = prior || (await sol.memo(memo)).signature;
    const a = { signature, memo, at: now() };
    await storage.kvSet(NS_ANCHOR, pad(rec.k), a);
    return a;
  }

  async function treeOf(k) {
    if (trees.has(k)) return trees.get(k);
    const leaves = await storage.kvGet(NS_LEAVES, pad(k));
    if (!leaves) return null;
    const t = buildTree(leaves.map(([owner, amount]) => ({ owner, amount })));
    trees.clear(); // keep one rebuilt tree in memory
    trees.set(k, t);
    return t;
  }

  async function withAnchor(s) {
    const a = await storage.kvGet(NS_ANCHOR, pad(s.k));
    return { ...s, solvent: big(s.liabilitiesSats) <= big(s.reserveSats), ...(a ? { anchor: { signature: a.signature, memo: a.memo } } : {}) };
  }

  async function status() {
    const s = await latest();
    return s ? await withAnchor(s) : { ...(last ? { last } : {}) };
  }

  async function snapshotOf(k) {
    const s = await storage.kvGet(NS_SNAP, pad(k));
    return s ? withAnchor(s) : null;
  }

  async function history({ limit = 50 } = {}) {
    const rows = await storage.kvList(NS_SNAP, { limit: Math.min(Number(limit) || 50, 500), desc: true });
    return Promise.all(rows.map((r) => withAnchor(r.value)));
  }

  // -> { snapshot, proof } for an owner in snapshot k (default the latest), or null when not in it
  async function proof(owner, k = null) {
    const s = k ? await storage.kvGet(NS_SNAP, pad(k)) : await latest();
    if (!s) return null;
    const t = await treeOf(s.k);
    if (!t) return null;
    const p = proofFor(t, owner);
    return { snapshot: await withAnchor(s), proof: p };
  }

  async function leaves(k) {
    const s = await storage.kvGet(NS_SNAP, pad(k));
    if (!s) return null;
    return { snapshot: await withAnchor(s), leaves: await storage.kvGet(NS_LEAVES, pad(k)) };
  }

  return { tick, status, history, snapshotOf, proof, leaves, verifyProof, stop() { busy = false; } };
}

export { buildTree, proofFor, verifyProof };
