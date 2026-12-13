// Trading volume for every launchpad coin, counted from the chain: each transaction that touches a coin's
// pool moves BTC in or out of the pool's quote vault, and that movement is the trade's size.
//
// Storage (kv):
//   launch:vol   <mint>   { vault, last, totalSats, recent: [[timeMs, sats], ...] (last 24h) }

const NS = 'launch:vol';
const DAY = 86_400_000;

export function createVolume({ storage, connection, rpcUrl, launcher, fetchImpl = fetch, log = () => {}, now = Date.now }) {
  const say = (m) => { try { log('[volume] ' + m); } catch { /* never stops */ } };
  let busy = false;

  async function rpc(method, params) {
    const r = await fetchImpl(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const j = await r.json();
    if (j.error) throw new Error(j.error.message || 'rpc error');
    return j.result;
  }

  async function vaultOf(pool) {
    const ai = await rpc('getAccountInfo', [pool, { encoding: 'base64' }]);
    if (!ai || !ai.value) return null;
    // the pool account is read through the launcher's decoder when it has one
    if (launcher && typeof launcher.poolVaults === 'function') return (await launcher.poolVaults(pool)).quoteVault;
    return null;
  }

  async function update(c) {
    let rec = (await storage.kvGet(NS, c.mint)) || { vault: null, last: null, totalSats: '0', recent: [] };
    if (!rec.vault) { rec.vault = await vaultOf(c.pool); if (!rec.vault) return rec; }
    // newest first; walk back to the last one already counted
    const fresh = [];
    let before;
    for (let page = 0; page < 10; page++) {
      const sigs = await rpc('getSignaturesForAddress', [c.pool, { limit: 200, before }]);
      if (!sigs.length) break;
      let hit = false;
      for (const s of sigs) { if (s.signature === rec.last) { hit = true; break; } if (!s.err) fresh.push(s); }
      if (hit || sigs.length < 200) break;
      before = sigs[sigs.length - 1].signature;
    }
    if (!fresh.length) return rec;
    let total = BigInt(rec.totalSats || 0);
    const recent = (rec.recent || []).filter(([t]) => now() - t < DAY);
    for (const s of fresh.reverse()) {
      const tx = await rpc('getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]).catch(() => null);
      if (!tx || !tx.meta) continue;
      const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey));
      const idx = keys.indexOf(rec.vault);
      if (idx < 0) continue;
      const pre = (tx.meta.preTokenBalances || []).find((b) => b.accountIndex === idx);
      const post = (tx.meta.postTokenBalances || []).find((b) => b.accountIndex === idx);
      const d = BigInt(post ? post.uiTokenAmount.amount : 0) - BigInt(pre ? pre.uiTokenAmount.amount : 0);
      const sats = d < 0n ? -d : d;
      if (sats === 0n) continue;
      total += sats;
      const t = (s.blockTime || tx.blockTime || 0) * 1000;
      if (now() - t < DAY) recent.push([t, Number(sats)]);
    }
    rec = { vault: rec.vault, last: fresh[fresh.length - 1].signature, totalSats: total.toString(), recent };
    await storage.kvSet(NS, c.mint, rec);
    return rec;
  }

  async function tick() {
    if (busy || !launcher) return;
    busy = true;
    try {
      for (const c of await launcher.coins({ limit: 500 })) { try { await update(c); } catch (e) { say(`${c.symbol}: ${e.message}`); } }
    } finally { busy = false; }
  }

  // { [mint]: { totalSats, daySats } }
  async function all() {
    const out = {};
    for (const { key, value } of await storage.kvList(NS, { limit: 1e9 })) {
      out[key] = { totalSats: BigInt(value.totalSats || 0), daySats: (value.recent || []).filter(([t]) => now() - t < DAY).reduce((a, [, s]) => a + BigInt(s), 0n) };
    }
    return out;
  }

  return { tick, all, update };
}
