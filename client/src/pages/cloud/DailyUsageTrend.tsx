/**
 * 每日使用趋势（B2）：近 N 天的两条集群级曲线。
 *
 * ## 数据来源
 *
 * `GET /api/cloud/aliyun/usage-daily?days=N` → 后端从 TSDB 日聚合
 * （`pai/usage-daily.js`：`pai_node_gpu_utilization`，天按**北京时间**切）。
 *
 * ## 口径
 *
 * - **空转卡数** = 当天各采样时刻「空转（utilization <= 0）卡数」的平均值
 * - **平均利用率** = 当天所有采样点的平均值
 * - **不做「按人 top」时间序列**（按人依赖归因快照，跨天要另存一份；d24 定首版不做）
 * - 只用节点卡序列，不叠加 DSW 序列 —— 两者是同一批卡的两种视角，加起来会重复计数
 */
import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../api/client';
import {
  hasSample, latestSampledDay, missingSampleDays, buildTrendSegments, niceMax, type DailyUsageItem,
} from '../../utils/dailyUsage';

interface DailyResp {
  ok: boolean;
  days?: number;
  items?: DailyUsageItem[];
  timezone?: string;
  error?: string;
  code?: string;
}


/** 折线图几何（viewBox 坐标，宽度 560 在 100% 宽的容器里缩放） */
const CW = 560; const CH = 120; const PAD_X = 10; const PAD_TOP = 14; const PAD_BOTTOM = 20;

/**
 * 折线图：**无采样日断开不连线**（按 `buildTrendSegments` 的分段分别画 polyline）。
 * y 轴有 0 / 中值 / 最大值三条刻度线；每天有透明命中区，hover 显示数值或「无采样」。
 */
function TrendChart({
  items, pick, unit, color, testId, nosampleTestId,
}: {
  items: DailyUsageItem[];
  pick: (d: DailyUsageItem) => number | null;
  unit: string;
  color: string;
  testId: string;
  nosampleTestId?: string;
}) {
  const n = items.length;
  const values = items.filter((d) => hasSample(d)).map(pick).filter((v): v is number => v != null && Number.isFinite(v));
  const yMax = niceMax(values);
  const x = (idx: number) => (n <= 1 ? CW / 2 : PAD_X + (idx * (CW - 2 * PAD_X)) / (n - 1));
  const y = (v: number) => CH - PAD_BOTTOM - (Math.max(0, Math.min(v, yMax)) / yMax) * (CH - PAD_TOP - PAD_BOTTOM);
  const segs = buildTrendSegments(items, pick);
  return (
    <div data-testid={testId}>
      <svg viewBox={`0 0 ${CW} ${CH}`} style={{ width: '100%', height: 'auto' }} role="img">
        {[0, yMax / 2, yMax].map((v) => (
          <g key={v}>
            <line x1={0} x2={CW} y1={y(v)} y2={y(v)} stroke="#374151" strokeDasharray="2 3" strokeWidth="1" />
            <text x={2} y={y(v) - 3} fontSize="10" fill="#6b7280">{v}</text>
          </g>
        ))}
        {/* 无采样日：灰色竖带 + hover 说明（先画，避免盖住折线） */}
        {items.map((d, idx) => (!hasSample(d) ? (
          <g key={d.day} data-testid={nosampleTestId}>
            <rect x={x(idx) - 4} y={PAD_TOP} width={8} height={CH - PAD_TOP - PAD_BOTTOM} fill="#1f2937" />
            <title>{`${d.day} · 该日无采样（采集器尚未运行）`}</title>
          </g>
        ) : null))}
        {/* 折线：按段画，段之间不连 */}
        {segs.map((seg, i) => (seg.length > 1 ? (
          <polyline
            key={i}
            data-testid={`${testId}-segment`}
            points={seg.map((p) => `${x(p.index)},${y(p.value)}`).join(' ')}
            fill="none" stroke={color} strokeWidth="2"
          />
        ) : null))}
        {/* 采样点 + hover 命中区 */}
        {segs.flat().map((p) => (
          <g key={p.day}>
            <circle cx={x(p.index)} cy={y(p.value)} r={2.5} fill={color} />
            <rect
              data-testid={`${testId}-point`}
              x={x(p.index) - 6} y={PAD_TOP} width={12} height={CH - PAD_TOP - PAD_BOTTOM}
              fill="transparent"
            >
              <title>{`${p.day} · ${p.value}${unit}`}</title>
            </rect>
          </g>
        ))}
      </svg>
      <div className="flex justify-between text-[9px] text-dark-600 mt-0.5">
        <span>{items[0]?.day}</span>
        <span>{items[n - 1]?.day}</span>
      </div>
    </div>
  );
}

const RANGES = [7, 14, 30] as const;

export default function DailyUsageTrend() {
  const [days, setDays] = useState<number>(7);
  const [data, setData] = useState<DailyResp | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const r = await apiFetch<DailyResp>(`/api/cloud/aliyun/usage-daily?days=${days}`);
      setData(r);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => { void load(); }, [load]);

  const items: DailyUsageItem[] = Array.isArray(data?.items) ? (data!.items as DailyUsageItem[]) : [];
  const withData = items.filter((d) => hasSample(d));
  const latest = latestSampledDay(items);
  const missing = missingSampleDays(items);

  return (
    <section className="glass rounded-xl p-5" data-testid="daily-usage-trend">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-dark-200">每日使用趋势</h2>
          <span className="text-[10px] text-dark-500">按北京时间切日 · 来自 TSDB；30 天内数据可能含回填（覆盖率与实时不同）</span>
        </div>
        <div className="flex items-center gap-1.5">
          {RANGES.map((n) => (
            <button
              key={n}
              onClick={() => setDays(n)}
              className={`text-[10px] px-2 py-0.5 rounded border ${
                days === n
                  ? 'border-sky-500/60 text-sky-300 bg-sky-500/10'
                  : 'border-dark-700 text-dark-400 hover:text-dark-200'
              }`}
            >{n} 天</button>
          ))}
          <button
            onClick={() => void load()}
            disabled={loading}
            className="text-[11px] px-2 py-1 rounded border border-dark-700 text-dark-400 hover:text-dark-200 disabled:opacity-50"
          >{loading ? '读取中…' : '刷新'}</button>
        </div>
      </div>

      {error && <p className="text-[11px] text-amber-300/80">{error}</p>}
      {!error && data && data.ok === false && (
        <p className="text-[11px] text-amber-300/80">{data.error || data.code || '读取失败'}</p>
      )}
      {!error && items.length === 0 && !loading && (
        <p className="text-[11px] text-dark-500" data-testid="daily-usage-empty">
          暂无历史数据 —— 采集器每 5 分钟把 PAI 指标写入 TSDB，需要积累至少一天的数据才会出现趋势
        </p>
      )}

      {items.length > 0 && (
        <div className="space-y-4">
          {withData.length === 0 && (
            <p className="text-[11px] text-dark-500" data-testid="daily-usage-all-empty">
              近 {items.length} 天都还没有采样数据（采集器尚未运行或尚未写入）
            </p>
          )}

          {/* 空转卡数（折线，无采样日断线） */}
            {withData.length > 0 && (
            <div>
              <p className="text-[11px] text-dark-500 mb-1">空转卡数（当天各采样时刻的平均）</p>
              <TrendChart
                items={items}
                pick={(d) => d.idleCards}
                unit=" 卡"
                color="#ef4444"
                testId="daily-usage-idle"
                nosampleTestId="daily-usage-nosample"
              />
            </div>
            )}

            {/* 平均利用率（折线，无采样日断线） */}
            {withData.length > 0 && (
            <div>
              <p className="text-[11px] text-dark-500 mb-1">平均利用率（%）</p>
              <TrendChart
                items={items}
                pick={(d) => d.avgUtilization}
                unit="%"
                color="#38bdf8"
                testId="daily-usage-util"
                nosampleTestId="daily-usage-nosample-util"
              />
            </div>
            )}

            {/* 汇总说明：无采样的天数必须说出来，否则读者会以为趋势是平线 */}
          {missing > 0 && (
            <p className="text-[10px] text-dark-500" data-testid="daily-usage-missing">
              近 {items.length} 天中有 <span className="font-mono">{missing}</span> 天无采样
              （采集器上线前的日期不算 0 卡空转）
            </p>
          )}

          {/* 最近有采样的一天 */}
          <p className="text-[11px] text-dark-400" data-testid="daily-usage-latest">
            {latest ? (
              <>
                最近有采样的一天 {latest.day}：空转{' '}
                <span className="font-mono text-red-300">{latest.idleCards}</span> 卡，
                平均利用率 <span className="font-mono text-sky-300">{latest.avgUtilization ?? '—'}%</span>
              </>
            ) : (
              '尚无采集数据'
            )}
          </p>
        </div>
      )}
    </section>
  );
}
