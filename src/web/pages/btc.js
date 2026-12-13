// /btc: deposit real Bitcoin for the BTC token, and cash the token out to Bitcoin.
import { layout, esc, mempool, solscan, btc } from '../shell.js';

export const routes = ['/btc'];

const safe = async (f) => { try { return await f(); } catch { return null; } };

export async function render(ctx) {
  const { vault, token } = ctx;
  const coin = await ctx.coin();
  const reserves = vault ? await safe(() => vault.reserves()) : null;
  const inv = token ? await safe(() => token.invariant()) : null;
  const vaultAddr = vault && typeof vault.reserveAddress === 'function' ? safe(() => vault.reserveAddress()) : null;
  const addr = await vaultAddr;
  const mint = token ? token.mint() : null;
  const redeemTo = token ? await safe(() => token.redeemAddress()) : null;
  const inVault = reserves && BigInt(reserves.sats || 0) > 0n ? btc(reserves.sats) : '';
  const supply = inv && BigInt(inv.supply || 0) > 0n ? btc(inv.supply) : '';

  const stats = [
    inVault ? `<div class="stat"><b>${esc(inVault)}</b>BTC in the vault</div>` : '',
    supply ? `<div class="stat"><b>${esc(supply)}</b>BTC tokens in circulation</div>` : '',
    addr ? `<div class="stat"><b class="mono" style="font-size:14px"><a href="${esc(mempool(addr))}" target="_blank" rel="noopener">${esc(addr)}</a></b>Vault address on Bitcoin</div>` : '',
  ].filter(Boolean).join('');

  const cashout = mint && redeemTo ? `
    <ol class="steps">
      <li><span>BTC token</span><code class="mono" data-copy="${esc(mint)}" title="Copy">${esc(mint)}</code></li>
      <li><span>Send it to</span><code class="mono" data-copy="${esc(redeemTo)}" title="Copy">${esc(redeemTo)}</code></li>
    </ol>
    <label class="f" for="rto">Receive as</label>
    <div class="seg" id="rto"><button type="button" class="on" data-to="btc">Bitcoin</button><button type="button" data-to="cbbtc">cbBTC on Solana</button></div>
    <label class="f" for="rbtc" id="rlbl">Your Bitcoin address</label>
    <input class="i" id="rbtc" placeholder="bc1q..." autocomplete="off" spellcheck="false">
    <label class="f" for="ramt">Amount in BTC</label>
    <input class="i" id="ramt" inputmode="decimal" placeholder="0.001" autocomplete="off">
    <div class="howto" id="howto" hidden>
      <p class="note">From your wallet, send <b id="hamt"></b> BTC token to the address above with this memo</p>
      <code class="mono memo" id="hmemo" data-copy="" title="Copy"></code>
      <p class="note">Then paste the transaction signature below.</p>
    </div>
    <label class="f" for="rsig">Transaction signature</label>
    <input class="i" id="rsig" placeholder="Paste the signature" autocomplete="off" spellcheck="false">
    <button class="btn go wide" id="redeem" type="button" style="margin-top:16px">Cash out</button>
    <div class="result" id="rout" hidden></div>`
    : `<div class="empty"><b>Cash out opens with the coin</b>Your BTC token turns back into real Bitcoin here.</div>`;

  const deposit = vault ? `
    <p class="note">Each wallet gets its own Bitcoin address. Send BTC to it and the same amount arrives in your wallet as the BTC token.</p>
    <div id="dep0" style="margin-top:18px"><button class="btn go wide" id="dconnect" type="button">Connect wallet</button></div>
    <div id="dep1" hidden>
      <div class="qrwrap"><div class="qr" id="dqr"></div></div>
      <code class="mono addr" id="daddr" data-copy="" title="Copy"></code>
      <p class="note" id="dconf" hidden></p>
    </div>
    <p class="note no" id="derr" hidden></p>`
    : `<div class="empty"><b>Deposits open with the coin</b>Send real Bitcoin and receive the BTC token on Solana.</div>`;

  const body = `<style>
.btcwrap{margin-top:34px}
.steps{list-style:none;display:grid;gap:10px;margin-bottom:4px}
.steps li{display:grid;gap:6px;font-size:13px;color:var(--mute);font-weight:600}
.steps code,.addr,.memo{display:block;background:#fff;border:1px solid var(--line);border-radius:10px;padding:10px 12px;cursor:pointer;color:var(--ink)}
.qrwrap{text-align:center;margin-bottom:14px}.qr svg{display:block;width:200px;height:200px}
.howto{margin-top:16px;display:grid;gap:8px}
.result{margin-top:16px;border-top:1px solid var(--line);padding-top:14px}
.side{display:grid;gap:22px;align-content:start}
.side .stat a{color:var(--ink)}
</style>
<h1 class="t">BTC<em>real Bitcoin, on Solana</em></h1>
<div class="grid g2 btcwrap">
  <div class="grid">
    <div class="card"><h3>Deposit</h3>${deposit}</div>
    <div class="card"><h3>Cash out</h3>${cashout}</div>
  </div>
  ${stats ? `<div class="card side">${stats}${mint ? `<div class="stat"><b class="mono" style="font-size:14px"><a href="${esc(solscan(mint, 'token'))}" target="_blank" rel="noopener">${esc(mint)}</a></b>BTC token on Solana</div>` : ''}</div>` : '<div></div>'}
</div>`;
  return layout({ title: 'BTC', active: '/btc', body, coin, scripts: ['/vendor/qrcode.js', '/pages/btc.js'] });
}
