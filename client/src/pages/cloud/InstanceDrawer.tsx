/**
 * 实例详情抽屉。
 *
 * 设计原则：**入口一律存在，权限不足只说清缺什么**。
 * 没权限时如果直接把按钮藏掉，用户根本不知道要去申请哪个 RAM action ——
 * 所以这里保留全部操作入口，读不到的项用 `gaps` 里的原因说明替代。
 *
 * 三类动作的语义差别（决定要不要二次确认）：
 *   · 停止/启动    可回滚，一次点击即可
 *   · 配闲置自动停  阿里云自己执行，配错了删掉就行
 *   · 删除实例      不可恢复，必须手输实例 ID
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Clock, Loader2, ShieldCheck, X } from 'lucide-react';
import { apiFetch } from '../../api/client';

interface Gap {
  api: string;
  for: string;
  code?: string;
  error?: string;
  permission?: { action: string; hint: string } | null;
}
interface Detail {
  ok: boolean;
  instanceId: string;
  /**
   * GetInstance 的真实返回结构（2022-01-01）：
   *   Status / InstanceName / AcceleratorType（CPU 或卡型号）
   *   RequestedResource: { CPU:"4", Memory:"24GB", GPU:"0" }  ← 全是字符串
   *   NodeName / PodName / UserName / GmtCreateTime
   *   IdleInstanceCuller / InstanceShutdownTimer / LatestSnapshot
   * 之前按 GpuType/GpuCount/CpuCount 取值，全是 undefined —— 字段名猜错了。
   */
  instance: {
    Status?: string;
    InstanceName?: string;
    AcceleratorType?: string;
    RequestedResource?: { CPU?: string; Memory?: string; GPU?: string; SharedMemory?: string };
    NodeName?: string;
    PodName?: string;
    UserName?: string;
    GmtCreateTime?: string;
    InstanceUrl?: string;
  } | null;
  idleProtection: {
    CpuPercentThreshold?: number; GpuPercentThreshold?: number;
    MaxIdleTimeInMinutes?: number; IdleTimeInMinutes?: number;
  } | null;
  shutdownTimer: { DueTime?: string } | null;
  events: Array<{ Time?: string; Reason?: string; Message?: string }> | null;
  gaps: Gap[];
  /** 历史 pod（pai_instance_pods 表，min/max 时间戳） */
  pods?: Array<{ pod: string; firstSeenMs: number; lastSeenMs: number }>;
}

interface MetricPoint { ts: number; value: number; gpu?: string | null; pod?: string | null }
interface MetricData {
  ok: boolean;
  metric?: string;
  label?: string;
  count?: number;
  stale?: boolean;
  dataAgeMinutes?: number | null;
  thresholdMinutes?: number | null;
  latest?: MetricPoint | null;
  points?: MetricPoint[];
  permission?: { action: string; hint: string } | null;
  error?: string;
}
interface Props {
  instanceId: string;
  onClose: () => void;
  onActionDone?: () => void;
}


export default function InstanceDrawer({ instanceId, onClose, onActionDone }: Props) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [culler, setCuller] = useState({ cpu: 20, gpu: 10, minutes: 120 });
  const [metric, setMetric] = useState('CARD_GPU_DUTY_CYCLE');
  /** 资源曲线的时间范围：1h 走实时 60 点接口；24h/7d/30d 走 TSDB 历史 */
  const [metricRange, setMetricRange] = useState<'1h' | '24h' | '7d' | '30d'>('1h');
  const [metricData, setMetricData] = useState<MetricData | null>(null);
  const [metricLoading, setMetricLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await apiFetch<Detail>(`/api/cloud/aliyun/instances/${encodeURIComponent(instanceId)}`);
      setDetail(d);
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  }, [instanceId]);

  useEffect(() => { void load(); }, [load]);

  /** 资源曲线：走 GetMetrics（cms 代理），与 GetInstanceMetrics 不同鉴权路径 */
  const loadMetric = useCallback(async (m: string) => {
    setMetricLoading(true);
    setMetricData(null);
    try {
      if (metricRange === '1h') {
        // 短范围：实时 60 点接口（GetMetrics / 云监控）
        const d = await apiFetch<MetricData>(`/api/cloud/aliyun/instances/${encodeURIComponent(instanceId)}/metrics?metric=${encodeURIComponent(m)}&length=60`);
        setMetricData(d);
      } else {
        // 长范围：TSDB 历史（采集器每 5 分钟写入的 pai_dsw_gpu_utilization）
        const d = await apiFetch<{ ok: boolean; count?: number; points?: MetricPoint[]; error?: string }>(
          `/api/cloud/aliyun/instances/${encodeURIComponent(instanceId)}/metrics/history?range=${metricRange}&metric=${encodeURIComponent(m)}`);
        const pts = Array.isArray(d.points) ? d.points : [];
        setMetricData({
          ok: d.ok !== false, count: pts.length,
          latest: pts.length ? pts[pts.length - 1] : null,
          points: pts,
          error: d.error,
        });
      }
    } catch (err) {
      setMetricData({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setMetricLoading(false);
    }
  }, [instanceId, metricRange]);

  useEffect(() => { void loadMetric(metric); }, [loadMetric, metric]);

  const act = async (path: string, init: RequestInit, okText: string) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await apiFetch<{ ok: boolean; code?: string; error?: string; permission?: { hint: string } | null }>(path, init);
      if (r.ok) {
        setMsg({ ok: true, text: okText });
        onActionDone?.();
        void load();
      } else {
        setMsg({ ok: false, text: r.permission?.hint || r.error || `失败（${r.code || '未知'}）` });
      }
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const base = `/api/cloud/aliyun/instances/${encodeURIComponent(instanceId)}`;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60" onClick={onClose}>
      <div
        className="w-full max-w-xl h-full overflow-y-auto bg-dark-900 border-l border-dark-700 p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between mb-4">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-dark-100">实例详情</h2>
            <p className="text-[11px] text-dark-500 font-mono break-all mt-0.5">{instanceId}</p>
          </div>
          <button onClick={onClose} className="p-1 rounded hover:bg-dark-800 text-dark-500">
            <X className="w-4 h-4" />
          </button>
        </div>

        {loading && (
          <div className="flex items-center gap-2 text-xs text-dark-500">
            <Loader2 className="w-4 h-4 animate-spin" />读取中…
          </div>
        )}

        {msg && (
          <div className={`mb-3 rounded-lg border px-3 py-2 text-[11px] ${
            msg.ok ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
          }`}>{msg.text}</div>
        )}

        {detail && (
          <div className="space-y-4">
            {/* 基本信息 */}
            <section>
              <h3 className="text-[11px] text-dark-500 mb-1.5">基本信息</h3>
              {detail.instance ? (
                <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2 text-[11px] text-dark-300 space-y-1">
                  <div className="flex justify-between"><span>名称</span><span className="font-mono truncate ml-2">{detail.instance.InstanceName || '—'}</span></div>
                  <div className="flex justify-between"><span>状态</span><span className="font-mono">{detail.instance.Status || '—'}</span></div>
                  <div className="flex justify-between">
                    <span>规格</span>
                    <span className="font-mono">
                      {detail.instance.AcceleratorType || '—'} ·{' '}
                      {detail.instance.RequestedResource?.GPU ?? '0'} 卡 ·{' '}
                      {detail.instance.RequestedResource?.CPU ?? '—'} 核
                    </span>
                  </div>
                  <div className="flex justify-between"><span>内存</span><span className="font-mono">{detail.instance.RequestedResource?.Memory || '—'}</span></div>
                  <div className="flex justify-between"><span>责任人</span><span className="font-mono">{detail.instance.UserName || '—'}</span></div>
                  <div className="flex justify-between"><span>节点</span><span className="font-mono text-[10px] truncate ml-2">{(detail.instance.NodeName || '—').replace(/^lingj[a-z0-9]+-/, '…-')}</span></div>
                  <div className="flex justify-between"><span>创建于</span><span className="font-mono">{(detail.instance.GmtCreateTime || '—').slice(0, 19)}</span></div>
                </div>
              ) : (
                <p className="text-[11px] text-dark-500">读不到配置（见下方权限缺口）</p>
              )}
            </section>

            {/* 操作 */}
            <section>
              <h3 className="text-[11px] text-dark-500 mb-1.5">操作</h3>
              <div className="flex gap-2">
                <button
                  disabled={busy}
                  onClick={() => void act(`${base}/action`, { method: 'POST', body: JSON.stringify({ action: 'stop' }) }, '已提交停止')}
                  className="px-3 py-1.5 rounded-lg border border-red-500/40 bg-red-500/10 text-[11px] text-red-300 hover:bg-red-500/20 disabled:opacity-50"
                >停止</button>
                <button
                  disabled={busy}
                  onClick={() => void act(`${base}/action`, { method: 'POST', body: JSON.stringify({ action: 'start' }) }, '已提交启动')}
                  className="px-3 py-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-[11px] text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
                >启动</button>
              </div>
              <p className="text-[10px] text-dark-600 mt-1">停止可恢复（StartInstance），但实例内的运行状态会丢失。</p>
            </section>

            {/* 闲置自动停止 */}
            <section>
              <h3 className="text-[11px] text-dark-500 mb-1.5">闲置自动停止（阿里云执行）</h3>
              {detail.idleProtection ? (
                <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2 text-[11px] text-dark-300 space-y-1">
                  <div className="flex justify-between"><span>阈值</span><span className="font-mono">{[['CPU', detail.idleProtection.CpuPercentThreshold], ['GPU', detail.idleProtection.GpuPercentThreshold]].map(([k, v]) => (Number(v) === 0 ? `${k} 判据关闭` : `${k} < ${v}%`)).join(' 或 ')}</span></div>
                  <div className="flex justify-between"><span>时长</span><span className="font-mono">{detail.idleProtection.MaxIdleTimeInMinutes} 分钟</span></div>
                  <div className="flex justify-between"><span>已闲置</span><span className="font-mono">{detail.idleProtection.IdleTimeInMinutes ?? 0} 分钟</span></div>
                </div>
              ) : (
                <p className="text-[11px] text-amber-300/80">
                  ⚠️ 未配置闲置自动停止 —— 这个实例闲置多久都不会被自动停，会一直占着卡计费。
                </p>
              )}

              <div className="mt-2 flex items-end gap-2">
                {[
                  { k: 'cpu' as const, label: 'CPU%' },
                  { k: 'gpu' as const, label: 'GPU%' },
                  { k: 'minutes' as const, label: '分钟' },
                ].map((f) => (
                  <label key={f.k} className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-dark-600">{f.label}</span>
                    <input
                      type="number" value={culler[f.k]} min={1}
                      onChange={(e) => setCuller((p) => ({ ...p, [f.k]: Number(e.target.value) || 1 }))}
                      className="w-16 px-1.5 py-1 rounded bg-dark-800 border border-dark-700 text-[11px] text-dark-200 outline-none focus:border-sky-500/60"
                    />
                  </label>
                ))}
                <button
                  disabled={busy}
                  onClick={() => void act(`${base}/culler`, {
                    method: 'PUT',
                    body: JSON.stringify({ cpuPercentThreshold: culler.cpu, gpuPercentThreshold: culler.gpu, maxIdleTimeInMinutes: culler.minutes }),
                  }, '已配置闲置自动停止')}
                  className="px-2.5 py-1 rounded border border-sky-500/40 bg-sky-500/10 text-[11px] text-sky-300 hover:bg-sky-500/20 disabled:opacity-50"
                >保存策略</button>
                {detail.idleProtection && (
                  <button
                    disabled={busy}
                    onClick={() => void act(`${base}/culler`, { method: 'DELETE' }, '已取消闲置自动停止')}
                    className="px-2.5 py-1 rounded border border-dark-700 text-[11px] text-dark-400 hover:text-red-300 disabled:opacity-50"
                  >取消</button>
                )}
              </div>
            </section>

            {/* 定时关机 */}
            <section>
              <h3 className="text-[11px] text-dark-500 mb-1.5">定时关机</h3>
              {detail.shutdownTimer?.DueTime && !detail.shutdownTimer.DueTime.startsWith('1970') ? (
                <div className="flex items-center justify-between rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2 text-[11px] text-dark-300">
                  <span className="flex items-center gap-1.5"><Clock className="w-3.5 h-3.5" />{detail.shutdownTimer.DueTime.slice(0, 19)}</span>
                  <button
                    disabled={busy}
                    onClick={() => void act(`${base}/shutdown-timer`, { method: 'DELETE' }, '已取消定时关机')}
                    className="px-2 py-0.5 rounded border border-dark-700 text-[10px] text-dark-400 hover:text-red-300"
                  >取消</button>
                </div>
              ) : (
                <p className="text-[11px] text-dark-500">未设置</p>
              )}
            </section>

            {/* 资源曲线 */}
            <section>
              <div className="flex items-center justify-between mb-1.5">
                <h3 className="text-[11px] text-dark-500">资源曲线</h3>
                <select
                  value={metric}
                  onChange={(e) => setMetric(e.target.value)}
                  className="text-[10px] bg-dark-800 border border-dark-700 rounded px-1.5 py-0.5 text-dark-300 outline-none focus:border-sky-500/60"
                >
                  <option value="CARD_GPU_DUTY_CYCLE">GPU 利用率（单卡）</option>
                  <option value="QUOTA_GPU_ACCELERATOR_DUTTY_UTIL">配额 GPU 利用率</option>
                  <option value="NODE_GPU_ACCELERATOR_DUTTY_UTIL">节点 GPU 利用率</option>
                </select>
                <select
                  aria-label="时间范围"
                  data-testid="metric-range"
                  value={metricRange}
                  onChange={(e) => setMetricRange(e.target.value as '1h' | '24h' | '7d' | '30d')}
                  className="text-[10px] bg-dark-800 border border-dark-700 rounded px-1.5 py-0.5 text-dark-300 outline-none focus:border-sky-500/60"
                >
                  <option value="1h">最近 1 小时</option>
                  <option value="24h">24 小时</option>
                  <option value="7d">7 天</option>
                  <option value="30d">30 天</option>
                </select>
              </div>

              {metricLoading && <p className="text-[11px] text-dark-500">读取中…</p>}

              {metricData && !metricData.ok && (
                <p className="text-[11px] text-amber-300/80">
                  {metricData.permission?.hint || metricData.error || '读不到该指标'}
                </p>
              )}

              {metricData?.ok && (
                <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2">
                  <div className="flex items-baseline justify-between">
                    <span className="text-[11px] text-dark-400">{metricData.label}</span>
                    <span className="text-sm font-mono text-sky-300">
                      {metricData.latest ? `${metricData.latest.value.toFixed(1)}%` : '暂无数据'}
                    </span>
                  </div>
                  {metricData.points && metricData.points.length > 1 && (
                    <div className="mt-1.5 flex items-end gap-[1px] h-8">
                      {metricData.points.slice(-40).map((p, i) => (
                        <div
                          key={i}
                          className="flex-1 bg-sky-500/60 rounded-t-sm min-h-[1px]"
                          style={{ height: `${Math.max(2, Math.min(100, p.value))}%` }}
                          title={`${new Date(p.ts).toLocaleTimeString('zh-CN')} · ${p.value.toFixed(1)}%`}
                        />
                      ))}
                    </div>
                  )}
                  <p className="text-[10px] text-dark-600 mt-1">{metricData.count} 个采样点</p>
                  {metricData.count === 0 && (
                    <p className="text-[10px] text-dark-500 mt-1" data-testid="metrics-empty">
                      该实例暂无指标 —— 实例可能刚创建/未运行，或云监控尚未产生该指标
                    </p>
                  )}
                    {metricData.stale && (
                      <p className="text-[10px] text-amber-300/90 mt-1" data-testid="metrics-stale">
                        ⚠ 数据陈旧：最新采样点距今 <span className="font-mono">{metricData.dataAgeMinutes ?? '—'}</span> 分钟
                        {metricData.thresholdMinutes != null && (<> （超过阈值 <span className="font-mono">{metricData.thresholdMinutes}</span> 分钟）</>)}
                      </p>
                    )}
                </div>
              )}
            </section>
            {/* 历史 pod（pai_instance_pods） */}
            {detail.pods && detail.pods.length > 0 && (
              <section data-testid="pod-history">
                <h3 className="text-[11px] text-dark-500 mb-1.5">历史 pod（{detail.pods.length} 个）</h3>
                <div className="max-h-32 overflow-y-auto rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-1.5 space-y-1">
                  {detail.pods.map((p) => (
                    <div key={p.pod} className="flex items-center gap-2 text-[10px] text-dark-400">
                      <span className="font-mono truncate flex-1" title={p.pod}>{p.pod}</span>
                      <span className="text-dark-600 font-mono shrink-0">
                        {new Date(p.firstSeenMs).toLocaleDateString("zh-CN")} – {new Date(p.lastSeenMs).toLocaleDateString("zh-CN")}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}


            {/* 事件 */}
            {detail.events && detail.events.length > 0 && (
              <section>
                <h3 className="text-[11px] text-dark-500 mb-1.5">最近事件</h3>
                <div className="max-h-40 overflow-y-auto rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2 space-y-1">
                  {detail.events.slice(0, 10).map((e, i) => (
                    <div key={i} className="text-[10px] text-dark-400">
                      <span className="text-dark-600">{(e.Time || '').slice(11, 19)}</span>
                      {' '}<span className="text-amber-300/80">{e.Reason || ''}</span>
                      {' '}{e.Message || ''}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* 权限缺口 —— 保留入口，但说清缺什么 */}
            {detail.gaps.length > 0 && (
              <section>
                <h3 className="text-[11px] text-dark-500 mb-1.5 flex items-center gap-1">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                  权限缺口（{detail.gaps.length}）
                </h3>
                <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 space-y-1">
                  {detail.gaps.map((g) => (
                    <div key={g.api} className="text-[10px] text-amber-200/80">
                      <span className="font-mono text-amber-300">{g.permission?.action || g.code}</span>
                      <span className="text-dark-500"> — {g.for}</span>
                    </div>
                  ))}
                  <p className="text-[10px] text-dark-500 pt-1">
                    功能入口都在，只是当前 AK 未被授权这些 action。补上 RAM 策略后无需改代码即可用。
                  </p>
                </div>
              </section>
            )}

            {detail.gaps.length === 0 && (
              <p className="text-[10px] text-emerald-400/70 flex items-center gap-1">
                <ShieldCheck className="w-3 h-3" />全部读接口正常，权限完整
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
