// Test only: an in memory Bitcoin ledger with Esplora shaped reads. Broadcast parses the real raw tx,
// refuses missing or already spent inputs, refuses value creation, and checks every Taproot signature
// (key path and script path) against the outputs it spends.
import { schnorr } from '@noble/curves/secp256k1.js';
import { Transaction, RawTx } from '@scure/btc-signer';
import { createHash } from 'node:crypto';
import { fromHex, toHex, tweakPubkey, leafHash, p2trScript, LEAF_VERSION } from '../btc/taproot.js';
import { addressScript, scriptAddress } from './txbuild.js';

const TX_OPTS = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true, allowLegacyWitnessUtxo: true };
const typeOf = (s) => (s[0] === 0x6a ? 'op_return' : s[0] === 0x51 && s.length === 34 ? 'v1_p2tr' : s[0] === 0x00 && s.length === 22 ? 'v0_p2wpkh' : 'other');

export function createFakeChain({ network = 'mainnet', feeRate = 2 } = {}) {
  const txs = new Map(); // txid -> { vin:[{txid,vout,witness}], vout:[{value:bigint, script}], confirmed, hex }
  const spentBy = new Map(); // "txid:vout" -> { txid, vin }
  let n = 0;
  const state = { feeRate, broadcasts: [] };

  function record(txid, t) {
    txs.set(txid, t);
    t.vin.forEach((v, i) => { if (v.txid) spentBy.set(`${v.txid}:${v.vout}`, { txid, vin: i, confirmed: t.confirmed }); });
    return txid;
  }
  const prevOut = (txid, vout) => txs.get(txid)?.vout[vout];

  function checkSigs(tx, raw) {
    const prevScripts = [], amounts = [];
    for (let i = 0; i < tx.inputsLength; i++) {
      const inp = tx.getInput(i);
      const id = toHex(inp.txid);
      const p = prevOut(id, inp.index);
      if (!p) throw Object.assign(new Error('missing input ' + id + ':' + inp.index), { code: 'REJECTED' });
      const s = spentBy.get(`${id}:${inp.index}`);
      if (s) throw Object.assign(new Error('input already spent ' + id + ':' + inp.index), { code: 'REJECTED' });
      prevScripts.push(p.script); amounts.push(p.value);
    }
    for (let i = 0; i < tx.inputsLength; i++) {
      const w = raw.witnesses[i];
      const ps = prevScripts[i];
      if (typeOf(ps) !== 'v1_p2tr') throw new Error('fake chain checks Taproot inputs only');
      if (w.length === 1) {
        const msg = tx.preimageWitnessV1(i, prevScripts, 0x00, amounts);
        if (!schnorr.verify(w[0], msg, ps.slice(2))) throw Object.assign(new Error('bad key path signature on input ' + i), { code: 'REJECTED' });
      } else if (w.length === 3) {
        const [sig, script, cb] = w;
        const { outputKey, parity } = tweakPubkey(cb.slice(1), leafHash(script));
        if ((cb[0] & 0xfe) !== LEAF_VERSION || (cb[0] & 1) !== parity || toHex(p2trScript(outputKey)) !== toHex(ps)) throw Object.assign(new Error('script path does not match output'), { code: 'REJECTED' });
        const pk = script[0] === 0x20 && script[33] === 0xac ? script.slice(1, 33) : script.slice(script.length - 33, script.length - 1);
        const msg = tx.preimageWitnessV1(i, prevScripts, 0x00, amounts, undefined, script, LEAF_VERSION);
        if (!schnorr.verify(sig, msg, pk)) throw Object.assign(new Error('bad script path signature'), { code: 'REJECTED' });
      } else throw Object.assign(new Error('unexpected witness'), { code: 'REJECTED' });
    }
    const inSum = amounts.reduce((s, v) => s + v, 0n);
    let outSum = 0n;
    for (let i = 0; i < tx.outputsLength; i++) outSum += tx.getOutput(i).amount;
    if (outSum > inSum) throw Object.assign(new Error('outputs exceed inputs'), { code: 'REJECTED' });
  }

  function json(txid) {
    const t = txs.get(txid);
    if (!t) return null;
    return {
      txid,
      vin: t.vin.map((v) => {
        const p = v.txid ? prevOut(v.txid, v.vout) : null;
        return { txid: v.txid, vout: v.vout, witness: (v.witness || []).map(toHex), is_coinbase: !v.txid, prevout: p ? { value: Number(p.value), scriptpubkey: toHex(p.script), scriptpubkey_address: scriptAddress(p.script, network), scriptpubkey_type: typeOf(p.script) } : null };
      }),
      vout: t.vout.map((o) => ({ value: Number(o.value), scriptpubkey: toHex(o.script), scriptpubkey_address: scriptAddress(o.script, network) || undefined, scriptpubkey_type: typeOf(o.script) })),
      status: t.confirmed ? { confirmed: true, block_height: 100 } : { confirmed: false },
    };
  }

  const chain = {
    network,
    async tx(id) { return json(id); },
    async txHex(id) { return txs.get(id)?.hex || null; },
    async outspend(id, vout) {
      const s = spentBy.get(`${id}:${vout}`);
      if (!s) return { spent: false };
      return { spent: true, txid: s.txid, vin: s.vin, status: { confirmed: !!txs.get(s.txid)?.confirmed } };
    },
    async utxos(address) {
      const script = toHex(addressScript(address, network));
      const out = [];
      for (const [txid, t] of txs) t.vout.forEach((o, i) => {
        if (toHex(o.script) === script && !spentBy.has(`${txid}:${i}`)) out.push({ txid, vout: i, value: Number(o.value), status: { confirmed: t.confirmed } });
      });
      return out;
    },
    async feeEstimates() { return { 1: state.feeRate, 3: state.feeRate, 6: state.feeRate }; },
    async tipHeight() { return 100; },
    async broadcast(hex) {
      const bytes = fromHex(hex);
      const tx = Transaction.fromRaw(bytes, TX_OPTS);
      const txid = tx.id;
      if (txs.has(txid)) return txid; // already known
      const raw = RawTx.decode(bytes);
      checkSigs(tx, raw);
      const vin = [];
      for (let i = 0; i < tx.inputsLength; i++) { const inp = tx.getInput(i); vin.push({ txid: toHex(inp.txid), vout: inp.index, witness: raw.witnesses[i] }); }
      const vout = [];
      for (let i = 0; i < tx.outputsLength; i++) { const o = tx.getOutput(i); vout.push({ value: o.amount, script: o.script }); }
      record(txid, { vin, vout, confirmed: true, hex });
      state.broadcasts.push(txid);
      return txid;
    },

    // ---- test controls ----
    /** a confirmed coin of `value` sats to `address` */
    fund(address, value) {
      const txid = createHash('sha256').update('fund' + ++n).digest('hex');
      record(txid, { vin: [{}], vout: [{ value: BigInt(value), script: addressScript(address, network) }], confirmed: true });
      return { txid, vout: 0 };
    },
    /** hand built tx: vin [{txid,vout}], vout [{value, address? | script?}] (no signature checks) */
    addTx({ vin, vout, confirmed = true }) {
      const txid = createHash('sha256').update('hand' + ++n).digest('hex');
      for (const v of vin) {
        if (!prevOut(v.txid, v.vout)) throw new Error('hand tx: missing input');
        if (spentBy.has(`${v.txid}:${v.vout}`)) throw new Error('hand tx: input already spent');
      }
      record(txid, { vin: vin.map((v) => ({ txid: v.txid, vout: v.vout })), vout: vout.map((o) => ({ value: BigInt(o.value), script: o.script ? (typeof o.script === 'string' ? fromHex(o.script) : o.script) : addressScript(o.address, network) })), confirmed });
      return txid;
    },
    confirmAll() { for (const t of txs.values()) t.confirmed = true; },
    get state() { return state; },
  };
  return chain;
}
