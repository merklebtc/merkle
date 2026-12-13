# Configuration

The environment supplies only four values: `MONGO_URI`, `DEV_PRIVATE_KEY`, `RPC_URL` and `TOKEN_CA`. The host may also set `PORT`, `PUBLIC_URL` or `RAILWAY_PUBLIC_DOMAIN`. Nothing below is an env value. Every table entry is a code default. To change one, edit `src/config.js` (the first table) or add the key to the object `loadConfig` returns (the second table). Amounts in sats and lamports are whole numbers. Times are in milliseconds.

## Defaults in src/config.js

| Name | Default | What it does |
| --- | --- | --- |
| `port` | `3000` | Port the service listens on. `PORT` from the host wins when it is a positive whole number. |
| `btcNetwork` | `mainnet` | Bitcoin network. |
| `btcMinFeeRate` | `3` | Lowest fee rate in sat/vB for every Bitcoin transaction the app sends (inscriptions, payouts, Ordinal transfers). At 1 sat/vB transactions sat unconfirmed. |
| `depositConfirmations` | `2` | Confirmations a deposit needs before it counts and is minted. |
| `depositFinalConfirmations` | `6` | Confirmations after which a deposit is final and is no longer re checked for reorgs. |
| `vaultScanMs` | `60000` | How often the vault scans its addresses. |
| `minRedeemSats` | `5000n` | Smallest redemption. |
| `tokenTickMs` | `30000` | How often the BTC token loop mints for verified deposits and finishes redemptions. |
| `launchFeeBps` | `200` | Trading fee on every curve trade, in basis points (2%). Must be 25 to 9900. |
| `launchCreatorShareBps` | `5000` | Share of claimed curve fees that goes to the Ordinal holder, in basis points (50%). Must be 0 to 10000. |
| `launchTickMs` | `60000` | How often the launchpad loop runs. |
| `minPayoutSats` | `3000n` | Smallest creator fee payout sent in native BTC. |
| `ordTickMs` | `120000` | How often the Ordinals loop runs: inscribe new launches, accrue fees, pay out. |
| `deskSpreadBps` | `100` | Desk spread in basis points (1%). |
| `deskFixedSats` | `1000n` | Fixed fee per desk trade, in sats. |
| `deskFloatLamports` | `200000000n` | SOL the desk keeps as float (0.2 SOL). SOL above this is bridged to native BTC. |
| `deskTickMs` | `15000` | How often the desk loop runs. |
| `lightClientIntervalMs` | `60000` | How often the light client pulls new headers. |
| `fundTargetLamports` | `500000000n` | SOL the boot line asks you to fund in the dev wallet (0.5 SOL). |
| `topupMinLamports` | `100000000n` | Smallest SOL amount bridged to the Ordinal wallet in one go (0.1 SOL). |
| `topupTickMs` | `120000` | How often the Ordinal wallet top up check runs. |
| `schedulerLeaseMs` | `90000` | How long one instance holds the scheduler lease. Only the holder runs the loops. |
| `apiRateMax` | `300` | API requests per minute per address. |
| `apiWriteRateMax` | `30` | Deposit address, build, redeem and claim requests per minute per address. |

`loadConfig` also sets these from the environment and code, not from `DEFAULTS`: `mongoUri` (from `MONGO_URI`), `mongoDb` (`btclayer`), `devPrivateKey` (from `DEV_PRIVATE_KEY`), `solanaRpcUrl` (from `RPC_URL`, else the first public Solana RPC), `rpcIsPublic` (true when `RPC_URL` is empty), `siteUrl` (from `PUBLIC_URL`, else `https://` plus `RAILWAY_PUBLIC_DOMAIN`, else empty) and `btcEndpoints` (the public Bitcoin Esplora endpoints in `src/btc/index.js`).

## Keys each part reads, with its own default

These keys are not in `DEFAULTS`. Each part falls back to the value shown when the key is missing. To change one, add it to the config object. The three marked "same as DEFAULTS" are also in the first table.

| Part | Name | Default | What it does |
| --- | --- | --- | --- |
| vault | `depositConfirmations` | `2` | Same as DEFAULTS. |
| vault | `depositFinalConfirmations` | `6` | Same as DEFAULTS. Never lower than `depositConfirmations`. |
| vault | `vaultScanMs` | `60000` | Same as DEFAULTS. |
| vault | `reorgStrikes` | `2` | Failed re checks in a row before a deposit counts as reorged. |
| vault | `payoutStuckMs` | `7200000` | Age after which an unconfirmed payout is reported as stuck (2 hours). |
| vault | `maxFeeRate` | `500` | Highest Bitcoin fee rate, in sat/vB, the vault will pay. |
| vault | `allowNonMainnet` | off | Set to `true` to allow payouts on a network other than mainnet. |
| vault | `btcNetwork` | `mainnet` | Same as DEFAULTS. |
| token | `minRedeemSats` | `5000` | Same as DEFAULTS. |
| token | `tokenTickMs` | `30000` | Same as DEFAULTS. |
| token | `redeemMaxFeeBps` | `2000` | The most the Bitcoin fee may take from a redemption (20%). Above it nothing is burned and the redemption waits. |
| token | `tokenStrictReserveCheck` | on | When not `false`, a deposit is not minted if supply plus the deposit would pass verified vault sats. |
| launch | `launchFeeBps` | `200` | Same as DEFAULTS. |
| launch | `launchCreatorShareBps` | `5000` | Same as DEFAULTS. |
| launch | `launchInitialMcapSats` | `5000000` | Starting market cap of a curve, in sats (0.05 BTC). |
| launch | `launchMigrationMcapSats` | `75000000` | Market cap at which a coin graduates, in sats (0.75 BTC). |
| launch | `launchMinClaimSats` | `1000` | Smallest amount of curve fees the app claims in one go. |
| ordinal | `minPayoutSats` | `3000` | Same as DEFAULTS. |
| ordinal | `ordTickMs` | `120000` | Same as DEFAULTS. |
| ordinal | `ordMaxPayoutFeeBps` | `2500` | The most the Bitcoin fee may take from one fee payout (25%). |
| ordinal | `ordMaxFeeRate` | `100` | Highest Bitcoin fee rate, in sat/vB, at which the Ordinals part will inscribe or send. Above it the work waits. |
| ordinal | `ordFeeRate` | estimate | A fixed fee rate in sat/vB. Empty or 0 means use the network estimate. |
| ordinal | `ordMaxHops` | `1000` | How many spends the app follows when tracking an inscribed sat. |
| ordinal | `ordFollowUnconfirmed` | off | When true, unconfirmed spends are followed too. |
| desk | `deskSpreadBps` | `100` | Same as DEFAULTS. |
| desk | `deskFixedSats` | `1000` | Same as DEFAULTS. |
| desk | `deskFloatLamports` | `200000000` | Same as DEFAULTS. |
| desk | `deskRebalanceThresholdLamports` | `100000000` | SOL above the float that must build up before a bridge starts (0.1 SOL). |
| desk | `deskKeepLamports` | `20000000` | SOL the dev wallet always keeps for fees and rent (0.02 SOL). The Ordinal wallet top up uses the same default. |
| desk | `deskMinBridgeLamports` | `100000000` | Smallest SOL amount bridged in one go (0.1 SOL). |
| desk | `deskComputeUnits` | `60000` | Compute unit limit on a swap transaction. |
| desk | `deskPriorityMicroLamports` | `50000` | Priority fee, in micro lamports per compute unit, on a swap transaction. |
| desk | `deskTickMs` | `15000` | Same as DEFAULTS. |
| desk | `deskQuoteTtlMs` | `30000` | How long a quote stays valid. |
| desk | `relayBaseUrl` | `https://api.relay.link` | Relay address used to bridge SOL to native BTC. |
| desk | `relayApiKey` | empty | Optional Relay API key. |
| light client | `lightClientIntervalMs` | `60000` | Same as DEFAULTS. |
| light client | `lightClientGapMs` | `250` | Smallest gap between requests to one Bitcoin endpoint. |
| light client | `lightClientParallel` | `4` | Header batches fetched at once, capped by the number of endpoints. |
| light client | `lightClientMaxHeaders` | `20000` | Most headers added in one sync. |
| light client | `lightClientMaxReorg` | `144` | Deepest reorg, in blocks, the client will follow. |
| solana | `solPriorityMicroLamports` | `20000` | Priority fee, in micro lamports per compute unit, on app transactions. |
| solana | `solComputeUnits` | `200000` | Compute unit limit on app transactions. |
| solana | `solMemoScanLimit` | `1000` | How many recent signatures are searched for an existing memo before a send is retried. |

Not configurable: the price check in `src/desk/price.js` needs at least two sources and refuses when they differ by more than 150 basis points. The light client checkpoint is fixed in `src/lightclient/index.js`.
