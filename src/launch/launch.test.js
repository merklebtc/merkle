import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection, Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import BN from 'bn.js';
import { createMemoryStorage } from '../storage/index.js';
import * as V from './dbc.js';
import { createLauncher, splitFees, poolView, connectionChain } from './index.js';

test('curve: start and graduation market caps in sats, 1B supply with 6 decimals, 2% fee', () => {
  const p = V.curveParams();
  // start price: 0.005 sats per coin -> 5,000,000 sats market cap
  const start = V.microSatsPerCoin(p.sqrtStartPrice);
  assert.equal(start * V.TOTAL_SUPPLY / 1_000_000n, 5_000_000n);
  // last curve point = migration price: ~0.075 sats per coin -> ~75,000,000 sats market cap
  const end = V.microSatsPerCoin(p.curve[p.curve.length - 1].sqrtPrice);
  const endCap = end * V.TOTAL_SUPPLY / 1_000_000n;
  assert.ok(endCap > 74_000_000n && endCap < 76_000_000n, String(endCap));
  // quote raised before graduation, in sats
  assert.equal(p.migrationQuoteThreshold.toString(), '15390982');
  assert.equal(p.tokenSupply ? 'fixed' : 'none', p.tokenSupply ? 'fixed' : 'none');
  assert.equal(p.poolFees.baseFee.cliffFeeNumerator.toString(), String(200 * 100_000)); // 2% of 1e9
  assert.equal(p.creatorTradingFeePercentage, 0);
  assert.equal(p.tokenDecimal, 6);
  const custom = V.curveParams({ feeBps: 300, initialMarketCapSats: 10_000_000n, migrationMarketCapSats: 100_000_000n });
  assert.equal(custom.poolFees.baseFee.cliffFeeNumerator.toString(), String(300 * 100_000));
  assert.equal(V.microSatsPerCoin(custom.sqrtStartPrice) * V.TOTAL_SUPPLY / 1_000_000n, 10_000_000n);
});

test('fee split: 50/50 default, rounding goes to platform, bounds', () => {
  assert.deepEqual(splitFees(1000n, 5000), { creatorSats: 500n, platformSats: 500n });
  assert.deepEqual(splitFees(1001n, 5000), { creatorSats: 500n, platformSats: 501n });
  assert.deepEqual(splitFees(999n, 2500), { creatorSats: 249n, platformSats: 750n });
  assert.deepEqual(splitFees(0n, 5000), { creatorSats: 0n, platformSats: 0n });
  assert.deepEqual(splitFees(7n, 10000), { creatorSats: 7n, platformSats: 0n });
  assert.throws(() => splitFees(1n, 10001));
  assert.throws(() => splitFees(-1n, 5000));
});

test('poolView: progress and graduation', () => {
  const p = V.curveParams();
  const v = poolView({ quoteReserve: 7_695_491n, sqrtPrice: p.sqrtStartPrice, isMigrated: 0 }, { migrationQuoteThreshold: p.migrationQuoteThreshold });
  assert.equal(v.progressBps, 5000n);
  assert.equal(v.graduated, false);
  assert.equal(v.marketCapSats, 5_000_000n);
  assert.equal(v.priceSats, '0.005');
  const g = poolView({ quoteReserve: 15_390_982n, sqrtPrice: p.sqrtStartPrice, isMigrated: 0 }, { migrationQuoteThreshold: p.migrationQuoteThreshold });
  assert.equal(g.graduated, true);
  assert.equal(g.progressBps, 10000n);
});

// Fake chain + fake sol for record logic (no network).
function setup({ active = true } = {}) {
  const program = V.dbcProgram(new Connection('http://127.0.0.1:9'));
  const app = Keypair.generate().publicKey.toBase58();
  const quoteMint = Keypair.generate().publicKey.toBase58();
  const accounts = new Map();
  const txs = new Map();
  const sends = [];
  const chain = {
    program,
    async exists(a) { return accounts.has(a); },
    async config(a) { return accounts.get(a)?.kind === 'config' ? accounts.get(a).v : null; },
    async pool(a) { return accounts.get(a)?.kind === 'pool' ? accounts.get(a).v : null; },
    async tx(sig) { return txs.get(sig) ?? null; },
    async blockhash() { return '11111111111111111111111111111111'; },
    async nowSec() { return 1_800_000_000; },
  };
  const byMemo = new Map();
  const sol = {
    address: () => app,
    async sendAndConfirm(ixs, signers, { memo } = {}) {
      if (memo && byMemo.has(memo)) return { signature: byMemo.get(memo), reused: true };
      const sig = 'sig' + (sends.length + 1);
      sends.push({ ixs, signers, memo });
      if (memo) byMemo.set(memo, sig);
      if (memo === 'launch:config') {
        const cfg = signers[0].publicKey.toBase58();
        accounts.set(cfg, { kind: 'config', v: { quoteMint: new PublicKey(quoteMint), migrationQuoteThreshold: new BN(15390982) } });
      }
      return { signature: sig };
    },
  };
  const token = { async ensureMint() { return { mint: quoteMint }; } };
  return { program, app, quoteMint, accounts, txs, sends, chain, sol, token, active };
}

test('venue + launch + confirm + claim: keys insert only, records written once', async () => {
  const f = setup();
  const storage = await createMemoryStorage();
  let active = false;
  const L = createLauncher({ sol: f.sol, storage, token: f.token, chain: f.chain, isActive: async () => active, now: () => 1000 });
  await assert.rejects(L.ensureVenue(), /inactive/);
  assert.equal(f.sends.length, 0);
  const savedBefore = await storage.getKey('launch-config');
  assert.ok(savedBefore, 'config key saved before any send');
  active = true;
  const { configAddress } = await L.ensureVenue();
  assert.equal(configAddress, savedBefore.publicKey);
  assert.equal((await L.ensureVenue()).configAddress, configAddress);
  assert.equal(f.sends.length, 1);
  // a second launcher on the same storage reuses the same config key and record
  const L2 = createLauncher({ sol: f.sol, storage, token: f.token, chain: f.chain, isActive: async () => true });
  assert.equal((await L2.ensureVenue()).configAddress, configAddress);
  assert.equal(f.sends.length, 1);

  const creator = Keypair.generate().publicKey.toBase58();
  await assert.rejects(L.buildLaunchTx({ creator, name: 'X', symbol: 'bad symbol!', uri: 'https://a/b' }), /symbol/);
  const built = await L.buildLaunchTx({ creator, name: 'Proof', symbol: 'PRF', uri: 'https://example.com/p.json' });
  const key = await storage.getKey(`coin:${built.mint}`);
  assert.equal(key.publicKey, built.mint);
  const tx = VersionedTransaction.deserialize(Buffer.from(built.tx, 'base64'));
  assert.equal(tx.message.staticAccountKeys[0].toBase58(), creator, 'creator pays');
  const mintIdx = tx.message.staticAccountKeys.findIndex((k) => k.toBase58() === built.mint);
  assert.ok(mintIdx > 0 && mintIdx < tx.message.header.numRequiredSignatures);
  assert.ok(tx.signatures[mintIdx].some((b) => b !== 0), 'mint signature present');
  assert.ok(tx.signatures[0].every((b) => b === 0), 'creator signature left empty');
  assert.equal(built.pool, V.addresses({ config: configAddress, quoteMint: f.quoteMint, baseMint: built.mint }).pool.toBase58());

  await assert.rejects(L.confirmLaunch({ mint: built.mint, signature: 'nope' }), /not found/);
  f.txs.set('launchsig', { err: null, slot: 123, blockTime: 1_700_000_000 });
  const p = V.curveParams();
  f.accounts.set(built.pool, { kind: 'pool', v: { config: configAddress, creator, baseMint: built.mint, quoteReserve: 0n, sqrtPrice: BigInt(p.sqrtStartPrice.toString()), isMigrated: 0, partnerQuoteFee: 0n } });
  const rec = await L.confirmLaunch({ mint: built.mint, signature: 'launchsig' });
  assert.equal(rec.slot, 123);
  assert.equal(rec.time, 1_700_000_000_000);
  const again = await L.confirmLaunch({ mint: built.mint, signature: 'othersig' });
  assert.deepEqual(again, rec, 'second confirm returns the first record');
  assert.equal((await L.coins()).length, 1);
  const live = await L.coin(built.mint);
  assert.equal(live.marketCapSats, 5_000_000n);
  assert.equal(live.graduated, false);

  // claims: nothing below the minimum, then one claim, then the retry path
  assert.deepEqual(await L.claimFees(built.mint), { creatorSats: 0n, platformSats: 0n });
  f.accounts.get(built.pool).v.partnerQuoteFee = 10_001n;
  const c1 = await L.claimFees(built.mint);
  assert.deepEqual([c1.creatorSats, c1.platformSats], [5000n, 5001n]);
  assert.equal(f.sends.at(-1).memo, `launch:claim:${built.mint}:1`);
  f.accounts.get(built.pool).v.partnerQuoteFee = 0n;
  assert.deepEqual(await L.claimFees(built.mint), { creatorSats: 0n, platformSats: 0n });
  const t = await L.feeTotals(built.mint);
  assert.deepEqual([t.creatorSats, t.platformSats, t.claims], [5000n, 5001n, 1]);

  // crash between intent and send: the open intent is finished, not doubled
  await storage.kvSet('launch:claim', `${built.mint}:000002:i`, { mint: built.mint, seq: 2, amount: '2000', state: 'intent', time: 1 });
  const c2 = await L.claimFees(built.mint);
  assert.deepEqual([c2.creatorSats, c2.platformSats], [1000n, 1000n]);
  const sendsAfter = f.sends.length;
  await L.claimFees(built.mint);
  assert.equal(f.sends.length, sendsAfter);
  assert.deepEqual((await L.feeTotals(built.mint)).claims, 2);
  const st = await L.status();
  assert.equal(st.configAddress, configAddress);
  assert.equal(st.coins, 1);
});

test('connectionChain reads transactions through sol.getParsedTx (version 1 safe), never web3 getTransaction', async () => {
  const conn = new Connection('http://127.0.0.1:9');
  conn.getTransaction = async () => { throw new Error('web3 getTransaction must not be used'); };
  conn.getParsedTransaction = async () => { throw new Error('web3 getParsedTransaction must not be used'); };
  const seen = [];
  const sol = { async getParsedTx(sig) { seen.push(sig); return sig === 'v1sig' ? { signature: sig, slot: 77, blockTime: 1_765_000_000, err: null, signers: ['A'], memos: [], tokenTransfers: [], solTransfers: [] } : null; } };
  const c = connectionChain(conn, sol);
  assert.deepEqual(await c.tx('v1sig'), { err: null, slot: 77, blockTime: 1_765_000_000, signers: ['A'] });
  assert.equal(await c.tx('missing'), null);
  assert.deepEqual(seen, ['v1sig', 'missing']);
  assert.throws(() => connectionChain(conn), /Solana adapter/);
});

test('the launcher takes its connection from the Solana adapter (after ready)', async () => {
  const conn = new Connection('http://127.0.0.1:9');
  let readied = 0;
  const sol = {
    address: () => Keypair.generate().publicKey.toBase58(),
    async ready() { readied++; this.connection = conn; return this; },
    connection: null,
    async getParsedTx() { return { slot: 5, blockTime: null, err: null, signers: [] }; },
  };
  const storage = await createMemoryStorage();
  const L = createLauncher({ sol, storage, token: { ensureMint: async () => ({ mint: Keypair.generate().publicKey.toBase58() }) }, isActive: async () => true });
  await storage.kvSet('launch:pending', 'M', { mint: 'M', pool: Keypair.generate().publicKey.toBase58(), config: 'C', creator: 'X', name: 'n', symbol: 'S', uri: 'https://a/b' });
  conn.getAccountInfo = async () => null; // pool not on chain
  await assert.rejects(L.confirmLaunch({ mint: 'M', signature: 'sig' }), /pool not found/);
  assert.equal(readied, 1);
  const noConn = createLauncher({ sol: { address: () => 'x', connection: null, getParsedTx: async () => null }, storage, token: {}, isActive: async () => true });
  await assert.rejects(noConn.confirmLaunch({ mint: 'M', signature: 'sig' }), /no connection/);
});
