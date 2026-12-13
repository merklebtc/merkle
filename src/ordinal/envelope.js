// Ordinals envelope with a metadata field (tag 5). The body is the SVG card; the signed record travels
// as metadata: one CBOR byte string, split across pushes of at most 520 bytes, each preceded by tag 5
// (ord concatenates repeated tag 5 values before decoding them).
//   <xonly> OP_CHECKSIG OP_FALSE OP_IF "ord" 01 <content type> [05 <cbor chunk>]... OP_0 <body chunks>... OP_ENDIF
// (the same layout ord itself writes)
import { RawTx } from '@scure/btc-signer';
import { fromHex } from '../btc/taproot.js';

const te = new TextEncoder();
const td = new TextDecoder();
export const CONTENT_TYPE = 'image/svg+xml';
export const TAG_CONTENT_TYPE = 1;
export const TAG_METADATA = 5;

const concat = (...a) => {
  const out = new Uint8Array(a.reduce((s, x) => s + x.length, 0));
  let o = 0;
  for (const x of a) { out.set(x, o); o += x.length; }
  return out;
};
export function push(data) {
  const L = data.length;
  if (L === 0) return new Uint8Array([0x00]);
  if (L <= 75) return concat(new Uint8Array([L]), data);
  if (L <= 255) return concat(new Uint8Array([0x4c, L]), data);
  if (L <= 520) return concat(new Uint8Array([0x4d, L & 0xff, L >> 8]), data);
  throw new Error('push too large');
}

// ---- CBOR byte string (major type 2) ----
export function cborBytes(b) {
  const L = b.length;
  let h;
  if (L < 24) h = [0x40 | L];
  else if (L < 0x100) h = [0x58, L];
  else if (L < 0x10000) h = [0x59, L >> 8, L & 0xff];
  else if (L < 0x100000000) h = [0x5a, (L >>> 24) & 0xff, (L >> 16) & 0xff, (L >> 8) & 0xff, L & 0xff];
  else throw new Error('metadata too large');
  return concat(new Uint8Array(h), b);
}
export function cborBytesDecode(c) {
  if (!c || c.length === 0) return null;
  const ib = c[0];
  if (ib >> 5 !== 2) return null;
  const ai = ib & 31;
  let len, off;
  if (ai < 24) { len = ai; off = 1; }
  else if (ai === 24) { len = c[1]; off = 2; }
  else if (ai === 25) { len = (c[1] << 8) | c[2]; off = 3; }
  else if (ai === 26) { len = ((c[1] << 24) >>> 0) + (c[2] << 16) + (c[3] << 8) + c[4]; off = 5; }
  else return null;
  if (off + len !== c.length) return null;
  return c.subarray(off, off + len);
}

/** the envelope tapscript */
export function envelopeScript(xonly, { contentType = CONTENT_TYPE, body, metadata }) {
  const parts = [push(xonly), new Uint8Array([0xac, 0x00, 0x63]), push(te.encode('ord')), push(new Uint8Array([TAG_CONTENT_TYPE])), push(te.encode(contentType))];
  if (metadata && metadata.length) {
    const cbor = cborBytes(metadata);
    for (let i = 0; i < cbor.length; i += 520) parts.push(push(new Uint8Array([TAG_METADATA])), push(cbor.subarray(i, i + 520)));
  }
  parts.push(new Uint8Array([0x00]));
  for (let i = 0; i < body.length; i += 520) parts.push(push(body.subarray(i, i + 520)));
  parts.push(new Uint8Array([0x68]));
  return concat(...parts);
}

function parseScript(s) {
  const ops = [];
  let i = 0;
  while (i < s.length) {
    const op = s[i++];
    let L = -1;
    if (op >= 1 && op <= 75) L = op;
    else if (op === 0x4c) { L = s[i]; i += 1; }
    else if (op === 0x4d) { L = s[i] | (s[i + 1] << 8); i += 2; }
    else if (op === 0x4e) { L = (s[i] | (s[i + 1] << 8) | (s[i + 2] << 16) | (s[i + 3] << 24)) >>> 0; i += 4; }
    if (L >= 0) { if (i + L > s.length) return null; ops.push({ data: s.subarray(i, i + L) }); i += L; }
    else if (op === 0x00) ops.push({ data: new Uint8Array(0) });
    else if (op >= 0x51 && op <= 0x60) ops.push({ op, num: op - 0x50 });
    else ops.push({ op });
  }
  return ops;
}

/** first envelope in a tapscript -> { contentType, body, metadata (CBOR payload bytes or null), metadataCbor } | null */
export function parseEnvelope(script) {
  const ops = parseScript(script);
  if (!ops) return null;
  for (let i = 0; i + 2 < ops.length; i++) {
    const a = ops[i], b = ops[i + 1], c = ops[i + 2];
    if (!(a.data && a.data.length === 0 && b.op === 0x63 && c.data && td.decode(c.data) === 'ord')) continue;
    let j = i + 3;
    let contentType = null;
    const meta = [];
    const chunks = [];
    let inBody = false;
    let closed = false;
    while (j < ops.length) {
      const o = ops[j];
      if (o.op === 0x68) { closed = true; break; }
      if (inBody) { if (!o.data) break; chunks.push(o.data); j++; continue; }
      let tag;
      if (o.data) tag = o.data.length === 0 ? 0 : o.data.length === 1 ? o.data[0] : -1;
      else if (o.num != null) tag = o.num;
      else break;
      if (tag === 0) { inBody = true; j++; continue; }
      const v = ops[j + 1];
      if (!v || !v.data) break;
      if (tag === TAG_CONTENT_TYPE && contentType === null) contentType = td.decode(v.data);
      if (tag === TAG_METADATA) meta.push(v.data);
      j += 2;
    }
    if (!closed) continue;
    const metadataCbor = meta.length ? concat(...meta) : null;
    return {
      contentType,
      body: chunks.length ? concat(...chunks) : new Uint8Array(0),
      metadataCbor,
      metadata: metadataCbor ? cborBytesDecode(metadataCbor) : null,
    };
  }
  return null;
}

/** raw tx hex | raw tx bytes | one witness array (hex strings or bytes) -> envelope + inputIndex | null */
export function decodeEnvelope(input) {
  let witnesses;
  try {
    if (Array.isArray(input)) witnesses = [input];
    else witnesses = RawTx.decode(typeof input === 'string' ? fromHex(input.trim()) : input).witnesses || [];
  } catch { return null; }
  for (let k = 0; k < witnesses.length; k++) {
    let w = (witnesses[k] || []).map((x) => (typeof x === 'string' ? fromHex(x) : x));
    if (w.length >= 2 && w[w.length - 1].length > 0 && w[w.length - 1][0] === 0x50) w = w.slice(0, -1); // annex
    if (w.length < 2) continue;
    const res = parseEnvelope(w[w.length - 2]);
    if (res) return { ...res, inputIndex: k };
  }
  return null;
}
