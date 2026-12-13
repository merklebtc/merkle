// Desk bridge: SOL -> native BTC to a given address and amount through Relay. Reuses createRelay,
// buildSignedTransactions and dryRun from src/funding/relay.js exactly the way src/funding/index.js
// does (dry run before signing, signed step recorded with its signature BEFORE broadcast, at most
// MAX_SENDS_PER_HOP sends per hop, resume from insert only records). Direct SOL -> BTC first,
// SOL -> cbBTC -> BTC when the direct route is refused.
//
// Records (insert only, a key is never written twice):
//   desk:bridge  <id>            { id, at, path, lamportsIn, recipient, startHop? }
//   desk:bstep   <id>:<seq4>     { intentId, seq, at, hop, phase, ... }
import {
  createRelay, statusKind, quoteSummary, buildSignedTransactions, dryRun, RelayError,
  SOLANA_CHAIN_ID, BITCOIN_CHAIN_ID, SOL_NATIVE, BTC_NATIVE, CBBTC_MINT,
} from '../funding/relay.js';

export const NS_BRIDGE = 'desk:bridge';
export const NS_BSTEP = 'desk:bstep';
const MAX_SENDS_PER_HOP = 3;
const MAX_EXTRA_SPEND = 15_000_000n; // same limit as src/funding: fees + token account rent on top of the hop input
const pad = (n) => String(n).padStart(4, '0');
const big = (v, d = 0n) => { try { return v === null || v === undefined ? d : BigInt(v); } catch { return d; } };
const str = (v) => (typeof v === 'bigint' ? v.toString() : v);

export function createBridge({
  storage, config = {}, log = () => {}, now = Date.now, web3, connection, keypair,
  relay = null, fetchImpl = globalThis.fetch,
  build = buildSignedTransactions, simulate = dryRun,
} = {}) {
  const r = relay || createRelay({ baseUrl: config.relayBaseUrl || 'https://api.relay.link', fetchImpl, apiKey: config.relayApiKey || '' });
  const say = (m) => { try { log('[desk] ' + m); } catch { /* never stops the desk */ } };
  const me = () => keypair.publicKey.toBase58();
  let seqId = 0;

  async function insertOnce(ns, key, value) {
    if ((await storage.kvGet(ns, key)) !== null) throw new Error('desk: record ' + ns + '/' + key + ' already exists');
    await storage.kvSet(ns, key, value);
    return value;
  }
  async function stepsOf(id) { return (await storage.kvList(NS_BSTEP, { prefix: id + ':', limit: 1000 })).map((x) => x.value); }
  async function addStep(intent, steps, rec) {
    const v = { intentId: intent.id, seq: steps.length, at: now(), ...rec };
    await insertOnce(NS_BSTEP, intent.id + ':' + pad(steps.length), v);
    steps.push(v);
    return v;
  }
  const lastOf = (steps, hop) => { for (let i = steps.length - 1; i >= 0; i--) if (steps[i].hop === hop) return steps[i]; return null; };
  const isClosed = (steps) => steps.some((s) => s.phase === 'closed');

  async function open() {
    const rows = await storage.kvList(NS_BRIDGE, { desc: true, limit: 20 });
    for (const row of rows) { const st = await stepsOf(row.value.id); if (!isClosed(st)) return { intent: row.value, steps: st }; }
    return null;
  }

  function quoteArgs(intent, hop, amount) {
    const base = { user: me(), originChainId: SOLANA_CHAIN_ID, amount: String(amount), tradeType: 'EXACT_INPUT', refundTo: me() };
    if (hop === 1) return { ...base, recipient: me(), destinationChainId: SOLANA_CHAIN_ID, originCurrency: SOL_NATIVE, destinationCurrency: CBBTC_MINT };
    if (hop === 2) return { ...base, recipient: intent.recipient, destinationChainId: BITCOIN_CHAIN_ID, originCurrency: CBBTC_MINT, destinationCurrency: BTC_NATIVE };
    return { ...base, recipient: intent.recipient, destinationChainId: BITCOIN_CHAIN_ID, originCurrency: SOL_NATIVE, destinationCurrency: BTC_NATIVE };
  }

  // Same guards as src/funding check(), with the recipient taken from the intent.
  function check(intent, hop, q, amountIn) {
    const s = quoteSummary(q);
    const fail = (why) => { throw new RelayError('QUOTE_REJECTED', why); };
    if (s.amountIn !== big(amountIn)) fail('quote input differs from the requested amount');
    if (s.sender && s.sender !== me()) fail('quote sender is not the desk wallet');
    if (hop === 1) {
      if (s.recipient !== me() || s.outCurrency !== CBBTC_MINT) fail('hop 1 recipient or currency mismatch');
      if (s.swapImpactPct < -5 || s.totalImpactPct < -5 || s.minimumOut * 100n < s.amountOut * 95n) fail('slippage above 5%');
    } else {
      if (s.recipient !== intent.recipient || s.outCurrency !== BTC_NATIVE || Number(s.outChainId) !== BITCOIN_CHAIN_ID) fail('BTC recipient is not the reserve address');
      if (s.swapImpactPct < -5 || s.minimumOut * 100n < s.amountOut * 95n) fail('slippage above 5%');
      if (hop === 2 && (s.amountIn - s.amountOut) * 100n > s.amountIn * 15n) fail('route cost above 15% at this size');
      if (hop === 'direct' && s.totalImpactPct < -15) fail('route cost above 15% at this size');
    }
    return s;
  }

  async function sendHop(intent, steps, hop, amount, q = null) {
    const sends = steps.filter((s) => s.hop === hop && s.phase === 'signed').length;
    if (sends >= MAX_SENDS_PER_HOP) return close(intent, steps, 'too many attempts');
    const quote = q || (await r.quote(quoteArgs(intent, hop, amount)));
    const s = check(intent, hop, quote, amount);
    const built = await build({ web3, connection, keypair, quote });
    if (built.length !== 1) throw new RelayError('RELAY_BAD_QUOTE', 'expected one transaction, got ' + built.length);
    const b = built[0];
    const solIn = hop === 1 || hop === 'direct' ? big(amount) : 0n;
    await simulate({ connection, tx: b.tx, owner: keypair.publicKey, maxSpend: solIn + MAX_EXTRA_SPEND });
    b.sign();
    await addStep(intent, steps, { hop, phase: 'signed', requestId: s.requestId, signature: b.signature, lastValidBlockHeight: b.lastValidBlockHeight, amountIn: str(s.amountIn), amountOut: str(s.amountOut), minimumOut: str(s.minimumOut) });
    await connection.sendRawTransaction(b.tx.serialize(), { skipPreflight: false, maxRetries: 3 });
    say(`bridge ${intent.id} hop ${hop} sent ${b.signature}`);
    return { action: 'sent', id: intent.id, hop, signature: b.signature };
  }

  async function solanaState(st) {
    const res = await connection.getSignatureStatuses([st.signature], { searchTransactionHistory: true });
    const v = res && res.value && res.value[0];
    if (v) {
      if (v.err) return 'failed';
      if (v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized') return 'landed';
      return 'pending';
    }
    const h = await connection.getBlockHeight('confirmed');
    return h > Number(st.lastValidBlockHeight) ? 'expired' : 'pending';
  }

  async function cbBalance() {
    const res = await connection.getParsedTokenAccountsByOwner(keypair.publicKey, { mint: new web3.PublicKey(CBBTC_MINT) });
    let t = 0n;
    for (const a of (res && res.value) || []) t += big(a.account?.data?.parsed?.info?.tokenAmount?.amount);
    return t;
  }

  async function close(intent, steps, reason, sats) {
    await addStep(intent, steps, { phase: 'closed', reason, ...(sats ? { sats: String(sats) } : {}) });
    say(`bridge ${intent.id} ${reason}`);
    return { action: 'closed', id: intent.id, reason };
  }

  async function advance(intent, steps) {
    const hops = intent.path === 'direct' ? ['direct'] : [1, 2];
    for (const hop of hops) {
      const lst = lastOf(steps, hop);
      if (lst && lst.phase === 'done') continue;
      if (!lst || lst.phase === 'expired' || lst.phase === 'refunded') {
        if (lst && lst.phase === 'refunded') return close(intent, steps, 'refunded');
        if (hop === 2) {
          // continue from cbBTC hop 1 bought, never more than the wallet holds
          const h1 = steps.filter((x) => x.hop === 1 && x.phase === 'signed').pop();
          const cb = await cbBalance();
          const amt = h1 && big(h1.minimumOut) < cb ? big(h1.minimumOut) : cb;
          if (amt <= 0n) return close(intent, steps, 'no cbBTC to forward');
          return sendHop(intent, steps, 2, amt);
        }
        return sendHop(intent, steps, hop, big(intent.lamportsIn));
      }
      if (lst.phase === 'signed') {
        const st = await solanaState(lst);
        if (st === 'pending') return { action: 'waiting', id: intent.id, hop };
        if (st === 'landed') await addStep(intent, steps, { hop, phase: 'landed', signature: lst.signature });
        else { await addStep(intent, steps, { hop, phase: 'expired', reason: st }); return { action: 'retry', id: intent.id, hop }; }
      }
      if (hop === 1) { await addStep(intent, steps, { hop: 1, phase: 'done' }); continue; }
      const sig = lastOf(steps.filter((x) => x.phase === 'signed'), hop);
      const k = statusKind(await r.status(sig.requestId));
      if (k === 'success') {
        await addStep(intent, steps, { hop, phase: 'done', requestId: sig.requestId });
        return close(intent, steps, 'success', sig.amountOut);
      }
      if (k === 'refund' || k === 'failure') { await addStep(intent, steps, { hop, phase: 'refunded', status: k }); return { action: 'refunded', id: intent.id, hop }; }
      return { action: 'waiting', id: intent.id, hop };
    }
    return close(intent, steps, 'success');
  }

  // Starts a new transfer. Refuses while one is open (one in flight at a time).
  async function begin({ lamports, recipient, source = null }) {
    if (await open()) throw new Error('desk: a bridge transfer is already in flight');
    const id = String(now()).padStart(15, '0') + '-' + pad(seqId++ % 10000);
    let direct = null;
    const draft = { id, recipient };
    try { direct = await r.quote(quoteArgs(draft, 'direct', lamports)); check(draft, 'direct', direct, lamports); } catch (err) { direct = null; if (!(err instanceof RelayError)) throw err; }
    const s = direct ? quoteSummary(direct) : null;
    const intent = await insertOnce(NS_BRIDGE, id, { id, at: now(), path: direct ? 'direct' : 'two-hop', lamportsIn: str(big(lamports)), recipient, ...(source ? { source } : {}), ...(s ? { requestId: s.requestId } : {}) });
    if (direct) return sendHop(intent, [], 'direct', big(lamports), direct);
    return advance(intent, []);
  }

  async function resume() {
    const o = await open();
    if (!o) return null;
    return advance(o.intent, o.steps);
  }

  async function inFlight() {
    const o = await open();
    if (!o) return [];
    const lst = o.steps[o.steps.length - 1];
    return [{ id: o.intent.id, path: o.intent.path, lamports: o.intent.lamportsIn, recipient: o.intent.recipient, since: o.intent.at, ...(lst ? { hop: lst.hop, phase: lst.phase } : {}) }];
  }

  return { begin, resume, open, inFlight, check };
}
