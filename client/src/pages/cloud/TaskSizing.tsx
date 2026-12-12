import { useEffect, useState } from 'react';
import { apiJson } from '../../api/client';

type Draft = { replicas:string; gpu:string; cpu:string; memory:string };
type Candidate = { id:string; label:string; replicas:number; gpu:number; cpu:number; memory:number };
type Result = { candidates:Candidate[]; confidence:string; notes:string[] };
const base = '/api/cloud/aliyun/task-sizing';
const fields = [['replicas','Worker 数',1,64], ['gpu','每 Worker GPU 卡',0,16], ['cpu','每 Worker CPU 核',1,1024], ['memory','每 Worker 主机内存 GiB',1,4096]] as const;
const input = 'block w-full rounded border border-dark-700 bg-dark-950 px-2 py-1.5 text-dark-100';
const btn = 'rounded border border-dark-700 px-3 py-1.5 text-dark-200 hover:bg-dark-800 disabled:opacity-40';
const draftOf = (c:Candidate):Draft => ({ replicas:String(c.replicas), gpu:String(c.gpu), cpu:String(c.cpu), memory:String(c.memory) });

export default function TaskSizing({onApply}:{onApply:(d:Draft)=>void}) {
  const [description,setDescription] = useState('');
  const [source,setSource] = useState('');
  const [workers,setWorkers] = useState('1'), [gpu,setGpu] = useState('1');
  const [rate,setRate] = useState(''), [peak,setPeak] = useState(''), [vram,setVram] = useState('');
  const [result,setResult] = useState<Result|null>(null), [ranking,setRanking] = useState<string[]|null>(null);
  const [picked,setPicked] = useState(''), [draft,setDraft] = useState<Draft|null>(null);
  const [dirty,setDirty] = useState(false), [busy,setBusy] = useState<'local'|'ai'|null>('local');
  const [error,setError] = useState(''), [notice,setNotice] = useState('');
  function choose(c:Candidate) { setPicked(c.id); setDraft(draftOf(c)); setNotice(''); }
  function changed() { setDirty(true); setError(''); setNotice(''); setRanking(null); }
  useEffect(() => {
    const controller = new AbortController();
    apiJson<Result>(base,'POST',{}, {signal:controller.signal}).then(r => {
      if (!controller.signal.aborted) { setResult(r); choose(r.candidates[0]); }
    }).catch(() => { if (!controller.signal.aborted) setError('未加载模板，可点击本地分析重试。'); })
      .finally(() => { if (!controller.signal.aborted) setBusy(null); });
    return () => controller.abort();
  },[]);

  async function analyze(ai:boolean) {
    setError(''); setNotice('');
    const bounded = (s:string,max:number) => /^\d+(?:\.\d+)?$/.test(s) && Number(s)>0 && Number(s)<=max;
    if (source && ((!rate && !peak && !vram) || (rate && !bounded(rate,1e8)) || (peak && !bounded(peak,3276)) || (vram && (gpu==='0' || !bounded(vram,512))) || !/^\d+$/.test(workers) || !bounded(workers,64))) {
      setError('填写 Worker 数（1–64）和至少一项正数：吞吐 ≤ 1 亿样本/秒、每 Worker 内存 ≤ 3276 GiB，或有 GPU 时每卡显存 ≤ 512 GiB。'); return;
    }
    const evidence = source ? {source, replicas:Number(workers), gpu:Number(gpu), samplesPerSec:rate ? Number(rate) : null, peakHostGiB:peak ? Number(peak) : null, peakGpuGiB:vram ? Number(vram) : null} : null;
    const body = {description,evidence};
    setBusy(ai ? 'ai' : 'local');
    try {
      if (ai) {
        const r = await apiJson<{ranking:string[]}>(`${base}/rank`,'POST',body);
        setRanking(r.ranking); setNotice('已按 AI 建议排序，当前编辑的规格未变。');
      } else {
        const r = await apiJson<Result>(base,'POST',body); setResult(r); setRanking(null); choose(r.candidates[0]); setDirty(false);
      }
    } catch(e) { setError(e instanceof Error ? e.message : '分析失败，请重试。'); }
    finally { setBusy(null); }
  }
  const valid = draft && fields.every(([k,,min,max]) => /^\d+$/.test(draft[k]) && Number(draft[k])>=min && Number(draft[k])<=max);
  const candidates = (ranking?.map(id => result?.candidates.find(c=>c.id===id)).filter((c):c is Candidate => !!c)) ?? result?.candidates ?? [];
  return <fieldset className="space-y-2 rounded-lg border border-dark-700 p-3 text-xs text-dark-300" disabled={!!busy}
    onKeyDown={e=>{ if(e.key==='Enter' && e.target instanceof HTMLInputElement) e.preventDefault(); }}>
    <legend className="px-1 font-semibold">任务规格助手</legend>
    <label className="block">任务描述（可选）<textarea className={input} maxLength={2000} rows={2} placeholder="例如：做一次 LoRA 微调，想试 4 卡" value={description} onChange={e=>{setDescription(e.target.value);changed();}} /></label>
    <label className="block">可比运行证据<select className={input} value={source} onChange={e=>{setSource(e.target.value);changed();}}>
      <option value="">未提供</option><option value="prior">历史运行</option><option value="short">代表性短测</option>
    </select></label>
    {source && <div className="grid grid-cols-2 gap-2">
      <label>测试 Worker 数<input className={input} inputMode="numeric" value={workers} onChange={e=>{setWorkers(e.target.value);changed();}} /></label>
      <label>测试每 Worker 卡数<select className={input} value={gpu} onChange={e=>{setGpu(e.target.value);changed();}}>{[0,1,2,4,8,16].map(n=><option key={n}>{n}</option>)}</select></label>
      <label>整体稳定吞吐（样本/秒）<input className={input} inputMode="decimal" value={rate} placeholder="可选" onChange={e=>{setRate(e.target.value);changed();}} /></label>
      <label>每 Worker 峰值主机内存（GiB）<input className={input} inputMode="decimal" value={peak} placeholder="可选，不是显存" onChange={e=>{setPeak(e.target.value);changed();}} /></label>
      <label>每卡峰值显存（GiB）<input className={input} inputMode="decimal" value={vram} placeholder="可选，仅 GPU 测试" onChange={e=>{setVram(e.target.value);changed();}} /></label>
    </div>}
    <p>本地规则只提取任务类型和卡数。仅点击 AI 排序后才向配置的模型发送类别、资源数字和分档指标，不发送描述、名称或账号标识。</p>
    <div className="flex flex-wrap gap-2"><button className={btn} type="button" onClick={()=>void analyze(false)}>本地分析并载入模板</button>
      <button className={btn} type="button" disabled={dirty || !result} onClick={()=>void analyze(true)}>请 AI 为候选模板排序</button></div>
    {busy && <p role="status">{busy==='ai'?'正在获取 AI 排序…':'正在载入本地模板…'}</p>}
    {dirty && <p>输入已变更，请重新本地分析。</p>}{error && <p role="alert" className="text-amber-300">{error}</p>}
    {result && !dirty && draft && <>
      <p>置信度：{result.confidence}</p><ul className="list-disc space-y-1 pl-4">{result.notes.map(n=><li key={n}>{n}</li>)}</ul>
      <label className="block">{ranking?'AI 排序':'本地排序'} · 可编辑模板<select className={input} value={picked} onChange={e=>{const c=candidates.find(x=>x.id===e.target.value);if(c)choose(c);}}>
        {candidates.map((c,i)=><option key={c.id} value={c.id}>{i+1}. {c.label}（{c.replicas} × {c.gpu} 卡）</option>)}
      </select></label>
      <div className="grid grid-cols-2 gap-2">{fields.map(([k,label,min,max])=><label key={k}>{label}<input className={input} inputMode="numeric" title={`${min}–${max}`} value={draft[k]} onChange={e=>{setDraft({...draft,[k]:e.target.value});setNotice('');}} /></label>)}</div>
      {!valid && <p role="alert">请输入整数：Worker 1–64、卡数 0–16、CPU 1–1024 核、内存 1–4096 GiB。</p>}
      <button className={btn} type="button" disabled={!valid} onClick={()=>{onApply({...draft});setNotice('已填入草稿；未提交建单或指定高速通道。');}}>仅填入待建草稿</button>
    </>}
    {notice && <p role="status">{notice}</p>}
  </fieldset>;
}
