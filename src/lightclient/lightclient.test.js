import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseHeader, headerHash, bitsToTarget, targetToBits, checkPow, nextBits, verifyMerkleProof, workOf,
  txidOfRaw, serializeHeader, createLightClient, CHECKPOINT,
} from './index.js';
import { createMemoryStorage } from '../storage/index.js';

const FX = JSON.parse(readFileSync(new URL('./fixtures/mainnet.json', import.meta.url), 'utf8'));
const H = FX.headers;

test('real mainnet headers hash, parse, link and pass proof of work', () => {
  for (const h of ['975744', '977759', '977760', '977761']) {
    assert.equal(headerHash(H[h]), FX.hashes[h]);
    assert.equal(checkPow(H[h]), true);
    assert.equal(serializeHeader(parseHeader(H[h])), H[h]);
  }
  assert.equal(parseHeader(H['977761']).prevHash, FX.hashes['977760']);
  assert.equal(parseHeader(H['977760']).prevHash, FX.hashes['977759']);
  assert.equal(CHECKPOINT.hex, H['975744']);
  assert.equal(CHECKPOINT.height % 2016, 0);
});

test('bits <-> target round trip', () => {
  assert.equal(bitsToTarget(0x1d00ffff), 0xffffn << 208n);
  for (const b of [0x1d00ffff, 0x17021673, 0x1701f0a3, 0x1d00d86a]) assert.equal(targetToBits(bitsToTarget(b)), b);
  assert.throws(() => bitsToTarget(0x01fedcba)); // negative
  assert.equal(workOf(0x1d00ffff), 0x100010001n);
});

test('nextBits reproduces real mainnet retargets (977760 and the first ever at 32256)', () => {
  const first = parseHeader(H['975744']), last = parseHeader(H['977759']), got = parseHeader(H['977760']);
  assert.equal(nextBits({ height: 977760, prevBits: last.bits, firstTime: first.time, lastTime: last.time }), got.bits);
  assert.equal(got.bits, 0x1701f0a3);
  assert.notEqual(last.bits, got.bits); // a real difficulty change
  const f2 = parseHeader(H['30240']), l2 = parseHeader(H['32255']), g2 = parseHeader(H['32256']);
  assert.equal(nextBits({ height: 32256, prevBits: l2.bits, firstTime: f2.time, lastTime: l2.time }), g2.bits);
  assert.equal(g2.bits, 0x1d00d86a);
  // non retarget height keeps the parent's bits
  assert.equal(nextBits({ height: 977761, prevBits: got.bits }), got.bits);
  // 4x clamp both ways, and the pow limit cap
  const b = 0x1701f0a3, T = 14 * 24 * 3600;
  assert.equal(nextBits({ height: 2016, prevBits: b, firstTime: 0, lastTime: 1 }), targetToBits(bitsToTarget(b) / 4n));
  assert.equal(nextBits({ height: 2016, prevBits: b, firstTime: 0, lastTime: T * 100 }), targetToBits(bitsToTarget(b) * 4n));
  assert.equal(nextBits({ height: 2016, prevBits: 0x1d00ffff, firstTime: 0, lastTime: T * 100 }), 0x1d00ffff);
});

test('tampered header fails proof of work', () => {
  const b = Buffer.from(H['977760'], 'hex');
  b[79] ^= 1; // nonce
  assert.equal(checkPow(b.toString('hex')), false);
  const c = Buffer.from(H['977760'], 'hex');
  c.writeUInt32LE(0x1d00ffff + 1, 72); // easier bits above the limit
  assert.equal(checkPow(c.toString('hex')), false);
});

test('merkle proof: real proof verifies, tampered proofs fail', () => {
  const root = parseHeader(H['977760']).merkleRoot;
  const { txid, pos, siblings } = FX.tx;
  assert.equal(verifyMerkleProof({ txid, pos, siblings, merkleRoot: root }), true);
  assert.equal(verifyMerkleProof({ txid, pos: pos + 1, siblings, merkleRoot: root }), false);
  const bad = [...siblings]; bad[3] = bad[3].slice(0, 63) + (bad[3][63] === '0' ? '1' : '0');
  assert.equal(verifyMerkleProof({ txid, pos, siblings: bad, merkleRoot: root }), false);
  assert.equal(verifyMerkleProof({ txid, pos, siblings: siblings.slice(1), merkleRoot: root }), false);
  // wrong byte order of the txid is not accepted
  const flipped = Buffer.from(txid, 'hex').reverse().toString('hex');
  assert.equal(verifyMerkleProof({ txid: flipped, pos, siblings, merkleRoot: root }), false);
  assert.equal(verifyMerkleProof({ txid, pos, siblings, merkleRoot: parseHeader(H['977761']).merkleRoot }), false);
});

test('raw tx hashes to its txid with the witness stripped', () => {
  const r = txidOfRaw(FX.tx.hex);
  assert.equal(r.txid, FX.tx.txid);
  assert.notEqual(r.strippedSize, 64);
});

// ---------- synthetic chain on a fake Esplora (easy regtest style work) ----------
const EASY = 0x7fffffn << 232n;
const EASY_BITS = 0x207fffff;
function mine(prevHash, time, salt) {
  for (let nonce = 0; ; nonce++) {
    const merkleRoot = headerHash(Buffer.alloc(80, salt).toString('hex'));
    const hex = serializeHeader({ version: 0x20000000, prevHash, merkleRoot, time, bits: EASY_BITS, nonce });
    if (checkPow(hex, EASY)) return hex;
  }
}
function buildChain(baseHex, baseHeight, n, salt, t0) {
  const out = [];
  let prev = parseHeader(baseHex);
  for (let i = 1; i <= n; i++) {
    const hex = mine(prev.hash, t0 + i * 600, salt * 1000 + i);
    prev = parseHeader(hex);
    out.push({ height: baseHeight + i, hex, ...prev });
  }
  return out;
}
function fakeEsplora(getChain, counter = { n: 0 }) {
  return async (url) => {
    counter.n++;
    const path = new URL(url).pathname.replace(/^\/api/, '');
    const chain = getChain();
    const tipH = chain[chain.length - 1].height;
    const at = (h) => chain.find((b) => b.height === h);
    let body = null;
    let m;
    if (path === '/blocks/tip/height') body = String(tipH);
    else if ((m = path.match(/^\/blocks\/(\d+)$/))) {
      const s = Math.min(Number(m[1]), tipH);
      body = JSON.stringify(chain.filter((b) => b.height <= s && b.height > s - 10).reverse().map((b) => ({
        id: b.hash, height: b.height, version: b.version, timestamp: b.time, bits: b.bits, nonce: b.nonce, merkle_root: b.merkleRoot, previousblockhash: b.prevHash,
      })));
    } else if ((m = path.match(/^\/block-height\/(\d+)$/))) body = at(Number(m[1]))?.hash ?? null;
    else if ((m = path.match(/^\/block\/([0-9a-f]{64})\/header$/))) body = chain.find((b) => b.hash === m[1])?.hex ?? null;
    if (body === null) return new Response('not found', { status: 404 });
    return new Response(body, { status: 200 });
  };
}
const T0 = 1_700_000_000;
const CP_HEX = mine('0'.repeat(64), T0, 7);
const CP = { height: 2016, hash: headerHash(CP_HEX), hex: CP_HEX };
const opts = (storage, fetchImpl) => ({
  storage, fetchImpl, checkpoint: CP, powLimit: EASY, endpoints: ['https://a.test/api', 'https://b.test/api'],
  config: { lightClientGapMs: 0 }, now: () => (T0 + 1_000_000) * 1000, sleep: async () => {},
});

test('sync from checkpoint, then reorg to a heavier branch via the common ancestor', async () => {
  const main = [{ height: 2016, hex: CP_HEX, ...parseHeader(CP_HEX) }, ...buildChain(CP_HEX, 2016, 30, 1, T0)];
  let served = main;
  const storage = await createMemoryStorage();
  const lc = createLightClient(opts(storage, fakeEsplora(() => served)));
  await lc.sync();
  assert.equal(lc.tip().height, 2046);
  assert.equal(lc.tip().hash, main[30].hash);
  // fork at 2036: competing branch of 15 blocks (2037..2051) beats our 10
  const fork = [...main.slice(0, 21), ...buildChain(main[20].hex, 2036, 15, 2, T0 + 20 * 600 + 5)];
  served = fork;
  await lc.sync();
  assert.equal(lc.tip().height, 2051);
  assert.equal(lc.tip().hash, fork[fork.length - 1].hash);
  assert.equal((await lc.getHeader(2040)).hash, fork[24].hash);
  assert.equal(await lc.getHeader(main[24].hash), null); // stale block no longer resolves
  assert.equal(lc.status().reorgs, 1);
  // a lighter competing branch is ignored
  const light = [...fork.slice(0, 31), ...buildChain(fork[30].hex, 2046, 3, 3, T0 + 30 * 600 + 9)];
  served = light;
  await lc.sync();
  assert.equal(lc.tip().hash, fork[fork.length - 1].hash);
});

test('tampered header from the API is refused and nothing past it is stored', async () => {
  const main = [{ height: 2016, hex: CP_HEX, ...parseHeader(CP_HEX) }, ...buildChain(CP_HEX, 2016, 12, 4, T0)];
  const bad = main.map((b) => ({ ...b }));
  bad[5] = { ...bad[5], bits: 0x1d00ffff }; // claims different bits than the chain allows; fields no longer hash to id
  const lc = createLightClient(opts(await createMemoryStorage(), fakeEsplora(() => bad)));
  await assert.rejects(lc.sync());
  assert.ok(lc.tip().height < 2021);
  // wrong difficulty with valid work: a header whose bits differ from its parent's is rejected
  const alt = buildChain(CP_HEX, 2016, 2, 5, T0);
  const wrongBits = (() => { const p = parseHeader(alt[0].hex); for (let nonce = 0; ; nonce++) { const hex = serializeHeader({ version: 0x20000000, prevHash: p.hash, merkleRoot: p.merkleRoot, time: p.time + 600, bits: 0x207ffffe, nonce }); if (checkPow(hex, EASY)) return hex; } })();
  const chain2 = [{ height: 2016, hex: CP_HEX, ...parseHeader(CP_HEX) }, alt[0], { height: 2018, hex: wrongBits, ...parseHeader(wrongBits) }];
  const lc2 = createLightClient(opts(await createMemoryStorage(), fakeEsplora(() => chain2)));
  await assert.rejects(lc2.sync(), /bits/);
  assert.equal(lc2.tip().height, 2017);
});

test('restart resumes from the stored tip on the same storage', async () => {
  const main = [{ height: 2016, hex: CP_HEX, ...parseHeader(CP_HEX) }, ...buildChain(CP_HEX, 2016, 40, 6, T0)];
  let served = main.slice(0, 26);
  const storage = await createMemoryStorage();
  const counter = { n: 0 };
  const a = createLightClient(opts(storage, fakeEsplora(() => served, counter)));
  await a.sync();
  assert.equal(a.tip().height, 2041);
  served = main;
  const counter2 = { n: 0 };
  const b = createLightClient(opts(storage, fakeEsplora(() => served, counter2)));
  await b.sync();
  assert.equal(b.tip().height, 2056);
  assert.ok(counter2.n <= 4, `resume should only fetch the new headers, made ${counter2.n} requests`);
  assert.equal((await b.getHeader(2030)).hash, main[14].hash);
});

// ---------- live mainnet ----------
async function online() {
  try {
    const r = await fetch('https://mempool.space/api/blocks/tip/height', { signal: AbortSignal.timeout(8000) });
    return r.ok;
  } catch { return false; }
}

test('LIVE: sync mainnet headers from the checkpoint and verify a real transaction end to end', { timeout: 15 * 60_000 }, async (t) => {
  if (process.env.LC_SKIP_LIVE || !(await online())) { t.skip('Bitcoin network unreachable'); return; }
  const storage = await createMemoryStorage();
  const logs = [];
  const lc = createLightClient({ storage, log: (m) => logs.push(m) });
  const started = Date.now();
  await lc.sync();
  const tip = lc.tip();
  t.diagnostic(`synced ${tip.height - CHECKPOINT.height} headers to ${tip.height} in ${Math.round((Date.now() - started) / 1000)}s; endpoint errors: ${logs.length}`);
  assert.ok(tip.height > CHECKPOINT.height + 2016);
  const v = await lc.verifyTx(FX.tx.txid);
  t.diagnostic(`verifyTx ${FX.tx.txid}: ok=${v.ok} height=${v.height} confirmations=${v.confirmations}`);
  assert.equal(v.ok, true, v.reason);
  assert.equal(v.height, 977760);
  assert.equal(v.blockHash, FX.hashes['977760']);
  assert.equal(v.headerHex, H['977760']);
  assert.equal(v.confirmations, tip.height - 977760 + 1);
  const p = await lc.proofFor(FX.tx.txid);
  assert.equal(p.ok, true);
  const bogus = await lc.verifyTx('00'.repeat(32));
  assert.equal(bogus.ok, false);
});
