// The Ordinal's visible body: a small SVG card per coin. Deterministic: same coin, same bytes.
// The mark is a 4 by 4 grid of quarter circles, half circles, discs and squares, picked, turned and
// coloured by the mint's bytes, on a warm light ground.
import bs58 from 'bs58';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function mintBytes(mint) {
  if (mint instanceof Uint8Array) return mint;
  try {
    const b = bs58.decode(String(mint));
    if (b.length === 32) return b;
  } catch { /* fall through */ }
  throw new Error('card: mint must be a 32 byte base58 key');
}

function shorten(s, max) {
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : s;
}

// quarter circles (q0..q3, centre at each corner) and half circles (h0..h3, flat side on each edge)
const DEFS = '<defs><path id="q0" d="M0 0H60A60 60 0 0 1 0 60Z"/><path id="q1" d="M60 0V60A60 60 0 0 1 0 0Z"/><path id="q2" d="M60 60H0A60 60 0 0 1 60 0Z"/><path id="q3" d="M0 60V0A60 60 0 0 1 60 60Z"/>' +
  '<path id="h0" d="M0 0H60A30 30 0 0 1 0 0Z"/><path id="h1" d="M60 0V60A30 30 0 0 1 60 0Z"/><path id="h2" d="M60 60H0A30 30 0 0 1 60 60Z"/><path id="h3" d="M0 60V0A30 30 0 0 1 0 60Z"/>' +
  '<circle id="c" cx="30" cy="30" r="22"/><path id="s" d="M6 6H54V54H6Z"/></defs>';

/** renderCard({ name, symbol, mint, seq }) -> SVG string */
export function renderCard({ name, symbol, mint, seq }) {
  const b = mintBytes(mint);
  const m58 = typeof mint === 'string' ? mint : bs58.encode(b);
  const hue = ((b[20] << 8) | b[21]) % 360;
  const tiles = [];
  for (let i = 0; i < 16; i++) {
    const v = b[i];
    const shape = 'qhcs'[v & 3];
    const fill = 'aabbk'[(v >> 2) % 5];
    const rot = (b[16 + (i >> 2)] >> ((i & 3) * 2)) & 3;
    tiles.push(`<use href="#${shape}${shape === 'q' || shape === 'h' ? rot : ''}" class="${fill}" x="${80 + (i & 3) * 60}" y="${50 + (i >> 2) * 60}"/>`);
  }
  const nm = shorten(name, 28);
  const len = Array.from(nm).length;
  const size = len <= 14 ? 30 : len <= 20 ? 24 : 19;
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 500" width="400" height="500">' +
    `<style>.a{fill:hsl(${hue} 56% 48%)}.b{fill:hsl(${(hue + 38) % 360} 68% 70%)}.k{fill:#17171b}text{font-family:Inter,ui-sans-serif,system-ui,sans-serif;fill:#17171b}.m{fill:#77726a;font-size:13px}</style>` +
    DEFS +
    '<rect width="400" height="500" fill="#f4f1ea"/>' +
    '<rect x="80" y="50" width="240" height="240" fill="#ebe6db"/>' +
    tiles.join('') +
    `<text x="80" y="352" font-size="${size}" font-weight="600">${esc(nm)}</text>` +
    `<text x="80" y="382" font-size="16" class="m">$${esc(shorten(symbol, 16))}</text>` +
    '<path d="M80 420H320" stroke="#d8d2c6"/>' +
    `<text x="80" y="450" class="m">No. ${Number(seq) || 0}</text>` +
    `<text x="320" y="450" class="m" text-anchor="end">${esc(m58.slice(0, 4))}…${esc(m58.slice(-4))}</text>` +
    '</svg>'
  );
}

/** the genesis Ordinal's card: the root of every launch record */
export function renderGenesisCard({ rootKeyHex }) {
  const k = String(rootKeyHex);
  const cells = [];
  for (let i = 0; i < 16; i++) {
    const v = parseInt(k.slice(i * 2, i * 2 + 2), 16);
    const x = 80 + (i & 3) * 60, y = 50 + (i >> 2) * 60;
    cells.push(`<use href="#${v & 1 ? 'q' + ((v >> 1) & 3) : 'c'}" class="k" x="${x}" y="${y}"/>`);
  }
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 500" width="400" height="500">' +
    '<style>.k{fill:#17171b}text{font-family:Inter,ui-sans-serif,system-ui,sans-serif;fill:#17171b}.m{fill:#77726a;font-size:13px}</style>' +
    DEFS +
    '<rect width="400" height="500" fill="#f4f1ea"/>' + cells.join('') +
    '<text x="80" y="352" font-size="30" font-weight="600">Genesis</text>' +
    '<text x="80" y="382" font-size="16" class="m">Root key for every launch</text>' +
    '<path d="M80 420H320" stroke="#d8d2c6"/>' +
    '<text x="80" y="450" class="m">No. 0</text>' +
    `<text x="320" y="450" class="m" text-anchor="end">${k.slice(0, 4)}…${k.slice(-4)}</text>` +
    '</svg>'
  );
}
