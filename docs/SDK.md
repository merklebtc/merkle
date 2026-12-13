# Merkle SDK

One file, no dependencies, browsers and Node 18+. Served by the app at `/sdk/merkle.js` (source: `public/sdk/merkle.js`).

```js
import { Merkle } from 'https://merklebtc.fun/sdk/merkle.js';
const m = new Merkle(); // { baseUrl, fetch, timeoutMs } optional
```

Every write returns an unsigned Solana transaction (base64) for the user's wallet to sign; the SDK never holds a key. Amounts are strings: sats, lamports, coin base units (6 decimals). Errors throw `MerkleError` with `status` and the response `body`.

| Area | Methods |
| --- | --- |
| Network | `health()`, `state()`, `token()` |
| Bitcoin | `bitcoinTip()`, `bitcoinProof(txid)`, `reserves()` |
| BTC on Solana | `depositAddress(wallet)`, `redeem({ signature, btcAddress })`, `balance(owner, coinMint?)` |
| Desk | `deskQuote({ side, solLamports \| sats })`, `deskBuild({ user, side, amount, quoteId })`, `swap({ user, side, solLamports \| sats })` |
| Launchpad | `coins({ limit })`, `coin(mint)`, `launchBuild({ creator, name, symbol, uri })`, `launchConfirm({ mint, signature })`, `tradeBuild({ mint, side, amount, user, slippageBps })` |
| Ordinals | `ordinal(mint)`, `claimOrdinal({ mint, btcAddress, signature })`, `Merkle.ordinalClaimMessage(mint, btcAddress)` |
| Holders | `holders()`, `holderEarnings(owner)` |
| Cash out to cbBTC | `redeemCbbtc({ signature, recipient })` |
| Mining | `mineJob()`, `mineShare({ user, height, nonce, bits })`, `mineRound(wallet)`, `mineRounds(limit)`, `mineWallet(wallet)`, `mineProof(height, wallet)` |
| Proof of reserves | `reservesProof()`, `reservesHistory(limit)`, `liabilityProof(owner, k)`, `snapshotLeaves(k)`, `verifyMyBalance(owner, k)`, `verifySnapshot(k)`; standalone `verifyLiabilityProof(proof, root)`, `rootOfLeaves(leaves)` |
| Perps | `perpMarkets()`, `perpOpen({ user, market, side, marginSats, leverage })`, `perpConfirm({ id, signature })`, `perpPositions(owner)`, `perpClose({ id, signature })`, `Merkle.perpCloseMessage(id)` |

Route details and response shapes: docs/API.md. Human docs: `/docs`, developer page: `/developers`.

## Check your BTC is counted

```js
import { Merkle } from 'https://merklebtc.fun/sdk/merkle.js';
const m = new Merkle();
const r = await m.verifyMyBalance('YourSolanaWallet');
// { ok: true, sats: '30000', k: 12, liabilitiesSats, reserveSats, solvent: true, anchor: { signature, memo } }
const all = await m.verifySnapshot(r.k); // rebuilds the whole tree from every leaf: { ok: true, root }
```

Both checks hash in your own runtime with WebCrypto. Nothing is taken on trust but the leaves, which anyone can compare with the chain at the snapshot's slot.
