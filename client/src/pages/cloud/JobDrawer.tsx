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
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { apiFetch } from '../../api/client';
import MfuTrendSection from './MfuTrendSection';
import { useRole } from '../../hooks/useRole';

interface JobEvent { Time?: string; Reason?: string; Message?: string; Type?: string }
interface JobLogs {
  ok: boolean; jobId: string; podId: string | null; scope: 'job' | 'pod';
  lineCount: number; lines: string[]; total?: number | null;
  pageNumber?: number; pageSize?: number; warning?: string;
  code?: string; error?: string; permission?: { hint: string } | null;
}
export interface JobMfu {
  ok?: boolean;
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
  peakDense?: boolean | null;
  peakSourceVersion?: string | null;
  peakUpdatedAt?: string | null;
  achievedTflops?: number | null;
  flags?: string[];
  caveat?: string | null;
  synthetic?: boolean;
  syntheticLabel?: string | null;
  objective?: string;
  tuning?: string;
  framework?: string;
  stage?: string;
  role?: string;
  mfuCaliber?: '6p' | 'flops' | null;
  mfuReferenceOnly?: boolean;
  flopsSource?: string | null;
  flopsSamples?: number;
  flopsCoverage?: number;
  paramsTrainableB?: number | null;
  emptyKind?: string | null;
  stages?: JobMfu[];
  inferred?: { objective?: string | null; tuning?: string | null; framework?: string | null } | null;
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
    GmtRunningTime?: string; GmtFinishTime?: string; GpuEfficiency?: number | null;
  } | null;
  events: JobEvent[] | null;
  metrics?: unknown;
  gpuEfficiency?: number | null;
  gpuEfficiencySource?: string | null;
  gaps: Array<{ api: string; code?: string; error?: string; permission?: { action: string; hint: string } | null }>;
  capabilities?: { canRead: boolean; canStop: boolean; stopReason: string };
}

const ACTIVE_DLC_STATUS_RE = /^(Running|Queuing|Queued|Creating|EnvPreparing|Pending)$/i;

/** 与后端 canStop 状态白名单保持一致：只有活动任务才允许手动刷新/停止。 */
function isActiveDlcStatus(status: string | undefined): boolean {
  return Boolean(status && ACTIVE_DLC_STATUS_RE.test(status));
}

function normalizeGpuEfficiency(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

const TERMINAL_DLC_STATUS_RE = /^(Succeeded|Failed|Stopped|Canceled|Cancelled)$/i;

export function GpuEfficiencyPanel({
  value, loading, refreshing, error, status, onRefresh,
}: {
  value: number | null | undefined;
  loading: boolean;
  refreshing: boolean;
  error: string;
  status: string | undefined;
  onRefresh: () => void;
}) {
  const active = isActiveDlcStatus(status);
  const terminal = Boolean(status && TERMINAL_DLC_STATUS_RE.test(status));
  const normalized = normalizeGpuEfficiency(value);
  const missing = normalized === null;
  return (
    <section data-testid="job-gpu-efficiency-section">
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <h3 className="text-[11px] text-dark-500">GPU 效率（PAI GpuEfficiency）</h3>
        {active && (
          <button
            type="button"
            data-testid="job-gpu-efficiency-refresh"
            onClick={onRefresh}
            disabled={refreshing || loading}
            title="刷新任务详情（不刷新 MFU/日志；最短 15 秒一次）"
            aria-label="刷新任务详情（不刷新 MFU/日志）"
            className="text-[10px] px-2 py-1 rounded border border-dark-700 text-dark-400 hover:text-dark-200 disabled:opacity-50"
          >{refreshing ? '更新中…' : '刷新'}</button>
        )}
      </div>
      <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2 text-[11px] text-dark-300 space-y-0.5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <span className="text-dark-400">任务级平台值 · 非实时 · 非 MFU</span>
          <span
            data-testid="job-gpu-efficiency-value"
            className={`shrink-0 font-mono tabular-nums ${missing ? 'text-dark-400' : 'text-sky-300'}`}
          >{loading ? '读取中…' : missing ? 'N/A' : `${normalized}%`}</span>
        </div>
        {refreshing && !loading && <p data-testid="job-gpu-efficiency-refreshing" className="text-[10px] text-dark-500">更新中…</p>}
        {!loading && missing && (
          <p data-testid="job-gpu-efficiency-empty" className="text-[10px] text-dark-400">暂无有效平台采样（任务过短或平台未返回）</p>
        )}
        {error && !loading && <p data-testid="job-gpu-efficiency-error" className="text-[10px] text-amber-300/80">读取失败，稍后重试</p>}
        {terminal && !loading && <p data-testid="job-gpu-efficiency-terminal" className="text-[10px] text-dark-500">终态 · 不再刷新</p>}
        <p className="text-[10px] text-dark-500">来源：PAI-DLC GetJob · 平台未提供采样窗口时不伪造时间。</p>
        <p className="text-[10px] text-dark-500">GpuEfficiency 与 MFU 口径不同，仅作校准参考；不驱动自动回收。</p>
      </div>
    </section>
  );
}

function fmtMfuPct(v: number | null | undefined): string {
  if (v == null) return '—';
  return v === 0 ? '0.0%' : `${v}%`;
}

const MFU_EMPTY_KIND: Record<string, { label: string; hint: string }> = {
  NO_LOGS: { label: 'EnvPreparing / 未开始：暂无日志', hint: '等任务进入运行并输出 PERF 行后再查看' },
  RUNNING_NO_PERF: { label: '运行中尚未打 PERF', hint: '需训练侧按规范在训练脚本中打印 PERF 行（tokens/seconds/step/cards/model/dtype/params_active）' },
  PERF_MISSING_FIELDS: { label: '有 PERF 但缺字段/口径', hint: '按缺项补齐日志字段/口径后重新查看' },
  HISTORICAL_NO_STRUCTURED: { label: '历史作业无结构化打点（无法补算）', hint: '无 PERF 的历史日志不能回溯计算；后续作业按规范打点即可' },
};

function mfuNextStep(m: JobMfu): string {
  const code = String(m.code || '');
  if (code === 'MISSING_STAGE') return '需训练侧补 stage（RL 作业必须：sft / train / rollout）';
  if (code === 'MISSING_FLOPS') return 'rollout 的 MFU 需训练侧补 flops（flops_source=measured/framework/estimated）；否则只显示生成吞吐 tokens/s';
  if (code === 'MISSING_P') return '需训练侧在 PERF 行补 params_active（B）或登记模型参数';
  if (code === 'MISSING_PEAK') return '需管理员/训练侧确认该 GPU/精度的峰值（fp8 需 fp8 峰值）';
  if (code === 'MISSING_CARDS') return '需在 PERF 行补 cards（或作业 RequestGPU）';
  if (code === 'MISSING_INPUTS') return '按上面缺项补齐后重试';
  if (code === 'MULTI_STAGE') return '查看各阶段（stage）分开的结果';
  return '';
}

function MfuMetrics({ mfu, showStageMeta = false, collapseDetails = false, inferred = null }: {
  mfu: JobMfu;
  showStageMeta?: boolean;
  collapseDetails?: boolean;
  inferred?: JobMfu['inferred'] | null;
}) {
  const mfuOver100 = Boolean(mfu.flags?.includes('MFU_GT_100'));
  const refOnly = Boolean(mfu.mfuReferenceOnly);
  const peakSrcText = mfu.peakSource === 'official-2026-12-17' ? '官方规格（2026-12-17）'
    : mfu.peakSource === 'nvidia-a100-datasheet' ? 'NVIDIA 官方规格'
      : mfu.peakSource === 'nvidia-l4-official' ? 'NVIDIA L4 官方规格'
        : mfu.peakSource === 'nvidia-l40s-official' ? 'NVIDIA L40S 官方规格'
          : mfu.peakSource === 'nvidia-h100-official' ? 'NVIDIA H100 SXM 官方规格'
            : mfu.peakSource === 'nvidia-h200-official' ? 'NVIDIA H200 SXM 官方规格（preliminary）'
              : mfu.peakSource === 'nvidia-blackwell-ultra-datasheet' ? 'NVIDIA Blackwell Ultra 数据表（B300）'
      : mfu.peakSource === 'spec-table-2026-12-20' ? '规格表（2026-12-20）'
        : mfu.peakSource === 'unverified-public' ? '待核实公开资料（待 NVIDIA 官方复核）'
        : mfu.peakSource === 'admin-ppt-2026-12-16' ? '历史管理员 PPT（2026-12-16）'
          : mfu.peakSource === 'vendor-spec' ? '厂商规格'
            : (mfu.peakSource || '来源未知');
  const peakConfText = mfu.peakConfidence === 'verified' ? '已验证'
    : mfu.peakConfidence === 'official-series' ? '官方系列（具体 SKU 待确认）'
      : mfu.peakConfidence === 'rated-unverified' ? '待官方复核'
        : mfu.peakConfidence === 'rated' ? '额定' : '';
  const peakMetaSuffix = mfu.peakSource
    ? `（${peakSrcText}${peakConfText ? `，${peakConfText}` : ''}，${mfu.peakDense === false ? '非稠密' : '稠密（dense）'}${mfu.peakSourceVersion ? `，版本：${mfu.peakSourceVersion}` : ''}${mfu.peakUpdatedAt ? `，更新：${mfu.peakUpdatedAt}` : ''}）`
    : '';
  const mfuCorrected = mfu.mfu != null ? Math.round(mfu.mfu * 5.875 / 6 * 100) / 100 : null;
  const calLabel = refOnly
    ? '全参等效参考（非实际 MFU，不用于排序/告警/KPI）'
    : mfu.mfuCaliber === 'flops'
      ? 'MFU（FLOPs 口径）'
      : mfu.mfuCaliber === '6p'
        ? 'MFU（6×P 通用口径）'
        : 'MFU';
  const kind = mfu.emptyKind ? MFU_EMPTY_KIND[mfu.emptyKind] : null;
  const nextStep = kind ? kind.hint : mfuNextStep(mfu);
  const inf = inferred || {};
  const inferredParts: string[] = [];
  if (inf.objective && !mfu.objective) inferredParts.push(String(inf.objective).toUpperCase());
  if (inf.tuning && !mfu.tuning) inferredParts.push(inf.tuning === 'lora' ? 'LoRA' : String(inf.tuning));
  if (inf.framework && !mfu.framework) inferredParts.push(String(inf.framework));

  const formulaContent = (
    <>
      {mfu.paramsSource === 'name' && (
        <p data-testid="job-mfu-p-hint" className="text-[10px] text-amber-300/60">P 来自模型名推断，数值待确认</p>
      )}
      {mfu.available && mfu.mfu != null && (
        mfu.mfuCaliber === 'flops' ? (
          <p className="text-[10px] text-dark-500">
            FLOPs 口径 · flops {mfu.flopsSamples ?? 0}/{mfu.samples ?? 0} 样本 · flops_source {mfu.flopsSource || '未提供'} · 峰值 {mfu.peakTflops ?? '—'} TFLOPS{peakMetaSuffix}
          </p>
        ) : (
          <p className="text-[10px] text-dark-500">
            训练 6× 公式 · 峰值 {mfu.peakTflops ?? '—'} TFLOPS{peakMetaSuffix} · dtype {mfu.dtype ? mfu.dtype : '未知（按 bf16 峰值算）'} · P {mfu.paramsActiveB ?? '—'} B（
            {mfu.paramsSource === 'line' ? '日志行内 params_active' : mfu.paramsSource === 'table' ? '模型参数表' : mfu.paramsSource === 'name' ? '模型名解析' : '未知来源'}）
          </p>
        )
      )}
    </>
  );

  return (
    <div data-testid="job-mfu" className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2 text-[11px] text-dark-300 space-y-0.5">
      {showStageMeta && (
        <p data-testid="job-mfu-stage-meta" className="text-[10px] text-dark-500">
          stage {mfu.stage || 'train'} · role {mfu.role || 'actor'} · 口径 {refOnly ? '全参等效参考（6×P）' : mfu.mfuCaliber === 'flops' ? 'FLOPs' : '6×P 通用'}
        </p>
      )}
      {inferredParts.length > 0 && (
        <p data-testid="job-mfu-inferred" title="只读推断：来自 UserCommand / DisplayName / Image / 日志；PERF 声明优先；仅供辅助，不参与公式选择"
          className="inline-flex items-center rounded border border-dashed border-dark-600 px-1.5 py-0.5 text-[10px] text-dark-400">
          推断·待确认：{inferredParts.join(' · ')}
        </p>
      )}
      {mfu.synthetic && (
        <p data-testid="job-mfu-synthetic" className="text-[10px] text-sky-300/80">{mfu.syntheticLabel || '合成基准（非真实训练）'}</p>
      )}
      <div className="flex justify-between">
        <span>tokens/s</span>
        <span className="font-mono text-dark-200">{mfu.tokensPerSec != null ? mfu.tokensPerSec : '—'}</span>
      </div>
      <div className="flex justify-between gap-2">
        <span data-testid="job-mfu-label" className="shrink-0">{calLabel}</span>
        {mfu.available && mfu.mfu != null ? (
          <span data-testid="job-mfu-value" data-reference={refOnly ? '1' : undefined}
            className={`font-mono ${mfuOver100 ? 'text-amber-300' : refOnly ? 'text-dark-300' : 'text-emerald-300'}`}>
            {fmtMfuPct(mfu.mfu)}{mfuOver100 ? ' ⚠' : ''}
          </span>
        ) : (
          <span data-testid="job-mfu-unavailable" className="text-right text-dark-400">MFU 暂不可用：{mfu.reason || mfu.code || '缺输入'}</span>
        )}
      </div>
      {!(mfu.available && mfu.mfu != null) && kind && (
        <p data-testid="job-mfu-empty-kind" className="text-[10px] text-dark-400">{kind.label}</p>
      )}
      {!(mfu.available && mfu.mfu != null) && nextStep && (
        <p data-testid="job-mfu-next-step" className="text-[10px] text-dark-400">下一步：{nextStep}</p>
      )}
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
      {collapseDetails ? (
        <details data-testid="job-mfu-stage-details" className="text-[10px] text-dark-500">
          <summary className="cursor-pointer select-none text-dark-400">公式 / 峰值 / P 来源</summary>
          <div className="mt-0.5">{formulaContent}</div>
        </details>
      ) : formulaContent}
      <p className="text-[10px] text-dark-500">
        样本 {mfu.samples ?? 0} · step {mfu.firstStep ?? '—'}–{mfu.lastStep ?? '—'} · 数据新鲜度 {mfu.fetchedAt ? mfu.fetchedAt.slice(11, 19) : '—'}
        {mfu.cards ? ` · ${mfu.cards} 卡` : ''}
      </p>
    </div>
  );
}

export function JobMfuPanel({ mfu, loading, error }: { mfu: JobMfu | null; loading: boolean; error: string }) {
  const [stageKey, setStageKey] = useState('');
  const stages = Array.isArray(mfu?.stages) && (mfu?.stages?.length || 0) > 1 ? mfu.stages : null;
  const preferred = stages
    ? (stages.find((st) => String(st.stage || '').toLowerCase() === 'train') || stages[0])
    : null;
  const activeStage = stages
    ? (stages.find((st) => `${st.role || 'actor'}:${st.stage || ''}` === stageKey) || preferred)
    : null;

  return (
    <section data-testid="job-mfu-section">
      <h3 className="text-[11px] text-dark-500 mb-1.5">训练 MFU</h3>
      {loading ? (
        <p className="text-[11px] text-dark-500">读取中…</p>
      ) : error ? (
        <p className="text-[11px] text-amber-300/80">MFU 读取失败：{error}</p>
      ) : mfu ? (
        stages && activeStage ? (
          <div data-testid="job-mfu-multi">
            <p className="text-[11px] text-dark-400 mb-1.5">多阶段作业：不合成单一 MFU（rollout 与 train 不混算），请选择阶段查看</p>
            <div role="tablist" aria-label="训练阶段" className="flex flex-wrap gap-1 mb-1.5">
              {stages.map((st) => {
                const key = `${st.role || 'actor'}:${st.stage || ''}`;
                const active = key === `${activeStage.role || 'actor'}:${activeStage.stage || ''}`;
                return (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setStageKey(key)}
                    data-testid={`job-mfu-stage-tab-${key}`}
                    className={`rounded border px-2 py-0.5 text-[10px] ${active ? 'border-accent-500 bg-accent-500/10 text-accent-300 font-medium' : 'border-dark-700 text-dark-400 hover:bg-dark-800'}`}
                  >{st.role || 'actor'}:{st.stage || '未知 stage'}</button>
                );
              })}
            </div>
            <MfuMetrics mfu={activeStage} showStageMeta collapseDetails inferred={mfu.inferred} />
          </div>
        ) : (
          <MfuMetrics mfu={mfu} showStageMeta inferred={mfu.inferred} />
        )
      ) : null}
    </section>
  );
}

export default function JobDrawer({ jobId, onClose }: { jobId: string; onClose: () => void }) {
  const [detail, setDetail] = useState<JobDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [detailRefreshing, setDetailRefreshing] = useState(false);
  const [detailRefreshError, setDetailRefreshError] = useState('');
  const detailAbortRef = useRef<AbortController | null>(null);
  const detailRequestIdRef = useRef(0);
  const lastDetailRefreshRef = useRef(0);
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

  const load = useCallback(async (refresh = false) => {
    // 手动刷新：最短 15s、单飞、AbortController，并丢弃旧 jobId 的迟到响应。
    if (refresh) {
      const now = Date.now();
      if (now - lastDetailRefreshRef.current < 15000) return;
      if (detailAbortRef.current) return;
      lastDetailRefreshRef.current = now;
      const ac = new AbortController();
      detailAbortRef.current = ac;
      setDetailRefreshing(true);
      setDetailRefreshError('');
      const requestId = ++detailRequestIdRef.current;
      try {
        const d = await apiFetch<JobDetail>(`/api/cloud/aliyun/jobs/${encodeURIComponent(jobId)}`, { signal: ac.signal });
        if (requestId !== detailRequestIdRef.current) return;
        setDetail(d);
      } catch (e) {
        if ((e as Error)?.name === 'AbortError') return;
        if (requestId === detailRequestIdRef.current) {
          // 保留旧任务值，只提示刷新失败，不能把页面清空。
          setDetailRefreshError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (requestId === detailRequestIdRef.current) {
          detailAbortRef.current = null;
          setDetailRefreshing(false);
          // 刷新失败也保留旧值；错误在下方提示。
        }
      }
      return;
    }
    const ac = new AbortController();
    detailAbortRef.current?.abort();
    detailAbortRef.current = ac;
    setLoading(true);
    setErr('');
    setDetailRefreshError('');
    const requestId = ++detailRequestIdRef.current;
    try {
      const d = await apiFetch<JobDetail>(`/api/cloud/aliyun/jobs/${encodeURIComponent(jobId)}`, { signal: ac.signal });
      if (requestId !== detailRequestIdRef.current) return;
      setDetail(d);
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return;
      if (requestId === detailRequestIdRef.current) setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (requestId === detailRequestIdRef.current) {
        detailAbortRef.current = null;
        setLoading(false);
      }
    }
  }, [jobId]);

  useEffect(() => {
    // jobId 切换时中止旧请求并清旧任务数据，避免旧响应/旧值污染新任务。
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    lastDetailRefreshRef.current = 0;
    setDetail(null);
    setErr('');
    setDetailRefreshError('');
    setDetailRefreshing(false);
    setStopStep(null);
    setStopMsg(null);
    setLogs(null);
    setLogsOpen(false);
    void load();
    return () => { detailAbortRef.current?.abort(); };
  }, [load]);
  const mfuRequestIdRef = useRef(0);
  const loadMfu = useCallback(async () => {
    const requestId = ++mfuRequestIdRef.current;
    setMfuLoading(true); setMfuErr('');
    try {
      const r = await apiFetch<JobMfu>(`/api/cloud/aliyun/jobs/${encodeURIComponent(jobId)}/mfu`);
      if (requestId !== mfuRequestIdRef.current) return;
      setMfu(r);
    } catch (e) {
      if (requestId === mfuRequestIdRef.current) setMfuErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (requestId === mfuRequestIdRef.current) setMfuLoading(false);
    }
  }, [jobId]);

  useEffect(() => {
    setMfu(null);
    void loadMfu();
    return () => { mfuRequestIdRef.current += 1; };
  }, [loadMfu]);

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

            <GpuEfficiencyPanel
              value={Object.prototype.hasOwnProperty.call(detail, 'gpuEfficiency')
                ? detail.gpuEfficiency
                : detail.job?.GpuEfficiency}
              loading={false}
              refreshing={detailRefreshing}
              error={detailRefreshError}
              status={j?.Status}
              onRefresh={() => { void load(true); }}
            />

            <JobMfuPanel mfu={mfu} loading={mfuLoading} error={mfuErr} />

      <MfuTrendSection key={jobId} jobId={jobId} />

            {j?.UserCommand && (
              <section>
                <h3 className="text-[11px] text-dark-500 mb-1.5">启动命令</h3>
                <pre className="rounded-lg border border-dark-700/60 bg-dark-950 px-3 py-2 text-[10px] text-dark-300 overflow-x-auto whitespace-pre-wrap break-all">{j.UserCommand}</pre>
              </section>
            )}

            {/* 停止：能力给全，风险用三次确认挡 */}
            {j && isActiveDlcStatus(j.Status) && detail.capabilities?.canStop && (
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
