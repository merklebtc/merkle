// /mine: checks each round's Bitcoin data in the browser, builds the seal and runs the miner workers.
const $ = (id) => document.getElementById(id);
const W = window.Merkle;
const enc = new TextEncoder();
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
const rev = (b) => Uint8Array.from(b).reverse();
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const sha = async (b) => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
const dsha = async (b) => sha(await sha(b));
const fmt = (n) => Number(n).toLocaleString('en-US');
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(s) {
  let n = 0n; for (const c of s) { const i = B58.indexOf(c); if (i < 0) throw new Error('bad'); n = n * 58n + BigInt(i); }
  const out = []; while (n > 0n) { out.push(Number(n & 255n)); n >>= 8n; }
  for (const c of s) { if (c !== '1') break; out.push(0); }
  return Uint8Array.from(out.reverse());
}
const target = (bits) => { const e = bits >>> 24, m = BigInt(bits & 0x7fffff); return e <= 3 ? m >> BigInt(8 * (3 - e)) : m << BigInt(8 * (e - 3)); };
const POW_LIMIT = (1n << 224n) - 1n;

// ---- check a job exactly as the layer does, then build the seal ----
async function checkJob(job) {
  let prev = null, tip = null;
  for (const h of job.headers) {
    const b = unhex(h);
    const hash = rev(await dsha(b));
    const bits = new DataView(b.buffer).getUint32(72, true);
    const t = target(bits);
    if (t <= 0n || t > POW_LIMIT || BigInt('0x' + hex(hash)) > t) return { ok: false, step: 1 };
    if (prev && hex(rev(b.slice(4, 36))) !== prev) return { ok: false, step: 1 };
    prev = tip = hex(hash);
  }
  mark('ck1', true, `${job.headers.length} Bitcoin headers checked, proof of work and links`);
  let root = '00'.repeat(32);
  if (job.proof) {
    const hb = unhex(job.proof.headerHex);
    const pbits = new DataView(hb.buffer).getUint32(72, true);
    if (BigInt('0x' + hex(rev(await dsha(hb)))) > target(pbits)) return { ok: false, step: 2 };
    const mr = hex(rev(hb.slice(36, 68)));
    let node = rev(unhex(job.proof.txid)), idx = job.proof.pos;
    for (const s of job.proof.siblings) { const sib = rev(unhex(s)); node = await dsha(idx & 1 ? cat(sib, node) : cat(node, sib)); idx >>>= 1; }
    if (hex(rev(node)) !== mr) return { ok: false, step: 2 };
    root = mr;
    mark('ck2', true, 'Vault deposit proof checked against its Bitcoin block');
  } else mark('ck2', true, 'No vault deposit to prove this round');
  const h4 = new Uint8Array(4); new DataView(h4.buffer).setUint32(0, job.height, true);
  const seal = await sha(cat(enc.encode('merkle-mine-v1'), h4, rev(unhex(tip)), rev(unhex(root))));
  mark('ck3', true, 'Round seal built from what your browser verified');
  return { ok: true, seal };
}
function mark(id, ok, text) { const el = $(id); el.className = ok ? 'ok' : 'no'; el.textContent = text; }

// ---- the miner ----
const cores = Math.max(1, Math.min(16, navigator.hardwareConcurrency || 4));
const sel = $('mnth');
for (let i = 1; i <= cores; i++) sel.insertAdjacentHTML('beforeend', `<option value="${i}" ${i === Math.max(1, cores - 1) ? 'selected' : ''}>${i} ${i === 1 ? 'thread' : 'threads'}</option>`);
let workers = [], job = null, seal = null, wallet = '', bits = 20, minBits = 20, maxBits = 52, rates = [], running = false, shares = 0, flash = 0;

function say(t) { $('mnmsg').textContent = t || ''; }
function stopAll() { for (const w of workers) w.terminate(); workers = []; }

async function loadJob() {
  const r = await fetch('/api/mine/job', { cache: 'no-store' });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Mining starts with the next Bitcoin block');
  const j = await r.json();
  const c = await checkJob(j);
  if (!c.ok) { mark(c.step === 1 ? 'ck1' : 'ck2', false, 'This block did not check out, waiting for the next one'); throw new Error('This block did not check out'); }
  job = j; seal = c.seal; minBits = j.minBits; maxBits = j.maxBits;
  if (bits < minBits) bits = minBits;
}

function startWorkers() {
  stopAll();
  const block = cat(seal, b58(wallet));
  const n = Number(sel.value) || 1;
  rates = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const w = new Worker('/pages/mine-worker.js', { type: 'module' });
    w.onmessage = (ev) => onWorker(i, ev.data);
    w.postMessage({ type: 'start', block: block.buffer.slice(0), bits, height: job.height, hi: (Math.random() * 4294967295) >>> 0 });
    workers.push(w);
  }
}

async function onWorker(i, m) {
  if (m.type === 'rate') { rates[i] = (m.hashes * 1000) / m.ms; return; }
  if (m.type !== 'share' || !job || m.height !== job.height) return;
  const r = await fetch('/api/mine/share', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user: wallet, height: m.height, nonce: m.nonce, bits: Math.min(m.bits, maxBits) }) });
  if (r.status === 409) return newRound();
  const j = await r.json().catch(() => ({}));
  if (r.ok) { shares += 1; flash = 1; $('ys').textContent = fmt(shares); }
  else if (r.status !== 429) say(j.error || '');
}

async function newRound() {
  if (!running) return;
  try { await loadJob(); shares = 0; $('ys').textContent = '0'; startWorkers(); say(`Mining Bitcoin block ${fmt(job.height)}`); }
  catch (e) { say(e.message); setTimeout(newRound, 20_000); }
}

// pick a difficulty that sends a share about every 20 seconds
setInterval(() => {
  const rate = rates.reduce((a, b) => a + b, 0);
  $('mnrate').textContent = fmt(Math.round(rate));
  if (!running || !rate) return;
  const want = Math.max(minBits, Math.min(maxBits, Math.floor(Math.log2(rate * 15))));
  if (Math.abs(want - bits) >= 2 || (want < bits && want === minBits)) { bits = want; startWorkers(); }
}, 5000);

// watch for the next Bitcoin block
setInterval(async () => {
  if (!running || !job) return;
  try { const r = await fetch('/api/mine/job', { cache: 'no-store' }); if (r.ok) { const j = await r.json(); if (j.height !== job.height) newRound(); } } catch { /* next time */ }
}, 20_000);

async function refreshYou() {
  const w = wallet || ($('mnw').value || '').trim();
  try {
    const r = await (await fetch('/api/mine/round' + (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(w) ? '?wallet=' + w : ''), { cache: 'no-store' })).json();
    if (r.you) { $('yp').textContent = r.you.share + '%'; $('ye').textContent = fmt(r.you.earnedSats); $('yo').textContent = fmt(r.you.owedSats); }
    if ($('mnm') && r.miners) $('mnm').textContent = fmt(r.miners);
    if ($('mnh') && r.height) $('mnh').textContent = fmt(r.height);
    if ($('mnpool') && r.poolSats) $('mnpool').textContent = fmt(r.poolSats);
  } catch { /* next time */ }
}
setInterval(refreshYou, 10_000);

const input = $('mnw');
if (W && W.address) input.value = W.address;
document.addEventListener('merkle:wallet', (e) => { if (!input.value) input.value = e.detail; });

$('mngo').addEventListener('click', async () => {
  const b = $('mngo');
  if (running) { running = false; stopAll(); rates = []; b.textContent = 'Start mining'; say('Stopped'); return; }
  wallet = (input.value || '').trim();
  try { if (b58(wallet).length !== 32) throw 0; } catch { say('Enter the Solana wallet that gets paid'); return; }
  running = true; b.textContent = 'Stop mining'; input.disabled = true;
  await newRound();
  refreshYou();
});
sel.addEventListener('change', () => { if (running) startWorkers(); });

// ---- the picture: a Merkle tree of hashes that lights up with each share ----
const cv = $('mncv'), x = cv.getContext('2d');
let seed = 7; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const nodes = [];
(function layoutTree() {
  const cx = cv.width / 2, base = cv.height - 110, top = 70, L = 5;
  for (let l = 0; l <= L; l++) { const n = 2 ** l, w = (cv.width - 80) * (0.12 + 0.88 * l / L); for (let k = 0; k < n; k++) nodes.push({ l, k, x: n === 1 ? cx : cx + (k / (n - 1) - 0.5) * w, y: base - (l / L) * (base - top), heat: 0 }); }
})();
const at = (l, k) => nodes.find((n) => n.l === l && n.k === k);
function draw() {
  x.clearRect(0, 0, cv.width, cv.height);
  seed = 7;
  const run = running && rates.some((r) => r > 0);
  for (const n of nodes) if (n.l > 0) {
    const p = at(n.l - 1, n.k >> 1), hot = Math.max(n.heat, p.heat);
    const steps = Math.hypot(n.x - p.x, n.y - p.y) * 0.8;
    for (let i = 0; i < steps; i++) { const t = rnd(); x.fillStyle = hot > 0.05 ? `rgba(226,102,31,${0.25 + hot * 0.6})` : 'rgba(23,23,27,0.42)'; x.fillRect(p.x + (n.x - p.x) * t + (rnd() - 0.5) * 3, p.y + (n.y - p.y) * t + (rnd() - 0.5) * 3, 1.6, 1.6); }
  }
  for (const n of nodes) {
    const r = n.l === 5 ? 7 : 10;
    for (let i = 0; i < r * r * 0.7; i++) { const a = rnd() * 6.283, d = Math.sqrt(rnd()) * r; x.fillStyle = n.heat > 0.05 ? `rgba(226,102,31,${0.4 + n.heat * 0.5})` : 'rgba(23,23,27,0.6)'; x.fillRect(n.x + Math.cos(a) * d, n.y + Math.sin(a) * d, 1.7, 1.7); }
    n.heat *= 0.94;
  }
  // the block at the root
  const cx = cv.width / 2, cy = cv.height - 55;
  for (let i = 0; i < 1600; i++) { const a = rnd() * 6.283, d = Math.sqrt(rnd()) * 42; x.fillStyle = `rgba(226,102,31,${0.5 + rnd() * 0.4})`; x.fillRect(cx + Math.cos(a) * d, cy + Math.sin(a) * d, 1.5, 1.5); }
  x.fillStyle = '#F3EFE7'; x.font = '800 44px Inter, sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText('₿', cx, cy + 2);
  // a running miner keeps lighting leaves; a share lights a whole path down to the block
  if (run && Math.random() < 0.5) { const leaf = at(5, (Math.random() * 32) | 0); leaf.heat = Math.max(0.35, leaf.heat); }
  if (flash) { let k = (Math.random() * 32) | 0; for (let l = 5; l >= 0; l--) { at(l, k).heat = 1; k >>= 1; } flash = 0; }
  setTimeout(() => requestAnimationFrame(draw), 60); // light on the CPU the miner is using
}
document.fonts && document.fonts.load ? document.fonts.load('800 44px Inter').then(draw, draw) : draw();
refreshYou();
