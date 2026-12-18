import { resolveModelConfig } from '../model-config.js';
import { estimateAllocation } from './allocation-plan.js';

// Each scenario explains the same observation. It never generates executable PAI actions.
export function compareAllocations(snapshot, { nodeId, taskId, gpu, priorityJobId, focus = 'summary' } = {}) {
  const { nodes, queue, free, complete } = snapshot;
  const options = nodes.filter(n => n.cap.gpu === 16 && (!nodeId || n.id === nodeId));
  const target = taskId ? queue.find(t => t.id === taskId) : null;
  if (taskId && !target) throw new Error('目标不在这份队列快照中。');
  if (gpu != null && (!target?.specs?.length || target.specs.length !== 1 || ![1,2,4,8,16].includes(gpu))) throw new Error('仅可对单一 Worker 规格模拟 1/2/4/8/16 卡。');
  if (nodeId && !options.length) throw new Error('选择的节点不属于当前 16 卡候选集。');
  const scenarios = options.map(n => {
    const results = queue.map(t => {
      const specs = t === target && gpu != null ? t.specs.map(s => ({ ...s, gpu })) : t.specs;
      const priority = t.id === priorityJobId;
      const conflict = !priority && (specs || []).some(s => s.targets?.length === 1 && s.targets[0] === n.id);
      const plan = !complete.nodes || !complete.queue ? { status:'unknown', reason:'节点或队列未核全。', placements:[] }
        : estimateAllocation(nodes, specs, n.id, free, priority);
      return { taskId:t.id, specs, priority, conflict, ...plan };
    });
    return { nodeId:n.id, freeGpu:n.free?.gpu ?? null, ready:n.status === 'Ready', conflicts:results.filter(r=>r.conflict).length,
      candidates:results.filter(r=>r.status === 'candidate').length, results };
  }).sort((a,b) => Number(b.ready && b.freeGpu != null)-Number(a.ready && a.freeGpu != null) || a.conflicts-b.conflicts || b.candidates-a.candidates || (b.freeGpu ?? -1)-(a.freeGpu ?? -1) || a.nodeId.localeCompare(b.nodeId));
  return { sampledAt:snapshot.sampledAt, scenarios, focus:['summary','queue','reserve'].includes(focus)?focus:'summary', hypothetical:gpu != null,
    reviewable:complete.nodes && complete.queue && free != null && scenarios[0]?.ready === true && scenarios[0]?.freeGpu != null };
}

// Outbound allowlist: never serialize snapshot, reason texts, labels, IDs, notes, or raw questions.
export function modelFacts(snapshot, comparison) {
  const num = n => typeof n === 'number' && Number.isFinite(n) ? n : null;
  const nodeAlias = id => { const i = snapshot.nodes.findIndex(n=>n.id===id); return i < 0 ? null : `N${i+1}`; };
  return { focus:comparison.focus, hypothetical:comparison.hypothetical, protectedCards:16, highLaneMax:32, free:num(snapshot.free),
    queueComplete:snapshot.complete.queue === true, nodesComplete:snapshot.complete.nodes === true,
    options:comparison.scenarios.slice(0,3).map(s=>({ node:nodeAlias(s.nodeId), freeGpu:num(s.freeGpu), conflicts:s.conflicts,
      tasks:s.results.map((r,i)=>({ task:`Q${i+1}`, outcome:r.status, conflict:r.conflict, priority:r.priority,
        workers:r.specs?.map(w=>({ count:num(w.replicas), cards:num(w.gpu), cpu:num(w.cpu), memoryGiB:num(w.memory), targets:w.targets.map(nodeAlias) })) ?? null,
        placements:r.placements.map(nodeAlias) })) })) };
}

export async function explainAllocation(settings, facts) {
  const cfg = resolveModelConfig(settings, { requireApiKey: false });
  if (!cfg.ok) {
    const err = new Error(cfg.error);
    err.code = cfg.code;
    err.missing = cfg.missing;
    throw err;
  }
  const OpenAI = (await import('openai')).default;
  const client = new OpenAI({ baseURL:cfg.baseUrl, apiKey:cfg.apiKey || 'not-set', timeout:25000, maxRetries:0 });
  const r = await client.chat.completions.create({ model:cfg.model, messages:[
    {role:'system',content:'你是只读运维规划助手。仅用下列匿名快照解释本地规则结论，保留 N/Q 编号。按焦点用中文给出选择、冲突及下一步，限300字。普通任务不得使用高速节点，各任务单独预检，不得合并候选容量，不把 Ready 说成可调度。不编造释放时间或吞吐，不推荐停机、驱逐或抢占。模拟改卡仅是资源假设。没有工具，不声称已执行。'},
    {role:'user',content:JSON.stringify(facts)} ] });
  const text=r.choices?.[0]?.message?.content?.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi,'').trim();
  if (!text) throw new Error('EMPTY_RESPONSE');
  return text.slice(0,4000);
}
