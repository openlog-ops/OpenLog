import { useEffect, useRef, useState } from 'react';
import { compare, type PlannerContext, type Result, type Choice } from './allocation-assistant-api';

const btn='rounded border border-dark-700 px-3 py-1.5 text-xs text-dark-200 hover:bg-dark-800 disabled:opacity-40';
const field='block w-full rounded border border-dark-700 bg-dark-950 px-2 py-1.5 text-xs text-dark-200';
const label:Record<string,string>={wait:'排队',unknown:'待核实',candidate:'账面匹配'};

export default function AllocationAssistant({snapshot, releaseNotes, close, adopt}:{snapshot:PlannerContext;releaseNotes:string[];close:()=>void;adopt:(s:Choice)=>Promise<void>}) {
  const [node,setNode]=useState(''); const [task,setTask]=useState(''); const [gpu,setGpu]=useState('');
  const [focus,setFocus]=useState('summary'); const [result,setResult]=useState<Result|null>(null);
  const [busy,setBusy]=useState(false); const [modelBusy,setModelBusy]=useState(false); const [saving,setSaving]=useState(false);
  const [error,setError]=useState(''); const [picked,setPicked]=useState(''); const [text,setText]=useState('');
  const closeButton=useRef<HTMLButtonElement>(null);
  useEffect(()=>{ const origin=document.activeElement as HTMLElement|null;closeButton.current?.focus();return ()=>origin?.focus(); },[]);
  useEffect(()=>{
    let current=true; setBusy(true);setResult(null);setPicked('');setText('');setError('');
    compare(snapshot.snapshotId,{nodeId:node,taskId:task,gpu:gpu?Number(gpu):null,focus}).then(r=>{if(current){setResult(r);setPicked(r.scenarios[0]?.nodeId||'');}})
      .catch(e=>{if(current)setError(e.message);}).finally(()=>{if(current)setBusy(false);});return ()=>{current=false;};
  },[snapshot.snapshotId,node,task,gpu,focus]);
  const choice=result?.scenarios.find(s=>s.nodeId===picked);
  const nodeLabel=(id:string)=>`N${1+snapshot.nodes.findIndex(n=>n.id===id)}`;
  const disabled=busy||modelBusy||saving;
  async function explain() {setModelBusy(true);setError('');setText('');try { const r=await compare(snapshot.snapshotId,{nodeId:picked,taskId:task,gpu:gpu?Number(gpu):null,focus,explain:true});setText(r.explanation||'无模型回复'); } catch(e){setError(e instanceof Error?e.message:String(e));}finally{setModelBusy(false);} }
  return <div className="fixed inset-0 z-50 flex justify-end bg-black/50" onClick={()=>{if(!saving)close();}}>
    <aside role="dialog" aria-modal="true" aria-label="运维助手 · 分配规划" onClick={e=>e.stopPropagation()} onKeyDown={e=>{if(e.key==='Escape'&&!saving)close(); if(e.key==='Tab'){const items=Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled)'));const first=items[0],last=items[items.length-1];if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus();}}}} className="h-full w-full max-w-xl space-y-4 overflow-y-auto bg-dark-950 p-5 shadow-xl">
      <header className="flex justify-between gap-2"><div><h2 className="font-semibold text-dark-100">运维助手 · 分配规划</h2><p className="text-xs text-dark-400">快照 {new Date(snapshot.sampledAt).toLocaleTimeString()} · 只读模拟</p></div><button ref={closeButton} className={btn} onClick={close} disabled={saving}>关闭</button></header>
      <p className="text-xs text-dark-400">先排除与普通任务指定节点冲突的选择，再比较独立预检结果与空闲卡数。候选不等于已预留；没有释放证据时不预测开始时间。</p>
      <fieldset disabled={disabled} className="grid gap-2 sm:grid-cols-2"><label className="text-xs">如果保留这个节点？<select className={field} value={node} onChange={e=>setNode(e.target.value)}><option value="">比较所有 16 卡节点</option>{snapshot.nodes.filter(n=>n.cap.gpu===16).map(n=><option key={n.id} value={n.id}>{nodeLabel(n.id)} · {n.id}</option>)}</select></label>
      <label className="text-xs">如果调整这个任务？<select className={field} value={task} onChange={e=>{setTask(e.target.value);setGpu('');}}><option value="">按当前任务规格</option>{snapshot.queue.map((t,i)=><option key={t.id} value={t.id}>Q{i+1} · {t.name||t.id}</option>)}</select></label>
      {task && <label className="text-xs">模拟每 Worker 卡数<select className={field} value={gpu} onChange={e=>setGpu(e.target.value)}><option value="">不修改</option>{[1,2,4,8,16].map(n=><option key={n}>{n}</option>)}</select></label>}
      <label className="text-xs">希望助手解释什么？<select className={field} value={focus} onChange={e=>setFocus(e.target.value)}><option value="summary">推荐方案及下一步</option><option value="queue">为什么任务还要等？</option><option value="reserve">保留整节点有哪些冲突？</option></select></label></fieldset>
      {releaseNotes.length>0 && <details className="text-xs text-dark-400"><summary>管理员释放备注（仅本地，不计入容量）</summary>{releaseNotes.map((n,i)=><p key={i}>{n}</p>)}</details>}
      {busy && <p role="status">正在核算…</p>}{error && <p role="alert" className="text-xs text-amber-300">{error}</p>}
      {result && <><h3 className="text-sm font-medium">规则引擎 · 候选方案</h3><div className="flex flex-wrap gap-2">{result.scenarios.map((s,i)=><button className={btn} disabled={disabled} aria-pressed={picked===s.nodeId} key={s.nodeId} onClick={()=>{setPicked(s.nodeId);setText('');setError('');}}>{picked===s.nodeId?'✓ ':''}{nodeLabel(s.nodeId)}{i===0 && !node?' · 首选比较':''}</button>)}</div>{!choice && <p className="text-xs">没有可比较的 16 卡候选节点。</p>}</>}
      {choice && <><div className="space-y-2 rounded-lg border border-dark-700 p-3 text-xs"><p className="break-all">{nodeLabel(choice.nodeId)} · {choice.nodeId} · 账面余 {choice.freeGpu??'未知'} 卡</p><p>指定节点冲突 {choice.conflicts} 个 · 独立预检匹配 {choice.candidates} 个（不代表同时可建）</p>{choice.results.map((r,i)=><p key={r.taskId}><strong>Q{i+1} · {label[r.status]}</strong> {r.conflict?'与普通任务的指定节点冲突。':''}{r.reason}</p>)}</div>
      <p className="text-xs text-dark-400">仅在点击后向已配置的模型发送匿名编号、资源数字与规则结论；不发送任务名、节点名、凭证或备注。</p>
      <button className={btn} onClick={()=>void explain()} disabled={disabled}>{modelBusy?'模型解读中…':'AI 解读当前方案'}</button>
      {text && <p className="whitespace-pre-wrap rounded-lg bg-dark-900 p-3 text-sm text-dark-200">{text}</p>}
      <div className="border-t border-dark-700 pt-3"><button className={btn} disabled={disabled||result?.hypothetical||!result?.reviewable||!choice.ready||choice.freeGpu==null} onClick={async()=>{setSaving(true);setError('');try{await adopt(choice);close();}catch(e){setError(e instanceof Error?e.message:String(e));}finally{setSaving(false);}}}>复核并保存为共享高速节点</button><p className="mt-1 text-xs text-dark-400">将更新 BitLog 此配额的共享保留规则，不修改 PAI。假设改卡的结果只用于对比，不可采纳为实际规格。</p></div></>}
    </aside></div>;
}
