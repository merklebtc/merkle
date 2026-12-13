// The site: the landing page and the app pages, served at clean URLs.
//   /              landing (src/web/landing.html, live values filled in on the server)
//   /<page>        each module in src/web/pages exports { routes: [path, ...], render(ctx, req) -> html }
//   /app.css, /wallet.js, /vendor/*, /favicon.svg  static files from public/
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { esc, tokenBox, btc as btcText } from './shell.js';
import { renderCard } from '../ordinal/card.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, '..', '..', 'public');
const FAVICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#F3EFE7"/><g fill="none" stroke="#17171B" stroke-width="2.4"><path d="M16 22V15M16 15L8.5 8.5M16 15l7.5-6.5"/></g><circle cx="16" cy="25" r="3.2" fill="#E2661F"/><circle cx="8" cy="7" r="2.6" fill="#17171B"/><circle cx="24" cy="7" r="2.6" fill="#17171B"/></svg>';

// BTC and SOL in USD, for market caps. Median of public sources, cached a minute. null when unknown.
function createUsd({ fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  let cache = null;
  const get = async (url, pick) => { try { const r = await fetchImpl(url, { signal: AbortSignal.timeout(6000) }); if (!r.ok) return null; const v = Number(pick(await r.json())); return v > 0 ? v : null; } catch { return null; } };
  const median = (xs) => { const a = xs.filter(Boolean).sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : null; };
  return async function usd() {
    if (cache && now() - cache.at < 60_000) return cache.v;
    const [b1, b2, s1, s2] = await Promise.all([
      get('https://api.coinbase.com/v2/prices/BTC-USD/spot', (j) => j.data.amount),
      get('https://api.kraken.com/0/public/Ticker?pair=XBTUSD', (j) => Object.values(j.result)[0].c[0]),
      get('https://api.coinbase.com/v2/prices/SOL-USD/spot', (j) => j.data.amount),
      get('https://api.kraken.com/0/public/Ticker?pair=SOLUSD', (j) => Object.values(j.result)[0].c[0]),
    ]);
    const v = { btc: median([b1, b2]), sol: median([s1, s2]) };
    if (v.btc || v.sol) cache = { at: now(), v };
    return v;
  };
}

export function createWeb(deps) {
  const { merkleCoin, lightClient, vault, log = () => {} } = deps;
  const router = express.Router();
  const usd = deps.usdPrice || createUsd({ now: deps.now });
  const ctx = { ...deps, usd, coin: () => merkleCoin.liveCoin().catch(() => null) };

  router.use((req, res, next) => { if (req.method === 'GET') res.setHeader('Cache-Control', 'no-store'); next(); });
  router.get('/favicon.svg', (_req, res) => res.type('image/svg+xml').send(FAVICON));
  router.use(express.static(PUBLIC, { index: false, extensions: [], fallthrough: true, setHeaders: (res) => res.setHeader('Cache-Control', 'no-store') }));

  // Each coin's picture: its own image when its details link has one, else its Ordinal card art.
  const imgCache = new Map();
  async function coinImage(c) {
    if (!c || !c.uri) return null;
    const hit = imgCache.get(c.mint);
    if (hit && Date.now() - hit.at < 600_000) return hit.url;
    let url = null;
    try {
      const u = String(c.uri).replace(/^ipfs:\/\//, 'https://ipfs.io/ipfs/').replace(/^ar:\/\//, 'https://arweave.net/');
      const r = await fetch(u, { signal: AbortSignal.timeout(3000) });
      const ct = r.headers.get('content-type') || '';
      if (r.ok && ct.startsWith('image/')) url = u;
      else if (r.ok) { const j = await r.json(); if (typeof j.image === 'string' && /^https:\/\//.test(j.image)) url = j.image; }
    } catch { /* falls back to the card */ }
    imgCache.set(c.mint, { url, at: Date.now() });
    return url;
  }
  ctx.coinImage = coinImage;
  // the BTC token's details for wallets and explorers (its on chain metadata points here)
  router.get('/coins/root.json', (req, res) => {
    const base = 'https://' + req.headers.host;
    res.set('cache-control', 'public, max-age=300').json({ name: 'Merkle Root', symbol: 'ROOT', description: 'The first coin listed on the Merkle Ordinals market. Its Ordinal on Bitcoin earns half of its trading fees in BTC.', image: base + '/root-coin.png', external_url: base + '/ordinals' });
  });
  router.get('/btc-token.json', async (req, res) => {
    const { BTC_TOKEN_INFO } = await import('../token/metadata.js');
    const base = 'https://' + req.headers.host;
    res.set('cache-control', 'public, max-age=300').json({ name: BTC_TOKEN_INFO.name, symbol: BTC_TOKEN_INFO.symbol, description: BTC_TOKEN_INFO.description, image: base + '/btc-token.png', external_url: base + '/btc' });
  });
  router.get('/card/:file', async (req, res, next) => {
    const m = /^([1-9A-HJ-NP-Za-km-z]{32,44})\.svg$/.exec(req.params.file);
    if (!m || !deps.launcher) return next();
    const c = await deps.launcher.coin(m[1]).catch(() => null);
    if (!c) return next();
    let seq = 0;
    try { const o = deps.ordinals ? await deps.ordinals.forCoin(c.mint) : null; seq = o?.seq || 0; } catch { /* unnumbered */ }
    res.set('Cache-Control', 'public, max-age=3600').type('image/svg+xml').send(renderCard({ name: c.name, symbol: c.symbol, mint: c.mint, seq }));
  });

  // landing
  const landing = fs.readFileSync(path.join(HERE, 'landing.html'), 'utf8');
  router.get('/', async (_req, res) => {
    let html = landing.replaceAll('./vendor/', '/vendor/');
    const coin = await ctx.coin();
    html = html.replace('<!-- $MERKLE contract box and Buy button: rendered here by the app only once the CA is on the site -->', tokenBox(coin));
    const tip = lightClient && typeof lightClient.tip === 'function' ? lightClient.tip() : null;
    if (tip && tip.height) html = html.replace('<div class="blockno" id="blockno" hidden>Rooted in Bitcoin block <b id="tip"></b></div>', `<div class="blockno" id="blockno">Rooted in Bitcoin block <b id="tip">${esc(Number(tip.height).toLocaleString('en-US'))}</b></div>`);
    try {
      const r = await vault.reserves();
      if (BigInt(r.sats || 0) > 0n) html = html.replace('<div class="num" id="reserves" hidden><div><b id="resv"></b>BTC in the vault</div></div>', `<div class="num" id="reserves"><div><b id="resv">${esc(btcText(r.sats))}</b>BTC in the vault</div></div>`);
    } catch { /* left out */ }
    try {
      const h = deps.holders ? await deps.holders.status() : null;
      if (h && BigInt(h.paidSats || 0) > 0n) html = html.replace('<div class="num" id="holderpay" hidden><div><b id="hpay"></b>BTC paid to $MERKLE holders</div></div>', `<div class="num" id="holderpay"><div><b id="hpay">${esc(btcText(h.paidSats))}</b>BTC paid to $MERKLE holders</div></div>`);
    } catch { /* left out */ }
    res.type('html').send(html);
  });

  // app pages, each drawn on the server and kept for a few seconds so every visit opens at once
  const cacheOn = deps.pageCache ?? !process.env.NODE_TEST_CONTEXT;
  const FRESH_MS = cacheOn ? (deps.pageFreshMs ?? 10_000) : 0, STALE_MS = cacheOn ? (deps.pageStaleMs ?? 120_000) : 0;
  const pageCache = new Map(), drawing = new Set(), warm = [];
  const remember = (key, html) => { pageCache.set(key, { html, at: Date.now() }); if (pageCache.size > 400) pageCache.delete(pageCache.keys().next().value); };
  const refresh = (key, fn) => {
    if (drawing.has(key)) return;
    drawing.add(key);
    fn().then((html) => { if (html != null) remember(key, html); }).catch(() => {}).finally(() => drawing.delete(key));
  };
  const pagesDir = path.join(HERE, 'pages');
  const ready = (async () => {
    if (!fs.existsSync(pagesDir)) return;
    for (const f of fs.readdirSync(pagesDir).filter((x) => x.endsWith('.js') && !x.endsWith('.test.js')).sort()) {
      try {
        const mod = await import(path.join(pagesDir, f));
        for (const route of mod.routes || []) {
          const draw = async (req) => {
            const html = await mod.render(ctx, req);
            return html == null ? null : html;
          };
          if (!route.includes(':')) warm.push({ route, draw });
          router.get(route, async (req, res) => {
            const key = req.originalUrl;
            const hit = pageCache.get(key);
            const age = hit ? Date.now() - hit.at : Infinity;
            // a page drawn in the last few seconds goes out at once; an older one goes out while a new one is drawn
            if (hit && age < FRESH_MS) return res.type('html').send(hit.html);
            if (hit && age < STALE_MS) { res.type('html').send(hit.html); refresh(key, () => draw(req)); return; }
            try {
              const html = await draw(req);
              if (html == null) return res.status(404).type('html').send(await notFound(ctx));
              remember(key, html);
              res.type('html').send(html);
            } catch (e) {
              log('[web] ' + f + ': ' + (e && e.message));
              res.status(503).type('html').send('<!doctype html><title>Merkle</title><p style="font:16px Inter,sans-serif;padding:40px">This page could not be loaded right now.</p>');
            }
          });
        }
      } catch (e) { log('[web] page ' + f + ' did not load: ' + (e && e.message)); }
    }
  })();
  router.use(async (req, _res, next) => { await ready; next(); });
  // keep the main pages drawn ahead of visitors
  if (cacheOn && deps.warmPages !== false) {
    const tick = () => { for (const w of warm) refresh(w.route, () => w.draw({ params: {}, query: {}, originalUrl: w.route, headers: {} })); };
    ready.then(() => { setTimeout(tick, 3_000).unref?.(); setInterval(tick, FRESH_MS - 1_000).unref?.(); });
  }
  return router;
}

async function notFound() {
  const { layout } = await import('./shell.js');
  return layout({ title: 'Not found', body: '<div class="empty"><b>Nothing here</b>That page does not exist.</div>' });
}
