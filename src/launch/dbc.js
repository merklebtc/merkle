// Meteora Dynamic Bonding Curve (program dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN) helpers.
// Instruction builders here never read the chain, so a config, a pool and a trade can be built
// before any of them exists (needed for one transaction launches and for mainnet simulations).
// Proof that DBC accepts any classic SPL Token mint as quote: see VENUE.md.
import * as D from '@meteora-ag/dynamic-bonding-curve-sdk';
import BN from 'bn.js';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
} from '@solana/spl-token';

export const DBC_PROGRAM_ID = D.DYNAMIC_BONDING_CURVE_PROGRAM_ID;
export const POOL_AUTHORITY = D.deriveDbcPoolAuthority();
export const METAPLEX_PROGRAM_ID = D.METAPLEX_PROGRAM_ID;
export const PROTOCOL_FEE_PERCENT = 20n; // Meteora keeps 20% of every trading fee (program constant)
export const BASE_DECIMALS = 6;
export const QUOTE_DECIMALS = 8; // 1 unit = 1 sat
export const TOTAL_SUPPLY = 1_000_000_000n;

const pk = (x) => (x instanceof PublicKey ? x : new PublicKey(x));
const bn = (x) => new BN(BigInt(x).toString());
export const toBig = (x) => (x == null ? 0n : BigInt(x.toString()));

// Curve defaults, all in sats (quote has 8 decimals so a market cap of 1 means 1 BTC in buildCurve units).
export const CURVE_DEFAULTS = Object.freeze({
  initialMarketCapSats: 5_000_000n,     // 0.05 BTC starting market cap
  migrationMarketCapSats: 75_000_000n,  // 0.75 BTC market cap at graduation
  feeBps: 200,                          // 2% trading fee, charged in the quote (BTC token)
});

// ConfigParameters for createConfig. creatorTradingFeePercentage is 0 on chain on purpose: the
// whole partner side goes to the app's fee claimer, which then splits creator/platform itself and
// pays the creator share in native BTC to the Ordinal holder (DBC's own creator claim needs the
// pool creator's signature, which the app does not have).
export function curveParams(opts = {}) {
  const o = { ...CURVE_DEFAULTS, ...opts };
  return D.buildCurveWithMarketCap({
    token: {
      tokenType: D.TokenType.SPLToken,
      tokenBaseDecimal: D.TokenDecimal.SIX,
      tokenQuoteDecimal: QUOTE_DECIMALS,
      tokenAuthorityOption: D.TokenAuthorityOption.Immutable,
      totalTokenSupply: Number(TOTAL_SUPPLY),
      leftover: 0,
    },
    fee: {
      baseFeeParams: {
        baseFeeMode: D.BaseFeeMode.FeeSchedulerLinear,
        feeSchedulerParam: { startingFeeBps: o.feeBps, endingFeeBps: o.feeBps, numberOfPeriod: 0, totalDuration: 0 },
      },
      dynamicFeeEnabled: false,
      collectFeeMode: D.CollectFeeMode.QuoteToken,
      creatorTradingFeePercentage: 0,
      poolCreationFee: 0,
      enableFirstSwapWithMinFee: false,
    },
    migration: {
      migrationOption: D.MigrationOption.MET_DAMM_V2,
      migrationFeeOption: D.MigrationFeeOption.FixedBps100,
      migrationFee: { feePercentage: 0, creatorFeePercentage: 0 },
    },
    liquidityDistribution: {
      partnerLiquidityPercentage: 0,
      partnerPermanentLockedLiquidityPercentage: 100,
      creatorLiquidityPercentage: 0,
      creatorPermanentLockedLiquidityPercentage: 0,
    },
    lockedVesting: { totalLockedVestingAmount: 0, numberOfVestingPeriod: 0, cliffUnlockAmount: 0, totalVestingDuration: 0, cliffDurationFromMigrationTime: 0 },
    activationType: D.ActivationType.Timestamp,
    initialMarketCap: Number(o.initialMarketCapSats) / 1e8,
    migrationMarketCap: Number(o.migrationMarketCapSats) / 1e8,
  });
}

let programCache = null;
export function dbcProgram(connection) {
  if (!programCache || programCache.conn !== connection) programCache = { conn: connection, program: D.createDbcProgram(connection, 'confirmed') };
  return programCache.program;
}

export function addresses({ config, quoteMint, baseMint }) {
  const pool = D.deriveDbcPoolAddress(pk(quoteMint), pk(baseMint), pk(config));
  return {
    pool,
    baseVault: D.deriveDbcTokenVaultAddress(pool, pk(baseMint)),
    quoteVault: D.deriveDbcTokenVaultAddress(pool, pk(quoteMint)),
    mintMetadata: PublicKey.findProgramAddressSync([Buffer.from('metadata'), METAPLEX_PROGRAM_ID.toBuffer(), pk(baseMint).toBuffer()], METAPLEX_PROGRAM_ID)[0],
  };
}

export async function ixCreateConfig(program, { config, feeClaimer, leftoverReceiver, quoteMint, payer, params }) {
  return program.methods.createConfig(params).accountsPartial({
    config: pk(config), feeClaimer: pk(feeClaimer), leftoverReceiver: pk(leftoverReceiver ?? feeClaimer),
    quoteMint: pk(quoteMint), payer: pk(payer),
  }).instruction();
}

export async function ixCreatePool(program, { config, quoteMint, baseMint, creator, payer, name, symbol, uri }) {
  const a = addresses({ config, quoteMint, baseMint });
  return program.methods.initializeVirtualPoolWithSplToken({ name, symbol, uri }).accountsPartial({
    pool: a.pool, config: pk(config), payer: pk(payer ?? creator), creator: pk(creator),
    baseMint: pk(baseMint), baseVault: a.baseVault, quoteVault: a.quoteVault, quoteMint: pk(quoteMint),
    tokenQuoteProgram: TOKEN_PROGRAM_ID, poolAuthority: POOL_AUTHORITY,
    mintMetadata: a.mintMetadata, metadataProgram: METAPLEX_PROGRAM_ID, tokenProgram: TOKEN_PROGRAM_ID,
  }).instruction();
}

// side 'buy' = quote in, base out; 'sell' = base in, quote out. Returns [createAtaIxs..., swapIx].
export async function ixSwap(program, { config, quoteMint, baseMint, owner, payer, side, amountIn, minOut = 0n }) {
  const a = addresses({ config, quoteMint, baseMint });
  const o = pk(owner);
  const baseAta = getAssociatedTokenAddressSync(pk(baseMint), o, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
  const quoteAta = getAssociatedTokenAddressSync(pk(quoteMint), o, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
  const outAta = side === 'buy' ? baseAta : quoteAta;
  const outMint = side === 'buy' ? baseMint : quoteMint;
  const pre = [createAssociatedTokenAccountIdempotentInstruction(pk(payer ?? owner), outAta, o, pk(outMint), TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)];
  const swap = await program.methods.swap({ amountIn: bn(amountIn), minimumAmountOut: bn(minOut) }).accountsPartial({
    poolAuthority: POOL_AUTHORITY, config: pk(config), pool: a.pool,
    inputTokenAccount: side === 'buy' ? quoteAta : baseAta,
    outputTokenAccount: side === 'buy' ? baseAta : quoteAta,
    baseVault: a.baseVault, quoteVault: a.quoteVault, baseMint: pk(baseMint), quoteMint: pk(quoteMint),
    payer: o, tokenBaseProgram: TOKEN_PROGRAM_ID, tokenQuoteProgram: TOKEN_PROGRAM_ID, referralTokenAccount: null,
  }).instruction();
  return [...pre, swap];
}

// Partner (fee claimer) trading fee claim into the claimer's own token accounts.
export async function ixClaimPartnerFees(program, { config, quoteMint, baseMint, feeClaimer, payer, maxBase = 2n ** 64n - 1n, maxQuote = 2n ** 64n - 1n }) {
  const a = addresses({ config, quoteMint, baseMint });
  const f = pk(feeClaimer);
  const baseAta = getAssociatedTokenAddressSync(pk(baseMint), f, true);
  const quoteAta = getAssociatedTokenAddressSync(pk(quoteMint), f, true);
  const pre = [
    createAssociatedTokenAccountIdempotentInstruction(pk(payer ?? f), baseAta, f, pk(baseMint)),
    createAssociatedTokenAccountIdempotentInstruction(pk(payer ?? f), quoteAta, f, pk(quoteMint)),
  ];
  const ix = await program.methods.claimTradingFee(bn(maxBase), bn(maxQuote)).accountsPartial({
    poolAuthority: POOL_AUTHORITY, config: pk(config), pool: a.pool, tokenAAccount: baseAta, tokenBAccount: quoteAta,
    baseVault: a.baseVault, quoteVault: a.quoteVault, baseMint: pk(baseMint), quoteMint: pk(quoteMint),
    feeClaimer: f, tokenBaseProgram: TOKEN_PROGRAM_ID, tokenQuoteProgram: TOKEN_PROGRAM_ID,
  }).instruction();
  return [...pre, ix];
}

export function decodeConfig(program, data) { return program.coder.accounts.decode('poolConfig', data); }
export function decodePool(program, data) { return program.coder.accounts.decode('virtualPool', data); }

// Offline quote straight from decoded chain state (SDK math, exact program rounding).
export function quoteSwap({ pool, config, side, amountIn, nowSec, slippageBps = 0 }) {
  const r = D.swapQuote(pool, config, side === 'sell', bn(amountIn), slippageBps, false, new BN(String(nowSec)), false);
  return {
    amountIn: BigInt(amountIn),
    amountOut: toBig(r.outputAmount ?? r.amountOut),
    minOut: toBig(r.minimumAmountOut ?? r.outputAmount),
    tradingFee: toBig(r.tradingFee ?? r.fee?.trading ?? 0),
    protocolFee: toBig(r.protocolFee ?? 0),
    raw: r,
  };
}

// Price of 1 whole coin (10^6 base units) in sats, from a Q64 sqrt price. Integer math.
// price(quote units per base unit) = (sqrtPrice / 2^64)^2 ; per whole coin = * 10^6.
// Returned as sats scaled by 1e6 (micro sats) bigint to keep precision for tiny prices.
export function microSatsPerCoin(sqrtPriceQ64) {
  const s = BigInt(sqrtPriceQ64.toString());
  return (s * s * 10n ** 12n) >> 128n; // *10^6 (whole coin) *10^6 (micro sats)
}

export { D as dbcSdk, SystemProgram };
