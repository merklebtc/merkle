// The $MERKLE coin: its contract address once launched, its live ticker, and the token image and details.
//   state  kv namespace "launch", key "state": { activeCa, topupsPaused }
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Connection, PublicKey } from '@solana/web3.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'public');
const NS = 'launch';
const METAPLEX = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNTGKPFXCWuBvf9Ss623VQ5DA');
const LIVE_CACHE_MS = 30_000;

export const COIN = {
  name: 'Merkle',
  symbol: 'MERKLE',
  description: 'The quantum proof Bitcoin liquidity layer for Solana.',
  imageFile: 'token.png',
  siteUrl: 'https://merklebtc.fun',
  xUrl: 'https://x.com/merklebtc',
};

// Reads the symbol out of the Metaplex metadata account (key, update authority, mint, name, symbol).
export function metadataSymbol(data) {
  const b = Buffer.from(data);
  let o = 1 + 32 + 32;
  const nameLen = b.readUInt32LE(o); o += 4 + nameLen;
  const symLen = b.readUInt32LE(o); o += 4;
  return b.subarray(o, o + symLen).toString('utf8').replace(/\0/g, '').trim();
}

export function tokenMeta(imageUrl, siteUrl = COIN.siteUrl) {
  const links = {};
  if (COIN.xUrl) links.twitter = COIN.xUrl;
  if (siteUrl) links.website = siteUrl;
  return { name: COIN.name, symbol: COIN.symbol, description: COIN.description, ...(siteUrl ? { createdOn: siteUrl } : {}), image: imageUrl, ...links, extensions: links };
}

export function createCoin({ config = {}, storage, now = Date.now, connection } = {}) {
  let conn = connection || null;
  const getConn = () => (conn ||= new Connection(config.solanaRpcUrl || 'https://api.mainnet-beta.solana.com', 'confirmed'));
  const state = async () => (await storage.kvGet(NS, 'state')) || {};
  async function activeCa() { return config.tokenCa || (await state()).activeCa || null; }
  async function topupsPaused() { return Boolean((await state()).topupsPaused); }

  let live = { at: 0, ca: null, value: null };
  async function liveCoin() {
    const ca = await activeCa();
    if (!ca) return null;
    if (live.ca === ca && now() - live.at < LIVE_CACHE_MS) return live.value;
    let value = null;
    try {
      const mint = new PublicKey(ca);
      const md = PublicKey.findProgramAddressSync([Buffer.from('metadata'), METAPLEX.toBuffer(), mint.toBuffer()], METAPLEX)[0];
      const [mi, mdi] = await Promise.all([getConn().getAccountInfo(mint), getConn().getAccountInfo(md)]);
      if (mi && mi.owner.equals(TOKEN_PROGRAM) && mdi) {
        const ticker = metadataSymbol(mdi.data);
        if (ticker) value = { ca, ticker };
      }
    } catch { value = null; }
    live = { at: now(), ca, value };
    return value;
  }

  const send = (res, code, type, body) => {
    res.statusCode = code;
    res.setHeader('content-type', type);
    res.setHeader('cache-control', 'no-store');
    res.end(body);
  };
  // /token.png and /token.json; everything else goes on to the site
  async function router(req, res, next) {
    const url = String(req.originalUrl || req.url || '/').split('?')[0];
    if (req.method === 'GET' && url === '/token.png') return send(res, 200, 'image/png', fs.readFileSync(path.join(PUBLIC, COIN.imageFile)));
    if (req.method === 'GET' && url === '/token.json') {
      const base = 'https://' + req.headers.host;
      return send(res, 200, 'application/json', JSON.stringify(tokenMeta(base + '/token.png', COIN.siteUrl || base)));
    }
    return next();
  }

  return { router, init: async () => {}, activeCa, topupsPaused, liveCoin, coin: COIN };
}
