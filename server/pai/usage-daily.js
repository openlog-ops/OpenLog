/**
 * 「每日使用趋势」的日聚合（B 批）。
 *
 * ## 数据来源
 *
 * 只读 TSDB 里的 `pai_node_gpu_utilization`（节点卡级，由 metrics-collector 每 5 分钟写入）。
 * **不再叠加 `pai_dsw_gpu_utilization`** —— 两者是同一批卡的两种视角
 * （节点视角按 node/gpu，DSW 视角按 instanceId/gpu），加起来会**重复计数**。
 *
 * ## 口径（d24 定稿）
 *
 * - **天按北京时间切**（UTC+8），不是 UTC —— 否则「昨天」会少 8 小时
 * - 空转 = `utilization <= 0`（与归因页一致）
 * - 平均利用率 = 当天所有采样点的平均值
 * - 空转卡数 = 当天各采样时刻「空转的卡数」的平均值（按时刻求平均，不是按序列）
 *
 * ## 为什么按天分别查
 *
 * 7 天 × 104 序列 × 288 点/天 ≈ 21 万行，超过 store.queryRange 的 MAX_READ_ROWS(20 万)。
 * 逐天查（每天 ~3 万行）既避开上限，也让实现不依赖 SQL 方言的日期函数。
 */
import { NODE_METRIC } from './metrics-collector.js';

/** 北京时间的日边界（天按 UTC+8 切） */
export const BJ_OFFSET_MS = 8 * 3600_000;

/** 把毫秒时间戳归到北京时间的那一天（YYYY-MM-DD） */
export function beijingDayKey(ms) {
  const d = new Date(Number(ms) + BJ_OFFSET_MS);
  return d.toISOString().slice(0, 10);
}

/** 北京时间某一天的起点（00:00 +08:00）的毫秒 */
export function beijingDayStartMs(dayKey) {
  const t = Date.parse(`${dayKey}T00:00:00+08:00`);
  return Number.isFinite(t) ? t : NaN;
}

/**
 * 按配额筛选序列 + 旧序列兼容去重（多配额 · 第 2 步）。
 *
 * - `quotaId` 没给 → 不过滤（旧调用/旧测试行为不变）
 * - `quotaId === defaultQuota` → 同时命中「无 quota 标签的旧序列」与新加 quota 标签的默认配额序列
 * - 其它配额 → 只命中 `labels.quota === quotaId`
 * - 同一 (node, gpu, ts) 只留一条（新旧序列可能在同一时间点重叠，避免重复计数）
 */
export function mergeQuotaSeries(seriesList, { quotaId, defaultQuota } = {}) {
  const list = Array.isArray(seriesList) ? seriesList : [];
  if (!quotaId) return list;
  const isDefault = quotaId === defaultQuota;
  const kept = list.filter((s) => {
    const q = s?.labels?.quota;
    if (q === quotaId) return true;
    if (isDefault && (q === undefined || q === null || q === '')) return true; // 旧序列
    return false;
  });
  const seen = new Set();
  const byBase = new Map();
  for (const s of kept) {
    const base = `${s?.labels?.node ?? ''}|${s?.labels?.gpu ?? ''}`;
    let entry = byBase.get(base);
    if (!entry) { entry = { ...s, points: [] }; byBase.set(base, entry); }
    for (const p of (s.points || [])) {
      const k = `${base}|${p.ts}`;
      if (seen.has(k)) continue;
      seen.add(k);
      entry.points.push(p);
    }
  }
  return [...byBase.values()].filter((x) => x.points.length > 0);
}


/**
 * 从 queryRange 的返回里聚合出「当天的两个数」。
 *
 * @param {{series:Array<{labels:Object, points:Array<{ts:number,value:number}>}>}} rangeResult
 */
export function aggregateOneDay(rangeResult) {
  const series = Array.isArray(rangeResult?.series) ? rangeResult.series : [];
  /** ts → 该时刻的空转卡数；以及 ts → 该时刻样本数 */
  const perTsIdle = new Map();
  let sum = 0; let n = 0;
  for (const s of series) {
    for (const p of (s.points || [])) {
      const v = Number(p.value);
      if (!Number.isFinite(v)) continue;
      sum += v; n += 1;
      if (v <= 0) {
        const k = Number(p.ts);
        perTsIdle.set(k, (perTsIdle.get(k) || 0) + 1);
      }
    }
  }
  const avgUtilization = n > 0 ? Math.round((sum / n) * 100) / 100 : null;
  const idleCards = perTsIdle.size > 0
    ? Math.round(([...perTsIdle.values()].reduce((a, b) => a + b, 0) / perTsIdle.size) * 10) / 10
    : 0;
  return { avgUtilization, idleCards, samples: n, seriesCount: series.length };
}

/**
 * 近 N 天的日聚合。
 *
 * @param {object} opts
 * @param {object} opts.store        TSDB store（有 queryRange）
 * @param {number} [opts.days]      默认 7，最多 30（TSDB 保留期）
 * @param {number} [opts.nowMs]
 * @param {string} [opts.metricName] 默认 NODE_METRIC
 */
export async function collectDailyUsage({ store, days = 7, nowMs = Date.now(), metricName = NODE_METRIC, quotaId, defaultQuota } = {}) {
  const n = Math.max(1, Math.min(30, Math.floor(Number(days) || 7)));
  const todayStart = beijingDayStartMs(beijingDayKey(nowMs));
  const out = [];
  for (let i = n - 1; i >= 0; i -= 1) {
    const dayStart = todayStart - i * 86400_000;
    const day = beijingDayKey(dayStart);
    const end = Math.min(dayStart + 86400_000 - 1, nowMs);
    let res = { series: [], truncated: false };
    let error = null;
    try {
      res = await store.queryRange({
        metricName, start: dayStart, end, limit: 200_000,
      });
      if (res?.error) error = res.error;
    } catch (err) {
      error = String(err?.message || err);
    }
    const scoped = mergeQuotaSeries(res?.series, { quotaId, defaultQuota });
    const agg = aggregateOneDay({ ...res, series: scoped });
    out.push({
      day,
      idleCards: agg.idleCards,
      avgUtilization: agg.avgUtilization,
      samples: agg.samples,
      seriesCount: agg.seriesCount,
      ...(error ? { error } : {}),
    });
  }
  return {
    ok: true,
    metric: metricName,
    ...(quotaId ? { quotaId } : {}),
    timezone: 'Asia/Shanghai',
    days: n,
    range: { start: todayStart - (n - 1) * 86400_000, end: nowMs },
    items: out,
  };
}

/**
 * 把单实例历史的 queryRange 结果聚合成：
 *   · `points`：每个时间点**各卡平均**（画一条线用）
 *   · `series`：按 gpu 拆开（想看某一卡时用）
 *
 * 与日聚合一样只做形状转换，不查库 —— 便于单测。
 */
export function aggregateHistorySeries(seriesList) {
  const list = Array.isArray(seriesList) ? seriesList : [];
  const byGpu = new Map();
  const perTs = new Map();
  for (const s of list) {
    const gpu = String(s?.labels?.gpu ?? '?');
    const pts = (s.points || [])
      .map((p) => ({ ts: Number(p.ts), value: Number(p.value) }))
      .filter((p) => Number.isFinite(p.ts) && Number.isFinite(p.value));
    byGpu.set(gpu, pts);
    for (const p of pts) {
      const cur = perTs.get(p.ts) || { sum: 0, n: 0 };
      cur.sum += p.value; cur.n += 1; perTs.set(p.ts, cur);
    }
  }
  const points = [...perTs.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([ts, v]) => ({ ts, value: Math.round((v.sum / v.n) * 100) / 100 }));
  return { points, series: [...byGpu.entries()].map(([gpu, pts]) => ({ gpu, points: pts })) };
}
