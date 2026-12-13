(function () {
  var $ = function (id) { return document.getElementById(id); };
  var M = window.Merkle;
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var hex = function (sig) { var bytes = sig instanceof Uint8Array ? sig : new Uint8Array(sig.data || sig); return Array.prototype.map.call(bytes, function (x) { return x.toString(16).padStart(2, '0'); }).join(''); };
  var show = function (id, html) { $(id).innerHTML = html; $(id).hidden = false; };

  var lb = $('list');
  if (lb) lb.addEventListener('click', async function () {
    var mint = lb.dataset.mint, p = String($('lprice').value || '').replace(/[^0-9]/g, '');
    if (p === '') return M.toast('Enter a price in sats');
    lb.disabled = true;
    try {
      await (M.address ? Promise.resolve(M.address) : M.connect());
      var sig = await M.signMessage('list-ordinal:' + mint + ':' + BigInt(p).toString());
      await M.api('/api/market/list', { mint: mint, priceSats: BigInt(p).toString(), signature: hex(sig) });
      show('lout', '<p class="note ok">' + (p === '0' ? 'Taken off the market.' : 'Listed. Refreshing') + '</p>');
      setTimeout(function () { location.reload(); }, 900);
    } catch (e) { show('lout', '<p class="note no">' + esc(e.message) + '</p>'); lb.disabled = false; }
  });

  var bb = $('buy');
  if (bb) bb.addEventListener('click', async function () {
    var mint = bb.dataset.mint, addr = $('bbtc').value.trim();
    if (!addr) return M.toast('Enter your Bitcoin address');
    bb.disabled = true;
    try {
      var user = M.address || await M.connect();
      var r = await M.api('/api/market/build', { mint: mint, buyer: user, btcAddress: addr });
      var sig = await M.signAndSend(r.tx);
      show('bout', '<p class="note">Payment sent. Waiting for Solana to confirm it</p>');
      var out = null;
      for (var i = 0; i < 30 && !out; i++) {
        await new Promise(function (ok) { setTimeout(ok, 2000); });
        try { out = await M.api('/api/market/buy', { mint: mint, signature: sig }); }
        catch (e) { if (!/not found yet|try again/i.test(e.message)) throw e; }
      }
      if (!out) throw new Error('Your payment is sent. The card will arrive as soon as it confirms');
      show('bout', '<p class="note ok">Bought. The card is on its way to ' + esc(out.btcAddress) + '.</p>' + (out.txid ? '<p class="note"><a href="https://mempool.space/tx/' + esc(out.txid) + '" target="_blank" rel="noopener">View on mempool.space</a></p>' : ''));
    } catch (e) { show('bout', '<p class="note no">' + esc(e.message) + '</p>'); bb.disabled = false; }
  });

  var b = $('claim'); if (!b) return;
  b.addEventListener('click', async function () {
    var mint = b.dataset.mint, addr = $('cbtc').value.trim();
    if (!addr) return M.toast('Enter your Bitcoin address');
    b.disabled = true;
    try {
      var sig = await M.signMessage('claim-ordinal:' + mint + ':' + addr);
      var bytes = sig instanceof Uint8Array ? sig : new Uint8Array(sig.data || sig);
      var hex = Array.prototype.map.call(bytes, function (x) { return x.toString(16).padStart(2, '0'); }).join('');
      var r = await M.api('/api/ordinals/claim', { mint: mint, btcAddress: addr, signature: hex });
      $('cout').innerHTML = '<p class="note ok">The card is on its way to ' + esc(r.btcAddress) + '.</p>' + (r.txid ? '<p class="note"><a href="https://mempool.space/tx/' + esc(r.txid) + '" target="_blank" rel="noopener">View on mempool.space</a></p>' : '');
      $('cout').hidden = false;
    } catch (e) { $('cout').innerHTML = '<p class="note no">' + esc(e.message) + '</p>'; $('cout').hidden = false; b.disabled = false; }
  });
})();
