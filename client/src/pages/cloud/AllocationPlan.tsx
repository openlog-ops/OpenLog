import { useState } from 'react';
import { type TableColumn, type TableQueryConfig, useClientTable, cycleSort, compareTableValues, TableToolbar, SortTh, TablePager } from './tableQuery';
import { apiFetch } from '../../api/client';
import AllocationAssistant from './AllocationAssistant';
import { compare } from './allocation-assistant-api';
import TaskSizing from './TaskSizing';
import { TableSkeleton } from './Skeleton';

type Capacity = { gpu: number | null; cpu: number | null; memory: number | null };
type Node = { id: string; status: string; usedGpu: number | null; cap: Capacity; workloads?: string[]; free: Capacity | null };
type Spec = { role: string; replicas: number; gpu: number; cpu: number; memory: number; targets: string[] };
type Plan = { status: 'unknown' | 'wait' | 'candidate'; reason: string; placements: string[] };
type Task = { id: string; name: string | null; owner?: string; status?: string; type?: string; gpu?: number; nodes?: string[];
  position?: number; reason?: string; specs?: Spec[] | null; plan?: Plan };
type Snapshot = { snapshotId:string; scope: string; demo?: boolean; sampledAt: string; capacity: number | null; used: number | null; free: number | null;
  reservePolicy:{nodeId:string; revision:number}; protectedId: string; nodes: Node[]; queue: Task[]; active: Task[]; complete: { nodes: boolean; queue: boolean; active: boolean };
  draft?: { specs: Spec[]; plan: Plan } | null; follow?: Task | null };

const ALLOC_QUERY: TableQueryConfig = { prefix:'p', sortKeys:['id','freeGpu','freeCpu','freeMemory','status'], filters:[{ key:'view', label:'筛选', default:'all', options:[{value:'all',label:'全部节点'},{value:'free',label:'有 GPU 余量'},{value:'gpu16',label:'16 卡节点'}] }] };
const ALLOC_COLUMNS: TableColumn<Node>[] = [
  { key:'id', label:'节点', sortable:true, type:'string' },
  { key:'freeGpu', label:'卡', sortable:true, type:'number', sortValue:(n) => n.free?.gpu },
  { key:'freeCpu', label:'CPU', sortable:true, type:'number', sortValue:(n) => n.free?.cpu },
  { key:'freeMemory', label:'GiB', sortable:true, type:'number', sortValue:(n) => n.free?.memory },
  { key:'status', label:'状态', sortable:true, type:'string' },
];
const FIELDS = [['replicas', 'Worker 数'], ['gpu', '每 Worker 卡数'], ['cpu', '每 Worker CPU 核'], ['memory', '每 Worker 内存 GiB']] as const;
const button = 'rounded border border-dark-700 px-2.5 py-1 text-xs text-dark-300 hover:bg-dark-800 disabled:opacity-50';
const input = 'w-full rounded border border-dark-700 bg-dark-950 px-2 py-1.5 text-xs text-dark-100';
const value = (n: number | null | undefined) => n == null ? '未知' : Number(n.toFixed(2));
const labels = { unknown: '数据待核实', wait: '等待资源', candidate: '账面可安排，待 PAI 复核' };
export default function AllocationPlan() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [selected, setSelected] = useState('');
  const [assistant,setAssistant]=useState(false);
  const [draft, setDraft] = useState({ replicas: '1', gpu: '', cpu: '', memory: '' });
  const [followId, setFollowId] = useState('');
  const [checkedId, setCheckedId] = useState('');
  const [priorityJob, setPriorityJob] = useState('');
  const [priorityDraft, setPriorityDraft] = useState(false);
  const [assessedLane, setAssessedLane] = useState('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copyNotice, setCopyNotice] = useState('');
  const nodeTable = useClientTable(snap?.nodes || [], ALLOC_QUERY, {
    columns: ALLOC_COLUMNS, idOf: (n) => n.id, searchFields: [(n) => n.id],
    defaultComparator: (a, b) => compareTableValues(a.free?.gpu, b.free?.gpu, 'desc', 'number') || compareTableValues(a.id, b.id, 'asc', 'string'),
    filterFns: { view: (n, v) => v === 'free' ? (n.free?.gpu != null && n.free.gpu > 0) : v === 'gpu16' ? n.cap.gpu === 16 : true },
  });

  async function refresh(kind: 'snapshot' | 'draft' | 'follow' = 'snapshot') {
    setBusy(true);
    setError('');
    setCopyNotice('');
    const request = { priorityJobId: priorityJob, draftLane: priorityDraft ? 'priority' : 'ordinary', followId: kind === 'follow' ? followId.trim() : checkedId,
      ...(kind === 'draft' ? { draft } : {}) };
    try {
      const data = await apiFetch<Snapshot>('/api/cloud/aliyun/allocation-plan', { method: 'POST', body: JSON.stringify(request) });
      setAssessedLane(`${priorityJob}:${priorityDraft}`);
      setSnap(data);
      setSelected(data.reservePolicy.nodeId);
      setCheckedId(request.followId);
      return data;
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  async function saveNode(id:string, base:Snapshot) {
    await apiFetch('/api/cloud/aliyun/allocation-reserve', { method:'POST', body:JSON.stringify({snapshotId:base.snapshotId,nodeId:id,expectedRevision:base.reservePolicy.revision}) });
    const latest=await refresh();
    if (!latest) throw new Error('规则已保存，快照未刷新，请重新采集。');
    setCopyNotice('服务端保留规则已保存；不会停止已有任务，也不会修改 PAI。');
  }
  const protectedNode = snap?.nodes.find(n => n.id === selected);
  const unsaved = selected !== snap?.reservePolicy.nodeId;
  const dirty = unsaved || assessedLane !== `${priorityJob}:${priorityDraft}`;
  const protectedLabel = !selected ? '未设定' : !protectedNode?.free || !snap?.complete.nodes ? '占用或节点待核实'
    : protectedNode.free.gpu !== 16 ? '待腾出' : '账面 16 卡空闲 · 待 PAI 隔离及可调度验收';
  async function confirmSave() {
    if(!snap || !selected || !window.confirm('将此节点设为本配额共用的 16 卡高速通道？普通建单预检将避开它。不会修改云端。')) return;
    setBusy(true);setError('');
    try { await saveNode(selected,snap); } catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}
  }

  async function copy(specs: Spec[], plan: Plan, taskId?: string) {
    if (!snap) return;
    setBusy(true);setCopyNotice('');
    try {
      const data=await apiFetch<Snapshot>('/api/cloud/aliyun/allocation-plan', {method:'POST', body:JSON.stringify({
        priorityJobId:priorityJob, draftLane:priorityDraft?'priority':'ordinary', ...(taskId?{}:{draft}) })});
      const current=taskId?data.queue.find(t=>t.id===taskId):data.draft;
      if (data.scope!==snap.scope || !data.protectedId || data.reservePolicy.revision!==snap.reservePolicy.revision || current?.plan?.status!=='candidate' ||
          JSON.stringify(current.plan.placements)!==JSON.stringify(plan.placements) || JSON.stringify(current.specs)!==JSON.stringify(specs)) {
        setCopyNotice('节点余量、队列规格或共享规则已变化；未复制，请重新预检。');return;
      }
      await navigator.clipboard.writeText(JSON.stringify({ note: '仅供手工建单，提交前核实 PAI 可调度状态和拓扑', workers: specs.map(s => ({
        role: s.role, count: s.replicas, gpuPerWorker: s.gpu, cpuPerWorker: s.cpu, memoryGiBPerWorker: s.memory,
      })), candidateNodes: current.plan.placements, policyRevision:data.reservePolicy.revision }, null, 2));
      setCopyNotice('已按最新共享规则复核并复制建单参考');
    } catch { setCopyNotice('快照复核或复制失败，请刷新再试。'); }
    finally {setBusy(false);}
  }

  function planView(plan?: Plan, specs?: Spec[] | null, taskId?:string) {
    if (!plan || dirty) return <p className="text-xs text-dark-400">{unsaved ? '节点选择尚未保存，未生成该选择的正式建议。' : '请刷新快照生成建议。'}</p>;
    return <div className="mt-1 space-y-1 text-xs">
      <p className={plan.status === 'candidate' ? 'text-emerald-300' : 'text-amber-300'}>{labels[plan.status]}：{plan.reason}</p>
      {!!plan.placements.length && <p className="break-all text-dark-300">候选节点：{plan.placements.join('、')}</p>}
      {plan.status === 'candidate' && specs && <button type="button" className={button} disabled={busy || !!error} onClick={() => void copy(specs, plan, taskId)}>复制建单参考</button>}
    </div>;
  }

  return <section className="glass space-y-4 rounded-xl p-5" aria-label="分配计划">
    <header className="flex flex-wrap items-start justify-between gap-2">
      <div><h2 className="text-sm font-semibold text-dark-200">分配计划</h2>
        <p className="mt-1 text-xs text-dark-400">根据 PAI 实际任务与节点申请量预检，由管理员在控制台建单。不自动创建、抢占或释放。</p></div>
      <div className="flex flex-wrap gap-2"><button type="button" className={button} disabled={busy} onClick={async()=>{if(await refresh())setAssistant(true);}}>让运维助手规划</button>
      <button type="button" className={button} onClick={() => void refresh()} disabled={busy}>{busy ? '采集并核算中…' : '刷新快照并生成计划'}</button></div>
    </header>
    {assistant && snap && <AllocationAssistant snapshot={snap} releaseNotes={snap.active.filter(t=>notes[t.id]?.trim()).map(t=>`${t.name||t.id}：${notes[t.id]}`)} close={()=>setAssistant(false)} adopt={async old=>{
      const data=await apiFetch<Snapshot>('/api/cloud/aliyun/allocation-plan',{method:'POST',body:JSON.stringify({priorityJobId:priorityJob})});
      const checked=await compare(data.snapshotId,{nodeId:old.nodeId});
      const now=checked.scenarios[0];
      if(data.scope!==snap.scope || !checked.reviewable || !now || JSON.stringify(now)!==JSON.stringify(old)) throw new Error('资源或排队条件已变化，本次未采纳。请关闭助手并重新规划。');
      if (snap.reservePolicy.revision !== data.reservePolicy.revision) throw new Error('保留规则已被更新，请刷新并重新确认。');
      await saveNode(now.nodeId,data);
    }} />}
    {busy && !snap && <TableSkeleton rows={4} cols={3} />}
    {error && <p role="alert" className="text-xs text-red-300">{error}{snap ? '（下方显示上一次快照。）' : ''}</p>}
    {snap && <>
      <p className="text-xs text-dark-400">{snap.demo ? '演示数据 · ' : ''}采样：{new Date(snap.sampledAt).toLocaleString()} · 已分配 {value(snap.used)} / {value(snap.capacity)} 卡 · 配额未分配 {value(snap.free)} 卡 · 排队 {snap.complete.queue ? snap.queue.length : `未核全（已识别 ${snap.queue.length}）`}</p>
      {!snap.complete.nodes && <p className="text-xs text-amber-300">节点清单未核全，本轮不生成可安排建议。</p>}
      <label className="block max-w-xl space-y-1 text-xs text-dark-400">高速通道 · 保留一台完整 16 卡节点（全站普通分配计划共用；不是 PAI 硬预留）
        <select className={input} value={selected} disabled={busy} onChange={e => setSelected(e.target.value)}>
          <option value="">请选择节点</option>{snap.nodes.filter(n => n.cap.gpu === 16).map(n => <option key={n.id} value={n.id}>{n.id} · 余 {value(n.free?.gpu)} 卡</option>)}
        </select>
        <span className="block text-amber-300">{protectedLabel}{unsaved ? ' · 预览中，尚未保存' : ''}</span>
      </label>
      <div className="rounded border border-dark-700 p-3 text-xs text-dark-300 space-y-2">
        <p>服务端当前保留：<strong className="break-all">{snap.reservePolicy.nodeId || '未选定'}</strong> · 规则版本 {snap.reservePolicy.revision}</p>
        <button type="button" className={button} disabled={!!snap.demo || busy || !unsaved || !protectedNode || !snap.complete.nodes} onClick={()=>void confirmSave()}>保存共享高速节点</button>
        {protectedNode && <><p>腾空清单（{unsaved ? '候选节点' : '已选节点'}） · 当前 GPU 申请 {value(protectedNode.usedGpu)} 卡 · CPU / 内存余量 {value(protectedNode.free?.cpu)} 核 / {value(protectedNode.free?.memory)} GiB</p>
        {(protectedNode.workloads||[]).map(id=>{const t=snap.active.find(t=>t.id===id);return <p key={id} className="break-all">{t?.name || id} · {t?.type || '类型未核实'} · {t?.owner || '责任人待核实'} · {notes[id] || '结束时间待确认'}</p>;})}
        {snap.queue.filter(t=>t.specs?.some(w=>w.targets.length===1 && w.targets[0]===selected)).map(t=><p key={t.id} className="text-amber-300">排队绑定：{t.name || t.id} 已明确指定此节点，请确认用途；不要让普通任务补位。</p>)}
        <p className="text-dark-400">先阻止新占用，再逐项确认自然结束时间。只有实际释放才计入余量；页面不会判定云端硬隔离已生效。</p></>}
      </div>
      <label className="block max-w-xl space-y-1 text-xs text-dark-400">本轮高速任务（管理员指定；默认所有排队任务都按普通池评估）
        <select className={input} value={priorityJob} disabled={busy} onChange={e => setPriorityJob(e.target.value)}>
          <option value="">未指定高速任务</option>{snap.queue.map(t => <option key={t.id} value={t.id}>{t.name || t.id}</option>)}
        </select>
      </label>
      <div className="grid gap-4 xl:grid-cols-2">
        <div className="min-w-0 space-y-2"><h3 className="text-xs font-semibold text-dark-200">PAI 排队任务</h3>
          {!snap.queue.length && <p className="text-xs text-dark-400">{snap.complete.queue ? '当前可见范围没有排队任务。' : '尚未读到可确认的排队任务。'}</p>}
          {snap.queue.map(t => <article key={t.id} className="space-y-1 rounded border border-dark-700/60 p-2">
            <p className="break-words text-xs text-dark-200">{t.position != null ? `第 ${t.position} 位 · ` : ''}{t.name || t.id} · {t.status || '状态未知'}</p>
            {t.specs?.map((s,i) => <p key={i} className="break-words text-xs text-dark-400">{s.replicas} × {s.role || 'Worker'}：每个 {s.gpu} 卡 / {s.cpu} 核 / {s.memory} GiB{s.targets.length ? ` · 指定 ${s.targets.join('、')}` : ''}</p>)}
            {t.reason && <p className="break-words text-xs text-dark-400">PAI 原因：{t.reason}</p>}
            {planView(t.plan, t.specs,t.id)}
          </article>)}
          <p className="text-xs text-dark-400">各条建议独立评估，不代表同时可建；完成一条后刷新再建下一条。</p>
        </div>
        <div className="min-w-0 overflow-auto"><h3 className="mb-2 text-xs font-semibold text-dark-200">节点账面余量</h3>
            <TableToolbar prefix="p" testPrefix="allocationNodes" state={nodeTable.state} update={nodeTable.update} searchPlaceholder="搜索节点 ID" filters={ALLOC_QUERY.filters} sortOptions={ALLOC_COLUMNS.map((c) => ({ key: c.key, label: c.label }))} defaultSortLabel="空闲 GPU DESC（未知置后）→ 节点 ID ASC" />
            <table className="w-full text-left text-xs text-dark-300" aria-label="分配计划·节点账面余量">
              <caption className="sr-only">分配计划·节点账面余量</caption>
              <thead><tr className="text-dark-400">
                {ALLOC_COLUMNS.map((c) => <SortTh key={c.key} prefix="allocationNodes" label={c.label} sortKey={c.key} state={nodeTable.state} onSort={(k) => nodeTable.update({ ...cycleSort(nodeTable.state, k), page: 1 })} num={c.type === 'number'} />)}
              </tr></thead>
              <tbody>
                {nodeTable.view.rows.length === 0 && (<tr><td colSpan={5} className="py-4 text-center text-[11px] text-dark-500">没有匹配的数据<button type="button" className="ml-2 text-sky-300 underline" onClick={() => nodeTable.update({ q: '', filters: { view: 'all' }, page: 1 })}>清除筛选</button></td></tr>)}
                {nodeTable.view.rows.map(n => <tr key={n.id} className="border-t border-dark-800"><td className="break-all py-1.5">{n.id}{n.id === selected ? ' · 高速' : ''}</td><td>{value(n.free?.gpu)}</td><td>{value(n.free?.cpu)}</td><td>{value(n.free?.memory)}</td><td>{n.status}</td></tr>)}
              </tbody>
            </table>
            <TablePager prefix="allocationNodes" state={nodeTable.state} update={nodeTable.update} matched={nodeTable.view.matched} total={nodeTable.view.total} pages={nodeTable.view.pages} page={nodeTable.view.page} start={nodeTable.view.start} end={nodeTable.view.end} title="分配计划·节点账面余量" />
          <p className="mt-2 text-xs text-dark-400">余量按节点可分配量减去已读到的 Pod 申请量。Ready 不等于可调度，未核实预留和拓扑。</p>
        </div>
      </div>
      <div className="grid gap-4 border-t border-dark-800 pt-3 xl:grid-cols-2">
        <form className="space-y-2" onSubmit={e => { e.preventDefault(); void refresh('draft'); }}>
          <h3 className="text-xs font-semibold text-dark-200">待建任务 · 手工预检</h3>
          <TaskSizing onApply={d=>{setDraft(d);setSnap(prev=>prev?{...prev,draft:null}:prev);setCopyNotice('已填入待建草稿，请按实际规格重新预检。');}} />
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">{FIELDS.map(([k,label]) => <label key={k} className="text-xs text-dark-400">{label}<input required type="number" min={k === 'gpu' ? 0 : k === 'memory' ? 0.01 : 1} step={k === 'memory' ? 'any' : '1'} className={input} value={draft[k]} onChange={e => setDraft({ ...draft, [k]: e.target.value })} /></label>)}</div>
          <label className="block text-xs text-dark-400"><input type="checkbox" checked={priorityDraft} disabled={busy} onChange={e => setPriorityDraft(e.target.checked)} /> 待建任务走高速通道（16 卡整节点，32 卡需再有一台空闲整节点）</label>
          <button className={button} disabled={busy}>按实际规格预检</button>
          {snap.draft && (FIELDS.every(([k]) => Number(draft[k]) === snap.draft?.specs[0]?.[k]) ? planView(snap.draft.plan, snap.draft.specs) : <p className="text-xs text-dark-400">规格已修改，请重新预检。</p>)}
        </form>
        <form className="space-y-2" onSubmit={e => { e.preventDefault(); void refresh('follow'); }}>
          <h3 className="text-xs font-semibold text-dark-200">建单后回读</h3>
          <label className="block text-xs text-dark-400">PAI 任务 ID<input required className={input} value={followId} onChange={e => setFollowId(e.target.value)} /></label>
          <button className={button} disabled={busy}>查询当前状态和落点</button>
          {checkedId && checkedId === followId.trim() && <p className="break-words text-xs text-dark-300">{snap.follow ? `${snap.follow.name || snap.follow.id} · ${snap.follow.status || '状态未知'} · 实际落点：${snap.follow.nodes?.join('、') || '未观测到'}` : '当前可见的排队和已出队清单中未查到该任务。'}</p>}
        </form>
      </div>
      <details className="border-t border-dark-800 pt-3 text-xs text-dark-300">
        <summary className="cursor-pointer">已出队负载与计划释放备注（{snap.active.length}{snap.complete.active ? '' : '，未核全'}）</summary>
        <p className="my-2 text-dark-400">备注只在当前页面保留，不改变任何资源余量，也不预测等待时间。</p>
        <ul className="max-h-72 space-y-2 overflow-auto">{snap.active.map(t => <li key={t.id} className="flex flex-wrap items-center gap-2 break-all">
          <span className="flex-1">{t.name || t.id} · {t.status || '未知'} · {value(t.gpu)} 卡 · {t.nodes?.join('、') || '节点未核实'}</span>
          <input className={`${input} w-40`} aria-label={`计划释放：${t.name || t.id}`} placeholder="释放时间未知" value={notes[t.id] || ''} onChange={e => setNotes({ ...notes, [t.id]: e.target.value })} />
        </li>)}</ul>
      </details>
      {copyNotice && <p role="status" className="text-xs text-dark-400">{copyNotice}</p>}
    </>}
  </section>;
}
