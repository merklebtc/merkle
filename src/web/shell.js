// Shared page shell for the app pages: one layout, one stylesheet, one wallet helper.
// Every value a page shows is rendered here on the server into the HTML. Client scripts only
// refresh numbers and handle wallet signing.
import { BRAND } from '../brand.js';

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const short = (a) => (a && a.length > 12 ? a.slice(0, 4) + '…' + a.slice(-4) : a || '');
export const solscan = (a, kind = 'account') => `https://solscan.io/${kind}/${a}`;
export const mempool = (a, kind = 'address') => `https://mempool.space/${kind}/${a}`;
export const sats = (n) => { try { return BigInt(n).toLocaleString('en-US'); } catch { return String(n ?? ''); } };
export const btc = (s) => { try { const n = BigInt(s); const w = n / 100000000n, f = (n % 100000000n).toString().padStart(8, '0').replace(/0+$/, ''); return f ? `${w}.${f}` : `${w}`; } catch { return ''; } };
export function usd(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '';
  if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return '$' + (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'K';
  if (v >= 1) return '$' + v.toFixed(2);
  return '$' + v.toPrecision(3);
}

const NAV = [['/launchpad', 'Launchpad'], ['/launch', 'Launch'], ['/btc', 'BTC'], ['/reserves', 'Reserves'], ['/swap', 'Swap'], ['/perps', 'Perps'], ['/mine', 'Mine'], ['/ordinals', 'Ordinals'], ['/docs', 'Docs']];
const FOOT = [...NAV, ['/whitepaper', 'Whitepaper'], ['/roadmap', 'Roadmap'], ['/developers', 'Developers'], ['/feedback', 'Feedback']];

const LOGO = '<svg viewBox="0 0 32 32" fill="none" stroke="#17171B" stroke-width="2.2"><circle cx="16" cy="25" r="3.2" fill="#E2661F" stroke="none"/><path d="M16 22V15M16 15L8.5 8.5M16 15l7.5-6.5"/><circle cx="8" cy="7" r="2.6" fill="#17171B" stroke="none"/><circle cx="24" cy="7" r="2.6" fill="#17171B" stroke="none"/></svg>';

// coin: { ca, ticker } once the project's own coin is on the site, else null
export function tokenBox(coin) {
  if (!coin || !coin.ca) return '';
  return `<div class="ca"><code data-copy="${esc(coin.ca)}" title="Copy">${esc(coin.ca)}</code><a class="btn go" href="https://raydium.io/launchpad/token/?mint=${esc(coin.ca)}" target="_blank" rel="noopener">Buy $${esc(coin.ticker)}</a></div>`;
}

export function layout({ title, active = '', body, scripts = [], coin = null, wallet = true }) {
  const nav = NAV.map(([href, label]) => `<a href="${href}"${active === href ? ' class="on"' : ''}>${label}</a>`).join('');
  const x = BRAND.x ? `<a class="btn" href="https://x.com/${esc(BRAND.x)}" target="_blank" rel="noopener">X</a>` : '';
  const buy = coin && coin.ca ? `<a class="btn" href="https://raydium.io/launchpad/token/?mint=${esc(coin.ca)}" target="_blank" rel="noopener">$${esc(coin.ticker)}</a>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title ? title + ' · ' + BRAND.name : BRAND.name)}</title>
<link rel="icon" href="/favicon.svg">
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,300..800;1,300..500&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/app.css"><script type="speculationrules">{"prefetch":[{"source":"document","where":{"href_matches":"/*"},"eagerness":"moderate"}]}</script></head><body>
<nav class="top"><a class="brand" href="/">${LOGO}${esc(BRAND.name)}</a><div class="links">${nav}</div>
<div class="navr">${buy}${x}${wallet ? '<button class="btn go" id="connect" type="button">Connect</button>' : ''}</div></nav>
<main class="page">${body}</main>
<footer class="foot"><span>${esc(BRAND.name)}</span><span>${FOOT.map(([h, l]) => `<a href="${h}">${l}</a>`).join('')}</span></footer>
<div id="toast" hidden></div>
<script src="/vendor/solana-web3.iife.min.js"></script><script src="/wallet.js"></script>
${scripts.map((s) => `<script src="${esc(s)}" defer></script>`).join('')}
</body></html>`;
}
