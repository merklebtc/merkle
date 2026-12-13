// In-memory fixed-window rate limiter keyed by client IP.
// One instance per bucket (general API, tx submission) so the limits are independent.
export function createRateLimiter({ windowMs = 60_000, max = 300, maxKeys = 50_000, now = Date.now } = {}) {
  const hits = new Map(); // key -> { count, resetAt }
  let lastSweep = now();

  function sweep(t) {
    for (const [k, v] of hits) if (v.resetAt <= t) hits.delete(k);
    lastSweep = t;
  }

  // -> { ok, remaining, retryAfterSec }
  function take(key) {
    if (!(max > 0)) return { ok: true, remaining: Infinity, retryAfterSec: 0 };
    const t = now();
    if (t - lastSweep >= windowMs || hits.size > maxKeys) sweep(t);
    if (hits.size > maxKeys) hits.clear(); // hard memory bound under an address flood
    let e = hits.get(key);
    if (!e || e.resetAt <= t) {
      e = { count: 0, resetAt: t + windowMs };
      hits.set(key, e);
    }
    e.count += 1;
    const retryAfterSec = Math.max(1, Math.ceil((e.resetAt - t) / 1000));
    if (e.count > max) return { ok: false, remaining: 0, retryAfterSec };
    return { ok: true, remaining: max - e.count, retryAfterSec };
  }

  function middleware(req, res, next) {
    const r = take(req.ip || 'unknown');
    if (max > 0) res.setHeader('RateLimit-Remaining', String(r.remaining));
    if (r.ok) return next();
    res.setHeader('Retry-After', String(r.retryAfterSec));
    res.status(429).json({ error: 'RATE_LIMITED', message: 'too many requests, slow down' });
  }

  return { take, middleware, size: () => hits.size, reset: () => hits.clear() };
}
