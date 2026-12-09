/**
 * 智能调度方案生成器（纯函数）。
 *
 * 核心判断：**OpenLog 不替代 PAI 的调度器，只调整它的调度边界。**
 *
 * PAI 的智能调度（配额/优先级/抢占/装箱）是黑盒，改不了。但它能被「哪些节点可调度」
 * 影响 —— 我们通过 OperateNode 的 Cordon（停调度）/ Drain（驱逐）改变边界，
 * 让 PAI 自己把队列任务排上去。
 *
 * 两类手段，风险差一个量级：
 *
 *   释放闲置实例（StopInstance）
 *     · 影响 1 个用户、1 个实例
 *     · 可回滚（StartInstance）
 *     · 能腾出的卡数 = 该实例占用
 *
 *   清空节点（Cordon + Drain）
 *     · 影响该节点上**所有**任务
 *     · 不可逆（被驱逐的任务不会自动恢复）
 *     · 能腾出的卡数 = 节点总卡数
 *
 * 所以方案生成的原则是：**能用前者就不用后者**，后者只在「必须凑整节点」时出现。
 */

/** 方案的风险等级 */
export const PLAN_RISK = {
  low: { label: '低', desc: '只停闲置实例，可随时恢复' },
  medium: { label: '中', desc: '会停止实例，影响 1-2 个用户' },
  high: { label: '高', desc: '清空节点，驱逐其上所有任务，不可逆' },
};

const HOUR = 60;

/**
 * 生成调度方案。
 *
 * @param {object} input
 * @param {Array<{node:string, freeCards:number, freeCpu:number, freeMemGiB:number, totalCards:number}>} input.nodes
 * @param {Array<{workloadId:string, workloadName:string, userName:string, workloadType:string,
 *                cards:number, idleMinutes:number, node:string, avgUtilization?:number}>} input.workloads
 * @param {Array<{taskId:string, needCards:number, needCpu:number, needMemGiB:number, waitingSince?:string}>} input.queue
 * @param {number} [input.idleThresholdMinutes] 判定「可释放」的闲置时长，默认 120
 * @returns {{
 *   plans: Array<object>,
 *   recommended: string|null,
 *   summary: object
 * }}
 */
export function buildSchedulePlans({
  nodes = [], workloads = [], queue = [], idleThresholdMinutes = 120,
} = {}) {
  const plans = [];

  /**
   * ① 可释放的闲置实例 —— **只 DSW**。
   *
   * DLC 不列入可释放：它的低利用率来自数据加载/checkpoint 落盘，
   * 停掉会丢训练进度，不可回滚。
   *
   * 但「不可释放」不等于「不该被看见」—— 下面的 summary 会单独统计
   * DLC 上的空转卡，否则界面上会显示「闲置 0 个」，而实际上有 8 张卡在空转，
   * 用户会以为一切正常。
   */
  const releasable = workloads.filter((w) => (
    String(w.workloadType || '').toLowerCase() === 'dsw'
    && Number(w.cards) > 0
    && Number(w.idleMinutes) >= idleThresholdMinutes
  ));

  /** 不可释放的闲置（DLC）：只统计，不生成方案 */
  const unreleasable = workloads.filter((w) => (
    String(w.workloadType || '').toLowerCase() === 'dlc'
    && Number(w.idleCards) > 0
  ));

  const totalFreeNow = nodes.reduce((s, n) => s + Math.max(0, Number(n.freeCards) || 0), 0);

  // ② 方案 A：释放闲置实例（逐个，按闲置时长优先）
  for (const w of [...releasable].sort((a, b) => (b.idleMinutes - a.idleMinutes))) {
    const node = nodes.find((n) => n.node === w.node);
    const afterFree = (node ? Math.max(0, Number(node.freeCards) || 0) : 0) + (Number(w.cards) || 0);
    const unblocks = queue.filter((t) => Number(t.needCards) <= afterFree && Number(t.needCards) > 0);
    plans.push({
      id: `release:${w.workloadId}`,
      kind: 'release',
      title: `释放 ${w.workloadName || w.workloadId}`,
      risk: 'low',
      steps: [{
        action: 'stopInstance',
        target: w.workloadId,
        desc: `停止实例（可 StartInstance 恢复）`,
      }],
      freedCards: Number(w.cards) || 0,
      affectedUser: w.userName || '',
      nodeAfter: node ? { node: node.node, freeCards: afterFree } : null,
      unblocks: unblocks.map((t) => ({ taskId: t.taskId, needCards: t.needCards })),
      reasons: [
        `闲置 ${Math.round((Number(w.idleMinutes) || 0) / HOUR)} 小时，占 ${w.cards} 卡`,
        node ? `该节点释放后可空出 ${afterFree} 卡` : '节点未知',
      ],
      rollback: 'StartInstance 恢复',
    });
  }

  // ③ 方案 B：清空节点（只在「单节点能凑出队列任务」时有意义）
  for (const n of nodes) {
    const onNode = workloads.filter((w) => w.node === n.node);
    if (onNode.length === 0) continue;
    const totalCards = Number(n.totalCards) || 0;
    if (totalCards <= 0) continue;
    const unblocks = queue.filter((t) => Number(t.needCards) <= totalCards && Number(t.needCards) > (Number(n.freeCards) || 0));
    if (unblocks.length === 0) continue;   // 清空了也没用 → 不提供这个方案
    plans.push({
      id: `drain:${n.node}`,
      kind: 'drain',
      title: `清空节点 ${n.node.replace(/^lingj[a-z0-9]+-/, '…-')}`,
      risk: 'high',
      steps: [
        { action: 'cordon', target: n.node, desc: '停调度（不再派新任务）' },
        { action: 'drain', target: n.node, desc: '驱逐该节点上的所有 Pod' },
      ],
      freedCards: totalCards,
      affectedUser: '',
      affectedWorkloads: onNode.map((w) => ({ workloadId: w.workloadId, name: w.workloadName, cards: w.cards })),
      nodeAfter: { node: n.node, freeCards: totalCards },
      unblocks: unblocks.map((t) => ({ taskId: t.taskId, needCards: t.needCards })),
      reasons: [
        `该节点共有 ${totalCards} 卡，当前空闲 ${n.freeCards} 卡`,
        `清空后可满足 ${unblocks.length} 个排队任务（最大需求 ${Math.max(...unblocks.map((t) => t.needCards))} 卡）`,
        `会驱逐 ${onNode.length} 个正在跑的任务`,
      ],
      rollback: 'Uncordon 恢复调度（但被驱逐的任务不会自动恢复）',
    });
  }

  // ④ 排序：风险低优先，其次腾卡数够用即可（不追求最大）
  const riskOrder = { low: 0, medium: 1, high: 2 };
  plans.sort((a, b) => (riskOrder[a.risk] - riskOrder[b.risk]) || (a.freedCards - b.freedCards));

  // 推荐：第一个「真正能让某个任务出队」的低风险方案
  const recommended = plans.find((p) => p.risk === 'low' && p.unblocks.length > 0)?.id
    || plans.find((p) => p.risk === 'low')?.id
    || plans[0]?.id
    || null;

  return {
    plans,
    recommended,
    summary: {
      nodeCount: nodes.length,
      freeCardsNow: totalFreeNow,
      idleWorkloads: releasable.length,
      idleCards: releasable.reduce((s, w) => s + (Number(w.cards) || 0), 0),
      /**
       * DLC 上的空转卡：**不可自动停**，但必须让用户看见。
       * 不显示这一项，界面就会说「闲置 0 个」—— 那是假象。
       */
      unreleasableIdleCards: unreleasable.reduce((s, w) => s + (Number(w.idleCards) || 0), 0),
      unreleasableWorkloads: unreleasable.length,
      queueLength: queue.length,
      /** 当前有队列任务因「单节点凑不齐」而卡住 */
      blockedByFragmentation: queue.filter((t) => t.needCards > 0 && t.needCards > maxNodeFree(nodes)).length,
    },
  };
}

/** 单节点最大空闲卡数（判断碎片化用） */
function maxNodeFree(nodes) {
  return nodes.reduce((m, n) => Math.max(m, Math.max(0, Number(n.freeCards) || 0)), 0);
}

/**
 * 把方案展开成可执行的步骤序列（附带前置校验）。
 *
 * 执行时按顺序走，任何一步失败就停（不继续往下），避免"改了一半"。
 */
export function expandPlanSteps(plan) {
  if (!plan || !Array.isArray(plan.steps)) return [];
  return plan.steps.map((s, i) => ({
    index: i + 1,
    action: s.action,
    target: s.target,
    desc: s.desc,
    reversible: s.action !== 'drain',
  }));
}

/** 仅把有明确队列证据、且尚未调度的任务列为排队。未知状态保留为未知。 */
export function observeQueue(workloads = [], complete = false) {
  const tasks = [];
  let unknown = 0;
  for (const w of workloads) {
    const status = [w.queueStatus, w.phase, w.status].map((v) => String(v || '').toLowerCase());
    if (w.scheduled || w.scheduledGpuCards > 0 || status.some((v) => /^(dequeued|running|succeeded|failed|stopped|deleted|terminated|completed|canceled|cancelled)$/.test(v))) continue;
    if (w.id && (status.some((v) => /^(queued|enqueued|queuing|queueing)$/.test(v)) || (Date.parse(w.enqueuedAt) > 0 && !(Date.parse(w.dequeuedAt) > 0)))) {
      tasks.push({ taskId: w.id, name: w.name, type: w.type, needCards: w.gpuCards, needCpu: w.cpuCores,
        waitingSince: w.enqueuedAt, position: w.queuePosition, reason: w.reason, code: w.queueCode, codeType: w.queueCodeType });
    } else unknown++;
  }
  return { tasks, complete: complete && unknown === 0, unknown };
}
