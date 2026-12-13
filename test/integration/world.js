// One in process world for the integration story: the REAL modules (vault, token, launcher, Ordinals,
// desk) on one memory storage with one isActive switch. Only the chains are fakes:
//   Bitcoin for the vault: src/vault/testchain.js (UTXOs, mining) + its light client stand in
//   Bitcoin for the Ordinals: src/ordinal/fakechain.js (checks every Taproot signature)
//   Solana: src/solana/fake.js, with a program hook standing in for the Meteora DBC program
// A "restart" builds new module instances over the same storage backing and the same chains.
import { Connection, PublicKey } from '@solana/web3.js';
import BN from 'bn.js';
import { createMemoryStorage } from '../../src/storage/index.js';
import { createMemoryBacking } from '../../src/storage/memdb.js';
import { fromHex } from '../../src/btc/taproot.js';
import { createVault } from '../../src/vault/index.js';
import { createTestChain, createTestLightClient } from '../../src/vault/testchain.js';
import { createFakeSol } from '../../src/solana/fake.js';
import { createToken } from '../../src/token/index.js';
import { createLauncher } from '../../src/launch/index.js';
import * as V from '../../src/launch/dbc.js';
import { createOrdinals } from '../../src/ordinal/index.js';
import { createFakeChain } from '../../src/ordinal/fakechain.js';
import { createDesk, PRICE_SCALE } from '../../src/desk/index.js';
import * as web3 from '@solana/web3.js';

export const VAULT_SECRET = fromHex('11'.repeat(32));
export const BTC_SECRET = fromHex('22'.repeat(32)); // the Ordinal wallet: a different key from the vault
export const PQ_SEED = new Uint8Array(32).fill(7);
export const SATS_PER_SOL = 125_000n * PRICE_SCALE;

const quiet = { info() {}, warn() {}, error() {}, log() {} };
const quietFn = () => {};

/** Chains and switches that survive restarts. */
export function createChains() {
  const devKeypair = web3.Keypair.generate();
  const gate = { on: false };
  const refuse = new Set();
  const vchain = createTestChain();
  const lightClient = createTestLightClient(vchain, { refuse });
  const ochain = createFakeChain({ network: 'mainnet', feeRate: 2 });
  // Meteora DBC stand in: accounts the launcher reads, effects of the instructions it sends
  const dbc = { accounts: new Map(), program: V.dbcProgram(new Connection('http://127.0.0.1:9')), quoteMint: null };
  const sol = createFakeSol({
    keypair: devKeypair,
    onInstructions: async ({ ixs, signers, memo }) => {
      if (memo === 'launch:config') {
        const cfg = signers[0].publicKey.toBase58();
        // the quote mint is whichever account of create_config is a mint on this chain
        for (const k of ixs[0].keys) { try { await sol.decimals(k.pubkey.toBase58()); dbc.quoteMint = k.pubkey.toBase58(); break; } catch { /* not a mint */ } }
        dbc.accounts.set(cfg, { kind: 'config', v: { quoteMint: new PublicKey(dbc.quoteMint), migrationQuoteThreshold: new BN(V.curveParams().migrationQuoteThreshold.toString()) } });
        return {};
      }
      const m = /^launch:claim:([^:]+):\d+$/.exec(memo || '');
      if (m) {
        // claim_partner_trading_fee: the pool's partner quote fee moves to the fee claimer (the app wallet)
        const coinMint = m[1];
        const entry = [...dbc.accounts.values()].find((a) => a.kind === 'pool' && a.v.baseMint === coinMint);
        const amount = entry.v.partnerQuoteFee;
        entry.v.partnerQuoteFee = 0n;
        return { tokenTransfers: amount > 0n ? [{ mint: dbc.quoteMint, from: entry.address, to: sol.address(), amount }] : [] };
      }
      return {};
    },
  });
  const bridgeCalls = [];
  return { devKeypair, gate, refuse, vchain, lightClient, ochain, dbc, sol, backing: createMemoryBacking(), bridgeCalls };
}

/** Real modules over the chains. Call again for a restart. */
export async function createWorld(chains, { config = {} } = {}) {
  const { gate, vchain, lightClient, ochain, dbc, sol, backing, bridgeCalls } = chains;
  const storage = await createMemoryStorage({}, backing);
  const isActive = async () => gate.on;
  const vault = createVault({ storage, config: { ...config }, log: quiet, btc: vchain, lightClient, isActive, vaultSecret: VAULT_SECRET });
  const token = createToken({ sol, storage, config: { ...config }, log: quietFn, vault, isActive });
  const launchChain = {
    program: dbc.program,
    async exists(a) { return dbc.accounts.has(a); },
    async config(a) { return dbc.accounts.get(a)?.kind === 'config' ? dbc.accounts.get(a).v : null; },
    async pool(a) { return dbc.accounts.get(a)?.kind === 'pool' ? dbc.accounts.get(a).v : null; },
    async tx(sig) { const t = await sol.getParsedTx(sig); return t ? { err: t.err, slot: t.slot, blockTime: t.blockTime } : null; },
    async blockhash() { return (await sol.connection.getLatestBlockhash()).blockhash; },
    async nowSec() { return Math.floor(Date.now() / 1000); },
  };
  const launcher = createLauncher({ sol, storage, config: { ...config }, log: quietFn, token, isActive, chain: launchChain });
  const ordinals = createOrdinals({
    storage, config: { btcNetwork: 'mainnet', ordFeeRate: 2, minPayoutSats: 3000, ...config }, log: quiet,
    chain: ochain, vault, launcher, token, isActive, pqSeed: PQ_SEED, btcSecret: BTC_SECRET,
  });
  const desk = createDesk({
    sol, storage, config: { ...config }, log: quietFn, token, vault, isActive,
    price: { btcSol: async () => ({ satsPerSol: SATS_PER_SOL, sources: ['a', 'b'], time: Date.now() }) },
    bridge: {
      async resume() { return null; },
      async begin(x) { bridgeCalls.push(x); return { action: 'bridging', ...x }; },
      async inFlight() { return []; },
    },
  });
  return { storage, vault, token, launcher, ordinals, desk, isActive };
}
