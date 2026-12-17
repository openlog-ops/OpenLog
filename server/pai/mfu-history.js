/**
 * 训练 MFU 历史（读既有 TSDB 序列，只读）：
 *  - 指标：pai_dlc_mfu / pai_dlc_tokens_per_second（collector 每 5 分钟写入）
 *  - labels：jobId / quotaId / model（旧单阶段无 stage/role）；多阶段额外 stage/role
 *  - 兼容旧序列：无 stage 标签 → stage=train、role=actor、legacy=true
 *  - stage 过滤：返回的 series 只留该 stage，但 stages 始终返回全量阶段列表（供 UI 下拉不塌缩）
 *  - 不做任何补点/插值/0 填充：缺点就是缺点，UI 按点断线
 */
export const MFU_HISTORY_METRICS = {
  mfu: 'pai_dlc_mfu',
  tokensPerSecond: 'pai_dlc_tokens_per_second',
};

export const MFU_HISTORY_RANGES = {
  '1h': 3600e3,
  '24h': 86400e3,
  '7d': 7 * 86400e3,
  '30d': 30 * 86400e3,
};

function errWithCode(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/** 单个指标的行 → 规范化序列（旧无 stage 标签 → stage=train, role=actor, legacy=true） */
export function normalizeMfuHistorySeries(metricName, rows) {
  const metric = metricName === MFU_HISTORY_METRICS.mfu ? 'mfu' : 'tokensPerSecond';
  const out = [];
  for (const s of (Array.isArray(rows) ? rows : [])) {
    if (!s) continue;
    const labels = s.labels || {};
    const legacy = labels.stage == null;
    const stage = legacy ? 'train' : (String(labels.stage).trim() || 'train');
    const role = String(labels.role || '').trim() || 'actor';
    const points = (Array.isArray(s.points) ? s.points : [])
      .map((p) => ({ ts: Number(p?.ts), value: Number(p?.value) }))
      .filter((p) => Number.isFinite(p.ts) && Number.isFinite(p.value))
      .sort((a, b) => a.ts - b.ts);
    if (points.length === 0) continue;
    out.push({ metric, stage, role, legacy, points });
  }
  return out;
}

export function sortMfuStages(stages) {
  return [...new Set(stages.filter(Boolean))].sort((a, b) => {
    if (a === 'train' && b !== 'train') return -1;
    if (b === 'train' && a !== 'train') return 1;
    return String(a).localeCompare(String(b));
  });
}

/**
 * 读训练 MFU 历史（TSDB，只读）。
 * @throws {Error & {code:'BAD_RANGE'|'BAD_JOB_ID'|'HISTORY_ERROR'}}
 */
export async function fetchMfuHistory({ store, jobId, range = '24h', stage = '', end, limit = 200000 } = {}) {
  const job = String(jobId || '').trim();
  if (!job) throw errWithCode('缺少 jobId', 'BAD_JOB_ID');
  const span = MFU_HISTORY_RANGES[range];
  if (!span) throw errWithCode('range 只支持 1h / 24h / 7d / 30d', 'BAD_RANGE');
  const endMs = Number.isFinite(Number(end)) ? Number(end) : Date.now();
  const start = endMs - span;
  const stageFilter = String(stage || '').trim();
  const query = (metricName) => store.queryRange({
    metricName,
    matchers: [{ name: 'jobId', value: job }],
    start,
    end: endMs,
    limit,
  });
  const [mfuRows, tokRows] = await Promise.all([
    query(MFU_HISTORY_METRICS.mfu),
    query(MFU_HISTORY_METRICS.tokensPerSecond),
  ]);
  if (mfuRows?.error) throw errWithCode(String(mfuRows.error), 'HISTORY_ERROR');
  if (tokRows?.error) throw errWithCode(String(tokRows.error), 'HISTORY_ERROR');
  const allSeries = [
    ...normalizeMfuHistorySeries(MFU_HISTORY_METRICS.mfu, mfuRows?.series),
    ...normalizeMfuHistorySeries(MFU_HISTORY_METRICS.tokensPerSecond, tokRows?.series),
  ];
  const stages = sortMfuStages(allSeries.map((s) => s.stage));
  const series = stageFilter ? allSeries.filter((s) => s.stage === stageFilter) : allSeries;
  return {
    ok: true,
    jobId: job,
    range,
    start,
    end: endMs,
    stage: stageFilter || null,
    stages,
    series,
    metrics: Object.values(MFU_HISTORY_METRICS),
  };
}
