// Minimal Esplora reader for the Ordinal flows: tx lookups, outspends, address coins, broadcast.
// Read paths try each endpoint in turn. Shapes are Esplora's own JSON.
export const DEFAULT_ENDPOINTS = {
  mainnet: ['https://mempool.space/api', 'https://blockstream.info/api'],
  testnet4: ['https://mempool.space/testnet4/api'],
  signet: ['https://mempool.space/signet/api'],
};
const ALREADY = /already (in|known)|txn-already|already in block ?chain|outputs already in utxo set/i;

export function createEsploraChain({ network = 'mainnet', endpoints, fetchImpl = globalThis.fetch, timeoutMs = 10000, log = () => {} } = {}) {
  const list = endpoints?.length ? endpoints : DEFAULT_ENDPOINTS[network];
  if (!list?.length) throw new Error('no Bitcoin endpoints for ' + network);
  let preferred = 0;
  async function req(path, { method = 'GET', body, type = 'json', notFoundNull = false } = {}) {
    let last;
    for (let k = 0; k < list.length; k++) {
      const idx = (preferred + k) % list.length;
      const base = list[idx].replace(/\/+$/, '');
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetchImpl(base + path, { method, body, signal: ctrl.signal, headers: body ? { 'content-type': 'text/plain' } : undefined });
        const text = await res.text();
        if (res.status === 404 && notFoundNull) { preferred = idx; return null; }
        if (method === 'POST' && res.status === 400 && ALREADY.test(text)) { preferred = idx; return { already: true }; }
        if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} ${text.slice(0, 200)}`), { status: res.status });
        preferred = idx;
        return type === 'json' ? JSON.parse(text) : text;
      } catch (e) {
        last = e;
        log(`bitcoin endpoint ${base} failed: ${e.message}`);
      } finally { clearTimeout(timer); }
    }
    throw new Error('all Bitcoin endpoints failed: ' + (last && last.message));
  }
  return {
    network,
    tx: (id) => req(`/tx/${id}`, { notFoundNull: true }),
    txHex: (id) => req(`/tx/${id}/hex`, { type: 'text', notFoundNull: true }),
    outspend: (id, vout) => req(`/tx/${id}/outspend/${vout}`),
    utxos: (address) => req(`/address/${address}/utxo`),
    feeEstimates: () => req('/fee-estimates'),
    tipHeight: async () => Number(await req('/blocks/tip/height', { type: 'text' })),
    async broadcast(hex, txid) {
      const r = await req('/tx', { method: 'POST', body: hex, type: 'text' });
      if (r && r.already) return txid;
      return String(r || '').trim() || txid;
    },
  };
}
