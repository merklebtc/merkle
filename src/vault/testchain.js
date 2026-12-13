// Test only: a UTXO level fake Bitcoin. src/btc/fake.js models inscriptions only (no UTXOs, no
// broadcast), so this extends it with Esplora style utxos(), broadcast() and tipHeight(), and a light
// client stand in with the same verifyTx shape as src/lightclient.
import { Transaction, Address, OutScript, NETWORK } from '@scure/btc-signer';
import { createHash } from 'node:crypto';
import { createFakeBtc } from '../btc/fake.js';
import { fromHex } from '../btc/taproot.js';
import { verifyPayoutTx } from './index.js';

const TX_OPTS = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true, allowLegacyWitnessUtxo: true };

export function createTestChain({ height = 900_000, feeRate = 2 } = {}) {
  const base = createFakeBtc({ network: 'mainnet', height, feeRate });
  const st = {
    height,
    outs: new Map(), // "txid:vout" -> { txid, vout, value, address, minedAt|null }
    txs: new Map(), // txid -> { hex, minedAt|null }
    broadcasts: [], // every broadcast call, accepted or not
    failNext: 0,
    n: 0,
  };
  const chain = Object.assign(base, {
    network: 'mainnet',
    async tipHeight() { return st.height; },
    async feeRate() { return st.feeRate ?? feeRate; },
    async txStatus(txid) {
      const t = st.txs.get(txid);
      if (!t) return null;
      return t.minedAt != null ? { confirmed: true, block_height: t.minedAt } : { confirmed: false };
    },
    async utxos(address) {
      const out = [];
      for (const o of st.outs.values()) {
        if (o.address !== address || o.spent) continue;
        out.push({ txid: o.txid, vout: o.vout, value: Number(o.value), status: o.minedAt != null ? { confirmed: true, block_height: o.minedAt } : { confirmed: false } });
      }
      return out;
    },
    async broadcast(hex, txid) {
      st.broadcasts.push({ hex, txid });
      if (st.failNext > 0) { st.failNext -= 1; throw new Error('all Bitcoin endpoints failed: timeout'); }
      if (st.rejectNext) { const m = st.rejectNext; st.rejectNext = null; throw new Error(m); }
      const tx = Transaction.fromRaw(fromHex(hex), TX_OPTS);
      if (st.txs.has(tx.id)) throw new Error('Transaction already in block chain');
      for (let i = 0; i < tx.inputsLength; i++) {
        const inp = tx.getInput(i);
        const k = `${Buffer.from(inp.txid).toString('hex')}:${inp.index}`;
        const o = st.outs.get(k);
        if (!o || o.spent) throw new Error(`bad-txns-inputs-missingorspent ${k}`);
      }
      // check every signature like a node would (key path and the vault's script leaves)
      const prevouts = [];
      for (let i = 0; i < tx.inputsLength; i++) {
        const inp = tx.getInput(i);
        const o = st.outs.get(`${Buffer.from(inp.txid).toString('hex')}:${inp.index}`);
        prevouts.push({ script: OutScript.encode(Address(NETWORK).decode(o.address)), sats: o.value });
      }
      const v = verifyPayoutTx({ hex, prevouts });
      if (!v.ok) throw new Error(`mandatory-script-verify-flag-failed (${v.reason})`);
      for (let i = 0; i < tx.inputsLength; i++) {
        const inp = tx.getInput(i);
        st.outs.get(`${Buffer.from(inp.txid).toString('hex')}:${inp.index}`).spent = tx.id;
      }
      for (let i = 0; i < tx.outputsLength; i++) {
        const o = tx.getOutput(i);
        st.outs.set(`${tx.id}:${i}`, { txid: tx.id, vout: i, value: o.amount, address: scriptAddress(o.script), minedAt: null });
      }
      st.txs.set(tx.id, { hex, minedAt: null });
      return tx.id;
    },
    // ---- controls ----
    /** a deposit from outside: returns txid */
    fund(address, sats, { vout = 0 } = {}) {
      st.n += 1;
      const txid = createHash('sha256').update(`fund-${st.n}-${address}-${sats}`).digest('hex');
      st.outs.set(`${txid}:${vout}`, { txid, vout, value: BigInt(sats), address, minedAt: null });
      st.txs.set(txid, { hex: null, minedAt: null });
      return txid;
    },
    mineBlocks(n = 1) {
      for (let i = 0; i < n; i++) {
        st.height += 1;
        for (const o of st.outs.values()) if (o.minedAt == null) o.minedAt = st.height;
        for (const t of st.txs.values()) if (t.minedAt == null) t.minedAt = st.height;
      }
      return st.height;
    },
    confirmationsOf(txid) { const t = st.txs.get(txid); return t && t.minedAt != null ? st.height - t.minedAt + 1 : 0; },
    failNextBroadcast(n = 1) { st.failNext = n; },
    /** sum of what a broadcast tx sends to addresses outside `own` (destination + fee = inputs minus own change) */
    leaving(txid, own) {
      const t = st.txs.get(txid);
      const tx = Transaction.fromRaw(fromHex(t.hex), TX_OPTS);
      let inSum = 0n, back = 0n;
      for (let i = 0; i < tx.inputsLength; i++) { const inp = tx.getInput(i); inSum += st.outs.get(`${Buffer.from(inp.txid).toString('hex')}:${inp.index}`).value; }
      for (let i = 0; i < tx.outputsLength; i++) { const o = tx.getOutput(i); if (own.has(scriptAddress(o.script))) back += o.amount; }
      return inSum - back;
    },
    get st() { return st; },
  });
  return chain;
}

function scriptAddress(script) {
  try { return Address(NETWORK).encode(OutScript.decode(script)); } catch { return null; }
}
/** light client stand in: ok once the chain has mined the tx; `refuse` lists txids whose proof fails */
export function createTestLightClient(chain, { refuse = new Set() } = {}) {
  return {
    calls: 0,
    async verifyTx(txid) {
      this.calls += 1;
      const c = chain.confirmationsOf(txid);
      if (refuse.has(txid)) return { ok: false, reason: 'merkle proof mismatch', txid, confirmations: c };
      if (c < 1) return { ok: false, reason: 'not in a verified block', txid, confirmations: 0 };
      return { ok: true, txid, height: chain.st.height - c + 1, blockHash: 'ab'.repeat(32), confirmations: c, proof: { pos: 0, siblings: [] }, headerHex: '' };
    },
  };
}
