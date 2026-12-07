/**
 * 浅色模式对比度审计（CDP 驱动，不依赖 AppleScript）。
 *
 * 做什么：逐个页面在 light 主题下，遍历可见文本元素，
 * 用 WCAG 相对亮度公式算「前景/背景」对比度，标出 < 3:1 的（读不清）。
 *
 * 为什么不肉眼看：继承、半透明叠加、渐变让肉眼判断不可靠；
 * 算出来的比值是可复现的证据。
 */
import WebSocket from './node_modules/ws/index.js';

const CDP = 'http://127.0.0.1:9223';
const BASE = 'http://127.0.0.1:3001';
const PAGES = ['/monitor', '/gpu', '/dashboard', '/logs', '/remote', '/docker', '/k8s', '/cloud', '/infra', '/analytics', '/assistant', '/skills', '/settings'];

async function newTab(url) {
  const r = await fetch(`${CDP}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  return r.json();
}
function connect(wsUrl) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    });
    ws.on('open', () => res({
      send: (method, params = {}) => new Promise((ok) => {
        const mid = ++id;
        pending.set(mid, ok);
        ws.send(JSON.stringify({ id: mid, method, params }));
      }),
      close: () => ws.close(),
    }));
    ws.on('error', rej);
  });
}

/** 页面内执行的审计脚本 */
const AUDIT_JS = `
(function(){
  function parse(c){ const m = String(c).match(/rgba?\\(([^)]+)\\)/); if(!m) return null;
    const p = m[1].split(',').map(Number); return {r:p[0],g:p[1],b:p[2],a:p.length>3?p[3]:1}; }
  function lum(c){ const f=(v)=>{v/=255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4)};
    return 0.2126*f(c.r)+0.7152*f(c.g)+0.0722*f(c.b); }
  function ratio(f,b){ const L1=lum(f),L2=lum(b); const hi=Math.max(L1,L2),lo=Math.min(L1,L2);
    return (hi+0.05)/(lo+0.05); }
  function bgOf(el){ let n=el; while(n && n!==document.documentElement){ const c=parse(getComputedStyle(n).backgroundColor);
    if(c && c.a>0.5) return c; n=n.parentElement; } return parse(getComputedStyle(document.body).backgroundColor)||{r:255,g:255,b:255,a:1}; }

  const bad=[];
  const els=[...document.querySelectorAll('body *')];
  for(const el of els){
    if(el.children.length>0 && el.innerText && el.innerText.length>200) continue; // 只看叶子/短文本
    const txt=(el.childNodes.length===1 && el.firstChild.nodeType===3) ? el.textContent.trim() : '';
    if(!txt || txt.length<2) continue;
    const st=getComputedStyle(el);
    if(st.display==='none'||st.visibility==='hidden'||Number(st.opacity)<0.3) continue;
    const rect=el.getBoundingClientRect();
    if(rect.width<8||rect.height<6) continue;
    const fg=parse(st.color); if(!fg) continue;
    const bg=bgOf(el);
    const r=ratio(fg,bg);
    if(r<3){
      bad.push({ text: txt.slice(0,24), cls: (el.className||'').toString().slice(0,60),
        fg: st.color, bg: 'rgb('+bg.r+','+bg.g+','+bg.b+')', ratio: Math.round(r*10)/10 });
      if(bad.length>=12) break;
    }
  }
  return JSON.stringify({ bad, total: els.length });
})()
`;

const tab = await newTab('about:blank');
const c = await connect(tab.webSocketDebuggerUrl);
await c.send('Page.enable');
await c.send('Runtime.enable');

// 先设浅色
await c.send('Page.navigate', { url: BASE + '/' });
await new Promise((r) => setTimeout(r, 2500));
await c.send('Runtime.evaluate', { expression: "localStorage.setItem('openlog.theme','light')" });

const results = [];
for (const p of PAGES) {
  await c.send('Page.navigate', { url: BASE + p });
  await new Promise((r) => setTimeout(r, 2200));
  const r = await c.send('Runtime.evaluate', { expression: AUDIT_JS, returnByValue: true });
  let data = { bad: [], total: 0 };
  try { data = JSON.parse(r.result?.result?.value || '{}'); } catch { /* 页面异常 */ }
  results.push({ page: p, bad: data.bad || [], total: data.total || 0 });
  process.stdout.write(`  ${p.padEnd(14)} 元素 ${String(data.total||0).padStart(4)} | 低对比 ${(data.bad||[]).length}\n`);
}

c.close();
await fetch(`${CDP}/json/close/${tab.id}`);

console.log('\n=== 低对比明细（< 3:1，浅色模式下读不清）===');
let n = 0;
for (const r of results) {
  for (const b of r.bad) {
    n++;
    if (n > 30) break;
    console.log(`  [${r.page}] "${b.text}" ratio=${b.ratio} fg=${b.fg} bg=${b.bg}`);
    console.log(`           class: ${b.cls}`);
  }
}
if (n === 0) console.log('  ✅ 没有低于 3:1 的文本');
