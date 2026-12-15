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
 * - **GPU 设备使用率** = 当天所有采样点的平均值（云监控 duty cycle，不是 MFU）
 * - **不做「按人 top」时间序列**（按人依赖归因快照，跨天要另存一份；d24 定首版不做）
 * - 只用节点卡序列，不叠加 DSW 序列 —— 两者是同一批卡的两种视角，加起来会重复计数
 */
import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../api/client';
import { ResponsiveContainer, LineChart, Line, XAxis, YAxis, Tooltip } from 'recharts';
import {
  hasSample, latestSampledDay, missingSampleDays, type DailyUsageItem,
} from '../../utils/dailyUsage';

interface DailyResp {
  ok: boolean;
  days?: number;
  items?: DailyUsageItem[];
  timezone?: string;
  error?: string;
  code?: string;
}


const TOOLTIP_STYLE = {
  background: 'var(--c-dark-900)',
  border: '1px solid #32323a',
  borderRadius: '8px',
  fontSize: 12,
  padding: '6px 8px',
};

/** Tooltip 内容：无采样日（value=null）显示「该日无采样」，而不是空白 */
function TrendTooltip({ active, payload, label, unit }: any) {
  if (!active) return null;
  const row = payload?.[0]?.payload;
  const day = row?.day ?? label;
  const v = row?.value;
  if (v == null) {
    return <div style={TOOLTIP_STYLE}>{day} · 该日无采样（采集器尚未运行）</div>;
  }
  return (
    <div style={TOOLTIP_STYLE}>
      {day} · {v}{unit}{row?.samples != null ? ` · 样本 ${row.samples}` : ''}
    </div>
  );
}

/**
 * 折线图（recharts）：**无采样日断开不连线** —— 数据层把该日 value 置 null +
 * `connectNulls={false}`。样式与 Monitor / TsdbSection 同一套（字号 12 / 线宽 2 / 同款 Tooltip）。
 * 无采样日在图表下方以图例列出（`data-testid="…nosample"`），hover 提示原因。
 */
function TrendChart({
  items, pick, unit, color, testId, nosampleTestId, isUtil = false,
}: {
  items: DailyUsageItem[];
  pick: (d: DailyUsageItem) => number | null;
  unit: string;
  color: string;
  testId: string;
  nosampleTestId?: string;
  isUtil?: boolean;
}) {
  const data = items.map((d) => ({
    day: d.day,
    value: hasSample(d) ? pick(d) : null,
    samples: d.samples,
  }));
  const noSample = items.filter((d) => !hasSample(d));
  return (
    <div data-testid={testId}>
      <div className="h-40">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={data} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
            <XAxis
              dataKey="day"
              tick={{ fontSize: 11 }}
              minTickGap={40}
              tickFormatter={(v: string) => String(v).slice(5)}
            />
            <YAxis
              tick={{ fontSize: 12 }}
              stroke="var(--c-dark-500)"
              width={44}
              domain={isUtil ? [0, 100] : undefined}
              allowDecimals={!isUtil}
              tickFormatter={isUtil ? (v: number) => `${v}%` : undefined}
            />
            <Tooltip content={(props: any) => <TrendTooltip {...props} unit={unit} />} />
            <Line
              type="monotone"
              dataKey="value"
              stroke={color}
              strokeWidth={2}
              dot={{ r: 2.5 }}
              activeDot={{ r: 4 }}
              connectNulls={false}
              isAnimationActive={false}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>
      {/* 无论有没有无采样日都占同一行高（否则有/无 missing 日 → 区块高度差 → 切配额页面抖动） */}
      <div className="mt-1 flex min-h-[16px] flex-nowrap items-center gap-x-2 overflow-hidden whitespace-nowrap text-[10px] text-dark-500">
        {noSample.length > 0 && (
          <>
            <span className="flex-shrink-0">无采样：</span>
            {noSample.map((d) => (
              <span
                key={d.day}
                data-testid={nosampleTestId}
                className="flex-shrink-0"
                title={`${d.day} · 该日无采样（采集器尚未运行）`}
              >
                {d.day.slice(5)}
              </span>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

const RANGES = [7, 14, 30] as const;

export default function DailyUsageTrend({ notCollected = false, pending = false, quotaId }: { notCollected?: boolean; pending?: boolean; quotaId?: string } = {}) {
  const [days, setDays] = useState<number>(7);
  const [data, setData] = useState<DailyResp | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      // 多配额（第 2 步）：带选中配额 → 服务端按 quota 筛序列（旧序列无 quota 标签的兼容在服务端）
      const q = new URLSearchParams({ days: String(days) });
      if (quotaId) q.set('quotaId', quotaId);
      const r = await apiFetch<DailyResp>(`/api/cloud/aliyun/usage-daily?${q}`);
      setData(r);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [days, quotaId]);

  // 切配额：先清旧配额的数据（不能把上一配额的折线当新配额的显示）
  useEffect(() => { setData(null); setError(null); }, [quotaId]);
  useEffect(() => { if (!notCollected && !pending) void load(); }, [load, notCollected, pending]);

  const items: DailyUsageItem[] = Array.isArray(data?.items) ? (data!.items as DailyUsageItem[]) : [];
  const withData = items.filter((d) => hasSample(d));
  const latest = latestSampledDay(items);
  const missing = missingSampleDays(items);

  if (notCollected) {
    return (
      <section className="glass rounded-xl p-5 min-h-[580px]" data-testid="daily-usage-trend">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-dark-200">每日使用趋势</h2>
          </div>
        </div>
        <p className="text-[11px] text-dark-500" data-testid="daily-usage-uncollected">
          该配额尚未接入采集 —— 每日趋势需第 2 步（TSDB 加 quota 标签）
        </p>
      </section>
    );
  }

  return (
    <section className="glass rounded-xl p-5 min-h-[580px]" data-testid="daily-usage-trend">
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

            {/* GPU 设备使用率（云监控 duty cycle，不是 MFU；折线，无采样日断线） */}
            {withData.length > 0 && (
            <div>
              <p className="text-[11px] text-dark-500 mb-1" title="云监控 GPU 设备使用率（duty cycle），不是 MFU">GPU 设备使用率（%）</p>
              <TrendChart
                items={items}
                pick={(d) => d.avgUtilization}
                unit="%"
                color="#38bdf8"
                testId="daily-usage-util"
                nosampleTestId="daily-usage-nosample-util"
                isUtil
              />
            </div>
            )}

            {/* 汇总说明：无采样的天数必须说出来，否则读者会以为趋势是平线 */}
          <p className="min-h-[15px] text-[10px] text-dark-500" data-testid="daily-usage-missing">
              {missing > 0
                ? <>近 {items.length} 天中有 <span className="font-mono">{missing}</span> 天无采样（采集器上线前的日期不算 0 卡空转）</>
                : <span className="invisible">全部有采样</span>}
            </p>

          {/* 最近有采样的一天 */}
          <p className="text-[11px] text-dark-400" data-testid="daily-usage-latest" title="云监控 GPU 设备使用率（duty cycle），不是 MFU">
            {latest ? (
              <>
                最近有采样的一天 {latest.day}：空转{' '}
                <span className="font-mono text-red-300">{latest.idleCards}</span> 卡，
                设备使用率 <span className="font-mono text-sky-300">{latest.avgUtilization ?? '—'}%</span>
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
