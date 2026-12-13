// /ordinals: every launched coin's Ordinal card on Bitcoin. /ordinals/:mint: one card and its claim.
import { layout, esc, short, mempool, solscan, btc } from '../shell.js';

export const routes = ['/ordinals', '/ordinals/:mint'];

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const pos = (v) => { try { return BigInt(v || 0) > 0n; } catch { return false; } };
const insUrl = (id) => `https://ordinals.com/inscription/${id}`;

async function cards(ctx) {
  const { launcher, ordinals } = ctx;
  if (!launcher || !ordinals) return [];
  let coins = [];
  try { coins = await launcher.coins({ limit: 200 }); } catch { return []; }
  const out = [];
  for (const c of coins) {
    let o = null;
    try { o = await ordinals.forCoin(c.mint); } catch { o = null; }
    let l = null;
    try { l = ctx.market ? await ctx.market.listing(c.mint) : null; if (l && ctx.market && (await ctx.market.saleOf(c.mint))) l = null; } catch { l = null; }
    if (o) out.push({ coin: c, o, l });
  }
  return out;
}

function facts(o) {
  return [
    o.holder ? `<span>Held by</span><span><a href="${esc(mempool(o.holder))}" target="_blank" rel="noopener">${esc(short(o.holder))}</a></span>` : '',
    pos(o.paidSats) ? `<span>BTC earned</span><span>${esc(btc(o.paidSats))}</span>` : '',
    pos(o.accruedSats) ? `<span>Waiting</span><span>${esc(btc(o.accruedSats))}</span>` : '',
  ].join('');
}

const CSS = `<style>
.ords{margin-top:34px;grid-template-columns:repeat(auto-fill,minmax(260px,1fr))}
.ord{display:flex;flex-direction:column;gap:14px;text-decoration:none;transition:border-color .15s}
.ord:hover{border-color:#cbc2b3}
.ord .art{aspect-ratio:1;border-radius:12px;background:#fff;border:1px solid var(--line);overflow:hidden}
.ord .art img{width:100%;height:100%;display:block;object-fit:cover}
.ord .kv{font-size:13.5px}
.ins{font-size:12.5px;color:var(--mute)}
.detail{margin-top:34px}
.detail .art{aspect-ratio:1;border-radius:14px;background:#fff;border:1px solid var(--line);overflow:hidden}
.detail .art img{width:100%;height:100%;display:block;object-fit:cover}
.result{margin-top:16px;border-top:1px solid var(--line);padding-top:14px}
.sale{color:var(--btc);font-weight:700}
.price{font-size:34px;font-weight:800;letter-spacing:-.02em;margin:4px 0 2px}
</style>`;

export async function render(ctx, req) {
  const coin = await ctx.coin();
  const mint = req.params && req.params.mint;
  if (mint) return detail(ctx, mint, coin);

  const list = await cards(ctx);
  const grid = list.length
    ? `<div class="grid ords">${list.map(({ coin: c, o, l }) => `<a class="card ord" href="/ordinals/${esc(c.mint)}">
  <div class="art"><img src="/card/${esc(c.mint)}.svg" loading="lazy" alt="${esc(c.name)}"></div>
  <div class="coin"><div><b>${esc(c.name)}</b><span>$${esc(c.symbol)}</span></div></div>
  <div class="ins mono">${esc(short(o.inscriptionId))}</div>
  ${facts(o) || l ? `<div class="kv">${l ? `<span>For sale</span><span class="sale">${esc(btc(l.priceSats))}</span>` : ''}${facts(o)}</div>` : ''}
</a>`).join('')}</div>`
    : `<div class="card" style="margin-top:34px"><div class="empty"><b>No cards yet</b>Every coin launched here gets its own card on Bitcoin. <a href="/launch">Launch a coin</a></div></div>`;
  const forSale = list.filter((x) => x.l).length;
  const body = `${CSS}<h1 class="t">Ordinals<em>buy and sell the cards that earn BTC</em></h1>
<p class="note" style="max-width:720px;margin-top:14px">Every coin launched on Merkle has a card on Bitcoin that earns half of its trading fees in BTC. Creators list their card, anyone buys it with BTC on Solana, and the card and everything it earns go to the buyer's Bitcoin address.${forSale ? ` ${forSale} for sale now.` : ''}</p>${grid}`;
  return layout({ title: 'Ordinals', active: '/ordinals', body, coin });
}

async function detail(ctx, mint, coin) {
  if (!B58.test(mint) || !ctx.ordinals) return null;
  let o = null;
  try { o = await ctx.ordinals.forCoin(mint); } catch { o = null; }
  if (!o) return null;
  let c = null;
  try { const rows = ctx.launcher ? await ctx.launcher.coins({ limit: 500 }) : []; c = rows.find((r) => r.mint === mint) || null; } catch { c = null; }
  const name = c ? c.name : short(mint);
  const sym = c ? c.symbol : '';
  const claimed = !!o.claimTxid;
  let l = null, sold = null;
  try { sold = ctx.market ? await ctx.market.saleOf(mint) : null; l = ctx.market && !sold ? await ctx.market.listing(mint) : null; } catch { l = null; }
  const market = claimed || o.burned ? (sold ? `<p class="note">Sold for ${esc(btc(sold.priceSats))}. The card went to its new owner.</p>` : '')
    : l ? `<div class="price">${esc(btc(l.priceSats))}</div>
  <p class="note">The card and every sat it earns go to your Bitcoin address. You pay with BTC on Solana.</p>
  <label class="f" for="bbtc">Your Bitcoin address</label>
  <input class="i" id="bbtc" placeholder="bc1p..." autocomplete="off" spellcheck="false">
  <button class="btn go wide" id="buy" type="button" style="margin-top:16px" data-mint="${esc(mint)}">Buy card</button>
  <div class="result" id="bout" hidden></div>
  <details style="margin-top:16px"><summary class="note">Creator</summary>
  <label class="f" for="lprice">Change the price in sats, or 0 to take it off the market</label>
  <input class="i" id="lprice" inputmode="numeric" placeholder="50000">
  <button class="btn wide" id="list" type="button" style="margin-top:12px" data-mint="${esc(mint)}">Update listing</button></details>`
    : `<p class="note">The creator of ${esc(name)} can put this card up for sale. Its earnings go with it.</p>
  <label class="f" for="lprice">Price in sats</label>
  <input class="i" id="lprice" inputmode="numeric" placeholder="50000">
  <button class="btn go wide" id="list" type="button" style="margin-top:16px" data-mint="${esc(mint)}">List for sale</button>`;
  const claim = claimed
    ? `<p class="note">This card was taken to the creator's Bitcoin address. <a href="${esc(mempool(o.claimTxid, 'tx'))}" target="_blank" rel="noopener">View on mempool.space</a></p>`
    : o.burned ? '' : `<p class="note">The creator of ${esc(name)} can take this card into their own Bitcoin address. Its earnings follow the card.</p>
  <label class="f" for="cbtc">Your Bitcoin address</label>
  <input class="i" id="cbtc" placeholder="bc1p..." autocomplete="off" spellcheck="false">
  <button class="btn go wide" id="claim" type="button" style="margin-top:16px" data-mint="${esc(mint)}">Claim card</button>
  <div class="result" id="cout" hidden></div>`;
  const body = `${CSS}<h1 class="t">${esc(name)}<em>${sym ? '$' + esc(sym) + ' on Bitcoin' : 'a card on Bitcoin'}</em></h1>
<div class="grid g2 detail">
  <div class="art"><img src="/card/${esc(mint)}.svg" alt="${esc(name)}"></div>
  <div class="grid" style="align-content:start">
    <div class="card"><div class="kv">
      <span>Inscription</span><span><a href="${esc(insUrl(o.inscriptionId))}" target="_blank" rel="noopener">${esc(short(o.inscriptionId))}</a></span>
      <span>Coin</span><span><a href="${esc(solscan(mint, 'token'))}" target="_blank" rel="noopener">${esc(short(mint))}</a></span>
      ${facts(o)}
    </div></div>
    ${market ? `<div class="card"><h3>${l ? 'For sale' : 'Market'}</h3>${market}<div class="result" id="lout" hidden></div></div>` : ''}
    ${claim && !l ? `<div class="card"><h3>Claim</h3>${claim}</div>` : ''}
    <a class="btn" href="/ordinals">All cards</a>
  </div>
</div>`;
  return layout({ title: name, active: '/ordinals', body, coin, scripts: claimed || o.burned ? [] : ['/pages/ordinals.js'] });
}
