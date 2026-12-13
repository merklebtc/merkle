// /mine: browser mining. Every value is rendered here; the page script verifies the job and runs the miner.
import { layout, esc, solscan, sats } from '../shell.js';

export const routes = ['/mine'];
const safe = async (f) => { try { return await f(); } catch { return null; } };
const short = (w) => w.slice(0, 4) + '…' + w.slice(-4);

export async function render(ctx) {
  const { mining } = ctx;
  const coin = await ctx.coin();
  const round = mining ? await safe(() => mining.round()) : null;
  const stats = mining ? await safe(() => mining.stats()) : null;
  const rounds = mining ? (await safe(() => mining.rounds({ limit: 10 }))) || [] : [];
  const pool = stats ? BigInt(stats.poolSats || 0) : 0n;
  const paid = stats ? BigInt(stats.earnedSats || 0) : 0n;

  const facts = [
    round && round.height ? `<div class="mn-f"><b id="mnh">${esc(sats(round.height))}</b>Bitcoin block</div>` : '',
    round && BigInt(round.potSats || 0) > 0n ? `<div class="mn-f"><b id="mnpot">${esc(sats(round.potSats))}</b>sats this block</div>` : '',
    pool > 0n ? `<div class="mn-f"><b id="mnpool">${esc(sats(pool))}</b>sats in the pool</div>` : '',
    round && round.miners ? `<div class="mn-f"><b id="mnm">${esc(sats(round.miners))}</b>mining now</div>` : '',
    paid > 0n ? `<div class="mn-f"><b>${esc(sats(paid))}</b>sats earned by miners</div>` : '',
  ].filter(Boolean).join('');

  const board = round && round.top && round.top.length ? round.top.slice(0, 10).map((t, i) => `<tr><td>${i + 1}</td><td class="mono">${esc(short(t.wallet))}</td><td>${esc(String(t.share))}%</td></tr>`).join('') : '';
  const hist = rounds.filter((r) => BigInt(r.potSats || 0) > 0n).map((r) => `<tr><td>${esc(sats(r.height))}</td><td>${esc(sats(r.miners))}</td><td>${esc(sats(r.potSats))}</td><td>${r.anchor ? `<a href="${esc(solscan(r.anchor.signature, 'tx'))}" target="_blank" rel="noopener">View</a>` : ''}</td></tr>`).join('');

  const body = `<style>
.mn{display:grid;grid-template-columns:1.05fr .95fr;gap:30px;align-items:center;margin-top:6px}
.mn p.lead{color:var(--mute);font-size:17px;line-height:1.6;max-width:540px;margin-top:16px}
#mncv{width:100%;height:auto;display:block}
.mn-facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-top:26px}
.mn-f{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px 18px;color:var(--mute);font-size:13.5px}
.mn-f b{display:block;color:var(--ink);font-size:24px;letter-spacing:-.02em;margin-bottom:2px}
.mn-main{display:grid;grid-template-columns:1.1fr .9fr;gap:16px;margin-top:16px}
.mn-rate{font-size:54px;font-weight:800;letter-spacing:-.03em;line-height:1}
.mn-rate small{font-size:18px;color:var(--mute);font-weight:600;margin-left:6px}
.mn-ck{display:grid;gap:6px;margin:16px 0;font-size:14px;color:var(--mute)}
.mn-ck div::before{content:'';display:inline-block;width:18px;font-weight:700}
.mn-ck div.ok{color:var(--ink)}.mn-ck div.ok::before{content:'✓';color:var(--good)}
.mn-ck div.no{color:var(--bad)}.mn-ck div.no::before{content:'✗'}
.mn-row{display:flex;gap:10px;align-items:center;margin-top:14px}
.mn-row select{font:600 14px Inter,sans-serif;border:1px solid var(--line);border-radius:12px;padding:12px;background:#fff;color:var(--ink)}
.mn-you{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:6px}
.mn-you div{border:1px solid var(--line);border-radius:14px;padding:14px;font-size:13px;color:var(--mute)}
.mn-you b{display:block;font-size:20px;color:var(--ink)}
.mn-t{width:100%;border-collapse:collapse;font-size:14px}
.mn-t th{text-align:left;color:var(--mute);font-weight:600;font-size:12.5px;padding:8px 6px;border-bottom:1px solid var(--line)}
.mn-t td{padding:10px 6px;border-bottom:1px solid var(--line)}
@media(max-width:860px){.mn,.mn-main{grid-template-columns:1fr}}
</style>
<div class="mn"><div>
<h1 class="t">Mine<em>earn BTC with your browser</em></h1>
<p class="lead">Every Bitcoin block starts a round. Your browser checks the newest Bitcoin headers and a vault deposit proof, then hashes shares on top of what it verified. When the next block lands, the round's sats are split by work and paid in BTC on Solana.</p>
${facts ? `<div class="mn-facts">${facts}</div>` : ''}
</div><canvas id="mncv" width="880" height="620" aria-label="Your miner"></canvas></div>
<div class="mn-main">
  <div class="card">
    <h3>Your miner</h3>
    <div class="mn-rate"><span id="mnrate">0</span><small>hashes a second</small></div>
    <div class="mn-ck" id="mnck"><div id="ck1">Bitcoin headers</div><div id="ck2">Vault deposit proof</div><div id="ck3">Round seal</div></div>
    <label class="f" for="mnw">Solana wallet that gets paid</label>
    <input class="i" id="mnw" placeholder="Your wallet address" autocomplete="off" spellcheck="false">
    <div class="mn-row"><select id="mnth" aria-label="Threads"></select><button class="btn go wide" id="mngo" type="button">Start mining</button></div>
    <p class="note" id="mnmsg" style="margin-top:12px"></p>
  </div>
  <div class="card">
    <h3>You</h3>
    <div class="mn-you">
      <div><b id="ys">0</b>shares this round</div><div><b id="yp">0%</b>of this round</div>
      <div><b id="ye">0</b>sats earned</div><div><b id="yo">0</b>sats on the way</div>
    </div>
    <p class="note" style="margin-top:12px">Paid in BTC on Solana every hour once you pass 1,000 sats. Hold 100,000 $MERKLE and your work counts 1.5x.</p>
  </div>
</div>
${board ? `<div class="card" style="margin-top:16px"><h3>This round</h3><table class="mn-t"><thead><tr><th>#</th><th>Miner</th><th>Work</th></tr></thead><tbody id="mnboard">${board}</tbody></table></div>` : ''}
${hist ? `<div class="card" style="margin-top:16px"><h3>Rounds</h3><div style="overflow-x:auto"><table class="mn-t"><thead><tr><th>Bitcoin block</th><th>Miners</th><th>Sats paid</th><th>On Solana</th></tr></thead><tbody>${hist}</tbody></table></div></div>` : ''}
<script type="module" src="/pages/mine.js"></script>`;
  return layout({ title: 'Mine', active: '/mine', body, coin });
}
