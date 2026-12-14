export const pageHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>微博图文档案</title>
  <style>
    :root { color-scheme: light; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background:#f5f2ec; color:#2c2924 }
    * { box-sizing:border-box } body { margin:0 } main { max-width:1000px; margin:auto; padding:32px 20px 80px }
    header { display:flex; justify-content:space-between; gap:20px; align-items:center; margin-bottom:26px }
    h1 { font-size:clamp(28px,4vw,42px); margin:0 0 5px } h2 { font-size:21px; margin:0 0 12px }
    p { line-height:1.65; margin:0 } small,.muted { color:#756f66 } .card { background:#fff; border:1px solid #e9e1d6; border-radius:18px; padding:22px; box-shadow:0 6px 24px #382d1b0b; margin-bottom:18px }
    .row { display:flex; gap:12px; flex-wrap:wrap; align-items:center } button { font:inherit; border:0; cursor:pointer; border-radius:10px; padding:10px 15px; background:#725135; color:white } button:disabled { opacity:.5; cursor:wait } button.secondary { background:#e9e1d6; color:#332a20 }
    input { font:inherit; min-width:min(100%,330px); border:1px solid #c8bfb3; padding:10px 12px; border-radius:10px }
    .meta { margin-bottom:14px; color:#756f66; display:flex; gap:12px; flex-wrap:wrap; font-size:14px } a { color:#744c2b } .text { white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.8; max-height:9em; overflow:hidden } .text.expanded { max-height:none }
    .photos { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:7px; margin:18px 0 0 }
    .photos a { display:block; aspect-ratio:1; background:#eee; border-radius:8px; overflow:hidden } .photos img { width:100%; height:100%; object-fit:cover }
    .error { color:#9f3027 } #archive[hidden],#login[hidden] { display:none } #message { min-height:24px; margin:10px 0 }
    @media(max-width:650px) { header { align-items:flex-start; flex-direction:column } .card { padding:17px } }
  </style>
</head>
<body><main>
  <header><div><h1>微博图文档案</h1><p class="muted">保留原文和整组照片，按发布时间浏览</p></div><div id="account" class="muted"></div></header>
  <section id="login" class="card" hidden><h2>管理登录</h2><p class="muted">输入部署时设置的管理密钥。密钥只用于本次登录，不保存在浏览器中。</p><form id="login-form" class="row" style="margin-top:16px"><input id="token" type="password" autocomplete="off" aria-label="管理密钥" required><button>登录</button></form><p id="login-error" class="error" role="alert"></p></section>
  <section id="archive" hidden><div class="card"><div class="row"><button id="sync">立即检查新微博</button><button class="secondary" id="logout">退出</button><span id="status" class="muted"></span></div><p id="message" role="status"></p></div><div id="posts"></div><button id="more" class="secondary" hidden>加载更多</button></section>
</main><script>
  const login = document.getElementById('login');
  const archive = document.getElementById('archive');
  const posts = document.getElementById('posts');
  const message = document.getElementById('message');
  const more = document.getElementById('more');
  let offset = 0;
  async function api(path, options) {
    const response = await fetch(path, {credentials:'same-origin', ...options});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '请求失败');
    return result;
  }
  function el(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }
  function showError(error) { message.className='error'; message.textContent=error.message || String(error); }
  function renderPost(post) {
    const card=el('article','card');
    const meta=el('div','meta');
    const date=el('time','',new Date(post.published_at).toLocaleString('zh-CN'));
    date.dateTime=post.published_at; meta.append(date);
    meta.append(el('span','',post.media_count+' 张图片'));
    if (post.media.some(item=>item.source_quality==='thumbnail')) meta.append(el('span','error','其中有缩略图'));
    const source=el('a','','查看原微博'); source.href=post.permalink; source.target='_blank'; source.rel='noopener noreferrer'; meta.append(source);
    card.append(meta);
    const body=el('div','text',post.text); card.append(body);
    if (post.text.length>280) {
      const expand=el('button','secondary','展开全文'); expand.type='button';
      expand.addEventListener('click',()=>{ const expanded=body.classList.toggle('expanded'); expand.textContent=expanded?'收起':'展开全文'; });
      card.append(expand);
    }
    const grid=el('div','photos');
    for (const photo of post.media) {
      const link=el('a'); link.href=photo.url; link.target='_blank'; link.rel='noopener noreferrer';
      const img=el('img'); img.src=photo.url; img.loading='lazy'; img.alt='第 '+photo.position+' 张图片';
      link.append(img); grid.append(link);
    }
    card.append(grid); return card;
  }
  async function loadPosts(reset=false) {
    if (reset) { offset=0; posts.replaceChildren(); }
    const result=await api('/api/posts?offset='+offset);
    for (const post of result.posts) posts.append(renderPost(post));
    if (reset && !result.posts.length) posts.append(el('p','muted','还没有已保存的图文。请先检查接口授权，再点击“立即检查新微博”。'));
    more.hidden=result.nextOffset===null; offset=result.nextOffset ?? offset;
  }
  async function refresh() {
    const state=await api('/api/status');
    document.getElementById('account').textContent=state.displayName;
    const run=state.lastRun;
    document.getElementById('status').textContent=state.postCount+' 条图文 · '+(run ? '上次同步 '+run.status+' · '+new Date(run.started_at).toLocaleString('zh-CN') : '尚未运行');
    if (!state.configured) { message.className='error'; message.textContent='尚未配置微博只读授权，定时任务不会取得帖子。'; }
    else if (run?.status==='partial'||run?.status==='failed') { message.className='error'; message.textContent='上次同步未完成：'+(run.error||run.status)+'。已有内容仍可浏览，下次将重试。'; }
  }
  async function boot() {
    try { await api('/api/session'); login.hidden=true; archive.hidden=false; await refresh(); await loadPosts(true); }
    catch { login.hidden=false; archive.hidden=true; }
  }
  document.getElementById('login-form').addEventListener('submit',async event=>{
    event.preventDefault();
    const token=document.getElementById('token');
    try { await api('/api/session',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:token.value})}); token.value=''; await boot(); }
    catch(error) { token.value=''; document.getElementById('login-error').textContent=error.message || String(error); }
  });
  document.getElementById('sync').addEventListener('click',async event=>{
    event.currentTarget.disabled=true; message.className='muted'; message.textContent='正在检查微博并保存图片…';
    try { const result=await api('/api/sync',{method:'POST'}); message.textContent=result.status==='busy'?'已有同步任务正在运行。':'本次检查：保存 '+result.saved+' 条，跳过 '+result.skipped+' 条，失败 '+result.failed+' 条。'; await refresh(); await loadPosts(true); }
    catch(error) { showError(error); }
    finally { event.currentTarget.disabled=false; }
  });
  document.getElementById('logout').addEventListener('click',async()=>{ await api('/api/logout',{method:'POST'}); await boot(); });
  more.addEventListener('click',async()=>{ try { await loadPosts(); } catch(error) { showError(error); } });
  boot();
</script></body></html>`;
