// Taproot primitives, ord envelope encoding/decoding and transaction building.
// Pure functions: no network. Used by index.js and the tests.
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { bech32m } from '@scure/base';
import { Transaction, RawTx } from '@scure/btc-signer';
import { createHash } from 'node:crypto';

export const INSCRIPTION_VALUE = 330n; // p2tr dust limit
export const DUST_LIMIT = 546n; // never create change, and never spend coins, at or below this
export const LEAF_VERSION = 0xc0;
export const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

const Point = secp256k1.Point;
const N = Point.CURVE().n;
const te = new TextEncoder();
const td = new TextDecoder();

export const HRP = { mainnet: 'bc', testnet4: 'tb', testnet: 'tb', signet: 'tb', regtest: 'bcrt' };

export const toHex = (b) => Buffer.from(b).toString('hex');
export const fromHex = (h) => new Uint8Array(Buffer.from(h, 'hex'));
const concat = (...a) => {
  const out = new Uint8Array(a.reduce((s, x) => s + x.length, 0));
  let o = 0;
  for (const x of a) { out.set(x, o); o += x.length; }
  return out;
};
export const sha256 = (b) => new Uint8Array(createHash('sha256').update(b).digest());
export const taggedHash = (tag, ...msgs) => {
  const t = sha256(te.encode(tag));
  return sha256(concat(t, t, ...msgs));
};
const bytesToNum = (b) => BigInt('0x' + (toHex(b) || '0'));
const numTo32 = (n) => fromHex(n.toString(16).padStart(64, '0'));
const mod = (a) => ((a % N) + N) % N;

/** x-only pubkey of a 32-byte secret */
export const xOnlyOf = (secret) => schnorr.getPublicKey(secret);

/** BIP341 output key: Q = P + H_TapTweak(P || merkleRoot) * G. Returns { outputKey, parity } */
export function tweakPubkey(xonly, merkleRoot) {
  const t = bytesToNum(taggedHash('TapTweak', xonly, ...(merkleRoot ? [merkleRoot] : [])));
  if (t >= N) throw new Error('tweak out of range');
  const P = Point.fromBytes(concat(new Uint8Array([2]), xonly)); // lift_x (even y)
  const Q = P.add(Point.BASE.multiply(t));
  const c = Q.toBytes(true);
  return { outputKey: c.slice(1), parity: c[0] === 3 ? 1 : 0 };
}

/** tweaked secret for key-path spending */
export function tweakSecret(secret, merkleRoot) {
  let d = bytesToNum(secret);
  const P = Point.BASE.multiply(d);
  const full = P.toBytes(true);
  if (full[0] === 3) d = N - d;
  const xonly = full.slice(1);
  const t = bytesToNum(taggedHash('TapTweak', xonly, ...(merkleRoot ? [merkleRoot] : [])));
  return numTo32(mod(d + t));
}

export const p2trScript = (outputKey) => concat(new Uint8Array([0x51, 0x20]), outputKey);
export const encodeAddress = (outputKey, network) => {
  const hrp = HRP[network];
  if (!hrp) throw new Error(`unknown network ${network}`);
  return bech32m.encode(hrp, [1, ...bech32m.toWords(outputKey)]);
};
export function decodeAddress(address, network) {
  const { prefix, words } = bech32m.decode(address);
  if (prefix !== HRP[network]) throw new Error('address network mismatch');
  if (words[0] !== 1) throw new Error('not a taproot address');
  return new Uint8Array(bech32m.fromWords(words.slice(1)));
}

export function walletFromSecret(secret, network) {
  if (!(secret instanceof Uint8Array) || secret.length !== 32) throw new Error('secret key must be 32 bytes');
  const xonly = xOnlyOf(secret);
  const { outputKey } = tweakPubkey(xonly);
  return { xonly, outputKey, script: p2trScript(outputKey), address: encodeAddress(outputKey, network) };
}

// ---------- script push encoding ----------
function push(data) {
  const L = data.length;
  if (L === 0) return new Uint8Array([0x00]);
  if (L <= 75) return concat(new Uint8Array([L]), data);
  if (L <= 255) return concat(new Uint8Array([0x4c, L]), data);
  if (L <= 520) return concat(new Uint8Array([0x4d, L & 0xff, L >> 8]), data);
  throw new Error('push too large');
}

/** Ord envelope tapscript: OP_FALSE OP_IF "ord" 01 <ct> 00 <body chunks> OP_ENDIF <xonly> OP_CHECKSIG */
export function inscriptionScript(xonly, contentType, body) {
  const parts = [
    new Uint8Array([0x00, 0x63]), // OP_FALSE OP_IF
    push(te.encode('ord')),
    new Uint8Array([0x01, 0x01]), // push of the single byte 0x01 (content type tag)
    push(te.encode(contentType)),
    new Uint8Array([0x00]), // body tag
  ];
  for (let i = 0; i < body.length; i += 520) parts.push(push(body.subarray(i, i + 520)));
  parts.push(new Uint8Array([0x68])); // OP_ENDIF
  parts.push(push(xonly), new Uint8Array([0xac])); // <xonly> OP_CHECKSIG
  return concat(...parts);
}

export function leafHash(script) {
  return taggedHash('TapLeaf', new Uint8Array([LEAF_VERSION]), compactSize(script.length), script);
}
export function compactSize(n) {
  if (n < 0xfd) return new Uint8Array([n]);
  if (n <= 0xffff) return new Uint8Array([0xfd, n & 0xff, n >> 8]);
  return new Uint8Array([0xfe, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff]);
}

/** Everything needed to commit to and reveal one inscription */
export function inscriptionTaproot(xonly, contentType, body, network) {
  const script = inscriptionScript(xonly, contentType, body);
  const leaf = leafHash(script);
  const { outputKey, parity } = tweakPubkey(xonly, leaf);
  const controlBlock = concat(new Uint8Array([LEAF_VERSION | parity]), xonly);
  return { script, leaf, outputKey, outScript: p2trScript(outputKey), address: encodeAddress(outputKey, network), controlBlock };
}

// ---------- script parsing / decoding ----------
function parseScript(s) {
  const ops = [];
  let i = 0;
  while (i < s.length) {
    const op = s[i++];
    if (op >= 1 && op <= 75) { if (i + op > s.length) return null; ops.push({ data: s.subarray(i, i + op) }); i += op; }
    else if (op === 0x4c) { const L = s[i]; i += 1; if (i + L > s.length) return null; ops.push({ data: s.subarray(i, i + L) }); i += L; }
    else if (op === 0x4d) { const L = s[i] | (s[i + 1] << 8); i += 2; if (i + L > s.length) return null; ops.push({ data: s.subarray(i, i + L) }); i += L; }
    else if (op === 0x4e) { const L = s[i] | (s[i + 1] << 8) | (s[i + 2] << 16) | (s[i + 3] << 24); i += 4; if (i + L > s.length) return null; ops.push({ data: s.subarray(i, i + L) }); i += L; }
    else if (op === 0x00) ops.push({ data: new Uint8Array(0), op });
    else if (op >= 0x51 && op <= 0x60) ops.push({ op, num: op - 0x50 });
    else ops.push({ op });
  }
  return ops;
}

/** Finds the first ord envelope in a tapscript. -> { contentType, body } | null */
export function decodeEnvelopeScript(script) {
  const ops = parseScript(script);
  if (!ops) return null;
  for (let i = 0; i + 2 < ops.length; i++) {
    const a = ops[i], b = ops[i + 1], c = ops[i + 2];
    if (!(a.data && a.data.length === 0 && b.op === 0x63 && c.data && td.decode(c.data) === 'ord')) continue;
    let j = i + 3;
    let contentType;
    const chunks = [];
    let inBody = false;
    let ok = false;
    while (j < ops.length) {
      const o = ops[j];
      if (o.op === 0x68) { ok = true; break; }
      if (inBody) { if (!o.data) break; chunks.push(o.data); j++; continue; }
      // tag
      let tag;
      if (o.data) tag = o.data.length === 0 ? 0 : (o.data.length === 1 ? o.data[0] : -1);
      else if (o.num != null) tag = o.num;
      else break;
      if (tag === 0) { inBody = true; j++; continue; }
      const v = ops[j + 1];
      if (!v || !v.data) break;
      if (tag === 1 && contentType === undefined) contentType = td.decode(v.data);
      j += 2;
    }
    if (!ok) continue;
    return { contentType: contentType ?? null, body: chunks.length ? concat(...chunks) : new Uint8Array(0) };
  }
  return null;
}

/**
 * decodeInscription(rawTxHex | witness[] | Uint8Array rawTx)
 * -> { contentType, body, inputIndex } | null
 */
export function decodeInscription(input) {
  let witnesses;
  try {
    if (Array.isArray(input)) witnesses = [input];
    else {
      const raw = typeof input === 'string' ? fromHex(input.trim()) : input;
      const tx = RawTx.decode(raw);
      witnesses = tx.witnesses || [];
    }
  } catch { return null; }
  for (let k = 0; k < witnesses.length; k++) {
    let w = (witnesses[k] || []).map((x) => (typeof x === 'string' ? fromHex(x) : x));
    if (w.length >= 2 && w[w.length - 1].length > 0 && w[w.length - 1][0] === 0x50) w = w.slice(0, -1); // annex
    if (w.length < 2) continue;
    const res = decodeEnvelopeScript(w[w.length - 2]);
    if (res) return { ...res, inputIndex: k };
  }
  return null;
}

// ---------- sizes ----------
/** exact vbytes of the reveal tx (1 script-path input, 1 p2tr output) */
export function revealVbytes(scriptLen) {
  const base = 4 + 1 + 41 + 1 + 43 + 4;
  const wit = 2 + 1 + 65 + compactSize(scriptLen).length + scriptLen + 34;
  return Math.ceil((base * 4 + wit) / 4);
}
/** exact vbytes of a commit tx with n p2tr key-path inputs and `outputs` p2tr outputs */
export function commitVbytes(nInputs, nOutputs = 2) {
  const base = 4 + compactSize(nInputs).length + 41 * nInputs + compactSize(nOutputs).length + 43 * nOutputs + 4;
  const wit = 2 + nInputs * 66;
  return Math.ceil((base * 4 + wit) / 4);
}
export function scriptLength(bytes, contentType = DEFAULT_CONTENT_TYPE) {
  let len = 2 + 4 + 2 + push(te.encode(contentType)).length + 1 + 1 + 33 + 1;
  for (let i = 0; i < bytes; i += 520) {
    const L = Math.min(520, bytes - i);
    len += L + (L <= 75 ? 1 : L <= 255 ? 2 : 3);
  }
  return len;
}

// ---------- building / signing ----------
const TX_OPTS = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true, allowLegacyWitnessUtxo: true };

/**
 * Builds and signs commit + reveal.
 * utxos: [{ txid, vout, value: bigint }] all paying to the wallet's key-path script.
 */
export function buildInscription({ secret, network, contentType, body, utxos, feeRate, changeScript, legacy = false }) {
  const w = walletFromSecret(secret, network);
  const ins = inscriptionTaproot(w.xonly, contentType, body, network);
  const rVb = revealVbytes(ins.script.length);
  const revealFee = BigInt(Math.ceil(rVb * feeRate));
  const total = utxos.reduce((s, u) => s + u.value, 0n);
  const tweaked = tweakSecret(secret);
  let cVb, commitFee, commitAmount, change, withChange, revealOut, carry;

  // Default: no separate inscription output. The commit sends everything to the envelope address,
  // and the reveal's single output is the wallet's change (a normal funding coin for the next one).
  cVb = commitVbytes(utxos.length, 1);
  commitFee = BigInt(Math.ceil(cVb * feeRate));
  commitAmount = total - commitFee;
  revealOut = commitAmount - revealFee;
  carry = !legacy && revealOut >= DUST_LIMIT;
  if (carry) { change = 0n; withChange = false; }
  else {
    // Fallback: commit pays exactly reveal fee + 330 sats, change stays in the commit.
    commitAmount = revealFee + INSCRIPTION_VALUE;
    revealOut = INSCRIPTION_VALUE;
    cVb = commitVbytes(utxos.length, 2);
    commitFee = BigInt(Math.ceil(cVb * feeRate));
    change = total - commitAmount - commitFee;
    withChange = true;
    if (change < DUST_LIMIT) {
      withChange = false;
      cVb = commitVbytes(utxos.length, 1);
      commitFee = total - commitAmount; // everything left goes to fee
      if (commitFee < BigInt(Math.ceil(cVb * feeRate))) throw new Error('insufficient');
      change = 0n;
    }
  }

  // commit
  const commit = new Transaction({ ...TX_OPTS, version: 2 });
  for (const u of utxos) commit.addInput({ txid: u.txid, index: u.vout, witnessUtxo: { script: w.script, amount: u.value } });
  commit.addOutput({ script: ins.outScript, amount: commitAmount });
  if (withChange) commit.addOutput({ script: changeScript || w.script, amount: change });
  const prevScripts = utxos.map(() => w.script);
  const amounts = utxos.map((u) => u.value);
  for (let i = 0; i < utxos.length; i++) {
    const msg = commit.preimageWitnessV1(i, prevScripts, 0x00, amounts);
    const sig = schnorr.sign(msg, tweaked);
    commit.updateInput(i, { finalScriptWitness: [sig] }, true);
  }
  const commitTx = commit.extract();
  const commitTxid = commit.id;

  // reveal
  const reveal = new Transaction({ ...TX_OPTS, version: 2 });
  reveal.addInput({ txid: commitTxid, index: 0, witnessUtxo: { script: ins.outScript, amount: commitAmount } });
  reveal.addOutput({ script: changeScript || w.script, amount: revealOut });
  const rmsg = reveal.preimageWitnessV1(0, [ins.outScript], 0x00, [commitAmount], undefined, ins.script, LEAF_VERSION);
  const rsig = schnorr.sign(rmsg, secret);
  reveal.updateInput(0, { finalScriptWitness: [rsig, ins.script, ins.controlBlock] }, true);
  const revealTx = reveal.extract();

  return {
    commitHex: toHex(commitTx), commitTxid, commitVsize: commit.vsize,
    revealHex: toHex(revealTx), revealTxid: reveal.id, revealVsize: reveal.vsize,
    commitFee, revealFee, feeSats: commitFee + revealFee,
    commitAmount, change, withChange,
    carry, revealOut, // carry: reveal output 0 is spendable wallet change; else it is a 330-sat inscription output
    inscription: ins, wallet: w,
  };
}

/** Independent check of a signed reveal: script path commits to the prevout's output key, and the signature verifies. */
export function verifyReveal({ revealHex, prevOutScript, prevAmount }) {
  const tx = Transaction.fromRaw(fromHex(revealHex), TX_OPTS);
  const wit = RawTx.decode(fromHex(revealHex)).witnesses[0];
  if (wit.length !== 3) return { ok: false, reason: 'witness items' };
  const [sig, script, cb] = wit;
  if (sig.length !== 64) return { ok: false, reason: 'sig length' };
  if ((cb[0] & 0xfe) !== LEAF_VERSION || cb.length !== 33) return { ok: false, reason: 'control block' };
  const internal = cb.slice(1);
  const leaf = leafHash(script);
  const { outputKey, parity } = tweakPubkey(internal, leaf);
  if ((cb[0] & 1) !== parity) return { ok: false, reason: 'parity' };
  if (toHex(p2trScript(outputKey)) !== toHex(prevOutScript)) return { ok: false, reason: 'output key mismatch' };
  // last two ops of the script: <32-byte key> OP_CHECKSIG
  const pk = script.slice(script.length - 33, script.length - 1);
  if (script[script.length - 34] !== 0x20 || script[script.length - 1] !== 0xac) return { ok: false, reason: 'script tail' };
  const msg = tx.preimageWitnessV1(0, [prevOutScript], 0x00, [prevAmount], undefined, script, LEAF_VERSION);
  if (!schnorr.verify(sig, msg, pk)) return { ok: false, reason: 'bad signature' };
  return { ok: true };
}

/** Key-path check for every commit input. */
export function verifyCommit({ commitHex, prevOutScripts, amounts }) {
  const tx = Transaction.fromRaw(fromHex(commitHex), TX_OPTS);
  const raw = RawTx.decode(fromHex(commitHex));
  for (let i = 0; i < raw.inputs.length; i++) {
    const wit = raw.witnesses[i];
    if (!wit || wit.length !== 1 || wit[0].length !== 64) return { ok: false, reason: `input ${i} witness` };
    const outKey = prevOutScripts[i].slice(2);
    const msg = tx.preimageWitnessV1(i, prevOutScripts, 0x00, amounts);
    if (!schnorr.verify(wit[0], msg, outKey)) return { ok: false, reason: `input ${i} bad signature` };
  }
  return { ok: true };
}
