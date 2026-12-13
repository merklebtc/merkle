// Boots the real app (memory storage, fake chains) and loads every page through HTTP.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createFakeSol, newAddress } from '../src/solana/fake.js';
import { createTestChain, createTestLightClient } from '../src/vault/testchain.js';
import { createFakeChain } from '../src/ordinal/fakechain.js';

async function boot() {
  const chain = createTestChain();
  const app = await createApp({
    env: {}, log: () => {}, btc: chain, lightClient: createTestLightClient(chain), sol: createFakeSol(), ordinalChain: createFakeChain(),
    price: { btcSol: async () => ({ satsPerSol: 125_000_000_000n, sources: [], time: Date.now() }) },
    isActive: async () => false, listen: { port: 0 },
  });
  app.api.locals = app.api.locals || {};
  await app.start({ loops: false });
  return { app, base: 'http://127.0.0.1:' + app.server.address().port };
}

// visible text only: drop scripts, styles, tags and attribute values
const visible = (html) => html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/g, ' ');

test('every page loads as HTML, no-store, with no banned words or dashes in what visitors read', async () => {
  const { app, base } = await boot();
  try {
    for (const p of ['/', '/launchpad', '/launch', '/btc', '/reserves', '/swap', '/perps', '/ordinals', '/developers', '/docs', '/whitepaper', '/mine', '/roadmap']) {
      const r = await fetch(base + p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get('content-type'), /text\/html/, p);
      assert.equal(r.headers.get('cache-control'), 'no-store', p);
      const text = visible(await r.text());
      assert.doesNotMatch(text, /\b(server|backend|indexer|loading|coming soon|TBA|not audited)\b/i, p);
      assert.doesNotMatch(text, /[–—]|\s-\s/, p + ' has a dash');
    }
    assert.equal((await fetch(base + '/coin/' + newAddress())).status, 404);
    for (const p of ['/app.css', '/wallet.js', '/favicon.svg', '/vendor/three.module.js', '/vendor/solana-web3.iife.min.js']) assert.equal((await fetch(base + p)).status, 200, p);
    assert.equal((await fetch(base + '/api/health')).status, 200);
    // the project coin box is left out until the CA is on the site
    assert.doesNotMatch(await (await fetch(base + '/')).text(), /Buy \$/);
  } finally { await app.stop(); }
});

test('reserves: snapshot, proof routes, page and the SDK check end to end', async () => {
  const chain = createTestChain();
  const sol = createFakeSol();
  const app = await createApp({
    env: {}, log: () => {}, btc: chain, lightClient: createTestLightClient(chain), sol, ordinalChain: createFakeChain(),
    price: { btcSol: async () => ({ satsPerSol: 125_000_000_000n, sources: [], time: Date.now() }) },
    isActive: async () => true, listen: { port: 0 }, solvencySnapshot: async (m) => sol.holdersOf(m),
  });
  await app.start({ loops: false });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  try {
    // before any snapshot: the page renders its empty state and the routes answer
    let html = await (await fetch(base + '/reserves')).text();
    assert.match(html, /first snapshot/);
    assert.deepEqual(await (await fetch(base + '/api/reserves/proof')).json(), {});
    assert.equal((await fetch(base + '/api/reserves/proof/' + newAddress())).status, 404);

    const { mint } = await app.token.ensureMint();
    const alice = newAddress(), bob = newAddress();
    await sol.mintTo({ mint, owner: alice, amount: 30_000n, memo: 'credit:t1' });
    await sol.mintTo({ mint, owner: bob, amount: 12_345n, memo: 'credit:t2' });
    assert.equal((await app.solvency.tick()).state, 'snapshot');

    const st = await (await fetch(base + '/api/reserves/proof')).json();
    assert.equal(st.k, 1); assert.equal(st.liabilitiesSats, '42345'); assert.ok(st.anchor.signature);
    const p = await (await fetch(base + '/api/reserves/proof/' + bob)).json();
    assert.equal(p.proof.amount, '12345');
    assert.equal((await fetch(base + '/api/reserves/proof/nope')).status, 400);
    assert.equal((await fetch(base + '/api/reserves/proof/' + bob + '?k=0')).status, 400);
    assert.equal((await fetch(base + '/api/reserves/snapshots/9')).status, 404);
    assert.equal((await (await fetch(base + '/api/reserves/snapshots/1')).json()).leaves.length, 2);
    assert.equal((await (await fetch(base + '/api/reserves/proof/history')).json()).snapshots.length, 1);

    html = await (await fetch(base + '/reserves')).text();
    assert.match(html, new RegExp(st.root.hash));
    assert.match(html, /Snapshot/);

    const { Merkle } = await import('../public/sdk/merkle.js');
    const m = new Merkle({ baseUrl: base });
    const v = await m.verifyMyBalance(alice);
    assert.equal(v.ok, true); assert.equal(v.sats, '30000'); assert.equal(v.k, 1);
    assert.equal((await m.verifySnapshot(1)).ok, true);
    // the browser assets are served with a script type
    assert.match((await fetch(base + '/pages/reserves.js')).headers.get('content-type'), /javascript/);
    assert.match((await fetch(base + '/sdk/merkle.js')).headers.get('content-type'), /javascript/);
  } finally { await app.stop(); }
});

