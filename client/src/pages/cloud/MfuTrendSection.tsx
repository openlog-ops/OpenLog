import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../../api/client';
import {
  STAGE_COLORS, fmtTrendValue, splitSeriesByGap,
  type MfuHistoryResponse, type MfuMetricKey, type MfuTrendSeries,
} from './mfuTrend';

const RANGES = ['1h', '24h', '7d', '30d'] as const;

/** 简易 SVG 折线图：固定 ≤4 色；按点断线（不补 0/不插值）；stage 筛选由 API + 下拉完成。 */
export default function MfuTrendSection({ jobId }: { jobId: string }) {
  const [range, setRange] = useState('24h');
  const [stage, setStage] = useState('');
  const [metric, setMetric] = useState<MfuMetricKey>('mfu');
  const [data, setData] = useState<MfuHistoryResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const q = new URLSearchParams({ range });
      if (stage) q.set('stage', stage);
      const r = await apiFetch<MfuHistoryResponse>(`/api/cloud/aliyun/jobs/${encodeURIComponent(jobId)}/mfu/history?${q.toString()}`);
      if (!r?.ok) throw new Error(r?.error || '读取失败');
      setData(r);
    } catch (e) {
      setData(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [jobId, range, stage]);

  useEffect(() => { void load(); }, [load]);

  const stages = data?.stages || [];
  const metricSeries: MfuTrendSeries[] = useMemo(
    () => (data?.series || []).filter((s) => s.metric === metric),
    [data, metric],
  );
  const shown = metricSeries.slice(0, 4);
  const hiddenCount = Math.max(0, metricSeries.length - 4);
  const allPoints = shown.flatMap((s) => s.points);
  const hasData = allPoints.length > 0;

  const W = 560, H = 170, L = 46, R = 12, T = 12, B = 24;
  const tMinRaw = typeof data?.start === 'number' ? data.start : Math.min(...(allPoints.map((p) => p.ts)));
  const tMaxRaw = typeof data?.end === 'number' ? data.end : Math.max(...(allPoints.map((p) => p.ts)));
  const tMin = Number.isFinite(tMinRaw) ? tMinRaw : 0;
  const tMax = Number.isFinite(tMaxRaw) && tMaxRaw > tMin ? tMaxRaw : tMin + 1;
  const maxVal = hasData ? Math.max(...allPoints.map((p) => p.value)) : 0;
  const yMax = Math.max(hasData ? maxVal * 1.15 : 1, 0.01);
  const x = (ts: number) => L + ((ts - tMin) / (tMax - tMin)) * (W - L - R);
  const y = (v: number) => T + (1 - v / yMax) * (H - T - B);
  const fmtTime = (ts: number) => {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  };

  return (
    <section data-testid="mfu-trend-section" className="rounded-lg border border-dark-700/60 bg-dark-800/30 px-3 py-2 text-[11px] text-dark-300 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-dark-200">训练趋势（TSDB）</span>
        <div className="flex flex-wrap items-center gap-2">
          <select
            data-testid="mfu-trend-range"
            value={range}
            onChange={(e) => setRange(e.target.value)}
            className="rounded border border-dark-700 bg-dark-900 px-1.5 py-0.5 text-[10px] text-dark-300"
            title="时间范围"
          >
            {RANGES.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
          <select
            data-testid="mfu-trend-stage"
            value={stage}
            onChange={(e) => setStage(e.target.value)}
            className="rounded border border-dark-700 bg-dark-900 px-1.5 py-0.5 text-[10px] text-dark-300"
            title="阶段筛选"
          >
            <option value="">全部阶段</option>
            {stages.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
          <select
            data-testid="mfu-trend-metric"
            value={metric}
            onChange={(e) => setMetric(e.target.value as MfuMetricKey)}
            className="rounded border border-dark-700 bg-dark-900 px-1.5 py-0.5 text-[10px] text-dark-300"
            title="指标"
          >
            <option value="mfu">MFU %</option>
            <option value="tokensPerSecond">tokens/s</option>
          </select>
        </div>
      </div>

      {loading && <p className="text-[10px] text-dark-500">读取中…</p>}
      {error && (
        <div data-testid="mfu-trend-error" className="text-[10px] text-amber-300">
          读取 MFU 历史失败：{error}
        </div>
      )}
      {!loading && !error && !hasData && (
        <p data-testid="mfu-trend-empty" className="text-[10px] text-dark-500">
          暂无历史数据：该范围/阶段/指标没有 TSDB 采样（采集器每 5 分钟写入；需要积累或该指标不可用）。
        </p>
      )}

      {hasData && (
        <div className="overflow-x-auto">
          <svg data-testid="mfu-trend-chart" viewBox={`0 0 ${W} ${H}`} className="w-full min-w-[360px] h-[170px]" role="img" aria-label="MFU 趋势图">
            {[0, 0.5, 1].map((f) => (
              <g key={f}>
                <line x1={L} x2={W - R} y1={y(yMax * f)} y2={y(yMax * f)} stroke="#334155" strokeWidth="0.6" />
                <text x={L - 4} y={y(yMax * f) + 3} textAnchor="end" fontSize="8" fill="#94a3b8">{fmtTrendValue(metric, yMax * f)}</text>
              </g>
            ))}
            {shown.map((s, idx) => {
              const segs = splitSeriesByGap(s.points);
              const d = segs.map((seg) => seg.map((p, i) => `${i === 0 ? 'M' : 'L'} ${x(p.ts).toFixed(1)} ${y(p.value).toFixed(1)}`).join(' ')).join(' ');
              return <path key={`${s.stage}:${s.role}:${s.legacy ? 'legacy' : 'new'}:${idx}`} data-testid={`mfu-trend-line-${idx}`} d={d} fill="none" stroke={STAGE_COLORS[idx]} strokeWidth="1.4" />;
            })}
            <text x={L} y={H - 6} fontSize="8" fill="#94a3b8">{fmtTime(tMin)}</text>
            <text x={W - R} y={H - 6} textAnchor="end" fontSize="8" fill="#94a3b8">{fmtTime(tMax)}</text>
          </svg>
          <div className="flex flex-wrap items-center gap-3 text-[10px] text-dark-500">
            {shown.map((s, idx) => (
              <span key={`${s.stage}:${s.role}:${s.legacy ? 'legacy' : 'new'}:${idx}`} data-testid="mfu-trend-legend" className="inline-flex items-center gap-1">
                <span className="inline-block w-2 h-2 rounded-full" style={{ backgroundColor: STAGE_COLORS[idx] }} />
                {s.stage}{s.role !== 'actor' ? ` · ${s.role}` : ''}{s.legacy ? '（旧序列）' : ''}
              </span>
            ))}
            {hiddenCount > 0 && <span>仅显示前 4 个序列（共 {metricSeries.length} 个）</span>}
          </div>
        </div>
      )}

      <p data-testid="mfu-trend-note" className="text-[10px] text-dark-600">
        数据来源：TSDB 既有序列（pai_dlc_mfu / pai_dlc_tokens_per_second，采集器每 5 分钟写入）· 旧无 stage 序列按 train 兼容 · 缺 X 断线、不补 0
      </p>
    </section>
  );
}
