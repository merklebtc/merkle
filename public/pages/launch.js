(function () {
  var M = window.Merkle, $ = function (id) { return document.getElementById(id); };
  var form = $('ln'); if (!form) return;
  var imgUrl = null;
  function letter() { return (($('name').value || '?').trim().charAt(0) || '?').toUpperCase(); }
  function paintAv(el) { el.innerHTML = ''; if (imgUrl) { var i = new Image(); i.src = imgUrl; i.alt = ''; el.appendChild(i); } else el.textContent = letter(); }
  $('img').addEventListener('change', function () { var f = this.files && this.files[0]; if (!f) return; if (imgUrl) URL.revokeObjectURL(imgUrl); imgUrl = URL.createObjectURL(f); paintAv($('av')); });
  $('name').addEventListener('input', function () { if (!imgUrl) paintAv($('av')); });
  $('ticker').addEventListener('input', function () { this.value = this.value.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 10); });
  function vals() { return { name: $('name').value.trim(), symbol: $('ticker').value.trim(), uri: $('uri').value.trim() }; }
  function check(v) {
    if (!v.name || v.name.length > 32) return 'Give your coin a name of up to 32 characters';
    if (!/^[A-Za-z0-9]{1,10}$/.test(v.symbol)) return 'Use 1 to 10 letters or digits for the ticker';
    if (!/^(https:\/\/|ipfs:\/\/|ar:\/\/)/.test(v.uri) || v.uri.length > 200) return 'Add a token details link starting with https://, ipfs:// or ar://';
    return null;
  }
  form.addEventListener('submit', function (e) {
    e.preventDefault(); var v = vals(), err = check(v); if (err) { M.toast(err); return; }
    $('pn').textContent = v.name; $('pt').textContent = '$' + v.symbol; paintAv($('av2'));
    $('s1').hidden = true; $('s2').hidden = false;
  });
  $('back').addEventListener('click', function () { $('s2').hidden = true; $('s1').hidden = false; });
  $('launch').addEventListener('click', async function () {
    var b = this, v = vals(); b.disabled = true;
    try {
      var creator = M.address || await M.connect();
      var r = await M.api('/api/launch/build', { creator: creator, name: v.name, symbol: v.symbol, uri: v.uri });
      var sig = await M.signAndSend(r.tx);
      M.toast('Confirming your coin');
      var tries = 0, done = null;
      while (!done && tries < 12) {
        try { done = await M.api('/api/launch/confirm', { mint: r.mint, signature: sig }); }
        catch (e) { tries++; if (tries >= 12) throw e; await new Promise(function (ok) { setTimeout(ok, 2500); }); }
      }
      location.href = '/coin/' + encodeURIComponent(r.mint);
    } catch (e) { if (e && e.message !== 'no wallet') M.toast(e.message || 'That could not be completed right now'); b.disabled = false; }
  });
})();
