// The keys the app creates for itself, and how they are kept.
//
//   label        what it is
//   btc-vault    32 byte secp256k1 secret: the Bitcoin vault (reserve address and every deposit address)
//   btc-vault-2  32 byte secp256k1 secret: the vault's second key of the 2 of 3 multisig (the third is the
//                owner's offline recovery key, of which the app only knows the public half)
//   btc-ordinal  32 byte secp256k1 secret: the Bitcoin wallet that pays for inscriptions and holds
//                unclaimed Ordinals. Separate from the vault so the two never share coins.
//   pq-root      32 byte seed: the hash based (SLH-DSA + WOTS+) key that signs every inscription
//
// Rules (owner's hard rules):
//   - With MongoDB storage a missing key is created once from crypto.randomBytes(32), saved through
//     storage.backupKey (insert only) BEFORE it is handed to anyone, then read back. What the database
//     holds is what is used, so two instances booting together on an empty database both end up with the
//     key whose insert won.
//   - A saved key is never overwritten, regenerated or rewritten. A saved key that does not read back
//     correctly stops the boot instead of being replaced.
//   - With memory storage nothing is created: fixed public development seeds are used.
//   - A secret is never logged and never written to a file.
import { createHash, randomBytes } from 'node:crypto';
import bs58 from 'bs58';
import { walletFromSecret } from './btc/taproot.js';
import { LOG_PREFIX, SLUG } from './brand.js';

export const KEY_LABELS = Object.freeze({ vault: 'btc-vault', vault2: 'btc-vault-2', ordinal: 'btc-ordinal', pq: 'pq-root' });

const sha256 = (...parts) => { const h = createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };

// What is stored beside each secret as its public half. Reading a key back recomputes this and compares.
export function publicOf(label, seed, network = 'mainnet') {
  if (label === KEY_LABELS.pq) return 'fp:' + sha256(SLUG + '/pq-root/fingerprint\n', seed).toString('hex');
  return walletFromSecret(new Uint8Array(seed), network).address;
}

// Public development seeds for memory storage runs (tests, practice boots). They never guard real funds.
export function devSeed(label) {
  return sha256(SLUG + ' dev key (public, memory storage only): ' + label);
}

function usable(label, seed) {
  try { publicOf(label, seed); return true; } catch { return false; }
}

function fromStored(row, label, network) {
  let seed = null;
  try { seed = Buffer.from(bs58.decode(row.secret)); } catch { seed = null; }
  if (!seed || seed.length !== 32) throw new Error(`keys: the saved "${label}" key is not a 32 byte secret; refusing to replace it`);
  let pub;
  try { pub = publicOf(label, seed, network); } catch { throw new Error(`keys: the saved "${label}" key is not usable; refusing to replace it`); }
  if (pub !== row.publicKey) throw new Error(`keys: the saved "${label}" key does not match its public half; refusing to replace it`);
  return { seed, publicKey: pub };
}

// Loads the key saved under `label`, creating and saving it first when there is none.
// -> { seed: Buffer(32), publicKey, created: boolean }
export async function loadOrCreate(storage, label, network = 'mainnet', random = randomBytes) {
  const saved = await storage.getKey(label);
  if (saved) return { ...fromStored(saved, label, network), created: false };

  let candidate = random(32);
  for (let i = 0; i < 8 && !usable(label, candidate); i++) candidate = random(32);
  const secret = bs58.encode(candidate);
  let insertError = null;
  try {
    await storage.backupKey({ label, publicKey: publicOf(label, candidate, network), secret });
  } catch (err) {
    // Either another instance saved this label a moment ago, or the write failed. The read below tells
    // the two apart; our candidate is dropped unless it is the saved one.
    insertError = err;
  }
  const winner = await storage.getKey(label);
  if (!winner) throw new Error(`keys: could not save the "${label}" key: ${insertError ? insertError.message : 'it is missing after the write'}`);
  return { ...fromStored(winner, label, network), created: winner.secret === secret };
}

// -> { vaultSecret, ordinalSecret, pqSeed (Uint8Array(32) each), addresses: { vault, ordinal }, created: [labels], dev: boolean }
export async function ensureKeys({ storage, config = {}, log = console.log, random } = {}) {
  if (!storage || typeof storage.getKey !== 'function' || typeof storage.backupKey !== 'function') throw new Error('keys: storage is required');
  const network = config.btcNetwork || 'mainnet';
  const persistent = storage.kind !== 'memory';
  const out = {};
  const created = [];
  for (const label of Object.values(KEY_LABELS)) {
    if (!persistent) { out[label] = { seed: devSeed(label), publicKey: publicOf(label, devSeed(label), network) }; continue; }
    const k = await loadOrCreate(storage, label, network, random);
    if (k.created) created.push(label);
    out[label] = k;
  }
  if (created.length && typeof log === 'function') log(LOG_PREFIX + 'keys created and saved: ' + created.join(', '));
  return {
    vaultSecret: new Uint8Array(out[KEY_LABELS.vault].seed),
    vaultSecret2: new Uint8Array(out[KEY_LABELS.vault2].seed),
    ordinalSecret: new Uint8Array(out[KEY_LABELS.ordinal].seed),
    pqSeed: new Uint8Array(out[KEY_LABELS.pq].seed),
    addresses: { vault: out[KEY_LABELS.vault].publicKey, ordinal: out[KEY_LABELS.ordinal].publicKey },
    created,
    dev: !persistent,
  };
}
