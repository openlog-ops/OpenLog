/**
 * 队列等待时间预估（P2-2）。
 *
 * 只用**历史同类任务的真实起止时间**估算，不用「利用率 / 卡数」去推。
 *
 * 为什么不用公式推算：排队等待取决于调度器的内部状态、优先级、同配额里
 * 谁先提交、有没有人释放。用 CPU/GPU 利用率去线性外推等待时间，
 * 在共享配额上是明显错误的 —— 实测同一个队列，利用率 60% 时排 15 小时，
 * 80% 时反而 2 小时就出队了（有人结束任务）。
 *
 * 所以这里只回答一个更窄的问题：
 *   「历史上同类任务（同卡数档、同类型）从提交到开始跑，中位数是多少？」
 * 并**明确标注样本量**。样本不足时宁可说「无法估算」，也不给一个假数。
 */

/** 少于这个样本数就不给预估 —— 3 个样本的「中位数」没有参考价值 */
export const MIN_SAMPLES = 5;

/** 卡数分档：同档位任务的调度难度接近，跨档位不具备可比性 */
export function cardBucket(cards) {
  const n = Number(cards) || 0;
  if (n <= 1) return '1';
  if (n <= 2) return '2';
  if (n <= 4) return '4';
  if (n <= 8) return '8';
  if (n <= 16) return '16';
  return '32+';
}

/**
 * 从作业列表里筛出「同类且完整」的样本。
 *
 * 需要同时具备 `GmtCreateTime`（提交）与 `GmtStartTime`（真正开始跑）。
 * 少了任一个就无法算等待时长 —— 不能把「创建时间 - 现在的当前时间」当成等待。
 */
export function collectWaitSamples(jobs, { cards, type } = {}) {
  const bucket = cardBucket(cards);
  const samples = [];
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (type && job?.JobType && job.JobType !== type) continue;
    const created = Date.parse(job?.GmtCreateTime || '');
    const started = Date.parse(job?.GmtStartTime || '');
    if (!Number.isFinite(created) || !Number.isFinite(started)) continue;
    const waitMs = started - created;
    // 负值说明时间字段不可信（时区/顺序错乱），跳过而不是当成 0
    if (waitMs < 0) continue;
    // 卡数未知的样本不参与分档匹配
    const jobCards = Number(job?.ResourceConfig?.GPU ?? job?.gpuCards);
    if (Number.isFinite(jobCards) && cardBucket(jobCards) !== bucket) continue;
    samples.push({ jobId: job?.JobId || job?.id, waitMs, cards: jobCards });
  }
  return samples;
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * 估算等待时长。
 *
 * @returns {{
 *   available: boolean,
 *   reason?: string,
 *   bucket: string,
 *   samples: number,
 *   medianMinutes?: number,
 *   p25Minutes?: number,
 *   p75Minutes?: number,
 *   note: string
 * }}
 */
export function estimateWait(jobs, { cards, type } = {}) {
  const bucket = cardBucket(cards);
  const samples = collectWaitSamples(jobs, { cards, type });
  const sorted = samples.map((s) => s.waitMs).sort((a, b) => a - b);

  const note = '基于历史同类任务的实际等待时长，不代表本次一定在此时段内出队。';

  if (sorted.length < MIN_SAMPLES) {
    return {
      available: false,
      reason: `同类任务（${bucket} 卡档）历史样本只有 ${sorted.length} 个，少于 ${MIN_SAMPLES} 个，无法给出可信估算。`,
      bucket,
      samples: sorted.length,
      note,
    };
  }

  return {
    available: true,
    bucket,
    samples: sorted.length,
    medianMinutes: Math.round(quantile(sorted, 0.5) / 60000),
    p25Minutes: Math.round(quantile(sorted, 0.25) / 60000),
    p75Minutes: Math.round(quantile(sorted, 0.75) / 60000),
    note,
  };
}

/**
 * 把估算结果变成一句人话。给预检结论用。
 */
export function describeWait(estimate) {
  if (!estimate || !estimate.available) {
    return estimate?.reason || '没有足够的历史样本，无法估算等待时间。';
  }
  const { medianMinutes, p25Minutes, p75Minutes, samples } = estimate;
  const fmt = (m) => (m >= 60 ? `${(m / 60).toFixed(1)} 小时` : `${m} 分钟`);
  return `历史上同类任务（${estimate.bucket} 卡档）共 ${samples} 个样本，`
    + `等待时长中位数 ${fmt(medianMinutes)}（四分位 ${fmt(p25Minutes)} – ${fmt(p75Minutes)}）。`
    + '这不能当作本次的承诺等待时间。';
}
