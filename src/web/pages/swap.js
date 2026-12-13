// /swap: SOL and the BTC token at the desk.
import { layout } from '../shell.js';

export const routes = ['/swap'];

export async function render(ctx) {
  const coin = await ctx.coin();
  const body = `<style>
.swapwrap{max-width:480px;margin:34px auto 0}
.swapwrap .seg{width:100%}.swapwrap .seg button{flex:1}
.amt{position:relative}.amt span{position:absolute;right:14px;top:50%;transform:translateY(-50%);font-weight:650;color:var(--mute)}
.get{margin-top:16px;background:#fff;border:1px solid var(--line);border-radius:12px;padding:14px}
.get b{display:block;font-size:24px;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.get span{font-size:13px;color:var(--mute)}
#sfee{margin-top:10px;text-align:center}
</style>
<h1 class="t" style="text-align:center">Swap<em>SOL and BTC, one tap</em></h1>
<div class="card swapwrap">
  <div class="seg" id="sside"><button type="button" class="on" data-side="buy">Buy BTC</button><button type="button" data-side="sell">Sell BTC</button></div>
  <label class="f" for="samt" id="slabel">You pay in SOL</label>
  <div class="amt"><input class="i" id="samt" inputmode="decimal" placeholder="0.0" autocomplete="off"><span id="sunit">SOL</span></div>
  <div class="get" id="sget" hidden><span>You get</span><b id="sout"></b><span id="srate"></span></div>
  <p class="note no" id="serr" hidden style="margin-top:12px"></p>
  <button class="btn go wide" id="sgo" type="button" style="margin-top:16px" disabled>Swap</button>
  <p class="note" id="sfee" hidden></p>
</div>`;
  return layout({ title: 'Swap', active: '/swap', body, coin, scripts: ['/pages/swap.js'] });
}
