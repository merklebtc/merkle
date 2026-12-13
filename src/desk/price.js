// BTC priced in SOL from independent public sources. Median of the answers; refuses when fewer than
// two answer or the answers spread by more than maxSpreadBps (default 150 = 1.5%). Cached 10 s.
//
// Scale: satsPerSol is BigInt sats per 1 SOL multiplied by PRICE_SCALE (1e6).
//   sats     = lamports * satsPerSol / (LAMPORTS_PER_SOL * PRICE_SCALE)
//   lamports = sats * LAMPORTS_PER_SOL * PRICE_SCALE / satsPerSol

export const PRICE_SCALE = 1_000_000n;
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const SATS_PER_BTC = 100_000_000n;
export const UNIT = LAMPORTS_PER_SOL * PRICE_SCALE; // 1e15

export class PriceError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'PriceError';
    this.code = code;
    Object.assign(this, extra);
  }
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };

// Each source returns BTC per SOL as a float (SOL/USD over BTC/USD, or a direct cross).
export const SOURCES = [
  {
    name: 'coinbase',
    async btcPerSol(get) {
      const [b, s] = await Promise.all([
        get('https://api.exchange.coinbase.com/products/BTC-USD/ticker'),
        get('https://api.exchange.coinbase.com/products/SOL-USD/ticker'),
      ]);
      const btc = num(b && b.price), sol = num(s && s.price);
      return btc && sol ? sol / btc : null;
    },
  },
  {
    name: 'kraken',
    async btcPerSol(get) {
      const r = await get('https://api.kraken.com/0/public/Ticker?pair=XBTUSD,SOLUSD');
      const res = (r && r.result) || {};
      const pick = (k) => { const key = Object.keys(res).find((x) => x.includes(k)); return key ? num(res[key].c && res[key].c[0]) : null; };
      const btc = pick('XBT'), sol = pick('SOL');
      return btc && sol ? sol / btc : null;
    },
  },
  {
    name: 'jupiter',
    async btcPerSol(get) {
      const SOL = 'So11111111111111111111111111111111111111112';
      const CBBTC = 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij';
      const r = await get(`https://lite-api.jup.ag/price/v3?ids=${SOL},${CBBTC}`);
      const btc = num(r && r[CBBTC] && r[CBBTC].usdPrice), sol = num(r && r[SOL] && r[SOL].usdPrice);
      return btc && sol ? sol / btc : null;
    },
  },
  {
    name: 'binanceus',
    async btcPerSol(get) {
      const r = await get('https://api.binance.us/api/v3/ticker/price?symbol=SOLBTC');
      return num(r && r.price);
    },
  },
];

export function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function createPrice({ fetchImpl = globalThis.fetch, now = Date.now, sources = SOURCES, cacheMs = 10_000, timeoutMs = 8_000, maxSpreadBps = 150, minSources = 2 } = {}) {
  let cache = null;
  let inflight = null;

  async function get(url) {
    const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error('http ' + res.status);
    return res.json();
  }

  async function fresh() {
    const answers = await Promise.all(sources.map(async (s) => {
      try {
        const v = await s.btcPerSol(get);
        return v && Number.isFinite(v) && v > 0 ? { name: s.name, btcPerSol: v } : null;
      } catch { return null; }
    }));
    const ok = answers.filter(Boolean);
    if (ok.length < minSources) throw new PriceError('PRICE_UNAVAILABLE', `only ${ok.length} price sources answered`, { sources: ok });
    const vals = ok.map((a) => a.btcPerSol);
    const lo = Math.min(...vals), hi = Math.max(...vals);
    const spreadBps = ((hi - lo) / lo) * 10_000;
    if (spreadBps > maxSpreadBps) throw new PriceError('PRICE_DISAGREE', `price sources disagree by ${spreadBps.toFixed(1)} bps`, { sources: ok, spreadBps });
    const med = median(vals);
    // sats per SOL * 1e6, rounded down
    const satsPerSol = BigInt(Math.floor(med * 1e8 * 1e6));
    return {
      satsPerSol,
      sources: ok.map((a) => ({ name: a.name, satsPerSol: BigInt(Math.floor(a.btcPerSol * 1e14)) })),
      spreadBps: Math.round(spreadBps * 100) / 100,
      time: now(),
    };
  }

  async function btcSol() {
    if (cache && now() - cache.time < cacheMs) return cache;
    if (inflight) return inflight;
    inflight = fresh().then((r) => { cache = r; return r; }).finally(() => { inflight = null; });
    return inflight;
  }

  return { btcSol };
}

export const lamportsToSats = (lamports, satsPerSol) => (BigInt(lamports) * BigInt(satsPerSol)) / UNIT;
export const satsToLamports = (sats, satsPerSol) => (BigInt(sats) * UNIT) / BigInt(satsPerSol);
