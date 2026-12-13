// BTC vault: Taproot key path addresses on Bitcoin mainnet that the app controls.
//
// Keys: one 32 byte vaultSecret (saved insert only by the foundation as `btc-vault`). The reserve address
// is vaultSecret itself; each Solana user gets a deposit address whose secret is
//   child = (vaultSecret + taggedHash('btclayer/deposit', solanaPubkey32)) mod n
// so nothing new needs to be stored except the address -> owner record that scan() watches.
//
// Records (kv, every key written once, never rewritten):
//   vault:addr    <address>      { address, owner }                 watched deposit addresses
//   vault:dep     <txid:vout>    { txid, vout, sats, address, owner, kind: 'deposit'|'change', seenAt }
//   vault:ver     <txid:vout>    { height, blockHash, confirmations, at }   SPV verified with enough confirmations
//   vault:credit  <txid:vout>    { id, sats, owner, mintSignature, at }
//   vault:pay     <id>           intent { id, address, sats, feeRate, at }
//   vault:paytx   <id>           signed { txid, hex, feeSats, inputs:[..], changeSats, at }  saved BEFORE broadcast
//   vault:paysent <id>           { txid, at }                        first accepted broadcast
//   vault:spent   <txid:vout>    { payoutId }                        our inputs, so nothing is spent twice
//   vault:own     <txid>         { payoutId }                        our own payout txs (their change is not a deposit)
//   vault:final   <txid:vout>    { confirmations, at }               re verified at depositFinalConfirmations: no more rechecks
//   vault:reorg   <txid:vout>    { txid, vout, reason, height, blockHash, credited, at }  failed re verification: out of totals
//   vault:payconf <id>           { txid, height, at }                payout seen confirmed
// Read only: ord:utxo <txid:vout> marks outputs holding inscriptions (owned by the ordinal module).
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { Transaction, Address, OutScript, NETWORK, TEST_NETWORK } from '@scure/btc-signer';
import bs58 from 'bs58';
import { walletFromSecret, tweakSecret, taggedHash, toHex, fromHex, compactSize } from '../btc/taproot.js';
import { createMultisig, checkScriptPath, RECOVERY_PUBKEY, MSIG_WITNESS_BYTES, KEYPATH_WITNESS_BYTES } from './multisig.js';

const N = secp256k1.Point.CURVE().n;
export const INSCRIPTION_GUARD_SATS = 1000n; // outputs at or below this may carry an inscription: never spent
export const CHANGE_DUST = 546n; // change must be strictly above this
export const DEPOSIT_TAG = 'btclayer/deposit';
const TX_OPTS = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true, allowLegacyWitnessUtxo: true };
const NS = {
  addr: 'vault:addr', dep: 'vault:dep', ver: 'vault:ver', credit: 'vault:credit', pay: 'vault:pay',
  paytx: 'vault:paytx', paysent: 'vault:paysent', spent: 'vault:spent', own: 'vault:own', ord: 'ord:utxo',
  final: 'vault:final', reorg: 'vault:reorg', payconf: 'vault:payconf', msig: 'vault:msig',
};
export const MSIG_TEST_SATS = 3000n;
const SCRIPT_FAIL = /script|witness|signature|non-mandatory|mandatory|bad-txns|non-BIP68/i;
const ALL = { limit: 1_000_000 };
const ALREADY = /already (in|known)|txn-already|already in block ?chain|outputs already in utxo set/i;

const num = (b) => BigInt('0x' + (toHex(b) || '0'));
const to32 = (n) => fromHex(n.toString(16).padStart(64, '0'));

/** 32 byte Solana pubkey from base58, or throws */
export function solanaPubkeyBytes(base58) {
  let b;
  try { b = bs58.decode(String(base58 || '')); } catch { throw new Error('invalid Solana address'); }
  if (b.length !== 32) throw new Error('invalid Solana address');
  return new Uint8Array(b);
}

/** child secret for a deposit owner: (vaultSecret + taggedHash(tag, pubkey)) mod n */
export function depositSecret(vaultSecret, solanaPubkeyBase58) {
  const t = num(taggedHash(DEPOSIT_TAG, solanaPubkeyBytes(solanaPubkeyBase58)));
  const k = (num(vaultSecret) + t) % N;
  if (k === 0n) throw new Error('derived key out of range');
  return to32(k);
}

const btcNet = (network) => (network === 'mainnet' ? NETWORK : network === 'regtest' ? { ...TEST_NETWORK, bech32: 'bcrt' } : TEST_NETWORK);

/** output script for any standard address of the given network, or throws */
export function scriptForAddress(address, network = 'mainnet') {
  try { return OutScript.encode(Address(btcNet(network)).decode(String(address || '').trim())); }
  catch { throw new Error('invalid Bitcoin address'); }
}

/**
 * vbytes of a tx with p2tr inputs and outputs of the given script lengths. `inputs` is a count of key path
 * inputs, or a list of each input's witness size in bytes (66 key path, 303 for the 2 of 3 leaf).
 */
export function payoutVbytes(inputs, outScriptLens) {
  const wits = Array.isArray(inputs) ? inputs : Array(inputs).fill(KEYPATH_WITNESS_BYTES);
  const nInputs = wits.length;
  const outs = outScriptLens.reduce((s, L) => s + 8 + compactSize(L).length + L, 0);
  const base = 4 + compactSize(nInputs).length + 41 * nInputs + compactSize(outScriptLens.length).length + outs + 4;
  const wit = 2 + wits.reduce((a, b) => a + b, 0);
  return Math.ceil((base * 4 + wit) / 4);
}

/** Re parse a signed payout and check every key path signature against its prevout. Pure. */
export function verifyPayoutTx({ hex, prevouts /* [{ script: Uint8Array, sats: bigint }] */ }) {
  const tx = Transaction.fromRaw(fromHex(hex), TX_OPTS);
  if (tx.inputsLength !== prevouts.length) return { ok: false, reason: 'input count' };
  const scripts = prevouts.map((p) => p.script);
  const amounts = prevouts.map((p) => BigInt(p.sats));
  for (let i = 0; i < tx.inputsLength; i++) {
    const wit = tx.getInput(i).finalScriptWitness;
    const s = scripts[i];
    if (s.length !== 34 || s[0] !== 0x51 || s[1] !== 0x20) return { ok: false, reason: `input ${i} not taproot` };
    if (wit && wit.length > 1) {
      const r = checkScriptPath(tx, i, scripts, amounts);
      if (!r.ok) return { ok: false, reason: `input ${i} ${r.reason}` };
      continue;
    }
    if (!wit || wit.length !== 1 || wit[0].length !== 64) return { ok: false, reason: `input ${i} witness` };
    const msg = tx.preimageWitnessV1(i, scripts, 0x00, amounts);
    if (!schnorr.verify(wit[0], msg, s.slice(2))) return { ok: false, reason: `input ${i} bad signature` };
  }
  let outSum = 0n;
  const outputs = [];
  for (let i = 0; i < tx.outputsLength; i++) { const o = tx.getOutput(i); outSum += o.amount; outputs.push({ script: o.script, sats: o.amount }); }
  const inSum = amounts.reduce((a, b) => a + b, 0n);
  if (outSum > inSum) return { ok: false, reason: 'outputs exceed inputs' };
  return { ok: true, txid: tx.id, feeSats: inSum - outSum, outputs, vsize: tx.vsize };
}

// Esplora style reads, from createBtc()'s top level (or a test chain with the same methods).
function chainOf(btc) {
  const pick = (k) => (typeof btc[k] === 'function' ? btc[k].bind(btc) : null);
  const c = { utxos: pick('utxos'), broadcast: pick('broadcast'), tipHeight: pick('tipHeight'), feeRate: pick('feeRate'), txStatus: pick('txStatus') };
  for (const k of ['utxos', 'broadcast', 'tipHeight']) if (!c[k]) throw new Error(`vault: btc client has no ${k}()`);
  return c;
}

/**
 * Pure coin selection. coins sorted largest first, each { sats }.
 * feeIncluded false: dest gets `amount`, the fee is on top.
 * feeIncluded true:  `amount` is the whole budget: dest gets amount minus the fee, and the vault never
 *                    lets more than `amount` leave (leftover change at or below dust is not burned to fees).
 * -> { chosen, feeSats, sendSats, changeSats } | { error: 'INSUFFICIENT_FUNDS' | 'AMOUNT_TOO_SMALL', availableSats }
 */
export function planPayout({ coins, destScriptLen, amount, rate, feeIncluded = false }) {
  const chosen = [];
  let sum = 0n;
  const available = coins.reduce((a, u) => a + u.sats, 0n);
  for (const u of coins) {
    chosen.push(u);
    sum += u.sats;
    const wits = chosen.map((c) => c.wit || KEYPATH_WITNESS_BYTES);
    const feeWith = BigInt(Math.ceil(payoutVbytes(wits, [destScriptLen, 34]) * rate));
    const feeNo = BigInt(Math.ceil(payoutVbytes(wits, [destScriptLen]) * rate));
    if (feeIncluded) {
      if (sum === amount) return done(feeNo, amount - feeNo, 0n);
      if (sum - amount > CHANGE_DUST) return done(feeWith, amount - feeWith, sum - amount);
    } else {
      if (sum - amount - feeWith > CHANGE_DUST) return done(feeWith, amount, sum - amount - feeWith);
      if (sum >= amount + feeNo) return done(sum - amount, amount, 0n);
    }
  }
  return { error: 'INSUFFICIENT_FUNDS', availableSats: available };
  function done(feeSats, sendSats, changeSats) {
    if (sendSats <= CHANGE_DUST) return { error: 'AMOUNT_TOO_SMALL', availableSats: available, feeSats };
    return { chosen: [...chosen], feeSats, sendSats, changeSats };
  }
}

function makeLog(log) {
  if (typeof log === 'function') return { info: log, warn: log };
  const l = log || console;
  return { info: (l.info || l.log || (() => {})).bind(l), warn: (l.warn || l.log || (() => {})).bind(l) };
}

const s = (v) => (typeof v === 'bigint' ? v.toString() : v);

export function createVault({ storage, config = {}, log, now = Date.now, btc, lightClient, isActive = async () => false, vaultSecret, vaultSecret2, recoveryPub = RECOVERY_PUBKEY } = {}) {
  if (!storage || typeof storage.kvGet !== 'function') throw new Error('vault: storage is required');
  if (!btc) throw new Error('vault: btc is required');
  if (!lightClient || typeof lightClient.verifyTx !== 'function') throw new Error('vault: lightClient is required');
  if (!(vaultSecret instanceof Uint8Array) || vaultSecret.length !== 32) throw new Error('vault: vaultSecret must be 32 bytes');
  const L = makeLog(log);
  const chain = chainOf(btc);
  const network = config.btcNetwork || btc.network || 'mainnet';
  const minConf = Number.isInteger(config.depositConfirmations) && config.depositConfirmations > 0 ? config.depositConfirmations : 2;
  const finalConf = Math.max(minConf, Number.isInteger(config.depositFinalConfirmations) && config.depositFinalConfirmations > 0 ? config.depositFinalConfirmations : 6);
  const reorgStrikes = Number.isInteger(config.reorgStrikes) && config.reorgStrikes > 0 ? config.reorgStrikes : 2;
  const stuckMs = Number(config.payoutStuckMs) > 0 ? Number(config.payoutStuckMs) : 2 * 60 * 60 * 1000;
  const maxFeeRate = Number(config.maxFeeRate) > 0 ? Number(config.maxFeeRate) : 500;
  const intervalMs = Number(config.vaultScanMs) > 0 ? Number(config.vaultScanMs) : 60_000;
  const secret = new Uint8Array(vaultSecret); // private copy, never logged
  const reserve = walletFromSecret(secret, network);

  let timer = null;
  let running = false;
  let lastScan = null; // { at, tip, utxos:[...] }
  let lastError = null;
  let payChain = Promise.resolve();
  const strikes = new Map(); // txid:vout -> failed re verifications in a row (memory only)
  let lastRecheck = null; // { at, checked, final, reorgs: [...] }
  let lastPayouts = null; // { at, unconfirmed, stuck: [...] }
  const secrets = new Map([[reserve.address, secret]]); // address -> secret (memory only)
  // 2 of 3 multisig: on when the second app key is given. Until a real spend through it has confirmed
  // (vault:msig proven) the vault keeps using its single key addresses; after that every new address,
  // all change, and the reserve are multisig.
  const ms = vaultSecret2 ? createMultisig({ secrets: [secret, new Uint8Array(vaultSecret2)], recoveryPub, network }) : null;
  const msWallets = new Map(ms ? [[ms.reserve.address, ms.reserve]] : []); // address -> multisig wallet
  let msLive = false;
  async function refreshMs() { msLive = !!(ms && (await storage.kvGet(NS.msig, 'proven'))); return msLive; }
  function msFor(owner) {
    const w = ms.forOwner(solanaPubkeyBytes(owner));
    msWallets.set(w.address, w);
    return w;
  }
  const isReserveScript = (sc) => !!sc && (toHex(sc) === toHex(reserve.script) || (ms && toHex(sc) === toHex(ms.reserve.script)));
  const changeScript = () => (msLive ? ms.reserve.script : reserve.script);
  const changeAddress = () => (msLive ? ms.reserve.address : reserve.address);

  function addressFor(owner) {
    if (owner === 'reserve') return reserve.address;
    const k = depositSecret(secret, owner);
    const w = walletFromSecret(k, network);
    secrets.set(w.address, k);
    return w.address;
  }

  async function depositAddress(solanaPubkeyBase58) {
    const owner = bs58.encode(solanaPubkeyBytes(solanaPubkeyBase58)); // canonical form
    if (ms && (msLive || (await refreshMs()))) {
      const address = msFor(owner).address;
      if (!(await storage.kvGet(NS.addr, address))) await storage.kvSet(NS.addr, address, { address, owner, ms: true, at: now() });
      return { address };
    }
    const address = addressFor(owner);
    if (!(await storage.kvGet(NS.addr, address))) await storage.kvSet(NS.addr, address, { address, owner, at: now() });
    return { address };
  }
  const reserveAddress = () => (msLive ? ms.reserve.address : reserve.address);

  async function watched() {
    const rows = await storage.kvList(NS.addr, ALL);
    const list = [{ address: reserve.address, owner: 'reserve' }];
    if (ms) list.push({ address: ms.reserve.address, owner: 'reserve', ms: true });
    for (const r of rows) {
      if (r.value.ms) msFor(r.value.owner);
      list.push(r.value);
    }
    return list;
  }

  function secretFor(address, owner) {
    if (secrets.has(address)) return secrets.get(address);
    const a = addressFor(owner);
    if (a !== address) throw new Error('vault: address does not match its owner');
    return secrets.get(address);
  }

  // ---- scan ----
  async function scan() {
    await refreshMs();
    const tip = await chain.tipHeight();
    const list = await watched();
    const utxos = [];
    const flagged = new Set((await storage.kvList(NS.ord, ALL)).map((r) => r.key));
    const reorged = new Set((await storage.kvList(NS.reorg, ALL)).map((r) => r.key));
    for (const { address, owner, ms: isMs } of list) {
      const rows = await chain.utxos(address);
      for (const u of rows || []) {
        const id = `${u.txid}:${u.vout}`;
        const sats = BigInt(u.value);
        let dep = await storage.kvGet(NS.dep, id);
        if (!dep) {
          const own = await storage.kvGet(NS.own, u.txid);
          dep = { txid: u.txid, vout: u.vout, sats: sats.toString(), address, owner, kind: own ? 'change' : 'deposit', seenAt: now() };
          await storage.kvSet(NS.dep, id, dep);
          L.info(`vault: new ${dep.kind} ${id} ${sats} sats to ${owner === 'reserve' ? 'reserve' : 'a deposit address'}`);
        }
        const height = u.status?.confirmed ? u.status.block_height : null;
        let confirmations = height != null ? Math.max(0, tip - height + 1) : 0;
        let ver = await storage.kvGet(NS.ver, id);
        if (!ver && confirmations >= minConf && !reorged.has(id)) {
          let r = null;
          try { r = await lightClient.verifyTx(u.txid); } catch (e) { L.warn(`vault: proof check failed for ${u.txid}: ${e.message}`); }
          if (r && r.ok && Number(r.confirmations) >= minConf) {
            ver = { height: r.height ?? null, blockHash: r.blockHash ?? null, confirmations: Number(r.confirmations), at: now() };
            await storage.kvSet(NS.ver, id, ver);
          } else if (r) confirmations = Math.min(confirmations, Number(r.confirmations) || 0);
        }
        utxos.push({
          txid: u.txid, vout: u.vout, sats, address, owner, height, confirmations, ms: !!isMs, wit: isMs ? MSIG_WITNESS_BYTES : KEYPATH_WITNESS_BYTES,
          verified: !!ver && !reorged.has(id), reorged: reorged.has(id), kind: dep.kind, inscription: sats <= INSCRIPTION_GUARD_SATS || flagged.has(id),
        });
      }
    }
    lastScan = { at: now(), tip, utxos };
    lastError = null;
    return { tip, utxos: utxos.length, verified: utxos.filter((u) => u.verified).length };
  }

  // ---- credits ----
  async function pendingCredits() {
    const deps = await storage.kvList(NS.dep, ALL);
    const out = [];
    for (const { key, value: d } of deps) {
      if (d.kind !== 'deposit') continue;
      if (await storage.kvGet(NS.credit, key)) continue;
      const ver = await storage.kvGet(NS.ver, key);
      const reorg = await storage.kvGet(NS.reorg, key);
      const live = lastScan?.utxos.find((u) => `${u.txid}:${u.vout}` === key);
      const item = {
        id: key, txid: d.txid, vout: d.vout, sats: BigInt(d.sats), owner: d.owner,
        confirmations: live ? live.confirmations : ver ? ver.confirmations : 0, verified: !!ver && !reorg,
      };
      if (reorg) item.reorged = true;
      out.push(item);
    }
    return out;
  }

  async function markCredited(id, { mintSignature } = {}) {
    if (typeof mintSignature !== 'string' || !mintSignature) throw new Error('vault: mintSignature is required');
    const prev = await storage.kvGet(NS.credit, id);
    if (prev) {
      if (prev.mintSignature === mintSignature) return { ...prev, already: true };
      throw new Error(`vault: ${id} already credited`);
    }
    const d = await storage.kvGet(NS.dep, id);
    if (!d || d.kind !== 'deposit') throw new Error(`vault: unknown deposit ${id}`);
    if (!(await storage.kvGet(NS.ver, id))) throw new Error(`vault: deposit ${id} is not verified`);
    if (await storage.kvGet(NS.reorg, id)) throw new Error(`vault: deposit ${id} left the best chain`);
    const rec = { id, sats: d.sats, owner: d.owner, mintSignature, at: now() };
    await storage.kvSet(NS.credit, id, rec);
    return rec;
  }

  // ---- re verification (reorgs) ----
  // One deposit (or own change output) re checked through the light client. A failure holds it; after
  // `reorgStrikes` failures in a row an insert only vault:reorg record takes it out of every total.
  async function recheckDeposit(id) {
    const ver = await storage.kvGet(NS.ver, id);
    if (!ver) return { ok: false, reason: 'not verified' };
    if (await storage.kvGet(NS.reorg, id)) return { ok: false, reason: 'left the best chain', reorged: true };
    const txid = String(id).split(':')[0];
    let r;
    try { r = await lightClient.verifyTx(txid); } catch (e) {
      L.warn(`vault: re verification of ${id} could not run: ${e.message}`);
      return { ok: false, reason: 'proof check unavailable', transient: true };
    }
    if (r && r.ok && Number(r.confirmations) >= minConf) {
      strikes.delete(id);
      const confirmations = Number(r.confirmations);
      if (confirmations >= finalConf && !(await storage.kvGet(NS.final, id))) await storage.kvSet(NS.final, id, { confirmations, height: r.height ?? null, blockHash: r.blockHash ?? null, at: now() });
      return { ok: true, confirmations };
    }
    const reason = (r && r.reason) || 'proof no longer checks';
    const n = (strikes.get(id) || 0) + 1;
    strikes.set(id, n);
    if (n >= reorgStrikes) {
      const credit = await storage.kvGet(NS.credit, id);
      const [, vout] = String(id).split(':');
      const rec = { txid, vout: Number(vout), reason, height: ver.height ?? null, blockHash: ver.blockHash ?? null, credited: !!credit, at: now() };
      if (credit) rec.creditedSats = credit.sats;
      if (!(await storage.kvGet(NS.reorg, id))) {
        await storage.kvSet(NS.reorg, id, rec);
        L.warn(`vault: ${id} failed re verification (${reason}); left out of verified totals`);
      }
      strikes.delete(id);
      return { ok: false, reason, reorged: true };
    }
    return { ok: false, reason };
  }

  // Every verified output below depositFinalConfirmations is re verified.
  async function recheck() {
    const vers = await storage.kvList(NS.ver, ALL);
    const finals = new Set((await storage.kvList(NS.final, ALL)).map((r) => r.key));
    let checked = 0, final = 0;
    for (const { key } of vers) {
      if (finals.has(key)) continue;
      if (await storage.kvGet(NS.reorg, key)) continue;
      checked++;
      const r = await recheckDeposit(key);
      if (r.ok && r.confirmations >= finalConf) final++;
    }
    const reorgs = (await storage.kvList(NS.reorg, ALL)).map((r) => ({ id: r.key, ...r.value }));
    lastRecheck = { at: now(), checked, final, reorgs };
    if (lastScan && reorgs.length) {
      const keys = new Set(reorgs.map((r) => r.id));
      lastScan.utxos = lastScan.utxos.map((u) => (keys.has(`${u.txid}:${u.vout}`) ? { ...u, verified: false, reorged: true } : u));
    }
    return { checked, final, reorgs: reorgs.length };
  }

  // ---- payout ----
  async function spendable(payoutId, { only } = {}) {
    if (!lastScan) await scan();
    const out = [];
    for (const u of lastScan.utxos) {
      if (!u.verified || u.inscription) continue;
      if (only === 'single' && u.ms) continue;
      if (!only && u.ms && !msLive) continue; // multisig coins wait until a multisig spend has confirmed
      const id = `${u.txid}:${u.vout}`;
      if (await storage.kvGet(NS.ord, id)) continue;
      if (await storage.kvGet(NS.reorg, id)) continue;
      const sp = await storage.kvGet(NS.spent, id);
      if (sp && sp.payoutId !== payoutId) continue;
      out.push(u);
    }
    return out.sort((a, b) => (b.sats > a.sats ? 1 : b.sats < a.sats ? -1 : 0));
  }

  async function broadcastSaved(id, signed) {
    try {
      await chain.broadcast(signed.hex, signed.txid);
    } catch (e) {
      if (!ALREADY.test(String(e.message))) throw e;
    }
    if (!(await storage.kvGet(NS.paysent, id))) await storage.kvSet(NS.paysent, id, { txid: signed.txid, at: now() });
    return result(signed);
  }
  const result = (signed) => ({
    txid: signed.txid, feeSats: BigInt(signed.feeSats),
    sentSats: BigInt(signed.sentSats ?? 0), // what the destination receives
  });

  function capError(feeSats, maxFeeSats) {
    const e = new Error(`vault: payout fee ${feeSats} sats is above the cap of ${maxFeeSats}`);
    e.code = 'FEE_OVER_CAP';
    e.feeSats = feeSats;
    e.maxFeeSats = maxFeeSats;
    return e;
  }
  function planError(plan) {
    const e = new Error(plan.error === 'AMOUNT_TOO_SMALL' ? 'vault: amount after the fee is below dust' : 'vault: insufficient verified funds');
    e.code = plan.error;
    e.availableSats = plan.availableSats;
    if (plan.feeSats !== undefined) e.feeSats = plan.feeSats;
    return e;
  }
  async function rateFor(feeRate, intent) {
    let rate = Number(feeRate ?? intent?.feeRate ?? (chain.feeRate ? await chain.feeRate() : 1));
    if (!Number.isFinite(rate) || rate < 1) rate = 1;
    // Never below the floor, whoever asked for the rate.
    const floor = Math.max(1, Math.ceil(Number(btc?.minFeeRate ?? config.btcMinFeeRate ?? 1) || 1));
    if (rate < floor) rate = floor;
    if (rate > maxFeeRate) throw new Error('vault: fee rate too high');
    return rate;
  }

  /**
   * Read only: what payout() would do now. Lets a caller check the fee before it burns anything.
   * -> { ok, feeSats, sendSats, totalSats, feeRate } | { ok: false, code, ... }
   */
  async function payoutQuote({ address, sats, feeRate, feeIncluded = false, maxFeeSats } = {}) {
    const amount = BigInt(sats);
    const destScript = scriptForAddress(address, network);
    const rate = await rateFor(feeRate);
    await scan();
    const plan = planPayout({ coins: await spendable(null), destScriptLen: destScript.length, amount, rate, feeIncluded });
    if (plan.error) return { ok: false, code: plan.error, availableSats: plan.availableSats, feeRate: rate };
    const total = plan.sendSats + plan.feeSats;
    if (maxFeeSats !== undefined && maxFeeSats !== null && plan.feeSats > BigInt(maxFeeSats)) return { ok: false, code: 'FEE_OVER_CAP', feeSats: plan.feeSats, sendSats: plan.sendSats, totalSats: total, feeRate: rate };
    return { ok: true, feeSats: plan.feeSats, sendSats: plan.sendSats, totalSats: total, feeRate: rate };
  }

  async function payoutNow({ id, address, sats, feeRate, feeIncluded = false, maxFeeSats }) {
    if (typeof id !== 'string' || !id || id.length > 200) throw new Error('vault: payout id is required');
    const amount = BigInt(sats);
    if (amount <= CHANGE_DUST) throw new Error('vault: payout amount is below dust');
    if (network !== 'mainnet' && config.allowNonMainnet !== true) throw new Error('vault: payouts are mainnet only');
    const destScript = scriptForAddress(address, network);
    if (!(await isActive())) throw new Error('vault: not active');
    const inc = feeIncluded === true;
    const cap = maxFeeSats === undefined || maxFeeSats === null ? null : BigInt(maxFeeSats);

    let intent = await storage.kvGet(NS.pay, id);
    if (intent) {
      if (intent.address !== String(address).trim() || intent.sats !== amount.toString() || !!intent.feeIncluded !== inc) throw new Error(`vault: payout ${id} exists with different details`);
    }
    const signedPrev = await storage.kvGet(NS.paytx, id);
    if (signedPrev) return broadcastSaved(id, signedPrev); // rebroadcast the same raw tx

    const rate = await rateFor(feeRate, intent);
    if (!intent) {
      intent = { id, address: String(address).trim(), sats: amount.toString(), feeRate: rate, at: now() };
      if (inc) intent.feeIncluded = true;
      if (cap !== null) intent.maxFeeSats = cap.toString();
      await storage.kvSet(NS.pay, id, intent);
    }

    await scan();
    const coins = await spendable(id);
    const plan = planPayout({ coins, destScriptLen: destScript.length, amount, rate, feeIncluded: inc });
    if (plan.error) throw planError(plan);
    const capNow = cap ?? (intent.maxFeeSats ? BigInt(intent.maxFeeSats) : null);
    if (capNow !== null && plan.feeSats > capNow) throw capError(plan.feeSats, capNow);
    const { chosen, feeSats: fee, sendSats, changeSats: change } = plan;

    const tx = new Transaction({ ...TX_OPTS, version: 2 });
    addCoins(tx, chosen);
    tx.addOutput({ script: destScript, amount: sendSats });
    if (change > 0n) tx.addOutput({ script: changeScript(), amount: change });
    signCoins(tx, chosen);
    const hex = toHex(tx.extract());
    const txid = tx.id;
    const signed = {
      txid, hex, feeSats: fee.toString(), sentSats: sendSats.toString(), changeSats: change.toString(), changeAddress: changeAddress(), feeRate: rate, at: now(),
      inputs: chosen.map((u) => ({ txid: u.txid, vout: u.vout, sats: u.sats.toString(), address: u.address })),
    };
    if (inc) signed.feeIncluded = true;
    // mark inputs and our own txid, then save the signed tx, then broadcast
    for (const u of chosen) {
      const k = `${u.txid}:${u.vout}`;
      if (!(await storage.kvGet(NS.spent, k))) await storage.kvSet(NS.spent, k, { payoutId: id });
    }
    if (!(await storage.kvGet(NS.own, txid))) await storage.kvSet(NS.own, txid, { payoutId: id });
    await storage.kvSet(NS.paytx, id, signed);
    L.info(`vault: payout ${id} ${sendSats} sats signed as ${txid}`);
    return broadcastSaved(id, signed);
  }

  function walletOf(u) {
    if (u.ms) {
      const w = msWallets.get(u.address) || (u.owner !== 'reserve' ? msFor(u.owner) : null);
      if (!w || w.address !== u.address) throw new Error('vault: multisig address does not match its owner');
      return w;
    }
    return walletFromSecret(secretFor(u.address, u.owner), network);
  }
  function addCoins(tx, coins) {
    for (const u of coins) {
      const w = walletOf(u);
      tx.addInput({ txid: u.txid, index: u.vout, witnessUtxo: { script: w.script, amount: u.sats }, ...(u.ms ? ms.inputFields(w) : {}) });
    }
  }
  // multisig inputs sign through the 2 of 3 leaf with both app keys; single key inputs by key path
  function signCoins(tx, coins) {
    const scripts = [], amounts = [];
    for (let i = 0; i < tx.inputsLength; i++) { const w = tx.getInput(i).witnessUtxo; scripts.push(w.script); amounts.push(w.amount); }
    coins.forEach((u, i) => { if (u.ms) ms.signInput(tx, i, walletOf(u)); });
    coins.forEach((u, i) => {
      if (u.ms) return;
      const msg = tx.preimageWitnessV1(i, scripts, 0x00, amounts);
      tx.updateInput(i, { finalScriptWitness: [schnorr.sign(msg, tweakSecret(secretFor(u.address, u.owner)))] }, true);
    });
  }

  /**
   * payout({ id, address, sats, feeRate?, feeIncluded?, maxFeeSats? }) -> { txid, feeSats, sentSats }
   * feeIncluded: `sats` is the whole budget (destination gets sats minus the fee); total leaving the vault <= sats.
   * maxFeeSats: refuse (code FEE_OVER_CAP) when the fee would be larger. Nothing is signed then.
   */
  function payout(args) {
    const p = payChain.then(() => payoutNow(args || {}));
    payChain = p.catch(() => {});
    return p;
  }

  // Rebroadcasts every saved payout not yet seen confirmed; lists the ones stuck longer than payoutStuckMs.
  async function maintainPayouts() {
    const signedRows = await storage.kvList(NS.paytx, ALL);
    const stuck = [];
    let unconfirmed = 0;
    const msFailed = !!(await storage.kvGet(NS.msig, 'failed'));
    for (const { key: id, value: signed } of signedRows) {
      if (await storage.kvGet(NS.payconf, id)) continue;
      if (msFailed && id === 'msig-test-out') continue;
      let st = null;
      if (chain.txStatus) { try { st = await chain.txStatus(signed.txid); } catch { st = null; } }
      if (st && st.confirmed) {
        await storage.kvSet(NS.payconf, id, { txid: signed.txid, height: st.block_height ?? null, at: now() });
        continue;
      }
      unconfirmed++;
      const sent = await storage.kvGet(NS.paysent, id);
      const since = Number(sent?.at ?? signed.at);
      const ageMs = now() - since;
      if (sent && ageMs > stuckMs) stuck.push({ id, txid: signed.txid, ageMs, feeRate: signed.feeRate, sentSats: signed.sentSats ?? null });
      if (!(await isActive())) continue;
      try { await broadcastSaved(id, signed); } catch (e) { L.warn(`vault: rebroadcast of ${id} failed: ${e.message}`); }
    }
    lastPayouts = { at: now(), unconfirmed, stuck };
    return { unconfirmed, stuck: stuck.length };
  }

  // ---- reporting ----
  // Change of our own payouts that is not verified yet still counts: it comes only from verified inputs
  // of a transaction we signed; if that transaction never confirms, those inputs are still ours.
  async function pendingChange(spentKeys) {
    const out = [];
    const byId = new Map(lastScan.utxos.map((u) => [`${u.txid}:${u.vout}`, u]));
    for (const { value: signed } of await storage.kvList(NS.paytx, ALL)) {
      const own = signed.ownOuts || (BigInt(signed.changeSats || 0) > 0n ? [{ vout: 1, sats: signed.changeSats, address: signed.changeAddress || reserve.address }] : []);
      for (const o of own) {
        const k = `${signed.txid}:${o.vout}`;
        if (spentKeys.has(k)) continue;
        const live = byId.get(k);
        if (live && (live.verified || live.reorged)) continue; // verified ones are counted as they are
        if (await storage.kvGet(NS.reorg, k)) continue;
        out.push({ txid: signed.txid, vout: o.vout, sats: BigInt(o.sats), address: o.address || reserve.address, height: live?.height ?? null, verified: true, pendingChange: true });
      }
    }
    return out;
  }

  async function reserves() {
    if (!lastScan) await scan();
    const spentKeys = new Set((await storage.kvList(NS.spent, ALL)).map((r) => r.key));
    const reorgKeys = new Set((await storage.kvList(NS.reorg, ALL)).map((r) => r.key));
    const utxos = lastScan.utxos.filter((u) => !spentKeys.has(`${u.txid}:${u.vout}`))
      .map((u) => (reorgKeys.has(`${u.txid}:${u.vout}`) ? { ...u, verified: false, reorged: true } : u));
    const pend = await pendingChange(spentKeys);
    const pendKeys = new Set(pend.map((p) => `${p.txid}:${p.vout}`));
    const listed = utxos.filter((u) => !pendKeys.has(`${u.txid}:${u.vout}`))
      .map((u) => ({ txid: u.txid, vout: u.vout, sats: u.sats, address: u.address, height: u.height, verified: u.verified, ...(u.reorged ? { reorged: true } : {}) }));
    listed.push(...pend);
    const sats = listed.filter((u) => u.verified).reduce((a, u) => a + u.sats, 0n);
    const credits = await storage.kvList(NS.credit, ALL);
    const creditedSats = credits.reduce((a, r) => a + BigInt(r.value.sats), 0n);
    let paidOutSats = 0n;
    for (const r of await storage.kvList(NS.paysent, ALL)) {
      const p = await storage.kvGet(NS.pay, r.key);
      if (p) paidOutSats += BigInt(p.sats);
    }
    // BTC the owner took back from the reserve. Of it, burnedSats were credited sats whose tokens were burned.
    let returnedSats = 0n;
    for (const r of await storage.kvList('vault:refund', ALL)) {
      returnedSats += BigInt(r.value.sats);
      paidOutSats += BigInt(r.value.burnedSats ?? 0);
    }
    const reorgs = await storage.kvList(NS.reorg, ALL);
    const out = { sats, utxos: listed, creditedSats, paidOutSats, ...(returnedSats ? { returnedSats } : {}) };
    if (reorgs.length) {
      out.reorgedSats = reorgs.reduce((a, r) => a + BigInt((r.value.creditedSats ?? 0)), 0n);
      out.reorgs = reorgs.map((r) => ({ id: r.key, credited: !!r.value.credited, reason: r.value.reason }));
    }
    return out;
  }

  function status() {
    const u = lastScan?.utxos || [];
    const out = {
      running,
      reserveAddress: reserveAddress(),
      ...(ms ? { multisig: msLive } : {}),
      depositConfirmations: minConf,
      depositFinalConfirmations: finalConf,
    };
    if (lastScan) {
      out.lastScanAt = lastScan.at;
      out.tip = lastScan.tip;
      out.utxos = u.length;
      out.verifiedSats = s(u.filter((x) => x.verified).reduce((a, x) => a + x.sats, 0n));
    }
    if (lastRecheck?.reorgs.length) {
      out.reorgs = lastRecheck.reorgs.map((r) => ({ id: r.id, reason: r.reason, credited: !!r.credited, ...(r.creditedSats ? { creditedSats: String(r.creditedSats) } : {}), at: r.at }));
    }
    if (lastPayouts) {
      if (lastPayouts.unconfirmed) out.unconfirmedPayouts = lastPayouts.unconfirmed;
      if (lastPayouts.stuck.length) out.stuckPayouts = lastPayouts.stuck.map((x) => ({ id: x.id, txid: x.txid, ageMs: x.ageMs, feeRate: x.feeRate }));
    }
    if (lastError) out.lastError = lastError;
    return out;
  }

  async function tick() {
    let r = null;
    try { r = await scan(); }
    catch (e) { lastError = e.message; L.warn(`vault: scan failed: ${e.message}`); return null; }
    try { r.recheck = await recheck(); } catch (e) { lastError = e.message; L.warn(`vault: recheck failed: ${e.message}`); }
    try { r.payouts = await maintainPayouts(); } catch (e) { lastError = e.message; L.warn(`vault: payout upkeep failed: ${e.message}`); }
    try { const m = await migrate(); if (m) r.multisig = m; } catch (e) { L.warn(`vault: multisig move waiting: ${e.message}`); }
    return r;
  }
  function start() {
    if (running) return;
    running = true;
    const loop = async () => { if (!running) return; await tick(); if (running) timer = setTimeout(loop, intervalMs); };
    loop();
  }
  function stop() { running = false; if (timer) clearTimeout(timer); timer = null; }

  // Reads a Relay PSBT that spends reserve coins (single key or multisig reserve), adds what the multisig
  // inputs need, and when they do, takes the extra fee their bigger witness costs out of the change that
  // goes back to the reserve, so the tx keeps the fee rate Relay priced it at.
  async function readRelayPsbt(psbtHex, { maxFeeSats } = {}) {
    const tx = Transaction.fromPSBT(fromHex(psbtHex), { ...TX_OPTS });
    const coins = [], keys = [];
    let inSats = 0n;
    for (let i = 0; i < tx.inputsLength; i++) {
      const inp = tx.getInput(i);
      const sc = inp.witnessUtxo?.script, amt = inp.witnessUtxo?.amount;
      if (!isReserveScript(sc)) throw new Error('vault: relay input is not a reserve coin');
      const isMs = !!ms && toHex(sc) === toHex(ms.reserve.script);
      if (isMs) tx.updateInput(i, ms.inputFields(ms.reserve), true);
      coins.push({ ms: isMs, address: isMs ? ms.reserve.address : reserve.address, owner: 'reserve', sats: BigInt(amt) });
      inSats += BigInt(amt);
      keys.push(`${toHex(inp.txid)}:${inp.index}`);
    }
    const outs = [];
    for (let i = 0; i < tx.outputsLength; i++) {
      const o = tx.getOutput(i);
      outs.push({ i, amount: BigInt(o.amount ?? 0n), mine: isReserveScript(o.script), len: o.script ? o.script.length : 0 });
    }
    let outAll = outs.reduce((a, o) => a + o.amount, 0n);
    const nMs = coins.filter((c) => c.ms).length;
    if (nMs) {
      const keyVb = payoutVbytes(coins.length, outs.map((o) => o.len));
      const realVb = payoutVbytes(coins.map((c) => (c.ms ? MSIG_WITNESS_BYTES : KEYPATH_WITNESS_BYTES)), outs.map((o) => o.len));
      const fee = inSats - outAll;
      let extra = BigInt(Math.ceil((Number(fee) / keyVb) * (realVb - keyVb)));
      if (maxFeeSats !== undefined && fee + extra > BigInt(maxFeeSats)) extra = BigInt(maxFeeSats) - fee;
      const back = outs.filter((o) => o.mine).sort((a, b) => (b.amount > a.amount ? 1 : -1))[0];
      if (back && extra > 0n && back.amount - extra > CHANGE_DUST) {
        tx.updateOutput(back.i, { amount: back.amount - extra }, true);
        back.amount -= extra;
        outAll -= extra;
      }
    }
    const toOthers = outs.filter((o) => !o.mine).reduce((a, o) => a + o.amount, 0n);
    return { tx, coins, keys, inSats, outAll, toOthers, fee: inSats - outAll };
  }
  function signRelay(tx, coins) {
    const scripts = [], amounts = [];
    for (let i = 0; i < tx.inputsLength; i++) { const w = tx.getInput(i).witnessUtxo; scripts.push(w.script); amounts.push(w.amount); }
    coins.forEach((c, i) => { if (c.ms) ms.signInput(tx, i, ms.reserve); });
    coins.forEach((c, i) => {
      if (c.ms) return;
      const msg = tx.preimageWitnessV1(i, scripts, 0x00, amounts);
      tx.updateInput(i, { finalScriptWitness: [schnorr.sign(msg, tweakSecret(secret))] }, true);
    });
  }

  // Owner refund: signs a Relay deposit PSBT that spends reserve coins, checks every output, marks the
  // inputs spent (so reserves and minting drop by the same sats), then broadcasts it.
  async function signRelayRefund({ psbtHex, maxOutSats }) {
    const { tx, coins, keys, toOthers, fee } = await readRelayPsbt(psbtHex, { maxFeeSats: 20_000n });
    if (toOthers > BigInt(maxOutSats)) throw new Error('vault: refund pays out more than asked');
    if (fee > 20_000n) throw new Error('vault: refund fee too high');
    signRelay(tx, coins);
    const hex = toHex(tx.extract());
    for (const k of keys) if (!(await storage.kvGet(NS.spent, k))) await storage.kvSet(NS.spent, k, { payoutId: 'owner-refund' });
    // change back to the reserve is our own coin, never a new deposit to mint against
    if (!(await storage.kvGet(NS.own, tx.id))) await storage.kvSet(NS.own, tx.id, { payoutId: 'owner-refund' });
    const txid = await btc.broadcast(hex, tx.id);
    if (!(await storage.kvGet('vault:refund', tx.id))) await storage.kvSet('vault:refund', tx.id, { txid: tx.id, sats: (toOthers + fee).toString(), at: now() });
    L.info(`vault: owner refund sent ${toOthers} sats to Relay, tx ${tx.id}`);
    return { txid: tx.id || txid, sentSats: toOthers, feeSats: fee };
  }

  // Pays a user through Relay: signs a Relay PSBT that spends only free reserve coins, sends at most outSats
  // to anyone but the reserve, and costs at most maxFeeSats. The signed tx is saved under `id` before it is
  // broadcast, so a retry rebroadcasts the same tx and never pays twice.
  async function signRelayPayout({ id, psbtHex, outSats, maxFeeSats }) {
    if (typeof id !== 'string' || !id) throw new Error('vault: relay payout id is required');
    const saved = await storage.kvGet(NS.paytx, id);
    if (saved) return broadcastSaved(id, saved);
    if (!(await isActive())) throw new Error('vault: not active');
    const { tx, coins, keys, toOthers, fee } = await readRelayPsbt(psbtHex, { maxFeeSats });
    for (const k of keys) {
      const taken = await storage.kvGet(NS.spent, k);
      if (taken && taken.payoutId !== id) throw new Error('vault: relay input is already spoken for');
      if (await storage.kvGet(NS.ord, k)) throw new Error('vault: relay input carries an inscription');
    }
    if (toOthers > BigInt(outSats)) throw new Error('vault: relay payout sends more than asked');
    if (fee < 0n || fee > BigInt(maxFeeSats)) throw capError(fee, BigInt(maxFeeSats));
    signRelay(tx, coins);
    const signed = { id, txid: tx.id, hex: toHex(tx.extract()), feeSats: fee.toString(), sentSats: toOthers.toString(), relay: true, at: now() };
    for (const k of keys) if (!(await storage.kvGet(NS.spent, k))) await storage.kvSet(NS.spent, k, { payoutId: id });
    if (!(await storage.kvGet(NS.own, tx.id))) await storage.kvSet(NS.own, tx.id, { payoutId: id });
    await storage.kvSet(NS.paytx, id, signed);
    L.info(`vault: relay payout ${id} sends ${toOthers} sats, tx ${tx.id}`);
    return broadcastSaved(id, signed);
  }

  // ---- move to multisig ----
  // msigStart() (owner, once) begins it. Each tick then: 1) sends MSIG_TEST_SATS from the single key
  // reserve to the multisig reserve; 2) once that is verified, spends it through the 2 of 3 leaf back to
  // the multisig reserve; 3) once that spend is verified on Bitcoin, the multisig is proven: new addresses,
  // change and the reserve switch over, and every single key coin is swept into the multisig reserve.
  // If Bitcoin refuses the multisig spend, it stops there (failed) and the vault keeps its single key.
  async function internalMove({ id, coins, outSats, toScript, toAddress, rate }) {
    const wits = coins.map((u) => u.wit || KEYPATH_WITNESS_BYTES);
    const total = coins.reduce((a, u) => a + u.sats, 0n);
    const send = outSats ?? null;
    const outs = send === null ? [toScript.length] : [toScript.length, 34];
    const fee = BigInt(Math.ceil(payoutVbytes(wits, outs) * rate));
    const first = send === null ? total - fee : send;
    const change = send === null ? 0n : total - send - fee;
    if (first <= INSCRIPTION_GUARD_SATS || (send !== null && change <= CHANGE_DUST)) throw new Error('vault: not enough to move');
    const tx = new Transaction({ ...TX_OPTS, version: 2 });
    addCoins(tx, coins);
    tx.addOutput({ script: toScript, amount: first });
    const ownOuts = [{ vout: 0, sats: first.toString(), address: toAddress }];
    if (change > 0n) { tx.addOutput({ script: reserve.script, amount: change }); ownOuts.push({ vout: 1, sats: change.toString(), address: reserve.address }); }
    signCoins(tx, coins);
    const signed = {
      txid: tx.id, hex: toHex(tx.extract()), feeSats: fee.toString(), sentSats: '0', changeSats: '0', ownOuts, feeRate: rate, internal: true, at: now(),
      inputs: coins.map((u) => ({ txid: u.txid, vout: u.vout, sats: u.sats.toString(), address: u.address })),
    };
    for (const u of coins) { const k = `${u.txid}:${u.vout}`; if (!(await storage.kvGet(NS.spent, k))) await storage.kvSet(NS.spent, k, { payoutId: id }); }
    if (!(await storage.kvGet(NS.own, tx.id))) await storage.kvSet(NS.own, tx.id, { payoutId: id });
    await storage.kvSet(NS.paytx, id, signed);
    L.info(`vault: ${id} signed as ${tx.id}`);
    return signed;
  }

  async function msigStart() {
    if (!ms) throw new Error('vault: the multisig keys are not set up');
    if (!(await storage.kvGet(NS.msig, 'start'))) await storage.kvSet(NS.msig, 'start', { at: now(), address: ms.reserve.address });
    return msigStatus();
  }

  async function msigStatus() {
    if (!ms) return { enabled: false };
    const [start, proven, failed, sweep] = await Promise.all(['start', 'proven', 'failed', 'sweep'].map((k) => storage.kvGet(NS.msig, k)));
    const tin = await storage.kvGet(NS.paytx, 'msig-test-in');
    const tout = await storage.kvGet(NS.paytx, 'msig-test-out');
    const step = failed ? 'failed' : sweep ? 'done' : proven ? 'sweeping' : tout ? 'waiting for the multisig spend to confirm' : tin ? 'waiting for the test coin to confirm' : start ? 'starting' : 'not started';
    return {
      enabled: true, step, address: ms.reserve.address, descriptor: ms.descriptor, pubkeys: ms.pubkeys,
      ...(tin ? { testIn: tin.txid } : {}), ...(tout ? { testOut: tout.txid } : {}), ...(proven ? { proven: proven.txid } : {}),
      ...(sweep ? { sweep: sweep.txid, sweptSats: sweep.sats } : {}), ...(failed ? { failed: failed.reason } : {}),
    };
  }

  const verifiedOut = (txid, vout) => lastScan?.utxos.find((u) => u.txid === txid && u.vout === vout && u.verified);

  async function migrate() {
    if (!ms || !(await storage.kvGet(NS.msig, 'start')) || (await storage.kvGet(NS.msig, 'failed')) || (await storage.kvGet(NS.msig, 'sweep'))) return null;
    if (!(await isActive())) return null;
    if (!lastScan) await scan();
    const rate = await rateFor(null);
    if (!(await storage.kvGet(NS.msig, 'proven'))) {
      let tin = await storage.kvGet(NS.paytx, 'msig-test-in');
      if (!tin) {
        const coins = await spendable('msig-test-in', { only: 'single' });
        const plan = planPayout({ coins, destScriptLen: 34, amount: MSIG_TEST_SATS, rate });
        if (plan.error) throw planError(plan);
        tin = await internalMove({ id: 'msig-test-in', coins: plan.chosen, outSats: MSIG_TEST_SATS, toScript: ms.reserve.script, toAddress: ms.reserve.address, rate });
        await broadcastSaved('msig-test-in', tin);
        return { step: 'test coin sent', txid: tin.txid };
      }
      let tout = await storage.kvGet(NS.paytx, 'msig-test-out');
      if (!tout) {
        const coin = verifiedOut(tin.txid, 0);
        if (!coin) return { step: 'waiting for the test coin to confirm' };
        tout = await internalMove({ id: 'msig-test-out', coins: [coin], toScript: ms.reserve.script, toAddress: ms.reserve.address, rate });
      }
      const out = verifiedOut(tout.txid, 0);
      if (out) {
        await storage.kvSet(NS.msig, 'proven', { txid: tout.txid, at: now() });
        await refreshMs();
        L.info(`vault: multisig proven on Bitcoin by ${tout.txid}; new addresses and change are multisig now`);
      } else {
        try { await broadcastSaved('msig-test-out', tout); }
        catch (e) {
          if (SCRIPT_FAIL.test(String(e.message))) {
            await storage.kvSet(NS.msig, 'failed', { reason: String(e.message).slice(0, 300), txid: tout.txid, at: now() });
            L.warn(`vault: Bitcoin refused the multisig spend (${e.message}); the vault stays on its single key`);
            return { step: 'failed' };
          }
          throw e;
        }
        return { step: 'waiting for the multisig spend to confirm', txid: tout.txid };
      }
    }
    // proven: sweep every free single key coin into the multisig reserve
    let sw = await storage.kvGet(NS.paytx, 'msig-sweep');
    if (!sw) {
      const coins = await spendable('msig-sweep', { only: 'single' });
      const total = coins.reduce((a, u) => a + u.sats, 0n);
      if (!coins.length || total < 5000n) { await storage.kvSet(NS.msig, 'sweep', { txid: null, sats: '0', at: now() }); return { step: 'done' }; }
      sw = await internalMove({ id: 'msig-sweep', coins, toScript: ms.reserve.script, toAddress: ms.reserve.address, rate });
    }
    await broadcastSaved('msig-sweep', sw);
    if (!(await storage.kvGet(NS.msig, 'sweep'))) await storage.kvSet(NS.msig, 'sweep', { txid: sw.txid, sats: sw.ownOuts[0].sats, at: now() });
    L.info(`vault: swept ${sw.ownOuts[0].sats} sats into the multisig reserve, tx ${sw.txid}`);
    return { step: 'swept', txid: sw.txid };
  }

  async function noteRefundBurn(txid, burnedSats) {
    const r = await storage.kvGet('vault:refund', txid);
    if (r && r.burnedSats === undefined) await storage.kvSet('vault:refund', txid, { ...r, burnedSats: burnedSats.toString() });
  }

  return {
    msigStart, msigStatus, migrate, multisigLive: () => msLive,
    signRelayRefund, signRelayPayout, relayPayoutSigned: async (id) => !!(await storage.kvGet(NS.paytx, id)), noteRefundBurn, depositAddress, reserveAddress, scan, pendingCredits, markCredited, payout, payoutQuote, reserves, status, start, stop, tick,
    recheck, recheckDeposit, maintainPayouts,
  };
}
