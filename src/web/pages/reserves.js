// /reserves: proof of reserves and liabilities. Every value is rendered here; the page script only checks
// a wallet's proof and rebuilds the tree in the visitor's own browser.
import { layout, esc, mempool, solscan, btc, sats } from '../shell.js';

export const routes = ['/reserves'];

const safe = async (f) => { try { return await f(); } catch { return null; } };
const when = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

function coverage(held, owed) {
  const h = BigInt(held || 0), o = BigInt(owed || 0);
  if (o <= 0n) return null;
  const bp = (h * 10000n) / o; // basis points
  return `${bp / 100n}.${String(bp % 100n).padStart(2, '0')}%`;
}

export async function render(ctx) {
  const { vault, solvency } = ctx;
  const coin = await ctx.coin();
  const reserves = vault ? await safe(() => vault.reserves()) : null;
  const addr = vault && typeof vault.reserveAddress === 'function' ? await safe(() => vault.reserveAddress()) : null;
  const snap = solvency ? await safe(() => solvency.status()) : null;
  const has = snap && snap.k;
  const hist = has ? (await safe(() => solvency.history({ limit: 12 }))) || [] : [];
  const held = reserves ? String(reserves.sats || 0) : '0';
  const cov = has ? coverage(snap.reserveSats, snap.liabilitiesSats) : null;

  const stats = [
    BigInt(held) > 0n ? `<div class="stat"><b>${esc(btc(held))}</b>BTC in the vault</div>` : '',
    has && BigInt(snap.liabilitiesSats) > 0n ? `<div class="stat"><b>${esc(btc(snap.liabilitiesSats))}</b>BTC held by ${esc(sats(snap.holders))} wallets on Solana</div>` : '',
    cov ? `<div class="stat"><b class="${snap.solvent ? 'good' : 'badc'}">${esc(cov)}</b>Backed</div>` : '',
  ].filter(Boolean).join('');

  const root = has ? `
    <div class="rv-root">
      <div class="rv-kv"><span>Snapshot</span><b>#${esc(snap.k)}</b></div>
      <div class="rv-kv"><span>Taken</span><b>${esc(when(snap.at))}</b></div>
      ${snap.slot ? `<div class="rv-kv"><span>Solana slot</span><b>${esc(sats(snap.slot))}</b></div>` : ''}
      ${snap.btcHeight ? `<div class="rv-kv"><span>Bitcoin block</span><b>${esc(sats(snap.btcHeight))}</b></div>` : ''}
      <div class="rv-kv"><span>Root</span><code class="mono" data-copy="${esc(snap.root.hash)}" title="Copy">${esc(snap.root.hash)}</code></div>
      ${snap.anchor ? `<div class="rv-kv"><span>Posted on Solana</span><a class="mono" href="${esc(solscan(snap.anchor.signature, 'tx'))}" target="_blank" rel="noopener">${esc(snap.anchor.signature.slice(0, 22))}…</a></div>` : ''}
    </div>` : '';

  const check = has ? `
    <p class="note">Your balance is a leaf in the tree. Check it here, the math runs in your own browser.</p>
    <label class="f" for="rvw">Solana wallet</label>
    <input class="i" id="rvw" placeholder="Your wallet address" autocomplete="off" spellcheck="false">
    <button class="btn go wide" id="rvcheck" type="button" style="margin-top:14px">Check my BTC</button>
    <div class="rv-out" id="rvout" hidden></div>` : `<div class="empty"><b>The first snapshot lands with the first BTC on Solana</b>Every balance goes into the tree and its root is posted on Solana.</div>`;

  const rows = hist.map((h) => `<tr><td>#${esc(h.k)}</td><td>${esc(when(h.at))}</td><td>${esc(btc(h.liabilitiesSats))}</td><td>${esc(btc(h.reserveSats))}</td><td>${h.anchor ? `<a href="${esc(solscan(h.anchor.signature, 'tx'))}" target="_blank" rel="noopener">View</a>` : ''}</td><td><button class="rv-re" type="button" data-k="${esc(h.k)}">Rebuild</button></td></tr>`).join('');

  const body = `<style>
.rv-top{display:grid;grid-template-columns:1.15fr .85fr;gap:28px;align-items:center;margin-top:10px}
.rv-top p{color:var(--mute);font-size:17px;line-height:1.6;max-width:540px;margin-top:18px}
#rvtree{width:100%;height:auto;display:block}
.rv-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-top:30px}
.rv-stats .stat{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:22px}
.good{color:var(--good)}.badc{color:var(--bad)}
.rv-main{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:16px}
.rv-root{display:grid;gap:12px}
.rv-kv{display:grid;grid-template-columns:130px 1fr;gap:12px;align-items:baseline;font-size:14px}
.rv-kv span{color:var(--mute)}
.rv-kv code,.rv-kv a{word-break:break-all;font-size:12.5px;cursor:pointer}
.rv-out{margin-top:18px;border-top:1px solid var(--line);padding-top:16px;display:grid;gap:10px}
.rv-out .big{font-size:22px;font-weight:750;letter-spacing:-.01em}
.rv-path{display:grid;gap:6px;font:500 12px ui-monospace,Menlo,monospace;color:var(--mute)}
.rv-path div{display:grid;grid-template-columns:28px 1fr auto;gap:10px}
.rv-hist{width:100%;border-collapse:collapse;font-size:14px;margin-top:6px}
.rv-hist th{text-align:left;color:var(--mute);font-weight:600;font-size:12.5px;padding:8px 6px;border-bottom:1px solid var(--line)}
.rv-hist td{padding:10px 6px;border-bottom:1px solid var(--line)}
.rv-re{font:600 13px Inter,sans-serif;background:none;border:1px solid var(--line);border-radius:9px;padding:5px 10px;cursor:pointer;color:var(--ink)}
.rv-re.ok{color:var(--good);border-color:var(--good)}.rv-re.no{color:var(--bad);border-color:var(--bad)}
.rv-vault a{color:var(--ink);word-break:break-all}
@media(max-width:860px){.rv-top,.rv-main,.rv-stats{grid-template-columns:1fr}}
</style>
<div class="rv-top"><div>
<h1 class="t">Reserves<em>every sat, proven</em></h1>
<p>The vault holds real Bitcoin, each sat checked by our own light client. Every BTC balance on Solana is a leaf in a Merkle sum tree, and its root is posted on Solana. Anyone can check their own balance is counted and that the total never passes the vault.</p>
</div><canvas id="rvtree" width="900" height="560" aria-label="Merkle sum tree"></canvas></div>
${stats ? `<div class="rv-stats">${stats}</div>` : ''}
<div class="rv-main">
  <div class="card"><h3>Check your balance</h3>${check}</div>
  <div class="card">${has ? `<h3>Latest root</h3>${root}` : '<h3>The vault</h3>'}
    ${addr ? `<div class="rv-kv rv-vault" style="margin-top:14px"><span>Vault on Bitcoin</span><a class="mono" href="${esc(mempool(addr))}" target="_blank" rel="noopener">${esc(addr)}</a></div>` : ''}
  </div>
</div>
${rows ? `<div class="card" style="margin-top:16px"><h3>Snapshots</h3><div style="overflow-x:auto"><table class="rv-hist"><thead><tr><th>#</th><th>Taken</th><th>BTC on Solana</th><th>BTC in the vault</th><th>On Solana</th><th>In your browser</th></tr></thead><tbody>${rows}</tbody></table></div></div>` : ''}
<script type="module" src="/pages/reserves.js"></script>`;
  return layout({ title: 'Reserves', active: '/reserves', body, coin });
}
