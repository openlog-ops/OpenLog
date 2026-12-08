/**
 * DLC 训练任务详情抽屉。
 *
 * 与实例抽屉的区别（这是刻意的边界）：
 *   · **不提供「停止」按钮** —— 训练任务停了会丢 checkpoint 之后的进度，
 *     不可回滚；而且当前 AK 也没有 paidlc:StopJob 权限。
 *   · 但「看」的能力全部给到：状态、资源、事件、指标。
 *     运维排查需要的是"我知道它在干什么"，不是"我能随手杀掉它"。
 *
 * 一个实测结论值得记住：`ListJobs`（列全部）返回 0 条，但 `GetJob`（按 ID 查）
 * 正常返回。所以列表用 ListQuotaWorkloads 拿 ID，详情用这里补。
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { apiFetch } from '../../api/client';

interface JobEvent { Time?: string; Reason?: string; Message?: string; Type?: string }
interface JobDetail {
  ok: boolean;
  jobId: string;
  job: {
    DisplayName?: string; Status?: string; UserId?: string; WorkspaceId?: string;
    JobSpecs?: Array<{ Type?: string; PodCount?: number }>;
    UserCommand?: string; Image?: string; GmtCreateTime?: string; GmtSubmittedTime?: string;
    GmtRunningTime?: string; GmtFinishTime?: string;
  } | null;
  events: JobEvent[] | null;
  gaps: Array<{ api: string; code?: string; error?: string; permission?: { action: string; hint: string } | null }>;
  capabilities?: { canRead: boolean; canStop: boolean; stopReason: string };
}

export default function JobDrawer({ jobId, onClose }: { jobId: string; onClose: () => void }) {
  const [detail, setDetail] = useState<JobDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setErr('');
    try {
      const d = await apiFetch<JobDetail>(`/api/cloud/aliyun/jobs/${encodeURIComponent(jobId)}`);
      setDetail(d);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [jobId]);

  useEffect(() => { void load(); }, [load]);

  const j = detail?.job;
  const statusCls = j?.Status === 'Running' ? 'text-emerald-300'
    : j?.Status === 'Succeeded' ? 'text-sky-300'
      : /Failed|Stopped/i.test(j?.Status || '') ? 'text-red-300' : 'text-dark-400';

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60" onClick={onClose}>
      <div
        className="w-full max-w-xl h-full overflow-y-auto bg-dark-900 border-l border-dark-700 p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between mb-4">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-dark-100">训练任务详情</h2>
            <p className="text-[11px] text-dark-500 font-mono break-all mt-0.5">{jobId}</p>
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
        {err && <p className="text-[11px] text-red-300">{err}</p>}

        {detail && (
          <div className="space-y-4">
            <section>
              <h3 className="text-[11px] text-dark-500 mb-1.5">基本信息</h3>
              {j ? (
                <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2 text-[11px] text-dark-300 space-y-1">
                  <div className="flex justify-between"><span>任务名</span><span className="font-mono truncate ml-2">{j.DisplayName || '—'}</span></div>
                  <div className="flex justify-between"><span>状态</span><span className={`font-mono ${statusCls}`}>{j.Status || '—'}</span></div>
                  <div className="flex justify-between"><span>规格</span><span className="font-mono">{(j.JobSpecs || []).map((s) => `${s.Type}×${s.PodCount}`).join(' + ') || '—'}</span></div>
                  <div className="flex justify-between"><span>创建于</span><span className="font-mono">{(j.GmtCreateTime || '—').slice(0, 19)}</span></div>
                  {j.GmtRunningTime && <div className="flex justify-between"><span>开始运行</span><span className="font-mono">{j.GmtRunningTime.slice(0, 19)}</span></div>}
                  {j.GmtFinishTime && <div className="flex justify-between"><span>结束于</span><span className="font-mono">{j.GmtFinishTime.slice(0, 19)}</span></div>}
                </div>
              ) : (
                <p className="text-[11px] text-dark-500">读不到任务配置（见下方权限缺口）</p>
              )}
            </section>

            {j?.UserCommand && (
              <section>
                <h3 className="text-[11px] text-dark-500 mb-1.5">启动命令</h3>
                <pre className="rounded-lg border border-dark-700/60 bg-dark-950 px-3 py-2 text-[10px] text-dark-300 overflow-x-auto whitespace-pre-wrap break-all">{j.UserCommand}</pre>
              </section>
            )}

            {/* 停止能力说明 —— 明说为什么没有按钮 */}
            {detail.capabilities && !detail.capabilities.canStop && (
              <section className="rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2">
                <p className="text-[11px] text-amber-200/90 flex items-start gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                  <span>{detail.capabilities.stopReason}</span>
                </p>
                <p className="text-[10px] text-dark-500 mt-1">
                  要看训练进度请用下方「事件」与「指标」；确实需要停的话，在 PAI 控制台操作。
                </p>
              </section>
            )}

            {detail.events && detail.events.length > 0 && (
              <section>
                <h3 className="text-[11px] text-dark-500 mb-1.5">最近事件（{detail.events.length}）</h3>
                <div className="max-h-64 overflow-y-auto rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2 space-y-1">
                  {detail.events.slice(0, 20).map((e, i) => (
                    <div key={i} className="text-[10px] text-dark-400">
                      <span className="text-dark-600">{(e.Time || '').slice(11, 19)}</span>
                      {' '}<span className="text-sky-300/80">{e.Reason || e.Type || ''}</span>
                      {' '}{e.Message || ''}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {detail.gaps.length > 0 && (
              <section>
                <h3 className="text-[11px] text-dark-500 mb-1.5 flex items-center gap-1">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />权限缺口（{detail.gaps.length}）
                </h3>
                <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 space-y-1">
                  {detail.gaps.map((g) => (
                    <div key={g.api} className="text-[10px] text-amber-200/80">
                      <span className="font-mono text-amber-300">{g.permission?.action || g.code}</span>
                      <span className="text-dark-500"> — {g.error || g.api}</span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
