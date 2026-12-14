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
  const maxIdle = Math.max(1, ...withData.map((d) => d.idleCards || 0));
  const maxUtil = Math.max(1, ...withData.map((d) => d.avgUtilization ?? 0));
  const latest = latestSampledDay(items);
  const missing = missingSampleDays(items);

  return (
    <section className="glass rounded-xl p-5" data-testid="daily-usage-trend">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-dark-200">每日使用趋势</h2>
          <span className="text-[10px] text-dark-500">按北京时间切日 · 来自 TSDB</span>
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

          {/* 空转卡数 */}
          {withData.length > 0 && (
          <div>
            <p className="text-[11px] text-dark-500 mb-1">空转卡数（当天各采样时刻的平均）</p>
            <div className="flex items-end gap-1 h-16" data-testid="daily-usage-idle">
              {items.map((d) => (
                hasSample(d) ? (
                  <div
                    key={d.day}
                    className="flex-1 flex flex-col justify-end"
                    data-testid="daily-usage-bar-idle-sampled"
                    title={`${d.day} · 空转 ${d.idleCards} 卡 · 样本 ${d.samples}`}
                  >
                    <div
                      className="bg-red-500/70 rounded-t-sm min-h-[1px]"
                      style={{ height: `${Math.max(2, (d.idleCards / maxIdle) * 100)}%` }}
                    />
                  </div>
                ) : (
                  /* 无采样：不画红柱（0 卡空转是假的）；画一根灰细线 + hover 说明 */
                  <div
                    key={d.day}
                    className="flex-1 flex flex-col justify-end"
                    data-testid="daily-usage-nosample"
                    title={`${d.day} · 该日无采样（采集器尚未运行）`}
                  >
                    <div className="bg-dark-700 rounded-t-sm h-[2px]" />
                  </div>
                )
              ))}
            </div>
            <div className="flex justify-between text-[9px] text-dark-600 mt-1">
              <span>{items[0].day}</span>
              <span>{items[items.length - 1].day}</span>
            </div>
          </div>
          )}

          {/* 平均利用率 */}
          {withData.length > 0 && (
          <div>
            <p className="text-[11px] text-dark-500 mb-1">平均利用率（%）</p>
            <div className="flex items-end gap-1 h-16" data-testid="daily-usage-util">
              {items.map((d) => (
                hasSample(d) && d.avgUtilization != null ? (
                  <div
                    key={d.day}
                    className="flex-1 flex flex-col justify-end"
                    title={`${d.day} · 平均利用率 ${d.avgUtilization}% · 样本 ${d.samples}`}
                  >
                    <div
                      className="bg-sky-500/70 rounded-t-sm min-h-[1px]"
                      style={{ height: `${Math.max(2, (d.avgUtilization / maxUtil) * 100)}%` }}
                    />
                  </div>
                ) : (
                  <div
                    key={d.day}
                    className="flex-1 flex flex-col justify-end"
                    title={`${d.day} · 该日无采样（采集器尚未运行）`}
                  >
                    <div className="bg-dark-700 rounded-t-sm h-[2px]" />
                  </div>
                )
              ))}
            </div>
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
