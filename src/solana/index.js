// Real Solana adapter: @solana/web3.js + @solana/spl-token on the throttled connection.
// The dev wallet (config.devPrivateKey) is payer and authority. Same interface as createFakeSol.
// Every state changing call: compute budget + optional Memo instruction, confirmed, safe to retry.
// Retry safety: before (re)sending, the payer's recent signatures are searched for a successful
// transaction carrying the same memo; a send whose fate is unknown is never re sent until its
// blockhash has expired and it is confirmed absent. The key is never logged.
import bs58 from 'bs58';
import { makeConnectionSync } from './throttle.js';

export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
export const MEMO_V1_PROGRAM_ID = 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo';

// devPrivateKey: base58 (64 byte secret or 32 byte seed), JSON array string, or bytes.
export function parseKeypair(web3, raw) {
  if (raw === undefined || raw === null || raw === '') throw new Error('solana: DEV_PRIVATE_KEY is not set');
  let bytes;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t.startsWith('[')) bytes = Uint8Array.from(JSON.parse(t));
    else {
      try { bytes = bs58.decode(t); } catch { throw new Error('solana: DEV_PRIVATE_KEY is not valid base58'); }
    }
  } else bytes = Uint8Array.from(raw);
  if (bytes.length === 64) return web3.Keypair.fromSecretKey(bytes);
  if (bytes.length === 32) return web3.Keypair.fromSeed(bytes);
  throw new Error('solana: DEV_PRIVATE_KEY has the wrong length');
}

// RPC getSignaturesForAddress memo field: "[len] text; [len] text". Returns the list of memo texts.
export function parseSignatureMemoField(field) {
  if (typeof field !== 'string' || !field) return [];
  const out = [];
  let i = 0;
  while (i < field.length) {
    const m = /^\[(\d+)\] /.exec(field.slice(i));
    if (!m) break;
    const len = Number(m[1]);
    const start = i + m[0].length;
    const buf = Buffer.from(field.slice(start), 'utf8');
    const text = buf.subarray(0, len).toString('utf8');
    out.push(text);
    i = start + text.length;
    if (field.startsWith('; ', i)) i += 2;
  }
  return out;
}

const big = (v) => (typeof v === 'bigint' ? v : BigInt(v));
const keyStr = (k) => (typeof k === 'string' ? k : k?.pubkey ? keyStr(k.pubkey) : k?.toBase58 ? k.toBase58() : String(k));

// Normalizes a getParsedTransaction result into
// { signature, slot, blockTime, err, signers, memos, tokenTransfers:[{mint,from,to,amount,fromAccount,toAccount}], solTransfers }
// from/to are owner wallets (null for mint/burn side); token accounts are resolved through pre/post token balances.
export function normalizeParsedTx(ptx, signature = null) {
  if (!ptx) return null;
  const msg = ptx.transaction.message;
  const keys = msg.accountKeys.map((k) => ({ key: keyStr(k), signer: !!k.signer }));
  const meta = ptx.meta || {};
  const acct = new Map(); // token account -> { mint, owner }
  for (const b of [...(meta.preTokenBalances || []), ...(meta.postTokenBalances || [])]) {
    const k = keys[b.accountIndex]?.key;
    if (k && !acct.has(k)) acct.set(k, { mint: b.mint, owner: b.owner ?? null });
  }
  const all = [...msg.instructions];
  for (const inner of meta.innerInstructions || []) all.push(...inner.instructions);
  const memos = [];
  const tokenTransfers = [];
  const solTransfers = [];
  for (const ix of all) {
    const pid = keyStr(ix.programId);
    if (pid === MEMO_PROGRAM_ID || pid === MEMO_V1_PROGRAM_ID) {
      if (typeof ix.parsed === 'string') memos.push(ix.parsed);
      else if (ix.data) { try { memos.push(Buffer.from(bs58.decode(ix.data)).toString('utf8')); } catch { /* skip */ } }
      continue;
    }
    if (!ix.parsed || typeof ix.parsed !== 'object') continue;
    const { type, info = {} } = ix.parsed;
    if (ix.program === 'system' && (type === 'transfer' || type === 'transferWithSeed')) {
      solTransfers.push({ from: info.source, to: info.destination, lamports: big(info.lamports) });
      continue;
    }
    if (ix.program !== 'spl-token' && ix.program !== 'spl-token-2022') continue;
    const amt = info.amount ?? info.tokenAmount?.amount;
    if (amt === undefined) continue;
    if (type === 'transfer' || type === 'transferChecked') {
      const s = acct.get(info.source), d = acct.get(info.destination);
      tokenTransfers.push({
        mint: info.mint ?? s?.mint ?? d?.mint ?? null,
        from: s?.owner ?? info.authority ?? info.multisigAuthority ?? null,
        to: d?.owner ?? null,
        amount: big(amt),
        fromAccount: info.source,
        toAccount: info.destination,
      });
    } else if (type === 'mintTo' || type === 'mintToChecked') {
      const d = acct.get(info.account);
      tokenTransfers.push({ mint: info.mint, from: null, to: d?.owner ?? null, amount: big(amt), fromAccount: null, toAccount: info.account });
    } else if (type === 'burn' || type === 'burnChecked') {
      const s = acct.get(info.account);
      tokenTransfers.push({ mint: info.mint, from: s?.owner ?? info.authority ?? null, to: null, amount: big(amt), fromAccount: info.account, toAccount: null });
    }
  }
  return {
    signature: signature ?? ptx.transaction.signatures?.[0] ?? null,
    slot: ptx.slot,
    blockTime: ptx.blockTime ?? null,
    err: meta.err ?? null,
    signers: keys.filter((k) => k.signer).map((k) => k.key),
    memos,
    tokenTransfers,
    solTransfers,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createSol({ config = {}, storage, log = () => {}, connection: connIn = null, web3: web3In = null, splToken: splIn = null } = {}) {
  const say = (m) => { try { log('[solana] ' + m); } catch { /* never stops */ } };
  const cuPrice = Number(config.solPriorityMicroLamports ?? 20_000);
  const cuLimit = Number(config.solComputeUnits ?? 200_000);
  const scanLimit = Number(config.solMemoScanLimit ?? 1000);
  let web3 = web3In, spl = splIn, connection = connIn, payer = null;

  async function ready() {
    if (!web3) web3 = await import('@solana/web3.js');
    if (!spl) spl = await import('@solana/spl-token');
    if (!payer) payer = parseKeypair(web3, config.devPrivateKey);
    if (!connection) {
      if (!config.solanaRpcUrl) throw new Error('solana: RPC_URL is not set');
      connection = makeConnectionSync(web3.Connection, config, 'confirmed');
    }
  }
  const pk = (s) => (s instanceof web3.PublicKey ? s : new web3.PublicKey(s));

  function memoIx(text) {
    return new web3.TransactionInstruction({
      programId: new web3.PublicKey(MEMO_PROGRAM_ID),
      keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: false }],
      data: Buffer.from(text, 'utf8'),
    });
  }
  function budget(units) {
    return [
      web3.ComputeBudgetProgram.setComputeUnitLimit({ units: units || cuLimit }),
      web3.ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cuPrice }),
    ];
  }
  function compose(ixs, memo, units) {
    return [...budget(units), ...(memo != null ? [memoIx(memo)] : []), ...ixs];
  }
  function buildVtx(ixs, blockhash, signers = []) {
    const message = new web3.TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message();
    const tx = new web3.VersionedTransaction(message);
    tx.sign([payer, ...signers]);
    return tx;
  }

  async function findByMemo(memo) {
    if (memo == null) return null;
    await ready();
    let before;
    let seen = 0;
    while (seen < scanLimit) {
      const page = await connection.getSignaturesForAddress(payer.publicKey, { limit: Math.min(1000, scanLimit - seen), before }, 'confirmed');
      if (!page.length) break;
      for (const s of page) {
        if (!s.err && s.memo && parseSignatureMemoField(s.memo).includes(memo)) return s.signature;
      }
      seen += page.length;
      before = page[page.length - 1].signature;
      if (page.length < 1000) break;
    }
    return null;
  }

  // Raw jsonParsed getTransaction: web3.js 1.x refuses transaction version 1, which mainnet now carries.
  async function fetchParsedRaw(signature) {
    const r = await connection._rpcRequest('getTransaction', [signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]);
    if (r.error) throw new Error('solana: getTransaction: ' + (r.error.message || JSON.stringify(r.error)));
    return r.result || null;
  }

  async function statusOf(signature) {
    const r = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
    return r.value[0] || null;
  }

  // Sends ixs (with budget and memo) once. Idempotent by memo across retries and restarts.
  async function send(ixs, { memo = null, signers = [], units = null } = {}) {
    await ready();
    if (memo != null) {
      const prior = await findByMemo(memo);
      if (prior) return { signature: prior, reused: true };
    }
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
      const tx = buildVtx(compose(ixs, memo, units), blockhash, signers);
      const signature = bs58.encode(tx.signatures[0]);
      try {
        await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 5, preflightCommitment: 'confirmed' });
      } catch (e) {
        // Preflight refusal: the tx never reached the chain. Not retried.
        throw new Error('solana: transaction refused: ' + (e?.message || e));
      }
      try {
        const res = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, 'confirmed');
        if (res.value.err) throw Object.assign(new Error('solana: transaction failed: ' + JSON.stringify(res.value.err)), { onChain: true });
        return { signature };
      } catch (e) {
        if (e.onChain) throw e;
        lastErr = e;
      }
      // Fate unknown: wait for the blockhash to expire, then look again before any resend.
      for (let i = 0; i < 60; i++) {
        const st = await statusOf(signature).catch(() => null);
        if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) {
          if (st.err) throw new Error('solana: transaction failed: ' + JSON.stringify(st.err));
          return { signature };
        }
        const h = await connection.getBlockHeight('confirmed').catch(() => 0);
        if (h > lastValidBlockHeight) break;
        await sleep(2000);
      }
      const st = await statusOf(signature).catch(() => null);
      if (st && !st.err && st.confirmationStatus) return { signature };
      if (memo != null) {
        const prior = await findByMemo(memo);
        if (prior) return { signature: prior, reused: true };
      }
      say(`send attempt ${attempt + 1} expired, retrying`);
    }
    throw new Error('solana: transaction did not confirm: ' + (lastErr?.message || 'unknown'));
  }

  async function mintKeypairFor(label) {
    const backupLabel = `mint:${label}`;
    const saved = await storage.getKey(backupLabel);
    if (saved) {
      const kp = web3.Keypair.fromSecretKey(bs58.decode(saved.secret));
      if (kp.publicKey.toBase58() !== saved.publicKey) throw new Error(`solana: saved key ${backupLabel} reads back wrong`);
      return kp;
    }
    const kp = web3.Keypair.generate();
    await storage.backupKey({ label: backupLabel, publicKey: kp.publicKey.toBase58(), secret: kp.secretKey });
    const back = await storage.getKey(backupLabel);
    if (!back || back.publicKey !== kp.publicKey.toBase58() || bs58.encode(kp.secretKey) !== back.secret) {
      throw new Error(`solana: saved key ${backupLabel} reads back wrong`);
    }
    return kp;
  }

  // Instructions for a new mint (mint authority = dev wallet, no freeze authority), used by createMint and the simulation test.
  async function createMintIxs({ mintPubkey, decimals, payerPubkey = payer.publicKey, authority = payer.publicKey }) {
    const lamports = await spl.getMinimumBalanceForRentExemptMint(connection);
    return [
      web3.SystemProgram.createAccount({ fromPubkey: payerPubkey, newAccountPubkey: mintPubkey, space: spl.MINT_SIZE, lamports, programId: spl.TOKEN_PROGRAM_ID }),
      spl.createInitializeMint2Instruction(mintPubkey, decimals, authority, null),
    ];
  }
  function mintToIxs({ mint, owner, amount, payerPubkey = payer.publicKey, authority = payer.publicKey }) {
    const ata = spl.getAssociatedTokenAddressSync(pk(mint), pk(owner), true);
    return [
      spl.createAssociatedTokenAccountIdempotentInstruction(payerPubkey, ata, pk(owner), pk(mint)),
      spl.createMintToInstruction(pk(mint), ata, authority, big(amount)),
    ];
  }

  const api = {
    kind: 'real',
    get connection() { return connection; },
    async ready() { await ready(); return api; },
    address() {
      if (!payer) { if (!web3) throw new Error('solana: call ready() first'); payer = parseKeypair(web3, config.devPrivateKey); }
      return payer.publicKey.toBase58();
    },
    async balance(pubkey) { await ready(); return big(await connection.getBalance(pubkey ? pk(pubkey) : payer.publicKey, 'confirmed')); },

    async createMint({ decimals = 8, label } = {}) {
      await ready();
      if (!label) throw new Error('solana: createMint needs a label');
      const kp = await mintKeypairFor(label);
      const mint = kp.publicKey.toBase58();
      const info = await connection.getAccountInfo(kp.publicKey, 'confirmed');
      if (info) return { mint, reused: true };
      const ixs = await createMintIxs({ mintPubkey: kp.publicKey, decimals });
      const { signature } = await send(ixs, { memo: `mint:${label}`, signers: [kp] });
      say(`mint ${label} created ${mint}`);
      return { mint, signature };
    },

    async mintTo({ mint, owner, amount, memo = null } = {}) {
      await ready();
      if (big(amount) <= 0n) throw new Error('solana: amount must be positive');
      return send(mintToIxs({ mint, owner, amount }), { memo });
    },

    async burn({ mint, amount, memo = null } = {}) {
      await ready();
      if (big(amount) <= 0n) throw new Error('solana: amount must be positive');
      const ata = spl.getAssociatedTokenAddressSync(pk(mint), payer.publicKey, true);
      return send([spl.createBurnInstruction(ata, pk(mint), payer.publicKey, big(amount))], { memo });
    },

    async transfer({ mint, to, amount, memo = null } = {}) {
      await ready();
      if (big(amount) <= 0n) throw new Error('solana: amount must be positive');
      const src = spl.getAssociatedTokenAddressSync(pk(mint), payer.publicKey, true);
      const dst = spl.getAssociatedTokenAddressSync(pk(mint), pk(to), true);
      return send([
        spl.createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, dst, pk(to), pk(mint)),
        spl.createTransferInstruction(src, dst, payer.publicKey, big(amount)),
      ], { memo });
    },

    tokenAccount({ mint, owner }) {
      return spl.getAssociatedTokenAddressSync(pk(mint), pk(owner ?? payer.publicKey), true).toBase58();
    },

    async tokenBalance({ mint, owner } = {}) {
      await ready();
      const ata = spl.getAssociatedTokenAddressSync(pk(mint), owner ? pk(owner) : payer.publicKey, true);
      try {
        const r = await connection.getTokenAccountBalance(ata, 'confirmed');
        return big(r.value.amount);
      } catch (e) {
        if (/could not find account|Invalid param/i.test(String(e?.message))) return 0n;
        throw e;
      }
    },
    async supply(mint) { await ready(); return big((await connection.getTokenSupply(pk(mint), 'confirmed')).value.amount); },

    async getParsedTx(signature) {
      await ready();
      return normalizeParsedTx(await fetchParsedRaw(signature), signature);
    },

    async memo(text) { return send([], { memo: text }); },
    async findByMemo(memo) { return findByMemo(memo); },
    async getRawParsedTx(signature) { await ready(); return fetchParsedRaw(signature); },

    async simulate(tx, opts = {}) {
      await ready();
      return (await connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed', ...opts })).value;
    },
    // tx: VersionedTransaction (re signed here with payer + signers if it has no valid signatures) or a list of instructions.
    async sendAndConfirm(tx, signers = [], { memo = null, units = null } = {}) {
      await ready();
      if (Array.isArray(tx)) return send(tx, { memo, signers, units });
      if (tx instanceof web3.VersionedTransaction) {
        tx.sign([payer, ...signers]);
        const signature = await connection.sendRawTransaction(tx.serialize(), { maxRetries: 5 });
        const res = await connection.confirmTransaction(signature, 'confirmed');
        if (res.value.err) throw new Error('solana: transaction failed: ' + JSON.stringify(res.value.err));
        return { signature };
      }
      throw new Error('solana: sendAndConfirm needs a VersionedTransaction or an instruction list');
    },

    // Recent transactions touching an address, newest first:
    // [{ signature, slot, err, blockTime, memos }] (memos parsed from the RPC memo field).
    async signaturesFor(address, { limit = 100, before } = {}) {
      await ready();
      const rows = await connection.getSignaturesForAddress(pk(address ?? payer.publicKey), { limit: Math.min(1000, Math.max(1, Number(limit) || 100)), before }, 'confirmed');
      return rows.map((r) => ({ signature: r.signature, slot: r.slot, err: r.err ?? null, blockTime: r.blockTime ?? null, memos: parseSignatureMemoField(r.memo) }));
    },

    // Builders exposed for simulations and other modules.
    builders: { createMintIxs, mintToIxs, compose, memoIx, buildVtx },
    toJSON() { return { kind: 'real', address: payer ? payer.publicKey.toBase58() : null }; },
  };
  // The dev wallet Keypair for modules that co sign (desk, launcher). Not enumerable, never serialized or logged.
  Object.defineProperty(api, 'keypair', {
    enumerable: false,
    get() {
      if (!payer) { if (!web3) throw new Error('solana: call ready() first'); payer = parseKeypair(web3, config.devPrivateKey); }
      return payer;
    },
  });
  return api;
}
