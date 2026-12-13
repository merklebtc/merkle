// /roadmap: what is live and the next three months.
import { layout, esc } from '../shell.js';

export const routes = ['/roadmap'];

const LIVE = [
  ['BTC on Solana', 'Native BTC, minted only against deposits our own light client verified', '/btc'],
  ['Launchpad', 'Every coin trades against real Bitcoin from its first block', '/'],
  ['Ordinals that earn', 'Every launch inscribed on Bitcoin, post quantum signed, paid in BTC', '/ordinals'],
  ['Swap', 'SOL and BTC in one signed transaction', '/swap'],
  ['Perps', 'BTC and SOL up to 5x, margined in BTC', '/perps'],
  ['$MERKLE pays BTC', 'The protocol half of every fee goes to holders', '/'],
  ['SDK and API', 'Build on Merkle in minutes', '/developers'],
  ['Proof of reserves', 'Every balance in a Merkle sum tree, root on Solana', '/reserves'],
  ['Mining', 'Browsers verify Bitcoin, mine shares and earn BTC', '/mine'],
];

const PLAN = [
  ['Weeks 1 to 3', 'Trust', [
    ['Multisig vault', 'The Bitcoin vault moves to a 2 of 3 Taproot multisig, keys held apart, with a time locked recovery path.'],
    ['Reserves proven on Bitcoin', 'Every day the reserves root is written into a Bitcoin transaction as well, so the proof lives on both chains.'],
    ['Ordinals market', 'Buy and sell fee earning Ordinals with the BTC each one has earned. Creators can sell their coin\'s fee stream.'],
  ]],
  ['Weeks 4 to 6', 'Verified on chain', [
    ['Light client on Solana', 'The Bitcoin light client becomes a Solana program. Every BTC mint is checked by Solana itself.'],
    ['Miners become verifiers', 'Browser miners attest to each deposit, and a mint needs their attestations before it lands.'],
    ['Perps v2', 'ETH and the top Merkle coins, funding rates, and limits that grow with the vault.'],
  ]],
  ['Weeks 7 to 9', 'Open network', [
    ['Merkle nodes', 'Anyone runs a node that verifies Bitcoin, checks deposits and co signs withdrawals, paid in BTC from fees.'],
    ['Withdrawals anyone can trigger', 'Redeeming BTC runs through the on chain light client and the node signers.'],
    ['BTC lending', 'Borrow SOL against your BTC on Solana, or borrow BTC against $MERKLE.'],
  ]],
];

export async function render(ctx) {
  const coin = await ctx.coin();
  const live = LIVE.map(([t, d, href]) => `<a class="rm-live" href="${esc(href)}"><b>${esc(t)}</b><span>${esc(d)}</span></a>`).join('');
  let wk = 0;
  const plan = PLAN.map(([m, theme, items]) => `
    <div class="rm-col">
      <div class="rm-m"><span>${esc(m)}</span><b>${esc(theme)}</b></div>
      ${items.map(([t, d]) => `<div class="rm-item"><span class="rm-wk">Week ${++wk}</span><b>${esc(t)}</b><p>${esc(d)}</p></div>`).join('')}
    </div>`).join('');
  const body = `<style>
.rm-head{max-width:760px;margin-top:10px}
.rm-head p{color:var(--mute);font-size:18px;line-height:1.6;margin-top:16px}
.rm-h{font-size:26px;letter-spacing:-.02em;margin:46px 0 16px}
.rm-lives{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
.rm-live{display:block;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px 20px;text-decoration:none;color:var(--ink)}
.rm-live:hover{border-color:var(--btc)}
.rm-live b{display:block;font-size:16px;margin-bottom:4px}
.rm-live b::before{content:'✓';color:var(--good);margin-right:8px}
.rm-live span{color:var(--mute);font-size:14px;line-height:1.5}
.rm-plan{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;position:relative}
.rm-col{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:24px}
.rm-m span{display:block;color:var(--btc);font-weight:700;font-size:14px}
.rm-m b{display:block;font-size:24px;letter-spacing:-.02em;margin:2px 0 14px}
.rm-item{padding:14px 0;border-top:1px solid var(--line)}
.rm-item b{font-size:16px}
.rm-wk{display:block;color:var(--mute);font-size:12.5px;font-weight:600;margin-bottom:2px}
.rm-item p{color:var(--mute);font-size:14.5px;line-height:1.6;margin:6px 0 0}
@media(max-width:900px){.rm-lives,.rm-plan{grid-template-columns:1fr}}
</style>
<div class="rm-head">
<h1 class="t">Roadmap<em>from Bitcoin layer to Bitcoin network</em></h1>
<p>Nine pieces of Merkle are live today. The next nine weeks take Merkle from a layer you can check to a network anyone can run.</p>
</div>
<h2 class="rm-h">Live</h2>
<div class="rm-lives">${live}</div>
<h2 class="rm-h">Next</h2>
<div class="rm-plan">${plan}</div>`;
  return layout({ title: 'Roadmap', active: '/roadmap', body, coin });
}
