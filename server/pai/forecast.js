/**
 * 资源需求预估（纯函数）。
 *
 * 回答三个问题：
 *   1. 这个人/这个项目的历史任务，**申请了多少卡、实际用到多少**？
 *   2. 如果要提交一个 N 卡的任务，**基于历史他应该申请几卡**？
 *   3. 扣掉真实需求后，**配额里还有多少可以给别人**？
 *
 * 为什么不能简单用「平均利用率」：
 *   训练任务的利用率曲线是**双峰**的 —— 前若干分钟加载数据、编译（利用率极低），
 *   之后进入稳态。把冷启动段算进去会把需求估低，导致任务跑到一半 OOM 或变慢。
 *   所以这里按「稳态」算，冷启动段单独标记。
 *
 * 一个必须说清的限制：
 *   PAI 的配额是**硬限制**，不支持动态超卖。所以「剩余资源」只能靠
 *   Cordon/Drain 腾出整节点、或等人停任务 —— 预估值的用途是**决策依据**，
 *   不是自动执行的指令。
 */

/** 稳态判定：至少要有这么多样本才算「进入稳态」 */
const STEADY_MIN_SAMPLES = 6;

/**
 * 从一条利用率时间序列里提取稳态特征。
 *
 * @param {Array<{ts:number, value:number}>} points 按时间升序
 * @param {number} warmupRatio 前多少比例视为冷启动段（默认 20%）
 */
export function analyzeUtilization(points = [], warmupRatio = 0.2) {
  const vals = points.map((p) => Number(p.value)).filter((v) => Number.isFinite(v));
  if (vals.length === 0) {
    return { samples: 0, coldStartAvg: null, steadyAvg: null, steadyP90: null, peak: null, reliable: false };
  }
  const warmEnd = Math.max(1, Math.floor(vals.length * warmupRatio));
  const cold = vals.slice(0, warmEnd);
  const steady = vals.length - warmEnd >= STEADY_MIN_SAMPLES ? vals.slice(warmEnd) : vals;

  const avg = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
  const sorted = [...steady].sort((a, b) => a - b);
  const p90 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))] : null;

  return {
    samples: vals.length,
    coldStartAvg: avg(cold),
    steadyAvg: avg(steady),
    steadyP90: p90,
    peak: Math.max(...vals),
    /** 样本足够、且冷启动与稳态有明显差异 → 结论可信 */
    reliable: vals.length >= STEADY_MIN_SAMPLES * 2 && (avg(steady) ?? 0) > 0,
  };
}

/**
 * 由「申请卡数 + 稳态利用率」反推「合理卡数」。
 *
 * 逻辑：如果 8 卡只用到 25%，那 2 卡就够跑到同样的吞吐
 * （前提是任务能线性扩展 —— 对小模型成立，对大规模分布式训练不成立）。
 *
 * @param {number} requestedCards 申请卡数
 * @param {number} steadyUtilization 稳态利用率（百分比 0-100）
 * @param {number} targetUtilization 希望达到的利用率（默认 75%）
 * @returns {{suggestedCards:number, wasteCards:number, confidence:'high'|'medium'|'low'}}
 */
export function suggestCards(requestedCards, steadyUtilization, targetUtilization = 75) {
  const req = Number(requestedCards) || 0;
  const util = Number(steadyUtilization);
  if (req <= 0) return { suggestedCards: 0, wasteCards: 0, confidence: 'low' };
  /**
   * 利用率极低时**不给建议**。
   *
   * 0~5% 有两种可能：任务刚启动还在冷启动（很快会升上来），
   * 或者真的是空转。这一层分不出来 —— 硬给「建议 1 卡」会把人劝退，
   * 而真相可能只是它刚开始跑。所以：原样返回申请量、标记低置信度，
   * 由上层（日报/巡检）等样本够了再判断。
   */
  if (!Number.isFinite(util) || util < 5) {
    return { suggestedCards: req, wasteCards: 0, confidence: 'low', reason: '利用率低于 5%，样本可能仍在冷启动，暂不建议缩减' };
  }

  const needed = Math.max(1, Math.round((req * util) / targetUtilization));
  const capped = Math.min(req, needed);
  const confidence = util < 20 ? 'medium' : 'high';
  return {
    suggestedCards: capped,
    wasteCards: Math.max(0, req - capped),
    confidence,
  };
}

/**
 * 按用户聚合历史任务的「申请 vs 实际」，得出这个人的**申请习惯**。
 *
 * 这是准入建议的数据基础：如果一个人历史上申请 8 卡只用到 2 卡，
 * 那么他下次申请 8 卡时就该被提示。
 *
 * @param {Array<{user:string, gpuCards:number, steadyUtilization:number|null, type:string, name:string}>} records
 */
export function profileByUser(records = []) {
  const byUser = new Map();
  for (const r of records) {
    const u = r.user || '未知';
    if (!byUser.has(u)) {
      byUser.set(u, { user: u, tasks: 0, requestedCards: 0, effectiveCards: 0, withData: 0, dswTasks: 0, dlcTasks: 0 });
    }
    const g = byUser.get(u);
    g.tasks += 1;
    g.requestedCards += Number(r.gpuCards) || 0;
    if (String(r.type).toLowerCase() === 'dsw') g.dswTasks += 1;
    else g.dlcTasks += 1;
    if (Number.isFinite(Number(r.steadyUtilization)) && Number(r.steadyUtilization) > 0) {
      const s = suggestCards(Number(r.gpuCards) || 0, Number(r.steadyUtilization));
      g.effectiveCards += s.suggestedCards;
      g.withData += 1;
    } else {
      // 没数据的按申请量计入（不冤枉人）
      g.effectiveCards += Number(r.gpuCards) || 0;
    }
  }

  return [...byUser.values()]
    .map((g) => ({
      ...g,
      /** 有实测数据的任务占比 —— 数据越少，这套建议越不该被当真 */
      dataCoverage: g.tasks ? g.withData / g.tasks : 0,
      /** 申请/实际 倍数。>1.5 说明习惯性超配 */
      overRequestRatio: g.effectiveCards > 0 ? g.requestedCards / g.effectiveCards : null,
      /** 可以还给别人的卡数 */
      reclaimableCards: Math.max(0, g.requestedCards - g.effectiveCards),
    }))
    .sort((a, b) => b.reclaimableCards - a.reclaimableCards);
}

/**
 * 配额层面的预估：扣掉「真实需求」后还能给别人多少。
 *
 * @param {object} input
 * @param {number} input.totalCards 配额总卡数
 * @param {number} input.allocatedCards 已分配卡数
 * @param {Array<{gpuCards:number, steadyUtilization:number|null}>} input.workloads 在跑的负载
 */
export function estimateHeadroom({ totalCards = 0, allocatedCards = 0, workloads = [] } = {}) {
  let effective = 0;
  let requested = 0;
  let measured = 0;
  for (const w of workloads) {
    const req = Number(w.gpuCards) || 0;
    requested += req;
    if (Number.isFinite(Number(w.steadyUtilization)) && Number(w.steadyUtilization) > 0) {
      effective += suggestCards(req, Number(w.steadyUtilization)).suggestedCards;
      measured += 1;
    } else {
      effective += req;   // 无数据不臆测
    }
  }
  return {
    totalCards,
    allocatedCards,
    requestedCards: requested,
    effectiveCards: effective,
    /** 名义空闲（已分配但没算的） */
    nominalIdle: Math.max(0, allocatedCards - effective),
    /** 名义剩余（还没分配的） */
    freeCards: Math.max(0, totalCards - allocatedCards),
    /** 如果按真实需求重分配，理论上能腾出多少 */
    reclaimableIfRightSized: Math.max(0, requested - effective),
    /** 有实测数据的负载数 / 总数 —— 覆盖率低时整个预估都不该被当真 */
    dataCoverage: workloads.length ? measured / workloads.length : 0,
  };
}
