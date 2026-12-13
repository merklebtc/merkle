(function () {
  var $ = function (id) { return document.getElementById(id); };
  var M = window.Merkle;
  var market = 'BTC', side = 'long', lev = 2;
  var data = { BTC: null, SOL: null, btcUsd: null, feeBps: 10, maxLeverage: 5 };
  var hist = { BTC: [], SOL: [] };
  var balSats = null;
  var chart = $('chart');
  var parse = function (s) { var v = Number(String(s || '').replace(/[$,]/g, '')); return v > 0 ? v : null; };
  data.BTC = parse(chart.dataset.btc); data.SOL = parse(chart.dataset.sol); data.btcUsd = parse(chart.dataset.btcusd) || data.BTC;
  if (data.BTC) hist.BTC.push(data.BTC); if (data.SOL) hist.SOL.push(data.SOL);

  var money = function (v) { v = Number(v); if (!(v > 0)) return ''; return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
  var usdAmt = function (v) { v = Number(v); if (!Number.isFinite(v)) return ''; return (v < 0 ? '−$' : '$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
  var satsTxt = function (v) { try { return BigInt(v).toLocaleString('en-US'); } catch (e) { return String(v == null ? '' : v); } };
  var A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function b58(bytes) {
    bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var zeros = 0; while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
    var n = 0n; for (var i = 0; i < bytes.length; i++) n = (n << 8n) | BigInt(bytes[i]);
    var s = ''; while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
    return '1'.repeat(zeros) + s;
  }
  function sigText(s) {
    if (typeof s === 'string') return s;
    if (s && s.signature) s = s.signature;
    if (s && s.data && Array.isArray(s.data)) s = s.data;
    return b58(s);
  }
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  function txToast(msg, sig) {
    M.toast(msg); var t = $('toast');
    if (t && sig) t.innerHTML = msg + ' <a style="color:#fff" href="https://solscan.io/tx/' + encodeURIComponent(sig) + '" target="_blank" rel="noopener">View on Solscan</a>';
  }

  // chart
  var cv = $('spark');
  function draw() {
    var pts = hist[market]; var r = window.devicePixelRatio || 1;
    var w = cv.clientWidth, h = cv.clientHeight; if (!w) return;
    cv.width = w * r; cv.height = h * r;
    var g = cv.getContext('2d'); g.setTransform(r, 0, 0, r, 0, 0); g.clearRect(0, 0, w, h);
    g.strokeStyle = '#E6E0D6'; g.lineWidth = 1;
    for (var k = 1; k < 4; k++) { var yy = Math.round(h * k / 4) + .5; g.beginPath(); g.moveTo(0, yy); g.lineTo(w, yy); g.stroke(); }
    if (!pts.length) return;
    var lo = Math.min.apply(null, pts), hi = Math.max.apply(null, pts);
    var pad = (hi - lo) * 0.18 || hi * 0.0008; lo -= pad; hi += pad;
    var n = Math.max(pts.length, 2);
    var X = function (i) { return pts.length === 1 ? w : (i / (n - 1)) * w; };
    var Y = function (v) { return h - 8 - ((v - lo) / (hi - lo)) * (h - 16); };
    var line = pts.length === 1 ? [[0, Y(pts[0])], [w, Y(pts[0])]] : pts.map(function (v, i) { return [X(i), Y(v)]; });
    var grad = g.createLinearGradient(0, 0, 0, h); grad.addColorStop(0, 'rgba(226,102,31,.20)'); grad.addColorStop(1, 'rgba(226,102,31,0)');
    g.beginPath(); g.moveTo(line[0][0], h); line.forEach(function (p) { g.lineTo(p[0], p[1]); }); g.lineTo(line[line.length - 1][0], h); g.closePath(); g.fillStyle = grad; g.fill();
    g.beginPath(); line.forEach(function (p, i) { if (i) g.lineTo(p[0], p[1]); else g.moveTo(p[0], p[1]); });
    g.strokeStyle = '#E2661F'; g.lineWidth = 2.2; g.lineJoin = 'round'; g.stroke();
    var last = line[line.length - 1]; g.fillStyle = '#E2661F'; g.beginPath(); g.arc(last[0] - 3, last[1], 3.5, 0, 7); g.fill();
  }
  function paint() {
    var p = data[market];
    $('px').textContent = money(p);
    var pts = hist[market], chg = $('chg');
    if (pts.length > 1 && pts[0] > 0) {
      var d = (pts[pts.length - 1] - pts[0]) / pts[0] * 100;
      chg.textContent = (d >= 0 ? '+' : '−') + Math.abs(d).toFixed(2) + '%'; chg.className = d >= 0 ? 'ok' : 'no';
    } else { chg.textContent = ''; }
    $('pxname').textContent = (market === 'BTC' ? 'BTC' : 'SOL') + ' perpetual, margin in sats';
    $('tabBTC').textContent = money(data.BTC); $('tabSOL').textContent = money(data.SOL);
    draw(); preview();
  }
  window.addEventListener('resize', draw);

  async function loadMarkets() {
    try {
      var r = await M.api('/api/perps/markets');
      (r.markets || []).forEach(function (m) {
        var v = Number(m.priceUsd); if (!(v > 0) || !hist[m.market]) return;
        data[m.market] = v; hist[m.market].push(v); if (hist[m.market].length > 120) hist[m.market].shift();
      });
      if (Number(r.btcUsd) > 0) data.btcUsd = Number(r.btcUsd);
      if (Number(r.maxLeverage) > 0) data.maxLeverage = Number(r.maxLeverage);
      if (r.minMarginSats) data.minMarginSats = r.minMarginSats;
      if (r.maxMarginSats) data.maxMarginSats = r.maxMarginSats;
      paint();
    } catch (e) { /* keep the last values */ }
  }

  // trade card
  var amt = $('amt'), go = $('go');
  function marginSats() { var s = String(amt.value).replace(/[,\s_]/g, ''); if (!/^\d+$/.test(s)) return null; s = s.replace(/^0+/, ''); return s || null; }
  function preview() {
    var m = marginSats(), entry = data[market], b = data.btcUsd || data.BTC;
    if (!m || !entry || !b) { $('prev').hidden = true; return; }
    var size = Number(m) / 1e8 * b * lev;
    var liq = side === 'long' ? entry * (1 - 0.9 / lev) : entry * (1 + 0.9 / lev);
    $('pvsize').textContent = usdAmt(size); $('pventry').textContent = money(entry); $('pvliq').textContent = money(liq);
    $('prev').hidden = false;
  }
  amt.addEventListener('input', preview);
  function showBal() { if (balSats === null) { $('bal').hidden = true; return; } $('balv').textContent = satsTxt(balSats) + ' sats'; $('bal').hidden = false; }
  async function loadBal() { if (!M.address) return; try { var b = await M.api('/api/balance/' + M.address); balSats = b.btcSats == null ? null : String(b.btcSats); showBal(); } catch (e) {} }
  function fill(p) {
    if (balSats === null) { M.connect().then(loadBal).catch(function () {}); return; }
    amt.value = (BigInt(balSats) * BigInt(p) / 100n).toString(); preview();
  }
  $('max').addEventListener('click', function () { fill(100); });
  $('quick').addEventListener('click', function (e) { var b = e.target.closest('button[data-p]'); if (b) fill(Number(b.dataset.p)); });
  $('side').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-s]'); if (!b) return;
    side = b.dataset.s; this.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
    go.textContent = side === 'long' ? 'Open long' : 'Open short'; go.className = 'btn wide ' + side; preview();
  });
  $('lev').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-l]'); if (!b) return;
    lev = Number(b.dataset.l); this.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); }); preview();
  });
  $('mk').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-m]'); if (!b) return;
    market = b.dataset.m; this.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); }); paint();
  });

  go.addEventListener('click', async function () {
    var m = marginSats(); if (!m) { M.toast('Enter your margin in sats'); return; }
    go.disabled = true;
    try {
      var user = M.address || await M.connect();
      if (balSats === null) await loadBal();
      if (balSats !== null && BigInt(balSats) < BigInt(m)) { M.toast('Not enough BTC in this wallet. Get BTC on Swap first'); return; }
      var r = await M.api('/api/perps/open', { user: user, market: market, side: side, marginSats: String(m), leverage: lev });
      var sig = String(await M.signAndSend(r.tx));
      var ok = false, last = null;
      for (var i = 0; i < 5 && !ok; i++) {
        try { await M.api('/api/perps/confirm', { id: r.id, signature: sig }); ok = true; } catch (e) { last = e; await sleep(2000); }
      }
      if (!ok && last) throw last;
      txToast((side === 'long' ? 'Long' : 'Short') + ' opened', sig);
      amt.value = ''; preview(); loadPositions(); setTimeout(loadBal, 2500);
    } catch (e) { if (e && e.message !== 'no wallet') M.toast(e.message || 'That could not be completed right now'); }
    finally { go.disabled = false; }
  });

  // positions
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var sideTxt = function (p) { return '<b>' + esc(p.market) + '</b> <span class="' + (p.side === 'long' ? 'up' : 'dn') + '">' + (p.side === 'long' ? 'Long' : 'Short') + ' ' + esc(p.leverage) + 'x</span>'; };
  function pnlCell(p) {
    var s = Number(p.pnlSats || 0), b = data.btcUsd || data.BTC;
    var cls = s > 0 ? 'up' : s < 0 ? 'dn' : '';
    var u = b ? '<small>' + usdAmt(s / 1e8 * b) + '</small>' : '';
    return '<span class="' + cls + '"><b>' + (s > 0 ? '+' : s < 0 ? '−' : '') + satsTxt(String(Math.abs(Math.trunc(s)))) + ' sats</b></span>' + u;
  }
  var RESULT = { closed: 'Closed', liquidated: 'Liquidated', refunded: 'Refunded' };
  var when = function (t) { if (!t) return ''; var d = new Date(t); return isNaN(d) ? '' : d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); };
  function render(list) {
    var live = list.filter(function (p) { return p.status === 'open' || p.status === 'pending'; });
    var done = list.filter(function (p) { return RESULT[p.status]; });
    $('prows').innerHTML = live.map(function (p) {
      var btn = p.status === 'open' ? '<button class="btn" type="button" data-close="' + esc(p.id) + '">Close</button>' : '<span class="note">Opening</span>';
      return '<tr><td>' + sideTxt(p) + '<small>' + satsTxt(p.marginSats) + ' sats margin</small></td><td>' + usdAmt(p.sizeUsd) + '</td><td>' + money(p.entryUsd) + '</td><td>' + money(p.markUsd) + '</td><td>' + money(p.liqUsd) + '</td><td>' + pnlCell(p) + '</td><td style="text-align:right">' + btn + '</td></tr>';
    }).join('');
    $('ptab').hidden = !live.length;
    $('pnone').hidden = !!(live.length || done.length);
    $('hrows').innerHTML = done.map(function (p) {
      var pay = p.payoutSats != null ? satsTxt(p.payoutSats) + ' sats' : '';
      if (pay && p.payoutSig) pay = '<a href="https://solscan.io/tx/' + encodeURIComponent(p.payoutSig) + '" target="_blank" rel="noopener">' + pay + '</a>';
      return '<tr><td>' + sideTxt(p) + '</td><td>' + usdAmt(p.sizeUsd) + '</td><td>' + money(p.entryUsd) + '</td><td>' + RESULT[p.status] + '</td><td>' + pay + '</td><td>' + esc(when(p.closedAt)) + '</td></tr>';
    }).join('');
    $('hist').hidden = !done.length;
  }
  async function loadPositions() {
    if (!M.address) return;
    try { var r = await M.api('/api/perps/positions/' + M.address); render(r.positions || []); } catch (e) {}
  }
  $('prows').addEventListener('click', async function (e) {
    var b = e.target.closest('button[data-close]'); if (!b) return;
    var id = b.dataset.close; b.disabled = true;
    try {
      var raw = await M.signMessage('merkle-perp-close:' + id);
      var r = await M.api('/api/perps/close', { id: id, signature: sigText(raw) });
      var paid = r.payoutSats != null ? 'Closed. Paid out ' + satsTxt(r.payoutSats) + ' sats' : 'Closed';
      txToast(paid, r.payoutSig || r.signature || null);
      loadPositions(); setTimeout(loadBal, 2500);
    } catch (e2) { if (e2 && e2.message !== 'no wallet') M.toast(e2.message || 'That could not be completed right now'); b.disabled = false; }
  });

  document.addEventListener('merkle:wallet', function () { loadBal(); loadPositions(); });
  paint(); loadMarkets(); loadBal(); loadPositions();
  setInterval(loadMarkets, 3000); setInterval(loadPositions, 5000); setInterval(loadBal, 20000);
})();
