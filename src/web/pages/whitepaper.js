// /whitepaper: the Merkle whitepaper. Live figures are read here and rendered into the page.
import { layout, esc, btc, sats, mempool, solscan } from '../shell.js';

export const routes = ['/whitepaper'];

const safe = async (f) => { try { return await f(); } catch { return null; } };

const FIG = `<svg viewBox="0 0 880 300" class="wp-fig" role="img" aria-label="How BTC moves through Merkle">
<defs><marker id="ar" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="#17171B"/></marker>
<marker id="ao" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="#E2661F"/></marker></defs>
<g font-family="Inter,sans-serif" font-size="14" fill="#17171B">
<rect x="10" y="30" width="190" height="96" rx="16" fill="#fff" stroke="#DCD6CB"/><text x="105" y="70" text-anchor="middle" font-weight="700" font-size="16">Bitcoin</text><text x="105" y="94" text-anchor="middle" fill="#6B6B73">2 of 3 Taproot vault</text>
<rect x="345" y="30" width="190" height="96" rx="16" fill="#fff" stroke="#DCD6CB"/><text x="440" y="70" text-anchor="middle" font-weight="700" font-size="16">Light client</text><text x="440" y="94" text-anchor="middle" fill="#6B6B73">proof of work, SPV</text>
<rect x="680" y="30" width="190" height="96" rx="16" fill="#fff" stroke="#DCD6CB"/><text x="775" y="70" text-anchor="middle" font-weight="700" font-size="16">Solana</text><text x="775" y="94" text-anchor="middle" fill="#6B6B73">BTC, 1 unit = 1 sat</text>
<rect x="680" y="190" width="190" height="96" rx="16" fill="#fff" stroke="#DCD6CB"/><text x="775" y="230" text-anchor="middle" font-weight="700" font-size="16">Launchpad</text><text x="775" y="254" text-anchor="middle" fill="#6B6B73">coins priced in sats</text>
<rect x="345" y="190" width="190" height="96" rx="16" fill="#fff" stroke="#E2661F"/><text x="440" y="230" text-anchor="middle" font-weight="700" font-size="16">Ordinal</text><text x="440" y="254" text-anchor="middle" fill="#6B6B73">post quantum signed</text>
<rect x="10" y="190" width="190" height="96" rx="16" fill="#fff" stroke="#E2661F"/><text x="105" y="230" text-anchor="middle" font-weight="700" font-size="16">Holder</text><text x="105" y="254" text-anchor="middle" fill="#6B6B73">earns native BTC</text>
<line x1="200" y1="78" x2="340" y2="78" stroke="#17171B" stroke-width="1.6" marker-end="url(#ar)"/><text x="270" y="68" text-anchor="middle" font-size="12" fill="#6B6B73">headers, proofs</text>
<line x1="535" y1="78" x2="675" y2="78" stroke="#17171B" stroke-width="1.6" marker-end="url(#ar)"/><text x="605" y="68" text-anchor="middle" font-size="12" fill="#6B6B73">verified mint</text>
<line x1="775" y1="126" x2="775" y2="185" stroke="#17171B" stroke-width="1.6" marker-end="url(#ar)"/>
<line x1="680" y1="238" x2="540" y2="238" stroke="#E2661F" stroke-width="1.6" marker-end="url(#ao)"/><text x="610" y="228" text-anchor="middle" font-size="12" fill="#6B6B73">inscribed</text>
<line x1="345" y1="238" x2="205" y2="238" stroke="#E2661F" stroke-width="1.6" marker-end="url(#ao)"/><text x="275" y="228" text-anchor="middle" font-size="12" fill="#6B6B73">fees in BTC</text>
</g></svg>`;

const S = [
  ['abstract', 'Abstract', `
<p>Bitcoin is the largest pool of value in crypto, and almost none of it is used. On Solana, BTC appears only as wrapped IOUs whose backing nobody can check from the chain. Merkle is a Bitcoin liquidity layer for Solana built the other way round. Native BTC sits in a vault on Bitcoin. Merkle runs its own Bitcoin light client, which checks every deposit against proof of work before a single sat is minted on Solana. Every coin launched on Merkle trades against that BTC from its first block, and every launch is inscribed on Bitcoin as an Ordinal, signed with post quantum keys, that earns native BTC from its coin's trading fees.</p>
<p>The result is a closed loop: BTC in, verified, traded, earned and paid back out as BTC, with reserves and liabilities anyone can prove at any moment.</p>`],
  ['problem', 'The problem', `
<p><b>Wrapped BTC is a promise, not a proof.</b> A wrapped token says a custodian holds Bitcoin somewhere. A holder cannot check it from Solana, cannot see when supply runs ahead of reserves, and learns about a shortfall last.</p>
<p><b>Launchpads ignore Bitcoin.</b> Every new coin on Solana is priced in SOL or dollars. The deepest asset in crypto never touches the most active launch market in crypto.</p>
<p><b>Signatures will not last forever.</b> The keys that secure today's chains rest on elliptic curves. Records meant to stand for decades should be signed with schemes built to survive quantum computers.</p>`],
  ['design', 'Design', `
${FIG}
<p>Merkle has six parts, each one small enough to check on its own.</p>
<ol><li><b>Vault.</b> Taproot addresses on Bitcoin that hold every deposited sat.</li>
<li><b>Light client.</b> A Bitcoin header chain kept by Merkle itself, used to verify every deposit.</li>
<li><b>BTC on Solana.</b> A token where 1 unit is 1 sat, minted only against verified deposits.</li>
<li><b>Launchpad.</b> Bonding curves whose quote asset is that BTC.</li>
<li><b>Ordinals.</b> A signed inscription on Bitcoin for every launch, carrying its coin's fee rights.</li>
<li><b>Proof of reserves.</b> A Merkle sum tree over every balance, its root posted on Solana.</li></ol>`],
  ['light-client', 'The light client', `
<p>Merkle does not take a block explorer's word for anything. It keeps its own chain of Bitcoin block headers, starting from a checkpoint at block 975,744, which sits on a difficulty boundary and was matched byte for byte across independent sources.</p>
<p>Every header after it is checked before it is stored: its hash must meet its target, it must link to the header before it, its difficulty must follow the 2016 block retarget rule, and its timestamp must pass median time past and stay within sane bounds. The chain with the most accumulated work wins. When a heavier branch appears, the client reorganises onto it and every deposit inside the replaced blocks is checked again.</p>
<p>A transaction is accepted only with a Merkle inclusion proof: its txid is hashed up the block's tree with the sibling hashes and must land exactly on the merkle root inside a header this client verified itself. Anyone can fetch the same proof for any transaction at <code>/api/btc/proof/:txid</code>.</p>`],
  ['vault', 'The vault', `
<p>BTC is held in a 2 of 3 Taproot multisig on Bitcoin mainnet. Its internal key is the BIP341 unspendable point, so there is no key path at all, only two script leaves. The first, multi_a(2, K1, K2, K3), moves coins with any two of three keys. The second lets key 3 alone move a coin once it has sat for 12,960 blocks, about 90 days, a recovery path that does not depend on Merkle being online. Keys 1 and 2 are generated once and stored insert only; key 3 is held offline. The multisig was proven on Bitcoin with a test spend before the vault switched over and swept every coin in.</p>
<p>Each Solana wallet gets its own deposit address, the same multisig with all three keys moved by a tagged hash of the wallet's 32 byte public key. The same wallet always gets the same address, nothing new has to be stored to create one, and every deposit is tied to exactly one owner.</p>
<p>A deposit counts after 2 confirmations and is final at 6. Change from the vault's own transactions is recognised as its own and never counted as a new deposit. Coins carrying inscriptions are flagged and never spent by accident.</p>`],
  ['btc-token', 'BTC on Solana', `
<p>Verified deposits mint BTC on Solana: an SPL token with 8 decimals, where 1 unit is 1 sat. One rule holds above all others: <b>supply never passes the sats the light client has verified in the vault.</b> A mint that would break it waits.</p>
<p>Redemption runs the other way. A holder sends BTC on Solana with a Bitcoin address, the tokens are burned, and the vault pays native BTC to that address.</p>
<p>Every mint and burn carries its own key in a memo on Solana, and every Bitcoin payout is saved before it is broadcast. A restart in the middle of any step finds its own work on chain and finishes it, so nothing is minted or paid twice.</p>`],
  ['launchpad', 'The launchpad', `
<p>Coins launched on Merkle trade on bonding curves whose quote asset is BTC on Solana. A coin is priced in sats from its first trade, and every buy pulls real Bitcoin liquidity into it.</p>
<p>A coin starts at a market cap of 5,000,000 sats and graduates at 75,000,000 sats, when the curve has gathered about 0.154 BTC. Trading fees on the curve are split in two: half to the coin's Ordinal, half to the protocol, and the protocol half goes to $MERKLE holders.</p>
<p>For wallets that hold SOL and no BTC, the swap desk trades SOL and BTC in a single transaction both sides sign, at the median of several independent price sources.</p>`],
  ['ordinals', 'Ordinals that earn', `
<p>Every launch is inscribed on Bitcoin. The inscription is the coin's card as an SVG, with a record of the launch in its metadata: mint, name, ticker, creator and time.</p>
<p>The record is signed with a post quantum scheme. A single SLH-DSA root key, a hash based signature standardised by NIST, was inscribed once as Merkle's genesis Ordinal. Each launch record is signed with a WOTS+ one time key, and every one time key chains back to that root. Hash based signatures rest only on the strength of the hash function, so they hold where elliptic curve signatures do not.</p>
<p><b>The inscribed sat is the coin's fee right.</b> The creator half of every trading fee from that coin accrues to its Ordinal and is paid in native BTC to whichever Bitcoin address holds the inscription. The creator can claim it into their own wallet, sell it on any Ordinals market, or hold it and earn. The fee right moves with the sat.</p>`],
  ['holders', '$MERKLE holders', `
<p>The protocol half of every launchpad fee goes to $MERKLE holders, paid in BTC on Solana every 30 minutes, pro rata by balance. Wallets holding at least 100,000 $MERKLE take part; pool and program accounts are left out. Every payment carries its round and owner in a memo, so a retry never pays twice.</p>
<p>The more coins launch and trade on Merkle, the more Bitcoin flows to the people who hold it.</p>`],
  ['perps', 'Perps', `
<p>Merkle runs perpetual positions on BTC and SOL against the dollar, up to 5x, with BTC on Solana as margin. Entry and marks use the median of several independent price sources and refuse to trade when they disagree. Open positions may never promise more than half of the house BTC, and every close is written before it is paid, so a payout lands once.</p>`],
  ['mining', 'Mining', `
<p>Anyone can mine Merkle from a browser tab. Each round follows a Bitcoin block. The round's job is the newest verified Bitcoin headers and the inclusion proof of a recent vault deposit. The miner's browser checks every header's proof of work and link and the deposit proof, then builds the round's seal from the block hash and merkle root it computed itself.</p>
<p>Shares are sha256d of the seal, the miner's wallet and a nonce, the same hash Bitcoin uses. The wallet sits inside the hash, so a share can never be claimed by anyone else. When the next Bitcoin block lands, the round's pot is split by work, $MERKLE holders' work counts 1.5x, and every round's rewards form a Merkle sum tree whose root is posted on Solana. Rewards are paid in BTC on Solana from a funded mining pool kept apart from the desk.</p>`],
  ['proof', 'Proof of reserves and liabilities', `
<p>Reserves alone prove nothing if nobody can see what is owed. Every hour Merkle reads every BTC balance on Solana at a single slot and keeps the reading only when it adds up exactly to the token's supply. Those balances become the leaves of a Merkle sum tree.</p>
<ul><li>A leaf is sha256 of 0x00, the owner's 32 bytes and the balance as a big endian u64.</li>
<li>A node is sha256 of 0x01, then the left hash and sum, then the right hash and sum.</li>
<li>Leaves are ordered by owner bytes, and an odd last node is carried up unchanged.</li></ul>
<p>Because every node commits to the sum below it, the root commits to every balance and to the total owed. That total is set against the sats in the vault, and the root is posted on Solana with the Bitcoin height it was checked at.</p>
<p>Any holder can check their own balance on <a href="/reserves">Reserves</a>: their browser hashes it up the tree and must land on the published root. Anyone can download every leaf of any snapshot and rebuild the root themselves. Nothing is taken on trust.</p>`],
  ['security', 'Safety by construction', `
<ul><li><b>Insert only records.</b> Keys, deposits, credits, payouts and snapshots are written once and never rewritten.</li>
<li><b>Intent before action.</b> Every payment is recorded before it is sent and carries a unique memo, so a crash or retry finds the earlier work and never pays twice.</li>
<li><b>Own verification.</b> Bitcoin data is checked against headers Merkle verified itself, not against any third party.</li>
<li><b>Hard invariants.</b> Supply never passes verified reserves. Perps never promise more than half the house BTC. The owner can never take Bitcoin that backs anyone else's balance.</li>
<li><b>Open interfaces.</b> Every number on the site comes from a public route, listed on <a href="/developers">Developers</a>, and the SDK at <code>/sdk/merkle.js</code> checks proofs in your own runtime.</li></ul>`],
  ['token', '$MERKLE', `
<p>$MERKLE is the coin of the layer. It launched on Solana with a 5% dev buy, which is locked. Holding it is a claim on the protocol half of every fee the launchpad earns, paid in Bitcoin.</p>`],
];

export async function render(ctx) {
  const coin = await ctx.coin();
  const { vault, lightClient, launcher, ordinals, solvency } = ctx;
  const res = vault ? await safe(() => vault.reserves()) : null;
  const tip = lightClient ? await safe(() => lightClient.tip()) : null;
  const lst = launcher ? await safe(() => launcher.status()) : null;
  const ost = ordinals ? await safe(() => ordinals.status()) : null;
  const snap = solvency ? await safe(() => solvency.status()) : null;
  const addr = vault && typeof vault.reserveAddress === 'function' ? await safe(() => vault.reserveAddress()) : null;

  const live = [
    res && BigInt(res.sats || 0) > 0n ? `<div><b>${esc(btc(res.sats))}</b><span>BTC in the vault${addr ? `, <a href="${esc(mempool(addr))}" target="_blank" rel="noopener">see it on Bitcoin</a>` : ''}</span></div>` : '',
    snap && snap.k && snap.solvent ? `<div><b>Fully backed</b><span>snapshot #${esc(snap.k)}${snap.anchor ? `, <a href="${esc(solscan(snap.anchor.signature, 'tx'))}" target="_blank" rel="noopener">root on Solana</a>` : ''}</span></div>` : '',
    tip && tip.height ? `<div><b>${esc(sats(tip.height))}</b><span>latest Bitcoin block verified</span></div>` : '',
    lst && lst.coins ? `<div><b>${esc(sats(lst.coins))}</b><span>coins launched against BTC</span></div>` : '',
    ost && ost.inscribed ? `<div><b>${esc(sats(ost.inscribed))}</b><span>Ordinals inscribed on Bitcoin</span></div>` : '',
  ].filter(Boolean).join('');

  const nav = S.map(([id, t]) => `<a href="#${id}">${esc(t)}</a>`).join('');
  const sections = S.map(([id, t, html]) => `<section id="${id}" class="wp-s"><h2>${esc(t)}</h2>${html}</section>`).join('');
  const body = `<style>
.wp-head{max-width:820px;margin-top:10px}
.wp-head p{color:var(--mute);font-size:18px;line-height:1.6;margin-top:16px}
.wp-live{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;margin:30px 0 10px}
.wp-live div{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px 20px}
.wp-live b{display:block;font-size:24px;letter-spacing:-.02em}
.wp-live span{color:var(--mute);font-size:13.5px}
.wp-live a{color:var(--btc);text-decoration:none;font-weight:600}
.wp{display:grid;grid-template-columns:220px 1fr;gap:48px;margin-top:30px}
.wp-nav{position:sticky;top:96px;align-self:start;display:flex;flex-direction:column;gap:2px}
.wp-nav a{color:var(--mute);text-decoration:none;font-size:14.5px;padding:7px 12px;border-radius:9px}
.wp-nav a:hover{background:#fff;color:var(--ink)}
.wp-body{max-width:740px}
.wp-s{padding:30px 0;border-top:1px solid var(--line)}.wp-s:first-child{border-top:0;padding-top:0}
.wp-s h2{font-size:28px;letter-spacing:-.02em;margin:0 0 14px}
.wp-s p,.wp-s li{font-size:16.5px;line-height:1.75;color:#3A3A40}
.wp-s p{margin:0 0 14px}
.wp-s ol,.wp-s ul{padding-left:22px;margin:12px 0 16px}.wp-s li{margin:6px 0}
.wp-s a{color:var(--btc);font-weight:600;text-decoration:none}
.wp-s code{font:500 14px ui-monospace,Menlo,monospace;background:#fff;border:1px solid var(--line);border-radius:6px;padding:1px 6px}
.wp-fig{width:100%;height:auto;margin:6px 0 22px;display:block}
.wp-ca{margin-top:16px;display:flex;gap:10px;flex-wrap:wrap;align-items:center}
@media(max-width:860px){.wp{grid-template-columns:1fr}.wp-nav{position:static;flex-direction:row;flex-wrap:wrap}}
</style>
<div class="wp-head">
<h1 class="t">Whitepaper<em>the Bitcoin liquidity layer for Solana</em></h1>
<p>Native BTC, verified by our own light client, traded by every coin on Solana, and paid back out as Bitcoin through post quantum Ordinals.</p>
</div>
${live ? `<div class="wp-live">${live}</div>` : ''}
<div class="wp"><nav class="wp-nav">${nav}</nav><div class="wp-body">${sections}
${coin && coin.ca ? `<div class="wp-ca"><span class="mono" data-copy="${esc(coin.ca)}" title="Copy">${esc(coin.ca)}</span>${coin.buyUrl ? `<a class="btn go" href="${esc(coin.buyUrl)}" target="_blank" rel="noopener">Buy $${esc(coin.ticker || 'MERKLE')}</a>` : ''}</div>` : ''}
</div></div>`;
  return layout({ title: 'Whitepaper', active: '/whitepaper', body, coin });
}
