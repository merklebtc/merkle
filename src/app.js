// Wires the parts into one service:
//   storage -> keys -> Bitcoin client -> light client -> vault -> Solana adapter -> BTC token
//   -> launchpad -> Ordinals -> price + desk -> mint program -> API
//
// The gate: nothing spends from the dev wallet or any app wallet until the coin's CA is set (TOKEN_CA).
// Every part gets the same isActive() and checks it itself.
//
// One scheduler runs each part's tick on its interval. It holds a storage lease, so two instances of
// the app never run the loops at the same time. A tick that throws is logged, shown in /api/health
// with its message, and tried again on its next interval.
import { randomBytes } from 'node:crypto';
import { LOG_PREFIX } from './brand.js';
import { loadConfig } from './config.js';
import { createStorage } from './storage/index.js';
import { ensureKeys } from './keys.js';
import { createBtc } from './btc/index.js';
import { createLightClient } from './lightclient/index.js';
import { createVault } from './vault/index.js';
import { createToken } from './token/index.js';
import { createLauncher } from './launch/index.js';
import { createOrdinals } from './ordinal/index.js';
import { createMarket } from './ordinal/market.js';
import { isBtcAddress } from './token/index.js';
import { createDesk } from './desk/index.js';
import { createHolders } from './holders/index.js';
import { createPerps } from './perps/index.js';
import { createPerpPrice } from './perps/price.js';
import { createSolvency } from './solvency/index.js';
import { createMining } from './mining/index.js';
import { createPrice, satsToLamports } from './desk/price.js';
import { createCoin } from './coin/index.js';
import { createApi } from './api/index.js';

const LAMPORTS_PER_SOL = 1_000_000_000n;
const solText = (lamports) => {
  const l = BigInt(lamports);
  const frac = (l % LAMPORTS_PER_SOL).toString().padStart(9, '0').slice(0, 3);
  return `${l / LAMPORTS_PER_SOL}.${frac} SOL`;
};
const errText = (e) => String((e && e.message) || e).slice(0, 300);

function createScheduler({ storage, config, log, now = Date.now }) {
  const owner = randomBytes(8).toString('hex');
  const tasks = [];
  let timer = null;
  let stopped = true;
  let holding = false;

  function add(name, everyMs, run) {
    tasks.push({ name, everyMs: Math.max(1000, Number(everyMs) || 60_000), run, nextAt: 0, busy: null, runs: 0, lastOkAt: null, lastError: null, lastErrorAt: null });
  }

  async function runTask(t) {
    try {
      await t.run();
      t.lastOkAt = now();
      t.lastError = null;
    } catch (e) {
      t.lastError = errText(e);
      t.lastErrorAt = now();
      log(`${LOG_PREFIX}${t.name}: ${t.lastError}`);
    } finally {
      t.runs += 1;
      t.busy = null;
    }
  }

  // One pass: take or renew the lease, then start every task that is due and not already running.
  async function pass() {
    try {
      holding = await storage.acquireLease(owner, Number(config.schedulerLeaseMs) || 90_000, 'scheduler');
    } catch (e) {
      holding = false;
      log(`${LOG_PREFIX}scheduler: lease check failed: ${errText(e)}`);
    }
    if (!holding) return [];
    const started = [];
    const t0 = now();
    for (const t of tasks) {
      if (t.busy || t0 < t.nextAt) continue;
      t.nextAt = t0 + t.everyMs;
      t.busy = runTask(t);
      started.push(t.busy);
    }
    return started;
  }

  return {
    add,
    pass,
    // Runs every task once and waits for them. For tests and for a first pass at boot.
    async runAll() { for (const t of tasks) t.nextAt = 0; await Promise.all(await pass()); },
    start() {
      if (!stopped) return;
      stopped = false;
      const loop = async () => {
        if (stopped) return;
        await pass();
        if (!stopped) { timer = setTimeout(loop, 5000); timer.unref?.(); }
      };
      loop();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      // Give running ticks a few seconds to finish. Every part is crash safe (intent first), and a first
      // Bitcoin header sync can run for minutes, so shutdown never waits on it for long.
      const busy = tasks.map((t) => t.busy).filter(Boolean);
      if (busy.length) await Promise.race([Promise.all(busy), new Promise((resolve) => { const w = setTimeout(resolve, 6000); w.unref?.(); })]);
      if (holding) await storage.releaseLease(owner, 'scheduler').catch(() => {});
    },
    status() {
      return {
        holding,
        tasks: tasks.map((t) => {
          const o = { name: t.name, everyMs: t.everyMs, runs: t.runs, running: Boolean(t.busy) };
          if (t.lastOkAt) o.lastOkAt = t.lastOkAt;
          if (t.lastError) { o.lastError = t.lastError; o.lastErrorAt = t.lastErrorAt; }
          return o;
        }),
      };
    },
  };
}

export async function createApp(overrides = {}) {
  const config = { ...loadConfig(overrides.env || process.env), ...(overrides.config || {}) };
  const log = overrides.log || ((line) => console.log(line));
  const now = overrides.now || Date.now;
  const say = (m) => log(LOG_PREFIX + m);

  const storage = overrides.storage || await createStorage(config);
  const keys = await ensureKeys({ storage, config, log });

  // The coin's CA decides the gate.
  const merkleCoin = overrides.merkleCoin || createCoin({ config, storage, now });
  const isActive = overrides.isActive || (async () => (await merkleCoin.activeCa()) != null);

  // Bitcoin side.
  const btc = overrides.btc || createBtc({ network: config.btcNetwork, endpoints: config.btcEndpoints, minFeeRate: config.btcMinFeeRate ?? 3 });
  const lightClient = overrides.lightClient || createLightClient({ storage, config, log: (l) => log(LOG_PREFIX + l), endpoints: config.btcEndpoints });
  const vault = createVault({ storage, config, log, now, btc, lightClient, isActive, vaultSecret: keys.vaultSecret, vaultSecret2: keys.vaultSecret2 });

  // Solana side. Without a dev wallet key the app still serves what can be read and every other part stays out.
  let sol = overrides.sol || null;
  if (!sol && config.devPrivateKey) {
    const { createSol } = await import('./solana/index.js');
    sol = createSol({ config, storage, log: (l) => log(LOG_PREFIX + l) });
  }
  let solReady = false;
  let token = null, launcher = null, ordinals = null, desk = null, bridge = overrides.bridge || null;
  const price = overrides.price || createPrice({ now });

  if (sol) {
    try {
      if (typeof sol.ready === 'function') await sol.ready();
      solReady = true;
    } catch (e) {
      say('the dev wallet key could not be loaded: ' + errText(e));
    }
  }
  if (sol && solReady) {
    token = createToken({ sol, storage, config, log: (l) => log(LOG_PREFIX + l), vault, isActive, now });
    launcher = createLauncher({ sol, storage, config, log: (l) => log(LOG_PREFIX + l), token, isActive, now, chain: overrides.launchChain || null });
    ordinals = createOrdinals({
      storage, config, log, now, btc, chain: overrides.ordinalChain, vault, launcher, token, isActive,
      pqSeed: keys.pqSeed, btcSecret: keys.ordinalSecret,
    });
    // One bridge for the desk and for the Ordinal wallet top ups, so only one transfer is ever in flight.
    if (!bridge && sol.keypair && sol.connection) {
      const [{ createBridge }, web3] = await Promise.all([import('./desk/bridge.js'), import('@solana/web3.js')]);
      bridge = createBridge({ storage, config, log, now, web3, connection: sol.connection, keypair: sol.keypair });
    }
    desk = createDesk({ sol, storage, config, log, now, token, vault, price, isActive, bridge, reserved: async () => (mining ? mining.reservedSats() : 0n) });
  }

  // Tops the Ordinal wallet up with native BTC when it reports a shortfall. SOL leaves the dev wallet only
  // here and in the desk; both are behind the gate.
  let lastTopup = null;
  async function topUp() {
    if (!ordinals || !bridge || !(await isActive())) return;
    if (typeof merkleCoin.topupsPaused === 'function' && (await merkleCoin.topupsPaused())) return;
    const st = await ordinals.status();
    const needSats = BigInt(st.needSats || 0);
    if (needSats <= 0n) return;
    if (await bridge.open()) return;
    const { satsPerSol } = await price.btcSol();
    let lamports = (satsToLamports(needSats, satsPerSol) * 115n) / 100n;      // room for the bridge's cost
    const min = BigInt(config.topupMinLamports);
    if (lamports < min) lamports = min;
    const keep = BigInt(config.deskKeepLamports ?? 20_000_000);
    const balance = BigInt(await sol.balance());
    if (balance < lamports + keep) {
      lastTopup = { state: 'short', needLamports: (lamports + keep - balance).toString(), at: now() };
      say(`fund ${sol.address()} with ${solText(lamports + keep - balance)} more to pay for the next inscription`);
      return;
    }
    await bridge.begin({ lamports, recipient: ordinals.address });
    lastTopup = { state: 'sent', lamports: lamports.toString(), at: now() };
    say(`bridging ${solText(lamports)} to the Ordinal wallet ${ordinals.address}`);
  }

  const scheduler = createScheduler({ storage, config, log, now });
  scheduler.add('bitcoin headers', config.lightClientIntervalMs, async () => { if (typeof lightClient.sync === 'function') await lightClient.sync(); });
  scheduler.add('vault', config.vaultScanMs, () => vault.tick());
  if (token) scheduler.add('btc token', config.tokenTickMs, () => token.tick());
  if (launcher) scheduler.add('launchpad', config.launchTickMs, () => launcher.tick());
  // every launchpad coin's trading volume, counted from its pool's transactions
  let volume = null;
  if (launcher && sol && solReady && !overrides.skipVolume) {
    const { createVolume } = await import('./launch/volume.js');
    volume = createVolume({ storage, connection: sol.connection, rpcUrl: config.solanaRpcUrl, launcher, log, now });
    scheduler.add('launchpad volume', 120_000, () => volume.tick());
  }
  let market = null;
  if (ordinals && sol && token) {
    const [web3m, splm] = await Promise.all([import('@solana/web3.js'), import('@solana/spl-token')]);
    market = createMarket({ storage, ordinals, sol, tokenMint: () => (token.mint ? token.mint() : null), validBtcAddress: (a) => isBtcAddress(a), web3: web3m, spl: splm, now, log: { info: (m) => log(m), warn: (m) => log(m) } });
  }
  if (ordinals) scheduler.add('ordinals', config.ordTickMs, async () => { await ordinals.tick(); if (market) await market.tick(); });
  if (desk) scheduler.add('desk', config.deskTickMs, () => desk.tick());
  if (ordinals && bridge) scheduler.add('ordinal wallet top up', config.topupTickMs, topUp);
  // $MERKLE holders earn BTC: the protocol half of launchpad fees, paid in the BTC token every round.
  const holders = (sol && solReady && launcher && token) ? createHolders({ storage, sol, launcher, token, merkleCoin, config, log, now }) : null;
  if (holders) scheduler.add('holders', config.holdersTickMs ?? 1_800_000, () => holders.tick());
  // Perps on the BTC token: margin into the app wallet, payouts back out of it.
  let perps = null;
  if (sol && solReady && token) {
    const [web3, spl] = await Promise.all([import('@solana/web3.js'), import('@solana/spl-token')]);
    perps = createPerps({ storage, sol, token, config, log, now, isActive, price: overrides.perpPrice || createPerpPrice({ now }), web3, spl });
    scheduler.add('perps', config.perpsTickMs ?? 10_000, () => perps.tick());
  }

  // The onchain mint program: deployed and initialized once by the dev wallet, then kept in step with Bitcoin.
  let mintProgram = null;
  if (sol && solReady && token && lightClient && !overrides.skipMintProgram) {
    try {
      const web3 = await import('@solana/web3.js');
      const { createMintProgram } = await import('./mintprog/index.js');
      mintProgram = createMintProgram({ storage, sol, web3, lightClient, vault, token, log });
      scheduler.add('mint program', 60_000, () => mintProgram.step());
      // once the program is public: feed it Bitcoin blocks, and mint through it after the handover
      const { createRelay } = await import('./mintprog/relay.js');
      let relay = null;
      const getRelay = async () => {
        if (relay) return relay;
        const st = await mintProgram.state();
        if (!st.public || !st.programId) return null;
        relay = createRelay({ sol, web3, lightClient, programId: st.programId, token, log });
        return relay;
      };
      scheduler.add('mint program blocks', 60_000, async () => { const r = await getRelay(); if (r) await r.relayHeaders(); });
      // the dev wallet hands MBTC minting to the program once it is public (a no-op once the program mints)
      if (config.mintHandover !== false) {
        scheduler.add('mint handover', 60_000, async () => {
          const r = await getRelay();
          if (!r || await r.programMints()) return;
          await r.relayHeaders();
          const out = await r.handover();
          say('MBTC minting handed to the program ' + out.mintAuth + ' ' + (out.signature || ''));
        });
      }
      token.setMinter({
        active: async () => { const r = await getRelay(); return !!r && r.programMints(); },
        mint: async (c) => (await getRelay()).mintDeposit(c),
      });
    } catch (e) { say('mint program off: ' + e.message); }
  }

  // Proof of reserves and liabilities: every BTC token balance in a Merkle sum tree, its root posted on Solana.
  const solvency = (sol && solReady && token) ? (overrides.solvency || createSolvency({ storage, sol, token, vault, lightClient, isActive, config, log, now, snapshot: overrides.solvencySnapshot || null })) : null;
  // Name, ticker and logo for the BTC token on chain, made once by the mint authority (the app wallet).
  if (sol && solReady && token && !overrides.skipBtcTokenInfo) {
    let infoDone = false;
    scheduler.add('btc token info', 600_000, async () => {
      if (infoDone || !(await isActive())) return;
      try {
        const m = token.mint ? token.mint() : null;
        if (!m) return;
        const { metadataPda, createMetadataIx } = await import('./token/metadata.js');
        await sol.ready();
        if (await sol.connection.getAccountInfo(metadataPda(m))) { infoDone = true; return; }
        const site = ((merkleCoin.coin && merkleCoin.coin.siteUrl) || config.siteUrl || 'https://merklebtc.fun').replace(/\/$/, '');
        const r = await sol.sendAndConfirm([createMetadataIx({ mint: m, authority: sol.address(), uri: site + '/btc-token.json' })], [], { memo: 'btc-token-metadata' });
        infoDone = true;
        log('btc token: name and logo set on chain ' + r.signature);
      } catch (e) { log('btc token info waiting: ' + (e?.message || e)); }
    });
  }
  if (solvency) scheduler.add('proof of reserves', config.solvencyTickMs ?? 3_600_000, () => solvency.tick());

  // Browser mining: shares against each Bitcoin block, paid in BTC on Solana.
  const mining = (sol && solReady && token && lightClient) ? (overrides.mining || createMining({ storage, sol, token, lightClient, vault, isActive, config, log, now,
    merkleMint: async () => { try { const c = await merkleCoin.liveCoin(); return c && c.ca ? c.ca : null; } catch { return null; } } })) : null;
  if (mining) scheduler.add('mining', config.miningTickMs ?? 15_000, () => mining.tick());

  // Owner actions: fund the mining pool with SOL (bridged to the vault, lands as BTC in the desk) or move BTC
  // the desk already holds into the pool.

  const parts = { lightClient, vault, token, launcher, ordinals, desk, perps, solvency, mining };
  async function health() {
    const out = { ok: true, storage: storage.kind, active: await isActive().catch(() => false) };
    const modules = {};
    for (const [name, part] of Object.entries(parts)) {
      if (!part || typeof part.status !== 'function') continue;
      try {
        modules[name] = await Promise.race([Promise.resolve(part.status()), new Promise((_, rej) => setTimeout(() => rej(new Error('status timed out')), 8000).unref?.())]);
      } catch (e) {
        modules[name] = { error: errText(e) };
      }
    }
    out.modules = modules;
    out.scheduler = scheduler.status();
    if (lastTopup) out.topUp = lastTopup;
    return out;
  }

  const { createWeb } = await import('./web/index.js');
  const web = createWeb({ config, log, now, isActive, merkleCoin, lightClient, vault, sol, token, launcher, ordinals, market, desk, price, holders, perps, solvency, mining, volume });
  const api = createApi({ config, log, now, storage, market, isActive, merkleCoin, lightClient, vault, sol, token, launcher, ordinals, desk, holders, perps, solvency, mining, health, web });
  // /token.png and /token.json sit in front of the public API.
  const handler = (req, res) => merkleCoin.router(req, res, () => api(req, res));

  async function bootLines() {
    if (!config.mongoUri) say('no MONGO_URI: running on memory storage with public practice keys. Nothing here is kept.');
    if (!sol || !solReady) { say('no dev wallet yet. Set MONGO_URI, DEV_PRIVATE_KEY and RPC_URL to go live.'); return; }
    const address = sol.address();
    try {
      const balance = BigInt(await sol.balance());
      const target = BigInt(config.fundTargetLamports);
      if (balance < target) say(`dev wallet ${address} holds ${solText(balance)}. Fund it with ${solText(target - balance)}. Nothing else needs funding.`);
      else say(`dev wallet ${address} holds ${solText(balance)}. Nothing needs funding.`);
    } catch (e) {
      say(`dev wallet ${address}. Balance could not be read: ${errText(e)}`);
    }
    if (config.rpcIsPublic) say('RPC_URL is not set: using a public Solana RPC, which is slow and refuses some calls.');
  }

  let server = null;
  return {
    config, storage, keys: { addresses: keys.addresses, created: keys.created, dev: keys.dev },
    merkleCoin, isActive, btc, lightClient, vault, sol, token, launcher, ordinals, desk, perps, solvency, mining, price, bridge,
    scheduler, api, handler, health, topUp,
    get server() { return server; },
    set server(s) { server = s; },
    async start({ loops = true } = {}) {
      await merkleCoin.init();
      await bootLines();
      if (overrides.listen) {
        const http = await import('node:http');
        server = http.createServer(handler);
        await new Promise((resolve) => server.listen(overrides.listen === true ? config.port : overrides.listen.port ?? 0, resolve));
      }
      if (loops) scheduler.start();
    },
    async stop() {
      await scheduler.stop();
      for (const part of [desk, ordinals, launcher, token, vault, lightClient]) {
        try { if (part && typeof part.stop === 'function') await part.stop(); } catch { /* stopping */ }
      }
      if (server && server.listening) await new Promise((resolve) => server.close(() => resolve()));
      await storage.close().catch(() => {});
    },
  };
}
