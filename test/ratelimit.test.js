import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../src/api/index.js';

async function serve(config) {
  const app = createApi({ config, isActive: async () => false, merkleCoin: { activeCa: async () => null, liveCoin: async () => null }, health: async () => ({ ok: true }) });
  const srv = app.listen(0); await new Promise((r) => srv.once('listening', r));
  return { url: 'http://127.0.0.1:' + srv.address().port, close: () => new Promise((r) => srv.close(r)) };
}
const get = (u, h = {}) => fetch(u, { headers: h });

test('reads: each visitor (CF-Connecting-IP) has its own budget behind the shared proxy', async () => {
  const s = await serve({ apiRateMax: 5, apiEdgeRateMax: 1000 });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await get(s.url + '/api/health', { 'cf-connecting-ip': '1.1.1.1' })).status, 200);
    assert.equal((await get(s.url + '/api/health', { 'cf-connecting-ip': '1.1.1.1' })).status, 429);
    assert.equal((await get(s.url + '/api/health', { 'cf-connecting-ip': '2.2.2.2' })).status, 200, 'another visitor is not blocked');
  } finally { await s.close(); }
});

test('forged visitor headers cannot get past the per proxy budget', async () => {
  const s = await serve({ apiRateMax: 1000, apiEdgeRateMax: 10 });
  try {
    const codes = [];
    for (let i = 0; i < 14; i++) codes.push((await get(s.url + '/api/health', { 'cf-connecting-ip': '9.9.9.' + i })).status);
    assert.equal(codes.filter((c) => c === 200).length, 10);
    assert.ok(codes.slice(10).every((c) => c === 429));
  } finally { await s.close(); }
});

test('writes: limited per visitor and per wallet, oversized and broken bodies refused', async () => {
  const s = await serve({ apiWriteRateMax: 1000, apiWalletWriteMax: 3 });
  try {
    const post = (ip, body) => fetch(s.url + '/api/redeem', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const user = '7D23x4tK1vSgW1oST6YpmnbFsVET7fApt5EorNEbVDhA';
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await post('3.3.3.' + i, { user, signature: 'x', btcAddress: 'x' })).status);
    assert.ok(codes.slice(3).every((c) => c === 429), 'same wallet from many visitors is still limited: ' + codes);
    assert.equal((await post('4.4.4.4', 'x'.repeat(30000))).status, 400);
    assert.equal((await post('4.4.4.5', '{not json')).status, 400);
  } finally { await s.close(); }
});
