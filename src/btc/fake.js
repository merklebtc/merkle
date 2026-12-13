// In-memory Bitcoin for tests. Same shape as createBtc() in ./index.js. No network, no packages.
import { createHash } from 'node:crypto';
import { BtcError } from './errors.js';

const sha256hex = (b) => createHash('sha256').update(b).digest('hex');

// Same vbyte model as the real module (see estimateVbytes in index.js), kept local so fake.js needs no packages.
function estimateVbytes(bytes, contentType = 'application/octet-stream') {
  const ct = Buffer.byteLength(contentType);
  let s = 2 + 4 + 2 + (ct + (ct <= 75 ? 1 : ct <= 255 ? 2 : 3)) + 1 + 1 + 33 + 1;
  for (let i = 0; i < bytes; i += 520) { const L = Math.min(520, bytes - i); s += L + (L <= 75 ? 1 : L <= 255 ? 2 : 3); }
  const cs = s < 0xfd ? 1 : 3;
  const reveal = Math.ceil((94 * 4 + 2 + 1 + 65 + cs + s + 34) / 4);
  return { commit: 111, reveal }; // commit with 1 input and 1 output is 111 vB
}

export function createFakeBtc({ network = 'regtest', balanceSats = 1_000_000n, confirmations = 0, height = 100, feeRate = 2 } = {}) {
  const state = {
    balance: BigInt(balanceSats),
    confirmations,
    height,
    feeRate,
    counter: 0,
    inscriptions: new Map(), // revealTxid -> { contentType, body, minedAt|null, commitTxid }
    failNext: null,
  };

  const addressFromSecret = (secretKey32) => {
    if (!(secretKey32 instanceof Uint8Array) || secretKey32.length !== 32) throw new BtcError('BAD_KEY', 'secret key must be 32 bytes');
    const h = sha256hex(Buffer.concat([Buffer.from('fake-xonly'), Buffer.from(secretKey32)]));
    return { address: 'bcrt1p' + h.slice(0, 58), xOnlyPubkeyHex: h };
  };

  const estimateInscription = ({ bytes, contentType = 'application/octet-stream', feeRate: fr } = {}) => {
    const rate = Math.max(1, Number(fr ?? state.feeRate) || 1);
    const v = estimateVbytes(bytes, contentType);
    return { sats: BigInt(Math.ceil(v.commit * rate)) + BigInt(Math.ceil(v.reveal * rate)), vbytes: v.commit + v.reveal };
  };

  const btc = {
    network,
    minFeeRate: 1,
    isFake: true,
    addressFromSecret,
    async getBalance() { return { confirmed: state.balance, unconfirmed: 0n }; },
    async feeRate() { return Math.max(1, state.feeRate); },
    estimateInscription,
    async inscribe({ secretKey32, contentType = 'application/octet-stream', body, feeRate: fr } = {}) {
      if (state.failNext) { const e = state.failNext; state.failNext = null; throw e; }
      const { address } = addressFromSecret(secretKey32);
      const b = body instanceof Uint8Array ? body : new Uint8Array(body || []);
      const est = estimateInscription({ bytes: b.length, contentType, feeRate: fr ?? state.feeRate });
      if (state.balance < est.sats + 546n) {
        throw new BtcError('INSUFFICIENT_FUNDS', 'Bitcoin balance too low', { needSats: est.sats + 546n, haveSats: state.balance, address });
      }
      state.balance -= est.sats;
      state.counter += 1;
      const commitTxid = sha256hex(`fake-commit-${state.counter}-${sha256hex(b)}`);
      const revealTxid = sha256hex(`fake-reveal-${state.counter}-${commitTxid}`);
      state.inscriptions.set(revealTxid, { contentType, body: new Uint8Array(b), minedAt: null, commitTxid });
      if (state.confirmations > 0) state.inscriptions.get(revealTxid).minedAt = state.height + 1 - state.confirmations + 0;
      return { commitTxid, revealTxid, feeSats: est.sats, vbytes: est.vbytes };
    },
    async getInscription(revealTxid) {
      const ins = state.inscriptions.get(revealTxid);
      if (!ins) return null;
      // confirmations: explicit override (setConfirmations) wins, else derived from mined height
      let conf = 0; let blockHeight; let blockHash; let blockTime;
      if (ins.minedAt != null) {
        conf = Math.max(0, state.height - ins.minedAt + 1);
        blockHeight = ins.minedAt;
        blockHash = sha256hex(`fake-block-${ins.minedAt}`);
        blockTime = 1_700_000_000 + ins.minedAt * 600;
      }
      const out = { contentType: ins.contentType, body: new Uint8Array(ins.body), confirmations: conf };
      if (blockHeight != null) Object.assign(out, { blockHeight, blockHash, blockTime });
      return out;
    },
    async tipHeight() { return state.height; },
    // This fake models inscriptions only: no UTXOs. src/vault/testchain.js overrides these three.
    async utxos() { return []; },
    async broadcast() { throw new BtcError('REJECTED', 'the inscription fake does not accept raw transactions'); },
    async txStatus() { return null; },
    explorerTxUrl: (txid) => `https://mempool.space/${network === 'mainnet' ? '' : network + '/'}tx/${txid}`,
    explorerAddressUrl: (a) => `https://mempool.space/${network === 'mainnet' ? '' : network + '/'}address/${a}`,

    // ---- test controls ----
    setBalance(sats) { state.balance = BigInt(sats); },
    setFeeRate(r) { state.feeRate = r; },
    /** every later getInscription reports at least n confirmations for all current inscriptions */
    setConfirmations(n) {
      state.confirmations = n;
      for (const ins of state.inscriptions.values()) {
        ins.minedAt = n > 0 ? state.height - n + 1 : null;
      }
    },
    /** mine n blocks: unmined inscriptions get mined in the first one, everything gains n confirmations */
    mine(n = 1) {
      for (let i = 0; i < n; i++) {
        state.height += 1;
        for (const ins of state.inscriptions.values()) if (ins.minedAt == null) ins.minedAt = state.height;
      }
      return state.height;
    },
    failNextInscribe(err) { state.failNext = err || new BtcError('BROADCAST_FAILED', 'broadcast failed'); },
    get inscriptions() { return state.inscriptions; },
    get state() { return state; },
  };
  return btc;
}

export { BtcError };
