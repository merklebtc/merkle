// On chain name, ticker and logo for the BTC token (Metaplex token metadata), so wallets and explorers
// show it by name instead of as an unknown token. Created once by the mint authority (the app wallet).
// The instruction is built by hand (CreateMetadataAccountV3) so no Metaplex package is needed.
import { PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, TransactionInstruction } from '@solana/web3.js';

export const METAPLEX = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
export const BTC_TOKEN_INFO = { name: 'Merkle BTC', symbol: 'MBTC', description: 'Native Bitcoin on Solana. Every unit is one sat held in the Merkle vault on Bitcoin, verified by the Merkle light client.' };

export function metadataPda(mint) {
  return PublicKey.findProgramAddressSync([Buffer.from('metadata'), METAPLEX.toBuffer(), new PublicKey(mint).toBuffer()], METAPLEX)[0];
}

const str = (s) => { const b = Buffer.from(s, 'utf8'); const l = Buffer.alloc(4); l.writeUInt32LE(b.length); return Buffer.concat([l, b]); };

export function createMetadataIx({ mint, authority, payer = authority, uri, name = BTC_TOKEN_INFO.name, symbol = BTC_TOKEN_INFO.symbol }) {
  const fee = Buffer.alloc(2); // seller fee 0
  const data = Buffer.concat([
    Buffer.from([33]),                       // CreateMetadataAccountV3
    str(name), str(symbol), str(uri), fee,
    Buffer.from([0, 0, 0]),                  // creators, collection, uses: none
    Buffer.from([1]),                        // is mutable, so the logo can be updated later
    Buffer.from([0]),                        // collection details: none
  ]);
  const m = new PublicKey(mint), a = new PublicKey(authority), p = new PublicKey(payer);
  return new TransactionInstruction({
    programId: METAPLEX,
    keys: [
      { pubkey: metadataPda(m), isSigner: false, isWritable: true },
      { pubkey: m, isSigner: false, isWritable: false },
      { pubkey: a, isSigner: true, isWritable: false },
      { pubkey: p, isSigner: true, isWritable: true },
      { pubkey: a, isSigner: true, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data,
  });
}

// Reads name and symbol back from a metadata account, or null when there is none.
export function readMetadata(data) {
  if (!data) return null;
  const b = Buffer.from(data);
  let o = 1 + 32 + 32;
  const rd = () => { const l = b.readUInt32LE(o); o += 4; const s = b.subarray(o, o + l).toString('utf8').replace(/\0/g, '').trim(); o += l; return s; };
  return { name: rd(), symbol: rd(), uri: rd() };
}
