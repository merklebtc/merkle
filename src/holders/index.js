// $MERKLE holders earn BTC: the protocol half of every launchpad fee (the part not paid to Ordinal holders)
// is paid out to $MERKLE holders in the BTC token (1 unit = 1 sat, redeemable for native BTC), pro rata.
//
// Each round: snapshot every $MERKLE token account, keep wallets (on curve owners, so pool vaults and
// lockers are skipped) holding at least minHold, and credit each its share of the round's pool by balance.
// A holder is paid once their credits not yet paid pass minPayoutSats.
//
// Records (insert only):
//   holders:round  <k>            { k, poolSats, eligible, payouts: [{ owner, sats }] (credits), at }
//   holders:pay    <k>:<owner>    { owner, sats, at } payment intent, written before it is sent
//   holders:paid   <k>:<owner>    { signature, sats, at }
// Every payment carries the memo holders:<k>:<owner>, so a retry never pays twice.

export const NS_ROUND = 'holders:round';
export const NS_PAID = 'holders:paid';
export const NS_PAY = 'holders:pay';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const big = (v) => { try { return BigInt(v ?? 0); } catch { return 0n; } };
const pad = (k) => String(k).padStart(6, '0');

// Pure split: pool shared by balance; only shares >= minPayout are paid. Rounds down, never over the pool.
export function splitRound(holders, poolSats, minPayoutSats) {
  const pool = big(poolSats);
  const total = holders.reduce((a, h) => a + big(h.amount), 0n);
  if (pool <= 0n || total <= 0n) return [];
  const out = [];
  for (const h of holders) {
    const sats = (pool * big(h.amount)) / total;
    if (sats >= big(minPayoutSats)) out.push({ owner: h.owner, sats });
  }
  return out;
}

export function createHolders({ storage, sol, launcher, token, merkleCoin, config = {}, log = () => {}, now = Date.now, web3 = null, snapshot = null }) {
  const shareBps = BigInt(config.holdersShareBps ?? 10000);   // share of the protocol half paid to holders
  const minHold = big(config.holdersMinHold ?? 100_000_000_000n); // 100,000 tokens (6 decimals)
  const minPayout = big(config.holdersMinPayoutSats ?? 500n);
  const minRound = big(config.holdersMinRoundSats ?? 100n);
  // extra sats added to the holder pool from the dev wallet
  const bonus = big(config.holdersBonusSats ?? 7_700n);
  const say = (m) => { try { log('[holders] ' + m); } catch { /* never stops the loop */ } };
  let last = null, busy = false;

  async function coinCa() { return (await merkleCoin.activeCa()) || null; }

  async function earnedSats() {
    let platform = 0n;
    for (const c of await launcher.coins({ limit: 100000 })) platform += big((await launcher.feeTotals(c.mint)).platformSats);
    return (platform * shareBps) / 10000n + bonus;
  }
  async function rounds() { return (await storage.kvList(NS_ROUND, { limit: 1e9 })).map((r) => r.value); }
  async function allocatedSats() { return (await rounds()).reduce((a, r) => a + r.payouts.reduce((b, p) => b + big(p.sats), 0n), 0n); }

  async function holdersOf(mint) {
    if (snapshot) return snapshot(mint);
    const W = web3 || (await import('@solana/web3.js'));
    await sol.ready();
    const rows = await sol.connection.getProgramAccounts(new W.PublicKey(TOKEN_PROGRAM), {
      commitment: 'confirmed', filters: [{ dataSize: 165 }, { memcmp: { offset: 0, bytes: mint } }],
    });
    const byOwner = new Map();
    for (const r of rows) {
      const d = r.account.data;
      const owner = new W.PublicKey(d.subarray(32, 64));
      const amount = d.readBigUInt64LE(64);
      if (amount === 0n || !W.PublicKey.isOnCurve(owner.toBytes())) continue; // pools, lockers, program vaults
      const o = owner.toBase58();
      byOwner.set(o, (byOwner.get(o) || 0n) + amount);
    }
    return [...byOwner].map(([owner, amount]) => ({ owner, amount }));
  }

  // Each round credits every eligible holder their share of the new pool (insert only). A holder is paid
  // once everything credited to them and not yet paid passes minPayoutSats, so small holders build up
  // round by round instead of being skipped. A payment's intent is written before it is sent, and its memo
  // holders:<k>:<owner> makes a retry a no op.
  async function owedByOwner() {
    const owed = new Map();
    for (const r of await rounds()) for (const p of r.payouts) owed.set(p.owner, (owed.get(p.owner) || 0n) + big(p.sats));
    for (const { value: i } of await storage.kvList(NS_PAY, { limit: 1e9 })) owed.set(i.owner, (owed.get(i.owner) || 0n) - big(i.sats));
    return owed;
  }
  async function outstanding() { let t = 0n; for (const v of (await owedByOwner()).values()) if (v > 0n) t += v; return t; }

  // a refused simulation never reached the chain, so trying again with a fresh blockhash is safe
  async function send(args) {
    for (let i = 0; ; i++) {
      try { return await sol.transfer(args); } catch (e) {
        if (i >= 4 || !/Blockhash not found/i.test(String(e && e.message || e))) throw e;
        await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
      }
    }
  }

  async function payDue(btcMint, k) {
    // finish intents written before a crash
    for (const { key, value: i } of await storage.kvList(NS_PAY, { limit: 1e9 })) {
      if (await storage.kvGet(NS_PAID, key)) continue;
      const res = await send({ mint: btcMint, to: i.owner, amount: big(i.sats), memo: `holders:${Number(key.split(':')[0])}:${i.owner}` });
      await storage.kvSet(NS_PAID, key, { signature: res.signature, sats: i.sats, at: now() });
    }
    const floor = minPayout;
    let n = 0;
    for (const [owner, sats] of await owedByOwner()) {
      if (sats < floor) continue;
      const key = pad(k) + ':' + owner;
      if (await storage.kvGet(NS_PAY, key)) continue;
      await storage.kvSet(NS_PAY, key, { owner, sats: sats.toString(), at: now() });
      const res = await send({ mint: btcMint, to: owner, amount: sats, memo: `holders:${k}:${owner}` });
      await storage.kvSet(NS_PAID, key, { signature: res.signature, sats: sats.toString(), at: now() });
      n++;
    }
    return n;
  }

  async function tick() {
    if (busy) return last;
    busy = true;
    try {
      const ca = await coinCa();
      if (!ca) return (last = { state: 'idle' });
      const { mint: btcMint } = await (async () => { const m = await token.ensureMint(); return { mint: m.mint || m }; })();
      const me = sol.address();
      const all = await rounds();
      const lastK = all.length ? Math.max(...all.map((r) => r.k)) : 0;
      await payDue(btcMint, lastK);
      const pool = (await earnedSats()) - (await allocatedSats());
      const held = big(await sol.tokenBalance({ mint: btcMint, owner: me })) - (await outstanding());
      const usable = pool < held ? pool : held;
      if (usable < minRound) return (last = { state: 'waiting', poolSats: pool.toString(), at: now() });
      const holders = (await holdersOf(ca)).filter((h) => h.owner !== me && big(h.amount) >= minHold);
      const credits = splitRound(holders, usable, 1n);
      if (!credits.length) return (last = { state: 'waiting', poolSats: pool.toString(), at: now() });
      const k = lastK + 1;
      const rec = { k, poolSats: usable.toString(), eligible: holders.length, payouts: credits.map((p) => ({ owner: p.owner, sats: p.sats.toString() })), at: now() };
      if (await storage.kvGet(NS_ROUND, pad(k))) throw new Error('holders: round already exists');
      await storage.kvSet(NS_ROUND, pad(k), rec);
      const paidNow = await payDue(btcMint, k);
      say(`round ${k}: ${usable} sats credited to ${credits.length} holders, ${paidNow} paid`);
      return (last = { state: 'paid', k, sats: usable.toString(), holders: credits.length, paid: paidNow, at: now() });
    } catch (e) {
      say('round paused: ' + (e?.message || e));
      return (last = { state: 'error', error: String(e?.message || e), at: now() });
    } finally { busy = false; }
  }

  async function status() {
    const paid = await storage.kvList(NS_PAID, { limit: 1e9 });
    const owners = new Set(paid.map((r) => r.key.split(':')[1]));
    const all = await rounds();
    return {
      paidSats: paid.reduce((a, r) => a + big(r.value.sats), 0n).toString(),
      holdersPaid: owners.size, rounds: all.length, lastRoundAt: all.length ? all[all.length - 1].at : null,
      ...(last ? { last } : {}),
    };
  }
  async function paidTo(owner) {
    const rows = (await storage.kvList(NS_PAID, { limit: 1e9 })).filter((r) => r.key.endsWith(':' + owner));
    return { owner, paidSats: rows.reduce((a, r) => a + big(r.value.sats), 0n).toString(), payments: rows.map((r) => ({ round: Number(r.key.split(':')[0]), sats: r.value.sats, signature: r.value.signature, at: r.value.at })) };
  }

  return { tick, status, paidTo, earnedSats, holdersOf };
}
