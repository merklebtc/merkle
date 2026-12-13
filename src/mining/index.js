// Merkle mining: browsers mine shares against each Bitcoin block and are paid in BTC on Solana.
//
// Rounds. Round h opens when the light client's tip is block h and closes when a newer block arrives. Its job
// is the last `miningHeaders` verified headers plus the inclusion proof of the newest vault deposit; the seal
// (work.js) folds in what the miner's browser computed from them.
//
// Shares. POST { user, height, nonce, bits }: valid when sha256d(seal || user || nonce) starts with `bits` zero
// bits and bits >= minBits. Weight 2^(bits - minBits). Each nonce counts once per wallet and round.
//
// Rewards. The mining pool is funded by the owner (mine:fund). At close the round's pot is
// miningSatsPerBlock, or what is left in the pool, never more than the desk holds above what it already owes;
// it is split by weight. Wallets holding at least miningBoostMin $MERKLE get miningBoostBps on their weight.
// Credits gather and are paid in BTC on Solana in batches once a wallet passes miningMinPayoutSats.
// Each closed round's credits form a Merkle sum tree whose root is posted on Solana:
//   merkle-mine:<height>:<root hash>:<pot sats>
//
// Records:
//   mine:work    <height>          { work: { wallet: weight } }        (open round, rewritten as shares land)
//   mine:round   <height>          { height, seal, tipHash, potSats, work, miners, root, at }   (insert only)
//   mine:credit  <height>          { wallet: sats }                    (insert only)
//   mine:anchor  <height>          { signature, memo }                 (insert only)
//   mine:fund    <k>               { k, sats, how, at }                 (insert only, pool funding)
//   mine:batch   <k>               { k, at, pays: [[wallet, sats]] }   (insert only, written before paying)
//   mine:paid    <k>:<wallet>      { signature }                       (insert only)
import { sealOf, shareHash, zeroBits, walletBytes } from './work.js';
import { buildTree } from '../solvency/tree.js';

const pad = (n, w = 9) => String(n).padStart(w, '0');
const big = (v, d = 0n) => { try { return v == null || v === '' ? d : BigInt(v); } catch { return d; } };
const ZERO = '00'.repeat(32);

export class MineError extends Error { constructor(code, message) { super(message); this.code = code; } }

export function createMining({ storage, sol, token, lightClient, vault, merkleMint = async () => null, isActive = async () => true, config = {}, log = () => {}, now = Date.now }) {
  const say = (m) => { try { log('[mining] ' + m); } catch { /* never stops the loop */ } };
  const c = {
    minBits: Number(config.miningMinBits ?? 20),
    maxBits: Number(config.miningMaxBits ?? 52),
    headers: Number(config.miningHeaders ?? 6),
    satsPerBlock: big(config.miningSatsPerBlock, 500n),
    deskFloor: big(config.miningDeskFloorSats, 0n),
    minPayout: big(config.miningMinPayoutSats, 1_000n),
    payEveryMs: Number(config.miningPayEveryMs ?? 3_600_000),
    boostMin: big(config.miningBoostMin, 100_000n * 1_000_000n), // 100k $MERKLE at 6 decimals
    boostBps: big(config.miningBoostBps, 15_000n),
    anchor: config.miningAnchor !== false,
    maxNonces: Number(config.miningMaxNoncesPerWallet ?? 5_000),
  };

  let job = null;               // { height, tipHash, root, seal, headers, proof, openedAt }
  let work = new Map();         // wallet -> weight (BigInt) for job.height
  let seen = new Map();         // wallet -> Set(nonce)
  let dirty = false, busy = false, lastPayAt = 0;
  const boostCache = new Map(); // wallet -> { at, boosted }

  async function btcMint() { const m = token.mint ? token.mint() : null; return m || null; }

  async function buildJob(tip) {
    const headers = [];
    for (let h = Math.max(0, tip.height - c.headers + 1); h <= tip.height; h++) {
      const r = await lightClient.getHeader(h);
      if (r) headers.push(r.hex);
    }
    // newest verified vault deposit, proved against a header the light client holds
    let proof = null, root = ZERO;
    try {
      const res = await vault.reserves();
      const u = (res.utxos || []).filter((x) => x.verified && x.height).sort((a, b) => b.height - a.height)[0];
      if (u && lightClient.proofFor) {
        const p = await lightClient.proofFor(u.txid);
        if (p && p.ok) { proof = { txid: u.txid, pos: p.proof.pos, siblings: p.proof.siblings, headerHex: p.headerHex, height: p.height }; root = p.merkleRoot; }
      }
    } catch { /* a job without a deposit proof is still a job */ }
    const seal = sealOf(tip.height, tip.hash, root);
    return { height: tip.height, tipHash: tip.hash, root, seal, headers, proof, openedAt: now() };
  }

  async function loadWork(height) {
    const w = await storage.kvGet('mine:work', pad(height));
    const m = new Map();
    if (w && w.work) for (const [k, v] of Object.entries(w.work)) m.set(k, big(v));
    return m;
  }
  async function saveWork() {
    if (!job || !dirty) return;
    dirty = false;
    const obj = {};
    for (const [k, v] of work) obj[k] = v.toString();
    await storage.kvSet('mine:work', pad(job.height), { work: obj, at: now() });
  }

  async function boosted(wallet) {
    const hit = boostCache.get(wallet);
    if (hit && now() - hit.at < 600_000) return hit.boosted;
    let b = false;
    try {
      const m = await merkleMint();
      if (m) b = big(await sol.tokenBalance({ mint: m, owner: wallet })) >= c.boostMin;
    } catch { b = false; }
    boostCache.set(wallet, { at: now(), boosted: b });
    return b;
  }

  // what the desk can spend on mining right now, after what is already owed
  async function spendable() {
    const m = await btcMint();
    if (!m) return 0n;
    const held = big(await sol.tokenBalance({ mint: m, owner: sol.address() }));
    const owed = (await ledger()).owedTotal;
    const s = held - c.deskFloor - owed;
    return s > 0n ? s : 0n;
  }

  // the pool: everything funded minus everything credited
  async function pool() {
    await fixScale();
    let funded = 0n, credited = 0n;
    for (const r of await storage.kvList('mine:fund', { limit: 1e9 })) funded += big(r.value.sats);
    const L = await ledger();
    for (const v of L.earned.values()) credited += v;
    const left = funded - credited;
    return { fundedSats: funded, creditedSats: credited, leftSats: left > 0n ? left : 0n };
  }

  // A SOL funding once counted sats a million times over (the price is scaled by 1e6). Each such record gets
  // one correction record that takes the excess back out; nothing already written is changed.
  let fixed = false;
  async function fixScale() {
    if (fixed) return;
    const rows = await storage.kvList('mine:fund', { limit: 1e9 });
    for (const r of rows) {
      const v = r.value;
      const m = /^([0-9.]+) SOL$/.exec(String(v.note || ''));
      if (v.how !== 'sol' || !m) continue;
      const perSol = big(v.sats) * 1000n / BigInt(Math.round(Number(m[1]) * 1000));
      if (perSol <= 10_000_000n) continue; // above 0.1 BTC per SOL is the scale slip
      if (await storage.kvGet('mine:fundfix', pad(v.k, 6))) continue;
      const right = big(v.sats) / 1_000_000n;
      const k = Math.max(...(await storage.kvList('mine:fund', { limit: 1e9 })).map((x) => x.value.k)) + 1;
      await storage.kvSet('mine:fund', pad(k, 6), { k, sats: (right - big(v.sats)).toString(), how: 'correction', fixes: v.k, at: now() });
      await storage.kvSet('mine:fundfix', pad(v.k, 6), { k, right: right.toString() });
      say(`funding ${v.k} corrected to ${right} sats`);
    }
    fixed = true;
  }

  async function fund({ sats, how = 'desk', note = null }) {
    const s = big(sats);
    if (s <= 0n) throw new MineError('MINE_FUND', 'nothing to add');
    const rows = await storage.kvList('mine:fund', { limit: 1e9 });
    const k = rows.length ? Math.max(...rows.map((r) => r.value.k)) + 1 : 1;
    if (await storage.kvGet('mine:fund', pad(k, 6))) throw new MineError('MINE_FUND', 'try again');
    const rec = { k, sats: s.toString(), how, at: now(), ...(note ? { note } : {}) };
    await storage.kvSet('mine:fund', pad(k, 6), rec);
    return { ...rec, pool: await pool() };
  }

  async function closeRound(height, w, meta) {
    if (await storage.kvGet('mine:round', pad(height))) return;
    const rows = [];
    let total = 0n;
    for (const [wallet, weight] of w) {
      const eff = weight * ((await boosted(wallet)) ? c.boostBps : 10_000n); // in basis points, no rounding
      if (eff > 0n) { rows.push([wallet, eff]); total += eff; }
    }
    let pot = 0n;
    if (total > 0n) {
      const room = await spendable(), left = (await pool()).leftSats;
      pot = c.satsPerBlock;
      if (left < pot) pot = left;
      if (room < pot) pot = room;
    }
    const credits = {};
    if (pot > 0n) for (const [wallet, eff] of rows) { const s = (pot * eff) / total; if (s > 0n) credits[wallet] = s.toString(); }
    const tree = buildTree(Object.entries(credits).map(([owner, amount]) => ({ owner, amount })));
    const paid = Object.values(credits).reduce((a, v) => a + big(v), 0n);
    await storage.kvSet('mine:credit', pad(height), credits);
    await storage.kvSet('mine:round', pad(height), {
      height, seal: meta.seal ? meta.seal.toString('hex') : null, tipHash: meta.tipHash || null,
      potSats: paid.toString(), work: total.toString(), miners: rows.length, root: { hash: tree.root.hash.toString('hex'), sum: tree.root.sum.toString() }, at: now(),
    });
    ledgerCache = null;
    say(`round ${height}: ${rows.length} miners, ${paid} sats`);
    if (paid > 0n) await anchorRound(height);
  }

  async function anchorRound(height) {
    if (!c.anchor || !(await isActive())) return;
    if (await storage.kvGet('mine:anchor', pad(height))) return;
    const r = await storage.kvGet('mine:round', pad(height));
    if (!r || big(r.potSats) === 0n) return;
    const memo = `merkle-mine:${height}:${r.root.hash}:${r.potSats}`;
    const prior = sol.findByMemo ? await sol.findByMemo(memo) : null;
    const signature = prior || (await sol.memo(memo)).signature;
    await storage.kvSet('mine:anchor', pad(height), { signature, memo });
  }

  // earned and paid per wallet, from the insert only records
  let ledgerCache = null;
  async function ledger() {
    if (ledgerCache && now() - ledgerCache.at < 15_000) return ledgerCache;
    const earned = new Map(), paid = new Map();
    for (const r of await storage.kvList('mine:credit', { limit: 1e9 })) for (const [w, s] of Object.entries(r.value || {})) earned.set(w, (earned.get(w) || 0n) + big(s));
    for (const r of await storage.kvList('mine:batch', { limit: 1e9 })) for (const [w, s] of r.value.pays || []) paid.set(w, (paid.get(w) || 0n) + big(s));
    let owedTotal = 0n;
    for (const [w, e] of earned) { const o = e - (paid.get(w) || 0n); if (o > 0n) owedTotal += o; }
    ledgerCache = { at: now(), earned, paid, owedTotal };
    return ledgerCache;
  }

  async function payBatch(force = false) {
    if (!(await isActive())) return null;
    if (!force && now() - lastPayAt < c.payEveryMs) return null;
    lastPayAt = now();
    const m = await btcMint();
    if (!m) return null;
    // finish any batch a crash left half paid
    const batches = await storage.kvList('mine:batch', { limit: 1e9 });
    for (const b of batches) await sendBatch(b.value, m);
    const L = await ledger();
    const pays = [];
    for (const [w, e] of L.earned) { const o = e - (L.paid.get(w) || 0n); if (o >= c.minPayout) pays.push([w, o.toString()]); }
    if (!pays.length) return null;
    const held = big(await sol.tokenBalance({ mint: m, owner: sol.address() }));
    const need = pays.reduce((a, [, s]) => a + big(s), 0n);
    if (held < need) { say(`payouts wait: ${need} sats owed, ${held} held`); return null; }
    const k = batches.length ? Math.max(...batches.map((b) => b.value.k)) + 1 : 1;
    const rec = { k, at: now(), pays };
    await storage.kvSet('mine:batch', pad(k, 6), rec); // intent first
    ledgerCache = null;
    await sendBatch(rec, m);
    say(`paid batch ${k}: ${pays.length} miners, ${need} sats`);
    return rec;
  }

  async function sendBatch(rec, m) {
    for (const [w, s] of rec.pays) {
      const key = `${pad(rec.k, 6)}:${w}`;
      if (await storage.kvGet('mine:paid', key)) continue;
      const memo = `mine:${rec.k}:${w}`;
      const prior = sol.findByMemo ? await sol.findByMemo(memo) : null; // a crash after sending, before this record
      const signature = prior || (await sol.transfer({ mint: m, to: w, amount: big(s), memo })).signature;
      await storage.kvSet('mine:paid', key, { signature, sats: s });
    }
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const tip = lightClient.tip ? lightClient.tip() : null;
      if (!tip || !(await btcMint())) return;
      if (!job) {
        // resume: close any open round older than the tip
        for (const r of await storage.kvList('mine:work', { limit: 1e9 })) {
          const h = Number(r.key);
          if (h < tip.height) await closeRound(h, new Map(Object.entries(r.value.work || {}).map(([k, v]) => [k, big(v)])), {});
        }
        job = await buildJob(tip);
        work = await loadWork(job.height);
        seen = new Map();
      } else if (tip.height !== job.height || tip.hash !== job.tipHash) {
        await saveWork();
        const old = job, w = work;
        job = await buildJob(tip);
        work = await loadWork(job.height);
        seen = new Map();
        if (old.height !== job.height) await closeRound(old.height, w, old);
      }
      await saveWork();
      await payBatch();
      // anchor rounds a crash left unposted
      for (const r of await storage.kvList('mine:round', { limit: 20, desc: true })) if (big(r.value.potSats) > 0n) await anchorRound(r.value.height);
    } catch (e) {
      say('paused: ' + (e?.message || e));
    } finally { busy = false; }
  }

  function publicJob() {
    if (!job) return null;
    return { height: job.height, headers: job.headers, proof: job.proof, minBits: c.minBits, maxBits: c.maxBits, openedAt: job.openedAt };
  }

  async function submit({ user, height, nonce, bits }) {
    if (!job) throw new MineError('MINE_NOT_READY', 'mining is starting');
    let wb;
    try { wb = walletBytes(user); } catch { throw new MineError('MINE_BAD_USER', 'bad wallet'); }
    if (sol.address && user === sol.address()) throw new MineError('MINE_SELF', 'the desk wallet cannot mine');
    if (Number(height) !== job.height) throw new MineError('MINE_STALE', 'a new Bitcoin block arrived');
    const b = Number(bits);
    if (!Number.isInteger(b) || b < c.minBits || b > c.maxBits) throw new MineError('MINE_BITS', 'bad difficulty');
    if (!/^[0-9]{1,20}$/.test(String(nonce)) || big(nonce) >= 1n << 64n) throw new MineError('MINE_NONCE', 'bad nonce');
    const n = big(nonce).toString();
    const set = seen.get(user) || new Set();
    if (set.has(n)) throw new MineError('MINE_DUP', 'share already counted');
    if (set.size >= c.maxNonces) throw new MineError('MINE_FULL', 'enough shares from this wallet this round');
    const got = zeroBits(shareHash(job.seal, user, n));
    if (got < b) throw new MineError('MINE_LOW', 'share does not meet its difficulty');
    void wb;
    set.add(n); seen.set(user, set);
    const weight = 1n << BigInt(b - c.minBits);
    work.set(user, (work.get(user) || 0n) + weight);
    dirty = true;
    return { ok: true, height: job.height, weight: weight.toString(), yours: work.get(user).toString(), total: totalWork().toString() };
  }

  function totalWork() { let t = 0n; for (const v of work.values()) t += v; return t; }

  async function round(wallet = null) {
    const total = totalWork();
    const top = [...work].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0)).slice(0, 20).map(([w, v]) => ({ wallet: w, work: v.toString(), share: total > 0n ? Number((v * 10_000n) / total) / 100 : 0 }));
    const pl = await pool();
    const potNow = pl.leftSats < c.satsPerBlock ? pl.leftSats : c.satsPerBlock;
    const out = { height: job?.height ?? null, openedAt: job?.openedAt ?? null, potSats: potNow.toString(), poolSats: pl.leftSats.toString(), minBits: c.minBits, miners: work.size, work: total.toString(), top };
    if (wallet) out.you = await walletStats(wallet);
    return out;
  }

  async function walletStats(wallet) {
    const L = await ledger();
    const e = L.earned.get(wallet) || 0n, p = L.paid.get(wallet) || 0n;
    const w = work.get(wallet) || 0n, t = totalWork();
    return { wallet, work: w.toString(), share: t > 0n ? Number((w * 10_000n) / t) / 100 : 0, earnedSats: e.toString(), paidSats: p.toString(), owedSats: (e - p > 0n ? e - p : 0n).toString(), boosted: await boosted(wallet), minPayoutSats: c.minPayout.toString() };
  }

  async function rounds({ limit = 20 } = {}) {
    const rows = await storage.kvList('mine:round', { limit: Math.min(Number(limit) || 20, 200), desc: true });
    return Promise.all(rows.map(async (r) => { const a = await storage.kvGet('mine:anchor', pad(r.value.height)); return { ...r.value, ...(a ? { anchor: a } : {}) }; }));
  }

  async function proof(height, wallet) {
    const credits = await storage.kvGet('mine:credit', pad(height));
    const r = await storage.kvGet('mine:round', pad(height));
    if (!credits || !r) return null;
    const tree = buildTree(Object.entries(credits).map(([owner, amount]) => ({ owner, amount })));
    const { proofFor } = await import('../solvency/tree.js');
    return { round: r, proof: proofFor(tree, wallet) };
  }

  async function stats() {
    const L = await ledger();
    let earned = 0n, paid = 0n;
    for (const v of L.earned.values()) earned += v;
    for (const v of L.paid.values()) paid += v;
    const rs = await storage.kvList('mine:round', { limit: 1e9 });
    const pl = await pool();
    return { rounds: rs.length, miners: L.earned.size, poolSats: pl.leftSats.toString(), fundedSats: pl.fundedSats.toString(), earnedSats: earned.toString(), paidSats: paid.toString(), live: { height: job?.height ?? null, miners: work.size } };
  }

  async function reservedSats() { return (await pool()).leftSats + (await ledger()).owedTotal; }

  return { tick, job: publicJob, submit, fund, pool, reservedSats, round, walletStats, rounds, proof, stats, payBatch, status: () => ({ height: job?.height ?? null, miners: work.size }), _seal: () => job?.seal };
}
