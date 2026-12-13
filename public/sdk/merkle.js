// Merkle SDK: build on the Bitcoin liquidity layer for Solana.
// One file, no dependencies, works in browsers and Node 18+ (global fetch).
//
//   import { Merkle } from 'https://merklebtc.fun/sdk/merkle.js';
//   const m = new Merkle();                       // defaults to https://merklebtc.fun
//   const coins = await m.coins();
//
// Every write returns an unsigned Solana transaction as base64. Sign and send it with any wallet,
// then pass the signature back where a confirm step exists. Amounts are strings: sats for BTC,
// lamports for SOL, base units for coins (6 decimals). Nothing here ever holds a key.

export class MerkleError extends Error {
  constructor(message, status, body) { super(message); this.name = 'MerkleError'; this.status = status; this.body = body; }
}

const enc = encodeURIComponent;
const str = (v) => (v === undefined || v === null ? v : String(v));

export class Merkle {
  constructor({ baseUrl = 'https://merklebtc.fun', fetch: f = globalThis.fetch, timeoutMs = 20000 } = {}) {
    if (typeof f !== 'function') throw new Error('Merkle: no fetch available, pass { fetch }');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this._fetch = (url, init) => f(url, init); // called unbound: browsers refuse fetch with another `this`
    this.timeoutMs = timeoutMs;
  }

  async _req(path, body) {
    const init = body === undefined ? { method: 'GET' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(this.timeoutMs);
    const r = await this._fetch(this.baseUrl + path, init);
    const text = await r.text();
    let j = null;
    try { j = text ? JSON.parse(text) : null; } catch { /* not json */ }
    if (!r.ok) throw new MerkleError((j && j.error) || `HTTP ${r.status}`, r.status, j);
    return j;
  }

  // ---- network ----
  health() { return this._req('/api/health'); }
  state() { return this._req('/api/state'); }
  token() { return this._req('/api/coin'); }                       // { ca, ticker, buyUrl } of $MERKLE

  // ---- Bitcoin ----
  bitcoinTip() { return this._req('/api/btc/tip'); }
  bitcoinProof(txid) { return this._req('/api/btc/proof/' + enc(txid)); }   // SPV proof checked by the light client
  reserves() { return this._req('/api/reserves'); }

  // ---- BTC on Solana (1 unit = 1 sat) ----
  depositAddress(solanaWallet) { return this._req('/api/deposit/' + enc(solanaWallet)); }   // send BTC here, get BTC tokens
  // After sending BTC tokens to state().token.redeemAddress with memo `redeem:<btcAddress>`:
  redeem({ signature, btcAddress }) { return this._req('/api/redeem', { signature, btcAddress }); }
  balance(owner, coinMint) { return this._req('/api/balance/' + enc(owner) + (coinMint ? '?mint=' + enc(coinMint) : '')); }

  // ---- SOL <-> BTC desk ----
  deskQuote({ side, solLamports, sats }) {
    const q = new URLSearchParams({ side });
    if (solLamports !== undefined) q.set('solLamports', str(solLamports));
    if (sats !== undefined) q.set('sats', str(sats));
    return this._req('/api/desk/quote?' + q.toString());
  }
  deskBuild({ user, side, amount, quoteId }) { return this._req('/api/desk/build', { user, side, amount: str(amount), quoteId }); }
  async swap({ user, side, solLamports, sats }) {             // quote + build in one call; sign the returned tx
    const q = await this.deskQuote({ side, solLamports, sats });
    const built = await this.deskBuild({ user, side, amount: side === 'buy' ? q.lamports : q.sats, quoteId: q.quoteId });
    return { quote: q, ...built };
  }

  // ---- launchpad ----
  coins({ limit = 50 } = {}) { return this._req('/api/coins?limit=' + enc(limit)); }
  coin(mint) { return this._req('/api/coins/' + enc(mint)); }
  launchBuild({ creator, name, symbol, uri }) { return this._req('/api/launch/build', { creator, name, symbol, uri }); }
  launchConfirm({ mint, signature }) { return this._req('/api/launch/confirm', { mint, signature }); }
  // side 'buy': amount in sats of BTC. side 'sell': amount in coin base units.
  tradeBuild({ mint, side, amount, user, slippageBps = 100 }) { return this._req('/api/trade/build', { mint, side, amount: str(amount), user, slippageBps }); }

  // ---- Ordinals ----
  ordinal(mint) { return this._req('/api/ordinals/' + enc(mint)); }
  // signature: the coin creator's ed25519 signature of `claim-ordinal:<mint>:<btcAddress>` (base58)
  claimOrdinal({ mint, btcAddress, signature }) { return this._req('/api/ordinals/claim', { mint, btcAddress, signature }); }
  static ordinalClaimMessage(mint, btcAddress) { return `claim-ordinal:${mint}:${btcAddress}`; }

  // ---- $MERKLE holders ----
  holders() { return this._req('/api/holders'); }
  holderEarnings(owner) { return this._req('/api/holders/' + enc(owner)); }

  // ---- perps (BTC margin, BTC payouts) ----
  perpMarkets() { return this._req('/api/perps/markets'); }
  perpOpen({ user, market, side, marginSats, leverage }) { return this._req('/api/perps/open', { user, market, side, marginSats: str(marginSats), leverage }); }
  perpConfirm({ id, signature }) { return this._req('/api/perps/confirm', { id, signature }); }
  perpPositions(owner) { return this._req('/api/perps/positions/' + enc(owner)); }
  // signature: the owner's ed25519 signature of `merkle-perp-close:<id>` (base58)
  perpClose({ id, signature }) { return this._req('/api/perps/close', { id, signature }); }
  static perpCloseMessage(id) { return `merkle-perp-close:${id}`; }

  // ---- cash out to cbBTC on Solana: send BTC token to the redeem account with memo redeem-cbbtc:<wallet> ----
  redeemCbbtc({ signature, recipient }) { return this._req('/api/redeem/cbbtc', { signature, recipient }); }

  // ---- mining ----
  mineJob() { return this._req('/api/mine/job'); }
  mineShare({ user, height, nonce, bits }) { return this._req('/api/mine/share', { user, height, nonce: str(nonce), bits }); }
  mineRound(wallet) { return this._req('/api/mine/round' + (wallet ? '?wallet=' + enc(wallet) : '')); }
  mineRounds(limit = 20) { return this._req('/api/mine/rounds?limit=' + enc(limit)); }
  mineWallet(wallet) { return this._req('/api/mine/wallet/' + enc(wallet)); }
  mineProof(height, wallet) { return this._req('/api/mine/proof/' + enc(height) + '/' + enc(wallet)); }

  // ---- proof of reserves and liabilities ----
  // Every BTC token balance sits in a Merkle sum tree. The root commits to each balance and the total,
  // and is posted on Solana in a memo. Check your own balance without trusting anyone:
  //   const r = await m.verifyMyBalance(wallet);  // { ok, sats, liabilitiesSats, reserveSats, solvent, anchor }
  reservesProof() { return this._req('/api/reserves/proof'); }                          // latest snapshot
  reservesHistory(limit = 50) { return this._req('/api/reserves/proof/history?limit=' + enc(limit)); }
  liabilityProof(owner, k) { return this._req('/api/reserves/proof/' + enc(owner) + (k ? '?k=' + enc(k) : '')); }
  snapshotLeaves(k) { return this._req('/api/reserves/snapshots/' + enc(k)); }           // every balance, to rebuild the root

  async verifyMyBalance(owner, k) {
    const { snapshot, proof } = await this.liabilityProof(owner, k);
    const v = await verifyLiabilityProof(proof, snapshot.root);
    return { ok: v.ok, sats: proof.amount, k: snapshot.k, slot: snapshot.slot, liabilitiesSats: snapshot.liabilitiesSats, reserveSats: snapshot.reserveSats, solvent: BigInt(snapshot.liabilitiesSats) <= BigInt(snapshot.reserveSats), anchor: snapshot.anchor || null, ...(v.reason ? { reason: v.reason } : {}) };
  }

  // Rebuilds the whole tree from every leaf and checks it gives the published root.
  async verifySnapshot(k) {
    const { snapshot, leaves } = await this.snapshotLeaves(k);
    const root = await rootOfLeaves(leaves.map(([owner, amount]) => ({ owner, amount })));
    return { ok: root.hash === snapshot.root.hash && root.sum === String(snapshot.root.sum), root, snapshot };
  }
}

// ---- Merkle sum tree, the same rules the layer uses ----
//   leaf = sha256(0x00 || owner 32 bytes || amount u64 BE)
//   node = sha256(0x01 || left hash || left sum u64 BE || right hash || right sum u64 BE)
// Leaves are ordered by owner bytes. An odd last node is carried up unchanged.
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58Decode(s) {
  let n = 0n;
  for (const c of String(s)) { const i = B58.indexOf(c); if (i < 0) throw new Error('not base58'); n = n * 58n + BigInt(i); }
  const out = [];
  while (n > 0n) { out.push(Number(n & 255n)); n >>= 8n; }
  for (const c of String(s)) { if (c !== '1') break; out.push(0); }
  return new Uint8Array(out.reverse());
}
const U64 = (1n << 64n) - 1n;
function u64be(v) {
  const n = BigInt(v);
  if (n < 0n || n > U64) throw new Error('amount out of range');
  const b = new Uint8Array(8);
  for (let i = 7, x = n; i >= 0; i--, x >>= 8n) b[i] = Number(x & 255n);
  return b;
}
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h) => new Uint8Array(String(h).match(/../g).map((x) => parseInt(x, 16)));
async function sha256(...parts) {
  const len = parts.reduce((a, p) => a + p.length, 0), all = new Uint8Array(len);
  let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', all));
}
function ownerKey(owner) { const b = base58Decode(owner); if (b.length !== 32) throw new Error('not a Solana address'); return b; }
const leaf = async (owner, amount) => ({ hash: await sha256(new Uint8Array([0]), ownerKey(owner), u64be(amount)), sum: BigInt(amount) });
async function node(l, r) {
  const sum = l.sum + r.sum;
  if (sum > U64) throw new Error('sum out of range');
  return { hash: await sha256(new Uint8Array([1]), l.hash, u64be(l.sum), r.hash, u64be(r.sum)), sum };
}

// proof: { owner, amount, path: [{ hash, sum, side }] }, root: { hash, sum } -> { ok, hash, sum, reason? }
export async function verifyLiabilityProof(proof, root) {
  try {
    if (BigInt(proof.amount) <= 0n) return { ok: false, reason: 'empty balance' };
    let cur = await leaf(proof.owner, proof.amount);
    for (const s of proof.path || []) {
      if (!/^[0-9a-f]{64}$/.test(s.hash) || BigInt(s.sum) < 0n) return { ok: false, reason: 'bad step' };
      const sib = { hash: unhex(s.hash), sum: BigInt(s.sum) };
      if (s.side === 'L') cur = await node(sib, cur);
      else if (s.side === 'R') cur = await node(cur, sib);
      else return { ok: false, reason: 'bad side' };
    }
    const h = hex(cur.hash), sum = cur.sum.toString();
    if (root && (h !== String(root.hash) || sum !== String(root.sum))) return { ok: false, hash: h, sum, reason: 'root does not match' };
    return { ok: true, hash: h, sum };
  } catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }
}

// leaves: [{ owner, amount }] -> { hash, sum } of the root
export async function rootOfLeaves(leaves) {
  const rows = leaves.filter((l) => BigInt(l.amount) > 0n).map((l) => ({ ...l, key: ownerKey(l.owner) }));
  rows.sort((a, b) => { for (let i = 0; i < 32; i++) if (a.key[i] !== b.key[i]) return a.key[i] - b.key[i]; return 0; });
  if (!rows.length) return { hash: '0'.repeat(64), sum: '0' };
  let level = await Promise.all(rows.map((r) => leaf(r.owner, r.amount)));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? await node(level[i], level[i + 1]) : level[i]);
    level = next;
  }
  return { hash: hex(level[0].hash), sum: level[0].sum.toString() };
}

export default Merkle;
