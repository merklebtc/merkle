// The public API. Every route calls a part's own method and nothing else.
//   - Cache-Control: no-store on everything
//   - BigInt values are written as decimal strings
//   - one error shape: { error: 'short plain sentence' }
//   - empty lists when there is nothing; no made up values
import express from 'express';
import bs58 from 'bs58';
import { LOG_PREFIX } from '../brand.js';
import { createRateLimiter } from './ratelimit.js';
import { isBtcAddress } from '../token/index.js';

const HEX64 = /^[0-9a-f]{64}$/;
const DIGITS = /^[0-9]{1,20}$/;

function isPubkey(v) {
  if (typeof v !== 'string' || v.length < 32 || v.length > 44) return false;
  try { return bs58.decode(v).length === 32; } catch { return false; }
}
function isSignature(v) {
  if (typeof v !== 'string' || v.length < 64 || v.length > 90) return false;
  try { return bs58.decode(v).length === 64; } catch { return false; }
}
function amountOf(v) {
  const s = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : v;
  if (typeof s !== 'string' || !DIGITS.test(s)) return null;
  const n = BigInt(s);
  return n > 0n ? n : null;
}
// Same rule the launchpad applies: an https, ipfs or ar link of at most 200 characters.
function isDetailsLink(v) {
  if (typeof v !== 'string' || v.length > 200) return false;
  try { return ['https:', 'ipfs:', 'ar:'].includes(new URL(v).protocol); } catch { return false; }
}

// What a visitor is told for each known failure. Anything not listed gets a general sentence.
const MESSAGES = {
  bad_signature: 'That transaction signature is not valid',
  bad_address: 'That Bitcoin address is not valid',
  not_found: 'That transaction was not found',
  tx_failed: 'That transaction did not succeed',
  bad_memo: 'The memo on that transaction does not match the address you entered',
  no_transfer: 'No token transfer was found in that transaction',
  too_small: 'That amount is below the minimum',
  replay: 'That transaction was already used',
  BAD_SIGNATURE: 'That signature does not match the creator of the coin',
  BAD_ADDRESS: 'That Bitcoin address is not valid',
  BAD_COIN: 'That coin was not found',
  NOT_INSCRIBED: 'That coin has no Ordinal yet',
  ALREADY_CLAIMED: 'That Ordinal was already claimed',
  NOT_HELD: 'That Ordinal has already moved',
  INACTIVE: 'This opens once the coin is live',
  FEE_TOO_HIGH: 'Bitcoin fees are too high right now',
  INSUFFICIENT_FUNDS: 'There is not enough balance for that right now',
  FEE_OVER_CAP: 'Bitcoin fees are too high right now',
  AMOUNT_TOO_SMALL: 'That amount is below the minimum',
  DESK_INACTIVE: 'This opens once the coin is live',
  DESK_BAD_AMOUNT: 'That amount is not valid',
  DESK_BAD_SIDE: 'Choose buy or sell',
  DESK_BAD_USER: 'That wallet address is not valid',
  DESK_SELF: 'This wallet runs the desk. Connect a different wallet to swap',
  DESK_CAP: 'That is more than is available right now',
  DESK_TOO_SMALL: 'That amount is below the minimum',
  DESK_NO_QUOTE: 'That quote was not found',
  DESK_QUOTE_ID: 'That quote was not found',
  DESK_QUOTE_EXPIRED: 'That quote has expired, ask for a new one',
  DESK_QUOTE_USED: 'That quote was already used, ask for a new one',
  DESK_MISMATCH: 'That does not match the quote',
  DESK_NO_RESERVE: 'There is not enough balance for that right now',
  PRICE_UNAVAILABLE: 'The price is not available right now',
  PRICE_DISAGREE: 'The price is not available right now',
  PERP_INACTIVE: 'Perps open once the coin is live',
  PERP_BAD_USER: 'That wallet address is not valid',
  PERP_BAD_MARKET: 'Choose the BTC or SOL market',
  PERP_BAD_SIDE: 'Choose long or short',
  PERP_BAD_LEVERAGE: 'Leverage is 1x to 5x',
  PERP_TOO_SMALL: 'The smallest position is 5,000 sats of margin',
  PERP_CAP: 'That is more than the vault can take right now',
  PERP_SELF: 'This wallet runs the vault. Connect a different wallet',
  MINE_NOT_READY: 'Mining starts with the next Bitcoin block',
  MINE_BAD_USER: 'That wallet address is not valid',
  MINE_SELF: 'This wallet runs the desk. Mine with a different wallet',
  MINE_STALE: 'A new Bitcoin block arrived. Your miner picks up the new round',
  MINE_BITS: 'That difficulty is not allowed',
  MINE_NONCE: 'That share is not valid',
  MINE_DUP: 'That share was already counted',
  MINE_FULL: 'This wallet has sent enough shares this round',
  MINE_LOW: 'That share does not meet its difficulty',
  PERP_NO_BTC: 'Not enough BTC in this wallet for that margin. Get BTC on Swap first',
  PERP_NO_INTENT: 'That position was not found',
  PERP_EXPIRED: 'That quote has expired, open a new position',
  PERP_PENDING: 'That transaction is not confirmed yet, try again in a moment',
  PERP_NOT_FOUND: 'That position was not found',
  PERP_BAD_TX: 'That transaction does not match this position',
  PERP_USED: 'That transaction was already used',
  PERP_BAD_SIG: 'That signature does not match this position',
  PERP_CLOSED: 'This position is already closed',
  PERP_PRICE: 'Prices are not available right now',
};
const NOT_OPEN = 'This opens once the coin is live';
const UNAVAILABLE = new Set(['DESK_KEY', 'DESK_NO_RPC', 'PRICE_UNAVAILABLE', 'PRICE_DISAGREE', 'FEE_TOO_HIGH', 'FEE_OVER_CAP', 'INSUFFICIENT_FUNDS', 'DESK_NO_RESERVE', 'CONFIG', 'CORRUPT', 'PERP_PRICE']);

export function createApi({ config = {}, log = () => {}, storage = null, market = null, isActive, merkleCoin, lightClient, vault, sol, token, launcher, ordinals, desk, holders = null, perps = null, solvency = null, mining = null, health, web = null }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.set('json replacer', (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  app.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  app.use(express.json({ limit: '20kb' }));

  const reads = createRateLimiter({ windowMs: 60_000, max: Number(config.apiRateMax ?? 300) });
  const writes = createRateLimiter({ windowMs: 60_000, max: Number(config.apiWriteRateMax ?? 30) });
  const wallets = createRateLimiter({ windowMs: 60_000, max: Number(config.apiWalletWriteMax ?? 20) });
  // The site sits behind Cloudflare and Railway's proxy, so req.ip is a proxy address shared by many visitors.
  // Each visitor is keyed by Cloudflare's CF-Connecting-IP. That header can be forged by calling the Railway
  // domain directly, so every proxy address also has its own, much larger budget.
  const edges = createRateLimiter({ windowMs: 60_000, max: Number(config.apiEdgeRateMax ?? 6000) });
  const IPV = /^[0-9a-fA-F:.]{3,45}$/;
  const clientOf = (req) => { const h = String(req.headers['cf-connecting-ip'] || '').trim(); return IPV.test(h) ? h : (req.ip || 'unknown'); };
  const deny = (res, r) => { res.setHeader('Retry-After', String(r.retryAfterSec)); res.status(429).json({ error: 'Too many requests, slow down' }); };
  const limited = (limiter) => (req, res, next) => {
    const r = limiter.take(clientOf(req));
    if (r.ok) return next();
    deny(res, r);
  };
  app.use('/api', (req, res, next) => { const r = edges.take(req.ip || 'unknown'); if (r.ok) return next(); deny(res, r); });
  app.use('/api', limited(reads));
  // Writes are limited per visitor and per wallet named in the request.
  const write = (req, res, next) => limited(writes)(req, res, () => {
    const b = req.body || {};
    const who = [b.user, b.creator, req.params && req.params.pubkey].find((v) => typeof v === 'string' && v.length >= 32 && v.length <= 44);
    if (!who) return next();
    const r = wallets.take('w:' + who);
    if (r.ok) return next();
    deny(res, r);
  });

  const tipOf = () => (lightClient && typeof lightClient.tip === 'function' ? lightClient.tip() : null);
  const bad = (res, message) => res.status(400).json({ error: message });
  function fail(res, err, where) {
    const code = err && typeof err.code === 'string' ? err.code : null;
    // Trouble on our side or a passing condition is a 503, never blamed on the request.
    if (code && UNAVAILABLE.has(code)) {
      log(`${LOG_PREFIX}api ${where}: ${code} ${String((err && err.message) || '').slice(0, 200)}`);
      return res.status(503).json({ error: MESSAGES[code] || 'That could not be completed right now' });
    }
    if (code && code.startsWith('MKT_')) return res.status(code === 'MKT_PENDING' ? 409 : 400).json({ error: String(err.message || 'That request is not valid') });
    if (code && MESSAGES[code]) return res.status(400).json({ error: MESSAGES[code] });
    if (code && /^(DESK_|PERP_|BAD_|bad_)/.test(code)) return res.status(400).json({ error: 'That request is not valid' });
    log(`${LOG_PREFIX}api ${where}: ${String((err && err.message) || err).slice(0, 300)}`);
    return res.status(503).json({ error: 'That could not be completed right now' });
  }
  const route = (where, fn) => async (req, res) => { try { await fn(req, res); } catch (err) { fail(res, err, where); } };
  // A part that is not there yet (no dev wallet) or a closed gate both read as "not open".
  const open = async (res, part) => {
    if (!part || !(await isActive())) { res.status(409).json({ error: NOT_OPEN }); return false; }
    return true;
  };

  app.get('/api/health', route('health', async (_req, res) => { res.json(await health()); }));

  // The project's own coin, once its CA is on the site.
  app.get('/api/coin', route('coin', async (_req, res) => {
    const live = await merkleCoin.liveCoin();
    if (!live) return res.json({});
    res.json({ ca: live.ca, ticker: live.ticker, buyUrl: 'https://raydium.io/launchpad/token/?mint=' + live.ca });
  }));

  app.get('/api/state', route('state', async (_req, res) => {
    const out = { active: await isActive() };
    const tip = tipOf();
    if (tip) out.bitcoin = tip;
    const r = await vault.reserves();
    out.reserves = { sats: r.sats, creditedSats: r.creditedSats, paidOutSats: r.paidOutSats, ...(r.returnedSats ? { returnedSats: r.returnedSats } : {}) };
    if (token) {
      const mint = token.mint();
      if (mint) { out.token = { mint, redeemAddress: token.redeemAddress() }; Object.assign(out.token, await token.invariant()); }
    }
    if (desk) out.desk = await desk.status();
    res.json(out);
  }));

  app.get('/api/btc/tip', route('btc tip', async (_req, res) => { res.json(tipOf() || {}); }));

  app.get('/api/btc/proof/:txid', route('btc proof', async (req, res) => {
    const txid = String(req.params.txid || '').toLowerCase();
    if (!HEX64.test(txid)) return bad(res, 'That transaction id is not valid');
    const proof = await lightClient.proofFor(txid);
    if (!proof || !proof.ok) return res.status(404).json({ error: 'There is no proof for that transaction yet' });
    res.json(proof);
  }));

  app.get('/api/reserves', route('reserves', async (_req, res) => {
    const r = await vault.reserves();
    const out = { address: await vault.reserveAddress(), sats: r.sats, creditedSats: r.creditedSats, paidOutSats: r.paidOutSats, ...(r.returnedSats ? { returnedSats: r.returnedSats } : {}), utxos: r.utxos || [] };
    if (r.reorgedSats && BigInt(r.reorgedSats) > 0n) out.reorgedSats = r.reorgedSats;
    if (Array.isArray(r.reorgs) && r.reorgs.length) out.reorgs = r.reorgs;
    if (typeof vault.multisigLive === 'function' && vault.multisigLive()) {
      const m = await vault.msigStatus();
      out.multisig = { threshold: '2 of 3', descriptor: m.descriptor, pubkeys: m.pubkeys, recoveryAfterBlocks: 12960 };
    }
    res.json(out);
  }));

  // Proof of liabilities: every BTC token balance in a Merkle sum tree, checked against the vault.
  const PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const snapNo = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 && n < 1e7 ? n : null; };
  app.get('/api/reserves/proof', route('reserves proof', async (_req, res) => {
    res.json(solvency ? await solvency.status() : {});
  }));
  app.get('/api/reserves/proof/history', route('reserves history', async (req, res) => {
    res.json({ snapshots: solvency ? await solvency.history({ limit: req.query.limit }) : [] });
  }));
  app.get('/api/reserves/snapshots/:k', route('reserves snapshot', async (req, res) => {
    const k = snapNo(req.params.k);
    if (!k) return bad(res, 'That snapshot number is not valid');
    const out = solvency ? await solvency.leaves(k) : null;
    if (!out) return res.status(404).json({ error: 'There is no snapshot with that number' });
    res.json(out);
  }));
  app.get('/api/reserves/proof/:owner', route('reserves proof', async (req, res) => {
    const owner = String(req.params.owner || '');
    if (!PUBKEY.test(owner)) return bad(res, 'That wallet address is not valid');
    const k = req.query.k == null ? null : snapNo(req.query.k);
    if (req.query.k != null && !k) return bad(res, 'That snapshot number is not valid');
    const out = solvency ? await solvency.proof(owner, k) : null;
    if (!out) return res.status(404).json({ error: 'There is no snapshot yet' });
    if (!out.proof) return res.status(404).json({ error: 'That wallet held no BTC at this snapshot', snapshot: out.snapshot });
    res.json(out);
  }));

  // Browser mining
  app.get('/api/mine/job', route('mine job', async (_req, res) => {
    const j = mining ? mining.job() : null;
    if (!j) return res.status(503).json({ error: 'Mining starts with the next Bitcoin block' });
    res.json(j);
  }));
  app.post('/api/mine/share', write, route('mine share', async (req, res) => {
    if (!mining) return res.status(503).json({ error: 'Mining starts with the next Bitcoin block' });
    const b = req.body || {};
    try { res.json(await mining.submit({ user: String(b.user || ''), height: b.height, nonce: String(b.nonce ?? ''), bits: b.bits })); }
    catch (e) {
      if (e && e.code === 'MINE_STALE') return res.status(409).json({ error: MESSAGES.MINE_STALE, code: e.code });
      if (e && typeof e.code === 'string' && e.code.startsWith('MINE_')) return res.status(400).json({ error: MESSAGES[e.code] || 'That share is not valid', code: e.code });
      throw e;
    }
  }));
  app.get('/api/mine/round', route('mine round', async (req, res) => {
    const w = typeof req.query.wallet === 'string' && PUBKEY.test(req.query.wallet) ? req.query.wallet : null;
    res.json(mining ? await mining.round(w) : {});
  }));
  app.get('/api/mine/rounds', route('mine rounds', async (req, res) => {
    res.json({ rounds: mining ? await mining.rounds({ limit: req.query.limit }) : [] });
  }));
  app.get('/api/mine/stats', route('mine stats', async (_req, res) => { res.json(mining ? await mining.stats() : {}); }));
  app.get('/api/mine/wallet/:owner', route('mine wallet', async (req, res) => {
    if (!PUBKEY.test(String(req.params.owner || ''))) return bad(res, 'That wallet address is not valid');
    res.json(mining ? await mining.walletStats(req.params.owner) : {});
  }));
  app.get('/api/mine/proof/:height/:owner', route('mine proof', async (req, res) => {
    const h = Number(req.params.height);
    if (!Number.isInteger(h) || h < 0 || !PUBKEY.test(String(req.params.owner || ''))) return bad(res, 'That round or wallet is not valid');
    const out = mining ? await mining.proof(h, req.params.owner) : null;
    if (!out) return res.status(404).json({ error: 'There is no closed round at that height' });
    if (!out.proof) return res.status(404).json({ error: 'That wallet earned nothing in this round', round: out.round });
    res.json(out);
  }));

  app.get('/api/deposit/:pubkey', write, route('deposit', async (req, res) => {
    if (!isPubkey(req.params.pubkey)) return bad(res, 'That wallet address is not valid');
    if (!(await open(res, token))) return;
    const d = await vault.depositAddress(req.params.pubkey);
    res.json({ address: d.address, confirmations: Number(config.depositConfirmations ?? 2) });
  }));

  // feature requests and reports from /feedback, stored insert only
  const feedbacks = createRateLimiter({ windowMs: 3_600_000, max: Number(config.feedbackRateMax ?? 5) });
  app.post('/api/feedback', limited(feedbacks), route('feedback', async (req, res) => {
    if (!storage) return res.status(503).json({ error: 'Not available right now' });
    const b = req.body || {};
    const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max);
    const kind = ['feature', 'bug', 'idea'].includes(b.kind) ? b.kind : 'feature';
    const title = clean(b.title, 120), text = clean(b.text, 2000), who = clean(b.who, 64);
    if (title.length < 3 || text.length < 10) return res.status(400).json({ error: 'Add a title and a few words of detail' });
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    await storage.kvSet('feedback', id, { id, kind, title, text, who, at: Date.now() });
    log(`[feedback] ${kind}: ${title}`);
    res.json({ ok: true, id });
  }));

  app.post('/api/redeem', write, route('redeem', async (req, res) => {
    const { signature, btcAddress } = req.body || {};
    if (!isSignature(signature)) return bad(res, MESSAGES.bad_signature);
    if (typeof btcAddress !== 'string' || !isBtcAddress(btcAddress)) return bad(res, MESSAGES.bad_address);
    if (!(await open(res, token))) return;
    res.json(await token.redeem({ signature, btcAddress }));
  }));

  app.post('/api/redeem/cbbtc', write, route('redeem cbbtc', async (req, res) => {
    const { signature, recipient } = req.body || {};
    if (!isSignature(signature)) return bad(res, MESSAGES.bad_signature);
    if (typeof recipient !== 'string' || !isPubkey(recipient)) return bad(res, 'That Solana wallet is not valid');
    if (!(await open(res, token))) return;
    res.json(await token.redeemCbbtc({ signature, recipient }));
  }));

  app.get('/api/coins', route('coins', async (req, res) => {
    if (!launcher) return res.json({ coins: [] });
    const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    res.json({ coins: await launcher.coins({ limit }) });
  }));

  app.get('/api/coins/:mint', route('coin', async (req, res) => {
    if (!isPubkey(req.params.mint)) return bad(res, 'That coin address is not valid');
    const coin = launcher ? await launcher.coin(req.params.mint) : null;
    if (!coin) return res.status(404).json({ error: MESSAGES.BAD_COIN });
    res.json(coin);
  }));

  app.post('/api/launch/build', write, route('launch build', async (req, res) => {
    const { creator, name, symbol, uri } = req.body || {};
    if (!isPubkey(creator)) return bad(res, 'That wallet address is not valid');
    if (typeof name !== 'string' || name.trim().length < 1 || name.length > 32) return bad(res, 'The name must be 1 to 32 characters');
    if (typeof symbol !== 'string' || !/^[A-Za-z0-9]{1,10}$/.test(symbol)) return bad(res, 'The ticker must be 1 to 10 letters or numbers');
    if (!isDetailsLink(uri)) return bad(res, 'The details link must be an https, ipfs or ar address of at most 200 characters');
    if (!(await open(res, launcher))) return;
    res.json(await launcher.buildLaunchTx({ creator, name: name.trim(), symbol, uri }));
  }));

  app.post('/api/launch/confirm', write, route('launch confirm', async (req, res) => {
    const { mint, signature } = req.body || {};
    if (!isPubkey(mint)) return bad(res, 'That coin address is not valid');
    if (!isSignature(signature)) return bad(res, MESSAGES.bad_signature);
    if (!(await open(res, launcher))) return;
    res.json(await launcher.confirmLaunch({ mint, signature }));
  }));

  app.post('/api/trade/build', write, route('trade build', async (req, res) => {
    const { mint, side, user, slippageBps } = req.body || {};
    const amount = amountOf((req.body || {}).amount);
    if (!isPubkey(mint)) return bad(res, 'That coin address is not valid');
    if (!isPubkey(user)) return bad(res, 'That wallet address is not valid');
    if (side !== 'buy' && side !== 'sell') return bad(res, MESSAGES.DESK_BAD_SIDE);
    if (amount === null) return bad(res, MESSAGES.DESK_BAD_AMOUNT);
    const slip = slippageBps === undefined ? 100 : Number(slippageBps);
    if (!Number.isInteger(slip) || slip < 0 || slip > 5000) return bad(res, 'That slippage is not valid');
    if (!(await open(res, launcher))) return;
    const quote = await launcher.quote({ mint, side, amount });
    const built = await launcher.buildTradeTx({ mint, side, amount, user, slippageBps: slip });
    res.json({ quote, ...built });
  }));

  app.get('/api/desk/quote', route('desk quote', async (req, res) => {
    const { side } = req.query;
    if (side !== 'buy' && side !== 'sell') return bad(res, MESSAGES.DESK_BAD_SIDE);
    const solLamports = req.query.solLamports === undefined ? undefined : amountOf(String(req.query.solLamports));
    const sats = req.query.sats === undefined ? undefined : amountOf(String(req.query.sats));
    if ((solLamports === undefined) === (sats === undefined) || solLamports === null || sats === null) return bad(res, 'Give one amount, in lamports or in sats');
    if (!(await open(res, desk))) return;
    res.json(await desk.quote(solLamports !== undefined ? { side, solLamports } : { side, sats }));
  }));

  app.post('/api/desk/build', write, route('desk build', async (req, res) => {
    const { user, side, quoteId } = req.body || {};
    const amount = amountOf((req.body || {}).amount);
    if (!isPubkey(user)) return bad(res, MESSAGES.DESK_BAD_USER);
    if (side !== 'buy' && side !== 'sell') return bad(res, MESSAGES.DESK_BAD_SIDE);
    if (amount === null) return bad(res, MESSAGES.DESK_BAD_AMOUNT);
    if (typeof quoteId !== 'string' || quoteId.length < 4 || quoteId.length > 80) return bad(res, MESSAGES.DESK_NO_QUOTE);
    if (!(await open(res, desk))) return;
    res.json(await desk.buildSwapTx({ user, side, amount, quoteId }));
  }));

  app.get('/api/balance/:owner', route('balance', async (req, res) => {
    const owner = req.params.owner, coin = String(req.query.mint || '');
    if (!isPubkey(owner)) return bad(res, MESSAGES.DESK_BAD_USER);
    if (coin && !isPubkey(coin)) return bad(res, 'That coin address is not valid');
    if (!sol || !sol.connection) return res.json({ owner, lamports: '0', btcSats: '0', coin: '0' });
    const web3 = await import('@solana/web3.js');
    const pk = new web3.PublicKey(owner);
    const tok = async (m) => {
      if (!m) return '0';
      const r = await sol.connection.getParsedTokenAccountsByOwner(pk, { mint: new web3.PublicKey(m) }, 'confirmed');
      return r.value.reduce((a, x) => a + BigInt(x.account.data.parsed.info.tokenAmount.amount), 0n).toString();
    };
    let btcMint = null;
    try { const m = await token.ensureMint(); btcMint = m.mint || m; } catch { /* not minted yet */ }
    const [lamports, btcSats, coinAmt] = await Promise.all([sol.connection.getBalance(pk, 'confirmed'), tok(btcMint), tok(coin)]);
    res.set('Cache-Control', 'no-store').json({ owner, lamports: String(lamports), btcSats, coin: coinAmt });
  }));

  app.get('/api/holders', route('holders', async (req, res) => {
    if (!holders) return res.json({ paidSats: '0', holdersPaid: 0, rounds: 0 });
    res.json(await holders.status());
  }));
  app.get('/api/holders/:owner', route('holders', async (req, res) => {
    if (!holders) return res.json({ owner: req.params.owner, paidSats: '0', payments: [] });
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(req.params.owner)) return res.status(400).json({ error: 'not a Solana address' });
    res.json(await holders.paidTo(req.params.owner));
  }));

  // Perps: margin in the BTC token, markets BTC and SOL.
  const perpId = (v) => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
  app.get('/api/perps/markets', route('perps markets', async (_req, res) => {
    if (!perps) return res.status(409).json({ error: NOT_OPEN });
    res.json(await perps.markets());
  }));
  app.post('/api/perps/open', write, route('perps open', async (req, res) => {
    const { user, market, side, leverage } = req.body || {};
    const marginSats = amountOf((req.body || {}).marginSats);
    if (!isPubkey(user)) return bad(res, MESSAGES.PERP_BAD_USER);
    if (market !== 'BTC' && market !== 'SOL') return bad(res, MESSAGES.PERP_BAD_MARKET);
    if (side !== 'long' && side !== 'short') return bad(res, MESSAGES.PERP_BAD_SIDE);
    if (!Number.isInteger(Number(leverage))) return bad(res, MESSAGES.PERP_BAD_LEVERAGE);
    if (marginSats === null) return bad(res, MESSAGES.PERP_TOO_SMALL);
    if (!(await open(res, perps))) return;
    res.json(await perps.open({ user, market, side, marginSats, leverage: Number(leverage) }));
  }));
  app.post('/api/perps/confirm', write, route('perps confirm', async (req, res) => {
    const { id, signature } = req.body || {};
    if (!perpId(id)) return bad(res, MESSAGES.PERP_NO_INTENT);
    if (!isSignature(signature)) return bad(res, MESSAGES.bad_signature);
    if (!(await open(res, perps))) return;
    res.json(await perps.confirm({ id, signature }));
  }));
  app.get('/api/perps/positions/:owner', route('perps positions', async (req, res) => {
    if (!isPubkey(req.params.owner)) return bad(res, MESSAGES.PERP_BAD_USER);
    if (!perps) return res.json({ owner: req.params.owner, positions: [] });
    res.json(await perps.positions(req.params.owner));
  }));
  app.post('/api/perps/close', write, route('perps close', async (req, res) => {
    const { id, signature } = req.body || {};
    if (!perpId(id)) return bad(res, MESSAGES.PERP_NOT_FOUND);
    const okSig = (typeof signature === 'string' && signature.length >= 64 && signature.length <= 200) || (Array.isArray(signature) && signature.length === 64);
    if (!okSig) return bad(res, MESSAGES.PERP_BAD_SIG);
    if (!(await open(res, perps))) return;
    res.json(await perps.close({ id, signature }));
  }));

  app.get('/api/ordinals/:mint', route('ordinal', async (req, res) => {
    if (!isPubkey(req.params.mint)) return bad(res, 'That coin address is not valid');
    const o = ordinals ? await ordinals.forCoin(req.params.mint) : null;
    if (!o) return res.status(404).json({ error: MESSAGES.NOT_INSCRIBED });
    res.json(o);
  }));

  app.post('/api/ordinals/claim', write, route('ordinal claim', async (req, res) => {
    const { mint, btcAddress, signature } = req.body || {};
    if (!isPubkey(mint)) return bad(res, 'That coin address is not valid');
    if (typeof btcAddress !== 'string' || !isBtcAddress(btcAddress)) return bad(res, MESSAGES.BAD_ADDRESS);
    if (typeof signature !== 'string' || signature.length < 64 || signature.length > 200) return bad(res, MESSAGES.BAD_SIGNATURE);
    if (!(await open(res, ordinals))) return;
    if (market && (await market.blocksClaim(mint))) return bad(res, 'This card is on the market. Take it off the market first');
    res.json(await ordinals.claimOrdinal({ mint, btcAddress, signature }));
  }));

  // ---- Ordinals market ----
  const mkt = createRateLimiter({ windowMs: 60_000, max: 30 });
  app.get('/api/market', route('market', async (_req, res) => {
    if (!market) return res.json({ listings: [] });
    res.json({ listings: await market.listings() });
  }));
  app.post('/api/market/list', write, limited(mkt), route('market list', async (req, res) => {
    if (!market) return res.status(503).json({ error: 'Not available right now' });
    const { mint, priceSats, signature } = req.body || {};
    if (!isPubkey(mint)) return bad(res, 'That coin address is not valid');
    res.json(await market.list({ mint, priceSats: String(priceSats ?? ''), signature: String(signature || '') }));
  }));
  app.post('/api/market/build', write, limited(mkt), route('market build', async (req, res) => {
    if (!market) return res.status(503).json({ error: 'Not available right now' });
    const { mint, buyer, btcAddress } = req.body || {};
    if (!isPubkey(mint)) return bad(res, 'That coin address is not valid');
    res.json(await market.build({ mint, buyer, btcAddress }));
  }));
  app.post('/api/market/buy', write, limited(mkt), route('market buy', async (req, res) => {
    if (!market) return res.status(503).json({ error: 'Not available right now' });
    const { mint, signature } = req.body || {};
    if (!isPubkey(mint)) return bad(res, 'That coin address is not valid');
    res.json(await market.confirm({ mint, signature }));
  }));

  // The site's pages, served at clean URLs, before the API's own 404.
  if (web) app.use(web);
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  // Bad JSON bodies and anything express itself throws.
  app.use((err, _req, res, _next) => {
    if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large')) return res.status(400).json({ error: 'That request is not valid' });
    fail(res, err, 'request');
  });
  void sol;
  return app;
}
