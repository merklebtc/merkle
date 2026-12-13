import test from 'node:test';
import assert from 'node:assert/strict';
import { legacyTx, mintDepositData, submitHeadersData, readChain } from './relay.js';


// raw transaction pieces, written out by hand
const le = (n, w) => { const x = Buffer.alloc(w); if (w === 8) x.writeBigUInt64LE(BigInt(n)); else x.writeUIntLE(n, 0, w); return x; };
const ins = Buffer.concat([Buffer.from([2]),
  Buffer.alloc(32, 7), le(1, 4), Buffer.from([0]), le(0xfffffffd, 4),
  Buffer.alloc(32, 9), le(0, 4), Buffer.from([0]), le(0xfffffffd, 4)]);
const outs = Buffer.concat([Buffer.from([2]),
  le(3000, 8), Buffer.from([34, 0x51, 0x20]), Buffer.alloc(32, 5),
  le(12345, 8), Buffer.from([22, 0x00, 0x14]), Buffer.alloc(20, 6)]);
const wit = Buffer.concat([Buffer.from([2, 71]), Buffer.alloc(71, 1), Buffer.from([33]), Buffer.alloc(33, 2), Buffer.from([1, 64]), Buffer.alloc(64, 3)]);
const version = le(2, 4), lock = le(0, 4);

test('a segwit transaction is reduced to the bytes its txid hashes', () => {
  const full = Buffer.concat([version, Buffer.from([0, 1]), ins, outs, wit, lock]).toString('hex');
  const legacy = Buffer.concat([version, ins, outs, lock]);
  assert.equal(legacyTx(full).toString('hex'), legacy.toString('hex'));
});

test('a legacy transaction passes through unchanged', () => {
  const raw = Buffer.concat([version, ins, outs, lock]).toString('hex');
  assert.equal(legacyTx(raw).toString('hex'), raw);
});

test('instruction data matches the program layout', () => {
  const h = submitHeadersData(5, ['aa'.repeat(80), 'bb'.repeat(80)]);
  assert.equal(h[0], 1); assert.equal(h.readUInt32LE(1), 5); assert.equal(h.readUInt32LE(5), 160); assert.equal(h.length, 9 + 160);
  const sib = '01' + '00'.repeat(31);
  const m = mintDepositData({ height: 7, tx: Buffer.from('abcd', 'hex'), pos: 3, siblings: [sib], vout: 2, owner: Buffer.alloc(32, 4), reserve: true });
  assert.equal(m[0], 2); assert.equal(m.readUInt32LE(1), 7); assert.equal(m.readUInt32LE(5), 2);
  assert.equal(m.readUInt32LE(11), 3); assert.equal(m.readUInt32LE(15), 1);
  assert.equal(m[19 + 31], 1, 'siblings go in internal byte order');
  assert.equal(m.readUInt32LE(51), 2); assert.equal(m[m.length - 1], 1); assert.equal(m.length, 1 + 4 + 4 + 2 + 4 + 4 + 32 + 4 + 32 + 1);
});

test('the chain account reads back its tip and hashes', () => {
  const d = Buffer.alloc(20 + 120 * 76);
  d.writeUInt32LE(250, 0);
  const o = 20 + (250 % 120) * 76;
  d.writeUInt32LE(250, o); d[o + 4] = 0xab;
  const c = readChain(d);
  assert.equal(c.tip, 250);
  assert.equal(c.hashAt(250), '00'.repeat(31) + 'ab');
  assert.equal(c.hashAt(249), null);
});

test('staged instructions match the program layout', async () => {
  const { stageData, mintStagedData } = await import('./relay.js');
  const s = stageData(800, Buffer.from('abcdef', 'hex'));
  assert.equal(s[0], 3); assert.equal(s.readUInt32LE(1), 800); assert.equal(s.readUInt32LE(5), 3); assert.equal(s.length, 12);
  const m = mintStagedData({ height: 9, pos: 4, siblings: ['01' + '00'.repeat(31)], vout: 1, owner: Buffer.alloc(32, 2), reserve: false });
  assert.equal(m[0], 4); assert.equal(m.readUInt32LE(1), 9); assert.equal(m.readUInt32LE(5), 4); assert.equal(m.readUInt32LE(9), 1);
  assert.equal(m[13 + 31], 1); assert.equal(m.readUInt32LE(45), 1); assert.equal(m[m.length - 1], 0); assert.equal(m.length, 1 + 4 + 4 + 4 + 32 + 4 + 32 + 1);
});
