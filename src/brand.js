// The one place the project's name lives. The display name, ticker, site and X handle stay empty
// until the owner picks them (empty values are left out of everything users see).
// SLUG is a fixed internal id: it feeds signing domains, key derivation tags and the database
// prefix, so it must never change once anything has been signed or saved. Renaming the project
// only ever touches BRAND below.

export const BRAND = Object.freeze({
  name: 'Merkle',    // display name
  ticker: 'MERKLE',  // token ticker
  site: 'https://merklebtc.fun',   // public site URL (PUBLIC_URL overrides)
  x: 'merklebtc',                  // X handle without the @
  description: 'The quantum proof Bitcoin liquidity layer for Solana.',
});

export const SLUG = 'btclayer';
export const TAG = SLUG.toUpperCase();
export const LOG_PREFIX = `[${SLUG}] `;
export const DEFAULT_CHAIN_ID = `${SLUG}-1`;
export const DEFAULT_DB = SLUG;
