import { test } from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import * as web3 from '@solana/web3.js';
import { createFakeSol } from './fake.js';
import { createSol, parseKeypair, parseSignatureMemoField, normalizeParsedTx } from './index.js';
import { createMemoryStorage } from '../storage/index.js';

const RPC = 'https://solana-rpc.publicnode.com';

test('fake: mint, transfer, burn, supply, memo idempotency, parsed tx shape', async () => {
  const sol = createFakeSol();
  const { mint } = await sol.createMint({ decimals: 8, label: 'a' });
  assert.equal((await sol.createMint({ decimals: 8, label: 'a' })).mint, mint);
  const u = sol.newAddress();
  const m1 = await sol.mintTo({ mint, owner: sol.address(), amount: 1000n, memo: 'k1' });
  const m2 = await sol.mintTo({ mint, owner: sol.address(), amount: 1000n, memo: 'k1' });
  assert.equal(m1.signature, m2.signature);
  assert.equal(await sol.supply(mint), 1000n);
  await sol.transfer({ mint, to: u, amount: 300n, memo: 't1' });
  await sol.burn({ mint, amount: 200n, memo: 'b1' });
  assert.equal(await sol.tokenBalance({ mint, owner: u }), 300n);
  assert.equal(await sol.tokenBalance({ mint, owner: sol.address() }), 500n);
  assert.equal(await sol.supply(mint), 800n);
  assert.equal(await sol.findByMemo('t1') !== null, true);
  const t = await sol.getParsedTx(m1.signature);
  assert.deepEqual(Object.keys(t).sort(), ['blockTime', 'err', 'memos', 'signature', 'signers', 'slot', 'solTransfers', 'tokenTransfers']);
  assert.deepEqual(t.tokenTransfers[0], { mint, from: null, to: sol.address(), amount: 1000n });
  await assert.rejects(sol.burn({ mint, amount: 10_000n }), /insufficient/);
  sol.fund(u, 5n);
  assert.equal(await sol.balance(u), 5n);
  const s = await sol.sendAndConfirm({ solTransfers: [{ from: u, to: sol.address(), lamports: 5n }], memos: ['x'] }, [u]);
  assert.deepEqual((await sol.getParsedTx(s.signature)).solTransfers, [{ from: u, to: sol.address(), lamports: 5n }]);
  sol.failNext('mintTo');
  await assert.rejects(sol.mintTo({ mint, owner: u, amount: 1n }), /failed/);
  const f = sol.userTransfer({ from: u, mint, amount: 1n, memo: 'z', err: { x: 1 } });
  assert.deepEqual((await sol.getParsedTx(f.signature)).err, { x: 1 });
  assert.equal(await sol.tokenBalance({ mint, owner: u }), 300n);
  assert.equal(await sol.findByMemo('z'), null);
});

test('parseKeypair: base58 64 byte, JSON array, 32 byte seed, wrong length', () => {
  const kp = web3.Keypair.generate();
  assert.equal(parseKeypair(web3, bs58.encode(kp.secretKey)).publicKey.toBase58(), kp.publicKey.toBase58());
  assert.equal(parseKeypair(web3, JSON.stringify([...kp.secretKey])).publicKey.toBase58(), kp.publicKey.toBase58());
  assert.equal(parseKeypair(web3, bs58.encode(kp.secretKey.slice(0, 32))).publicKey.toBase58(), kp.publicKey.toBase58());
  assert.throws(() => parseKeypair(web3, bs58.encode(new Uint8Array(10))), /wrong length/);
  assert.throws(() => parseKeypair(web3, ''), /not set/);
  // the error never contains the key
  try { parseKeypair(web3, 'zz0OIl'); } catch (e) { assert.ok(!e.message.includes('zz0OIl')); }
});

test('parseSignatureMemoField', () => {
  assert.deepEqual(parseSignatureMemoField('[9] credit:x'), ['credit:x']);
  assert.deepEqual(parseSignatureMemoField('[3] a;b; [8] credit:y'), ['a;b', 'credit:y']);
  assert.deepEqual(parseSignatureMemoField(null), []);
  // a memo that only contains the key as a substring does not match exactly
  assert.ok(!parseSignatureMemoField('[11] xcredit:x1').includes('credit:x'));
});

test('createMint saves the mint key before sending and reuses it on retry', async () => {
  const storage = await createMemoryStorage();
  const dev = web3.Keypair.generate();
  let sends = 0;
  const conn = {
    getAccountInfo: async () => null,
    getMinimumBalanceForRentExemptMint: async () => 1461600,
    getMinimumBalanceForRentExemption: async () => 1461600,
    getSignaturesForAddress: async () => [],
    getLatestBlockhash: async () => ({ blockhash: web3.Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
    sendRawTransaction: async () => { sends++; throw new Error('network down'); },
  };
  const sol = createSol({ config: { devPrivateKey: bs58.encode(dev.secretKey) }, storage, connection: conn });
  await assert.rejects(sol.createMint({ decimals: 8, label: 'btc-token' }), /refused/);
  const saved = await storage.getKey('mint:btc-token');
  assert.ok(saved);
  await assert.rejects(sol.createMint({ decimals: 8, label: 'btc-token' }), /refused/);
  assert.equal((await storage.getKey('mint:btc-token')).publicKey, saved.publicKey);
  // mint account now exists on chain: returns it without sending
  conn.getAccountInfo = async () => ({ lamports: 1 });
  const r = await sol.createMint({ decimals: 8, label: 'btc-token' });
  assert.equal(r.mint, saved.publicKey);
  assert.equal(sends, 2);
});

test('send skips when a confirmed tx with the same memo exists', async () => {
  const storage = await createMemoryStorage();
  const dev = web3.Keypair.generate();
  const conn = {
    getSignaturesForAddress: async () => [{ signature: 'SIGPRIOR', err: null, memo: '[13] credit:abc12' }],
    sendRawTransaction: async () => { throw new Error('must not send'); },
  };
  const sol = createSol({ config: { devPrivateKey: bs58.encode(dev.secretKey) }, storage, connection: conn });
  const r = await sol.mintTo({ mint: web3.Keypair.generate().publicKey.toBase58(), owner: dev.publicKey.toBase58(), amount: 5n, memo: 'credit:abc12' });
  assert.equal(r.signature, 'SIGPRIOR');
});

// ---------- live, read only ----------
async function online() {
  try {
    const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }), signal: AbortSignal.timeout(8000) });
    return r.ok;
  } catch { return false; }
}
const live = await online();

test('live: normalize a real mainnet tx with an SPL transfer and a memo', { skip: !live && 'offline', timeout: 120_000 }, async () => {
  const conn = new web3.Connection(RPC, 'confirmed');
  const sol = createSol({ config: { devPrivateKey: bs58.encode(web3.Keypair.generate().secretKey), solanaRpcUrl: RPC }, storage: await createMemoryStorage(), connection: conn });
  const sigs = await conn.getSignaturesForAddress(new web3.PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'), { limit: 60 });
  let found = null;
  for (const s of sigs) {
    if (s.err) continue;
    const ptx = await sol.getRawParsedTx(s.signature);
    const n = await sol.getParsedTx(s.signature);
    assert.deepEqual(n, normalizeParsedTx(ptx, s.signature));
    const t = n?.tokenTransfers.find((x) => x.from && x.to && x.mint);
    if (n && n.memos.length && t) { found = { n, ptx, t, field: s.memo }; break; }
  }
  assert.ok(found, 'no memo + token transfer tx in the last 60 memo txs');
  const { n, ptx, t, field } = found;
  // the signature list memo field (used for retry idempotency) parses back to the same memos
  assert.deepEqual(parseSignatureMemoField(field), n.memos);
  console.log('live tx', n.signature, 'memo', JSON.stringify(n.memos[0]).slice(0, 80), 'mint', t.mint, 'amount', String(t.amount));
  assert.equal(n.err, null);
  assert.equal(typeof n.slot, 'number');
  assert.ok(n.signers.length >= 1);
  // cross check the amount against the receiver token account's balance delta from meta
  const keys = ptx.transaction.message.accountKeys.map((k) => k.pubkey);
  const idx = keys.indexOf(t.toAccount);
  const pre = ptx.meta.preTokenBalances.find((b) => b.accountIndex === idx)?.uiTokenAmount.amount ?? '0';
  const post = ptx.meta.postTokenBalances.find((b) => b.accountIndex === idx)?.uiTokenAmount.amount;
  const sameAcct = n.tokenTransfers.filter((x) => x.toAccount === t.toAccount).reduce((s, x) => s + x.amount, 0n)
    - n.tokenTransfers.filter((x) => x.fromAccount === t.toAccount).reduce((s, x) => s + x.amount, 0n);
  assert.equal(BigInt(post) - BigInt(pre), sameAcct);
  assert.equal(ptx.meta.postTokenBalances.find((b) => b.accountIndex === idx).owner, t.to);
});

test('live: create mint + mintTo simulates on mainnet (sigVerify off)', { skip: !live && 'offline', timeout: 120_000 }, async () => {
  const conn = new web3.Connection(RPC, 'confirmed');
  const storage = await createMemoryStorage();
  const dev = web3.Keypair.generate();
  const sol = createSol({ config: { devPrivateKey: bs58.encode(dev.secretKey), solanaRpcUrl: RPC }, storage, connection: conn });
  await sol.ready();
  // a funded system account used only as fee payer of the simulation
  const candidates = ['5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9', '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', 'AC5RDfQFmDS1deWZos921JfqscXdByf8BKHs5ACWjtW2'];
  let feePayer = null;
  for (const c of candidates) {
    const info = await conn.getAccountInfo(new web3.PublicKey(c));
    if (info && info.owner.equals(web3.SystemProgram.programId) && info.lamports > 100_000_000) { feePayer = new web3.PublicKey(c); break; }
  }
  assert.ok(feePayer, 'no funded fee payer found');
  const mintKp = web3.Keypair.generate();
  const { builders } = sol;
  const ixs = builders.compose([
    ...(await builders.createMintIxs({ mintPubkey: mintKp.publicKey, decimals: 8, payerPubkey: feePayer, authority: dev.publicKey })),
    ...builders.mintToIxs({ mint: mintKp.publicKey.toBase58(), owner: dev.publicKey.toBase58(), amount: 123_456n, payerPubkey: feePayer, authority: dev.publicKey }),
  ], 'credit:sim-test');
  const { blockhash } = await conn.getLatestBlockhash();
  const msg = new web3.TransactionMessage({ payerKey: feePayer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message();
  const tx = new web3.VersionedTransaction(msg);
  const ata = sol.tokenAccount({ mint: mintKp.publicKey.toBase58(), owner: dev.publicKey.toBase58() });
  const sim = await sol.simulate(tx, { accounts: { encoding: 'base64', addresses: [mintKp.publicKey.toBase58(), ata] } });
  console.log('simulation err', JSON.stringify(sim.err), 'units', sim.unitsConsumed);
  assert.equal(sim.err, null, (sim.logs || []).join('\n'));
  const spl = await import('@solana/spl-token');
  assert.match(sim.logs.join('\n'), /Memo \(len 15\): "credit:sim-test"/);
  const mintData = spl.MintLayout.decode(Buffer.from(sim.accounts[0].data[0], 'base64'));
  assert.equal(sim.accounts[0].owner, spl.TOKEN_PROGRAM_ID.toBase58());
  assert.equal(mintData.decimals, 8);
  assert.equal(mintData.supply, 123_456n);
  assert.equal(new web3.PublicKey(mintData.mintAuthority).toBase58(), dev.publicKey.toBase58());
  assert.equal(mintData.freezeAuthorityOption, 0);
  const acct = spl.AccountLayout.decode(Buffer.from(sim.accounts[1].data[0], 'base64'));
  assert.equal(acct.amount, 123_456n);
  assert.equal(new web3.PublicKey(acct.owner).toBase58(), dev.publicKey.toBase58());
  console.log('simulated mint', mintKp.publicKey.toBase58(), 'supply', String(mintData.supply));
});

test('real adapter: keypair, connection and signaturesFor; keypair is never enumerated or serialized', async () => {
  const storage = await createMemoryStorage();
  const dev = web3.Keypair.generate();
  const calls = [];
  const conn = {
    getSignaturesForAddress: async (pk, opts) => { calls.push([pk.toBase58(), opts.limit]); return [{ signature: 'S2', slot: 9, err: null, blockTime: 5, memo: '[6] desk:q' }, { signature: 'S1', slot: 8, err: { x: 1 }, memo: null }]; },
  };
  const secret = bs58.encode(dev.secretKey);
  const sol = createSol({ config: { devPrivateKey: secret }, storage, connection: conn });
  await sol.ready();
  assert.equal(sol.keypair.publicKey.toBase58(), dev.publicKey.toBase58());
  assert.equal(sol.connection, conn);
  assert.ok(!Object.keys(sol).includes('keypair'));
  const json = JSON.stringify(sol);
  assert.ok(!json.includes(secret) && !json.includes('secretKey') && !json.includes('_keypair'));
  assert.deepEqual(JSON.parse(json), { kind: 'real', address: dev.publicKey.toBase58() });
  const rows = await sol.signaturesFor(dev.publicKey.toBase58(), { limit: 5 });
  assert.deepEqual(calls, [[dev.publicKey.toBase58(), 5]]);
  assert.deepEqual(rows, [{ signature: 'S2', slot: 9, err: null, blockTime: 5, memos: ['desk:q'] }, { signature: 'S1', slot: 8, err: { x: 1 }, blockTime: null, memos: [] }]);
});

test('fake: same method set as the real adapter, signaturesFor, keypair option, instruction lists idempotent by memo', async () => {
  const real = createSol({ config: {}, storage: await createMemoryStorage() });
  const kp = web3.Keypair.generate();
  const moved = [];
  const sol = createFakeSol({ keypair: kp, onInstructions: ({ ixs, memo }) => { moved.push(memo); return { memos: ['hook'], tokenTransfers: [] }; } });
  for (const k of Object.keys(real)) if (typeof real[k] === 'function') assert.equal(typeof sol[k], 'function', k);
  assert.equal(sol.address(), kp.publicKey.toBase58());
  assert.equal(sol.keypair, kp);
  assert.ok(!Object.keys(sol).includes('keypair'));
  assert.ok((await sol.connection.getLatestBlockhash()).blockhash);
  const { mint } = await sol.createMint({ decimals: 8, label: 'b' });
  const u = sol.newAddress();
  await sol.mintTo({ mint, owner: u, amount: 50n, memo: 'm1' });
  const t = sol.userTransfer({ from: u, mint, amount: 20n, memo: 'redeem:x' });
  const r1 = await sol.sendAndConfirm([{ fake: 'ix' }], [], { memo: 'launch:claim:1' });
  const r2 = await sol.sendAndConfirm([{ fake: 'ix' }], [], { memo: 'launch:claim:1' });
  assert.equal(r2.signature, r1.signature);
  assert.equal(r2.reused, true);
  assert.deepEqual(moved, ['launch:claim:1']);
  assert.deepEqual((await sol.getParsedTx(r1.signature)).memos, ['hook', 'launch:claim:1']);
  const forUser = await sol.signaturesFor(u, { limit: 10 });
  assert.deepEqual(forUser.map((x) => x.signature), [t.signature, (await sol.findByMemo('m1'))]);
  assert.deepEqual(forUser[0].memos, ['redeem:x']);
  assert.equal((await sol.signaturesFor(sol.address(), { limit: 1 })).length, 1);
});
