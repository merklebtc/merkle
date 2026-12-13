import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as wots from './wots.js';

const seed = createHash('sha256').update('wots-test-seed').digest();
const msg = (s) => createHash('sha256').update(s).digest();

test('parameters: n=16, w=16, 67 chains, 1088 byte signature', () => {
  assert.equal(wots.N, 16);
  assert.equal(wots.W, 16);
  assert.equal(wots.LEN, 67);
  assert.equal(wots.SIG_BYTES, 1088);
});

test('sign / verify round trip, and the key depends on seq and seed', () => {
  const m = msg('hello');
  for (const seq of [1, 2, 77]) {
    const { publicKey } = wots.keygen(seed, seq);
    assert.equal(publicKey.length, 32);
    const sig = wots.sign(seed, seq, m);
    assert.equal(sig.length, wots.SIG_BYTES);
    assert.ok(wots.verify(m, sig, seq, publicKey));
    assert.ok(wots.recoverPublicKey(m, sig, seq).equals(publicKey));
    assert.ok(!wots.verify(m, sig, seq + 1, publicKey), 'wrong seq fails');
  }
  assert.ok(!wots.keygen(seed, 1).publicKey.equals(wots.keygen(seed, 2).publicKey));
  assert.ok(!wots.keygen(seed, 1).publicKey.equals(wots.keygen(msg('other'), 1).publicKey));
});

test('known answer self consistency: deterministic keys and signatures', () => {
  const a = wots.keygen(seed, 5).publicKey.toString('hex');
  const b = wots.keygen(Buffer.from(seed), 5).publicKey.toString('hex');
  assert.equal(a, b);
  assert.equal(wots.sign(seed, 5, msg('x')).toString('hex'), wots.sign(seed, 5, msg('x')).toString('hex'));
  // digits of an all-zero message: 64 zero digits, checksum 960 = 0x3c0
  assert.deepEqual(wots.digits(Buffer.alloc(32)).slice(64), [3, 12, 0]);
  assert.deepEqual(wots.digits(Buffer.alloc(32, 0xff)).slice(64), [0, 0, 0]);
});

test('any flipped bit in the message or the signature fails', () => {
  const m = msg('flip me');
  const { publicKey } = wots.keygen(seed, 3);
  const sig = wots.sign(seed, 3, m);
  for (let bit = 0; bit < 256; bit += 7) {
    const m2 = Buffer.from(m);
    m2[bit >> 3] ^= 1 << (bit & 7);
    assert.ok(!wots.verify(m2, sig, 3, publicKey), 'message bit ' + bit);
  }
  for (let bit = 0; bit < sig.length * 8; bit += 37) {
    const s2 = Buffer.from(sig);
    s2[bit >> 3] ^= 1 << (bit & 7);
    assert.ok(!wots.verify(m, s2, 3, publicKey), 'signature bit ' + bit);
  }
  assert.ok(!wots.verify(m, sig.subarray(1), 3, publicKey), 'short signature');
  assert.throws(() => wots.recoverPublicKey(m, Buffer.alloc(5), 3), wots.WotsError);
});

test('checksum stops forgery by advancing chains', () => {
  // An attacker who sees a signature can hash any message chain forward (raise a digit).
  // Raising message digits lowers the checksum, which would need a checksum chain to go backwards.
  const m = Buffer.alloc(32, 0x11);
  const seq = 9;
  const { publicKey } = wots.keygen(seed, seq);
  const sig = wots.sign(seed, seq, m);
  const forged = Buffer.from(m);
  forged[0] = 0x21; // first digit 1 -> 2
  const d = wots.digits(m);
  const fd = wots.digits(forged);
  // advance chain 0 by one step using public info only (pubSeed is in the signature)
  const s2 = Buffer.from(sig);
  const pubSeed = sig.subarray(0, 16);
  const adrs = Buffer.alloc(16);
  adrs.writeBigUInt64BE(BigInt(seq), 0);
  adrs.writeUInt32BE(0, 8);
  adrs.writeUInt32BE(d[0], 12);
  const next = createHash('sha256').update(pubSeed).update(adrs).update(sig.subarray(16, 32)).digest().subarray(0, 16);
  next.copy(s2, 16);
  assert.equal(fd[0], d[0] + 1);
  assert.ok(fd.slice(64).join() !== d.slice(64).join(), 'checksum digits change');
  assert.ok(!wots.verify(forged, s2, seq, publicKey));
});
