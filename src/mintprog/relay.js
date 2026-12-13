// Feeds Bitcoin block headers into the mint program and mints proven deposits through it.
//
//   relayHeaders()   keeps the program's Bitcoin chain at the light client's tip, 10 headers a transaction
//   mintDeposit(c)   proves one vault deposit to the program, which mints the MBTC itself
//   programMints()   true once the MBTC mint authority is the program's mint_auth address
//   handover()       moves the MBTC mint authority to the program (admin action, cannot be undone)

import { createHash } from 'node:crypto';

const RING = 120;
const ENTRY_LEN = 76;
const CHAIN_HEAD = 20;
const PER_TX = 10;
const STAGE_CHUNK = 800;
import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token';

const TOKEN_PROGRAM = TOKEN_PROGRAM_ID.toBase58();
const ATA_PROGRAM = ASSOCIATED_TOKEN_PROGRAM_ID.toBase58();

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const sha256d = (b) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest();

// a transaction in its legacy serialization (the bytes its txid hashes): witness data removed
export function legacyTx(hex) {
  const b = Buffer.from(hex, 'hex');
  if (!(b[4] === 0 && b[5] === 1)) return b;
  let o = 6;
  const varint = () => {
    const f = b[o++];
    if (f < 0xfd) return f;
    if (f === 0xfd) { const v = b.readUInt16LE(o); o += 2; return v; }
    if (f === 0xfe) { const v = b.readUInt32LE(o); o += 4; return v; }
    const v = Number(b.readBigUInt64LE(o)); o += 8; return v;
  };
  const start = o;
  const nin = varint();
  for (let i = 0; i < nin; i++) { o += 36; const l = varint(); o += l + 4; }
  const nout = varint();
  for (let i = 0; i < nout; i++) { o += 8; const l = varint(); o += l; }
  const body = b.subarray(start, o);
  return Buffer.concat([b.subarray(0, 4), body, b.subarray(b.length - 4)]);
}

export function submitHeadersData(start, headersHex) {
  const h = Buffer.concat(headersHex.map((x) => Buffer.from(x, 'hex')));
  return Buffer.concat([Buffer.from([1]), u32(start), u32(h.length), h]);
}

// pos and siblings as an Esplora merkle proof gives them (display byte order)
export function mintDepositData({ height, tx, pos, siblings, vout, owner, reserve }) {
  const branch = siblings.map((s) => Buffer.from(s, 'hex').reverse());
  return Buffer.concat([
    Buffer.from([2]), u32(height), u32(tx.length), tx, u32(pos), u32(branch.length), ...branch,
    u32(vout), Buffer.from(owner), Buffer.from([reserve ? 1 : 0]),
  ]);
}

export function stageData(offset, bytes) {
  return Buffer.concat([Buffer.from([3]), u32(offset), u32(bytes.length), bytes]);
}

// MintStaged: MintDeposit without the transaction bytes, which come from the stage account
export function mintStagedData({ height, pos, siblings, vout, owner, reserve }) {
  const branch = siblings.map((s) => Buffer.from(s, 'hex').reverse());
  return Buffer.concat([
    Buffer.from([4]), u32(height), u32(pos), u32(branch.length), ...branch,
    u32(vout), Buffer.from(owner), Buffer.from([reserve ? 1 : 0]),
  ]);
}

// the program's chain account: tip and the block hash it holds at a height (display order), if any
export function readChain(data) {
  const d = Buffer.from(data);
  const tip = d.readUInt32LE(0);
  const hashAt = (h) => {
    const o = CHAIN_HEAD + (h % RING) * ENTRY_LEN;
    if (d.readUInt32LE(o) !== h) return null;
    const hash = d.subarray(o + 4, o + 36);
    if (hash.every((x) => x === 0)) return null;
    return Buffer.from(hash).reverse().toString('hex');
  };
  return { tip, hashAt };
}

export function createRelay({ sol, web3, lightClient, programId, token, log = () => {}, forceStage = false }) {
  const say = (m) => { try { log('[mint program] ' + m); } catch { /* never stops */ } };
  const pid = new web3.PublicKey(programId);
  const seed = (s) => web3.PublicKey.findProgramAddressSync([Buffer.from(s)], pid)[0];
  const config = seed('config');
  const chain = seed('chain');
  const mintAuth = seed('mint_auth');
  const conn = sol.connection;
  const me = () => new web3.PublicKey(sol.address());
  const headerHash = (hex) => Buffer.from(sha256d(Buffer.from(hex, 'hex'))).reverse().toString('hex');

  async function chainState() {
    const ai = await conn.getAccountInfo(chain);
    if (!ai) throw new Error('program chain account not found');
    return readChain(ai.data);
  }

  async function relayHeaders() {
    const t = lightClient && lightClient.tip();
    if (!t) return null;
    const c = await chainState();
    // where the program and the light client agree: walk back from the program's tip
    let from = c.tip;
    for (let k = 0; k < RING - 1 && from > 0; k++, from--) {
      const mine = c.hashAt(from);
      if (!mine) break;
      const hd = await lightClient.getHeader(from);
      if (hd && headerHash(hd.hex) === mine) break;
    }
    if (t.height <= c.tip && from === c.tip) return { tip: c.tip, sent: 0 };
    if (t.height <= c.tip) return { tip: c.tip, sent: 0, waiting: 'the light client chain is not longer yet' };
    let sent = 0;
    for (let h = from + 1; h <= t.height; h += PER_TX) {
      const hs = [];
      for (let k = h; k < Math.min(h + PER_TX, t.height + 1); k++) {
        const hd = await lightClient.getHeader(k);
        if (!hd) throw new Error(`header ${k} not available`);
        hs.push(hd.hex);
      }
      await sol.sendAndConfirm([new web3.TransactionInstruction({ programId: pid,
        keys: [{ pubkey: chain, isSigner: false, isWritable: true }], data: submitHeadersData(h, hs) })], [], { units: 400_000 });
      sent += hs.length;
    }
    if (sent) say(`Bitcoin blocks up to ${t.height} sent to the program`);
    return { tip: t.height, sent };
  }

  async function programMints() {
    const mint = typeof token.mint === 'function' ? token.mint() : null;
    if (!mint) return false;
    const ai = await conn.getParsedAccountInfo(new web3.PublicKey(mint));
    const auth = ai && ai.value && ai.value.data && ai.value.data.parsed && ai.value.data.parsed.info.mintAuthority;
    return auth === mintAuth.toBase58();
  }

  // whether these instructions fit one Solana transaction next to the compute budget instructions
  function fits(ixs) {
    const t = new web3.Transaction({ feePayer: me(), recentBlockhash: '11111111111111111111111111111111' });
    t.add(web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }), web3.ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }), ...ixs);
    try { return t.serialize({ requireAllSignatures: false, verifySignatures: false }).length <= 1232 - 48; } catch { return false; }
  }

  function ata(owner, mint) {
    return web3.PublicKey.findProgramAddressSync([owner.toBuffer(), new web3.PublicKey(TOKEN_PROGRAM).toBuffer(), mint.toBuffer()], new web3.PublicKey(ATA_PROGRAM))[0];
  }

  // c: { txid, vout, owner ('reserve' or a Solana address) }. Returns the mint signature.
  async function mintDeposit(c) {
    const mint = new web3.PublicKey(token.mint());
    const reserve = c.owner === 'reserve';
    const ownerKey = reserve ? me() : new web3.PublicKey(c.owner);
    const txidInternal = Buffer.from(c.txid, 'hex').reverse();
    const [record] = web3.PublicKey.findProgramAddressSync([Buffer.from('dep'), txidInternal, u32(c.vout)], pid);
    // already minted (a restart after the transaction landed): the first signature on the record is the mint
    const prior = await conn.getAccountInfo(record);
    if (prior) {
      const sigs = await conn.getSignaturesForAddress(record, { limit: 10 });
      const first = sigs.filter((s) => !s.err).pop();
      if (first) return first.signature;
      throw new Error('deposit record exists without a signature');
    }
    const v = await lightClient.verifyTx(c.txid);
    if (!v || !v.ok) throw new Error('deposit proof unavailable: ' + (v && v.reason));
    const tx = legacyTx(v.txHex);
    let st = await chainState();
    if (st.tip < v.height + 5) { await relayHeaders(); st = await chainState(); }
    if (st.tip < v.height + 5) throw new Error(`waiting for 6 Bitcoin confirmations (${Math.max(0, st.tip - v.height + 1)} so far)`);
    const dest = ata(ownerKey, mint);
    const ixs = [];
    if (!(await conn.getAccountInfo(dest))) {
      ixs.push(new web3.TransactionInstruction({ programId: new web3.PublicKey(ATA_PROGRAM), keys: [
        { pubkey: me(), isSigner: true, isWritable: true }, { pubkey: dest, isSigner: false, isWritable: true },
        { pubkey: ownerKey, isSigner: false, isWritable: false }, { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: web3.SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: new web3.PublicKey(TOKEN_PROGRAM), isSigner: false, isWritable: false },
      ], data: Buffer.from([1]) }));
      await sol.sendAndConfirm(ixs.splice(0), []);
    }
    const owner32 = reserve ? Buffer.alloc(32) : ownerKey.toBuffer();
    const keys = [
      { pubkey: me(), isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: chain, isSigner: false, isWritable: false },
      { pubkey: record, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: mintAuth, isSigner: false, isWritable: false },
      { pubkey: new web3.PublicKey(TOKEN_PROGRAM), isSigner: false, isWritable: false },
      { pubkey: web3.SystemProgram.programId, isSigner: false, isWritable: false },
    ];
    const inline = new web3.TransactionInstruction({ programId: pid, keys,
      data: mintDepositData({ height: v.height, tx, pos: v.proof.pos, siblings: v.proof.siblings, vout: c.vout, owner: owner32, reserve }) });
    let r;
    if (!forceStage && fits([inline])) {
      r = await sol.sendAndConfirm([inline], [], { units: 600_000 });
    } else {
      // too big for one Solana transaction: upload it in pieces, then mint from the stage
      const [stage] = web3.PublicKey.findProgramAddressSync([Buffer.from('stage'), me().toBuffer()], pid);
      for (let off = 0; off < tx.length; off += STAGE_CHUNK) {
        await sol.sendAndConfirm([new web3.TransactionInstruction({ programId: pid, keys: [
          { pubkey: me(), isSigner: true, isWritable: true },
          { pubkey: stage, isSigner: false, isWritable: true },
          { pubkey: web3.SystemProgram.programId, isSigner: false, isWritable: false },
        ], data: stageData(off, tx.subarray(off, off + STAGE_CHUNK)) })], [], { units: 200_000 });
      }
      r = await sol.sendAndConfirm([new web3.TransactionInstruction({ programId: pid,
        keys: [...keys, { pubkey: stage, isSigner: false, isWritable: true }],
        data: mintStagedData({ height: v.height, pos: v.proof.pos, siblings: v.proof.siblings, vout: c.vout, owner: owner32, reserve }) })], [], { units: 1_000_000 });
    }
    const sig = typeof r === 'string' ? r : r.signature;
    say(`minted ${c.txid}:${c.vout} through the program`);
    return sig;
  }

  // SPL SetAuthority (MintTokens) from the app wallet to the program's mint_auth address
  async function handover() {
    if (await programMints()) return { already: true, mintAuth: mintAuth.toBase58() };
    const mint = new web3.PublicKey(token.mint());
    const data = Buffer.concat([Buffer.from([6, 0, 1]), mintAuth.toBuffer()]);
    const r = await sol.sendAndConfirm([new web3.TransactionInstruction({ programId: new web3.PublicKey(TOKEN_PROGRAM), keys: [
      { pubkey: mint, isSigner: false, isWritable: true }, { pubkey: me(), isSigner: true, isWritable: false },
    ], data })], [], { memo: 'mint-handover' });
    say('MBTC mint authority moved to the program ' + mintAuth.toBase58());
    return { signature: typeof r === 'string' ? r : r.signature, mintAuth: mintAuth.toBase58() };
  }

  return { relayHeaders, mintDeposit, programMints, handover, mintAuth: mintAuth.toBase58(), chainState };
}
