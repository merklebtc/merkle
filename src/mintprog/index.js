// The onchain mint program (programs/merkle-mint): the app deploys it once with the dev wallet, then
// initializes it with the vault's keys and a Bitcoin checkpoint. Resumable: every step checks the chain
// before acting, so a restart picks up where it stopped.
//
// Keys (created once, backed up insert only, never rewritten):
//   mint-program         the program's address keypair
//   mint-program-buffer  the upload buffer keypair
// Storage: kv 'mintprog' 'state' { programId, buffer, deployed, initialized, sha256 }

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { savedKeypair } from './keypair.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// the program build that is deployed (github.com/merklebtc/merkle-mint, built in the standard verifiable image)
export const VARIANTS = [['v3', 'merkle_mint_verified.so']];
export const NS = 'mintprog';
// the public build of github.com/merklebtc/merkle-mint
export const VERIFIED_FILE = 'merkle_mint_verified.so';
// the verification record for that build (otter verify program), as solana-verify export-pda-tx made it
export const VERIFY_RECORD = {
  program: 'verifycLy8mB96wd9wqq3WDXQwM4oU6r42Th37Db9fC',
  commit: '412b226700ec55c8898fcce57bbb83481dce1f3d',
  init: null,
  update: {"keys": [["PDA", false, true], ["AUTHORITY", true, true], ["PROGRAM", false, false], ["11111111111111111111111111111111", false, false]], "data": "28hYsJ4//X8FAAAAMC42LjEoAAAAaHR0cHM6Ly9naXRodWIuY29tL21lcmtsZWJ0Yy9tZXJrbGUtbWludCgAAAA0MTJiMjI2NzAwZWM1NWM4ODk4ZmNjZTU3YmJiODM0ODFkY2UxZjNkBgAAAA4AAAAtLWxpYnJhcnktbmFtZQsAAABtZXJrbGVfbWludAwAAAAtLWJhc2UtaW1hZ2UuAAAAc29sYW5hZm91bmRhdGlvbi9zb2xhbmEtdmVyaWZpYWJsZS1idWlsZDo0LjMuMAYAAAAtLWFyY2gCAAAAdjMZRqkcAAAAAA=="},
};
const CHUNK = 850;

function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; }
function u64(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }

// borsh for the program's Ix::Initialize
export function initData({ baseKeys, reserveOwner, minConf, height, header, periodStartTime }) {
  const keys = Buffer.concat(baseKeys.map((k) => Buffer.from(k, 'hex')));
  const hdr = Buffer.from(header, 'hex');
  return Buffer.concat([Buffer.from([0]), keys, Buffer.from(reserveOwner), u32(minConf), u32(height), u32(hdr.length), hdr, u32(periodStartTime)]);
}

export function createMintProgram({ storage, sol, web3, lightClient, vault, token, log = () => {} }) {
  const say = (m) => { try { log('[mint program] ' + m); } catch { /* never stops */ } };
  const LOADER = new web3.PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const files = VARIANTS.map(([v, f]) => { const b = readFileSync(path.join(HERE, '../../programs/merkle-mint', f)); return { v, so: b, sha: createHash('sha256').update(b).digest('hex') }; });
  const sha = files[0].sha;
  let busy = false;

  async function state() { return (await storage.kvGet(NS, 'state')) || {}; }
  async function save(s) { await storage.kvSet(NS, 'state', s); }

  async function step() {
    if (busy) return null;
    busy = true;
    try { return await run(); } catch (e) { say('stopped: ' + e.message); return null; } finally { busy = false; }
  }

  async function run() {
    const s = await state();
    if (s.initialized) return await upkeep(s);
    const conn = sol.connection;
    const me = new web3.PublicKey(sol.address());
    const program = await savedKeypair({ storage, web3, label: 'mint-program' });
    s.programId = program.publicKey.toBase58();
    await save(s);
    const u = (n) => u32(n);
    const [programData] = web3.PublicKey.findProgramAddressSync([program.publicKey.toBuffer()], LOADER);

    const progInfo = await conn.getAccountInfo(program.publicKey);
    if (!progInfo || !progInfo.executable) {
      const vi = Math.min(s.variant || 0, files.length - 1);
      const { v, so } = files[vi];
      const buffer = await savedKeypair({ storage, web3, label: vi === 0 ? 'mint-program-buffer' : 'mint-program-buffer:' + v });
      s.buffer = buffer.publicKey.toBase58(); s.sha256 = files[vi].sha; s.sbpf = v;
      await save(s);
      // 1. the upload buffer
      const bufLen = 37 + so.length;
      let bi = await conn.getAccountInfo(buffer.publicKey);
      if (bi && bi.data.length !== bufLen) {
        // a buffer left from an older build of a different size: close it, take its rent back, open a fresh one
        await sol.sendAndConfirm([new web3.TransactionInstruction({ programId: LOADER, keys: [
          { pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: me, isSigner: false, isWritable: true }, { pubkey: me, isSigner: true, isWritable: false }], data: u(5) })]);
        say(`closed an old ${v} buffer of a different size`);
        bi = null;
      }
      if (!bi) {
        const rent = await conn.getMinimumBalanceForRentExemption(bufLen);
        await sol.sendAndConfirm([
          web3.SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: buffer.publicKey, lamports: rent, space: bufLen, programId: LOADER }),
          new web3.TransactionInstruction({ programId: LOADER, keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: me, isSigner: false, isWritable: false }], data: u(0) }),
        ], [buffer]);
        say(`buffer ${buffer.publicKey.toBase58()} opened for SBPF ${v}`);
        bi = await conn.getAccountInfo(buffer.publicKey);
      }
      // 2. write the program in chunks, skipping what is already there
      let wrote = 0;
      for (let off = 0; off < so.length; off += CHUNK) {
        const part = so.subarray(off, off + CHUNK);
        const have = bi.data.subarray(37 + off, 37 + off + part.length);
        if (Buffer.compare(Buffer.from(have), part) === 0) continue;
        await sol.sendAndConfirm([new web3.TransactionInstruction({ programId: LOADER,
          keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: me, isSigner: true, isWritable: false }],
          data: Buffer.concat([u(1), u(off), u64(part.length), part]) })]);
        wrote++;
        if (wrote % 25 === 0) say(`uploaded ${Math.min(off + CHUNK, so.length)} of ${so.length} bytes`);
      }
      bi = await conn.getAccountInfo(buffer.publicKey);
      if (Buffer.compare(Buffer.from(bi.data.subarray(37)), so) !== 0) throw new Error('buffer does not match the program file');
      // 3. deploy, tried first as a simulation: a network that does not run this SBPF version moves on to the next build
      const maxLen = Math.ceil(so.length * 1.25);
      const progRent = await conn.getMinimumBalanceForRentExemption(36);
      const ixs = [
        web3.SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: program.publicKey, lamports: progRent, space: 36, programId: LOADER }),
        new web3.TransactionInstruction({ programId: LOADER, keys: [
          { pubkey: me, isSigner: true, isWritable: true },
          { pubkey: programData, isSigner: false, isWritable: true },
          { pubkey: program.publicKey, isSigner: false, isWritable: true },
          { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
          { pubkey: web3.SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
          { pubkey: web3.SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
          { pubkey: web3.SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: me, isSigner: true, isWritable: false },
        ], data: Buffer.concat([u(2), u64(maxLen)]) }),
      ];
      const msg = new web3.TransactionMessage({ payerKey: me, recentBlockhash: (await conn.getLatestBlockhash()).blockhash,
        instructions: [web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), ...ixs] }).compileToV0Message();
      const sim = (await conn.simulateTransaction(new web3.VersionedTransaction(msg), { sigVerify: false, replaceRecentBlockhash: true })).value;
      if (sim.err) {
        const logs = (sim.logs || []).join(' ');
        if (/sbpf_version/i.test(logs) && vi + 1 < files.length) {
          say(`the network does not run SBPF ${v}, trying ${files[vi + 1].v}`);
          // close this buffer and take its rent back
          await sol.sendAndConfirm([new web3.TransactionInstruction({ programId: LOADER, keys: [
            { pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: me, isSigner: false, isWritable: true }, { pubkey: me, isSigner: true, isWritable: false }], data: u(5) })]);
          s.variant = vi + 1; await save(s);
          return null;
        }
        throw new Error('deploy would fail: ' + JSON.stringify(sim.err) + ' ' + logs.slice(-300));
      }
      await sol.sendAndConfirm(ixs, [program], { units: 1_000_000 });
      say(`deployed ${program.publicKey.toBase58()} (SBPF ${v})`);
    }
    s.deployed = true; await save(s);

    // 4. initialize with the vault keys and a Bitcoin checkpoint
    const pid = program.publicKey;
    const [config] = web3.PublicKey.findProgramAddressSync([Buffer.from('config')], pid);
    if (!(await conn.getAccountInfo(config))) {
      const t = lightClient && lightClient.tip();
      if (!t) throw new Error('waiting for the Bitcoin light client');
      const height = t.height - 2;
      const cp = await lightClient.getHeader(height);
      const ps = await lightClient.getHeader(height - (height % 2016));
      if (!cp || !ps) throw new Error('checkpoint headers not available yet');
      const m = vault.multisigLive && vault.multisigLive() ? await vault.msigStatus() : null;
      const keys = (m && m.pubkeys) || null;
      if (!keys || keys.length !== 3) throw new Error('vault multisig keys not available');
      const mintAddr = typeof token.mint === 'function' ? token.mint() : null;
      if (!mintAddr) throw new Error('MBTC mint not known yet');
      const mintPk = new web3.PublicKey(mintAddr);
      const [chain] = web3.PublicKey.findProgramAddressSync([Buffer.from('chain')], pid);
      await sol.sendAndConfirm([
        new web3.TransactionInstruction({ programId: pid, keys: [
          { pubkey: me, isSigner: true, isWritable: true },
          { pubkey: config, isSigner: false, isWritable: true },
          { pubkey: chain, isSigner: false, isWritable: true },
          { pubkey: mintPk, isSigner: false, isWritable: false },
          { pubkey: web3.SystemProgram.programId, isSigner: false, isWritable: false },
        ], data: initData({ baseKeys: keys, reserveOwner: me.toBuffer(), minConf: 6, height, header: cp.hex, periodStartTime: ps.time }) }),
      ], [], { units: 600_000 });
      say(`initialized at Bitcoin height ${height}`);
      s.checkpoint = height;
    }
    s.initialized = true; await save(s);
    return s;
  }

  // the public build (github.com/merklebtc/merkle-mint, built in the standard verifiable image) and its
  // onchain verification record. Both run once: each checks the chain before acting.
  const VERIFIED = readFileSync(path.join(HERE, '../../programs/merkle-mint', VERIFIED_FILE));
  async function upkeep(s) {
    const conn = sol.connection;
    const me = new web3.PublicKey(sol.address());
    const pid = new web3.PublicKey(s.programId);
    const [programData] = web3.PublicKey.findProgramAddressSync([pid.toBuffer()], LOADER);
    const pd = await conn.getAccountInfo(programData);
    if (!pd) return s;
    const live = pd.data.subarray(45);
    const same = Buffer.compare(Buffer.from(live.subarray(0, VERIFIED.length)), VERIFIED) === 0 && live.subarray(VERIFIED.length).every((b) => b === 0);
    if (!same) {
      if (live.length < VERIFIED.length) {
        // the loader sizes program data to the last upload: make room first, at least 10 KB at a time (the checked form needs the upgrade authority)
        const more = Math.max(VERIFIED.length - live.length, 10_240);
        const checked = new web3.TransactionInstruction({ programId: LOADER, keys: [
          { pubkey: programData, isSigner: false, isWritable: true }, { pubkey: pid, isSigner: false, isWritable: true },
          { pubkey: me, isSigner: true, isWritable: false }, { pubkey: web3.SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: me, isSigner: true, isWritable: true },
        ], data: Buffer.concat([u32(9), u32(more)]) });
        const plain = new web3.TransactionInstruction({ programId: LOADER, keys: [
          { pubkey: programData, isSigner: false, isWritable: true }, { pubkey: pid, isSigner: false, isWritable: true },
          { pubkey: web3.SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: me, isSigner: true, isWritable: true },
        ], data: Buffer.concat([u32(6), u32(more)]) });
        try { await sol.sendAndConfirm([checked], [], { units: 200_000 }); } catch { await sol.sendAndConfirm([plain], [], { units: 200_000 }); }
        say(`program data extended by ${more} bytes`);
        return s;
      }
      const buffer = await savedKeypair({ storage, web3, label: 'mint-program-buffer:verified' });
      const bufLen = 37 + VERIFIED.length;
      let bi = await conn.getAccountInfo(buffer.publicKey);
      if (!bi) {
        await sol.sendAndConfirm([
          web3.SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: buffer.publicKey, lamports: await conn.getMinimumBalanceForRentExemption(bufLen), space: bufLen, programId: LOADER }),
          new web3.TransactionInstruction({ programId: LOADER, keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: me, isSigner: false, isWritable: false }], data: u32(0) }),
        ], [buffer]);
        say(`buffer ${buffer.publicKey.toBase58()} opened for the public build`);
        bi = await conn.getAccountInfo(buffer.publicKey);
      }
      let wrote = 0;
      for (let off = 0; off < VERIFIED.length; off += CHUNK) {
        const part = VERIFIED.subarray(off, off + CHUNK);
        if (Buffer.compare(Buffer.from(bi.data.subarray(37 + off, 37 + off + part.length)), part) === 0) continue;
        await sol.sendAndConfirm([new web3.TransactionInstruction({ programId: LOADER,
          keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: me, isSigner: true, isWritable: false }],
          data: Buffer.concat([u32(1), u32(off), u64(part.length), part]) })]);
        if (++wrote % 25 === 0) say(`uploaded ${Math.min(off + CHUNK, VERIFIED.length)} of ${VERIFIED.length} bytes`);
      }
      bi = await conn.getAccountInfo(buffer.publicKey);
      if (Buffer.compare(Buffer.from(bi.data.subarray(37)), VERIFIED) !== 0) throw new Error('buffer does not match the public build');
      await sol.sendAndConfirm([new web3.TransactionInstruction({ programId: LOADER, keys: [
        { pubkey: programData, isSigner: false, isWritable: true },
        { pubkey: pid, isSigner: false, isWritable: true },
        { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
        { pubkey: me, isSigner: false, isWritable: true },
        { pubkey: web3.SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: web3.SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: me, isSigner: true, isWritable: false },
      ], data: u32(3) })], [], { units: 1_000_000 });
      say('upgraded to the public build ' + createHash('sha256').update(VERIFIED).digest('hex'));
      return s;
    }
    // the verification record that ties this program to the public repo, written or brought up to the build's commit
    const [rec] = web3.PublicKey.findProgramAddressSync([Buffer.from('otter_verify'), me.toBuffer(), pid.toBuffer()], new web3.PublicKey(VERIFY_RECORD.program));
    const ri = await conn.getAccountInfo(rec);
    if (!ri || !Buffer.from(ri.data).includes(Buffer.from(VERIFY_RECORD.commit))) {
      const ix = ri ? VERIFY_RECORD.update : VERIFY_RECORD.init;
      if (!ix) { say('no verification record for this build'); return s; }
      await sol.sendAndConfirm([new web3.TransactionInstruction({ programId: new web3.PublicKey(VERIFY_RECORD.program),
        keys: ix.keys.map(([k, signer, writable]) => ({ pubkey: k === 'PDA' ? rec : k === 'AUTHORITY' ? me : k === 'PROGRAM' ? pid : new web3.PublicKey(k), isSigner: signer, isWritable: writable })),
        data: Buffer.from(ix.data, 'base64') })], [], { units: 100_000 });
      say((ri ? 'verification record updated ' : 'verification record written ') + rec.toBase58());
    }
    if (!s.public) { s.public = true; await save(s); }
    return s;
  }

  return { step, state, sha256: sha };
}
