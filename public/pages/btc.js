(function () {
  var $ = function (id) { return document.getElementById(id); };
  var M = window.Merkle;
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var btc = function (s) { try { var n = BigInt(s); var w = n / 100000000n, f = (n % 100000000n).toString().padStart(8, '0').replace(/0+$/, ''); return f ? w + '.' + f : '' + w; } catch (e) { return ''; } };

  // deposit
  var loaded = null;
  async function showDeposit(addr) {
    if (!addr || loaded === addr || !$('dep1')) return;
    loaded = addr;
    try {
      var d = await M.api('/api/deposit/' + encodeURIComponent(addr));
      var q = qrcode(0, 'M'); q.addData('bitcoin:' + d.address); q.make();
      $('dqr').innerHTML = q.createSvgTag({ cellSize: 5, margin: 0, scalable: true });
      $('daddr').textContent = d.address; $('daddr').setAttribute('data-copy', d.address);
      if (d.confirmations) { $('dconf').textContent = 'Credited after ' + d.confirmations + ' confirmations'; $('dconf').hidden = false; }
      $('dep0').hidden = true; $('dep1').hidden = false; $('derr').hidden = true;
    } catch (e) { loaded = null; $('derr').textContent = e.message; $('derr').hidden = false; }
  }
  if ($('dconnect')) $('dconnect').addEventListener('click', async function () { try { await M.connect(); showDeposit(M.address); } catch (e) { M.toast(e.message); } });
  document.addEventListener('merkle:wallet', function (e) { showDeposit(e.detail); });
  if (M.address) showDeposit(M.address);

  // cash out
  if (!$('redeem')) return;
  var to = 'btc';
  var memoOf = function (a) { return (to === 'cbbtc' ? 'redeem-cbbtc:' : 'redeem:') + a; };
  function howto() {
    var a = $('rbtc').value.trim(), amt = $('ramt').value.trim();
    if (!a || !(Number(amt) > 0)) { $('howto').hidden = true; return; }
    $('hamt').textContent = amt;
    $('hmemo').textContent = memoOf(a); $('hmemo').setAttribute('data-copy', memoOf(a));
    $('howto').hidden = false;
  }
  if ($('rto')) $('rto').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    to = b.getAttribute('data-to');
    [].forEach.call($('rto').querySelectorAll('button'), function (x) { x.classList.toggle('on', x === b); });
    $('rlbl').textContent = to === 'cbbtc' ? 'Your Solana wallet' : 'Your Bitcoin address';
    $('rbtc').placeholder = to === 'cbbtc' ? 'Your Solana wallet' : 'bc1q...';
    $('rbtc').value = to === 'cbbtc' && M.address ? M.address : '';
    howto();
  });
  $('rbtc').addEventListener('input', howto); $('ramt').addEventListener('input', howto);
  $('redeem').addEventListener('click', async function () {
    var a = $('rbtc').value.trim(), sig = $('rsig').value.trim();
    if (!a) return M.toast(to === 'cbbtc' ? 'Enter your Solana wallet' : 'Enter your Bitcoin address');
    if (!sig) return M.toast('Paste the transaction signature');
    var b = $('redeem'); b.disabled = true;
    try {
      if (to === 'cbbtc') {
        var c = await M.api('/api/redeem/cbbtc', { signature: sig, recipient: a });
        var cr = [];
        if (c.cbbtcSats) cr.push('<span>cbBTC to you</span><span>' + esc(btc(c.cbbtcSats)) + ' cbBTC</span>');
        else if (c.sats) cr.push('<span>Received</span><span>' + esc(btc(c.sats)) + ' BTC</span>');
        if (c.txid) cr.push('<span>Bitcoin transaction</span><span><a href="https://mempool.space/tx/' + esc(c.txid) + '" target="_blank" rel="noopener">' + esc(c.txid.slice(0, 6) + '…' + c.txid.slice(-6)) + '</a></span>');
        var cm = c.state === 'paid' ? 'Your cbBTC lands in your Solana wallet after one Bitcoin confirmation.' : 'Received. Your cbBTC goes out shortly, nothing else to do.';
        $('rout').innerHTML = '<p class="note ok" style="margin-bottom:10px">' + esc(cm) + '</p>' + (cr.length ? '<div class="kv">' + cr.join('') + '</div>' : '');
        $('rout').hidden = false; b.disabled = false; return;
      }
      var r = await M.api('/api/redeem', { signature: sig, btcAddress: a });
      var rows = [];
      if (r.sentSats) rows.push('<span>Sent to you</span><span>' + esc(btc(r.sentSats)) + ' BTC</span>');
      else if (r.sats) rows.push('<span>Received</span><span>' + esc(btc(r.sats)) + ' BTC</span>');
      if (r.sats && r.sentSats && BigInt(r.sats) > BigInt(r.sentSats)) rows.push('<span>Bitcoin network fee</span><span>' + esc(btc(BigInt(r.sats) - BigInt(r.sentSats))) + ' BTC</span>');
      if (r.txid) rows.push('<span>Bitcoin transaction</span><span><a href="https://mempool.space/tx/' + esc(r.txid) + '" target="_blank" rel="noopener">' + esc(r.txid.slice(0, 6) + '…' + r.txid.slice(-6)) + '</a></span>');
      var msg = r.state === 'paid' ? 'Your Bitcoin is on its way.' : 'Received. Your Bitcoin goes out shortly, nothing else to do.';
      $('rout').innerHTML = '<p class="note ok" style="margin-bottom:10px">' + esc(msg) + '</p>' + (rows.length ? '<div class="kv">' + rows.join('') + '</div>' : '');
      $('rout').hidden = false;
    } catch (e) { $('rout').innerHTML = '<p class="note no">' + esc(e.message) + '</p>'; $('rout').hidden = false; }
    b.disabled = false;
  });
})();
