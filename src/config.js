// Configuration. The environment supplies only MONGO_URI, DEV_PRIVATE_KEY and RPC_URL (plus PORT and the
// public address, which the host sets). Everything else is a default here; docs/CONFIG.md lists them.
import { DEFAULT_ENDPOINTS } from './btc/index.js';

// Public Solana RPCs tried in this order when RPC_URL is not set. publicnode refuses indexed calls
// (getProgramAccounts, getTokenAccountsByOwner), so it is last.
export const PUBLIC_SOLANA_RPCS = Object.freeze([
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
]);

export const DEFAULTS = Object.freeze({
  port: 3000,
  btcNetwork: 'mainnet',
  btcMinFeeRate: 3,                    // sat/vB floor for every Bitcoin transaction the app sends
  // vault
  depositConfirmations: 2,
  depositFinalConfirmations: 6,
  vaultScanMs: 60_000,
  // BTC token
  minRedeemSats: 5000n,
  tokenTickMs: 30_000,
  // launchpad (Meteora curve priced in the BTC token)
  launchFeeBps: 200,
  launchCreatorShareBps: 5000,
  launchTickMs: 60_000,
  // Ordinals
  minPayoutSats: 3000n,
  ordTickMs: 120_000,
  // desk
  deskSpreadBps: 100,
  deskFixedSats: 1000n,
  deskFloatLamports: 200_000_000n,
  deskTickMs: 15_000,
  // light client
  lightClientIntervalMs: 60_000,
  // app
  fundTargetLamports: 500_000_000n,    // what the boot line asks for in the dev wallet
  topupMinLamports: 100_000_000n,      // smallest SOL amount bridged to the Ordinal wallet in one go
  topupTickMs: 120_000,
  schedulerLeaseMs: 90_000,
  apiRateMax: 300,                     // requests per minute per address
  apiWriteRateMax: 30,                 // build, redeem, claim and deposit address requests per minute per address
});

function publicUrl(env) {
  const raw = (env.PUBLIC_URL || '').trim() || ((env.RAILWAY_PUBLIC_DOMAIN || '').trim() ? 'https://' + env.RAILWAY_PUBLIC_DOMAIN.trim() : '');
  return raw.replace(/\/+$/, '');
}

export function loadConfig(env = process.env) {
  const rpc = (env.RPC_URL || '').trim();
  const port = Number(env.PORT);
  return {
    ...DEFAULTS,
    port: Number.isInteger(port) && port > 0 ? port : DEFAULTS.port,
    mongoUri: (env.MONGO_URI || '').trim(),
    mongoDb: 'btclayer',
    devPrivateKey: (env.DEV_PRIVATE_KEY || '').trim(),
    tokenCa: (env.TOKEN_CA || '').trim() || null,
    solanaRpcUrl: rpc || PUBLIC_SOLANA_RPCS[0],
    rpcIsPublic: !rpc,
    siteUrl: publicUrl(env),
    btcEndpoints: DEFAULT_ENDPOINTS.mainnet,
  };
}
