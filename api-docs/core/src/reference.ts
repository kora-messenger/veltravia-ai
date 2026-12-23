/**
 * The reference page, as one self-contained HTML document.
 *
 * It is served by the API itself and carries its own styles and script, so it
 * renders whether or not the main application has loaded, and it reads the
 * specification from a relative URL - the same host that served the page.
 */

const STYLE = `
:root{--bg:#f8f6f4;--panel:#fff;--ink:#1c1a17;--muted:#6b6560;--hair:#ded9d3;--accent:#4b3fd6;
--get:#1a6f4a;--post:#4b3fd6;--put:#a35a00;--patch:#8a4b8f;--delete:#a32d2d}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{padding:28px 24px 20px;border-bottom:1px solid var(--hair);background:var(--panel)}
h1{margin:0 0 6px;font-size:24px;letter-spacing:-.02em}
.sub{color:var(--muted);margin:0 0 14px;max-width:70ch}
.ident{margin:0;padding:10px 12px;border-left:3px solid var(--accent);background:#f3f1ff;font-size:13px;color:#3a3550;max-width:80ch}
.controls{display:flex;gap:10px;flex-wrap:wrap;padding:14px 24px;background:var(--panel);border-bottom:1px solid var(--hair);position:sticky;top:0;z-index:2}
input,select{font:inherit;padding:8px 10px;border:1px solid var(--hair);border-radius:8px;background:#fff;color:var(--ink)}
input{flex:1 1 240px}
button{font:inherit;padding:8px 12px;border:1px solid var(--hair);border-radius:8px;background:#fff;cursor:pointer}
main{padding:20px 24px 60px;max-width:1100px;margin:0 auto}
.taggroup{margin:0 0 26px}
.taggroup h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:0 0 8px}
.op{background:var(--panel);border:1px solid var(--hair);border-radius:10px;margin:0 0 8px;overflow:hidden}
.op>summary{display:flex;gap:10px;align-items:center;padding:10px 12px;cursor:pointer;list-style:none}
.op>summary::-webkit-details-marker{display:none}
.m{font:600 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.06em;padding:6px 8px;border-radius:6px;color:#fff;min-width:62px;text-align:center}
.m.get{background:var(--get)}.m.post{background:var(--post)}.m.put{background:var(--put)}
.m.patch{background:var(--patch)}.m.delete{background:var(--delete)}
.path{font:13px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all}
.state{margin-left:auto;font-size:11px;padding:4px 8px;border-radius:999px;border:1px solid var(--hair);color:var(--muted);white-space:nowrap}
.state.unavailable{background:#fdf0ef;border-color:#f0c9c5;color:#a32d2d}
.state.simulated{background:#fdf6e8;border-color:#efdcb4;color:#8a5a00}
.body{padding:4px 14px 14px;border-top:1px solid var(--hair)}
.body p{margin:10px 0;color:#3d3934;white-space:pre-wrap}
dl{margin:8px 0 0;display:grid;grid-template-columns:120px 1fr;gap:6px 12px;font-size:13px}
dt{color:var(--muted)}dd{margin:0}
pre{margin:8px 0 0;padding:10px;background:#f6f4f1;border:1px solid var(--hair);border-radius:8px;overflow:auto;font-size:12px}
.empty{color:var(--muted);padding:24px;text-align:center}
footer{padding:0 24px 40px;color:var(--muted);font-size:12px;max-width:1100px;margin:0 auto}
@media(max-width:640px){header,main,footer{padding-left:14px;padding-right:14px}.controls{padding:10px 14px}
dl{grid-template-columns:1fr}.state{display:none}}
`;

const SCRIPT = `
const state={q:'',method:'',tag:''};
const list=document.getElementById('list');
const status=document.getElementById('status');
const escapeHtml=(s)=>String(s).replace(/[&<>"']/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function render(doc){
  const groups={};
  for(const [path,methods] of Object.entries(doc.paths||{})){
    for(const [method,op] of Object.entries(methods)){
      const tag=(op.tags&&op.tags[0])||'other';
      (groups[tag]=groups[tag]||[]).push({path,method,op,tag});
    }
  }
  const total=Object.values(groups).reduce((n,g)=>n+g.length,0);
  const tagSelect=document.getElementById('tag');
  const tagNames=Object.keys(groups).sort();
  for(const name of tagNames){
    const option=document.createElement('option');
    option.value=name; option.textContent=name+' ('+groups[name].length+')';
    tagSelect.appendChild(option);
  }
  function draw(){
    const q=state.q.toLowerCase();
    let shown=0; let html='';
    for(const name of tagNames){
      const items=groups[name].filter(({path,method,op})=>{
        if(state.method&&method!==state.method) return false;
        if(state.tag&&name!==state.tag) return false;
        if(q==='') return true;
        return (path+' '+method+' '+(op.summary||'')+' '+(op.description||'')).toLowerCase().includes(q);
      });
      if(items.length===0) continue;
      shown+=items.length;
      const meta=(doc.tags||[]).find((t)=>t.name===name)||{description:''};
      html+='<section class="taggroup"><h2>'+escapeHtml(name)+'</h2><p class="sub">'+escapeHtml(meta.description||'')+'</p>';
      for(const {path,method,op} of items){
        const availability=op['x-veltravia-availability']||'operational';
        const responses=Object.keys(op.responses||{});
        html+='<details class="op"><summary><span class="m '+method+'">'+method.toUpperCase()+'</span>'+
          '<span class="path">'+escapeHtml(path)+'</span>'+
          '<span class="state '+availability+'">'+escapeHtml(availability)+'</span></summary>'+
          '<div class="body"><p>'+escapeHtml(op.summary||'')+'</p>'+
          '<p>'+escapeHtml(op.description||'')+'</p>'+
          '<dl><dt>operation</dt><dd>'+escapeHtml(op.operationId||'')+'</dd>'+
          '<dt>schema</dt><dd>'+escapeHtml(op['x-veltravia-schema']||'undeclared')+'</dd>'+
          '<dt>parameters</dt><dd>'+((op.parameters||[]).map((p)=>escapeHtml(p.name+' ('+p.in+')')).join(', ')||'none declared')+'</dd>'+
          '<dt>request body</dt><dd>'+(op.requestBody?'documented':'not declared')+'</dd>'+
          '<dt>responses</dt><dd>'+escapeHtml(responses.join(', ')||'none')+'</dd></dl>'+
          '<pre>'+escapeHtml(JSON.stringify({responses:op.responses},null,2))+'</pre></div></details>';
      }
      html+='</section>';
    }
    list.innerHTML=html||'<p class="empty">No endpoint matches this search.</p>';
    status.textContent=shown+' of '+total+' endpoints';
  }
  document.getElementById('q').addEventListener('input',(event)=>{state.q=event.target.value;draw();});
  document.getElementById('method').addEventListener('change',(event)=>{state.method=event.target.value;draw();});
  tagSelect.addEventListener('change',(event)=>{state.tag=event.target.value;draw();});
  const copy=document.getElementById('copy');
  copy.addEventListener('click',async()=>{
    const url=new URL('openapi.json',document.baseURI).toString();
    try{await navigator.clipboard.writeText(url);copy.textContent='Copied';}
    catch{window.prompt('Copy the specification URL',url);}
  });
  draw();
}
fetch(new URL('openapi.json',document.baseURI).toString())
  .then((response)=>{if(!response.ok) throw new Error('HTTP '+response.status);return response.json();})
  .then(render)
  .catch((error)=>{list.innerHTML='<p class="empty">The specification could not be loaded: '+escapeHtml(error.message)+'</p>';});
`;

export function renderReferenceHtml(title = 'Veltravia AI API'): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} reference</title>
<style>${STYLE}</style>
</head>
<body>
<header>
  <h1>${title}</h1>
  <p class="sub">Every endpoint below was registered by this server. The page reads the specification from the same host that served it, so nothing here depends on the web application loading first.</p>
  <p class="ident"><strong>No authentication is enforced by this deployment.</strong> A caller is identified by the <code>x-veltravia-owner-ref</code> header, which is a development stand-in, not proof of identity. Endpoints marked <em>unavailable</em> are implemented but refuse because trusted identity is missing.</p>
</header>
<div class="controls">
  <input id="q" type="search" placeholder="Search by path, method or description" aria-label="Search endpoints">
  <select id="method" aria-label="Filter by method">
    <option value="">All methods</option>
    <option value="get">GET</option><option value="post">POST</option>
    <option value="put">PUT</option><option value="patch">PATCH</option>
    <option value="delete">DELETE</option>
  </select>
  <select id="tag" aria-label="Filter by category"><option value="">All categories</option></select>
  <button id="copy" type="button">Copy specification URL</button>
</div>
<main><p id="status" class="sub">Loading the specification…</p><div id="list"></div></main>
<footer>Generated from the routes this server registers. A route that declares no schema documents its path and method only.</footer>
<script>${SCRIPT}</script>
</body>
</html>`;
}
