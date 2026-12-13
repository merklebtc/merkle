(function () {
  var art = document.getElementById('cnart');
  if (art) {
    var x = art.getContext('2d'), W = art.width, H = art.height, g = Math.max(0, Math.min(100, Number(art.dataset.g) || 0)) / 100;
    var seed = 11; function r() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
    function dot(cx, cy, rad, n, col) { for (var i = 0; i < n; i++) { var a = r() * 7, d = Math.sqrt(r()) * rad; x.fillStyle = col + (0.35 + r() * 0.5) + ')'; x.beginPath(); x.arc(cx + Math.cos(a) * d, cy + Math.sin(a) * d, 0.9 + r() * 0.8, 0, 7); x.fill(); } }
    function line(a, b, n, col) { for (var i = 0; i < n; i++) { var t = r(); x.fillStyle = col + (0.3 + r() * 0.5) + ')'; x.beginPath(); x.arc(a[0] + (b[0] - a[0]) * t + (r() - .5) * 3, a[1] + (b[1] - a[1]) * t + (r() - .5) * 3, 0.7 + r() * 0.7, 0, 7); x.fill(); } }
    var INK = 'rgba(23,23,27,', BTC = 'rgba(226,102,31,', L = 4, lv = [];
    for (var l = 0; l <= L; l++) { var row = [], cnt = Math.pow(2, l); for (var k = 0; k < cnt; k++) row.push([cnt === 1 ? W / 2 : W / 2 + (k / (cnt - 1) - .5) * (W - 60) * (0.3 + 0.7 * l / L), H - 30 - l / L * (H - 60)]); lv.push(row); }
    var lit = Math.round(g * 15);
    for (var l2 = 0; l2 < L; l2++) for (var k2 = 0; k2 < lv[l2].length; k2++) [2 * k2, 2 * k2 + 1].forEach(function (c) { var hot = (c * Math.pow(2, L - l2 - 1)) <= lit; line(lv[l2][k2], lv[l2 + 1][c], 70, hot ? BTC : INK); });
    lv.forEach(function (row, li) { row.forEach(function (p, ki) { var hot = (ki * Math.pow(2, L - li)) <= lit; dot(p[0], p[1], li === L ? 9 : 7, 60, hot ? BTC : INK); }); });
  }
  document.addEventListener('click', function (e) {
    var tr = e.target.closest('tr.go[data-href]');
    if (tr && !e.target.closest('a')) location.href = tr.dataset.href;
  });
  // launchpad: sort by newest, market cap or 24h volume; the choice survives the refresh
  var lp = document.getElementById('lp'), sortBy = 'new';
  function sortRows() {
    var tb = document.getElementById('rows'); if (!tb) return;
    var key = sortBy === 'mc' ? 'mc' : sortBy === 'vol' ? 'vol' : 'new';
    Array.prototype.slice.call(tb.querySelectorAll('tr')).sort(function (a, b) {
      var d = Number(b.dataset[key] || 0) - Number(a.dataset[key] || 0);
      return d || Number(b.dataset.all || 0) - Number(a.dataset.all || 0);
    }).forEach(function (tr) { tb.appendChild(tr); });
  }
  var sb = document.getElementById('lpsort');
  if (sb) sb.addEventListener('click', function (e) {
    var b = e.target.closest('button[data-s]'); if (!b) return;
    sortBy = b.dataset.s;
    Array.prototype.forEach.call(sb.querySelectorAll('button'), function (x) { x.classList.toggle('on', x === b); });
    sortRows();
  });
  if (lp) setInterval(function () {
    fetch('/launchpad', { cache: 'no-store' }).then(function (r) { return r.ok ? r.text() : null; }).then(function (t) {
      if (!t) return; var d = new DOMParser().parseFromString(t, 'text/html'); var n = d.getElementById('lp');
      if (n) { lp.innerHTML = n.innerHTML; sortRows(); }
    }).catch(function () {});
  }, 20000);

  var card = document.getElementById('trade'); var go = document.getElementById('go');
  if (!card || !go) return;
  var M = window.Merkle, side = 'buy', mint = card.dataset.mint, sym = card.dataset.symbol;
  var amt = document.getElementById('amt'), out = document.getElementById('out'), lab = document.getElementById('amtl');
  function fmtCoin(base) { var n = Number(base) / 1e6; return n.toLocaleString('en-US', { maximumFractionDigits: 4 }); }
  function units() {
    var v = String(amt.value || '').replace(/,/g, '').trim(); if (!/^\d+(\.\d+)?$/.test(v)) return null;
    if (side === 'buy') { if (v.indexOf('.') !== -1) return null; return v.replace(/^0+(?=\d)/, ''); }
    var parts = v.split('.'); var frac = (parts[1] || '').slice(0, 6).padEnd(6, '0');
    var s = (parts[0] + frac).replace(/^0+/, ''); return s || null;
  }
  var bal = { sats: null, coin: null };
  function showBal() {
    var v = side === 'buy' ? bal.sats : bal.coin; var el = document.getElementById('bal');
    if (v === null) { el.hidden = true; return; }
    document.getElementById('balv').textContent = side === 'buy' ? Number(v).toLocaleString('en-US') + ' sats' : fmtCoin(v) + ' $' + sym;
    el.hidden = false;
  }
  async function loadBal() {
    if (!M.address) return;
    try { var b = await M.api('/api/balance/' + M.address + '?mint=' + mint); bal.sats = b.btcSats; bal.coin = b.coin; showBal(); } catch (e) {}
  }
  function fill(p) {
    var v = side === 'buy' ? bal.sats : bal.coin; if (v === null) { M.connect().then(loadBal); return; }
    var n = BigInt(v) * BigInt(p) / 100n;
    amt.value = side === 'buy' ? n.toString() : (Number(n) / 1e6).toString();
  }
  document.getElementById('max').addEventListener('click', function () { fill(100); });
  document.getElementById('quick').addEventListener('click', function (e) { var b = e.target.closest('button[data-p]'); if (b) fill(Number(b.dataset.p)); });
  document.addEventListener('merkle:wallet', loadBal); loadBal(); setInterval(loadBal, 20000);
  document.getElementById('side').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-side]'); if (!b) return;
    side = b.dataset.side; this.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
    lab.textContent = side === 'buy' ? 'You pay in sats of BTC' : 'You sell in $' + sym;
    amt.placeholder = side === 'buy' ? '100000' : '1000';
    go.textContent = side === 'buy' ? 'Buy' : 'Sell'; out.hidden = true; amt.value = ''; showBal();
  });
  go.addEventListener('click', async function () {
    var a = units(); if (!a || a === '0') { M.toast('Enter an amount'); return; }
    go.disabled = true;
    try {
      var user = M.address || await M.connect();
      var r = await M.api('/api/trade/build', { mint: mint, side: side, amount: a, user: user, slippageBps: 100 });
      var q = r.quote || {};
      out.innerHTML = side === 'buy' ? 'You get about <b>' + fmtCoin(q.amountOut) + ' $' + sym + '</b>' : 'You get about <b>' + Number(q.amountOut).toLocaleString('en-US') + ' sats</b>';
      out.hidden = false;
      var sig = await M.signAndSend(r.tx);
      var t = document.getElementById('toast');
      M.toast('Done'); setTimeout(loadBal, 2500); if (t) t.innerHTML = 'Done <a style="color:#fff" href="https://solscan.io/tx/' + encodeURIComponent(sig) + '" target="_blank" rel="noopener">View on Solscan</a>';
    } catch (e) { if (e && e.message !== 'no wallet') M.toast(e.message || 'That could not be completed right now'); }
    finally { go.disabled = false; }
  });
})();
