import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createBtc, BtcError, decodeInscription } from './index.js';
import { createFakeBtc } from './fake.js';
import * as T from './taproot.js';
import { RawTx } from '@scure/btc-signer';

const key = () => new Uint8Array(randomBytes(32)); // throwaway, memory only
const eq = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

test('envelope round trip for many body sizes, raw tx and witness forms', () => {
  const secret = key();
  for (const n of [0, 1, 75, 76, 255, 256, 520, 521, 1040, 1041, 1500, 8000]) {
    const body = new Uint8Array(randomBytes(n));
    const r = T.buildInscription({ secret, network: 'regtest', contentType: 'application/octet-stream', body, utxos: [{ txid: 'ab'.repeat(32), vout: 0, value: 200000n }], feeRate: 1 });
    const d = decodeInscription(r.revealHex);
    assert.ok(d, `decoded ${n}`);
    assert.equal(d.contentType, 'application/octet-stream');
    assert.ok(eq(d.body, body), `body ${n}`);
    const wit = RawTx.decode(T.fromHex(r.revealHex)).witnesses[0].map((x) => Buffer.from(x).toString('hex'));
    assert.ok(eq(decodeInscription(wit).body, body));
    // every body push is at most 520 bytes
    const script = r.inscription.script;
    assert.ok(script.length === T.scriptLength(n));
  }
});

test('script layout is the standard ord envelope', () => {
  const secret = key();
  const x = T.xOnlyOf(secret);
  const s = T.inscriptionScript(x, 'text/plain', new Uint8Array([104, 105]));
  const hex = Buffer.from(s).toString('hex');
  assert.equal(hex, '0063' + '036f7264' + '0101' + '0a' + Buffer.from('text/plain').toString('hex') + '00' + '026869' + '68' + '20' + Buffer.from(x).toString('hex') + 'ac');
});

test('decodeInscription returns null for non-inscription data', () => {
  assert.equal(decodeInscription('00'), null);
  assert.equal(decodeInscription('zz'), null);
  const secret = key();
  const r = T.buildInscription({ secret, network: 'regtest', contentType: 'a/b', body: new Uint8Array(3), utxos: [{ txid: 'ab'.repeat(32), vout: 0, value: 100000n }], feeRate: 1 });
  assert.equal(decodeInscription(r.commitHex), null); // key-path spend, no envelope
});

test('estimate matches the real signed transactions vsize and fee rate is honoured', () => {
  const btc = createBtc({ network: 'regtest', endpoints: ['http://x'], fetchImpl: async () => { throw new Error('offline'); } });
  const secret = key();
  for (const n of [0, 600, 1200, 1500, 8000]) {
    for (const rate of [1, 3.5, 12]) {
      const est = btc.estimateInscription({ bytes: n, feeRate: rate });
      const r = T.buildInscription({ secret, network: 'regtest', contentType: T.DEFAULT_CONTENT_TYPE, body: new Uint8Array(n), utxos: [{ txid: 'cd'.repeat(32), vout: 1, value: 500000n }], feeRate: rate });
      assert.equal(est.vbytes, r.commitVsize + r.revealVsize, `vbytes n=${n}`);
      assert.equal(r.carry, true);
      assert.equal(est.sats, r.feeSats);
      const lg = T.buildInscription({ secret, network: 'regtest', contentType: T.DEFAULT_CONTENT_TYPE, body: new Uint8Array(n), utxos: [{ txid: 'cd'.repeat(32), vout: 1, value: 500000n }], feeRate: rate, legacy: true });
      const le = btc.estimateInscription({ bytes: n, feeRate: rate, legacy: true });
      assert.equal(le.vbytes, lg.commitVsize + lg.revealVsize);
      assert.equal(le.sats, lg.feeSats + T.INSCRIPTION_VALUE);
      assert.ok(Number(r.commitFee) / r.commitVsize >= rate);
      assert.ok(Number(r.revealFee) / r.revealVsize >= rate);
    }
  }
  // floor at 1 sat/vB
  assert.equal(btc.estimateInscription({ bytes: 10, feeRate: 0.1 }).sats, btc.estimateInscription({ bytes: 10, feeRate: 1 }).sats);
});

test('signed commit and reveal verify: key-path sigs, script path commits to tweaked output key', () => {
  const secret = key();
  const utxos = [{ txid: '11'.repeat(32), vout: 0, value: 3000n }, { txid: '22'.repeat(32), vout: 2, value: 90000n }];
  const r = T.buildInscription({ secret, network: 'regtest', contentType: 'application/octet-stream', body: new Uint8Array(randomBytes(1300)), utxos, feeRate: 2 });
  assert.deepEqual(T.verifyCommit({ commitHex: r.commitHex, prevOutScripts: utxos.map(() => r.wallet.script), amounts: utxos.map((u) => u.value) }), { ok: true });
  assert.deepEqual(T.verifyReveal({ revealHex: r.revealHex, prevOutScript: r.inscription.outScript, prevAmount: r.commitAmount }), { ok: true });
  // tampering breaks it
  const bad = T.verifyReveal({ revealHex: r.revealHex, prevOutScript: r.inscription.outScript, prevAmount: r.commitAmount + 1n });
  assert.equal(bad.ok, false);
  // commit has one output (the envelope); reveal's single output returns all remaining funds to our address
  const rev = RawTx.decode(T.fromHex(r.revealHex));
  assert.equal(Buffer.from(rev.inputs[0].txid).toString('hex'), r.commitTxid);
  assert.equal(rev.outputs.length, 1);
  assert.ok(eq(rev.outputs[0].script, r.wallet.script));
  assert.equal(rev.outputs[0].amount + r.feeSats, 93000n);
  const com = RawTx.decode(T.fromHex(r.commitHex));
  assert.equal(com.outputs.length, 1);
  // dust fallback: tiny wallet -> reveal leaves the 330-sat output, commit keeps nothing stranded beyond that
  const small = T.buildInscription({ secret, network: 'regtest', contentType: 'a/b', body: new Uint8Array(10), utxos: [{ txid: '33'.repeat(32), vout: 0, value: 700n }], feeRate: 1 });
  assert.equal(small.carry, false);
  assert.equal(RawTx.decode(T.fromHex(small.revealHex)).outputs[0].amount, 330n);
  assert.deepEqual(T.verifyReveal({ revealHex: small.revealHex, prevOutScript: small.inscription.outScript, prevAmount: small.commitAmount }), { ok: true });
});

test('BIP86 key-path address matches a known vector', () => {
  // BIP86 vector (m/86'/0'/0'/0/0 of the abandon... mnemonic): internal key -> output key -> address
  const w = T.walletFromSecret(key(), 'mainnet');
  assert.ok(w.address.startsWith('bc1p') && w.address.length === 62);
  const { outputKey } = T.tweakPubkey(T.fromHex('cc8a4bc64d897bddc5fbc2f670f7a8ba0b386779106cf1223c6fc5d7cd6fc115'));
  assert.equal(Buffer.from(outputKey).toString('hex'), 'a60869f0dbcf1dc659c9cecbaf8050135ea9e8cdc487053f1dc6880949dc684c');
  assert.equal(T.encodeAddress(outputKey, 'mainnet'), 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr');
});

function stubFetch(routes, calls) {
  return async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    for (const [prefix, fn] of routes) if (url.startsWith(prefix)) return fn(url, opts);
    throw new Error('unreachable');
  };
}
const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

test('esplora falls back across endpoints, insufficient funds error, broadcasts, unconfirmed change reused', async () => {
  const secret = key();
  const calls = [];
  const broadcasts = [];
  let utxos = [{ txid: 'aa'.repeat(32), vout: 0, value: 20000, status: { confirmed: true } }, { txid: 'bb'.repeat(32), vout: 0, value: 330, status: { confirmed: true } }];
  const good = (url, opts) => {
    if (url.endsWith('/fee-estimates')) return resp(200, { 1: 5, 6: 2.2 });
    if (url.includes('/utxo')) return resp(200, utxos);
    if (url.endsWith('/tx') && opts.method === 'POST') {
      broadcasts.push(opts.body);
      if (broadcasts.length === 2) return resp(400, 'sendrawtransaction RPC error: {"code":-27,"message":"Transaction already in block chain"}');
      return resp(200, 'ok');
    }
    if (url.endsWith('/blocks/tip/height')) return resp(200, '850000');
    return resp(404, 'Transaction not found');
  };
  const btc = createBtc({ network: 'regtest', endpoints: ['http://dead1', 'http://dead2', 'http://good'], fetchImpl: stubFetch([['http://dead', () => { throw new Error('ECONNREFUSED'); }], ['http://good', good]], calls) });
  assert.equal(await btc.tipHeight(), 850000);
  assert.ok(calls.some((c) => c.url.startsWith('http://dead1')) && calls.some((c) => c.url.startsWith('http://dead2')));
  assert.equal(await btc.feeRate(), 3);
  const { address } = btc.addressFromSecret(secret);
  const bal = await btc.getBalance(address);
  assert.equal(bal.confirmed, 20000n); // the 330-sat output is never counted or spent

  const r1 = await btc.inscribe({ secretKey32: secret, body: new Uint8Array(600), feeRate: 1 });
  assert.equal(broadcasts.length, 2);
  assert.equal(r1.vbytes, btc.estimateInscription({ bytes: 600, feeRate: 1 }).vbytes);
  // second inscribe: the endpoint still reports the old (now spent) utxo; we must use our own pending change
  const r2 = await btc.inscribe({ secretKey32: secret, body: new Uint8Array(600), feeRate: 1 });
  const commit2 = RawTx.decode(T.fromHex(broadcasts[2]));
  assert.equal(commit2.inputs.length, 1);
  assert.equal(Buffer.from(commit2.inputs[0].txid).toString('hex'), r1.revealTxid); // previous reveal's change, unconfirmed
  assert.equal(commit2.inputs[0].index, 0);
  for (const hex of broadcasts.filter((_, i) => i % 2 === 0)) for (const i of RawTx.decode(T.fromHex(hex)).inputs) assert.notEqual(Buffer.from(i.txid).toString('hex'), 'bb'.repeat(32)); // old 330 never spent
  assert.equal((await btc.getBalance(address)).unconfirmed + (await btc.getBalance(address)).confirmed, 20000n - r1.feeSats - r2.feeSats);
  assert.notEqual(r1.revealTxid, r2.revealTxid);

  await assert.rejects(btc.inscribe({ secretKey32: secret, body: new Uint8Array(100000), feeRate: 50 }), (e) => {
    assert.ok(e instanceof BtcError);
    assert.equal(e.code, 'INSUFFICIENT_FUNDS');
    assert.equal(typeof e.data.needSats, 'bigint');
    assert.equal(typeof e.data.haveSats, 'bigint');
    assert.equal(e.data.address, address);
    return true;
  });
  // all endpoints down
  const down = createBtc({ network: 'regtest', endpoints: ['http://dead1'], fetchImpl: stubFetch([['http://dead', () => { throw new Error('x'); }]], []) });
  await assert.rejects(down.tipHeight(), (e) => e.code === 'NETWORK');
  assert.equal(await down.feeRate(), 1);
});

test('getInscription reads back through the API, null for unknown or plain txs', async () => {
  const secret = key();
  const body = new Uint8Array(randomBytes(1500));
  const r = T.buildInscription({ secret, network: 'regtest', contentType: 'application/octet-stream', body, utxos: [{ txid: 'ab'.repeat(32), vout: 0, value: 100000n }], feeRate: 1 });
  const witness = RawTx.decode(T.fromHex(r.revealHex)).witnesses[0].map((x) => Buffer.from(x).toString('hex'));
  const fetchImpl = async (url) => {
    if (url.endsWith(`/tx/${r.revealTxid}`)) return resp(200, { txid: r.revealTxid, vin: [{ witness }], status: { confirmed: true, block_height: 100, block_hash: 'ff'.repeat(32), block_time: 1700000000 } });
    if (url.endsWith(`/tx/${r.commitTxid}`)) return resp(200, { txid: r.commitTxid, vin: [{ witness: ['00'.repeat(64)] }], status: { confirmed: false } });
    if (url.endsWith(`/tx/${r.commitTxid}/hex`)) return resp(200, r.commitHex);
    if (url.endsWith('/blocks/tip/height')) return resp(200, '105');
    return resp(404, 'Transaction not found');
  };
  const btc = createBtc({ network: 'regtest', endpoints: ['http://e'], fetchImpl });
  const got = await btc.getInscription(r.revealTxid);
  assert.ok(eq(got.body, body));
  assert.equal(got.contentType, 'application/octet-stream');
  assert.equal(got.confirmations, 6);
  assert.equal(got.blockHeight, 100);
  assert.equal(got.blockTime, 1700000000);
  assert.equal(await btc.getInscription(r.commitTxid), null);
  assert.equal(await btc.getInscription('99'.repeat(32)), null);
  assert.equal(await btc.getInscription('nope'), null);
});

test('fake matches the real module shape and behaves', async () => {
  const real = createBtc({ network: 'regtest', endpoints: ['http://x'], fetchImpl: async () => { throw new Error('x'); } });
  const fake = createFakeBtc({ network: 'regtest' });
  for (const k of Object.keys(real).filter((k) => !k.startsWith('_'))) assert.equal(typeof fake[k], typeof real[k], k);
  for (const n of [0, 600, 1200, 8000]) for (const fr of [0.2, 1, 3, 3.7]) assert.deepEqual(fake.estimateInscription({ bytes: n, feeRate: fr }), real.estimateInscription({ bytes: n, feeRate: fr }));
  const s = key();
  const r = await fake.inscribe({ secretKey32: s, contentType: 'application/octet-stream', body: new Uint8Array([1, 2, 3]) });
  assert.match(r.revealTxid, /^[0-9a-f]{64}$/);
  let g = await fake.getInscription(r.revealTxid);
  assert.equal(g.confirmations, 0);
  fake.mine(3);
  g = await fake.getInscription(r.revealTxid);
  assert.equal(g.confirmations, 3);
  assert.equal(await fake.getInscription('00'.repeat(32)), null);
  fake.setBalance(10n);
  await assert.rejects(fake.inscribe({ secretKey32: s, body: new Uint8Array(10) }), (e) => e.code === 'INSUFFICIENT_FUNDS' && e.data.haveSats === 10n);
});

test('top level utxos, broadcast, tipHeight, txStatus and esplora get() go through the endpoint fallback', async () => {
  const calls = [];
  const good = (url, opts) => {
    if (url.endsWith('/address/bc1qx/utxo')) return resp(200, [{ txid: 'aa'.repeat(32), vout: 1, value: 5000, status: { confirmed: true, block_height: 7 } }]);
    if (url.endsWith('/blocks/tip/height')) return resp(200, '850001');
    if (url.endsWith(`/tx/${'cc'.repeat(32)}/status`)) return resp(200, { confirmed: true, block_height: 9, block_hash: 'dd'.repeat(32) });
    if (url.endsWith(`/tx/${'cc'.repeat(32)}/merkle-proof`)) return resp(200, { pos: 3, merkle: ['ee'.repeat(32)], block_height: 9 });
    if (url.endsWith('/tx') && opts.method === 'POST') return resp(200, 'ff'.repeat(32));
    return resp(404, 'Transaction not found');
  };
  const btc = createBtc({ network: 'regtest', endpoints: ['http://dead', 'http://good'], fetchImpl: stubFetch([['http://dead', () => { throw new Error('ECONNREFUSED'); }], ['http://good', good]], calls) });
  assert.deepEqual((await btc.utxos('bc1qx')).map((u) => [u.txid, u.vout, u.value]), [['aa'.repeat(32), 1, 5000]]);
  assert.equal(await btc.tipHeight(), 850001);
  assert.equal((await btc.txStatus('cc'.repeat(32))).block_height, 9);
  assert.equal(await btc.txStatus('99'.repeat(32)), null);
  assert.equal(await btc.broadcast('0200', 'ff'.repeat(32)), 'ff'.repeat(32));
  const api = btc._api;
  assert.equal((await api.get(`/tx/${'cc'.repeat(32)}/merkle-proof`)).pos, 3);
  assert.equal(await api.get('/blocks/tip/height', { type: 'text' }), '850001');
  assert.equal(await api.get(`/tx/${'99'.repeat(32)}/status`, { notFoundNull: true }), null);
  assert.throws(() => api.get('no-slash'), (e) => e.code === 'BAD_PATH');
  assert.ok(calls.some((c) => c.url.startsWith('http://dead')), 'fell back past the dead endpoint');
});

test('fee floor: feeRate never goes below minFeeRate, whatever the estimate says', async () => {
  const { createBtc } = await import('./index.js');
  const estimates = (v) => async (url) => ({ ok: true, status: 200, text: async () => (String(url).endsWith('/fee-estimates') ? JSON.stringify(v) : '') });
  const low = createBtc({ network: 'mainnet', endpoints: ['https://x.invalid/api'], fetchImpl: estimates({ 6: 1, 3: 1, 1: 1 }), minFeeRate: 3, polite: false });
  assert.equal(await low.feeRate(), 3);
  assert.equal(low.minFeeRate, 3);
  const high = createBtc({ network: 'mainnet', endpoints: ['https://x.invalid/api'], fetchImpl: estimates({ 6: 12 }), minFeeRate: 3, polite: false });
  assert.equal(await high.feeRate(), 12);
  const down = createBtc({ network: 'mainnet', endpoints: ['https://x.invalid/api'], fetchImpl: async () => { throw new Error('offline'); }, minFeeRate: 3, polite: false });
  assert.equal(await down.feeRate(), 3);
  const plain = createBtc({ network: 'mainnet', endpoints: ['https://x.invalid/api'], fetchImpl: estimates({ 6: 1 }), polite: false });
  assert.equal(await plain.feeRate(), 1);
});
