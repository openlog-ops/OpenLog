/**
 * 工作负载列表（两块，分开显示不合并）：
 *   1) 活跃工作负载（Running + 排队）—— ListQuotaWorkloads，不按空转卡过滤；
 *   2) 最近作业（含已结束，当前工作空间）—— DLC ListJobs（带 WorkspaceId），
 *      覆盖刚跑完的 Succeeded/Stopped 作业；只当前 workspace（OPENLOG_PAI_JOB_WORKSPACE），
 *      其它 workspace / 更早的用作下方的「按任务 ID 打开详情」。
 * DLC → onOpenJob → JobDrawer（事件/日志/训练 MFU）；DSW → onOpenDsw → InstanceDrawer。
 */
import { useState } from 'react';

export interface WorkloadRow {
  id: string;
  name: string;
  type: string;
  status: string;
  gpuCards: number;
  queuePosition?: number | null;
  user?: string;
  quotaId?: string;
  synthetic?: boolean;
  inferred?: { objective?: string | null; tuning?: string | null; framework?: string | null } | null;
  mfuStatus?: 'has' | 'missing' | 'multi' | null;
  mfuRef?: number | null;
}

export interface RecentJobRow {
  id: string;
  name: string;
  status: string;
  gpuCards: number;
  createdAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  synthetic?: boolean;
  inferred?: { objective?: string | null; tuning?: string | null; framework?: string | null } | null;
  mfuStatus?: 'has' | 'missing' | 'multi' | null;
  mfuRef?: number | null;
}

function ModeChip({ inferred }: { inferred?: { objective?: string | null; tuning?: string | null; framework?: string | null } | null }) {
  const parts: string[] = [];
  if (inferred?.objective) parts.push(String(inferred.objective).toUpperCase());
  if (inferred?.tuning) parts.push(inferred.tuning === 'lora' ? 'LoRA' : String(inferred.tuning));
  if (inferred?.framework) parts.push(String(inferred.framework));
  if (parts.length === 0) return null;
  return (
    <span data-testid="mode-chip" title="推断·待确认：来自任务名（只读推断）；PERF 行声明优先，不参与公式选择"
      className="ml-1 px-1 py-0.5 rounded border border-dashed border-dark-600 text-[9px] text-dark-400 align-middle">
      推断·待确认 {parts.join(' · ')}
    </span>
  );
}

function MfuStatusDot({ status, mfuRef }: { status?: 'has' | 'missing' | 'multi' | null; mfuRef?: number | null }) {
  const map = status === 'has' ? { label: '有 MFU', cls: 'text-emerald-300 border-emerald-500/40' }
    : status === 'missing' ? { label: '缺 X', cls: 'text-dark-400 border-dark-600' }
      : status === 'multi' ? { label: '多阶段·看详情', cls: 'text-amber-300 border-amber-500/40' }
        : { label: '看详情', cls: 'text-dark-500 border-dark-700' };
  const refTip = mfuRef != null ? `全参等效参考 ${mfuRef}%（非实际 MFU，不用于排序/告警/KPI）` : undefined;
  return (
    <span className="inline-flex items-center gap-1 align-middle">
      <span data-testid={`mfu-status-${status || 'unknown'}`} title={refTip} className={`ml-1 px-1 py-0.5 rounded border text-[9px] align-middle ${map.cls}`}>
        {map.label}
      </span>
      {status === 'missing' && mfuRef != null && (
        <span data-testid="mfu-ref-note" title={refTip} className="text-[9px] text-dark-500 align-middle">
          参考 {mfuRef}%（全参等效）
        </span>
      )}
    </span>
  );
}

function fmtTime(s: string | null | undefined): string {
  if (!s) return '—';
  const t = String(s);
  return t.length >= 16 ? `${t.slice(0, 10)} ${t.slice(11, 16)}` : t;
}

export default function AllWorkloadsSection({
  rows, loading, error, onRefresh, onOpenJob, onOpenDsw,
  recentJobs, recentLoading, recentError, onRefreshRecent, recentTotalCount,
}: {
  rows: WorkloadRow[] | null;
  loading: boolean;
  error: string;
  onRefresh: () => void;
  onOpenJob: (id: string) => void;
  onOpenDsw: (id: string) => void;
  recentJobs?: RecentJobRow[] | null;
  recentLoading?: boolean;
  recentError?: string;
  onRefreshRecent?: () => void;
  recentTotalCount?: number | null;
}) {
  const [manualId, setManualId] = useState('');

  return (
    <>
      <section data-testid="all-workloads" className="glass rounded-xl p-5">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-sm font-semibold text-dark-200">活跃工作负载（{rows?.length ?? 0}）</h2>
            <span className="text-[10px] text-dark-600">
              只列 Running/排队（PAI 不返回已结束）；已结束作业见下方「最近作业」或「按任务 ID 打开详情」；不按空转卡过滤；点「详情」看事件/日志/训练 MFU
            </span>
          </div>
          <button
            onClick={onRefresh}
            disabled={loading}
            className="text-[11px] px-2.5 py-1 rounded border border-dark-700 text-dark-400 hover:text-dark-200 disabled:opacity-50"
          >{loading ? '读取中…' : '刷新'}</button>
        </div>
        {/* 已结束/不在当前清单里的作业也能按 ID 打开（例如 dlcm9 的训练 MFU 验证） */}
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <input
            data-testid="job-id-input"
            value={manualId}
            onChange={(e) => setManualId(e.target.value)}
            placeholder="按任务 ID 打开详情（含已结束的 DLC）"
            className="w-72 rounded border border-dark-700 bg-dark-800 px-2 py-1 text-[11px] font-mono text-dark-200 outline-none focus:border-sky-500/40"
          />
          <button
            type="button"
            data-testid="job-id-open"
            onClick={() => { const id = manualId.trim(); if (id) onOpenJob(id); }}
            className="text-[11px] px-2.5 py-1 rounded border border-dark-700 text-dark-400 hover:text-sky-300 hover:border-sky-500/40"
          >打开详情</button>
        </div>
        {error && <p role="alert" className="text-[11px] text-amber-300/80">读取失败：{error}</p>}
        {!error && loading && rows == null && <p className="text-[11px] text-dark-500">读取中…</p>}
        {!error && rows && rows.length === 0 && <p className="text-[11px] text-dark-500">当前配额没有活跃工作负载。</p>}
        {rows && rows.length > 0 && (
          <div className="max-h-64 overflow-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-dark-500 border-b border-dark-700/60">
                  <th className="text-left py-1.5 pr-3 font-normal">工作负载</th>
                  <th className="text-left py-1.5 pr-3 font-normal">类型</th>
                  <th className="text-left py-1.5 pr-3 font-normal">状态</th>
                  <th className="text-right py-1.5 pr-3 font-normal">申请卡</th>
                  <th className="text-left py-1.5 pr-3 font-normal">用户</th>
                  <th className="text-right py-1.5 font-normal">操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((w) => (
                  <tr key={w.id} data-testid={`all-workload-${w.id}`} className="border-b border-dark-800/60 last:border-0">
                    <td className="py-1.5 pr-3 text-dark-300 truncate max-w-[260px]" title={w.id}>
                      {w.name || w.id}
                      <ModeChip inferred={w.inferred} />
                      <MfuStatusDot status={w.mfuStatus} mfuRef={w.mfuRef} />
                      {w.synthetic && <span data-testid={`all-workload-synthetic-${w.id}`} className="ml-1 px-1 py-0.5 rounded text-[9px] bg-sky-500/15 text-sky-300 align-middle">合成基准</span>}
                    </td>
                    <td className="py-1.5 pr-3">
                      <span className={`px-1.5 py-0.5 rounded text-[10px] ${w.type === 'dlc' ? 'bg-purple-500/20 text-purple-300' : 'bg-sky-500/20 text-sky-300'}`}>
                        {(w.type || 'workload').toUpperCase()}
                      </span>
                    </td>
                    <td className="py-1.5 pr-3 text-dark-400">
                      {w.status || '—'}{w.queuePosition != null ? ` · 队列 #${w.queuePosition}` : ''}
                    </td>
                    <td className="py-1.5 pr-3 text-right font-mono text-dark-300">{w.gpuCards ?? 0}</td>
                    <td className="py-1.5 pr-3 text-dark-400 truncate max-w-[140px]" title={w.user || ''}>{w.user || '—'}</td>
                    <td className="py-1.5 text-right whitespace-nowrap">
                      <button
                        data-testid={`all-workload-detail-${w.id}`}
                        onClick={() => (w.type === 'dsw' ? onOpenDsw(w.id) : onOpenJob(w.id))}
                        title={w.type === 'dsw' ? '实例详情与操作' : '训练任务详情（事件/日志/训练 MFU，不含停止）'}
                        className="text-[10px] px-2 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-sky-300 hover:border-sky-500/40"
                      >详情</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section data-testid="recent-jobs" className="glass rounded-xl p-5">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-sm font-semibold text-dark-200">
              最近作业（含已结束，当前工作空间{recentTotalCount != null ? ` · 共 ${recentTotalCount}` : ''}）
            </h2>
            <span className="text-[10px] text-dark-600">
              当前工作空间（OPENLOG_PAI_JOB_WORKSPACE）的最近作业；不含其它 workspace 的（如 dlcm9）；点「详情」看事件/日志/训练 MFU
            </span>
          </div>
          {onRefreshRecent && (
            <button
              onClick={onRefreshRecent}
              disabled={recentLoading}
              className="text-[11px] px-2.5 py-1 rounded border border-dark-700 text-dark-400 hover:text-dark-200 disabled:opacity-50"
            >{recentLoading ? '读取中…' : '刷新'}</button>
          )}
        </div>
        {recentError && <p role="alert" className="text-[11px] text-amber-300/80">读取失败：{recentError}</p>}
        {!recentError && recentLoading && recentJobs == null && <p className="text-[11px] text-dark-500">读取中…</p>}
        {!recentError && recentJobs && recentJobs.length === 0 && <p className="text-[11px] text-dark-500">当前工作空间没有最近作业。</p>}
        {recentJobs && recentJobs.length > 0 && (
          <div className="max-h-64 overflow-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-dark-500 border-b border-dark-700/60">
                  <th className="text-left py-1.5 pr-3 font-normal">作业</th>
                  <th className="text-left py-1.5 pr-3 font-normal">状态</th>
                  <th className="text-right py-1.5 pr-3 font-normal">卡数</th>
                  <th className="text-left py-1.5 pr-3 font-normal">结束/创建时间</th>
                  <th className="text-right py-1.5 font-normal">操作</th>
                </tr>
              </thead>
              <tbody>
                {recentJobs.map((j) => (
                  <tr key={j.id} data-testid={`recent-job-${j.id}`} className="border-b border-dark-800/60 last:border-0">
                    <td className="py-1.5 pr-3 text-dark-300 max-w-[300px]">
                      <span className="truncate block" title={j.name || j.id}>
                        {j.name || j.id}
                        <ModeChip inferred={j.inferred} />
                        <MfuStatusDot status={j.mfuStatus} mfuRef={j.mfuRef} />
                        {j.synthetic && <span data-testid={`recent-job-synthetic-${j.id}`} className="ml-1 px-1 py-0.5 rounded text-[9px] bg-sky-500/15 text-sky-300 align-middle" title="合成基准（非真实训练）">合成基准</span>}
                      </span>
                      <span className="block text-[10px] text-dark-600 font-mono">{j.id}</span>
                    </td>
                    <td className="py-1.5 pr-3 text-dark-400">{j.status || '—'}</td>
                    <td className="py-1.5 pr-3 text-right font-mono text-dark-300">{j.gpuCards ?? 0}</td>
                    <td className="py-1.5 pr-3 text-dark-500 whitespace-nowrap">{fmtTime(j.finishedAt || j.createdAt)}</td>
                    <td className="py-1.5 text-right whitespace-nowrap">
                      <button
                        data-testid={`recent-job-detail-${j.id}`}
                        onClick={() => onOpenJob(j.id)}
                        title="训练任务详情（事件/日志/训练 MFU，不含停止）"
                        className="text-[10px] px-2 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-sky-300 hover:border-sky-500/40"
                      >详情</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
