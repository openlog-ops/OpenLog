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
import { useRole } from '../../hooks/useRole';

interface JobEvent { Time?: string; Reason?: string; Message?: string; Type?: string }
interface JobLogs {
  ok: boolean; jobId: string; podId: string | null; scope: 'job' | 'pod';
  lineCount: number; lines: string[]; total?: number | null;
  pageNumber?: number; pageSize?: number; warning?: string;
  code?: string; error?: string; permission?: { hint: string } | null;
}
interface JobMfu {
  ok: boolean;
  jobId?: string;
  available?: boolean;
  code?: string | null;
  reason?: string | null;
  tokensPerSec?: number | null;
  mfu?: number | null;
  samples?: number;
  step?: number | null;
  firstStep?: number | null;
  lastStep?: number | null;
  cards?: number | null;
  model?: string | null;
  dtype?: string;
  paramsActiveB?: number | null;
  paramsSource?: 'line' | 'table' | 'name' | null;
  peakTflops?: number | null;
  peakSource?: string | null;
  peakConfidence?: string | null;
  achievedTflops?: number | null;
  flags?: string[];
  caveat?: string | null;
  synthetic?: boolean;
  syntheticLabel?: string | null;
  fetchedAt?: string;
  gpuName?: string;
  runs?: number;
  totalParsed?: number;
  missing?: string[];
  error?: string;
}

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
  /** 停止流程：null = 未开始；'confirm' = 第一屏；'final' = 最终确认 */
  const { can, user, loading: roleLoading } = useRole();
  /** 停止训练是不可逆动作，单独一个权限点（cloud.stop_job），不与普通运维共用 */
  const canOperate = can('cloud.stop_job');
  const [stopStep, setStopStep] = useState<null | 'confirm' | 'final'>(null);
  const [typedId, setTypedId] = useState('');
  const [ackRisk, setAckRisk] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopMsg, setStopMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [logs, setLogs] = useState<JobLogs | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [mfu, setMfu] = useState<JobMfu | null>(null);
  const [mfuLoading, setMfuLoading] = useState(true);
  const [mfuErr, setMfuErr] = useState('');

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

  const loadMfu = useCallback(async () => {
    setMfuLoading(true); setMfuErr('');
    try {
      const r = await apiFetch<JobMfu>(`/api/cloud/aliyun/jobs/${encodeURIComponent(jobId)}/mfu`);
      setMfu(r);
    } catch (e) {
      setMfuErr(e instanceof Error ? e.message : String(e));
    } finally {
      setMfuLoading(false);
    }
  }, [jobId]);

  useEffect(() => { void loadMfu(); }, [loadMfu]);

  /** 任务级日志（一次拉一页，默认 200 行） */
  const loadLogs = async () => {
    setLogsLoading(true);
    try {
      const r = await apiFetch<JobLogs>(`/api/cloud/aliyun/jobs/${encodeURIComponent(jobId)}/logs?pageSize=200`);
      setLogs(r);
    } catch (e) {
      setLogs({ ok: false, jobId, podId: null, scope: 'job', lineCount: 0, lines: [], error: e instanceof Error ? e.message : String(e) });
    } finally {
      setLogsLoading(false);
    }
  };

  const doStop = async () => {
    setStopping(true);
    setStopMsg(null);
    try {
      const r = await apiFetch<{ ok: boolean; stopped?: boolean; before?: { displayName?: string }; permission?: { hint: string } | null; error?: string; code?: string }>(
        `/api/cloud/aliyun/jobs/${encodeURIComponent(jobId)}/stop`,
        { method: 'POST', body: JSON.stringify({ confirmJobId: typedId, confirmPhrase: 'STOP' }) },
      );
      if (r.ok) {
        setStopMsg({ ok: true, text: `已停止：${r.before?.displayName || jobId}` });
        setStopStep(null);
        setTypedId('');
        setAckRisk(false);
        void load();
      } else {
        setStopMsg({ ok: false, text: r.permission?.hint || r.error || `失败（${r.code}）` });
      }
    } catch (e) {
      setStopMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setStopping(false);
    }
  };

  const j = detail?.job;
  /** 已运行时长：让人意识到这次操作要扔掉多少算力 */
  const ranFor = (() => {
    const start = j?.GmtRunningTime || j?.GmtCreateTime;
    if (!start) return '';
    const ms = Date.now() - new Date(start).getTime();
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const h = Math.floor(ms / 3_600_000);
    const m = Math.floor((ms % 3_600_000) / 60_000);
    return h > 0 ? `${h} 小时 ${m} 分钟` : `${m} 分钟`;
  })();
  const statusCls = j?.Status === 'Running' ? 'text-emerald-300'
    : j?.Status === 'Succeeded' ? 'text-sky-300'
      : /Failed|Stopped/i.test(j?.Status || '') ? 'text-red-300' : 'text-dark-400';

  const mfuOver100 = Boolean(mfu?.flags?.includes('MFU_GT_100'));
  const peakSrcText = mfu?.peakSource === 'admin-ppt-2026-12-16' ? '管理员 PPT（2026-12-16）'
    : mfu?.peakSource === 'admin-spec-2026-12-16' ? '管理员规格表（2026-12-16）'
      : mfu?.peakSource === 'vendor-spec' ? '厂商规格'
        : (mfu?.peakSource || '来源未知');
  const peakConfText = mfu?.peakConfidence === 'rated-unverified' ? '待官方复核'
    : mfu?.peakConfidence === 'rated' ? '额定' : '';
  const mfuCorrected = mfu?.mfu != null ? Math.round(mfu.mfu * 5.875 / 6 * 100) / 100 : null;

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

      {/* 训练 MFU（第 1 批 2026-12-16）：通用 PERF 行解析；缺 P/峰值显示缺 X，不写 0 */}
      <section data-testid="job-mfu-section">
        <h3 className="text-[11px] text-dark-500 mb-1.5">训练 MFU</h3>
        {mfuLoading ? (
          <p className="text-[11px] text-dark-500">读取中…</p>
        ) : mfuErr ? (
          <p className="text-[11px] text-amber-300/80">MFU 读取失败：{mfuErr}</p>
        ) : mfu ? (
          <div data-testid="job-mfu" className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2 text-[11px] text-dark-300 space-y-0.5">
            <div className="flex justify-between">
              <span>tokens/s</span>
              <span className="font-mono text-dark-200">{mfu.tokensPerSec != null ? mfu.tokensPerSec : '—'}</span>
            </div>
            {mfu.synthetic && (
              <p data-testid="job-mfu-synthetic" className="text-[10px] text-sky-300/80">{mfu.syntheticLabel || '合成基准（非真实训练）'}</p>
            )}
            <div className="flex justify-between gap-2">
              <span className="shrink-0">{mfuOver100 ? 'MFU（6×P 通用口径）' : 'MFU'}</span>
              {mfu.available && mfu.mfu != null ? (
                <span data-testid="job-mfu-value" className={`font-mono ${mfuOver100 ? 'text-amber-300' : 'text-emerald-300'}`}>
                  {mfu.mfu}%{mfuOver100 ? ' ⚠' : ''}
                </span>
              ) : (
                <span data-testid="job-mfu-unavailable" className="text-right text-amber-300/80">MFU 暂不可用：{mfu.reason || mfu.code || '缺输入'}</span>
              )}
            </div>
            {mfuOver100 && (
              <>
                <p data-testid="job-mfu-over-100" className="text-[10px] text-amber-300/80">
                  {mfu.caveat || 'MFU 超过额定峰值 → 峰值分母或口径待复核，不代表训练超过物理极限'}
                </p>
                {mfu.achievedTflops != null && (
                  <p data-testid="job-mfu-achieved" className="text-[10px] text-amber-300/80">
                    实测 {mfu.achievedTflops} TFLOPS ÷ 额定峰值 {mfu.peakTflops ?? '—'} TFLOPS（来源：{peakSrcText}{peakConfText ? `，${peakConfText}` : ''}）
                  </p>
                )}
                {mfu.synthetic && mfuCorrected != null && (
                  <details data-testid="job-mfu-caliber-details" className="text-[10px] text-dark-500">
                    <summary className="cursor-pointer select-none text-dark-400">口径详情</summary>
                    <p className="mt-0.5">
                      探针修正口径 {mfuCorrected}%（按 5.875×P 计算，首层无 grad_input；仅限本合成 GEMM 探针 L=16，不用于一般训练）。
                    </p>
                  </details>
                )}
              </>
            )}
            {mfu.available && mfu.mfu != null && (
              <p className="text-[10px] text-dark-500">
                训练 6× 公式 · 峰值 {mfu.peakTflops ?? '—'} TFLOPS{mfu.peakSource ? `（${peakSrcText}${peakConfText ? `，${peakConfText}` : ''}）` : ''} · dtype {mfu.dtype ? mfu.dtype : '未知（按 bf16 峰值算）'} · P {mfu.paramsActiveB ?? '—'} B（
                {mfu.paramsSource === 'line' ? '日志行内 params_active' : mfu.paramsSource === 'table' ? '模型参数表' : mfu.paramsSource === 'name' ? '模型名解析' : '未知来源'}）
              </p>
            )}
            {mfu.paramsSource === 'name' && (
              <p data-testid="job-mfu-p-hint" className="text-[10px] text-amber-300/60">P 来自模型名推断，数值待确认</p>
            )}
            <p className="text-[10px] text-dark-500">
              样本 {mfu.samples ?? 0} · step {mfu.firstStep ?? '—'}–{mfu.lastStep ?? '—'} · 数据新鲜度 {mfu.fetchedAt ? mfu.fetchedAt.slice(11, 19) : '—'}
              {mfu.cards ? ` · ${mfu.cards} 卡` : ''}
            </p>
          </div>
        ) : null}
      </section>

            {j?.UserCommand && (
              <section>
                <h3 className="text-[11px] text-dark-500 mb-1.5">启动命令</h3>
                <pre className="rounded-lg border border-dark-700/60 bg-dark-950 px-3 py-2 text-[10px] text-dark-300 overflow-x-auto whitespace-pre-wrap break-all">{j.UserCommand}</pre>
              </section>
            )}

            {/* 停止：能力给全，风险用三次确认挡 */}
            {j && /Running|Queued|Creating|Pending/i.test(j.Status || '') && detail.capabilities?.canStop && (
              <section>
                <h3 className="text-[11px] text-dark-500 mb-1.5">危险操作</h3>

                {stopStep === null && (canOperate ? (
                  <button
                    onClick={() => { setStopStep('confirm'); setStopMsg(null); }}
                    className="px-3 py-1.5 rounded-lg border border-red-500/40 bg-red-500/10 text-[11px] text-red-300 hover:bg-red-500/20"
                  >停止训练任务</button>
                ) : (
                  // 角色不够就不显示按钮：让人去点一个注定 403 的按钮只会以为系统坏了
                  <p className="text-[11px] text-dark-500">
                    {roleLoading ? '正在确认你的权限…'
                      : `当前角色「${user?.role || '未知'}」没有「停止训练任务」权限。`}
                  </p>
                ))}

                {stopStep === 'confirm' && (
                  <div className="rounded-lg border border-red-500/40 bg-red-500/5 px-3 py-2.5 space-y-2">
                    <p className="text-[11px] text-red-200 font-semibold">第 1/3 步 · 确认后果</p>
                    <ul className="text-[10px] text-dark-400 space-y-0.5 list-disc pl-4">
                      <li>停止后 <span className="text-red-300">丢失最后一个 checkpoint 之后的全部训练进度</span>，不可回滚</li>
                      <li>任务：<span className="font-mono text-dark-300">{j.DisplayName || jobId}</span>{ranFor && <span className="text-amber-300"> · 已运行 {ranFor}</span>}</li>
                      <li>需要重跑的话，要重新排队等资源</li>
                    </ul>
                    <div className="flex gap-2 pt-1">
                      <button onClick={() => setStopStep(null)} className="px-2.5 py-1 rounded border border-dark-700 text-[10px] text-dark-400">取消</button>
                      <button onClick={() => setStopStep('final')} className="px-2.5 py-1 rounded border border-red-500/40 text-[10px] text-red-300">我知道了，继续</button>
                    </div>
                  </div>
                )}

                {stopStep === 'final' && (
                  <div className="rounded-lg border border-red-500/40 bg-red-500/5 px-3 py-2.5 space-y-2">
                    <p className="text-[11px] text-red-200 font-semibold">第 2/3 步 · 输入任务 ID</p>
                    <p className="text-[10px] text-dark-500">原样输入下面的 ID，防止点错行：</p>
                    <code className="block text-[10px] font-mono text-dark-300 bg-dark-950 rounded px-2 py-1 select-all">{jobId}</code>
                    <input
                      value={typedId}
                      onChange={(e) => setTypedId(e.target.value)}
                      placeholder="粘贴任务 ID"
                      className="w-full px-2 py-1 rounded bg-dark-800 border border-dark-700 text-[11px] font-mono text-dark-200 outline-none focus:border-red-500/60"
                    />
                    <label className="flex items-start gap-1.5 text-[10px] text-dark-400 cursor-pointer">
                      <input type="checkbox" checked={ackRisk} onChange={(e) => setAckRisk(e.target.checked)} className="mt-0.5" />
                      <span>第 3/3 步：我确认这次停止会丢失训练进度，且不允许撤回</span>
                    </label>
                    <div className="flex gap-2 pt-1">
                      <button onClick={() => { setStopStep(null); setTypedId(''); setAckRisk(false); }} className="px-2.5 py-1 rounded border border-dark-700 text-[10px] text-dark-400">取消</button>
                      <button
                        onClick={() => void doStop()}
                        disabled={stopping || typedId !== jobId || !ackRisk}
                        className="px-2.5 py-1 rounded border border-red-500/50 bg-red-500/20 text-[10px] text-red-200 hover:bg-red-500/30 disabled:opacity-40 disabled:cursor-not-allowed"
                      >{stopping ? '停止中…' : '确认停止'}</button>
                    </div>
                  </div>
                )}

                {stopMsg && (
                  <p className={`mt-2 text-[10px] ${stopMsg.ok ? 'text-emerald-300' : 'text-amber-300'}`}>{stopMsg.text}</p>
                )}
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

            {/* 训练日志：排障最常看的东西，放在事件之后 */}
            <section>
              <div className="flex items-center justify-between mb-1.5">
                <h3 className="text-[11px] text-dark-500">训练日志</h3>
                <button
                  onClick={() => { setLogsOpen((v) => !v); if (!logs) void loadLogs(); }}
                  disabled={logsLoading}
                  className="text-[10px] px-2 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-dark-200 disabled:opacity-50"
                >
                  {logsLoading ? '读取中…' : logsOpen ? '收起' : '查看日志'}
                </button>
              </div>

              {logsOpen && (
                <>
                  {logs && !logs.ok && (
                    <p className="text-[10px] text-amber-300/80">
                      {logs.permission?.hint || logs.error || '读不到日志'}
                    </p>
                  )}
                  {logs?.ok && (
                    <div className="rounded-lg border border-dark-700/60 bg-dark-950 px-2 py-1.5">
                      <p className="text-[10px] text-dark-600 mb-1">
                        最近 {logs.lineCount} 行{logs.total ? ` · 共 ${logs.total}` : ''}
                      </p>
                      <pre className="max-h-64 overflow-auto text-[10px] leading-relaxed text-dark-300 whitespace-pre-wrap break-all font-mono">
{logs.lines.join('\n')}
                      </pre>
                      <p className="text-[9px] text-amber-300/60 mt-1">{logs.warning}</p>
                    </div>
                  )}
                </>
              )}
            </section>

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
