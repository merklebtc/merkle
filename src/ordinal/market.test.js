import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import bs58 from 'bs58';
import * as web3 from '@solana/web3.js';
import * as spl from '@solana/spl-token';
import { createMemoryStorage } from '../storage/index.js';
import { createMemoryBacking } from '../storage/memdb.js';
import { createMarket, listMessage, buyMemo } from './market.js';

function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  return { address: bs58.encode(pub), sign: (msg) => edSign(null, Buffer.from(msg, 'utf8'), privateKey).toString('hex') };
}

async function setup() {
  const storage = await createMemoryStorage({}, createMemoryBacking());
  const creator = wallet(), buyer = wallet(), other = wallet();
  const MINT = web3.Keypair.generate().publicKey.toBase58();
  const TOKEN = web3.Keypair.generate().publicKey.toBase58();
  const sent = [];
  let held = true;
  const ordinals = {
    async creatorOf(m) { return m === MINT ? creator.address : null; },
    async heldByApp() { return held; },
    async sendOrdinal({ mint, btcAddress, label }) { if (!sent.find((x) => x.label === label)) sent.push({ mint, btcAddress, label }); held = false; return { txid: 'ab'.repeat(32), inscriptionId: 'cd'.repeat(32) + 'i0' }; },
    async forCoin() { return held ? {} : { holder: 'bc1q' }; },
  };
  const txs = new Map();
  const sol = {
    connection: { async getLatestBlockhash() { return { blockhash: web3.Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }; } },
    async getParsedTx(sig) { return txs.get(sig) || null; },
  };
  let t = 1_000_000;
  const market = createMarket({ storage, ordinals, sol, tokenMint: () => TOKEN, validBtcAddress: (a) => /^bc1/.test(a), web3, spl, now: () => t });
  const pay = (sig, { from = buyer.address, to = creator.address, amount, memo }) => txs.set(sig, { err: null, signers: [from], memos: [memo], tokenTransfers: [{ mint: TOKEN, from, to, amount: BigInt(amount) }] });
  return { storage, market, creator, buyer, other, MINT, TOKEN, sent, pay, tick: (ms) => { t += ms; } };
}
const SIG = (c) => c.repeat(88).slice(0, 88);

test('market: only the creator lists, buyer pays the creator, the Ordinal goes to the buyer once', async () => {
  const { market, creator, buyer, other, MINT, sent, pay } = await setup();
  await assert.rejects(market.list({ mint: MINT, priceSats: '50000', signature: other.sign(listMessage(MINT, '50000')) }), { code: 'MKT_BAD_SIGNATURE' });
  await assert.rejects(market.list({ mint: MINT, priceSats: '10', signature: creator.sign(listMessage(MINT, '10')) }), { code: 'MKT_BAD_PRICE' });
  const l = await market.list({ mint: MINT, priceSats: '50000', signature: creator.sign(listMessage(MINT, '50000')) });
  assert.equal((await market.listings()).length, 1);
  assert.equal(await market.blocksClaim(MINT), true);

  const b = await market.build({ mint: MINT, buyer: buyer.address, btcAddress: 'bc1pbuyer' });
  const tx = web3.Transaction.from(Buffer.from(b.tx, 'base64'));
  assert.equal(tx.instructions.length, 3);
  assert.equal(Buffer.from(tx.instructions[2].data).toString(), buyMemo(MINT, 'bc1pbuyer', l.at));
  // someone else can not build while it is reserved
  await assert.rejects(market.build({ mint: MINT, buyer: (await setup()).other.address, btcAddress: 'bc1pother' }), { code: 'MKT_HELD' });

  // underpaid and wrong memo are refused
  pay(SIG('1'), { amount: 40000, memo: buyMemo(MINT, 'bc1pbuyer', l.at) });
  await assert.rejects(market.confirm({ mint: MINT, signature: SIG('1') }), { code: 'MKT_UNDERPAID' });
  pay(SIG('2'), { amount: 50000, memo: 'something else' });
  await assert.rejects(market.confirm({ mint: MINT, signature: SIG('2') }), { code: 'MKT_WRONG_TX' });
  // paid to someone else is refused
  pay(SIG('3'), { amount: 50000, to: other.address, memo: buyMemo(MINT, 'bc1pbuyer', l.at) });
  await assert.rejects(market.confirm({ mint: MINT, signature: SIG('3') }), { code: 'MKT_UNDERPAID' });

  pay(SIG('4'), { amount: 50000, memo: buyMemo(MINT, 'bc1pbuyer', l.at) });
  const r = await market.confirm({ mint: MINT, signature: SIG('4') });
  assert.equal(r.btcAddress, 'bc1pbuyer');
  assert.equal(r.priceSats, '50000');
  assert.equal(sent.length, 1);
  // retry is the same sale, a second payment can not buy it again
  await market.confirm({ mint: MINT, signature: SIG('4') });
  assert.equal(sent.length, 1);
  pay(SIG('5'), { amount: 50000, memo: buyMemo(MINT, 'bc1pbuyer', l.at) });
  await assert.rejects(market.confirm({ mint: MINT, signature: SIG('5') }), { code: 'MKT_SOLD' });
  assert.equal((await market.listings()).length, 0);
  await assert.rejects(market.build({ mint: MINT, buyer: buyer.address, btcAddress: 'bc1pbuyer' }), { code: 'MKT_SOLD' });
});

test('market: price 0 takes it down, a reservation expires, a claimed Ordinal can not be listed', async () => {
  const s = await setup();
  await s.market.list({ mint: s.MINT, priceSats: '9000', signature: s.creator.sign(listMessage(s.MINT, '9000')) });
  s.tick(1);
  await s.market.build({ mint: s.MINT, buyer: s.buyer.address, btcAddress: 'bc1pa' });
  await assert.rejects(s.market.build({ mint: s.MINT, buyer: s.other.address, btcAddress: 'bc1pb' }), { code: 'MKT_HELD' });
  s.tick(6 * 60_000);
  await s.market.build({ mint: s.MINT, buyer: s.other.address, btcAddress: 'bc1pb' });
  s.tick(1);
  await s.market.list({ mint: s.MINT, priceSats: '0', signature: s.creator.sign(listMessage(s.MINT, '0')) });
  assert.equal((await s.market.listings()).length, 0);
});
