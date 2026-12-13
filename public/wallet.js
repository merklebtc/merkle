// Wallet helper shared by every app page. Phantom, Solflare and Backpack all expose the same
// window.solana style provider. The server builds every transaction; the wallet only signs and sends.
(function () {
  const W = window.solanaWeb3;
  const state = { provider: null, address: null };
  const btn = () => document.getElementById('connect');
  const short = (a) => a.slice(0, 4) + '…' + a.slice(-4);

  function provider() {
    return window.phantom?.solana || window.solflare || window.backpack || window.solana || null;
  }
  function paint() {
    const b = btn(); if (!b) return;
    b.textContent = state.address ? short(state.address) : 'Connect';
  }
  async function connect() {
    const p = provider();
    if (!p) { toast('Install a Solana wallet such as Phantom to continue'); throw new Error('no wallet'); }
    const r = await p.connect();
    state.provider = p;
    state.address = (r?.publicKey || p.publicKey).toString();
    paint();
    document.dispatchEvent(new CustomEvent('merkle:wallet', { detail: state.address }));
    return state.address;
  }
  // base64 transaction from the server -> signed and sent by the wallet -> signature
  async function signAndSend(b64) {
    if (!state.address) await connect();
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    let tx;
    try { tx = W.VersionedTransaction.deserialize(bytes); } catch { tx = W.Transaction.from(bytes); }
    const r = await state.provider.signAndSendTransaction(tx);
    return r.signature || r;
  }
  // utf8 message -> signature bytes (for claiming an Ordinal)
  async function signMessage(text) {
    if (!state.address) await connect();
    const r = await state.provider.signMessage(new TextEncoder().encode(text), 'utf8');
    return r.signature || r;
  }
  async function api(path, body) {
    const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'That could not be completed right now');
    return j;
  }
  let tt = null;
  function toast(msg) {
    const t = document.getElementById('toast'); if (!t) return;
    t.textContent = msg; t.hidden = false; clearTimeout(tt); tt = setTimeout(() => { t.hidden = true; }, 4200);
  }
  document.addEventListener('click', (e) => {
    const c = e.target.closest('[data-copy]');
    if (c) { navigator.clipboard?.writeText(c.dataset.copy); toast('Copied'); }
  });
  document.addEventListener('DOMContentLoaded', () => {
    const b = btn(); if (b) b.addEventListener('click', () => connect().catch(() => {}));
    const p = provider();
    if (p && p.connect) p.connect({ onlyIfTrusted: true }).then((r) => { state.provider = p; state.address = (r?.publicKey || p.publicKey).toString(); paint(); document.dispatchEvent(new CustomEvent('merkle:wallet', { detail: state.address })); }).catch(() => {});
  });
  window.Merkle = { connect, signAndSend, signMessage, api, toast, get address() { return state.address; } };
})();
