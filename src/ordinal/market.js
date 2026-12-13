// Ordinals market: the creator of a coin lists its Ordinal (still held by the app) for a price in BTC on
// Solana; a buyer pays that price straight to the creator in one Solana transaction; once that payment is
// confirmed, the app sends the inscription to the buyer's Bitcoin address. The Ordinal's fee right, and
// every sat it has earned and not yet paid out, follow the inscription to the buyer.
//
// kv namespaces (insert only):
//   mkt:list  <mint>:<at>   listing { mint, seller, priceSats, signature, at } (priceSats 0 = taken down)
//   mkt:hold  <mint>:<n>    reservation { mint, buyer, btcAddress, listing, until }
//   mkt:sale  <mint>        { mint, buyer, seller, priceSats, btcAddress, signature, at }  first sale wins
//   mkt:sig   <signature>   { mint } a payment is used once
import { createPublicKey, verify as edVerify } from 'node:crypto';
import bs58 from 'bs58';

const NS = { list: 'mkt:list', hold: 'mkt:hold', sale: 'mkt:sale', sig: 'mkt:sig' };
const ALL = { limit: 100_000 };
const ED_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const MEMO = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
export const HOLD_MS = 5 * 60_000;
export const MIN_PRICE = 1_000n;
export const MAX_PRICE = 2_100_000_000_000_000n;

export class MarketError extends Error {
  constructor(code, message) { super(message); this.code = code; this.status = 400; }
}

export const listMessage = (mint, priceSats) => `list-ordinal:${mint}:${priceSats}`;
export const buyMemo = (mint, btcAddress, listingAt) => `ord-buy:${mint}:${btcAddress}:${listingAt}`;

function sigBytes(sig) {
  const s = String(sig || '').trim();
  if (/^[0-9a-fA-F]{128}$/.test(s)) return Buffer.from(s, 'hex');
  try { const b = Buffer.from(bs58.decode(s)); if (b.length === 64) return b; } catch { /* next */ }
  const b = Buffer.from(s, 'base64');
  return b.length === 64 ? b : null;
}
export function verifySigned(owner, message, signature) {
  try {
    const pub = Buffer.from(bs58.decode(owner)), sig = sigBytes(signature);
    if (pub.length !== 32 || !sig) return false;
    return edVerify(null, Buffer.from(message, 'utf8'), createPublicKey({ key: Buffer.concat([ED_SPKI, pub]), format: 'der', type: 'spki' }), sig);
  } catch { return false; }
}

/**
 * deps: storage, ordinals (creatorOf, heldByApp, sendOrdinal, forCoin), sol (getParsedTx, connection),
 * tokenMint() -> BTC token mint, validBtcAddress(a) -> bool, web3, spl, now, log
 */
export function createMarket({ storage, ordinals, sol, tokenMint, validBtcAddress, web3, spl, now = Date.now, log } = {}) {
  const L = { info: log?.info || (() => {}), warn: log?.warn || (() => {}) };
  const price = (v) => { try { const p = BigInt(String(v)); return p; } catch { return -1n; } };

  async function listing(mint) {
    const rows = (await storage.kvList(NS.list, ALL)).filter((r) => r.value.mint === mint).sort((a, b) => b.value.at - a.value.at);
    const l = rows[0]?.value;
    if (!l || BigInt(l.priceSats) <= 0n) return null;
    return l;
  }
  async function activeHold(mint) {
    const rows = (await storage.kvList(NS.hold, ALL)).filter((r) => r.value.mint === mint).sort((a, b) => b.value.n - a.value.n);
    const h = rows[0]?.value;
    return h && h.until > now() ? h : null;
  }

  async function list({ mint, priceSats, signature } = {}) {
    const creator = await ordinals.creatorOf(String(mint || ''));
    if (!creator) throw new MarketError('MKT_NO_ORDINAL', 'this coin has no Ordinal');
    const p = price(priceSats);
    if (p !== 0n && (p < MIN_PRICE || p > MAX_PRICE)) throw new MarketError('MKT_BAD_PRICE', `price must be at least ${MIN_PRICE} sats`);
    if (!verifySigned(creator, listMessage(mint, p.toString()), signature)) throw new MarketError('MKT_BAD_SIGNATURE', 'only the creator can list this Ordinal');
    if (await storage.kvGet(NS.sale, mint)) throw new MarketError('MKT_SOLD', 'this Ordinal was already sold');
    if (!(await ordinals.heldByApp(mint))) throw new MarketError('MKT_NOT_HELD', 'this Ordinal was already claimed');
    const at = now();
    const rec = { mint, seller: creator, priceSats: p.toString(), signature: String(signature), at };
    await storage.kvSet(NS.list, `${mint}:${at}`, rec);
    L.info(`[market] ${mint} ${p > 0n ? 'listed for ' + p + ' sats' : 'taken down'}`);
    return rec;
  }

  async function listings() {
    const mints = [...new Set((await storage.kvList(NS.list, ALL)).map((r) => r.value.mint))];
    const out = [];
    for (const m of mints) {
      if (await storage.kvGet(NS.sale, m)) continue;
      const l = await listing(m);
      if (l) out.push(l);
    }
    return out.sort((a, b) => b.at - a.at);
  }

  // Builds the buyer's payment: BTC token from buyer to the creator, with the sale memo. Reserves the
  // listing for this buyer for a few minutes so two people never pay for the same Ordinal.
  async function build({ mint, buyer, btcAddress } = {}) {
    const l = await listing(String(mint || ''));
    if (!l) throw new MarketError('MKT_NOT_LISTED', 'this Ordinal is not for sale');
    if (await storage.kvGet(NS.sale, mint)) throw new MarketError('MKT_SOLD', 'this Ordinal was already sold');
    if (!validBtcAddress(String(btcAddress || ''))) throw new MarketError('MKT_BAD_ADDRESS', 'not a valid Bitcoin address');
    let buyerPk;
    try { buyerPk = new web3.PublicKey(String(buyer)); } catch { throw new MarketError('MKT_BAD_BUYER', 'connect a wallet first'); }
    if (buyerPk.toBase58() === l.seller) throw new MarketError('MKT_SELF', 'this is your own Ordinal');
    if (!(await ordinals.heldByApp(mint))) throw new MarketError('MKT_NOT_HELD', 'this Ordinal is no longer available');
    const h = await activeHold(mint);
    if (h && (h.buyer !== buyerPk.toBase58() || h.btcAddress !== btcAddress)) throw new MarketError('MKT_HELD', 'someone is buying this right now, try again in a few minutes');
    if (!h) {
      const n = now();
      await storage.kvSet(NS.hold, `${mint}:${n}`, { mint, buyer: buyerPk.toBase58(), btcAddress, listing: l.at, n, until: n + HOLD_MS });
    }
    const mintPk = new web3.PublicKey(tokenMint());
    const sellerPk = new web3.PublicKey(l.seller);
    const from = spl.getAssociatedTokenAddressSync(mintPk, buyerPk, true);
    const to = spl.getAssociatedTokenAddressSync(mintPk, sellerPk, true);
    const { blockhash, lastValidBlockHeight } = await sol.connection.getLatestBlockhash('confirmed');
    const tx = new web3.Transaction({ feePayer: buyerPk, blockhash, lastValidBlockHeight });
    tx.add(
      spl.createAssociatedTokenAccountIdempotentInstruction(buyerPk, to, sellerPk, mintPk),
      spl.createTransferCheckedInstruction(from, mintPk, to, buyerPk, BigInt(l.priceSats), 8),
      new web3.TransactionInstruction({ programId: new web3.PublicKey(MEMO), keys: [], data: Buffer.from(buyMemo(mint, btcAddress, l.at), 'utf8') }),
    );
    return { tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64'), priceSats: l.priceSats, seller: l.seller };
  }

  // Checks the buyer's payment on Solana, records the sale once, then sends the Ordinal. Safe to call again.
  async function confirm({ mint, signature } = {}) {
    mint = String(mint || ''); signature = String(signature || '');
    if (!/^[1-9A-HJ-NP-Za-km-z]{60,100}$/.test(signature)) throw new MarketError('MKT_BAD_TX', 'not a transaction signature');
    let sale = await storage.kvGet(NS.sale, mint);
    if (sale && sale.signature !== signature) throw new MarketError('MKT_SOLD', 'this Ordinal was already sold');
    if (!sale) {
      const used = await storage.kvGet(NS.sig, signature);
      if (used) throw new MarketError('MKT_USED', 'this payment was already used');
      const t = await sol.getParsedTx(signature);
      if (!t) throw new MarketError('MKT_PENDING', 'payment not found yet, try again in a few seconds');
      if (t.err) throw new MarketError('MKT_FAILED', 'that payment failed on Solana');
      const memo = t.memos.map((m) => String(m).replace(/^\[\d+\]\s*/, '')).find((m) => m.startsWith(`ord-buy:${mint}:`));
      if (!memo) throw new MarketError('MKT_WRONG_TX', 'that transaction is not a purchase of this Ordinal');
      const [, , btcAddress, listingAt] = memo.split(':');
      const l = (await storage.kvGet(NS.list, `${mint}:${listingAt}`));
      if (!l || BigInt(l.priceSats) <= 0n) throw new MarketError('MKT_WRONG_TX', 'that listing does not exist');
      const paid = t.tokenTransfers.filter((x) => x.mint === tokenMint() && x.to === l.seller && t.signers.includes(x.from)).reduce((a, x) => a + x.amount, 0n);
      if (paid < BigInt(l.priceSats)) throw new MarketError('MKT_UNDERPAID', 'the payment is less than the price');
      const buyer = t.tokenTransfers.find((x) => x.mint === tokenMint() && x.to === l.seller)?.from;
      await storage.kvSet(NS.sig, signature, { mint });
      await storage.kvSet(NS.sale, mint, { mint, buyer, seller: l.seller, priceSats: l.priceSats, btcAddress, signature, at: now() });
      sale = await storage.kvGet(NS.sale, mint);
      if (sale.signature !== signature) throw new MarketError('MKT_SOLD', 'this Ordinal was already sold');
      L.info(`[market] ${mint} sold for ${l.priceSats} sats to ${buyer}, sending to ${btcAddress}`);
    }
    const r = await ordinals.sendOrdinal({ mint, btcAddress: sale.btcAddress, label: 'sale:' + signature });
    return { ...sale, txid: r.txid, inscriptionId: r.inscriptionId };
  }

  async function saleOf(mint) { return storage.kvGet(NS.sale, mint); }

  // finishes any sale whose Ordinal was not sent yet (after a restart)
  async function tick() {
    for (const { value: s } of await storage.kvList(NS.sale, ALL)) {
      try {
        const o = await ordinals.forCoin(s.mint);
        if (o && (o.holder || o.claimTxid)) continue; // already on its way
        await ordinals.sendOrdinal({ mint: s.mint, btcAddress: s.btcAddress, label: 'sale:' + s.signature });
      } catch (e) { L.warn(`[market] sending ${s.mint} waits: ${e.message}`); }
    }
  }

  // while it is for sale (or someone is paying for it) the creator can not also claim it
  async function blocksClaim(mint) { return !!((await listing(mint)) || (await activeHold(mint))); }

  return { list, listings, listing, build, confirm, saleOf, tick, blocksClaim };
}
