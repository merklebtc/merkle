// Transaction builders for the Ordinal flows. Pure: no network. All wallet inputs are Taproot key path.
//  commit: wallet coins -> [envelope output (reveal fee + postage), change?]
//  reveal: envelope output -> [postage (546) to the holding script]   inscribed sat = output 0, offset 0
//  transfer: [inscription coin, funding coins...] -> [inscription value to the new owner, change?]
//            the inscribed sat stays at output 0, offset 0; the fee comes from the funding coins.
import { schnorr } from '@noble/curves/secp256k1.js';
import { Transaction, Address, OutScript, NETWORK, TEST_NETWORK } from '@scure/btc-signer';
import {
  walletFromSecret, tweakSecret, tweakPubkey, leafHash, p2trScript, encodeAddress, compactSize, toHex, LEAF_VERSION,
} from '../btc/taproot.js';
import { envelopeScript, CONTENT_TYPE } from './envelope.js';

export const POSTAGE = 546n;
export const DUST = 546n;
const TX_OPTS = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true, allowLegacyWitnessUtxo: true };
const NETS = { mainnet: NETWORK, testnet: TEST_NETWORK, testnet4: TEST_NETWORK, signet: TEST_NETWORK, regtest: { ...TEST_NETWORK, bech32: 'bcrt' } };

export class InsufficientFunds extends Error {
  constructor(needSats, haveSats) {
    super('Bitcoin balance too low');
    this.code = 'INSUFFICIENT_FUNDS';
    this.data = { needSats, haveSats };
  }
}

const cs = (n) => compactSize(n).length;

/** output script of any standard address on the network; throws on a bad address */
export function addressScript(address, network = 'mainnet') {
  const net = NETS[network];
  if (!net) throw new Error('unknown network ' + network);
  return OutScript.encode(Address(net).decode(String(address).trim()));
}
export function scriptAddress(script, network = 'mainnet') {
  try { return Address(NETS[network]).encode(OutScript.decode(script)); } catch { return null; }
}

/** vbytes of a tx with n key path inputs and the given output scripts */
export function keyPathVbytes(nIn, outScripts) {
  const base = 4 + cs(nIn) + 41 * nIn + cs(outScripts.length) + outScripts.reduce((s, o) => s + 8 + cs(o.length) + o.length, 0) + 4;
  const wit = 2 + nIn * 66;
  return Math.ceil((base * 4 + wit) / 4);
}
/** vbytes of the reveal (1 script path input) */
export function revealVbytesFor(scriptLen, outScript) {
  const base = 4 + 1 + 41 + 1 + 8 + cs(outScript.length) + outScript.length + 4;
  const wit = 2 + 1 + 65 + cs(scriptLen) + scriptLen + 34;
  return Math.ceil((base * 4 + wit) / 4);
}
const feeFor = (vb, rate) => BigInt(Math.ceil(vb * rate));

/** pick coins (largest first) for `target` sats plus fee; outputs = fixed output scripts besides change */
function select(utxos, target, rate, fixedOuts, changeScript, extraIn = 0) {
  const sorted = [...utxos].sort((a, b) => (b.value > a.value ? 1 : b.value < a.value ? -1 : 0));
  const chosen = [];
  let total = 0n;
  for (const u of sorted) {
    chosen.push(u);
    total += u.value;
    const n = chosen.length + extraIn;
    const fee2 = feeFor(keyPathVbytes(n, [...fixedOuts, changeScript]), rate);
    if (total >= target + fee2 + DUST) return { chosen, total, fee: fee2, change: total - target - fee2 };
    const fee1 = feeFor(keyPathVbytes(n, fixedOuts), rate);
    if (total >= target + fee1) return { chosen, total, fee: total - target, change: 0n };
  }
  const need = target + feeFor(keyPathVbytes(Math.max(1, chosen.length) + extraIn, [...fixedOuts, changeScript]), rate) + DUST;
  throw new InsufficientFunds(need, total);
}

function signKeyPath(tx, secret, prevScripts, amounts, indexes) {
  const tweaked = tweakSecret(secret);
  for (const i of indexes) {
    const msg = tx.preimageWitnessV1(i, prevScripts, 0x00, amounts);
    tx.updateInput(i, { finalScriptWitness: [schnorr.sign(msg, tweaked)] }, true);
  }
}

/** envelope pieces for an inscription by this wallet */
export function envelopeTaproot(xonly, { contentType = CONTENT_TYPE, body, metadata }, network) {
  const script = envelopeScript(xonly, { contentType, body, metadata });
  const leaf = leafHash(script);
  const { outputKey, parity } = tweakPubkey(xonly, leaf);
  return { script, outScript: p2trScript(outputKey), address: encodeAddress(outputKey, network), controlBlock: new Uint8Array([LEAF_VERSION | parity, ...xonly]) };
}

/**
 * buildInscriptionTxs({ secret, network, body, metadata, contentType, utxos:[{txid,vout,value}], feeRate, holdingScript?, postage? })
 * -> { commitHex, commitTxid, revealHex, revealTxid, commitFee, revealFee, feeSats, inputs, change, scriptBytes, revealVsize, commitVsize }
 */
export function buildInscriptionTxs({ secret, network = 'mainnet', body, metadata, contentType = CONTENT_TYPE, utxos, feeRate, holdingScript, postage = POSTAGE }) {
  const w = walletFromSecret(secret, network);
  const hold = holdingScript || w.script;
  const env = envelopeTaproot(w.xonly, { contentType, body, metadata }, network);
  const rate = Math.max(1, Number(feeRate) || 1);
  const revealVb = revealVbytesFor(env.script.length, hold);
  const revealFee = feeFor(revealVb, rate);
  const commitAmount = revealFee + postage;
  const sel = select(utxos, commitAmount, rate, [env.outScript], w.script);

  const commit = new Transaction({ ...TX_OPTS, version: 2 });
  for (const u of sel.chosen) commit.addInput({ txid: u.txid, index: u.vout, witnessUtxo: { script: w.script, amount: u.value } });
  commit.addOutput({ script: env.outScript, amount: commitAmount });
  if (sel.change > 0n) commit.addOutput({ script: w.script, amount: sel.change });
  signKeyPath(commit, secret, sel.chosen.map(() => w.script), sel.chosen.map((u) => u.value), sel.chosen.map((_, i) => i));
  const commitTxid = commit.id;

  const reveal = new Transaction({ ...TX_OPTS, version: 2 });
  reveal.addInput({ txid: commitTxid, index: 0, witnessUtxo: { script: env.outScript, amount: commitAmount } });
  reveal.addOutput({ script: hold, amount: postage });
  const rmsg = reveal.preimageWitnessV1(0, [env.outScript], 0x00, [commitAmount], undefined, env.script, LEAF_VERSION);
  reveal.updateInput(0, { finalScriptWitness: [schnorr.sign(rmsg, secret), env.script, env.controlBlock] }, true);

  return {
    commitHex: toHex(commit.extract()), commitTxid, commitVsize: commit.vsize,
    revealHex: toHex(reveal.extract()), revealTxid: reveal.id, revealVsize: reveal.vsize,
    commitFee: sel.fee, revealFee, feeSats: sel.fee + revealFee,
    inputs: sel.chosen.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value })),
    change: sel.change, changeVout: sel.change > 0n ? 1 : null,
    scriptBytes: env.script.length, postage,
  };
}

/**
 * buildTransfer({ secret, network, inscription:{txid,vout,value}, funding:[utxos], toScript, feeRate })
 * -> { hex, txid, feeSats, vsize, inputs, change }
 */
export function buildTransfer({ secret, network = 'mainnet', inscription, funding, toScript, feeRate }) {
  const w = walletFromSecret(secret, network);
  const rate = Math.max(1, Number(feeRate) || 1);
  const sel = select(funding, 0n, rate, [toScript], w.script, 1);
  const ins = [{ ...inscription }, ...sel.chosen];
  const tx = new Transaction({ ...TX_OPTS, version: 2 });
  for (const u of ins) tx.addInput({ txid: u.txid, index: u.vout, witnessUtxo: { script: w.script, amount: u.value } });
  tx.addOutput({ script: toScript, amount: inscription.value });
  if (sel.change > 0n) tx.addOutput({ script: w.script, amount: sel.change });
  signKeyPath(tx, secret, ins.map(() => w.script), ins.map((u) => u.value), ins.map((_, i) => i));
  return { hex: toHex(tx.extract()), txid: tx.id, feeSats: sel.fee, vsize: tx.vsize, inputs: ins.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value })), change: sel.change };
}
