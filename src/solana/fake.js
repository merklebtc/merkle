// In process fake Solana with the same interface as createSol (src/solana/index.js), for tests.
// Ledger: lamports per wallet, mints (decimals, supply), token balances by (mint, owner wallet),
// recorded transactions with memos, token transfers and SOL transfers.
// State changing calls are idempotent by memo, like the real adapter: a call whose memo is already
// on a successful recorded transaction returns that transaction's signature and changes nothing.
//
// Test helpers (fake only): fund(pubkey, lamports), userTransfer({ from, mint, to, amount, memo, err }),
// recordTx({...}), findByMemo(memo), newAddress(), txs(), failNext(method, error), setSlot(n).
import { randomBytes, createHash } from 'node:crypto';
import bs58 from 'bs58';

const big = (v) => (typeof v === 'bigint' ? v : BigInt(v));

export function newAddress() {
  return bs58.encode(randomBytes(32));
}

// keypair: optional web3 Keypair (address then follows it), exposed as .keypair like the real adapter.
// onInstructions({ ixs, signers, memo }) -> { tokenTransfers?, solTransfers?, memos? }: a test hook that
// stands in for on chain programs the fake can not run (it describes what the instructions moved).
export function createFakeSol({ address: addrIn = null, keypair = null, lamports = 10_000_000_000n, onInstructions = null } = {}) {
  const addr = keypair ? keypair.publicKey.toBase58() : addrIn || newAddress();
  const sol = new Map(); // pubkey -> lamports
  const mints = new Map(); // mint -> { decimals, supply, label, authority }
  const balances = new Map(); // `${mint}:${owner}` -> bigint
  const txs = new Map(); // signature -> normalized tx
  const order = []; // signatures in send order
  const labels = new Map(); // label -> mint
  const failures = new Map(); // method -> Error
  let slot = 300_000_000;

  sol.set(addr, big(lamports));

  const key = (mint, owner) => `${mint}:${owner}`;
  const bal = (mint, owner) => balances.get(key(mint, owner)) ?? 0n;
  const setBal = (mint, owner, v) => balances.set(key(mint, owner), v);

  function maybeFail(method) {
    const e = failures.get(method);
    if (e) { failures.delete(method); throw e; }
  }
  function needMint(mint) {
    const m = mints.get(mint);
    if (!m) throw new Error(`fake sol: unknown mint ${mint}`);
    return m;
  }
  function positive(amount) {
    const a = big(amount);
    if (a <= 0n) throw new Error('fake sol: amount must be positive');
    return a;
  }

  function findByMemo(memo) {
    if (memo == null) return null;
    for (const sig of order) {
      const t = txs.get(sig);
      if (!t.err && t.memos.includes(memo)) return sig;
    }
    return null;
  }

  function recordTx({ signers = [addr], memos = [], tokenTransfers = [], solTransfers = [], err = null } = {}) {
    const signature = bs58.encode(randomBytes(64));
    slot += 1;
    txs.set(signature, {
      signature,
      slot,
      blockTime: Math.floor(Date.now() / 1000),
      err,
      signers: [...signers],
      memos: [...memos],
      tokenTransfers: tokenTransfers.map((t) => ({ mint: t.mint, from: t.from, to: t.to, amount: big(t.amount) })),
      solTransfers: solTransfers.map((t) => ({ from: t.from, to: t.to, lamports: big(t.lamports) })),
    });
    order.push(signature);
    return signature;
  }

  // Runs fn only when no successful tx already carries this memo.
  function once(memo, fn) {
    const prior = findByMemo(memo);
    if (prior) return { signature: prior, reused: true };
    return fn();
  }

  const api = {
    kind: 'fake',
    toJSON() { return { kind: 'fake', address: addr }; },
    address: () => addr,
    async balance(pubkey = addr) { return sol.get(pubkey) ?? 0n; },

    async createMint({ decimals = 8, label } = {}) {
      maybeFail('createMint');
      if (label && labels.has(label)) return { mint: labels.get(label), reused: true };
      const mint = newAddress();
      mints.set(mint, { decimals, supply: 0n, label: label ?? null, authority: addr });
      if (label) labels.set(label, mint);
      const signature = recordTx({ memos: label ? [`mint:${label}`] : [] });
      return { mint, signature };
    },

    async mintTo({ mint, owner, amount, memo } = {}) {
      maybeFail('mintTo');
      const a = positive(amount);
      const m = needMint(mint);
      return once(memo, () => {
        m.supply += a;
        setBal(mint, owner, bal(mint, owner) + a);
        const signature = recordTx({ memos: memo ? [memo] : [], tokenTransfers: [{ mint, from: null, to: owner, amount: a }] });
        return { signature };
      });
    },

    async burn({ mint, amount, memo } = {}) {
      maybeFail('burn');
      const a = positive(amount);
      const m = needMint(mint);
      return once(memo, () => {
        if (bal(mint, addr) < a) throw new Error('fake sol: insufficient token balance to burn');
        m.supply -= a;
        setBal(mint, addr, bal(mint, addr) - a);
        const signature = recordTx({ memos: memo ? [memo] : [], tokenTransfers: [{ mint, from: addr, to: null, amount: a }] });
        return { signature };
      });
    },

    async transfer({ mint, to, amount, memo } = {}) {
      maybeFail('transfer');
      const a = positive(amount);
      needMint(mint);
      return once(memo, () => {
        if (bal(mint, addr) < a) throw new Error('fake sol: insufficient token balance');
        setBal(mint, addr, bal(mint, addr) - a);
        setBal(mint, to, bal(mint, to) + a);
        const signature = recordTx({ memos: memo ? [memo] : [], tokenTransfers: [{ mint, from: addr, to, amount: a }] });
        return { signature };
      });
    },

    async tokenBalance({ mint, owner = addr } = {}) { return bal(mint, owner); },
    // a stable stand in address per (mint, owner); the fake keeps balances by owner wallet
    tokenAccount({ mint, owner = addr } = {}) { return bs58.encode(createHash('sha256').update(`ata:${mint}:${owner}`).digest()); },
    async supply(mint) { return needMint(mint).supply; },
    async decimals(mint) { return needMint(mint).decimals; },

    async getParsedTx(signature) {
      const t = txs.get(signature);
      if (!t) return null;
      return structuredClone(t);
    },

    async memo(text) {
      maybeFail('memo');
      return once(text, () => ({ signature: recordTx({ memos: [text] }) }));
    },

    async findByMemo(memo) { return findByMemo(memo); },

    // Like the real adapter: newest first, [{ signature, slot, err, blockTime, memos }] for txs that
    // the address signed or that moved SOL or tokens to or from it.
    async signaturesFor(address = addr, { limit = 100 } = {}) {
      const out = [];
      for (let i = order.length - 1; i >= 0 && out.length < limit; i--) {
        const t = txs.get(order[i]);
        const touches = t.signers.includes(address)
          || t.tokenTransfers.some((x) => x.from === address || x.to === address)
          || t.solTransfers.some((x) => x.from === address || x.to === address);
        if (touches) out.push({ signature: t.signature, slot: t.slot, err: t.err, blockTime: t.blockTime, memos: [...t.memos] });
      }
      return out;
    },
    async getRawParsedTx() { return null; }, // the fake keeps normalized txs only: use getParsedTx
    // A stand in for the parts of a web3 Connection other modules read (blockhash only).
    connection: {
      async getLatestBlockhash() { return { blockhash: bs58.encode(randomBytes(32)), lastValidBlockHeight: slot + 150 }; },
    },
    async ready() { return api; },

    // tx here is a plain descriptor { memos, tokenTransfers, solTransfers, signers } (the fake does not parse real txs).
    async simulate(tx) { return { err: tx?.err ?? null, logs: [], unitsConsumed: 0 }; },
    async sendAndConfirm(txIn = {}, signers = [], { memo = null } = {}) {
      maybeFail('sendAndConfirm');
      let tx = txIn;
      if (Array.isArray(txIn)) {
        // an instruction list, like the real adapter: idempotent by memo, effects come from the hook
        const prior = findByMemo(memo);
        if (prior) return { signature: prior, reused: true };
        const fx = onInstructions ? (await onInstructions({ ixs: txIn, signers, memo })) || {} : {};
        tx = { ...fx, memos: [...(fx.memos || []), ...(memo != null ? [memo] : [])] };
      }
      for (const s of tx.solTransfers ?? []) {
        const l = big(s.lamports);
        if ((sol.get(s.from) ?? 0n) < l) throw new Error('fake sol: insufficient lamports');
        sol.set(s.from, (sol.get(s.from) ?? 0n) - l);
        sol.set(s.to, (sol.get(s.to) ?? 0n) + l);
      }
      for (const t of tx.tokenTransfers ?? []) {
        const a = big(t.amount);
        if (bal(t.mint, t.from) < a) throw new Error('fake sol: insufficient token balance');
        setBal(t.mint, t.from, bal(t.mint, t.from) - a);
        setBal(t.mint, t.to, bal(t.mint, t.to) + a);
      }
      const signerList = [...(tx.signers ?? []), ...signers.map((s) => (typeof s === 'string' ? s : s?.publicKey?.toBase58?.() ?? String(s)))];
      return { signature: recordTx({ ...tx, signers: signerList.length ? signerList : [addr] }) };
    },

    // ---- test helpers ----
    fund(pubkey, amount) { sol.set(pubkey, (sol.get(pubkey) ?? 0n) + big(amount)); },
    // A user (not the app) sends tokens. err set -> the tx is recorded as failed and moves nothing.
    userTransfer({ from, mint, to = addr, amount, memo, err = null } = {}) {
      const a = big(amount);
      needMint(mint);
      if (!err) {
        if (bal(mint, from) < a) throw new Error('fake sol: user has insufficient token balance');
        setBal(mint, from, bal(mint, from) - a);
        setBal(mint, to, bal(mint, to) + a);
      }
      return { signature: recordTx({ signers: [from], memos: memo != null ? [memo] : [], tokenTransfers: [{ mint, from, to, amount: a }], err }) };
    },
    // Records an arbitrary tx descriptor without moving anything.
    recordTx,
    newAddress,
    txs: () => order.map((s) => structuredClone(txs.get(s))),
    failNext(method, error = new Error(`fake sol: ${method} failed`)) { failures.set(method, error); },
    setSlot(n) { slot = n; },
    // every non zero balance of a mint, like a getProgramAccounts snapshot (fake only)
    holdersOf(mint) { const rows = []; for (const [k, v] of balances) { const [m, owner] = k.split(':'); if (m === mint && v > 0n) rows.push({ owner, amount: v }); } return { slot, rows }; },
  };
  if (keypair) Object.defineProperty(api, 'keypair', { enumerable: false, get: () => keypair });
  return api;
}
