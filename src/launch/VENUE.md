# Launch venue: Meteora Dynamic Bonding Curve (proven)

Verdict: **Meteora DBC (program `dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN`) accepts any classic SPL Token
program mint as the quote mint, permissionlessly. No whitelist and no token badge are needed.** The BTC token
(classic SPL Token, 8 decimals, no extensions) qualifies. Raydium LaunchLab was not needed and was not checked.

Checked 2026-12-10 on Solana mainnet, SDK `@meteora-ag/dynamic-bonding-curve-sdk` 2.0.1, program source
github.com/MeteoraAg/dynamic-bonding-curve at commit `4d8f638bca11ddd6e9a84bde3d8077abd4fbc127` (2026-12-04).

## 1. Program source (the rule)

`programs/dynamic-bonding-curve/src/utils/token.rs`:

```rust
pub fn get_mint_score(mint_account, token_badge) -> Result<MintScore> {
    if is_permissionless_supported_quote_mint(mint_account)? { return Ok(MintScore::Permissionless); }
    ...  // otherwise a token badge (from Meteora's access-registry) is required
}
fn is_permissionless_supported_quote_mint(mint_account) -> Result<bool> {
    let mint_info = mint_account.to_account_info();
    if *mint_info.owner == Token::id() { return Ok(true); }   // <- every classic SPL Token mint
    // Token-2022: only MetadataPointer / TokenMetadata / zero-fee TransferFeeConfig without authority
    ...
}
```

`ix_create_config.rs` requires `mint_score >= MintScore::PermissionedWithoutTransferFee`, and `Permissionless`
is the highest score, so `create_config` with any classic SPL mint passes. Pool init
(`validate_quote_mint_on_pool_init`) uses the same score. The SDK mirrors it (`isSupportedQuoteMint`): the only
quote mints that need a badge are Token-2022 mints with other extensions, and the Token-2022 native mint is refused.

## 2. Mainnet simulations (simulateTransaction, sigVerify off, replaceRecentBlockhash on, RPC solana-rpc.publicnode.com)

Simulated fee payer `9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM` (funded system account). Simulated trader
`7imnGYfCovXjMWKdbQvETFVMe72MQDX4S5zW4GFxMJME` (system account holding cbBTC). Nothing was sent.
cbBTC `cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij`: owner `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`, decimals 8.
All instructions built by `src/launch/dbc.js` (the same builders the launcher uses), curve = `curveParams()` defaults.

| # | Transaction | Size | Result |
|---|---|---|---|
| 1 | `create_config`, quote = cbBTC, our curve and 2% fee | 639 B | err null, 30,235 CU |
| 2 | create a fresh classic SPL mint (8 decimals) + `create_config` quoting it, one tx | 831 B | err null, 30,578 CU |
| 3 | `create_config` (cbBTC) + `initialize_virtual_pool_with_spl_token` (new coin), one tx | 1036 B | err null, 129,018 CU |
| 4 | under live cbBTC config `B9iENFL8p6YftYUbnYY6YWyecbJUQoLMwzRCpLa3Rin`: new coin + buy 100,000 sats + sell 1,000 coins + partner `claim_trading_fee`, one tx | 1171 B | err null, 224,970 CU |
| 5 | `buildLaunchTx()` output (creator pays, coin mint pre signed by the app) under the config in 4 | | err null |

Config + coin + buy + sell + claim in a single tx is 1447 B (over the 1232 B limit), hence the split into 3 and 4.
The post state of the pool in a create + buy simulation was read back (`accounts` option), decoded with the
launcher's decoder and run through `poolView`/`quoteSwap`: base mint matched, reserve, fees and price decoded.

Mainnet already has 173 DBC configs whose quote is cbBTC (getProgramAccounts on PoolConfig with memcmp quote_mint at
offset 8, api.mainnet-beta.solana.com), e.g. `141FaQo9pzugDRJfxYBpQgFJm5hZZyjdK8Ks4tSRgp7B`,
`B9iENFL8p6YftYUbnYY6YWyecbJUQoLMwzRCpLa3Rin`, `Dmxp4GYQy6sQMQKNSfseMfMC1w8hQWom8Mp3XAGKPvQ`,
`EFhwcU8xcrtWaobxgKJdaVkmD76EhyqGvsUyCGUD9WH`.

Log excerpt, simulation 3 (config + coin):
```
Program dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN invoke [1]
Program log: Instruction: CreateConfig
Program dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN consumed 30085 of 1399850 compute units
Program dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN success
Program dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN invoke [1]
Program log: Instruction: InitializeVirtualPoolWithSplToken
Program log: create token metadata
Program metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s invoke [2]
Program log: IX: Create Metadata Accounts v3
Program metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s success
Program dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN consumed 98783 of 1369765 compute units
Program dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN success
```
Log excerpt, simulation 4 (coin + buy + sell + claim):
```
Program log: Instruction: InitializeVirtualPoolWithSplToken
Program dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN success
Program log: Instruction: Swap
Program dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN success
Program log: Instruction: Swap
Program dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN success
Program log: Instruction: ClaimTradingFee
Program dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN success
```
Re-run any time: `node --test src/launch/launch.live.test.js` (five live simulations, skip when offline).

## 3. Curve and fee choices (defaults, all configurable)

- Supply 1,000,000,000 coins, 6 decimals, fixed, mint and metadata authority revoked (Immutable). Quote 8 decimals.
- Starting market cap 5,000,000 sats (0.05 BTC, 0.005 sats per coin). Graduation market cap 75,000,000 sats
  (0.75 BTC). Quote raised at graduation (migrationQuoteThreshold) 15,390,982 sats. Graduates to Meteora DAMM v2
  (1% pool fee), LP 100% permanently locked to the partner side.
- Trading fee 2% (`launchFeeBps` 200), flat, charged in the quote. Meteora's program keeps 20% of every trading fee.
  `creatorTradingFeePercentage` is 0 on chain: DBC's own creator claim needs the pool creator's signature, which the
  app never has. The app wallet is the config's fee claimer, claims the whole partner side and splits it itself:
  `launchCreatorShareBps` 5000 (50%) creator share (paid in native BTC to the Ordinal holder), the rest platform.
  Net to the app per trade = 1.6% of volume at the 2% setting (0.8% creator, 0.8% platform).
- No pool creation fee, no anti sniper fee scheduler, timestamp activation.
