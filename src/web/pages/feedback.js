// /feedback: anyone can suggest a feature or tell us what to fix.
import { layout } from '../shell.js';

export const routes = ['/feedback'];

export async function render(ctx) {
  const coin = await ctx.coin();
  const body = `<style>
.fb{max-width:640px;margin:10px auto 0}
.fb p.lead{color:var(--mute);font-size:18px;line-height:1.6;margin:16px 0 28px}
.fb label{display:block;font-weight:650;font-size:14.5px;margin:18px 0 8px}
.fb textarea.i{min-height:150px;resize:vertical;line-height:1.55}
.fb .kinds{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.fb .kinds button{font:600 14px Inter,sans-serif;padding:12px 8px;border-radius:12px;border:1px solid var(--line);background:#fff;color:var(--ink);cursor:pointer}
.fb .kinds button.on{border-color:var(--btc);color:var(--btc)}
.fb .go{margin-top:24px}
.fb .done{display:none;text-align:center;padding:30px 10px}
.fb .done b{display:block;font-size:24px;letter-spacing:-.02em;margin-bottom:8px}
.fb .done span{color:var(--mute)}
.fb .err{color:#c0392b;font-size:14px;min-height:20px;margin-top:10px}
.fb .count{float:right;color:var(--mute);font-weight:500;font-size:13px}
</style>
<div class="fb">
<h1 class="t">Feedback<em>tell us what to build next</em></h1>
<p class="lead">Suggest a feature, report something broken, or share an idea. Every message is read by the team.</p>
<div class="card" id="fbform">
  <label>What is it about</label>
  <div class="kinds" id="kinds"><button type="button" data-k="feature" class="on">Feature</button><button type="button" data-k="bug">Something broke</button><button type="button" data-k="idea">Idea</button></div>
  <label for="fbtitle">Title</label>
  <input class="i" id="fbtitle" maxlength="120" placeholder="Short summary">
  <label for="fbtext">Details <span class="count" id="fbcount">0 / 2000</span></label>
  <textarea class="i" id="fbtext" maxlength="2000" placeholder="What would you like, and why"></textarea>
  <label for="fbwho">Your X handle or wallet (optional)</label>
  <input class="i" id="fbwho" maxlength="64" placeholder="So we can thank you when it ships">
  <button class="btn go wide" id="fbsend">Send</button>
  <div class="err" id="fberr"></div>
</div>
<div class="card done" id="fbdone"><b>Thank you</b><span>We got it. Keep an eye on our X for what ships next.</span></div>
</div>
<script>
(function(){
  var kind='feature',$=function(i){return document.getElementById(i)};
  document.querySelectorAll('#kinds button').forEach(function(b){b.onclick=function(){document.querySelectorAll('#kinds button').forEach(function(x){x.classList.remove('on')});b.classList.add('on');kind=b.dataset.k;}});
  $('fbtext').oninput=function(){$('fbcount').textContent=$('fbtext').value.length+' / 2000'};
  $('fbsend').onclick=function(){
    var title=$('fbtitle').value.trim(),text=$('fbtext').value.trim(),who=$('fbwho').value.trim();
    $('fberr').textContent='';
    if(title.length<3){$('fberr').textContent='Add a short title';return}
    if(text.length<10){$('fberr').textContent='Tell us a little more';return}
    $('fbsend').disabled=true;
    fetch('/api/feedback',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({kind:kind,title:title,text:text,who:who})})
      .then(function(r){return r.json().then(function(j){return{ok:r.ok,j:j}})})
      .then(function(x){if(!x.ok)throw new Error(x.j&&x.j.error||'Could not send');$('fbform').style.display='none';$('fbdone').style.display='block'})
      .catch(function(e){$('fberr').textContent=e.message;$('fbsend').disabled=false});
  };
})();
</script>`;
  return layout({ title: 'Feedback', active: '/feedback', body, coin });
}
