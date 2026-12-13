// USD prices of BTC and SOL for perps, from independent public sources. Per asset: median of the
// answers; refuses (code PERP_PRICE) when fewer than minSources answer or they spread by more than
// maxSpreadBps (default 150 = 1.5%). Cached cacheMs (default 5 s).

export class PerpPriceError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'PerpPriceError';
    this.code = 'PERP_PRICE';
    Object.assign(this, extra);
  }
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const CBBTC_MINT = 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij';

// Each source returns { BTC, SOL } in USD (either may be null).
export const PERP_SOURCES = [
  {
    name: 'coinbase',
    async usd(get) {
      const [b, s] = await Promise.all([
        get('https://api.exchange.coinbase.com/products/BTC-USD/ticker').catch(() => null),
        get('https://api.exchange.coinbase.com/products/SOL-USD/ticker').catch(() => null),
      ]);
      return { BTC: num(b && b.price), SOL: num(s && s.price) };
    },
  },
  {
    name: 'kraken',
    async usd(get) {
      const r = await get('https://api.kraken.com/0/public/Ticker?pair=XBTUSD,SOLUSD');
      const res = (r && r.result) || {};
      const pick = (k) => { const key = Object.keys(res).find((x) => x.includes(k)); return key ? num(res[key].c && res[key].c[0]) : null; };
      return { BTC: pick('XBT'), SOL: pick('SOL') };
    },
  },
  {
    name: 'binanceus',
    async usd(get) {
      const [b, s] = await Promise.all([
        get('https://api.binance.us/api/v3/ticker/price?symbol=BTCUSDT').catch(() => null),
        get('https://api.binance.us/api/v3/ticker/price?symbol=SOLUSDT').catch(() => null),
      ]);
      return { BTC: num(b && b.price), SOL: num(s && s.price) };
    },
  },
  {
    name: 'jupiter',
    async usd(get) {
      const r = await get(`https://lite-api.jup.ag/price/v3?ids=${SOL_MINT},${CBBTC_MINT}`);
      return { BTC: num(r && r[CBBTC_MINT] && r[CBBTC_MINT].usdPrice), SOL: num(r && r[SOL_MINT] && r[SOL_MINT].usdPrice) };
    },
  },
];

export function medianOf(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function createPerpPrice({ fetchImpl = globalThis.fetch, now = Date.now, sources = PERP_SOURCES, cacheMs = 5000, timeoutMs = 8000, maxSpreadBps = 150, minSources = 2 } = {}) {
  let cache = null, inflight = null;

  async function get(url) {
    const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error('http ' + res.status);
    return res.json();
  }

  function pick(answers, asset) {
    const vals = answers.map((a) => a && num(a[asset])).filter(Boolean);
    if (vals.length < minSources) throw new PerpPriceError(`only ${vals.length} sources answered for ${asset}`);
    const lo = Math.min(...vals), hi = Math.max(...vals);
    const spreadBps = ((hi - lo) / lo) * 10_000;
    if (spreadBps > maxSpreadBps) throw new PerpPriceError(`${asset} sources disagree by ${spreadBps.toFixed(1)} bps`, { spreadBps });
    return medianOf(vals);
  }

  async function fresh() {
    const answers = await Promise.all(sources.map(async (s) => { try { return await s.usd(get); } catch { return null; } }));
    return { BTC: pick(answers, 'BTC'), SOL: pick(answers, 'SOL'), at: now() };
  }

  async function usd() {
    if (cache && now() - cache.at < cacheMs) return cache;
    if (inflight) return inflight;
    inflight = fresh().then((r) => { cache = r; return r; }).finally(() => { inflight = null; });
    return inflight;
  }

  return { usd };
}
