/** 训练 MFU 趋势：TSDB 历史响应的纯函数/类型（与 api 路由 /jobs/:id/mfu/history 对应）。 */
export type MfuMetricKey = 'mfu' | 'tokensPerSecond';
export interface MfuTrendPoint { ts: number; value: number }
export interface MfuTrendSeries {
  metric: MfuMetricKey;
  stage: string;
  role: string;
  legacy?: boolean;
  points: MfuTrendPoint[];
}
export interface MfuHistoryResponse {
  ok: boolean;
  jobId?: string;
  range?: string;
  start?: number;
  end?: number;
  stage?: string | null;
  stages?: string[];
  series?: MfuTrendSeries[];
  error?: string;
  code?: string;
}

/** stage 固定色板（最多 4 条序列；超过 4 条时只画前 4 条并提示） */
export const STAGE_COLORS = ['#38bdf8', '#f59e0b', '#a78bfa', '#34d399'] as const;

/**
 * 按时间缺口切段：缺口 > max(2.5 × 中位采样间隔, 10 分钟) 就断线。
 * 只使用真实 TSDB 点，不插值、不补 0；缺点/缺 X 的地方自然断开。
 */
export function splitSeriesByGap(points: MfuTrendPoint[], gapMs?: number): MfuTrendPoint[][] {
  const pts = (Array.isArray(points) ? points : [])
    .filter((p) => p && Number.isFinite(p.ts) && Number.isFinite(p.value))
    .slice()
    .sort((a, b) => a.ts - b.ts);
  if (pts.length === 0) return [];
  let threshold = gapMs;
  if (!(typeof threshold === 'number' && Number.isFinite(threshold) && threshold > 0)) {
    const gaps: number[] = [];
    for (let i = 1; i < pts.length; i++) {
      const g = pts[i].ts - pts[i - 1].ts;
      if (g > 0) gaps.push(g);
    }
    gaps.sort((a, b) => a - b);
    const median = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 300_000;
    threshold = Math.max(median * 2.5, 10 * 60 * 1000);
  }
  const segments: MfuTrendPoint[][] = [];
  let cur: MfuTrendPoint[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].ts - pts[i - 1].ts > threshold) {
      segments.push(cur);
      cur = [pts[i]];
    } else {
      cur.push(pts[i]);
    }
  }
  segments.push(cur);
  return segments;
}

export function fmtTrendValue(metric: MfuMetricKey, v: number): string {
  if (metric === 'mfu') return `${v.toFixed(1)}%`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(Math.round(v));
}
