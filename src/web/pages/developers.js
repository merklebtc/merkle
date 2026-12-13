// /developers: the SDK and the open endpoints, for apps building on Merkle.
import { layout, esc } from '../shell.js';

export const routes = ['/developers'];

const code = (s) => `<pre class="dv-code"><code>${esc(s.trim())}</code></pre>`;

const GROUPS = [
  ['Network', [
    ['GET', '/api/health', 'Every part of the layer and its last run'],
    ['GET', '/api/state', 'Bitcoin tip, reserves, BTC token supply, desk'],
    ['GET', '/api/coin', 'The $MERKLE contract and buy link'],
  ]],
  ['Bitcoin', [
    ['GET', '/api/btc/tip', 'Latest block our light client verified'],
    ['GET', '/api/btc/proof/:txid', 'Proof that a Bitcoin transaction is in a verified block'],
    ['GET', '/api/reserves', 'Every sat in the vault, verified'],
  ]],
  ['Cash out to cbBTC', [
    ['POST', '/api/redeem/cbbtc', 'Burn BTC with memo redeem-cbbtc:<wallet>, receive cbBTC on Solana'],
  ]],
  ['Mining', [
    ['GET', '/api/mine/job', 'This round: Bitcoin headers, deposit proof, difficulty'],
    ['POST', '/api/mine/share', 'Send a share: user, height, nonce, bits'],
    ['GET', '/api/mine/round?wallet=', 'Miners, work and your share of this round'],
    ['GET', '/api/mine/rounds', 'Closed rounds, sats paid and their Solana post'],
    ['GET', '/api/mine/wallet/:wallet', 'Sats a wallet earned, was paid and has on the way'],
    ['GET', '/api/mine/proof/:height/:wallet', 'Proof of a wallet\'s reward in a round'],
  ]],
  ['Proof of reserves', [
    ['GET', '/api/reserves/proof', 'Latest Merkle sum tree root, BTC owed and BTC held'],
    ['GET', '/api/reserves/proof/:wallet', 'The path that proves a wallet\'s BTC is in the root'],
    ['GET', '/api/reserves/proof/history', 'Every snapshot and its Solana post'],
    ['GET', '/api/reserves/snapshots/:k', 'Every leaf of a snapshot, to rebuild the root yourself'],
  ]],
  ['BTC on Solana', [
    ['GET', '/api/deposit/:wallet', 'A Bitcoin address that mints BTC to this Solana wallet'],
    ['POST', '/api/redeem', 'Turn the BTC token back into native BTC'],
    ['GET', '/api/balance/:wallet', 'SOL, BTC and coin balances of a wallet'],
    ['GET', '/api/desk/quote', 'Price to swap SOL and BTC'],
    ['POST', '/api/desk/build', 'The swap transaction, ready to sign'],
  ]],
  ['Launchpad', [
    ['GET', '/api/coins', 'Every coin with price, market cap and graduation'],
    ['GET', '/api/coins/:mint', 'One coin'],
    ['POST', '/api/launch/build', 'Launch a coin priced in BTC'],
    ['POST', '/api/launch/confirm', 'Register the launch once it lands'],
    ['POST', '/api/trade/build', 'Buy or sell a coin, ready to sign'],
  ]],
  ['Ordinals', [
    ['GET', '/api/ordinals/:mint', 'A coin\'s Ordinal, its holder and the BTC it earned'],
    ['POST', '/api/ordinals/claim', 'Send the Ordinal to the creator\'s Bitcoin wallet'],
  ]],
  ['Perps', [
    ['GET', '/api/perps/markets', 'BTC and SOL markets with live prices'],
    ['POST', '/api/perps/open', 'Open a long or short with BTC margin'],
    ['POST', '/api/perps/confirm', 'Activate the position once its margin lands'],
    ['GET', '/api/perps/positions/:wallet', 'Open positions and history with live PnL'],
    ['POST', '/api/perps/close', 'Close and get paid in BTC'],
  ]],
  ['$MERKLE holders', [
    ['GET', '/api/holders', 'BTC paid to holders so far'],
    ['GET', '/api/holders/:wallet', 'What one wallet has earned'],
  ]],
];

export async function render(ctx) {
  const coin = await ctx.coin();
  const groups = GROUPS.map(([name, rows]) => `<div class="card dv-group"><h3>${esc(name)}</h3>${rows.map(([m, p, d]) => `<div class="dv-row"><span class="dv-m ${m === 'GET' ? 'g' : 'p'}">${m}</span><code>${esc(p)}</code><span class="dv-d">${esc(d)}</span></div>`).join('')}</div>`).join('');
  const body = `<style>
.dv-hero{display:grid;grid-template-columns:1fr 1fr;gap:28px;align-items:center;margin-top:10px}
.dv-hero p{color:var(--mute);font-size:17px;line-height:1.6;max-width:520px;margin-top:18px}
.dv-code{background:#17171B;color:#F3EFE7;border-radius:16px;padding:20px 22px;font:500 12.5px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace;overflow:auto;margin:0}
.dv-code code{white-space:pre}
.dv-install{display:flex;gap:10px;align-items:center;margin-top:18px;flex-wrap:wrap}
.dv-install code{background:#fff;border:1px solid var(--line);border-radius:10px;padding:10px 14px;font-size:13.5px}
.dv-steps{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-top:34px}
.dv-steps .card b{display:block;font-size:17px;margin-bottom:6px}.dv-steps .card span{color:var(--mute);font-size:14px;line-height:1.55}
.dv-grid{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:16px}
.dv-group h3{margin-bottom:10px}
.dv-row{display:grid;grid-template-columns:54px 1fr;gap:4px 12px;padding:10px 0;border-top:1px solid var(--line)}
.dv-row:first-of-type{border-top:0}
.dv-row code{font-size:13px;font-weight:600}
.dv-d{grid-column:2;color:var(--mute);font-size:13px}
.dv-m{font:700 11.5px ui-monospace,Menlo,monospace;align-self:center;text-align:center;border-radius:6px;padding:3px 0}
.dv-m.g{background:#E7F1E7;color:#2D6A3E}.dv-m.p{background:#F6E7DC;color:#B4521A}
.dv-sec{margin-top:46px}
@media(max-width:860px){.dv-hero,.dv-grid,.dv-steps{grid-template-columns:1fr}}
</style>
<div class="dv-hero"><div>
<h1 class="t">Build on Merkle<em>real BTC for every Solana app</em></h1>
<p>One SDK and open endpoints for the whole layer. Read reserves and proofs, swap SOL and BTC, launch and trade coins priced in sats, open perps with BTC margin and track what every Ordinal and holder earns.</p>
<div class="dv-install"><code>import { Merkle } from 'https://merklebtc.fun/sdk/merkle.js'</code><a class="btn go" href="/sdk/merkle.js" target="_blank" rel="noopener">View the SDK</a></div>
</div>
${code(`
import { Merkle } from 'https://merklebtc.fun/sdk/merkle.js';

const m = new Merkle();

// every sat in the vault, verified against Bitcoin
const { sats } = await m.reserves();

// buy BTC with 0.5 SOL, then sign with any wallet
const { tx } = await m.swap({
  user, side: 'buy', solLamports: 500000000,
});
await wallet.signAndSendTransaction(decode(tx));

// open a 3x long on BTC with 20,000 sats of margin
const p = await m.perpOpen({
  user, market: 'BTC', side: 'long',
  marginSats: 20000, leverage: 3,
});
`)}
</div>
<div class="dv-steps">
<div class="card"><b>No keys, ever</b><span>Every write comes back as a transaction for your user's own wallet to sign. Merkle never touches their keys.</span></div>
<div class="card"><b>One file</b><span>No dependencies. Works in the browser and in Node 18 and up. Import it straight from the site.</span></div>
<div class="card"><b>Verifiable</b><span>Every BTC figure links back to Bitcoin itself through the light client and its proofs.</span></div>
</div>
<div class="dv-sec"><h1 class="t" style="font-size:40px">Endpoints<em>everything the site runs on</em></h1>
<div class="dv-grid">${groups}</div></div>`;
  return layout({ title: 'Developers', active: '/developers', body, coin });
}
