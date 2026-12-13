// /docs: how Merkle works, section by section.
import { layout, esc } from '../shell.js';

export const routes = ['/docs'];

const S = [
  ['overview', 'Overview', `
<p>Merkle is the Bitcoin liquidity layer for Solana. Real BTC goes into a vault on Bitcoin, our own light client checks it against proof of work, and it lives on Solana as a token where 1 unit is 1 sat.</p>
<p>Every coin launched on Merkle trades against that BTC, is inscribed on Bitcoin as an Ordinal, and that Ordinal earns BTC from every trade.</p>`],
  ['vault', 'The vault', `
<p>BTC sits in Taproot addresses on the Bitcoin chain itself. Each Solana wallet gets its own deposit address, derived from the vault key and the wallet, so the same wallet always gets the same address.</p>
<p>The vault's balance is public. Every sat can be checked on Bitcoin and in <a href="/btc">BTC</a>.</p>`],
  ['light-client', 'The light client', `
<p>Merkle runs its own Bitcoin light client. Every block header after a fixed checkpoint is checked for proof of work, for its link to the block before it, and for the right difficulty.</p>
<p>A deposit only counts with a Merkle proof that its transaction sits inside a block the light client accepted. It counts after 2 confirmations and becomes final at 6. If a block is replaced, the deposit is checked again.</p>`],
  ['btc-token', 'BTC on Solana', `
<p>Verified deposits mint BTC on Solana, 1 unit for every sat. The supply can never be more than the sats the light client has verified in the vault.</p>
<ol><li>Open <a href="/btc">BTC</a> and connect your wallet.</li><li>Send BTC to your deposit address.</li><li>After 2 confirmations the BTC lands in your wallet on Solana.</li></ol>
<p>To go back, send BTC on Solana from the same page with your Bitcoin address. It is burned and the vault pays native BTC to that address.</p>`],
  ['reserves', 'Proof of reserves', `
<p>Every BTC balance on Solana is a leaf in a Merkle sum tree. Each node holds a hash and the total below it, so the root commits to every balance and to what the layer owes in all. Every hour the tree is checked against the token supply and the vault, and each new root is posted on Solana.</p>
<ol><li>Open <a href="/reserves">Reserves</a> and enter your wallet.</li><li>Your browser hashes your balance up the tree and checks it lands on the published root.</li><li>Rebuild any snapshot from every leaf to check the whole tree yourself.</li></ol>
<p>A leaf is sha256 of 0x00, the owner's 32 bytes and the amount as a big endian u64. A node is sha256 of 0x01, then the left hash and sum, then the right hash and sum. Leaves are ordered by owner bytes and an odd last node is carried up unchanged.</p>`],
  ['mine', 'Mining', `
<p>Every Bitcoin block starts a round. Open <a href="/mine">Mine</a>, enter the wallet that gets paid and press Start. Your browser checks the newest Bitcoin headers and a vault deposit proof, builds the round's seal from what it verified, and hashes shares on top of it.</p>
<p>A share is sha256d of the seal, your wallet and a nonce, and counts when it starts with enough zero bits. When the next block lands, the round's sats are split by work. Holding 100,000 $MERKLE counts your work 1.5x. Rewards are paid in BTC on Solana every hour once a wallet passes 1,000 sats, and every round's rewards are a Merkle sum tree whose root is posted on Solana.</p>`],
  ['swap', 'Swap', `
<p>Have SOL and no BTC? <a href="/swap">Swap</a> trades SOL and BTC in one transaction both sides sign, at the median price of several independent sources.</p>`],
  ['launchpad', 'Launchpad', `
<p>Every coin on the <a href="/launchpad">launchpad</a> trades against BTC on a bonding curve, so its price is in sats from the very first trade.</p>
<ol><li>Open <a href="/launch">Launch</a>, set a name, ticker and details link.</li><li>Sign one transaction. The coin is live.</li><li>When the curve fills, the coin graduates.</li></ol>`],
  ['ordinals', 'Ordinals that earn', `
<p>Every coin is inscribed on Bitcoin as an Ordinal: its card, plus a signed record of the launch. Half of the trading fees from that coin go to whoever holds its Ordinal, paid in native BTC.</p>
<p>The creator claims the Ordinal into their own Bitcoin wallet from its page in <a href="/ordinals">Ordinals</a>. Sell the Ordinal and its earnings follow it to the new holder.</p>`],
  ['holders', '$MERKLE holders', `
<p>The other half of every launchpad fee goes to $MERKLE holders. Every 30 minutes the pot is split by how much each wallet holds and paid in BTC.</p>
<p>Wallets need at least 100,000 $MERKLE. Pools and vaults are left out.</p>`],
  ['perps', 'Perps', `
<p><a href="/perps">Perps</a> let you go long or short on BTC and SOL with BTC as margin, from 1x to 5x.</p>
<ol><li>Pick a market and a side.</li><li>Enter your margin in sats and pick leverage.</li><li>Sign once. Close any time and get paid in BTC.</li></ol>
<p>Prices come from several independent sources and must agree. A position is closed automatically if it loses almost all of its margin.</p>`],
  ['quantum', 'Quantum safe', `
<p>Every inscription is signed with hash based keys: an SLH-DSA root key and WOTS+ one time keys, each committing to the next. Anyone can check a coin's full history from Bitcoin data alone, and it still holds after a quantum break.</p>`],
  ['build', 'Build on Merkle', `
<p>Apps can use everything above through one SDK and open endpoints. See <a href="/developers">Developers</a>.</p>`],
];

export async function render(ctx) {
  const coin = await ctx.coin();
  const nav = S.map(([id, t]) => `<a href="#${id}">${esc(t)}</a>`).join('');
  const sections = S.map(([id, t, html]) => `<section id="${id}" class="dc-s"><h2>${esc(t)}</h2>${html}</section>`).join('');
  const body = `<style>
.dc{display:grid;grid-template-columns:220px 1fr;gap:48px;margin-top:10px}
.dc-nav{position:sticky;top:96px;align-self:start;display:flex;flex-direction:column;gap:2px}
.dc-nav a{color:var(--mute);text-decoration:none;font-size:14.5px;padding:7px 12px;border-radius:9px}
.dc-nav a:hover{background:#fff;color:var(--ink)}
.dc-body{max-width:720px}
.dc-s{padding:26px 0;border-top:1px solid var(--line)}.dc-s:first-child{border-top:0;padding-top:0}
.dc-s h2{font-size:26px;letter-spacing:-.02em;margin:0 0 12px}
.dc-s p,.dc-s li{font-size:16px;line-height:1.7;color:#3A3A40}
.dc-s ol{padding-left:22px;margin:12px 0}.dc-s li{margin:4px 0}
.dc-s a{color:var(--btc);font-weight:600;text-decoration:none}
@media(max-width:860px){.dc{grid-template-columns:1fr}.dc-nav{position:static;flex-direction:row;flex-wrap:wrap}}
</style>
<h1 class="t">Docs<em>how Merkle works</em></h1>
<div class="dc"><nav class="dc-nav">${nav}</nav><div class="dc-body">${sections}</div></div>`;
  return layout({ title: 'Docs', active: '/docs', body, coin });
}
