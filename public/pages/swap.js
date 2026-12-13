(function () {
  var $ = function (id) { return document.getElementById(id); };
  var M = window.Merkle;
  var side = 'buy', quote = null, timer = null, seq = 0;
  var btc = function (s) { try { var n = BigInt(s); var w = n / 100000000n, f = (n % 100000000n).toString().padStart(8, '0').replace(/0+$/, ''); return f ? w + '.' + f : '' + w; } catch (e) { return ''; } };
  var sol = function (l) { var n = Number(l) / 1e9; return n.toLocaleString('en-US', { maximumFractionDigits: 6 }); };
  function toUnits(str, dec) {
    str = String(str).trim(); if (!/^\d*\.?\d*$/.test(str) || str === '' || str === '.') return null;
    var p = str.split('.'), w = p[0] || '0', f = (p[1] || '').slice(0, dec).padEnd(dec, '0');
    var v = BigInt(w) * (10n ** BigInt(dec)) + BigInt(f || '0'); return v > 0n ? v : null;
  }
  function reset() { quote = null; $('sget').hidden = true; $('sfee').hidden = true; $('sgo').disabled = true; }
  function err(m) { $('serr').textContent = m || ''; $('serr').hidden = !m; }
  async function fetchQuote() {
    var my = ++seq;
    var v = side === 'buy' ? toUnits($('samt').value, 9) : toUnits($('samt').value, 8);
    if (!v) { reset(); err(''); return; }
    try {
      var q = await M.api('/api/desk/quote?side=' + side + (side === 'buy' ? '&solLamports=' : '&sats=') + v.toString());
      if (my !== seq) return;
      quote = q; err('');
      $('sout').textContent = side === 'buy' ? btc(q.sats) + ' BTC' : sol(q.lamports) + ' SOL';
      $('srate').textContent = '';
      $('sget').hidden = false; $('sgo').disabled = false;
      var fee = [];
      if (q.feeBps) fee.push((q.feeBps / 100) + '% fee');
      if (q.fixedSats && BigInt(q.fixedSats) > 0n) fee.push(btc(q.fixedSats) + ' BTC network cost');
      $('sfee').textContent = fee.join(' plus '); $('sfee').hidden = !fee.length;
    } catch (e) { if (my !== seq) return; reset(); err(e.message); }
  }
  $('samt').addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(fetchQuote, 400); });
  $('sside').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    side = b.dataset.side;
    Array.prototype.forEach.call($('sside').children, function (x) { x.classList.toggle('on', x === b); });
    $('slabel').textContent = side === 'buy' ? 'You pay in SOL' : 'You pay in BTC';
    $('sunit').textContent = side === 'buy' ? 'SOL' : 'BTC';
    $('samt').value = ''; reset(); err('');
  });
  setInterval(function () { if (quote && quote.expiresAt && Date.now() > quote.expiresAt - 3000) fetchQuote(); }, 2000);
  $('sgo').addEventListener('click', async function () {
    if (!quote) return;
    var b = $('sgo'); b.disabled = true;
    try {
      if (!M.address) await M.connect();
      var amount = side === 'buy' ? quote.lamports : quote.sats;
      var built = await M.api('/api/desk/build', { user: M.address, side: side, amount: String(amount), quoteId: quote.quoteId });
      var sig = await M.signAndSend(built.tx);
      var s = String(sig);
      var t = $('toast'); M.toast('Swap sent');
      if (t) { t.innerHTML = 'Swap sent. <a href="https://solscan.io/tx/' + encodeURIComponent(s) + '" target="_blank" rel="noopener" style="color:#fff">View on Solscan</a>'; }
      $('samt').value = ''; reset();
    } catch (e) { M.toast(e.message || 'That could not be completed'); b.disabled = false; fetchQuote(); }
  });
})();
