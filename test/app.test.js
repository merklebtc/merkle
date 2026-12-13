// Boots the real app on memory storage with fakes only at the chain edges (fake Solana, the vault's test
// Bitcoin chain, the Ordinal module's fake chain) and drives it through the real HTTP API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createFakeSol, newAddress } from '../src/solana/fake.js';
import { createTestChain, createTestLightClient } from '../src/vault/testchain.js';
import { createFakeChain } from '../src/ordinal/fakechain.js';

const DEST = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';

async function boot({ active = false } = {}) {
  const chain = createTestChain();
  const gate = { active };
  const logs = [];
  const app = await createApp({
    env: {},
    log: (l) => logs.push(String(l)),
    btc: chain,
    lightClient: createTestLightClient(chain),
    sol: createFakeSol(),
    ordinalChain: createFakeChain(),
    price: { btcSol: async () => ({ satsPerSol: 125_000_000_000n, sources: [], time: Date.now() }) },
    isActive: async () => gate.active,
    listen: { port: 0 },
  });
  await app.start({ loops: false });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const get = async (p) => { const r = await fetch(base + p); return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() }; };
  const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  return { app, chain, gate, logs, get, post };
}

test('boot: every part loads, health lists them, every answer is no-store, nothing invented', async () => {
  const { app, get, logs } = await boot();
  try {
    const h = await get('/api/health');
    assert.equal(h.status, 200);
    assert.equal(h.cache, 'no-store');
    assert.equal(h.body.ok, true);
    assert.equal(h.body.active, false);
    assert.deepEqual(Object.keys(h.body.modules).filter((k) => k !== 'lightClient').sort(), ['desk', 'launcher', 'mining', 'ordinals', 'perps', 'solvency', 'token', 'vault']);
    assert.deepEqual(h.body.scheduler.tasks.map((t) => t.name), ['bitcoin headers', 'vault', 'btc token', 'launchpad', 'launchpad volume', 'ordinals', 'desk', 'holders', 'perps', 'mint program', 'mint program blocks', 'mint handover', 'btc token info', 'proof of reserves', 'mining']);
    assert.deepEqual((await get('/api/coins')).body, { coins: [] });
    assert.deepEqual((await get('/api/coin')).body, {});
    const s = await get('/api/state');
    assert.equal(s.body.active, false);
    assert.equal(s.body.reserves.sats, '0');
    assert.equal(s.body.token, undefined);            // no mint yet, so the field is left out
    const r = await get('/api/reserves');
    assert.match(r.body.address, /^bc1p/);
    assert.deepEqual(r.body.utxos, []);
    assert.equal((await get('/api/nope')).status, 404);
    assert.ok(logs.some((l) => /dev wallet .* holds/.test(l)));
    // the two Bitcoin wallets are different addresses
    assert.notEqual(app.keys.addresses.vault, app.keys.addresses.ordinal);
    assert.equal(app.ordinals.address, app.keys.addresses.ordinal);
    assert.equal(await app.vault.reserveAddress(), app.keys.addresses.vault);
  } finally { await app.stop(); }
});

test('validation: bad input gets a plain 400 and never reaches a part', async () => {
  const { app, get, post } = await boot({ active: true });
  try {
    const cases = [
      await get('/api/btc/proof/xyz'),
      await get('/api/deposit/not-a-key'),
      await get('/api/coins/short'),
      await get('/api/ordinals/short'),
      await get('/api/desk/quote?side=hold&sats=1'),
      await get('/api/desk/quote?side=buy'),
      await get('/api/desk/quote?side=buy&sats=1&solLamports=1'),
      await get('/api/desk/quote?side=buy&sats=-5'),
      await post('/api/redeem', { signature: 'abc', btcAddress: DEST }),
      await post('/api/redeem', { signature: '5'.repeat(88), btcAddress: 'tb1qnotmainnet' }),
      await post('/api/launch/build', { creator: newAddress(), name: '', symbol: 'ABC', uri: 'https://x.y/z.json' }),
      await post('/api/launch/build', { creator: newAddress(), name: 'Coin', symbol: 'A B', uri: 'https://x.y/z.json' }),
      await post('/api/launch/build', { creator: newAddress(), name: 'Coin', symbol: 'ABC', uri: 'http://x.y/z.json' }),
      await post('/api/trade/build', { mint: newAddress(), side: 'buy', amount: '0', user: newAddress() }),
      await post('/api/desk/build', { user: 'nope', side: 'buy', amount: '5', quoteId: 'abcd' }),
      await post('/api/ordinals/claim', { mint: newAddress(), btcAddress: 'nope', signature: 'x'.repeat(88) }),
      await post('/api/redeem', '{not json'),
    ];
    for (const c of cases) {
      assert.equal(c.status, 400, JSON.stringify(c.body));
      assert.equal(typeof c.body.error, 'string');
      assert.doesNotMatch(c.body.error, /server|indexer|backend|cron|stack|undefined|-/i);
    }
    assert.equal((await get('/api/coins/' + newAddress())).status, 404);
    assert.equal((await get('/api/ordinals/' + newAddress())).status, 404);
  } finally { await app.stop(); }
});

test('gate closed: nothing opens and a full pass of every loop moves no funds', async () => {
  const { app, chain, get, post } = await boot({ active: false });
  try {
    const user = newAddress();
    assert.equal((await get('/api/deposit/' + user)).status, 409);
    assert.equal((await get('/api/desk/quote?side=buy&sats=5000')).status, 409);
    assert.equal((await post('/api/launch/build', { creator: user, name: 'Coin', symbol: 'ABC', uri: 'https://x.y/z.json' })).status, 409);
    chain.fund(await app.vault.reserveAddress(), 90_000n);
    chain.mineBlocks(3);
    await app.scheduler.runAll();
    assert.equal(app.sol.txs().length, 0);            // no mint, no memo, nothing sent on Solana
    assert.equal(chain.broadcasts?.length ?? 0, 0);
    assert.equal(app.token.mint(), null);
  } finally { await app.stop(); }
});

test('gate open: a deposit is minted once after two confirmations, through the app loops and the API', async () => {
  const { app, chain, get } = await boot({ active: true });
  try {
    const user = newAddress();
    const d = await get('/api/deposit/' + user);
    assert.equal(d.status, 200);
    assert.match(d.body.address, /^bc1p/);
    assert.equal(d.body.confirmations, 2);
    assert.equal((await get('/api/deposit/' + user)).body.address, d.body.address);

    chain.fund(d.body.address, 60_000n);
    chain.mineBlocks(1);
    await app.scheduler.runAll();
    const mint0 = app.token.mint();
    assert.equal(mint0 ? await app.sol.supply(mint0) : 0n, 0n);      // one confirmation is not enough

    chain.mineBlocks(1);
    await app.scheduler.runAll();          // the vault sees and verifies the deposit
    await app.scheduler.runAll();          // the token loop mints it on its next pass
    const mint = app.token.mint();
    assert.ok(mint);
    assert.equal(await app.sol.tokenBalance({ mint, owner: user }), 60_000n);
    await app.scheduler.runAll();
    await app.scheduler.runAll();
    assert.equal(await app.sol.supply(mint), 60_000n);               // never minted twice

    const s = await get('/api/state');
    assert.equal(s.body.token.mint, mint);
    assert.equal(s.body.token.supply, '60000');
    assert.equal(s.body.token.ok, true);
    assert.equal(s.body.reserves.sats, '60000');
    const r = await get('/api/reserves');
    assert.equal(r.body.utxos.length, 1);
    assert.equal(r.body.utxos[0].verified, true);
    const h = await get('/api/health');
    for (const t of h.body.scheduler.tasks) if (t.name === 'vault' || t.name === 'btc token') assert.equal(t.lastError, undefined, t.name + ': ' + t.lastError);
  } finally { await app.stop(); }
});

test('scheduler: a second instance on the same storage does not run the loops while the first holds the lease', async () => {
  const { app } = await boot({ active: true });
  try {
    await app.scheduler.runAll();
    assert.equal(app.scheduler.status().holding, true);
    const other = await createApp({ env: {}, log: () => {}, storage: app.storage, btc: app.btc, lightClient: app.lightClient, sol: app.sol, ordinalChain: createFakeChain(), isActive: async () => true });
    await other.scheduler.runAll();
    assert.equal(other.scheduler.status().holding, false);
    assert.ok(other.scheduler.status().tasks.every((t) => t.runs === 0));
  } finally { await app.stop(); }
});

test('a failing loop is logged, shown in health with its message, and does not stop the others', async () => {
  const { app, get, logs } = await boot({ active: true });
  try {
    app.vault.tick = async () => { throw new Error('vault exploded'); };
    app.scheduler.add('broken', 1000, async () => { throw new Error('boom for the test'); });
    await app.scheduler.runAll();
    const h = await get('/api/health');
    const broken = h.body.scheduler.tasks.find((t) => t.name === 'broken');
    assert.equal(broken.lastError, 'boom for the test');
    assert.ok(logs.some((l) => l.includes('boom for the test')));
    assert.ok(h.body.scheduler.tasks.find((t) => t.name === 'btc token').runs >= 1);
  } finally { await app.stop(); }
});

test('the app wires the 3 sat/vB floor', async () => {
  const app = await createApp({ env: {}, log: () => {} });
  try {
    assert.equal(app.config.btcMinFeeRate, 3);
    assert.equal(app.btc.minFeeRate, 3);
  } finally { await app.stop(); }
});
