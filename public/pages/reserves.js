// /reserves: checks a wallet's balance proof and rebuilds snapshot roots in the visitor's browser.
import { Merkle as SDK, verifyLiabilityProof, rootOfLeaves } from '/sdk/merkle.js';

const $ = (id) => document.getElementById(id);
const W = window.Merkle;
const sdk = new SDK({ baseUrl: location.origin });
const satsTxt = (v) => { try { return BigInt(v).toLocaleString('en-US'); } catch { return String(v ?? ''); } };
const btcTxt = (v) => { const n = BigInt(v); const w = n / 100000000n, f = (n % 100000000n).toString().padStart(8, '0').replace(/0+$/, ''); return f ? `${w}.${f}` : `${w}`; };
const escH = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---- the tree picture: stippled nodes, the checked path in BTC orange, the vault coin at the root ----
const LEVELS = 4;
function drawTree(hotLeaf = -1) {
  const c = $('rvtree'); if (!c) return;
  const x = c.getContext('2d'), Wd = c.width, H = c.height;
  let seed = 11; const r = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  x.clearRect(0, 0, Wd, H);
  const INK = 'rgba(23,23,27,', BTC = 'rgba(226,102,31,';
  const dots = (cx, cy, rad, n, col, size) => { for (let i = 0; i < n; i++) { const a = r() * 6.283, d = Math.sqrt(r()) * rad; x.fillStyle = col + (0.35 + r() * 0.5) + ')'; x.beginPath(); x.arc(cx + Math.cos(a) * d, cy + Math.sin(a) * d, size * (0.6 + r() * 0.7), 0, 7); x.fill(); } };
  const line = (a, b, col, size) => { const n = Math.hypot(b[0] - a[0], b[1] - a[1]) * 0.9; for (let i = 0; i < n; i++) { const t = r(); x.fillStyle = col + (0.3 + r() * 0.5) + ')'; x.beginPath(); x.arc(a[0] + (b[0] - a[0]) * t + (r() - .5) * 4, a[1] + (b[1] - a[1]) * t + (r() - .5) * 4, size * (0.5 + r() * 0.7), 0, 7); x.fill(); } };
  const cx = Wd / 2, baseY = H - 120, height = H - 190, spread = Wd - 120;
  const L = [];
  for (let l = 0; l <= LEVELS; l++) {
    const n = 2 ** l, row = [], w = spread * (0.3 + 0.7 * l / LEVELS);
    for (let k = 0; k < n; k++) row.push([n === 1 ? cx : cx + (k / (n - 1) - 0.5) * w, baseY - (l / LEVELS) * height]);
    L.push(row);
  }
  const on = (l, k) => hotLeaf >= 0 && (hotLeaf >> (LEVELS - l)) === k;
  for (let l = 0; l < LEVELS; l++) for (let k = 0; k < 2 ** l; k++) for (const ch of [2 * k, 2 * k + 1]) line(L[l][k], L[l + 1][ch], on(l + 1, ch) ? BTC : INK, 1.4);
  for (let l = 0; l <= LEVELS; l++) L[l].forEach((p, k) => { const rr = l === LEVELS ? 13 : 11; dots(p[0], p[1], rr, rr * rr * 0.5, on(l, k) ? BTC : INK, 1.5); });
  // vault coin under the root
  const vy = baseY + 70;
  line([cx, baseY], [cx, vy - 40], BTC, 1.5);
  for (let i = 0; i < 700; i++) { const a = r() * 6.283, d = 44 * (0.9 + r() * 0.1); x.fillStyle = BTC + (0.5 + r() * 0.4) + ')'; x.beginPath(); x.arc(cx + Math.cos(a) * d, vy + Math.sin(a) * d, 1.2, 0, 7); x.fill(); }
  dots(cx, vy, 40, 2100, BTC, 1.3);
  x.fillStyle = '#F3EFE7'; x.font = '800 50px Inter, sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText('₿', cx, vy + 2);
}
document.fonts && document.fonts.load ? document.fonts.load('800 50px Inter').then(() => drawTree(), () => drawTree()) : drawTree();

// ---- check a wallet ----
const input = $('rvw'), out = $('rvout'), btn = $('rvcheck');
function fill(addr) { if (input && addr && !input.value) input.value = addr; }
fill(W && W.address);
document.addEventListener('merkle:wallet', (e) => fill(e.detail));

function show(html) { out.hidden = false; out.innerHTML = html; }
async function check() {
  const owner = (input.value || '').trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(owner)) return show('<p class="note no">That wallet address is not valid</p>');
  btn.disabled = true; btn.textContent = 'Checking';
  try {
    let res;
    try { res = await sdk.liabilityProof(owner); } catch (e) {
      if (e.status === 404) return show(`<p class="note">This wallet held no BTC at the latest snapshot. The tree is refreshed every hour.</p>`);
      throw e;
    }
    const { snapshot, proof } = res;
    const v = await verifyLiabilityProof(proof, snapshot.root);
    const n = Math.max(1, snapshot.holders || 1);
    drawTree(v.ok ? Math.min(15, Math.floor((proof.index * 16) / n)) : -1);
    if (!v.ok) return show(`<p class="big badc">Proof did not match</p><p class="note">${escH(v.reason || '')}</p>`);
    const path = proof.path.map((s, i) => `<div><span>${i + 1}</span><span>${escH(s.hash.slice(0, 20))}…</span><span>${escH(btcTxt(s.sum))} BTC</span></div>`).join('');
    show(`<p class="big good">${escH(btcTxt(proof.amount))} BTC counted</p>
      <p class="note">Your balance is leaf ${escH(satsTxt(proof.index + 1))} of ${escH(satsTxt(snapshot.holders))} in snapshot #${escH(snapshot.k)}. Your browser hashed it up ${escH(proof.path.length)} levels and got the published root, which commits to ${escH(btcTxt(snapshot.liabilitiesSats))} BTC against ${escH(btcTxt(snapshot.reserveSats))} BTC in the vault.</p>
      <div class="rv-path">${path}</div>
      ${snapshot.anchor ? `<p class="note"><a href="https://solscan.io/tx/${encodeURIComponent(snapshot.anchor.signature)}" target="_blank" rel="noopener">See the root on Solana</a></p>` : ''}`);
  } catch (e) {
    show(`<p class="note no">${escH(e.message || 'That could not be checked right now')}</p>`);
  } finally { btn.disabled = false; btn.textContent = 'Check my BTC'; }
}
if (btn) { btn.addEventListener('click', check); input.addEventListener('keydown', (e) => { if (e.key === 'Enter') check(); }); }

// ---- rebuild a whole snapshot from every leaf ----
for (const b of document.querySelectorAll('.rv-re')) {
  b.addEventListener('click', async () => {
    b.disabled = true; b.textContent = 'Hashing';
    try {
      const { snapshot, leaves } = await sdk.snapshotLeaves(b.dataset.k);
      const root = await rootOfLeaves(leaves.map(([owner, amount]) => ({ owner, amount })));
      const ok = root.hash === snapshot.root.hash && root.sum === String(snapshot.root.sum);
      b.classList.add(ok ? 'ok' : 'no'); b.textContent = ok ? `Matches, ${leaves.length} leaves` : 'Does not match';
    } catch { b.textContent = 'Try again'; b.disabled = false; }
  });
}
