# API

Source: `src/api/index.js`. All routes sit under `/api`.

## Conventions

* Every response has `Cache-Control: no-store`.
* Amounts are decimal strings (sats, lamports, token units). In requests you may send an amount as a string of digits or as a safe integer.
* Addresses, signatures and transaction ids are strings. In the examples below an address is shown as a run of the letter x.
* Every error has one shape: `{ "error": "short plain sentence" }`.
* Bodies are JSON, at most 20 kb.
* Solana wallet and coin addresses must be base58 and decode to 32 bytes. Solana transaction signatures must be base58 and decode to 64 bytes.

Rate limits are per client address, per minute. Reads: 300. Writes: 30. The routes that count as writes are `GET /api/deposit/:pubkey`, `POST /api/redeem`, `POST /api/launch/build`, `POST /api/launch/confirm`, `POST /api/trade/build`, `POST /api/desk/build` and `POST /api/ordinals/claim`. A write route also counts against the read limit. Over the limit gives 429 with a `Retry-After` header.

## The gate

These routes answer 409 `This opens once the coin is live` until the coin's CA is on the site, or when the part behind them does not exist yet (no dev wallet): deposit, redeem, launch build, launch confirm, trade build, desk quote, desk build, ordinal claim. Input is validated first, so bad input gives 400 even while the gate is closed. All other routes answer normally.

## Errors that can come from any route

| Status | Error | When |
| --- | --- | --- |
| 400 | `That request is not valid` | The JSON body cannot be parsed, or it is over 20 kb. Also any error code starting with `DESK_` or `BAD_` that has no sentence of its own. |
| 404 | `Not found` | No such route. |
| 429 | `Too many requests, slow down` | Rate limit. |
| 503 | `That could not be completed right now` | Any failure not listed for the route. The detail goes to the log only. |

---

## GET /api/health

Health of the whole service.

No request fields.

```json
{
  "ok": true,
  "storage": "mongo",
  "active": true,
  "modules": {
    "lightClient": { "checkpoint": { "height": 975744, "hash": "xxxxxxxx" }, "tip": { "height": 975800, "hash": "xxxxxxxx", "time": 1765400000, "chainwork": "123456" }, "syncing": false, "lastSyncAt": 1765400000000, "lastError": null, "headersAdded": 56, "reorgs": 0 },
    "vault": { "running": false, "reserveAddress": "bc1qxxxxxxxx", "depositConfirmations": 2, "depositFinalConfirmations": 6 },
    "token": { "mint": "xxxxxxxx", "minRedeemSats": "5000", "credited": 0, "redeemed": 0, "error": null },
    "launcher": { "coins": 0, "feeBps": 200, "creatorShareBps": 5000 },
    "ordinals": { "network": "mainnet", "address": "bc1pxxxxxxxx", "scheme": "xxxxxxxx", "rootPublicKey": "xxxxxxxx", "inscribed": 1 },
    "desk": { "spreadBps": 100, "fixedSats": "1000", "floatTargetLamports": "200000000", "inFlight": [], "state": "running" }
  },
  "scheduler": {
    "holding": true,
    "tasks": [ { "name": "vault", "everyMs": 60000, "runs": 3, "running": false, "lastOkAt": 1765400000000 } ]
  },
  "topUp": { "state": "short", "needLamports": "100000000", "at": 1765400000000 }
}
```

* `modules` holds each part's own `status()`. A part with no wallet is left out. A part whose status fails is `{ "error": "..." }`.
* `scheduler.tasks[]` may also carry `lastError` and `lastErrorAt` when a pass failed.
* `topUp` appears only after the Ordinal wallet top up has run once. `state` is `short` (with `needLamports`) or `sent` (with `lamports`).
* The part shapes are shown in short form. Fields that are zero or empty are left out by some parts.

Errors: none of its own (503 if a read fails).

## GET /api/coin

The project's own coin, once its CA is on the site.

No request fields.

```json
{ "ca": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "ticker": "XXXX", "buyUrl": "https://raydium.io/launchpad/token/?mint=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" }
```

Before the CA is set, or while its on chain metadata cannot be read, the body is `{}`.

## GET /api/state

One call for the front page.

No request fields.

```json
{
  "active": true,
  "bitcoin": { "height": 975800, "hash": "xxxxxxxx", "time": 1765400000, "chainwork": "123456789" },
  "reserves": { "sats": "250000", "creditedSats": "200000", "paidOutSats": "0" },
  "token": {
    "mint": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "redeemAddress": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "supply": "200000",
    "verifiedSats": "250000",
    "ok": true
  },
  "desk": { "spreadBps": 100, "fixedSats": "1000", "floatTargetLamports": "200000000", "inventorySats": "50000", "solFloatLamports": "300000000", "inFlight": [], "state": "running" }
}
```

* `bitcoin` is left out until the light client has a tip.
* `token` is left out until the BTC token mint exists. `redeemAddress` is the wallet to send the BTC token to when redeeming.
* When supply is above verified sats, `token` also has `shortfall` (string) and, after a reorg, `reorged` (array of deposit ids). `ok` is then `false`.
* `desk` is left out when there is no dev wallet.

## GET /api/btc/tip

The light client's verified tip.

```json
{ "height": 975800, "hash": "xxxxxxxx", "time": 1765400000, "chainwork": "123456789" }
```

The body is `{}` until the first sync has stored a tip.

## GET /api/btc/proof/:txid

An SPV proof for one Bitcoin transaction, checked against a header the light client verified itself.

| Field | Where | Rule |
| --- | --- | --- |
| `txid` | path | 64 hex characters. Upper case is accepted and lowered. |

```json
{
  "ok": true,
  "txid": "xxxxxxxx",
  "blockHash": "xxxxxxxx",
  "height": 975790,
  "confirmations": 11,
  "proof": { "pos": 1523, "siblings": ["xxxxxxxx", "xxxxxxxx"] },
  "headerHex": "xxxxxxxx",
  "merkleRoot": "xxxxxxxx"
}
```

Errors:

| Status | Error |
| --- | --- |
| 400 | `That transaction id is not valid` |
| 404 | `There is no proof for that transaction yet` (not found, not confirmed, block not in the verified chain, or the proof does not match) |

## GET /api/reserves

The vault's reserve address and its coins.

```json
{
  "address": "bc1qxxxxxxxx",
  "sats": "250000",
  "creditedSats": "200000",
  "paidOutSats": "0",
  "utxos": [
    { "txid": "xxxxxxxx", "vout": 0, "sats": "250000", "address": "bc1qxxxxxxxx", "height": 975790, "verified": true }
  ]
}
```

* `sats` counts verified coins only.
* A utxo can also carry `reorged: true` (its block left the best chain) or `pendingChange: true` (change from a payout not yet confirmed). `height` is `null` while unconfirmed.
* `reorgedSats` (string) is present only when it is above zero.
* `utxos` is `[]` when there is nothing.

## GET /api/deposit/:pubkey

The Taproot deposit address for a Solana wallet. BTC sent there is minted to that wallet as BTC token once the deposit is verified.

| Field | Where | Rule |
| --- | --- | --- |
| `pubkey` | path | Solana wallet address. |

```json
{ "address": "bc1pxxxxxxxx", "confirmations": 2 }
```

`confirmations` is how many Bitcoin confirmations a deposit needs before it counts.

Errors:

| Status | Error |
| --- | --- |
| 400 | `That wallet address is not valid` |
| 409 | `This opens once the coin is live` |

## POST /api/redeem

Turn BTC token back into native BTC.

How the user does it:

1. Read `token.redeemAddress` from `GET /api/state`.
2. Send BTC token (at least the minimum, 5000 sats by default) from their wallet to that address in one Solana transaction. The transaction must carry a memo of exactly `redeem:<bitcoin address>`.
3. Post the Solana transaction signature and the same Bitcoin address to this route.

The app checks the transaction on chain, burns the token and pays the BTC. The Bitcoin network fee comes out of the redeemed amount. Posting the same signature again with the same address returns the current state. If the fee is too high or the vault cannot pay yet, nothing is burned and the answer is `state: "received"` with `waiting`. The app retries on its own.

| Field | Rule |
| --- | --- |
| `signature` | Required. Solana transaction signature, base58, 64 bytes. |
| `btcAddress` | Required. A valid Bitcoin mainnet address. |

```json
{
  "id": "redeem:xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "sats": "10000",
  "state": "paid",
  "btcAddress": "bc1qxxxxxxxx",
  "burnSignature": "xxxxxxxx",
  "txid": "xxxxxxxx",
  "sentSats": "9700",
  "feeSats": "300"
}
```

* `state` is `received` (accepted, not yet paid) or `paid`.
* While `received`, `burnSignature` and `txid` are `null`, and `waiting` may be present with a code such as `FEE_OVER_CAP`, `AMOUNT_TOO_SMALL` or `INSUFFICIENT_FUNDS`.
* `sentSats` and `feeSats` appear once paid. `sentSats` plus `feeSats` equals `sats`.

Errors:

| Status | Error | When |
| --- | --- | --- |
| 400 | `That transaction signature is not valid` | Bad signature format. |
| 400 | `That Bitcoin address is not valid` | Bad address. |
| 400 | `That transaction was not found` | Not on Solana yet. |
| 400 | `That transaction did not succeed` | The Solana transaction failed. |
| 400 | `The memo on that transaction does not match the Bitcoin address` | Memo missing, not unique, or a different address. |
| 400 | `No token transfer was found in that transaction` | No BTC token reached the redeem address. |
| 400 | `That amount is below the minimum` | Under the minimum redeem amount. |
| 400 | `That transaction was already used` | Signature already redeemed to a different address. |
| 409 | `This opens once the coin is live` | Gate closed. |

## GET /api/coins

Launched coins, newest first.

| Field | Where | Rule |
| --- | --- | --- |
| `limit` | query | Optional whole number, 1 to 200, default 50. Anything else gives 50. |

```json
{
  "coins": [
    {
      "mint": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "pool": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "name": "Example",
      "symbol": "EXM",
      "uri": "https://example.com/meta.json",
      "creator": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "config": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "signature": "xxxxxxxx",
      "slot": 300000000,
      "time": 1765400000000
    }
  ]
}
```

`coins` is `[]` when there are none. `time` is in milliseconds. `config` is the curve config address.

## GET /api/coins/:mint

One coin with live curve numbers.

| Field | Where | Rule |
| --- | --- | --- |
| `mint` | path | Solana address. |

```json
{
  "mint": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "pool": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "name": "Example",
  "symbol": "EXM",
  "uri": "https://example.com/meta.json",
  "creator": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "config": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "signature": "xxxxxxxx",
  "slot": 300000000,
  "time": 1765400000000,
  "priceMicroSats": "5000000",
  "priceSats": "5",
  "marketCapSats": "5000000",
  "reserveSats": "100000",
  "thresholdSats": "70000000",
  "progressBps": "14",
  "progress": 0.0014,
  "graduated": false
}
```

* `priceSats` is sats per whole coin as a decimal string. `priceMicroSats` is the same times one million.
* `progressBps` is progress to graduation in basis points (string). `progress` is the same as a number from 0 to 1.

Errors:

| Status | Error |
| --- | --- |
| 400 | `That coin address is not valid` |
| 404 | `That coin was not found` |

## POST /api/launch/build

Builds the transaction that creates a coin. The creator signs it and pays.

| Field | Rule |
| --- | --- |
| `creator` | Required. Solana wallet address. |
| `name` | Required. String, 1 to 32 characters, not blank. It is trimmed. |
| `symbol` | Required. 1 to 10 letters or digits. |
| `uri` | Required. An https, ipfs or ar address, at most 200 characters. |

```json
{ "tx": "base64 transaction", "mint": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "pool": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" }
```

`tx` is a versioned transaction, already signed by the new coin's mint key. The creator signs it, sends it, then calls confirm.

Errors:

| Status | Error |
| --- | --- |
| 400 | `That wallet address is not valid` |
| 400 | `The name must be 1 to 32 characters` |
| 400 | `The ticker must be 1 to 10 letters or numbers` |
| 400 | `The details link must be an https, ipfs or ar address of at most 200 characters` |
| 409 | `This opens once the coin is live` |

## POST /api/launch/confirm

Records a launch after the creator's transaction landed.

| Field | Rule |
| --- | --- |
| `mint` | Required. The `mint` from build. |
| `signature` | Required. Solana signature of the creator's transaction. |

Response: the coin record, as in the `GET /api/coins` list. Calling it again for the same mint returns the same record.

Errors:

| Status | Error |
| --- | --- |
| 400 | `That coin address is not valid` |
| 400 | `That transaction signature is not valid` |
| 409 | `This opens once the coin is live` |
| 503 | `That could not be completed right now` (unknown mint, transaction not found or failed, or the pool does not match) |

## POST /api/trade/build

Quotes and builds a buy or sell on a coin's curve. The user signs and sends.

| Field | Rule |
| --- | --- |
| `mint` | Required. Coin address. |
| `user` | Required. The trader's Solana wallet address. |
| `side` | Required. `buy` or `sell`. |
| `amount` | Required. Whole number above zero. For `buy` it is sats of BTC token to spend. For `sell` it is coin base units (6 decimals) to sell. |
| `slippageBps` | Optional. Whole number 0 to 5000. Default 100. |

```json
{
  "quote": {
    "mint": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "side": "buy",
    "amountIn": "100000",
    "amountOut": "20000000000",
    "minOut": "19800000000",
    "feeSats": "2000",
    "inUnit": "sats",
    "outUnit": "coin"
  },
  "tx": "base64 transaction"
}
```

`inUnit` and `outUnit` swap on a sell (`coin` in, `sats` out).

Errors:

| Status | Error |
| --- | --- |
| 400 | `That coin address is not valid` |
| 400 | `That wallet address is not valid` |
| 400 | `Choose buy or sell` |
| 400 | `That amount is not valid` |
| 400 | `That slippage is not valid` |
| 409 | `This opens once the coin is live` |
| 503 | `That could not be completed right now` (unknown coin, or the coin has graduated) |

## GET /api/desk/quote

A fixed price quote for swapping SOL and BTC token against the desk. Valid for 30 seconds.

The desk flow as the user performs it:

1. `GET /api/desk/quote` with a side and one amount.
2. `POST /api/desk/build` with the `quoteId` and the exact amount the user pays.
3. The user signs the returned transaction (the desk has already signed its side) and sends it before `lastValidBlockHeight` passes. Both sides move in the one transaction.

| Field | Where | Rule |
| --- | --- | --- |
| `side` | query | Required. `buy` (user pays SOL, gets BTC token) or `sell` (user pays BTC token, gets SOL). |
| `solLamports` | query | Whole number above zero. Give this or `sats`, not both. |
| `sats` | query | Whole number above zero. Give this or `solLamports`, not both. |

```json
{
  "quoteId": "xxxxxxxxxxxxxxxxxxxxxxxx",
  "side": "buy",
  "sats": "99000",
  "lamports": "1000000000",
  "feeBps": 100,
  "fixedSats": "1000",
  "satsPerSol": "100000000000",
  "expiresAt": 1765400030000,
  "inventorySats": "500000",
  "maxSats": "500000"
}
```

* `sats` and `lamports` are both always set: what the user receives and pays, in the right order for the side.
* `satsPerSol` is scaled by one million.
* `maxSats` is the largest size the desk can fill right now.

Errors:

| Status | Error |
| --- | --- |
| 400 | `Choose buy or sell` |
| 400 | `Give one amount, in lamports or in sats` |
| 400 | `That amount is below the minimum` |
| 400 | `That is more than is available right now` |
| 400 | `The price is not available right now` (fewer than two price sources, or they disagree) |
| 409 | `This opens once the coin is live` |

## POST /api/desk/build

Builds the swap transaction for a quote.

| Field | Rule |
| --- | --- |
| `user` | Required. The user's Solana wallet address. |
| `side` | Required. `buy` or `sell`. Must match the quote. |
| `amount` | Required. Whole number above zero. What the user pays: lamports on `buy`, sats on `sell`. Must equal the quote exactly. |
| `quoteId` | Required. String of 4 to 80 characters, from the quote. |

```json
{
  "tx": "base64 transaction",
  "quoteId": "xxxxxxxxxxxxxxxxxxxxxxxx",
  "side": "buy",
  "sats": "99000",
  "lamports": "1000000000",
  "lastValidBlockHeight": 300000150
}
```

One transaction is built per quote. Ask for a new quote to try again.

Errors:

| Status | Error |
| --- | --- |
| 400 | `That wallet address is not valid` |
| 400 | `Choose buy or sell` |
| 400 | `That amount is not valid` |
| 400 | `That quote was not found` |
| 400 | `That quote has expired, ask for a new one` |
| 400 | `That quote was already used, ask for a new one` |
| 400 | `That does not match the quote` |
| 400 | `That is more than is available right now` |
| 409 | `This opens once the coin is live` |

## GET /api/ordinals/:mint

The Ordinal inscribed for a coin and what it has earned.

| Field | Where | Rule |
| --- | --- | --- |
| `mint` | path | Solana address. |

```json
{
  "mint": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "inscriptionId": "xxxxxxxxi0",
  "seq": 3,
  "holder": "bc1pxxxxxxxx",
  "claimTxid": "xxxxxxxx",
  "accruedSats": "4000",
  "paidSats": "12000",
  "payouts": [ { "txid": "xxxxxxxx", "sats": "12000", "time": 1765400000000 } ]
}
```

* `holder` is the Bitcoin address that holds the inscription now. It is left out while the app itself holds it, and when the holder cannot be read.
* `burned: true` replaces `holder` if the inscribed sat was spent to fees.
* `claimTxid`, `accruedSats`, `paidSats`, `payouts` and `payoutWaiting` (a code such as `FEE_OVER_CAP`) appear only when they have a value.

Errors:

| Status | Error |
| --- | --- |
| 400 | `That coin address is not valid` |
| 404 | `That coin has no Ordinal yet` |

## POST /api/ordinals/claim

The coin's creator takes the Ordinal into their own Bitcoin address. Until then the app holds it.

The creator signs this exact text with their Solana wallet (message signing, no transaction):

```
claim-ordinal:<mint>:<btc address>
```

| Field | Rule |
| --- | --- |
| `mint` | Required. Coin address. |
| `btcAddress` | Required. A valid Bitcoin mainnet address. |
| `signature` | Required. The ed25519 signature of the text above by the coin's creator, as base58, hex or base64. 64 to 200 characters. |

```json
{ "inscriptionId": "xxxxxxxxi0", "txid": "xxxxxxxx", "btcAddress": "bc1pxxxxxxxx" }
```

Sending the same claim again re broadcasts the saved transaction and returns the same answer.

Errors:

| Status | Error |
| --- | --- |
| 400 | `That coin address is not valid` |
| 400 | `That Bitcoin address is not valid` |
| 400 | `That signature does not match the creator of the coin` |
| 400 | `That coin has no Ordinal yet` |
| 400 | `That Ordinal was already claimed` |
| 400 | `That Ordinal has already moved` |
| 400 | `Bitcoin fees are too high right now` |
| 400 | `There is not enough balance for that right now` |
| 409 | `This opens once the coin is live` |

---

## Other routes served by the same process

These are not under `/api`. They sit in front of the API.

* `GET /token.png` and `GET /token.json`: the project coin's image and token details.

## $MERKLE holders

The protocol half of every launchpad fee is paid to $MERKLE holders in the BTC token (1 unit = 1 sat), every 30 minutes, pro rata by balance. Wallets need at least 100,000 $MERKLE; shares under 500 sats wait for the next round. Pool and program accounts are skipped.

* `GET /api/holders` -> `{ paidSats, holdersPaid, rounds, lastRoundAt, last }`
* `GET /api/holders/:owner` -> `{ owner, paidSats, payments: [{ round, sats, signature, at }] }`

## Perps

Long or short BTC and SOL against USD, up to 5x, with BTC token margin (1 unit = 1 sat). Margin goes into the app wallet's BTC token account in a transaction the user signs. Payouts come back from that account.

| Route | Body / params | Answer |
|---|---|---|
| `GET /api/perps/markets` | | `{ markets: [{ market, priceUsd }], btcUsd, maxLeverage, minMarginSats, maxMarginSats, feeBps, maintenanceBps, maxPayoutMult }` |
| `POST /api/perps/open` | `{ user, market: 'BTC'\|'SOL', side: 'long'\|'short', marginSats, leverage }` | `{ id, tx, quote: { market, side, leverage, marginSats, entryUsd, sizeUsd, liqUsd, feeSats, expiresAt } }`. `tx` is base64 and unsigned; the user signs and sends it. |
| `POST /api/perps/confirm` | `{ id, signature }` | the position (see below). The tick also confirms on its own by reading the house token account's history. |
| `GET /api/perps/positions/:owner` | | `{ owner, positions: [position] }`, newest first |
| `POST /api/perps/close` | `{ id, signature }` where `signature` is the wallet's signMessage of `merkle-perp-close:<id>` (base58, base64, hex or a 64 number array) | the position, now `closed` |

Position: `{ id, user, market, side, leverage, marginSats, feeSats, entryUsd, sizeUsd, liqUsd, btcUsd, createdAt, status }` plus
- `pending`: `expiresAt`
- `open`: `openSig, openedAt, markUsd, equitySats, pnlSats` (live fields only when prices answer)
- `closed` / `liquidated`: `openSig, openedAt, markUsd, equitySats, pnlSats, payoutSats, payoutSig, closedAt`
- `refunded`: `openSig, refundSats, refundSig, closedAt`

Rules (config overrides in brackets): minimum margin 5,000 sats (`perpsMinMarginSats`); leverage whole 1 to 5 (`perpsMaxLeverage`); fee 0.1% of notional at open, taken from margin, and 0.1% at close, taken from the payout (`perpsFeeBps`); liquidated when equity falls to 10% of margin after fee (`perpsMaintenanceBps`), paying nothing; payout capped at 5x margin (`perpsMaxPayoutMult`); a quote lives 20 s (`perpsQuoteTtlMs`), a margin transaction landing more than 5 s after that is refunded in full; open positions may promise at most 50% of the house BTC token balance (`perpsHouseRiskBps`). Prices are the median of Coinbase, Kraken, Binance US and Jupiter, refused when fewer than two answer or they spread over 1.5% (503). Tick every 10 s (`perpsTickMs`).

Math: `sizeUsd = (margin - fee) / 1e8 * btcUsd * leverage`, `pnlUsd = sizeUsd * (mark / entry - 1)` (negated for shorts), `equitySats = margin - fee + pnlUsd / btcUsdNow * 1e8`, `pnlSats = equitySats - (margin - fee)`.

Records (insert only): `perp:intent`, `perp:sig`, `perp:pos`, `perp:close` (written before any payment), `perp:paid`. Payments carry the memos `perp:close:<id>` and `perp:refund:<id>`, so a retry never pays twice.

Open refuses with 400 `Not enough BTC in this wallet for that margin` when the wallet's BTC token balance is below the margin, before anything is signed.

## Proof of reserves and liabilities

Every BTC token balance on Solana is a leaf in a Merkle sum tree. Each snapshot reads every token account of the BTC mint at one slot and is kept only when the balances add up to the on chain supply. Its root is posted on Solana from the app wallet in a memo `merkle-por:<k>:<root hash>:<liabilities sats>:<reserve sats>:<bitcoin height>`. A new snapshot is taken when the root or the reserves change, and at least every 6 hours (`solvencyRefreshMs`). Tick every hour (`solvencyTickMs`). Posting can be turned off with `solvencyAnchor: false`.

Tree rules:
* leaf = sha256(0x00 || owner 32 bytes || amount u64 big endian)
* node = sha256(0x01 || left hash || left sum u64 BE || right hash || right sum u64 BE), sum = left + right
* leaves ordered by owner bytes, one leaf per owner; an odd last node is carried up unchanged
* a path step `{ hash, sum, side }`: `side` is where the sibling sits, `L` or `R`

| Route | Answer |
|---|---|
| `GET /api/reserves/proof` | the latest snapshot: `{ k, slot, at, root: { hash, sum }, liabilitiesSats, supplySats, reserveSats, btcHeight, btcHash, holders, solvent, anchor: { signature, memo } }`, or `{}` before the first |
| `GET /api/reserves/proof/:owner?k=` | `{ snapshot, proof: { owner, amount, index, path } }` for the latest snapshot or snapshot `k`. 404 when the wallet held no BTC token then |
| `GET /api/reserves/proof/history?limit=` | `{ snapshots: [snapshot] }`, newest first, up to 500 |
| `GET /api/reserves/snapshots/:k` | `{ snapshot, leaves: [[owner, sats]] }`, every leaf, to rebuild the root |

Records (insert only): `solvency:snap`, `solvency:leaves`, `solvency:anchor`.

## Mining

A round follows each Bitcoin block. The job carries the newest `miningHeaders` (6) verified headers and the inclusion proof of the newest vault deposit. The miner checks them and builds:

* seal = sha256("merkle-mine-v1" || height u32 LE || tip block hash || deposit merkle root), hashes in internal byte order, root all zero when there is no deposit
* share = sha256d(seal || wallet 32 bytes || nonce u64 LE), counts when it starts with at least `bits` zero bits; weight 2^(bits minus minBits)

At close the pot (`miningSatsPerBlock`, 500, or what is left of the funded pool, never more than the desk holds above what it owes) is split by weight; wallets holding 100,000 $MERKLE count 1.5x (`miningBoostBps`). Credits are paid in BTC on Solana every hour (`miningPayEveryMs`) once a wallet passes 1,000 sats (`miningMinPayoutSats`), each with memo `mine:<batch>:<wallet>`. Each paid round's credits form a Merkle sum tree, posted as `merkle-mine:<height>:<root>:<sats>`. The pool is funded by the owner (SOL bridged to the vault, or desk BTC moved in) and the desk never sells pool BTC.

| Route | Answer |
|---|---|
| `GET /api/mine/job` | `{ height, headers, proof: { txid, pos, siblings, headerHex, height } \| null, minBits, maxBits, openedAt }` |
| `POST /api/mine/share` | body `{ user, height, nonce, bits }` -> `{ ok, height, weight, yours, total }`. 409 when a new block arrived; 400 with `code` MINE_LOW, MINE_DUP, MINE_BITS, MINE_NONCE, MINE_SELF, MINE_FULL, MINE_BAD_USER |
| `GET /api/mine/round?wallet=` | `{ height, potSats, poolSats, minBits, miners, work, top, you? }` |
| `GET /api/mine/rounds?limit=` | `{ rounds: [{ height, potSats, miners, work, root, anchor? }] }` |
| `GET /api/mine/wallet/:wallet` | `{ work, share, earnedSats, paidSats, owedSats, boosted, minPayoutSats }` |
| `GET /api/mine/proof/:height/:wallet` | `{ round, proof }` |
| `GET /api/mine/stats` | `{ rounds, miners, poolSats, fundedSats, earnedSats, paidSats, live }` |

## Cash out to cbBTC on Solana

Send BTC token to the redeem account with the memo `redeem-cbbtc:<your Solana wallet>`, then `POST /api/redeem/cbbtc { signature, recipient }`. The minimum is 20,000 sats (`cbbtcMinSats`). Before anything is burned a Relay quote must be possible with a Bitcoin fee within 6,000 sats (`cbbtcFeeBudgetSats`). The token is burned, then the vault signs Relay's PSBT: only free reserve coins, never more to others than asked, and a fee no higher than the redeemed sats minus what Relay receives. The amount is quoted twice so the user keeps all but the real Bitcoin fee plus 300 sats. The signed transaction is saved before broadcast (`vault:paytx` under `cbtc:<signature>`), so a retry rebroadcasts it and never pays twice. Answer: `{ id, sats, state, recipient, burnSignature, txid, sentSats, cbbtcSats }`; `state` is `received` (with `waiting`), `burned` or `paid`. cbBTC lands after one Bitcoin confirmation.
