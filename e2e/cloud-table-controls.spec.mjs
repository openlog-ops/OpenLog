/** #419/#421 产品级表格交互 E2E：真实 React 页面 + mock API。 */
import { test, expect } from '@playwright/test';
const GP7V='quota-gp7v';
const QUOTAS=[{id:GP7V,name:'demo-quota',gpuType:'GP7V',gpuSpec:'GP7V',gpuMemory:96,cards:96,isDefault:true,resourceGroupIds:['rg-1'],resourceType:'Lingjun'}];
const pad=(n,w=3)=>String(n).padStart(w,'0');
const nodes=(n=25)=>Array.from({length:n},(_,i)=>({nodeId:`node-demo-mg${pad(i,4)}-node`,allocatedCards:12,totalCards:16,remainingCards:4,sampledCards:12,zeroUtilCards:i%5===0?2:0,avgUtilization:i%7===0?null:40+i%5*10,gpuType:'GP7V',gpuUsed:12,gpuAvailable:4,gpuTotal:16,cpuUsed:100,cpuTotal:200,memUsedGiB:500,memTotalGiB:1000,tasks:2,instances:1}));
const workloads=(n=25)=>Array.from({length:n},(_,i)=>({id:`wl-${pad(i)}`,name:i===12?'wl-012 特殊任务':`工作负载 ${pad(i)}`,type:i%4===0?'dlc':'dsw',status:i%5===0?'Queuing':'Running',gpuCards:(i%6+1)*2,queuePosition:i%5===0?i+1:null,user:i%2?'alice':'bob',quotaId:GP7V}));
const attribution=(n=25)=>{const byWorkload=Array.from({length:n},(_,i)=>({workloadId:`wl-${pad(i)}`,workloadName:`归因负载 ${pad(i)}`,userName:i%2?'alice':'bob',workloadType:i%4===0?'dlc':'dsw',idleCards:4+(i%4)*2,sampledCards:8,avgUtilization:40,nodes:['node']}));return{ok:true,summary:{totalCards:400,idleCards:byWorkload.reduce((s,w)=>s+w.idleCards,0),attributedCards:byWorkload.reduce((s,w)=>s+w.idleCards,0),unattributedCards:0,workloadsWithIdle:n},byWorkload,byUser:[],stale:false,dataAgeMinutes:2,thresholdMinutes:10,nodeCount:25,workloadCount:n,podCount:40,cached:false};};
const forecast=()=>({ok:true,headroom:{totalCards:400,allocatedCards:300,requestedCards:300,effectiveCards:280,nominalIdle:100,freeCards:100,reclaimableIfRightSized:60,dataCoverage:0.9},users:[],tasks:Array.from({length:15},(_,i)=>({workloadId:`wl-${pad(i)}`,name:`预估 ${pad(i)}`,user:'alice',type:'dsw',gpuCards:4,steadyUtilization:40,suggestedCards:2,wasteCards:2+i%3,confidence:'medium'})),explanation:{method:'recent60m',target:'dsw',limitation:'需验证'}});
const allocation=()=>{const ns=nodes(20);return{snapshotId:'snap-1',scope:'demo',sampledAt:new Date().toISOString(),capacity:400,used:300,free:100,reservePolicy:{nodeId:'',revision:1},protectedId:'',nodes:ns.map(n=>({id:n.nodeId,status:'Ready',usedGpu:n.gpuUsed,cap:{gpu:16,cpu:200,memory:1000},workloads:[],free:{gpu:n.remainingCards,cpu:80,memory:400}})),queue:[],active:[],complete:{nodes:true,queue:true,active:true},draft:null,follow:null};};
const reports=(n=25)=>Array.from({length:n},(_,i)=>({id:`rpt-${pad(i)}`,kind:i%2?'pai':'dsw',day:`2026-12-${pad(25-i,2)}`,title:`日报 ${pad(i)}`,markdown:'# hi',updated_at:1766500000-i}));
async function setup(page, requests){
  const state={failRecentNext:false,stateHasNodes:false};
  const jobs=(n=25)=>Array.from({length:n},(_,i)=>({id:`dlc-${pad(i)}`,name:i%5===0?`alpha-${pad(i)}`:`作业 ${pad(i)}`,status:i%6===0?'Failed':'Succeeded',gpuCards:(i%4+1)*2,effectiveAt:`2026-12-${pad(25-i,2)}T00:00:00Z`}));
  await page.route((url)=>url.pathname.startsWith('/api/'),async route=>{
    const u=new URL(route.request().url()); const p=u.pathname; const qs=u.searchParams;
    requests.push({path:p,query:u.search,body:route.request().postData()?(()=>{try{return JSON.parse(route.request().postData())}catch{return null}})():null});
    let body={ok:true};
    if(p==='/api/auth/me') body={user:{id:'u1',username:'admin',displayName:'管理员',role:'root'},isRoot:true,permissions:['cloud.view','cloud.operate'],kind:'user'};
    else if(p==='/api/cloud/aliyun/quotas') body={ok:true,quotas:QUOTAS};
    else if(p==='/api/cloud/aliyun/state') body={available:true,at:new Date().toISOString(),quotas:QUOTAS.map(q=>({quotaName:q.name,quotaId:q.id,gpuUsed:72,gpuTotal:96,cpuUsed:100,cpuTotal:200,memUsedGiB:500,memTotalGiB:1000})),nodes:state.stateHasNodes ? nodes().map(n=>({node:n.nodeId,gpuType:n.gpuType,gpuUsed:n.gpuUsed,gpuAvailable:n.gpuAvailable,gpuTotal:n.gpuTotal,cpuUsed:n.cpuUsed,cpuTotal:n.cpuTotal,memUsedGiB:n.memUsedGiB,memTotalGiB:n.memTotalGiB,tasks:n.tasks,instances:n.instances})) : [],instances:Array.from({length:25},(_,i)=>({instanceId:`inst-${pad(i)}`,name:`实例 ${pad(i)}`,type:i%3===0?'DLC':'DSW',status:i%3===0?'运行中':i%3===1?'已停止':'创建中',cards:4,cpuCores:16,memGiB:64,idleMinutes:i%6===0?null:20+i*10,node:'node',quotaId:GP7V})),warnings:[]};
    else if(p==='/api/cloud/aliyun/live') body={ok:true,quotaId:GP7V,source:'cms',credential:{accessKeyIdMasked:'***',isSts:false},allocatedCards:300,totalCards:400,utilizationPercent:70,window:{startTime:'2026-12-23T00:00:00Z',endTime:'2026-12-24T00:00:00Z',period:300},summary:{nodeCount:25,allocatedCardsSum:300,sampledCards:300,zeroUtilCards:10,zeroUtilRatio:0.03},waste:{zeroUtilCards:10,effectiveIdleCards:5},nodes:nodes(),nodeCapacityAt:new Date().toISOString(),stale:false,dataAgeMinutes:2,thresholdMinutes:10,cached:false};
    else if(p==='/api/cloud/aliyun/usage-daily') body={ok:true,days:30,timezone:'Asia/Shanghai',items:Array.from({length:30},(_,i)=>({day:`2026-12-${pad(i+1,2)}`,samples:288,idleCards:5,avgUtilization:60,seriesCount:20}))};
    else if(p==='/api/cloud/aliyun/workloads') body={ok:true,quotaId:GP7V,workloads:workloads(),complete:true,limit:1000,fetchedCount:25,totalCount:25,fetchedAt:new Date().toISOString()};
    else if(p==='/api/cloud/aliyun/recent-jobs'){ if(state.failRecentNext){state.failRecentNext=false;return route.fulfill({status:500,contentType:'application/json',body:JSON.stringify({ok:false,error:'mock 500'})});} let list=jobs(); const status=qs.get('status'); const q=(qs.get('q')||'').toLowerCase(); if(status&&status!=='all') list=list.filter(j=>j.status===status); if(q) list=list.filter(j=>j.name.toLowerCase().includes(q)||j.id.toLowerCase().includes(q)); const sort=qs.get('sort')||'time',order=qs.get('order')||'desc'; list.sort((a,b)=>{const key=sort==='name'?'name':sort==='cards'?'gpuCards':sort==='status'?'status':'effectiveAt';let c=String(a[key]).localeCompare(String(b[key]));if(order==='desc')c=-c;return c||a.id.localeCompare(b.id)}); const pageSize=Number(qs.get('pageSize')||10),pageNumber=Math.max(1,Number(qs.get('pageNumber')||1)); const matchedCount=list.length,totalPages=Math.max(1,Math.ceil(matchedCount/pageSize)),page=Math.min(pageNumber,totalPages); body={ok:true,workspaceId:'ws',pageNumber:page,pageSize,matchedCount,totalCount:25,hasMore:page<totalPages,jobs:list.slice((page-1)*pageSize,page*pageSize),complete:true,limit:2000,fetchedCount:25,sort,order,cached:false,stale:false}; }
    else if(p==='/api/cloud/aliyun/reports'){ let list=reports(); const kind=qs.get('kind'); const q=(qs.get('q')||'').toLowerCase(); if(kind&&kind!=='all') list=list.filter(r=>r.kind===kind); if(q) list=list.filter(r=>r.title.toLowerCase().includes(q)||r.day.includes(q)); const order=qs.get('order')==='asc'?'asc':'desc'; list.sort((a,b)=>(a.day.localeCompare(b.day)||a.updated_at-b.updated_at)*(order==='asc'?1:-1)); const limit=Number(qs.get('limit')||10),offset=Number(qs.get('offset')||0); body={ok:true,total:list.length,matched:list.length,limit,offset,sort:'day',order,q,items:list.slice(offset,offset+limit)}; }
    else if(p==='/api/cloud/aliyun/attribution') body=attribution();
    else if(p==='/api/cloud/aliyun/forecast') body=forecast();
    else if(p==='/api/cloud/aliyun/allocation-plan') body=allocation();
    else if(p==='/api/cloud/aliyun/instances/batch') body={ok:true,total:(route.request().postDataJSON()?.instanceIds||[]).length,succeeded:(route.request().postDataJSON()?.instanceIds||[]).length,failed:0,results:[]};
    else if(p==='/api/cloud/aliyun/culler-status') body={ok:true,items:[]};
    else if(p==='/api/cloud/aliyun/schedule/plan') body={ok:true,plans:[],queue:[],recommended:null,summary:{nodeCount:25,freeCardsNow:100,idleWorkloads:0,idleCards:0,queueLength:0},warnings:[]};
    else if(p==='/api/cloud/aliyun/policy') body={policy:null};
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
  });
  return state;
}
async function openCloud(page){ await page.addInitScript(()=>window.localStorage.setItem('openlog_token','e2e-token')); await page.goto(`http://127.0.0.1:5179/cloud?quota=${GP7V}`); await page.waitForSelector('[data-testid="quota-selector"]'); await page.waitForSelector('[data-testid="toolbar-workloads"]'); await page.waitForSelector('[data-testid="toolbar-recentJobs"]'); await page.waitForTimeout(700); }

test('产品表格：10 视图控件 + 键盘排序/aria/URL/刷新/back-forward + recent 报错保留 + reports 分页 + 归因跨页批量确认 + 实例状态', async ({ page }) => {
  const requests=[]; const state=await setup(page,requests); await openCloud(page);
  // 10 视图控件（含触发 forecast/allocation/attribution）
  await expect(page.locator('[data-testid="toolbar-live"]')).toBeVisible();
  await expect(page.locator('[data-testid="toolbar-workloads"]')).toBeVisible();
  await expect(page.locator('[data-testid="toolbar-recentJobs"]')).toBeVisible();
  await expect(page.locator('[data-testid="toolbar-instances"]')).toBeVisible();
  await expect(page.locator('[data-testid="toolbar-reports"]')).toBeVisible();
  await page.getByRole('button',{name:'刷新快照并生成计划'}).click(); await expect(page.locator('[data-testid="toolbar-allocationNodes"]')).toBeVisible();
  // live 键盘排序 + aria + URL
  const liveSort=page.locator('[data-testid="sort-btn-live-totalCards"]'); await liveSort.focus(); await page.keyboard.press('Enter'); await expect(liveSort.locator('xpath=ancestor::th')).toHaveAttribute('aria-sort','ascending'); await expect.poll(()=>page.url()).toContain('n_sort=totalCards'); await expect.poll(()=>page.url()).toContain('n_o=asc');
  // workloads 搜索 debounce + URL 刷新恢复
  await page.locator('[data-testid="search-workloads"]').fill('wl-012'); await page.waitForTimeout(400); await expect(page.locator('[data-testid="info-workloads"]')).toContainText('匹配 1 / 共 25 条'); await expect.poll(()=>page.url()).toContain('w_q=wl-012');
  await page.reload(); await page.waitForSelector('[data-testid="toolbar-workloads"]'); await page.waitForTimeout(400); await expect(page.locator('[data-testid="search-workloads"]')).toHaveValue('wl-012'); await page.locator('[data-testid="clear-workloads"]').click(); await page.waitForTimeout(200);
  // workloads 键盘三态/back-forward
  const wSort=page.locator('[data-testid="sort-btn-workloads-name"]'); await wSort.focus(); await page.keyboard.press('Enter'); await expect(page.locator('[data-testid="sort-workloads"]')).toHaveValue('name:asc'); await page.keyboard.press('Space'); await expect(page.locator('[data-testid="sort-workloads"]')).toHaveValue('name:desc');
  const descUrl=page.url(); await page.goBack(); await page.waitForTimeout(350); await expect.poll(()=>page.url()).not.toBe(descUrl); await page.goForward(); await page.waitForTimeout(350); await expect.poll(()=>page.url()).toBe(descUrl);
  // recent 服务端查询 + 500 保留旧行/错误提示
  await page.locator('[data-testid="search-recentJobs"]').fill('alpha'); await page.waitForTimeout(450); expect(requests.some(r=>r.path==='/api/cloud/aliyun/recent-jobs'&&r.query.includes('q=alpha')&&r.query.includes('sort=time'))).toBe(true); const beforeRows=await page.locator('[data-testid="recent-jobs"] tbody tr').count(); expect(beforeRows).toBeGreaterThan(0);
  state.failRecentNext=true; await page.locator('[data-testid="filter-recentJobs-status"]').selectOption('Failed'); await page.waitForTimeout(500); await expect(page.locator('[data-testid="recent-jobs"]')).toContainText('读取失败'); expect(await page.locator('[data-testid="recent-jobs"] tbody tr').count()).toBe(beforeRows);
  // reports 服务端分页/搜索
  await page.locator('[data-testid="next-reports"]').click(); await page.waitForTimeout(350); expect(requests.some(r=>r.path==='/api/cloud/aliyun/reports'&&r.query.includes('offset=10'))).toBe(true);
  await page.locator('[data-testid="search-reports"]').fill('日报'); await page.waitForTimeout(400); expect(requests.some(r=>r.path==='/api/cloud/aliyun/reports'&&r.query.includes('q='))).toBe(true);
  // 实例状态筛选（中文导入状态→Running）与空态单行
  const instSection=page.locator('[data-testid="toolbar-instances"]').locator('xpath=..');
  await page.locator('[data-testid="filter-instances-status"]').selectOption('Running'); await page.waitForTimeout(150); const instRows=instSection.locator('tbody tr');
  expect(await instRows.count()).toBeGreaterThan(0); await expect(instRows.first()).toContainText('Running');
  await page.locator('[data-testid="filter-instances-status"]').selectOption('Deleted'); await page.waitForTimeout(150); expect(await instSection.locator('tbody tr').count()).toBe(1);
  await page.locator('[data-testid="clear-instances"]').click();
  // 归因：跨页选择 + 批量确认 dialog a11y/cancel/confirm
  await page.locator('button').filter({hasText:'归因'}).first().click(); await page.waitForSelector('[data-testid="toolbar-attribution"]'); await page.waitForTimeout(300);
  await page.getByRole('button',{name:'生成预估'}).click(); await expect(page.locator('[data-testid="toolbar-forecast"]')).toBeVisible();
  await page.locator('[data-testid="select-page-attribution"]').click(); await page.locator('[data-testid="next-attribution"]').click(); await page.waitForTimeout(200); await page.locator('[data-testid="select-page-attribution"]').click();
  const selInfo=page.locator('[data-testid="selected-info-attribution"]'); const selText=await selInfo.textContent(); const m=selText?.match(/已选 (\d+) 个/); expect(m).toBeTruthy(); const selectedCount=Number(m[1]); expect(selectedCount).toBeGreaterThan(0);
  await page.locator('[data-testid="batch-stop-attribution"]').click(); await expect(page.locator('[role="dialog"]')).toBeVisible();
  for(let i=0;i<10;i++){ await page.keyboard.press('Tab'); expect(await page.evaluate(()=>!!document.activeElement?.closest('[role="dialog"]'))).toBe(true); }
  await page.keyboard.press('Escape'); await expect(page.locator('[role="dialog"]')).toHaveCount(0); await expect(selInfo).toContainText(`已选 ${selectedCount} 个`);
  await page.locator('[data-testid="batch-stop-attribution"]').click(); await page.locator('[role="dialog"] button').filter({hasText:/确认停止/}).click(); await page.waitForTimeout(400);
  await expect(selInfo).toContainText('已选 0 个'); const batchReq=requests.find(r=>r.path==='/api/cloud/aliyun/instances/batch'&&r.body); expect(batchReq).toBeTruthy(); expect((batchReq.body.instanceIds||[]).length).toBe(selectedCount);
  // state 模式：有导入 state 节点时渲染 state 节点表（live 合并表不叠加）
  state.stateHasNodes=true; await page.reload(); await page.waitForSelector('[data-testid="toolbar-stateNodes"]',{timeout:15000}); await expect(page.locator('[data-testid="toolbar-stateNodes"]')).toBeVisible();
});
test('产品 320px：无页面横向溢出 + 关键触控控件≥40px + 截图', async ({ page }) => {
  await page.setViewportSize({width:320,height:700}); const requests=[]; await setup(page,requests); await openCloud(page);
  const toggle=page.locator('[data-testid="live-nodes-toggle"]'); if(await toggle.count()) await toggle.click();
  await page.waitForSelector('[data-testid="toolbar-live"]');
  const m=await page.evaluate(()=>{ const controls=[...document.querySelectorAll('[data-testid="toolbar-live"] button,[data-testid="toolbar-live"] select,[data-testid="toolbar-live"] input,[data-testid="live-nodes-table-wrap"] thead button')].filter(e=>e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0).map(e=>Math.round(e.getBoundingClientRect().height)); return {docW:document.documentElement.scrollWidth,innerW:window.innerWidth,minCtrl:controls.length?Math.min(...controls):0}; });
  expect(m.docW).toBeLessThanOrEqual(m.innerW+1); expect(m.minCtrl).toBeGreaterThanOrEqual(40);
  await page.screenshot({path:'/Users/supre/Documents/tmp/openlog-product-table-evidence-20261224/mobile-320-table-controls-fullpage.png',fullPage:true});
  expect(m.docW).toBeLessThanOrEqual(m.innerW+1); expect(m.minCtrl).toBeGreaterThanOrEqual(40);
});

test('#423 活跃工作负载 UI：sticky 表头/select 箭头/搜索宽度/多断点无溢出', async ({ page }) => {
  const requests=[]; await setup(page,requests); await openCloud(page);
  const tool=page.locator('[data-testid="toolbar-workloads"]');
  await expect(tool).toBeVisible();
  const m=await page.evaluate(()=>{
    const t=document.querySelector('[data-testid="toolbar-workloads"]'); const s=document.querySelector('[data-testid="search-workloads"]');
    const selects=[...document.querySelectorAll('[data-testid="toolbar-workloads"] select,[data-testid="pagesize-workloads"]')];
    const sr=s?.getBoundingClientRect(), tr=t?.getBoundingClientRect();
    const ctrl=[...document.querySelectorAll('[data-testid="toolbar-workloads"] input,[data-testid="toolbar-workloads"] select,[data-testid="toolbar-workloads"] button')].map(e=>e.getBoundingClientRect());
    return { searchW: Math.round(sr?.width||0), toolbarOverflow: t ? t.scrollWidth > t.clientWidth + 1 : null, controlOutside: ctrl.some(r=>tr ? (r.left < tr.left-1 || r.right > tr.right+1) : true), selectPadding: selects.map(e=>parseFloat(getComputedStyle(e).paddingRight||'0')), selectBg: selects.map(e=>getComputedStyle(e).backgroundImage), sameRow: [document.querySelector('[data-testid="search-workloads"]'),document.querySelector('[data-testid="filter-workloads-type"]'),document.querySelector('[data-testid="sort-workloads"]'),document.querySelector('[data-testid="clear-workloads"]')].map(e=>Math.round(e.getBoundingClientRect().top)) };
  });
  expect(m.searchW).toBeGreaterThanOrEqual(200); expect(m.searchW).toBeLessThanOrEqual(280);
  expect(m.toolbarOverflow).toBe(false); expect(m.controlOutside).toBe(false);
  expect(Math.min(...m.selectPadding)).toBeGreaterThanOrEqual(24); expect(m.selectBg.every(b=>b.includes('data:image/svg+xml'))).toBe(true);
  expect(Math.max(...m.sameRow)-Math.min(...m.sameRow)).toBeLessThanOrEqual(2);
  // sticky 表头 + 页面 scrollY 不变
  const before=await page.evaluate(()=>{ const w=document.querySelector('[data-testid="workloads-table-scroll"]'); const th=w?.querySelector('thead th'); return {top:Math.round(th?.getBoundingClientRect().top||0), scrollY:Math.round(window.scrollY), scrollable:(w?.scrollHeight||0)>(w?.clientHeight||0)}; });
  expect(before.scrollable).toBe(true);
  await page.evaluate(()=>{ const w=document.querySelector('[data-testid="workloads-table-scroll"]'); if(w) w.scrollTop=Math.round(w.clientHeight*0.5); }); await page.waitForTimeout(120);
  const after=await page.evaluate(()=>{ const w=document.querySelector('[data-testid="workloads-table-scroll"]'); const th=w?.querySelector('thead th'); return {top:Math.round(th?.getBoundingClientRect().top||0), scrollY:Math.round(window.scrollY), scrolled:(w?.scrollTop||0)}; });
  expect(after.scrolled).toBeGreaterThan(0); expect(Math.abs(after.top-before.top)).toBeLessThanOrEqual(1); expect(after.scrollY).toBe(before.scrollY);
  // 断点：无页面横向溢出；<=640 搜索整行/触控≥40
  for(const width of [1920,1600,1440,1024,768,390,375,320]){
    await page.setViewportSize({width,height:900}); await page.reload(); await page.waitForSelector('[data-testid="toolbar-workloads"]'); await page.waitForTimeout(250);
    const r=await page.evaluate(()=>{ const t=document.querySelector('[data-testid="toolbar-workloads"]'); const s=document.querySelector('[data-testid="search-workloads"]'); const ctrls=[...document.querySelectorAll('[data-testid="toolbar-workloads"] input,[data-testid="toolbar-workloads"] select,[data-testid="toolbar-workloads"] button,[data-testid="pagesize-workloads"]')].filter(e=>e.getBoundingClientRect().width>0); return {docW:document.documentElement.scrollWidth,innerW:window.innerWidth,toolbarOverflow:t?t.scrollWidth>t.clientWidth+1:false,searchW:Math.round(s?.getBoundingClientRect().width||0),toolbarContentW:t?Math.round(t.clientWidth-parseFloat(getComputedStyle(t).paddingLeft)-parseFloat(getComputedStyle(t).paddingRight)):0,minCtrl:Math.min(...ctrls.map(e=>Math.round(e.getBoundingClientRect().height)))}; });
    expect(r.docW,`doc width ${width}`).toBeLessThanOrEqual(r.innerW+1); expect(r.toolbarOverflow,`toolbar overflow ${width}`).toBe(false); if(width<=640) expect(r.minCtrl,`touch ${width}`).toBeGreaterThanOrEqual(40);
    if(width<=390) expect(Math.abs(r.searchW-r.toolbarContentW)).toBeLessThanOrEqual(2);
  }
});
