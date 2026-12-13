# Merkle

The quantum proof Bitcoin liquidity layer for Solana, where every token launches against trustlessly verified native BTC and is inscribed on Bitcoin as a yield bearing Ordinal.

This is one Node.js service (Node 22, plain JavaScript, ESM). It serves the public API, runs the background loops, and keeps all of its data and its own keys in MongoDB.

## Parts

* Vault: real BTC in Taproot addresses the app controls, one deposit address per Solana wallet plus a reserve address.
* Light client: a Bitcoin SPV client that checks proof of work, linkage and difficulty for every header, and a Merkle proof for every deposit.
* BTC token: one SPL token on Solana, 8 decimals, 1 unit = 1 sat. Minted only for verified deposits, burned on redemption.
* Launchpad: coins launch on a Meteora bonding curve quoted in the BTC token.
* Ordinals: each launch is inscribed on Bitcoin with a quantum safe signature. The holder of the inscription receives the creator share of fees in native BTC.
* Desk: swaps SOL for BTC token and back at the oracle price, in one transaction both sides sign.
* Mint program: a Solana program that keeps its own Bitcoin header chain and is the only thing that can mint the BTC token, after it proves a deposit onchain. Source and verified build at [merklebtc/merkle-mint](https://github.com/merklebtc/merkle-mint).
* API: Express routes under `/api`, listed in docs/API.md.

## Run

```
npm install
npm start
```

The service listens on `PORT` (default 3000).

## Env values

Only four. Everything else is a default in code (see docs/CONFIG.md).

* `MONGO_URI`: the MongoDB connection string. Without it the app runs on memory storage with public practice keys and keeps nothing.
* `DEV_PRIVATE_KEY`: the one Solana wallet you fund. Base58 secret key or a `[..]` byte array. Without it the app serves what can be read and every other part stays out.
* `RPC_URL`: Solana mainnet RPC. Without it the app uses a public RPC, which is slow and refuses some calls.
* `TOKEN_CA`: the project coin's contract address. Without it the app stays behind the gate.

The host may also set `PORT`, `PUBLIC_URL` or `RAILWAY_PUBLIC_DOMAIN`.

## What it prints at boot

* `keys created and saved: ...` the first time only, naming the keys it made (`btc-vault`, `btc-ordinal`, `pq-root`). Keys are saved insert only before first use and never overwritten.
* `dev wallet <address> holds <n> SOL. Fund it with <n> SOL. Nothing else needs funding.` The target is 0.5 SOL.
* `listening on :<port> storage=<mongo|memory> wallet=<set|not set>`.

## The gate

Nothing spends from the dev wallet or any app wallet until the coin's CA is set with `TOKEN_CA`. Until then every loop stays idle and the API routes that need the coin answer 409 `This opens once the coin is live`.

## Test

```
npm test
node scripts/test.js --live
```

`npm test` runs every `*.test.js` file on memory storage with no network. `--live` also runs the read only live checks against real Bitcoin and Solana data. Nothing is ever sent.

## More

* docs/API.md: every route, request rules, response shapes, errors.
* docs/CONFIG.md: every default and where to change it.
