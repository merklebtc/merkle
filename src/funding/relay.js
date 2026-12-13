// Thin Relay (relay.link) client for the funding loop: quote, build + sign + send the Solana
// transactions a quote asks for, and read the request status.
export const SOLANA_CHAIN_ID = 792703809;
export const BITCOIN_CHAIN_ID = 8253038;
export const SOL_NATIVE = '11111111111111111111111111111111';
export const BTC_NATIVE = 'bc1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqmql8k8';
export const CBBTC_MINT = 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij';

export class RelayError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

export function createRelay({ baseUrl = 'https://api.relay.link', fetchImpl = globalThis.fetch, timeoutMs = 20000, apiKey = '' } = {}) {
  const base = String(baseUrl).replace(/\/+$/, '');

  async function call(path, init = {}) {
    let res;
    try {
      res = await fetchImpl(base + path, { ...init, signal: AbortSignal.timeout(timeoutMs), headers: { 'content-type': 'application/json', accept: 'application/json', ...(apiKey ? { 'x-api-key': apiKey } : {}) } });
    } catch (err) {
      throw new RelayError('RELAY_UNREACHABLE', 'relay request failed: ' + String((err && err.message) || err));
    }
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    if (!res.ok) {
      const code = (body && body.errorCode) || 'RELAY_HTTP_' + res.status;
      throw new RelayError(code, 'relay: ' + String((body && body.message) || res.status).slice(0, 300), { status: res.status });
    }
    return body;
  }

  // POST /quote -> raw quote { requestId, steps, fees, details }. Throws RelayError (code UNSUPPORTED_ROUTE when disabled).
  async function quote({ user, recipient, originChainId, destinationChainId, originCurrency, destinationCurrency, amount, tradeType = 'EXACT_INPUT', refundTo }) {
    // refundTo: a refund always goes back to the funding wallet.
    const body = JSON.stringify({ user, recipient, refundTo: refundTo || user, originChainId, destinationChainId, originCurrency, destinationCurrency, amount: String(amount), tradeType });
    // No key: /quote/v2 (open until Relay retires it on 2027-02-23). With an API key: /quote/v3.
    const q = await call(apiKey ? '/quote/v3' : '/quote/v2', { method: 'POST', body });
    if (!q || !Array.isArray(q.steps) || q.steps.length === 0) throw new RelayError('RELAY_BAD_QUOTE', 'relay quote has no steps');
    return q;
  }

  // GET /intents/status/v3 -> { status: waiting|pending|submitted|success|failure|refund, txHashes?, ... }
  async function status(requestId) {
    return call('/intents/status/v3?requestId=' + encodeURIComponent(requestId), { method: 'GET' });
  }

  return { quote, status };
}

// 'success' | 'refund' | 'failure' | 'pending' | 'waiting' (waiting = Relay has seen nothing yet)
export function statusKind(s) {
  const v = String((s && s.status) || '').toLowerCase();
  if (v === 'success') return 'success';
  if (v === 'refund' || v === 'refunded') return 'refund';
  if (v === 'failure' || v === 'failed') return 'failure';
  if (v === 'waiting' || v === 'unknown' || v === '') return 'waiting';
  return 'pending';
}

export function requestIdOf(q) {
  if (q && q.requestId) return String(q.requestId);
  for (const step of (q && q.steps) || []) if (step && step.requestId) return String(step.requestId);
  for (const step of (q && q.steps) || []) for (const it of step.items || []) {
    const ep = it && it.check && it.check.endpoint;
    const id = ep ? new URLSearchParams(String(ep).split('?')[1] || '').get('requestId') : null;
    if (id) return id;
  }
  return null;
}

// Solana transaction items, in order: [{ stepId, instructions, addressLookupTableAddresses }]
export function svmItems(q) {
  const out = [];
  for (const step of (q && q.steps) || []) {
    if (step.kind !== 'transaction') throw new RelayError('RELAY_BAD_QUOTE', 'unexpected step kind ' + step.kind);
    for (const item of step.items || []) {
      const d = item && item.data;
      if (!d || !Array.isArray(d.instructions) || d.instructions.length === 0) throw new RelayError('RELAY_BAD_QUOTE', 'step item has no instructions');
      out.push({ stepId: step.id, instructions: d.instructions, addressLookupTableAddresses: d.addressLookupTableAddresses || [] });
    }
  }
  return out;
}

const bigOf = (v) => { try { return BigInt(v); } catch { return 0n; } };

// Summary of what a quote promises: amounts as BigInt in the currencies' base units.
export function quoteSummary(q) {
  const d = (q && q.details) || {};
  const pct = (x) => (x && x.percent !== undefined ? Number(x.percent) : 0);
  return {
    requestId: requestIdOf(q),
    amountIn: bigOf(d.currencyIn && d.currencyIn.amount),
    amountOut: bigOf(d.currencyOut && d.currencyOut.amount),
    minimumOut: bigOf(d.currencyOut && (d.currencyOut.minimumAmount ?? d.currencyOut.amount)),
    outCurrency: d.currencyOut && d.currencyOut.currency ? d.currencyOut.currency.address : null,
    outChainId: d.currencyOut && d.currencyOut.currency ? d.currencyOut.currency.chainId : null,
    recipient: d.recipient || null,
    sender: d.sender || null,
    swapImpactPct: pct(d.swapImpact),
    totalImpactPct: pct(d.totalImpact),
    timeEstimate: Number(d.timeEstimate) || 0,
  };
}

// Builds signed v0 transactions for every item of a quote. Signs locally so the signature is known
// before anything is sent. -> [{ tx, signature, lastValidBlockHeight }]
export async function buildSignedTransactions({ web3, connection, keypair, quote, payer = null }) {
  // payer without keypair: builds unsigned (read-only simulation in tests only).
  const payerKey = payer || keypair.publicKey;
  const { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } = web3;
  const items = svmItems(quote);
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  const out = [];
  for (const it of items) {
    const ixs = it.instructions.map((ix) => new TransactionInstruction({
      programId: new PublicKey(ix.programId),
      keys: (ix.keys || []).map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: Boolean(k.isSigner), isWritable: Boolean(k.isWritable) })),
      data: Buffer.from(String(ix.data || ''), 'hex'),
    }));
    for (const ix of ixs) for (const k of ix.keys) {
      if (k.isSigner && !k.pubkey.equals(payerKey)) throw new RelayError('RELAY_BAD_QUOTE', 'quote asks for a signer other than the funding wallet');
    }
    const alts = [];
    for (const a of it.addressLookupTableAddresses) {
      const r = await connection.getAddressLookupTable(new PublicKey(a));
      if (!r || !r.value) throw new RelayError('RELAY_BAD_QUOTE', 'lookup table not found ' + a);
      alts.push(r.value);
    }
    const msg = new TransactionMessage({ payerKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(alts);
    const tx = new VersionedTransaction(msg);
    out.push({ tx, lastValidBlockHeight, sign() { tx.sign([keypair]); this.signature = b58(tx.signatures[0]); return this.signature; } });
  }
  return out;
}

const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = '';
  while (n > 0n) { s = ALPHA[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = '1' + s; else break; }
  return s;
}
export { b58 as base58 };

// Dry run before signing (as in the owner's working client): the wallet may lose at most `maxSpend`
// lamports. -> lamports spent. Throws when the simulation fails or would spend more.
export async function dryRun({ connection, tx, owner, maxSpend }) {
  const before = BigInt(await connection.getBalance(owner, 'confirmed'));
  const sim = await connection.simulateTransaction(tx, { sigVerify: false, accounts: { encoding: 'base64', addresses: [owner.toBase58()] } });
  if (sim.value.err) throw new RelayError('DRY_RUN_FAILED', 'dry run failed: ' + JSON.stringify(sim.value.err) + ' ' + (sim.value.logs || []).slice(-3).join(' | '));
  const after = BigInt((sim.value.accounts && sim.value.accounts[0] && sim.value.accounts[0].lamports) ?? 0);
  const spent = before - after;
  if (spent > maxSpend) throw new RelayError('DRY_RUN_REFUSED', 'transaction would spend ' + spent + ' lamports, limit ' + maxSpend);
  return spent;
}
