// The 2 of 3 Taproot multisig vault.
//
// Every vault address (the reserve and each user's deposit address) is a Taproot output whose internal key
// is the BIP341 "nothing up my sleeve" point, so there is no key path at all. It has two script leaves:
//
//   multi_a(2, K1, K2, K3)            any two of the three keys move coins (the everyday path)
//   and_v(v:pk(K3), older(12960))     key 3 alone, once the coin has sat for 12,960 blocks (about 90 days)
//
// Descriptor of the reserve:  tr(NUMS, {multi_a(2,K1,K2,K3), and_v(v:pk(K3),older(12960))})
//
//   K1  the app's first key   (the existing btc-vault key)
//   K2  the app's second key  (btc-vault-2, its own record, created and backed up insert only like every key)
//   K3  the recovery key      (held offline by the owner; the app only knows its public half)
//
// A user's deposit address uses the same three keys, each moved by the same public tweak
//   t = taggedHash('merkle/msig/deposit', solanaPubkey32)      K_i' = K_i + t*G,  k_i' = k_i + t
// so the owner can always rebuild any deposit address and its recovery key from K3's secret alone.
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import * as signer from '@scure/btc-signer';
import { taggedHash, toHex, compactSize } from '../btc/taproot.js';

const Point = secp256k1.Point;
const N = Point.CURVE().n;
export const RECOVERY_BLOCKS = 12960;
export const MSIG_DEPOSIT_TAG = 'merkle/msig/deposit';
// The owner's offline recovery key (public half only).
export const RECOVERY_PUBKEY = 'efdad74c7f2ae6f502b5e0e1ae3061d771f7e68ed5856eef7d988a83f2e6cada';

const num = (b) => BigInt('0x' + (toHex(b) || '0'));
const to32 = (n) => Uint8Array.from(Buffer.from(n.toString(16).padStart(64, '0'), 'hex'));
const netOf = (network) => (network === 'mainnet' ? signer.NETWORK : network === 'regtest' ? { ...signer.TEST_NETWORK, bech32: 'bcrt' } : signer.TEST_NETWORK);

// witness: count, empty, sig, sig, script(1+104), control(1+65)
export const MSIG_WITNESS_BYTES = 1 + 1 + 65 + 65 + 105 + 66;
export const KEYPATH_WITNESS_BYTES = 66;

/** secret with an even y public key (BIP340 normal form) */
function evenSecret(secret) {
  const d = num(secret);
  const P = Point.BASE.multiply(d);
  return P.y % 2n === 0n ? d : N - d;
}
const lift = (xonly) => Point.fromHex('02' + toHex(xonly));

export function tweakFor(owner32) { return num(taggedHash(MSIG_DEPOSIT_TAG, owner32)) % N; }

export function tweakPub(xonly, t) {
  if (!t) return new Uint8Array(xonly);
  return lift(xonly).add(Point.BASE.multiply(t)).toBytes(true).slice(1);
}
export function tweakPriv(secret, t) {
  const k = (evenSecret(secret) + (t || 0n)) % N;
  if (k === 0n) throw new Error('multisig: derived key out of range');
  return to32(k);
}

export function recoveryScript(k3) {
  return signer.Script.encode([k3, 'CHECKSIGVERIFY', RECOVERY_BLOCKS, 'CHECKSEQUENCEVERIFY']);
}

/** the vault output for three x only keys -> { address, script, tapLeafScript, ... } */
export function msigPayment(pubs, network = 'mainnet') {
  if (pubs.length !== 3) throw new Error('multisig: three keys are needed');
  const ms = signer.p2tr_ms(2, pubs);
  return signer.p2tr(undefined, [ms, { script: recoveryScript(pubs[2]) }], netOf(network), true);
}

/**
 * The vault's multisig keys.
 * secrets: [k1, k2] (Uint8Array(32) each), recoveryPub: x only K3 (Uint8Array(32) or hex)
 */
export function createMultisig({ secrets, recoveryPub, network = 'mainnet' }) {
  if (!Array.isArray(secrets) || secrets.length !== 2 || secrets.some((s) => !(s instanceof Uint8Array) || s.length !== 32)) throw new Error('multisig: two 32 byte app keys are needed');
  const k3 = typeof recoveryPub === 'string' ? Uint8Array.from(Buffer.from(recoveryPub, 'hex')) : recoveryPub;
  if (!(k3 instanceof Uint8Array) || k3.length !== 32) throw new Error('multisig: the recovery key must be a 32 byte x only key');
  lift(k3); // throws when it is not on the curve
  const base = [schnorr.getPublicKey(secrets[0]), schnorr.getPublicKey(secrets[1]), k3];
  const cache = new Map();
  function forTweak(t) {
    const key = t ? t.toString(16) : 'reserve';
    if (cache.has(key)) return cache.get(key);
    const pubs = base.map((p) => tweakPub(p, t));
    const pay = msigPayment(pubs, network);
    const w = { t, pubs, pay, address: pay.address, script: pay.script };
    cache.set(key, w);
    return w;
  }
  const reserve = forTweak(0n);
  return {
    reserve,
    pubkeys: base.map(toHex),
    descriptor: `tr(${toHex(signer.TAPROOT_UNSPENDABLE_KEY)},{multi_a(2,${base.map(toHex).join(',')}),and_v(v:pk(${toHex(k3)}),older(${RECOVERY_BLOCKS}))})`,
    forOwner(owner32) { return forTweak(tweakFor(owner32)); },
    /** input fields for an output of this vault */
    inputFields(w) { return { tapInternalKey: w.pay.tapInternalKey, tapLeafScript: w.pay.tapLeafScript, tapMerkleRoot: w.pay.tapMerkleRoot }; },
    /** signs input i (an output of wallet w) with both app keys and finalizes it through the 2 of 3 leaf */
    signInput(tx, i, w) {
      tx.signIdx(tweakPriv(secrets[0], w.t), i);
      tx.signIdx(tweakPriv(secrets[1], w.t), i);
      tx.finalizeIdx(i);
    },
  };
}

// ---------- independent checking (BIP341 / BIP342, for the two leaf shapes this vault uses) ----------
function tapLeaf(script, ver = 0xc0) {
  return taggedHash('TapLeaf', new Uint8Array([ver]), compactSize(script.length), script);
}
function cmp(a, b) { for (let i = 0; i < 32; i++) { if (a[i] !== b[i]) return a[i] - b[i]; } return 0; }

/**
 * Checks a script path spend of input i: the control block commits to the prevout's output key, and the
 * leaf (2 of 3 multi_a, or the recovery leaf) is satisfied by valid Schnorr signatures.
 * -> { ok, leaf: 'multisig'|'recovery', reason }
 */
export function checkScriptPath(tx, i, scripts, amounts) {
  const wit = tx.getInput(i).finalScriptWitness;
  const spk = scripts[i];
  if (!wit || wit.length < 3) return { ok: false, reason: 'witness' };
  const control = wit[wit.length - 1], script = wit[wit.length - 2], stack = wit.slice(0, -2);
  if ((control.length - 33) % 32 !== 0 || (control[0] & 0xfe) !== 0xc0) return { ok: false, reason: 'control block' };
  let k = tapLeaf(script, control[0] & 0xfe);
  for (let j = 33; j < control.length; j += 32) {
    const e = control.slice(j, j + 32);
    k = cmp(k, e) < 0 ? taggedHash('TapBranch', k, e) : taggedHash('TapBranch', e, k);
  }
  const internal = control.slice(1, 33);
  const t = num(taggedHash('TapTweak', internal, k));
  if (t >= N) return { ok: false, reason: 'tweak' };
  const Q = lift(internal).add(Point.BASE.multiply(t));
  const Qb = Q.toBytes(true);
  if (toHex(Qb.slice(1)) !== toHex(spk.slice(2)) || (Qb[0] === 3 ? 1 : 0) !== (control[0] & 1)) return { ok: false, reason: 'control block does not match the output' };
  const msg = tx.preimageWitnessV1(i, scripts, 0x00, amounts, -1, script, 0xc0);
  const ops = signer.Script.decode(script);
  // multi_a(2, A, B, C): A CHECKSIG B CHECKSIGADD C CHECKSIGADD 2 NUMEQUAL
  if (ops.length === 8 && ops[1] === 'CHECKSIG' && ops[3] === 'CHECKSIGADD' && ops[5] === 'CHECKSIGADD' && ops[7] === 'NUMEQUAL') {
    const keys = [ops[0], ops[2], ops[4]];
    if (stack.length !== 3) return { ok: false, reason: 'stack size' };
    let good = 0;
    for (let j = 0; j < 3; j++) {
      const sig = stack[stack.length - 1 - j];
      if (sig.length === 0) continue;
      if (sig.length !== 64 || !schnorr.verify(sig, msg, keys[j])) return { ok: false, reason: 'bad signature' };
      good++;
    }
    const need = typeof ops[6] === 'number' ? ops[6] : num(ops[6]);
    return good === Number(need) ? { ok: true, leaf: 'multisig' } : { ok: false, reason: `${good} signatures` };
  }
  // K CHECKSIGVERIFY n CHECKSEQUENCEVERIFY
  if (ops.length === 4 && ops[1] === 'CHECKSIGVERIFY' && ops[3] === 'CHECKSEQUENCEVERIFY') {
    if (stack.length !== 1 || stack[0].length !== 64 || !schnorr.verify(stack[0], msg, ops[0])) return { ok: false, reason: 'bad signature' };
    const n = typeof ops[2] === 'number' ? ops[2] : Number(signer.ScriptNum().decode(ops[2]));
    const seq = tx.getInput(i).sequence ?? 0xffffffff;
    if (tx.version < 2 || (seq & 0x80000000) || (seq & 0x400000) || (seq & 0xffff) < n) return { ok: false, reason: 'recovery not yet open' };
    return { ok: true, leaf: 'recovery' };
  }
  return { ok: false, reason: 'unknown leaf' };
}
