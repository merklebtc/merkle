// Launcher: coins on a Meteora Dynamic Bonding Curve whose quote is the BTC token (8 decimals, 1 unit = 1 sat).
// Venue proof (mainnet simulations): VENUE.md. Contract: SPEC.md section D.
//
// Fees: the config charges config.launchFeeBps (default 200 = 2%) on every trade, in the quote.
// On chain the whole partner side goes to the app wallet (fee claimer); Meteora keeps 20% of the
// trading fee as its protocol fee. The app splits what it claims: config.launchCreatorShareBps
// (default 5000 = 50%) is the creator share (paid later in native BTC to the Ordinal holder), the rest
// is the platform share.
import bs58 from 'bs58';
import { Keypair, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import * as V from './dbc.js';

const NS_VENUE = 'launch:venue';
const NS_PENDING = 'launch:pending';
const NS_COIN = 'launch:coin';
const NS_CLAIM = 'launch:claim';
const CONFIG_KEY_LABEL = 'launch-config';

const big = (x) => (x == null ? 0n : BigInt(x.toString()));
const s = (x) => x.toString();

export function splitFees(claimed, creatorShareBps) {
  const c = big(claimed);
  const bps = BigInt(creatorShareBps);
  if (c < 0n || bps < 0n || bps > 10000n) throw new Error('launch: bad fee split input');
  const creator = (c * bps) / 10000n;
  return { creatorSats: creator, platformSats: c - creator };
}

// Live pool numbers from a normalized pool + config.
export function poolView(pool, config) {
  const reserve = big(pool.quoteReserve);
  const threshold = big(config.migrationQuoteThreshold);
  const micro = V.microSatsPerCoin(pool.sqrtPrice);
  const graduated = Number(pool.isMigrated) !== 0 || (threshold > 0n && reserve >= threshold);
  const progressBps = threshold > 0n ? (reserve >= threshold ? 10000n : (reserve * 10000n) / threshold) : 0n;
  return {
    priceMicroSats: micro, // sats per whole coin, times 10^6
    priceSats: fmtMicro(micro),
    marketCapSats: (micro * V.TOTAL_SUPPLY) / 1_000_000n,
    reserveSats: reserve,
    thresholdSats: threshold,
    progressBps,
    progress: Number(progressBps) / 10000,
    graduated,
  };
}

function fmtMicro(m) {
  const whole = m / 1_000_000n, frac = (m % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function normPool(p) {
  const st = p.poolState ?? p;
  return {
    config: st.config.toBase58(), creator: st.creator.toBase58(), baseMint: st.baseMint.toBase58(),
    quoteReserve: big(st.quoteReserve), baseReserve: big(st.baseReserve), sqrtPrice: big(st.sqrtPrice),
    isMigrated: Number(st.isMigrated), partnerQuoteFee: big(st.partnerQuoteFee), partnerBaseFee: big(st.partnerBaseFee),
    raw: p,
  };
}

// Default chain reader on a web3.js Connection. Tests inject their own with the same shape.
// Transactions are read through the Solana adapter (sol.getParsedTx: raw jsonParsed getTransaction with
// maxSupportedTransactionVersion 1), never web3's getTransaction/getParsedTransaction, which refuse version 1.
export function connectionChain(connection, sol) {
  if (!sol || typeof sol.getParsedTx !== 'function') throw new Error('launch: connectionChain needs the Solana adapter');
  const program = V.dbcProgram(connection);
  return {
    program,
    async exists(addr) { return !!(await connection.getAccountInfo(new PublicKey(addr), 'confirmed')); },
    async config(addr) {
      const ai = await connection.getAccountInfo(new PublicKey(addr), 'confirmed');
      return ai ? V.decodeConfig(program, ai.data) : null;
    },
    async pool(addr) {
      const ai = await connection.getAccountInfo(new PublicKey(addr), 'confirmed');
      if (!ai) return null;
      let p;
      try { p = program.coder.accounts.decode('virtualPool', ai.data); } catch { p = program.coder.accounts.decode('VirtualPool', ai.data); }
      return normPool(p);
    },
    async tx(signature) {
      const t = await sol.getParsedTx(signature);
      if (!t) return null;
      return { err: t.err ?? null, slot: t.slot, blockTime: t.blockTime ?? null, signers: t.signers };
    },
    async blockhash() { return (await connection.getLatestBlockhash('confirmed')).blockhash; },
    async nowSec() { const sl = await connection.getSlot('confirmed'); return (await connection.getBlockTime(sl)) ?? Math.floor(Date.now() / 1000); },
  };
}

export function createLauncher({ sol, storage, config = {}, log = () => {}, token, isActive = async () => false, now = Date.now, chain: chainIn = null } = {}) {
  if (!sol || !storage || !token) throw new Error('launch: sol, storage and token are required');
  const opts = {
    feeBps: Number(config.launchFeeBps ?? 200),
    creatorShareBps: Number(config.launchCreatorShareBps ?? 5000),
    initialMarketCapSats: big(config.launchInitialMcapSats ?? V.CURVE_DEFAULTS.initialMarketCapSats),
    migrationMarketCapSats: big(config.launchMigrationMcapSats ?? V.CURVE_DEFAULTS.migrationMarketCapSats),
    minClaimSats: big(config.launchMinClaimSats ?? 1000),
  };
  if (opts.feeBps < 25 || opts.feeBps > 9900) throw new Error('launch: launchFeeBps must be 25..9900');
  if (opts.creatorShareBps < 0 || opts.creatorShareBps > 10000) throw new Error('launch: launchCreatorShareBps must be 0..10000');

  let chain = chainIn;
  const locks = new Map();
  const say = (m) => { try { log(`launch: ${m}`); } catch {} };
  let lastError = null;

  async function getChain() {
    if (chain) return chain;
    if (typeof sol.ready === 'function') await sol.ready();
    const conn = sol.connection;
    if (!conn) throw new Error('launch: the Solana adapter has no connection');
    chain = connectionChain(conn, sol);
    return chain;
  }
  async function program() { return (await getChain()).program; }

  async function withLock(key, fn) {
    while (locks.has(key)) await locks.get(key).catch(() => {});
    const p = (async () => fn())();
    locks.set(key, p);
    try { return await p; } finally { locks.delete(key); }
  }

  async function keypairFor(label) {
    const saved = await storage.getKey(label);
    if (saved) {
      const kp = Keypair.fromSecretKey(bs58.decode(saved.secret));
      if (kp.publicKey.toBase58() !== saved.publicKey) throw new Error(`launch: saved key ${label} reads back wrong`);
      return kp;
    }
    const kp = Keypair.generate();
    await storage.backupKey({ label, publicKey: kp.publicKey.toBase58(), secret: bs58.encode(kp.secretKey) });
    const back = await storage.getKey(label);
    if (!back || back.publicKey !== kp.publicKey.toBase58() || back.secret !== bs58.encode(kp.secretKey)) {
      throw new Error(`launch: key ${label} did not read back`);
    }
    return kp;
  }

  function curve() {
    return V.curveParams({ feeBps: opts.feeBps, initialMarketCapSats: opts.initialMarketCapSats, migrationMarketCapSats: opts.migrationMarketCapSats });
  }

  async function venue() {
    const v = await storage.kvGet(NS_VENUE, 'config');
    return v?.state === 'done' ? v : null;
  }
  async function needVenue() {
    const v = await venue();
    if (!v) throw new Error('launch: venue not ready');
    return v;
  }

  async function ensureVenue() {
    return withLock('venue', async () => {
      const done = await venue();
      if (done) return { configAddress: done.configAddress };
      const { mint: quoteMint } = await token.ensureMint();
      const kp = await keypairFor(CONFIG_KEY_LABEL);
      const configAddress = kp.publicKey.toBase58();
      const c = await getChain();
      const params = curve();
      const rec = {
        configAddress, quoteMint, feeClaimer: sol.address(),
        feeBps: opts.feeBps, creatorShareBps: opts.creatorShareBps,
        initialMarketCapSats: s(opts.initialMarketCapSats), migrationMarketCapSats: s(opts.migrationMarketCapSats),
        migrationQuoteThresholdSats: s(params.migrationQuoteThreshold),
      };
      if (!(await c.exists(configAddress))) {
        if (!(await isActive())) throw new Error('launch: inactive, venue not created');
        await storage.kvSet(NS_VENUE, 'intent', { ...rec, time: now() });
        const ix = await V.ixCreateConfig(await program(), { config: kp.publicKey, feeClaimer: sol.address(), quoteMint, payer: sol.address(), params });
        const r = await sol.sendAndConfirm([ix], [kp], { memo: 'launch:config' });
        rec.signature = r.signature;
        say(`venue config ${configAddress} quote ${quoteMint}`);
      }
      const onChain = await c.config(configAddress);
      if (!onChain) throw new Error('launch: config not found on chain after create');
      const q = onChain.quoteMint?.toBase58?.() ?? String(onChain.quoteMint);
      if (q !== quoteMint) throw new Error('launch: config quote mint does not match the BTC token');
      await storage.kvSet(NS_VENUE, 'config', { ...rec, state: 'done', time: now() });
      return { configAddress };
    });
  }

  function checkText(name, symbol, uri) {
    if (typeof name !== 'string' || !name.trim() || name.length > 32) throw new Error('launch: name must be 1..32 characters');
    if (typeof symbol !== 'string' || !/^[A-Za-z0-9$]{1,10}$/.test(symbol)) throw new Error('launch: symbol must be 1..10 letters or digits');
    if (typeof uri !== 'string' || !/^(https:\/\/|ipfs:\/\/|ar:\/\/)/.test(uri) || uri.length > 200) throw new Error('launch: uri must be an https, ipfs or ar link up to 200 characters');
  }

  async function buildLaunchTx({ creator, name, symbol, uri } = {}) {
    const v = await needVenue();
    const creatorPk = new PublicKey(creator);
    checkText(name, symbol, uri);
    const kp = Keypair.generate();
    const mint = kp.publicKey.toBase58();
    // Coin mint key: saved insert only and read back before it signs anything.
    await storage.backupKey({ label: `coin:${mint}`, publicKey: mint, secret: bs58.encode(kp.secretKey) });
    const back = await storage.getKey(`coin:${mint}`);
    if (!back || back.secret !== bs58.encode(kp.secretKey)) throw new Error('launch: coin key did not read back');
    const a = V.addresses({ config: v.configAddress, quoteMint: v.quoteMint, baseMint: mint });
    const ix = await V.ixCreatePool(await program(), {
      config: v.configAddress, quoteMint: v.quoteMint, baseMint: mint, creator: creatorPk, payer: creatorPk, name: name.trim(), symbol, uri,
    });
    const c = await getChain();
    const msg = new TransactionMessage({ payerKey: creatorPk, recentBlockhash: await c.blockhash(), instructions: [ix] }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    tx.sign([kp]);
    await storage.kvSet(NS_PENDING, mint, { mint, pool: a.pool.toBase58(), name: name.trim(), symbol, uri, creator: creatorPk.toBase58(), config: v.configAddress, time: now() });
    return { tx: Buffer.from(tx.serialize()).toString('base64'), mint, pool: a.pool.toBase58() };
  }

  async function confirmLaunch({ mint, signature } = {}) {
    if (!mint || !signature) throw new Error('launch: mint and signature are required');
    return withLock('coin:' + mint, async () => {
      const existing = await storage.kvGet(NS_COIN, mint);
      if (existing) return existing;
      const pending = await storage.kvGet(NS_PENDING, mint);
      if (!pending) throw new Error('launch: unknown mint');
      const c = await getChain();
      const t = await c.tx(signature);
      if (!t) throw new Error('launch: transaction not found');
      if (t.err) throw new Error('launch: transaction failed');
      const p = await c.pool(pending.pool);
      if (!p) throw new Error('launch: pool not found on chain');
      if (p.baseMint !== mint || p.config !== pending.config || p.creator !== pending.creator) throw new Error('launch: pool does not match this launch');
      const rec = {
        mint, pool: pending.pool, name: pending.name, symbol: pending.symbol, uri: pending.uri, creator: pending.creator,
        config: pending.config, signature, slot: t.slot, time: t.blockTime ? t.blockTime * 1000 : now(),
      };
      await storage.kvSet(NS_COIN, mint, rec);
      say(`coin ${pending.symbol} ${mint}`);
      return rec;
    });
  }

  async function coins({ limit = 50 } = {}) {
    const rows = await storage.kvList(NS_COIN, { limit: Math.min(Math.max(1, Number(limit) || 50), 500), desc: true });
    return rows.map((r) => r.value);
  }

  async function poolAndConfig(rec) {
    const c = await getChain();
    const [p, cfg] = await Promise.all([c.pool(rec.pool), c.config(rec.config)]);
    if (!p || !cfg) throw new Error('launch: pool state unavailable');
    return { p, cfg };
  }

  // the pool's token vaults, for reading trades from the chain
  async function poolVaults(pool) {
    const p = await (await getChain()).pool(pool);
    const st = p && p.raw ? (p.raw.poolState ?? p.raw) : null;
    if (!st) return { baseVault: null, quoteVault: null };
    return { baseVault: st.baseVault.toBase58(), quoteVault: st.quoteVault.toBase58() };
  }

  async function coin(mint) {
    const rec = await storage.kvGet(NS_COIN, mint);
    if (!rec) return null;
    const { p, cfg } = await poolAndConfig(rec);
    return { ...rec, ...poolView(p, cfg) };
  }

  async function quote({ mint, side, amount, slippageBps = 100 } = {}) {
    if (side !== 'buy' && side !== 'sell') throw new Error('launch: side must be buy or sell');
    const amt = big(amount);
    if (amt <= 0n) throw new Error('launch: amount must be positive');
    const rec = await storage.kvGet(NS_COIN, mint);
    if (!rec) throw new Error('launch: unknown coin');
    const { p, cfg } = await poolAndConfig(rec);
    if (poolView(p, cfg).graduated) throw new Error('launch: coin has graduated');
    const nowSec = await (await getChain()).nowSec();
    const q = V.quoteSwap({ pool: p.raw, config: cfg, side, amountIn: amt, nowSec, slippageBps: Number(slippageBps) });
    return { mint, side, amountIn: q.amountIn, amountOut: q.amountOut, minOut: q.minOut, feeSats: q.tradingFee, inUnit: side === 'buy' ? 'sats' : 'coin', outUnit: side === 'buy' ? 'coin' : 'sats' };
  }

  async function buildTradeTx({ mint, side, amount, user, slippageBps = 100 } = {}) {
    const userPk = new PublicKey(user);
    const q = await quote({ mint, side, amount, slippageBps });
    const rec = await storage.kvGet(NS_COIN, mint);
    const ixs = await V.ixSwap(await program(), {
      config: rec.config, quoteMint: (await needVenue()).quoteMint, baseMint: mint, owner: userPk, payer: userPk, side, amountIn: q.amountIn, minOut: q.minOut,
    });
    const msg = new TransactionMessage({ payerKey: userPk, recentBlockhash: await (await getChain()).blockhash(), instructions: ixs }).compileToV0Message();
    return { tx: Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64'), quote: q };
  }

  // Claims the app's (partner) quote fees for one coin and splits them. Intent first, memo idempotent.
  async function claimFees(mint) {
    return withLock('claim:' + mint, async () => {
      const rec = await storage.kvGet(NS_COIN, mint);
      if (!rec) throw new Error('launch: unknown coin');
      const done = await storage.kvList(NS_CLAIM, { prefix: mint + ':', limit: 10000 });
      const intents = done.filter((r) => r.value.state === 'intent');
      const finals = new Set(done.filter((r) => r.value.state === 'done').map((r) => r.value.seq));
      const open = intents.find((r) => !finals.has(r.value.seq));
      if (!(await isActive())) return { creatorSats: 0n, platformSats: 0n, skipped: 'inactive' };
      let seq, amount;
      if (open) {
        ({ seq, amount } = open.value);
        amount = big(amount);
      } else {
        const { p } = await poolAndConfig(rec);
        amount = p.partnerQuoteFee;
        if (amount < opts.minClaimSats) return { creatorSats: 0n, platformSats: 0n };
        seq = intents.length + 1;
        await storage.kvSet(NS_CLAIM, `${mint}:${String(seq).padStart(6, '0')}:i`, { mint, seq, amount: s(amount), state: 'intent', time: now() });
      }
      const v = await needVenue();
      // maxQuote = the amount recorded in the intent, so the claimed amount is exactly what is recorded.
      const ixs = await V.ixClaimPartnerFees(await program(), { config: rec.config, quoteMint: v.quoteMint, baseMint: mint, feeClaimer: sol.address(), payer: sol.address(), maxBase: 0n, maxQuote: amount });
      const r = await sol.sendAndConfirm(ixs, [], { memo: `launch:claim:${mint}:${seq}` });
      const split = splitFees(amount, opts.creatorShareBps);
      await storage.kvSet(NS_CLAIM, `${mint}:${String(seq).padStart(6, '0')}:d`, { mint, seq, amount: s(amount), creatorSats: s(split.creatorSats), platformSats: s(split.platformSats), signature: r.signature, state: 'done', time: now() });
      return { ...split, signature: r.signature };
    });
  }

  // Totals of every finished claim for a coin (for the Ordinal accrual).
  async function feeTotals(mint) {
    const rows = await storage.kvList(NS_CLAIM, { prefix: mint + ':', limit: 10000 });
    let creatorSats = 0n, platformSats = 0n, claims = 0;
    for (const r of rows) if (r.value.state === 'done') { creatorSats += big(r.value.creatorSats); platformSats += big(r.value.platformSats); claims++; }
    return { creatorSats, platformSats, claims };
  }

  async function tick() {
    try {
      if (!(await isActive())) return { skipped: 'inactive' };
      if (!(await venue())) await ensureVenue();
      lastError = null;
      return { ok: true };
    } catch (e) { lastError = e.message; say(`tick: ${e.message}`); return { error: e.message }; }
  }

  async function status() {
    const v = await storage.kvGet(NS_VENUE, 'config');
    const list = await storage.kvList(NS_COIN, { limit: 500 });
    const out = { coins: list.length, feeBps: opts.feeBps, creatorShareBps: opts.creatorShareBps };
    if (v?.state === 'done') Object.assign(out, { configAddress: v.configAddress, quoteMint: v.quoteMint, initialMarketCapSats: v.initialMarketCapSats, migrationMarketCapSats: v.migrationMarketCapSats, migrationQuoteThresholdSats: v.migrationQuoteThresholdSats });
    if (lastError) out.lastError = lastError;
    return out;
  }

  return {
    ensureVenue, buildLaunchTx, confirmLaunch, coins, coin, quote, buildTradeTx, claimFees, feeTotals, poolVaults,
    tick, status, start() {}, stop() {},
    curve, opts,
  };
}
