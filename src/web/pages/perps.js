// /perps: long or short BTC and SOL with real BTC as margin.
import { layout, esc } from '../shell.js';

export const routes = ['/perps'];

const price = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '';
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

export async function render(ctx) {
  const coin = await ctx.coin();
  const px = { BTC: '', SOL: '' };
  let btcUsd = '';
  try {
    if (ctx.perps && typeof ctx.perps.markets === 'function') {
      const m = await ctx.perps.markets();
      for (const x of (m && m.markets) || []) if (x && px[x.market] !== undefined) px[x.market] = price(x.priceUsd);
      if (m && Number(m.btcUsd) > 0) btcUsd = String(Number(m.btcUsd));
    }
  } catch { /* prices fill in from the page */ }

  const tab = (k, name, on) => `<button type="button" data-m="${k}"${on ? ' class="on"' : ''}><b>${k}</b><span>${name}</span><i id="tab${k}">${esc(px[k])}</i></button>`;
  const body = `<style>
.pp-head{display:flex;justify-content:space-between;align-items:flex-end;gap:20px;flex-wrap:wrap;margin-bottom:28px}
.pp-mk{display:flex;gap:10px}
.pp-mk button{display:grid;grid-template-columns:auto auto;column-gap:10px;row-gap:2px;align-items:baseline;text-align:left;font:inherit;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:11px 16px;cursor:pointer;color:var(--ink);min-width:170px}
.pp-mk button b{font-size:15px;font-weight:720}.pp-mk button span{font-size:12.5px;color:var(--mute)}
.pp-mk button i{grid-column:span 2;font-style:normal;font-weight:600;font-variant-numeric:tabular-nums;font-size:14px;min-height:17px}
.pp-mk button.on{border-color:var(--btc);background:#fff;box-shadow:0 0 0 3px #F6E7DC}
.pp-grid{display:grid;grid-template-columns:1.45fr 1fr;gap:18px;align-items:start}
.pp-chart{padding:24px 24px 18px}
.pp-pr{display:flex;align-items:baseline;gap:14px;flex-wrap:wrap}
.pp-pr b{font-size:clamp(38px,4.6vw,58px);font-weight:760;letter-spacing:-.04em;font-variant-numeric:tabular-nums;line-height:1}
.pp-pr span{font-size:15px;font-weight:600;font-variant-numeric:tabular-nums}
.pp-sub{color:var(--mute);font-size:14px;margin-top:8px}
.pp-cv{display:block;width:100%;height:240px;margin-top:22px}
.pp-facts{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:16px}
.pp-facts div{background:#F3EFE7;border:1px solid #E6E0D6;border-radius:12px;padding:12px 14px}
.pp-facts b{display:block;font-size:14px}.pp-facts span{font-size:12.5px;color:var(--mute)}
.pp-side{display:grid;grid-template-columns:1fr 1fr;width:100%}
.pp-side button{padding:11px 0;font-size:15px}
.pp-side button.on[data-s="long"]{background:#E3F1E8;color:var(--good);box-shadow:inset 0 0 0 1px #BFDDCA}
.pp-side button.on[data-s="short"]{background:#F8E2DF;color:var(--bad);box-shadow:inset 0 0 0 1px #EBC2BC}
.tr-lab{display:flex;justify-content:space-between;align-items:baseline;gap:10px}.tr-bal{font-size:13px;color:var(--mute)}.tr-bal b{color:var(--ink);font-variant-numeric:tabular-nums}
.tr-in{position:relative}.tr-in .i{padding-right:72px}.tr-max{position:absolute;right:8px;top:50%;transform:translateY(-50%);font:700 13px Inter,sans-serif;color:var(--btc);background:#F6E7DC;border:0;border-radius:8px;padding:7px 11px;cursor:pointer}
.tr-quick{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:10px}.tr-quick button,.pp-lev button{font:600 13px Inter,sans-serif;padding:8px 0;border-radius:9px;border:1px solid #E6E0D6;background:#fff;cursor:pointer;color:var(--ink)}.tr-quick button:hover,.pp-lev button:hover{border-color:var(--btc);color:var(--btc)}
.pp-lev{display:grid;grid-template-columns:repeat(5,1fr);gap:8px}
.pp-lev button.on{border-color:var(--btc);background:#F6E7DC;color:var(--btc)}
.pp-prev{margin-top:16px;background:#fff;border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.pp-prev .kv{font-size:14px}
.pp-fee{text-align:center;margin-top:9px;font-size:12.5px}
.pp-get{display:flex;justify-content:center;gap:8px;margin-top:14px;font-size:13.5px}.pp-get a{color:var(--btc);font-weight:650;text-decoration:none}
.btn.long{background:var(--good);border-color:var(--good);color:#fff}.btn.short{background:var(--bad);border-color:var(--bad);color:#fff}
.btn.long:hover,.btn.short:hover{filter:brightness(1.07)}
.pp-pos{margin-top:18px}
.pp-pos .none{color:var(--mute);font-size:14.5px;padding:8px 0 4px}
.pp-pos td b{font-weight:680}.pp-pos .up{color:var(--good)}.pp-pos .dn{color:var(--bad)}
.pp-pos td small{display:block;color:var(--mute);font-size:12.5px}
.pp-pos .btn{padding:7px 14px;font-size:13.5px}
.pp-hist{margin-top:22px}.pp-hist h4{font-size:13.5px;font-weight:650;color:var(--mute);margin-bottom:4px}
.pp-hist table{opacity:.78}
.pp-scroll{overflow-x:auto}
@media(max-width:900px){.pp-grid{grid-template-columns:1fr}.pp-facts{grid-template-columns:1fr}.pp-mk button{min-width:0;flex:1}}
</style>
<div class="pp-head"><h1 class="t">Perps<em>long or short with real BTC</em></h1>
<div class="pp-mk" id="mk">${tab('BTC', 'Bitcoin', true)}${tab('SOL', 'Solana', false)}</div></div>
<div class="pp-grid">
<div class="card pp-chart" id="chart" data-btcusd="${esc(btcUsd)}" data-btc="${esc(px.BTC)}" data-sol="${esc(px.SOL)}">
  <div class="pp-pr"><b id="px">${esc(px.BTC)}</b><span id="chg"></span></div>
  <div class="pp-sub" id="pxname">BTC perpetual, margin in sats</div>
  <canvas class="pp-cv" id="spark"></canvas>
  <div class="pp-facts"><div><b>Margin is BTC</b><span>Post sats, get paid out in sats</span></div><div><b>Up to 5x</b><span>Pick your leverage per trade</span></div><div><b>Close any time</b><span>One signature settles it</span></div></div>
</div>
<div class="card" id="trade"><h3>Open a position</h3>
  <div class="seg pp-side" id="side"><button type="button" class="on" data-s="long">Long</button><button type="button" data-s="short">Short</button></div>
  <div class="tr-lab"><label class="f" for="amt">Margin in sats of BTC</label><span class="tr-bal" id="bal" hidden>Balance <b id="balv"></b></span></div>
  <div class="tr-in"><input class="i" id="amt" inputmode="numeric" autocomplete="off" placeholder="100000"><button type="button" class="tr-max" id="max">Max</button></div>
  <div class="tr-quick" id="quick"><button type="button" data-p="25">25%</button><button type="button" data-p="50">50%</button><button type="button" data-p="75">75%</button><button type="button" data-p="100">100%</button></div>
  <label class="f">Leverage</label>
  <div class="pp-lev" id="lev"><button type="button" data-l="1">1x</button><button type="button" data-l="2" class="on">2x</button><button type="button" data-l="3">3x</button><button type="button" data-l="4">4x</button><button type="button" data-l="5">5x</button></div>
  <div class="pp-prev" id="prev" hidden><div class="kv"><span>Position size</span><span id="pvsize"></span><span>Entry price</span><span id="pventry"></span><span>Liquidation price</span><span id="pvliq"></span></div></div>
  <button class="btn long wide" id="go" type="button" style="margin-top:16px">Open long</button>
  <p class="note pp-fee">0.1% to open and to close</p>
  <div class="pp-get"><span class="note">Need BTC?</span><a href="/swap">Swap for BTC</a></div>
</div>
</div>
<div class="card pp-pos" id="pos"><h3>Your positions</h3>
  <p class="none" id="pnone">No positions yet</p>
  <div class="pp-scroll"><table class="list" id="ptab" hidden><thead><tr><th>Market</th><th>Size</th><th>Entry</th><th>Mark</th><th>Liquidation</th><th>PnL</th><th></th></tr></thead><tbody id="prows"></tbody></table></div>
  <div class="pp-hist" id="hist" hidden><h4>History</h4><div class="pp-scroll"><table class="list"><thead><tr><th>Market</th><th>Size</th><th>Entry</th><th>Result</th><th>Paid out</th><th>Closed</th></tr></thead><tbody id="hrows"></tbody></table></div></div>
</div>`;
  return layout({ title: 'Perps', active: '/perps', body, coin, scripts: ['/pages/perps.js'] });
}
