(() => {
'use strict';
function open({parts=[],runOne}) {
  const old=document.getElementById('cf-batch');if(old){old.querySelector('textarea').focus();return;}
  const previous=document.activeElement;
  const overlay=document.createElement('div');overlay.id='cf-batch';overlay.style.cssText='position:fixed;inset:0;z-index:9999;background:#0008;padding:14px;display:grid;place-items:center';
  const panel=document.createElement('section');panel.setAttribute('role','dialog');panel.setAttribute('aria-modal','true');panel.setAttribute('aria-labelledby','cf-batch-title');panel.style.cssText='background:var(--cf-surface,#121827);color:var(--cf-ink,#f2f4f8);border:1px solid var(--cf-hairline,#465064);border-radius:12px;padding:18px;width:min(560px,100%);max-height:90vh;overflow:auto;box-sizing:border-box;font:13px/1.6 system-ui';
  panel.innerHTML='<h2 id="cf-batch-title" style="font-size:18px;margin:0 0 8px">Batch downloads</h2><p>Enter one video URL per line. Up to 100 unique URLs. Downloads use the best available quality.</p><label for="cf-batch-urls">Video URLs</label><textarea id="cf-batch-urls" rows="8" spellcheck="false" placeholder="https://…" style="box-sizing:border-box;display:block;width:100%;padding:10px;margin:6px 0 12px;border:1px solid var(--cf-hairline,#465064);border-radius:6px;background:var(--cf-surface-2,#1c2537);color:inherit;resize:vertical;font:inherit"></textarea><p id="cf-batch-status" role="status" aria-live="polite">Review your URLs, then start the queue.</p><div id="cf-batch-actions" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px"></div><ol id="cf-batch-results" style="padding-left:20px;overflow-wrap:anywhere"></ol>';
  const q=id=>panel.querySelector('#cf-batch-'+id);const input=q('urls'),status=q('status'),results=q('results');
  input.value=parts.map(p=>p.url).filter(Boolean).join('\n');
  let running=false,stop=false,failed=[];
  const button=(label,fn)=>{const b=document.createElement('button');b.textContent=label;b.type='button';b.style.cssText='padding:7px 12px;border:1px solid var(--cf-hairline,#465064);border-radius:6px;background:var(--cf-surface-2,#253047);color:inherit;cursor:pointer;font:inherit';b.onclick=fn;q('actions').append(b);return b};
  const close=()=>{if(running){stop=true;status.textContent='Stopping after the current video…';return;}overlay.remove();if(previous?.isConnected)previous.focus()};
  const start=button('Start queue',()=>{
    const lines=input.value.split(/\r?\n/).map(x=>x.trim()).filter(Boolean),urls=[];
    for(const line of lines){let u;try{u=new URL(line)}catch{status.textContent='Check this URL: '+line;input.focus();return;}
      if(!['https:','http:'].includes(u.protocol)){status.textContent='Use an https:// or http:// video URL: '+line;input.focus();return;}
      if(!urls.includes(u.href))urls.push(u.href);
    }
    if(!urls.length){status.textContent='Enter at least one video URL.';input.focus();return;}
    if(urls.length>100){status.textContent='Use up to 100 unique URLs per queue.';return;}
    run(urls);
  });
  const halt=button('Stop queue',()=>{stop=true;halt.disabled=true;status.textContent='Stopping after the current video…'});halt.hidden=true;
  const retry=button('Retry failed',()=>run([...failed]));retry.hidden=true;
  button('Close',close);
  async function run(urls){if(running)return;running=true;stop=false;failed=[];results.textContent='';start.disabled=true;input.disabled=true;halt.hidden=false;halt.disabled=false;retry.hidden=true;let submitted=0,processed=0;
    for(const url of urls){if(stop)break;status.textContent='Submitting '+(processed+1)+' of '+urls.length+'…';let ok=false;try{ok=await runOne(url,processed,urls.length)===true}catch{}processed++;if(ok)submitted++;else failed.push(url);const item=document.createElement('li');item.textContent=(ok?'Submitted: ':'Failed: ')+url;results.append(item);}
    running=false;start.disabled=false;input.disabled=false;halt.hidden=true;retry.hidden=!failed.length;status.textContent=submitted+' submitted · '+failed.length+' failed'+(stop?' · '+(urls.length-processed)+' not processed':'')+'. Download progress appears in the video panel.';
  }
  panel.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();close()}if(e.key==='Tab'){const items=[...panel.querySelectorAll('button,textarea')].filter(el=>!el.disabled&&!el.hidden);const first=items[0],last=items.at(-1);if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus()}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus()}}});
  overlay.append(panel);document.body.append(overlay);input.focus();
}
window.CF_Batch={open};
})();
