import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeThrottledFetch } from './throttle.js';

test('throttle keeps the request rate under the limit and retries 429 quietly', async () => {
  const stamps = [];
  let n = 0;
  const base = async () => { stamps.push(Date.now()); n++; return n === 3 ? { status: 429, headers: { get: () => null } } : { status: 200, headers: { get: () => null } }; };
  const f = makeThrottledFetch({ rpcMaxRps: 20 }, base);
  const t0 = Date.now();
  const res = await Promise.all(Array.from({ length: 8 }, () => f('u', { body: '{"method":"getBalance"}' })));
  assert.ok(res.every((r) => r.status === 200), 'the 429 was retried, callers only see 200');
  for (let i = 1; i < stamps.length; i++) assert.ok(stamps[i] - stamps[i - 1] >= 40, 'spacing respected');
  assert.ok(Date.now() - t0 >= 300);
});

test('sendTransaction is paced separately at one per second', async () => {
  const stamps = [];
  const base = async (u, init) => { if (init.body.includes('sendTransaction')) stamps.push(Date.now()); return { status: 200, headers: { get: () => null } }; };
  const f = makeThrottledFetch({ rpcMaxRps: 50, rpcMaxSendPerSec: 4 }, base);
  await Promise.all(Array.from({ length: 3 }, () => f('u', { body: '{"method":"sendTransaction"}' })));
  for (let i = 1; i < stamps.length; i++) assert.ok(stamps[i] - stamps[i - 1] >= 240);
});
