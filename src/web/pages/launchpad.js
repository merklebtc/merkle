// /launchpad: every coin with its live market cap, price and progress. /coin/:mint: one coin and its trade card.
import { layout, esc, short, solscan, btc, usd } from '../shell.js';

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const mcapUsd = (c, p) => (p ? (num(c.marketCapSats) / 1e8) * p : 0);
const priceUsd = (c, p) => (p ? (num(c.priceMicroSats) / 1e6 / 1e8) * p : 0);
const pct = (c) => Math.min(100, num(c.progressBps) / 100);

function age(ms) {
  const s = Math.max(0, Math.floor((Date.now() - num(ms)) / 1000));
  if (!ms) return '';
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  return Math.floor(s / 86400) + 'd';
}

async function mapLimit(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

const avatar = (c, img) => `<img class="av" src="${esc(img || '/card/' + c.mint + '.svg')}" alt="${esc(c.symbol || '')}" loading="lazy">`;
const prog = (c) => (c.graduated ? '<span class="ok">Graduated</span>' : pct(c) > 0 ? `<div class="bar"><i style="width:${pct(c).toFixed(2)}%"></i></div><small>${pct(c).toFixed(1)}%</small>` : '');

const volUsd = (sats, p) => (p ? (Number(sats || 0) / 1e8) * p : 0);
function rows(list, p, vol = {}) {
  return list.map((c) => {
    const v = vol[c.mint] || {}, mc = mcapUsd(c, p), day = volUsd(v.daySats, p), all = volUsd(v.totalSats, p);
    return `<tr class="go" data-href="/coin/${esc(c.mint)}" data-new="${esc(num(c.time))}" data-mc="${esc(mc.toFixed(2))}" data-vol="${esc(day.toFixed(2))}" data-all="${esc(all.toFixed(2))}">
<td><a class="coin" href="/coin/${esc(c.mint)}">${avatar(c, c.img)}<div><b>${esc(c.name)}</b><span>$${esc(c.symbol)}</span></div></a></td>
<td>${esc(usd(mc))}</td><td>${day > 0 ? esc(usd(day)) : ''}</td><td>${all > 0 ? esc(usd(all)) : ''}</td><td>${esc(usd(priceUsd(c, p)))}</td><td class="pg">${prog(c)}</td><td>${esc(age(c.time))}</td></tr>`;
  }).join('');
}

const CSS = `<style>
.cn-hero{display:flex;justify-content:space-between;align-items:center;gap:24px;flex-wrap:wrap}
.cn-art{width:100%;height:auto;display:block;margin-top:14px}
.cn-card{display:block;width:300px;max-width:100%;text-decoration:none;color:var(--ink);transform:rotate(1.5deg);transition:transform .25s}.cn-card:hover{transform:rotate(0) translateY(-4px)}
.cn-card img{display:block;width:100%;height:auto;border-radius:18px;background:#fff;border:1px solid #E6E0D6;box-shadow:0 24px 60px -22px rgba(23,23,27,.35)}
.cn-card span{display:block;text-align:center;font-size:13px;color:var(--mute);margin-top:10px}
.cn-head img.av{object-fit:cover;object-position:50% 22%;background:#fff;border:1px solid #E6E0D6}
.coin img.av{object-fit:cover;object-position:50% 22%;background:#fff;border:1px solid #E6E0D6;transform:scale(1)}
.cn-pct{display:flex;align-items:baseline;gap:10px;margin-bottom:12px}.cn-pct b{font-size:40px;font-weight:780;letter-spacing:-.03em;color:var(--btc)}.cn-pct span{color:var(--mute);font-size:14px}
.bar.big{height:12px;border-radius:12px}
.cn-steps{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:22px}.cn-steps div{background:#F3EFE7;border:1px solid #E6E0D6;border-radius:12px;padding:12px}.cn-steps b{display:block;font-size:14px}.cn-steps span{font-size:12.5px;color:var(--mute)}
.tr-lab{display:flex;justify-content:space-between;align-items:baseline;gap:10px}.tr-bal{font-size:13px;color:var(--mute)}.tr-bal b{color:var(--ink);font-variant-numeric:tabular-nums}
.tr-in{position:relative}.tr-in .i{padding-right:72px}.tr-max{position:absolute;right:8px;top:50%;transform:translateY(-50%);font:700 13px Inter,sans-serif;color:var(--btc);background:#F6E7DC;border:0;border-radius:8px;padding:7px 11px;cursor:pointer}
.tr-quick{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:10px}.tr-quick button{font:600 13px Inter,sans-serif;padding:8px 0;border-radius:9px;border:1px solid #E6E0D6;background:#fff;cursor:pointer;color:var(--ink)}.tr-quick button:hover{border-color:var(--btc);color:var(--btc)}
@media(max-width:700px){.cn-steps{grid-template-columns:1fr}}
.lp-head{display:flex;justify-content:space-between;align-items:flex-end;gap:20px;margin-bottom:30px;flex-wrap:wrap}
.lp-card{padding:6px 8px;overflow-x:auto}
.lp-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:14px;margin-bottom:18px}
.lp-stats .stat{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:20px}
.lp-sort{display:flex;gap:8px;margin-bottom:12px}
.lp-sort button{font:600 14px Inter,sans-serif;padding:9px 16px;border-radius:12px;border:1px solid var(--line);background:#fff;color:var(--ink);cursor:pointer}
.lp-sort button.on{border-color:var(--btc);color:var(--btc)}
@media(max-width:700px){.lp-stats{grid-template-columns:1fr 1fr}}
table.list a.coin{text-decoration:none}
td.pg{min-width:140px}td.pg .bar{margin-bottom:4px}td.pg small{color:var(--mute);font-size:12.5px}
.cn-head{display:flex;gap:18px;align-items:center;flex-wrap:wrap}
.cn-head .av{width:64px;height:64px;border-radius:16px;font-size:28px}
.coin .av{display:flex;align-items:center;justify-content:center;font-weight:750;color:var(--btc)}
.cn-head .av{display:flex;align-items:center;justify-content:center;font-weight:750;color:var(--btc);background:#E8E1D4}
.cn-sym{color:var(--mute);font-size:18px;font-weight:500}
.cn-mint{margin-top:10px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.cn-mint code{font:500 13px ui-monospace,Menlo,monospace;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:8px 10px;cursor:pointer}
.cn-stats{margin:30px 0 18px}
.cn-prog{margin-top:16px}.cn-prog .bar{height:10px;margin-bottom:8px}
.tr-out{margin-top:14px;font-size:14.5px;color:var(--mute)}.tr-out b{color:var(--ink)}
.tr-get{margin-top:12px;display:flex;gap:16px;font-size:13.5px}.tr-get a{color:var(--btc);font-weight:600;text-decoration:none}
</style>`;

export const routes = ['/launchpad', '/coin/:mint'];

export async function render(ctx, req) {
  const [prices, project] = await Promise.all([ctx.usd().catch(() => ({})), ctx.coin()]);
  const p = prices && prices.btc;
  if (req.params && req.params.mint) return coinPage(ctx, req.params.mint, p, project);

  let list = [];
  if (ctx.launcher) {
    const recs = await ctx.launcher.coins({ limit: 200 }).catch(() => []);
    list = (await mapLimit(recs, 8, async (r) => { const c = await ctx.launcher.coin(r.mint).catch(() => r); if (c && ctx.coinImage) c.img = await ctx.coinImage(c); return c; })).filter(Boolean);
  }
  const vol = ctx.volume ? await ctx.volume.all().catch(() => ({})) : {};
  const totalVol = Object.values(vol).reduce((a, v) => a + Number(v.totalSats || 0), 0);
  const dayVol = Object.values(vol).reduce((a, v) => a + Number(v.daySats || 0), 0);
  const totalMc = list.reduce((a, c) => a + mcapUsd(c, p), 0);
  const hs = ctx.holders ? await ctx.holders.status().catch(() => null) : null;
  const paid = hs ? Number(hs.paidSats || 0) : 0;
  const tile = (v, l) => (v ? `<div class="stat"><b>${esc(v)}</b>${l}</div>` : '');
  const tiles = [
    tile(list.length ? String(list.length) : '', 'Coins launched'),
    tile(totalVol && p ? usd(volUsd(totalVol, p)) : '', 'Total volume'),
    tile(dayVol && p ? usd(volUsd(dayVol, p)) : '', 'Volume 24h'),
    tile(totalMc ? usd(totalMc) : '', 'Combined market cap'),
    tile(paid ? btc(paid) + ' BTC' : '', 'Paid to holders'),
  ].filter(Boolean).join('');
  const sorts = list.length > 1 ? `<div class="lp-sort" id="lpsort"><button data-s="new" class="on">New</button><button data-s="mc">Market cap</button><button data-s="vol">Volume</button></div>` : '';
  const body = `${CSS}<div class="lp-head"><h1 class="t">Launchpad<em>coins priced in real BTC</em></h1><a class="btn go" href="/launch">Launch a coin</a></div>
${tiles ? `<div class="lp-stats">${tiles}</div>` : ''}${sorts}
<div class="card lp-card" id="lp">${list.length ? `<table class="list"><thead><tr><th>Coin</th><th>Market cap</th><th>Volume 24h</th><th>Total volume</th><th>Price</th><th>Graduation</th><th>Age</th></tr></thead><tbody id="rows">${rows(list, p, vol)}</tbody></table>`
    : '<div class="empty"><b>No coins yet</b><a href="/launch">Launch the first one</a></div>'}</div>`;
  return layout({ title: 'Launchpad', active: '/launchpad', body, coin: project, scripts: ['/pages/launchpad.js'] });
}

async function coinPage(ctx, mint, p, project) {
  if (!B58.test(mint) || !ctx.launcher) return null;
  const c = await ctx.launcher.coin(mint).catch(() => null);
  if (!c) return null;
  const mc = usd(mcapUsd(c, p)), pr = usd(priceUsd(c, p));
  const reserve = num(c.reserveSats) > 0 ? btc(c.reserveSats) : '';
  const stat = (v, l) => (v ? `<div class="card stat"><b>${esc(v)}</b>${l}</div>` : '');
  const stats = [stat(mc, 'Market cap'), stat(pr, 'Price'), stat(reserve && reserve + ' BTC', 'BTC in the curve')].filter(Boolean).join('');
  const g = pct(c);
  const img = ctx.coinImage ? await ctx.coinImage(c) : null;
  const body = `${CSS}<div class="cn-hero"><div class="cn-head">${avatar(c, img)}<div>
<h1 class="t">${esc(c.name)} <span class="cn-sym">$${esc(c.symbol)}</span></h1>
<div class="cn-mint"><code data-copy="${esc(c.mint)}" title="Copy">${esc(short(c.mint))}</code><a class="btn" href="${solscan(c.mint, 'token')}" target="_blank" rel="noopener">Solscan</a><a class="btn" href="/ordinals/${esc(c.mint)}">Its Ordinal</a>${c.graduated ? '<span class="ok"><b>Graduated</b></span>' : ''}</div></div></div>
<a class="cn-card" href="/ordinals/${esc(c.mint)}"><img src="${esc(img || '/card/' + c.mint + '.svg')}" alt="${esc(c.name)}"><span>${img ? esc(c.name) : 'Its Ordinal on Bitcoin'}</span></a></div>
${stats ? `<div class="grid g3 cn-stats">${stats}</div>` : ''}
<div class="grid g2">
<div class="card"><h3>Graduation</h3>${c.graduated ? '<p class="note">This coin has filled its curve and graduated.</p>'
    : `<div class="cn-prog"><div class="cn-pct"><b>${g > 0 ? g.toFixed(1) + '%' : 'Just launched'}</b><span>${g > 0 ? 'of the way to graduation' : 'every buy moves it toward graduation'}</span></div><div class="bar big"><i style="width:${Math.max(g, 0.6).toFixed(2)}%"></i></div><canvas class="cn-art" id="cnart" width="620" height="230" data-g="${g.toFixed(2)}"></canvas></div>`}
<div class="cn-steps"><div><b>Priced in sats</b><span>Every trade settles in real BTC</span></div><div><b>Inscribed on Bitcoin</b><span>This coin has its own Ordinal</span></div><div><b>Earns BTC</b><span>Half the fees go to its Ordinal holder</span></div></div>
<div class="kv" style="margin-top:18px"><span>Creator</span><span><a href="${solscan(c.creator)}" target="_blank" rel="noopener">${esc(short(c.creator))}</a></span>${c.time ? `<span>Launched</span><span>${esc(new Date(c.time).toUTCString().slice(5, 22))}</span>` : ''}</div></div>
<div class="card" id="trade" data-mint="${esc(c.mint)}" data-symbol="${esc(c.symbol)}"><h3>Trade $${esc(c.symbol)}</h3>
${c.graduated ? '<p class="note">Trading continues on the open market after graduation.</p>' : `<div class="seg" id="side"><button type="button" class="on" data-side="buy">Buy</button><button type="button" data-side="sell">Sell</button></div>
<div class="tr-lab"><label class="f" for="amt" id="amtl">You pay in sats of BTC</label><span class="tr-bal" id="bal" hidden>Balance <b id="balv"></b></span></div>
<div class="tr-in"><input class="i" id="amt" inputmode="decimal" autocomplete="off" placeholder="100000"><button type="button" class="tr-max" id="max">Max</button></div>
<div class="tr-quick" id="quick"><button type="button" data-p="25">25%</button><button type="button" data-p="50">50%</button><button type="button" data-p="75">75%</button><button type="button" data-p="100">100%</button></div>
<div class="tr-out" id="out" hidden></div>
<button class="btn go wide" id="go" type="button" style="margin-top:16px">Buy</button>
<div class="tr-get"><span class="note">Need BTC to buy?</span><a href="/btc">Get BTC</a><a href="/swap">Swap for BTC</a></div>`}</div></div>`;
  return layout({ title: `${c.name} $${c.symbol}`, active: '/launchpad', body, coin: project, scripts: ['/pages/launchpad.js'] });
}
