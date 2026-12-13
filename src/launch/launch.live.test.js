// Read only mainnet simulations (simulateTransaction, sigVerify off). Never sends anything.
// Skips cleanly when the public RPC is not reachable. LAUNCH_LIVE=0 skips too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { createInitializeMint2Instruction, MINT_SIZE, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { createMemoryStorage } from '../storage/index.js';
import * as V from './dbc.js';
import { createLauncher, connectionChain } from './index.js';

// config reads only: transactions are never read in these live checks
const READ_SOL = { getParsedTx: async () => null };

const RPC = 'https://solana-rpc.publicnode.com';
const CBBTC = new PublicKey('cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij'); // stand in for our BTC token (classic SPL, 8 decimals)
const PAYER = new PublicKey('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'); // funded system account, simulated fee payer only
const HOLDER = new PublicKey('7imnGYfCovXjMWKdbQvETFVMe72MQDX4S5zW4GFxMJME'); // system account holding cbBTC, simulated trader only
const EXISTING_CBBTC_CONFIG = new PublicKey('B9iENFL8p6YftYUbnYY6YWyecbJUQoLMwzRCpLa3Rin'); // a live DBC config (someone else's) quoting cbBTC

const conn = new Connection(RPC, 'confirmed');
let online = process.env.LAUNCH_LIVE !== '0';
if (online) {
  try { await Promise.race([conn.getSlot(), new Promise((_, r) => setTimeout(() => r(new Error('timeout')), 8000))]); }
  catch { online = false; }
}
const opts = { skip: online ? false : 'mainnet RPC not reachable' };
const program = V.dbcProgram(conn);

async function simulate(ixsOrTx) {
  const tx = ixsOrTx instanceof VersionedTransaction ? ixsOrTx
    : new VersionedTransaction(new TransactionMessage({ payerKey: PAYER, recentBlockhash: '11111111111111111111111111111111', instructions: ixsOrTx }).compileToV0Message());
  for (let i = 0; ; i++) {
    try { return (await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true })).value; }
    catch (e) { if (i >= 3) throw e; await new Promise((r) => setTimeout(r, 1500 * (i + 1))); }
  }
}
const ok = (r, what) => assert.equal(r.err, null, `${what}: ${JSON.stringify(r.err)}\n${(r.logs || []).slice(-8).join('\n')}`);

test('mainnet: createConfig with cbBTC as quote (our curve and fee)', opts, async () => {
  const r = await simulate([await V.ixCreateConfig(program, { config: Keypair.generate().publicKey, feeClaimer: PAYER, quoteMint: CBBTC, payer: PAYER, params: V.curveParams() })]);
  ok(r, 'createConfig');
  assert.ok(r.logs.some((l) => l.includes('Instruction: CreateConfig')));
});

test('mainnet: a fresh plain SPL Token mint (8 decimals) is accepted as quote', opts, async () => {
  const mint = Keypair.generate().publicKey;
  const rent = await conn.getMinimumBalanceForRentExemption(MINT_SIZE);
  const r = await simulate([
    SystemProgram.createAccount({ fromPubkey: PAYER, newAccountPubkey: mint, lamports: rent, space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
    createInitializeMint2Instruction(mint, 8, PAYER, null),
    await V.ixCreateConfig(program, { config: Keypair.generate().publicKey, feeClaimer: PAYER, quoteMint: mint, payer: PAYER, params: V.curveParams() }),
  ]);
  ok(r, 'new mint + createConfig');
});

test('mainnet: our config + a coin under it in one transaction (cbBTC quote)', opts, async () => {
  const config = Keypair.generate().publicKey, baseMint = Keypair.generate().publicKey;
  const r = await simulate([
    await V.ixCreateConfig(program, { config, feeClaimer: PAYER, quoteMint: CBBTC, payer: PAYER, params: V.curveParams() }),
    await V.ixCreatePool(program, { config, quoteMint: CBBTC, baseMint, creator: PAYER, payer: PAYER, name: 'Proof', symbol: 'PRF', uri: 'https://example.com/p.json' }),
  ]);
  ok(r, 'createConfig + createPool');
  assert.ok(r.logs.some((l) => l.includes('InitializeVirtualPoolWithSplToken')));
});

test('mainnet: buildLaunchTx output (creator pays, mint pre signed) simulates under a live cbBTC config', opts, async () => {
  const storage = await createMemoryStorage();
  const cfg = await connectionChain(conn, READ_SOL).config(EXISTING_CBBTC_CONFIG.toBase58());
  assert.equal(cfg.quoteMint.toBase58(), CBBTC.toBase58());
  await storage.kvSet('launch:venue', 'config', { state: 'done', configAddress: EXISTING_CBBTC_CONFIG.toBase58(), quoteMint: CBBTC.toBase58() });
  const L = createLauncher({ sol: { address: () => PAYER.toBase58() }, storage, token: { ensureMint: async () => ({ mint: CBBTC.toBase58() }) }, chain: connectionChain(conn, READ_SOL) });
  const built = await L.buildLaunchTx({ creator: PAYER.toBase58(), name: 'Proof', symbol: 'PRF', uri: 'https://example.com/p.json' });
  const r = await simulate(VersionedTransaction.deserialize(Buffer.from(built.tx, 'base64')));
  ok(r, 'buildLaunchTx');
});

test('mainnet: coin create + buy (cbBTC in) + sell (coin in) + fee claim in one transaction', opts, async () => {
  const cfg = await connectionChain(conn, READ_SOL).config(EXISTING_CBBTC_CONFIG.toBase58());
  const baseMint = Keypair.generate().publicKey;
  const common = { config: EXISTING_CBBTC_CONFIG, quoteMint: CBBTC, baseMint };
  const r = await simulate([
    await V.ixCreatePool(program, { ...common, creator: PAYER, payer: PAYER, name: 'P', symbol: 'P', uri: 'x' }),
    ...(await V.ixSwap(program, { ...common, owner: HOLDER, payer: PAYER, side: 'buy', amountIn: 100_000n })),
    ...(await V.ixSwap(program, { ...common, owner: HOLDER, payer: PAYER, side: 'sell', amountIn: 1_000_000_000n })).slice(1),
    ...(await V.ixClaimPartnerFees(program, { ...common, feeClaimer: cfg.feeClaimer, payer: PAYER })),
  ]);
  ok(r, 'pool + buy + sell + claim');
  assert.equal(r.logs.filter((l) => l.includes('Instruction: Swap')).length, 2);
  assert.ok(r.logs.some((l) => l.includes('Instruction: ClaimTradingFee')));
});
