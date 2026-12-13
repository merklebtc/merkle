// /launch: a coin launch in two steps. Details first, then a review with the fee split, then the wallet signs.
import { layout, esc } from '../shell.js';

export const routes = ['/launch'];

export async function render(ctx, req) {
  const project = await ctx.coin();
  let st = null;
  if (ctx.launcher) st = await ctx.launcher.status().catch(() => null);
  const feeBps = st ? Number(st.feeBps) : 0, share = st ? Number(st.creatorShareBps) : 0;
  const q = req.query || {};
  const name = typeof q.name === 'string' ? q.name.slice(0, 32) : '';
  const ticker = typeof q.ticker === 'string' ? q.ticker.replace(/[^A-Za-z0-9]/g, '').slice(0, 10) : '';
  const shareText = share >= 10000 ? 'all of it' : share === 5000 ? 'half' : `${(share / 100).toFixed(share % 100 ? 1 : 0)}%`;
  const feeLine = feeBps > 0 ? `<span>Trading fee</span><span>${esc((feeBps / 100).toFixed(feeBps % 100 ? 2 : 0))}%</span>${share > 0 ? `<span>Paid to you</span><span>${esc(shareText)}, in BTC</span>` : ''}` : '';
  const body = `<style>
.ln-wrap{display:grid;grid-template-columns:1.2fr 1fr;gap:22px;margin-top:30px;align-items:start}
.ln-img{display:flex;gap:14px;align-items:center}
.ln-img .av{width:72px;height:72px;border-radius:16px;background:#E8E1D4;display:flex;align-items:center;justify-content:center;font-weight:750;font-size:30px;color:var(--btc);overflow:hidden;flex:none}
.ln-img .av img{width:100%;height:100%;object-fit:cover}
.ln-prev{display:flex;gap:14px;align-items:center;margin-bottom:18px}
.ln-prev b{font-size:20px;display:block}.ln-prev span{color:var(--mute)}
.ln-acts{display:flex;gap:10px;margin-top:20px}.ln-acts .btn{flex:1}
textarea.i{min-height:90px;resize:vertical}
@media(max-width:860px){.ln-wrap{grid-template-columns:1fr}}
</style>
<h1 class="t">Launch<em>a coin priced in BTC</em></h1>
<div class="ln-wrap">
<form class="card" id="ln" autocomplete="off" novalidate>
<div id="s1">
<div class="ln-img"><div class="av" id="av">${esc((name || '?').charAt(0).toUpperCase())}</div><div><label class="btn" for="img">Choose image</label><input type="file" id="img" accept="image/*" hidden><p class="note" style="margin-top:8px">Shown on this page</p></div></div>
<label class="f" for="name">Name</label><input class="i" id="name" maxlength="32" value="${esc(name)}" placeholder="Satoshi Cat">
<label class="f" for="ticker">Ticker</label><input class="i" id="ticker" maxlength="10" value="${esc(ticker)}" placeholder="SCAT">
<label class="f" for="desc">Description</label><textarea class="i" id="desc" maxlength="500"></textarea>
<label class="f" for="web">Website</label><input class="i" id="web" placeholder="https://">
<label class="f" for="x">X link</label><input class="i" id="x" placeholder="https://x.com/">
<label class="f" for="uri">Token details link</label><input class="i" id="uri" maxlength="200" placeholder="https://, ipfs:// or ar://">
<p class="note" style="margin-top:8px">A link to your coin's metadata JSON with its name, symbol, image and description. Wallets and explorers read your coin's picture from it.</p>
<button class="btn go wide" type="submit" style="margin-top:20px">Continue</button>
</div>
<div id="s2" hidden>
<div class="ln-prev"><div class="ln-img"><div class="av" id="av2"></div></div><div><b id="pn"></b><span id="pt"></span></div></div>
<div class="kv">${feeLine}<span>Network fee</span><span>Paid by you in SOL</span></div>
<div class="ln-acts"><button class="btn" type="button" id="back">Back</button><button class="btn go" type="button" id="launch">Launch</button></div>
</div>
</form>
<div class="card"><h3>How it works</h3><p class="note">Your coin trades on a curve priced in BTC from the first buy. Once the curve fills, it graduates to the open market. Your coin also gets its own card on Bitcoin that earns BTC.</p></div>
</div>`;
  return layout({ title: 'Launch', active: '/launch', body, coin: project, scripts: ['/pages/launch.js'] });
}
