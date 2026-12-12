// Manual allocation estimates. No upstream writes or automatic resource release.
const TERMINAL = /^(succeeded|failed|stopped|completed|terminated|deleted|canceled|cancelled)$/i;
const toNum = (v) => (v == null || String(v).trim() === '' || !Number.isFinite(Number(v)) || Number(v) < 0 ? null : Number(v));

export function memoryGiB(value) {
  const m = /^(\d+(?:\.\d+)?)\s*(Gi|GiB|Mi|MiB|Ti|TiB|Ki|KiB|B|GB|MB|TB)$/i.exec(String(value ?? '').trim());
  if (!m) return null;
  return Number(m[1]) * ({ gi: 1, gib: 1, mi: 1 / 1024, mib: 1 / 1024, ti: 1024, tib: 1024,
    ki: 1 / 1048576, kib: 1 / 1048576, b: 1 / 1073741824, gb: 1e9 / 1073741824,
    mb: 1e6 / 1073741824, tb: 1e12 / 1073741824 })[m[2].toLowerCase()];
}

export function allocationNode(raw, result) {
  const cap = { gpu: toNum(raw.AllocatableGPU), cpu: toNum(raw.AllocatableCPU), memory: memoryGiB(raw.AllocatableMemory) };
  const pods = result?.body?.NodePodInfos;
  const total = toNum(result?.body?.TotalCount);
  const complete = result?.ok && Array.isArray(pods) && (total == null ? pods.length < 100 : pods.length === total);
  const used = { gpu: 0, cpu: 0, memory: 0 };
  const workloads = new Set();
  let partial = !complete;
  for (const pod of Array.isArray(pods) ? pods : []) {
    if (TERMINAL.test(pod.Phase || '')) continue;
    if (pod.WorkloadId) workloads.add(String(pod.WorkloadId));
    const r = pod.ResourceSpec;
    const values = { gpu: toNum(r?.GPU), cpu: toNum(r?.CPU), memory: memoryGiB(r?.Memory) };
    for (const key of Object.keys(used)) {
      if (values[key] == null) partial = true;
      else used[key] += values[key];
    }
  }
  if (Object.keys(cap).some((key) => cap[key] == null || used[key] > cap[key])) partial = true;
  return { id: String(raw.NodeName), status: raw.NodeStatus || '未知', gpuType: raw.GPUType || '', cap,
    usedGpu: partial ? null : used.gpu, workloads: [...workloads],
    free: partial ? null : { gpu: cap.gpu - used.gpu, cpu: cap.cpu - used.cpu, memory: cap.memory - used.memory } };
}

export function allocationSpecs(specs) {
  if (!Array.isArray(specs) || !specs.length) return null;
  const result = specs.map(s => {
    const r = s.ResourceConfig;
    const a = s.AssignNodeSpec;
    // Other topology constraints are not resolved by this preview.
    return { role: s.Type || '', replicas: toNum(s.PodCount), gpu: toNum(r?.GPU ?? r?.Gpu), cpu: toNum(r?.CPU ?? r?.Cpu),
      memory: memoryGiB(r?.Memory), targets: a?.EnableAssignNode ? String(a.NodeNames || '').split(',').map(v => v.trim()).filter(Boolean) : [],
      excluded: a?.EnableAssignNode ? String(a.AntiAffinityNodeNames || '').split(',').map(v => v.trim()).filter(Boolean) : [],
      unresolved: Boolean((a?.EnableAssignNode && !a.NodeNames && !a.AntiAffinityNodeNames) || a?.HyperNodes?.length || a?.AntiAffinityHyperNodes?.length) };
  });
  return result.every(s => Number.isSafeInteger(s.replicas) && s.replicas > 0 && Number.isSafeInteger(s.gpu)
    && s.cpu > 0 && s.memory > 0) ? result : null;
}

/**
 * 抢占规划（决策 2：允许抢占，但必须管理员授权）。
 *
 * 只在 `allowPreempt === true` 时被调用 —— 默认路径与"持续排队、不抢占"逐字一致。
 * 选谁：优先级低的先让（priority 小的先），同等优先级先进先出（createdAt 早的先）。
 *
 * @param {number} requested  本次申请需要的卡数
 * @param {number} available  账面可用卡数
 * @param {Array<{id?:string,name?:string,gpuCards?:number,priority?:number,createdAt?:string}>} preemptible
 * @returns {{need:number, freed:number, victims:object[], enough:boolean}}
 */
export function planPreemption(requested, available, preemptible) {
  const need = Math.max(0, requested - Math.max(0, available));
  const ordered = [...(Array.isArray(preemptible) ? preemptible : [])].sort((a, b) => {
    const pa = Number(a?.priority ?? 0), pb = Number(b?.priority ?? 0);
    if (pa !== pb) return pa - pb;                       // 优先级低的先被抢
    return String(a?.createdAt || '').localeCompare(String(b?.createdAt || '')); // 再按先进先出
  });
  const victims = [];
  let freed = 0;
  for (const w of ordered) {
    if (freed >= need) break;
    const cards = Number(w?.gpuCards) || 0;
    if (cards <= 0) continue;
    victims.push(w);
    freed += cards;
  }
  return { need, freed, victims, enough: freed >= need };
}

export function estimateAllocation(nodes, specs, protectedId, quotaFree, priority = false, options = {}) {
  const no = (status, reason) => ({ status, reason, placements: [] });
  /**
   * 没设高速通道时也要能预检。
   *
   * 之前这里直接返回「先选定一台 16 卡高速节点」，导致**尚未设定保留规则的部署
   * 完全无法做普通任务预检** —— 预检是建单前唯一的核算手段，卡在这里等于功能不可用。
   *
   * 正确做法：没有保留节点就按「全部节点可用」计算，并在结论里注明
   * 「当前未设高速通道」，让人知道这个结论没有排除任何节点。
   */
  const reserved = protectedId && nodes.some(n => n.id === protectedId && n.cap?.gpu === 16);
  const noReserveNote = reserved ? '' : '当前未设高速通道（结论未排除任何节点）。';
  if (!specs?.length || specs.some(s => s.unresolved) || specs.reduce((n, s) => n + s.replicas, 0) > 32) return no('unknown', '任务规格或拓扑约束未核全。');
  const requested = specs.reduce((n, s) => n + s.gpu * s.replicas, 0);
  if (quotaFree == null) return no('unknown', '配额账面余量未知。');
  const protectedFree = reserved ? nodes.find(n => n.id === protectedId)?.free?.gpu : 0;
  // If occupancy of the protected node is unknown, reserve its full capacity in the estimate.
  if (priority && requested > 32) return no('wait', '高速任务上限为 32 卡，需调整规格或改选普通池。');
  if (priority && requested <= 16 && workersCount(specs) !== 1) return no('unknown', '高速单节点的多副本放置需核实拓扑。');
  if (priority && requested > 16 && !(workersCount(specs) === 2 && specs.every(s => s.gpu === 16))) return no('unknown', '跨节点高速通道当前仅预检 2 Worker × 16 卡。');
  if (priority && requested > quotaFree) {
    if (options.allowPreempt) {
      const p = planPreemption(requested, quotaFree, options.preemptible);
      if (p.enough) {
        return { status: 'preempt', reason: `配额缺 ${p.need} 卡；管理员授权后可停止 ${p.victims.length} 个低优先级任务腾出 ${p.freed} 卡。`, placements: [], ...p };
      }
      return no('wait', `配额缺 ${p.need} 卡，可抢占任务只能腾出 ${p.freed} 卡，仍不足；建议排队或降低规格。`);
    }
    return no('wait', '当前配额未分配卡数不足，不抢占在跑任务（如需抢占请由管理员授权）。');
  }
  if (!priority && requested > Math.max(0, quotaFree - (protectedFree ?? 0))) {
    const avail = Math.max(0, quotaFree - (protectedFree ?? 0));
    if (options.allowPreempt) {
      const p = planPreemption(requested, avail, options.preemptible);
      if (p.enough) {
        return { status: 'preempt', reason: `可用 ${avail} 卡，缺 ${p.need} 卡；管理员授权后可停止 ${p.victims.length} 个低优先级任务腾出 ${p.freed} 卡。`, placements: [], ...p };
      }
      return no('wait', `可用 ${avail} 卡，缺 ${p.need} 卡，可抢占任务只能腾出 ${p.freed} 卡，仍不足。`);
    }
    return no('wait', reserved ? '扣除高速节点未占用容量后，普通配额余量不足。' : '配额未分配卡数不足，不抢占在跑任务（如需抢占请由管理员授权）。');
  }
  const ledger = nodes.filter(n => (priority || !reserved || n.id !== protectedId) && n.status === 'Ready' && n.free).map(n => ({ ...n, free: { ...n.free } }));
  const workers = specs.flatMap(s => Array.from({ length: s.replicas }, () => s)).sort((a, b) =>
    (b.targets.length > 0) - (a.targets.length > 0) || b.gpu - a.gpu || b.memory - a.memory || b.cpu - a.cpu);
  const placements = [];
  if (priority) workers.sort((a,b) => Number(b.targets.includes(protectedId)) - Number(a.targets.includes(protectedId)));
  for (const s of workers) {
    // Distributed workers of one plan use separate nodes; this is conservative even if a backend allows colocation.
    const canUse = n => (!s.targets.length || s.targets.includes(n.id)) && !s.excluded.includes(n.id);
    const node = ledger.filter(n => (!priority || (placements.length === 0 ? n.id === protectedId && n.free.gpu === 16 : n.cap.gpu === 16 && n.free.gpu === 16)) && canUse(n) && !placements.includes(n.id) && n.free.gpu >= s.gpu && n.free.cpu >= s.cpu && n.free.memory >= s.memory)
      .sort((a,b) => (b.usedGpu > 0) - (a.usedGpu > 0) || a.free.gpu - b.free.gpu)[0];
    if (!node) {
      if (nodes.some(n => (priority || !reserved || n.id !== protectedId) && canUse(n) && !n.free)) return no('unknown', '候选节点的账面数据不完整。');
      if (priority) return no('wait', '高速节点尚未整机腾出，或整组规格／指定节点不匹配；等待、不抢占。');
      return no('wait', '普通池中没有足够节点同时满足 Worker 的 GPU、CPU、内存和指定节点要求。');
    }
    placements.push(node.id);
  }
  return { status: 'candidate', reason: '账面规格匹配；需在 PAI 控制台核对可调度状态、拓扑和预留。此建议不占用任何资源。' + noReserveNote, placements };
}

function workersCount(specs) { return specs.reduce((count, s) => count + s.replicas, 0); }
