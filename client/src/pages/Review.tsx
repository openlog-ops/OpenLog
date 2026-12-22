import { useCallback, useEffect, useMemo, useState, useRef, type KeyboardEvent } from 'react';
import { AlertTriangle, Check, ClipboardCheck, Loader2, RefreshCw, X } from 'lucide-react';
import { apiFetch, apiJson } from '../api/client';
import PriorityBadge from '../components/PriorityBadge';
import { fetchPriorityRules, levelZoneLabel, computeDraftTotalCards, evaluatePriorityDraft, type PriorityRules } from '../utils/priority';
import {
  EVENT_FILTERS, EVENT_PAGE_SIZE, eventActionLabel, filterEvents, paginateEvents, isLegacyRequest,
  type EventFilterKey,
} from '../utils/requestEvents';
import { shouldAutoFallback, readStoredReviewFilter, REVIEW_FILTER_STORAGE_KEY, type ReviewFilter } from './reviewTabState';

/**
 * 算力审批复核台（`/review`）。
 *
 * **这不是申请页的翻版。** `/apply` 回答「你要什么」，这里回答
 * 「该不该给、给了能不能放下、谁负责」—— 三块信息缺一不可：
 *
 *   ① 大模型复核意见  卡数/规格是否合理（`ok / wait / no` + 理由）
 *   ② 准入校验        输出路径是否合规、时长是否超 7 天（硬门禁）
 *   ③ 资源预检        当前节点余量放不放得下、落到哪台、要不要排队
 *
 * 三条设计约束（派单明确要求）：
 *
 * 1. **改规格必须重新预检**。改完沿用旧结论等于没改 —— 所以任何字段变动都会
 *    把三块结论全部作废（`stale` 标记），必须重新跑。
 * 2. **通过 = 真实创建**。走 `review` 带 `create: true`，成功展示 workloadId，
 *    失败展示 create_error 且状态回滚成 pending（服务端保证）。
 * 3. **申请人在 `/apply` 看不到这里**。靠 `apply.review` 权限点 +
 *    `ROUTE_PERMISSIONS` 双重控制，不是靠藏按钮。
 */

interface Row {
  id: string;
  userName: string;
  orgName: string;
  title: string;
  purpose: string;
  replicas: number;
  gpu: number;
  cpu: number;
  memory: number;
  hours: number | null;
  outputPath?: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'withdrawn';
  reviewerName?: string;
  priorityLevel?: string;
  quotaId?: string;
  quotaGpuType?: string;
  priority?: boolean;
  reviewNote: string;
  createdAt: number | null;
  reviewedAt: number | null;
  totalCards: number;
  workloadId: string | null;
  createError: string;
  /* ── v3 最终规格（审批人要能对照原申请与拟批准规格） ── */
  image?: string;
  templateId?: string;
  command?: string;
  inputPath?: string;
  mountIds?: string[];
  specVersion?: number;
  approvedSpec?: Record<string, unknown> | null;
  /** 服务端给出的「这条现在还能不能用」（status=expired 或时间超期都会是 true） */
  expired?: boolean;
  /** 审批到期时刻（秒级时间戳），仅 approved / expired 有值 */
  expiresAt?: number | null;
}

interface Advice {
  verdict: 'ok' | 'wait' | 'no' | 'unknown';
  reason: string;
  checks: Array<{ level: string; title: string; detail: string }>;
  admission: { ok: boolean; blockers: Array<{ field: string; reason: string }> };
  model: string | null;
  modelError?: string;
  adviceId?: string;
}

interface AdviceRun {
  id: string;
  requestId: string;
  seq: number;
  at: number;
  provider?: string;
  model?: string;
  promptVersion?: string;
  verdict: string;
  reason?: string;
  adviceText?: string;
  adviceTextTruncated?: boolean;
  modelError?: string;
}

interface Precheck {
  status: 'candidate' | 'wait' | 'unknown';
  reason: string;
  placements: string[];
}

/**
 * 资源预检的完整结果。
 *
 * 派单的四条要求全部体现在这里：
 *   ① unknown 必须显示成「无法预检」而不是绿勾
 *   ② 必须带 sampledAt —— 用户可能在页面上停留很久，不显示采样时间等于让人拿旧数当实时
 *   ③ 规格映射要对（replicas/gpu/cpu/memory，memory 不带单位）
 *   ④ 落点（placements）要展示
 * 另外 protectedId 为空说明「未设高速通道」，要注明，否则结论容易被误读成「已排除保留节点」。
 */
interface PrecheckResult {
  plan: Precheck;
  sampledAt: string | null;
  reserveNode: string;
}

const VERDICT: Record<Advice['verdict'], { label: string; cls: string }> = {
  ok: { label: '可以放行', cls: 'bg-emerald-500/15 text-emerald-300' },
  wait: { label: '需要排队', cls: 'bg-amber-500/15 text-amber-300' },
  no: { label: '不应放行', cls: 'bg-red-500/15 text-red-300' },
  unknown: { label: '待核实', cls: 'bg-dark-700/60 text-dark-300' },
};

const input = 'w-full rounded border border-dark-700 bg-dark-950 px-2 py-1.5 text-xs text-dark-100';
const btn = 'rounded border border-dark-700 px-2.5 py-1 text-xs text-dark-300 hover:bg-dark-800 disabled:opacity-40';
const fmt = (sec: number | null) => (sec ? new Date(sec * 1000).toLocaleString() : '—');

type Draft = {
  replicas: string; gpu: string; cpu: string; memory: string; hours: string; outputPath: string;
  /* v3：审批人可直接修「跑什么」 */
  image: string; command: string; inputPath: string;
};
const draftOf = (r: Row): Draft => ({
  replicas: String(r.replicas), gpu: String(r.gpu), cpu: String(r.cpu),
  memory: String(r.memory), hours: r.hours == null ? '' : String(r.hours),
  outputPath: r.outputPath || '',
  image: r.image || '',
  command: r.command || '',
  inputPath: r.inputPath || '',
});

export default function Review() {
  const [rows, setRows] = useState<Row[]>([]);
  /** 手动选择过的 tab 存在 sessionStorage，刷新后仍停在用户选择（并视为已触碰，不再自动落 handled） */
  const [initialTab] = useState(readStoredReviewFilter);
  const [filter, setFilter] = useState<'pending' | 'handled'>(initialTab.filter);
  const tabTouchedRef = useRef(initialTab.stored);
  const autoFallbackDoneRef = useRef(false);
  const loadSeqRef = useRef(0);
  const pendingTabRef = useRef<HTMLButtonElement | null>(null);
  const handledTabRef = useRef<HTMLButtonElement | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [advice, setAdvice] = useState<Advice | null>(null);
  const [precheck, setPrecheck] = useState<PrecheckResult | null>(null);
  /** 改过规格 → 三块结论全部作废，必须重新预检 */
  const [stale, setStale] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [note, setNote] = useState('');

  interface RequestCounts { pending: number; approved: number; rejected: number; expired: number; handled: number; total: number }
  interface RequestEvent { id: string; action: string; actorName: string; at: number; note?: string; fromStatus?: string; toStatus?: string; workloadId?: string | null; errorCode?: string; errorMessage?: string }
  const [counts, setCounts] = useState<RequestCounts | null>(null);
  const [q, setQ] = useState('');
  const [events, setEvents] = useState<RequestEvent[]>([]);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [eventsRetryTick, setEventsRetryTick] = useState(0);
  const [eventFilter, setEventFilter] = useState<EventFilterKey>('all');
  const [eventPage, setEventPage] = useState(1);
  /** 档位规则（后端能力接口；徽章/预检卡/快照摘要共用，不写死数字） */
  const [rules, setRules] = useState<PriorityRules | null>(null);
  /** E：AI 意见快照（当前申请）；referencedAdviceId 是审批事件引用的快照 id */
  const [adviceRuns, setAdviceRuns] = useState<AdviceRun[]>([]);
  const [referencedAdviceId, setReferencedAdviceId] = useState<string | null>(null);
  const [adviceTick, setAdviceTick] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  /** 用户主动切 tab：记录触碰、持久化选择（刷新仍停在用户选择）、相同 tab 不重复请求 */
  const chooseTab = useCallback((next: ReviewFilter) => {
    tabTouchedRef.current = true;
    try { window.sessionStorage.setItem(REVIEW_FILTER_STORAGE_KEY, next); } catch { /* ignore */ }
    setFilter((prev) => (prev === next ? prev : next));
  }, []);

  /** tablist 键盘左右键切换 + 焦点跟随（role=tab 的常规无障碍行为） */
  const onTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const next: ReviewFilter = filter === 'pending' ? 'handled' : 'pending';
    chooseTab(next);
    (next === 'pending' ? pendingTabRef : handledTabRef).current?.focus();
  };

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    let switched = false;
    try {
      const qs = new URLSearchParams();
      qs.set('status', filter === 'pending' ? 'pending' : 'handled');
      if (q.trim()) qs.set('q', q.trim());
      const d = await apiFetch<{ requests: Row[]; counts?: RequestCounts }>(`/api/requests?${qs.toString()}`);
      if (seq !== loadSeqRef.current) return; // 过期响应（快速切 tab）直接丢弃
      const list = d.requests || [];
      setCounts(d.counts || null);
      setLoadError(null);
      /**
       * 默认落点：只有「首次进入、用户没手动切过 tab、无搜索词 q」且
       * 待审批为 0、审批记录 > 0 时自动切「审批记录」一次。
       * 用 counts（不是当前筛选后的 list.length）判定；用户点过 tab 后不再自动改；
       * q 非空时即使 pending 无匹配也不切（搜索无匹配 ≠ 没有待审批）。
       */
      const firstResponse = !autoFallbackDoneRef.current;
      const autoSwitch = firstResponse && shouldAutoFallback({
        filter, q,
        pending: d.counts?.pending ?? 0,
        handled: d.counts?.handled || 0,
        tabTouched: tabTouchedRef.current,
        autoFallbackDone: false,
      });
      if (firstResponse) autoFallbackDoneRef.current = true;
      if (autoSwitch) {
        switched = true; // 保持 loading，等 handled 的 load 接手（不先闪 pending 空态）
        setFilter('handled');
        return;
      }
      setRows(list);
      // 选中的单子如果不在列表里了（刚被处理），清掉选择
      setSelectedId((prev) => (list.some((r) => r.id === prev) ? prev : (list[0]?.id || '')));
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setLoadError(err instanceof Error ? err.message : String(err));
      setRows([]);
    } finally {
      if (seq === loadSeqRef.current && !switched) setLoading(false);
    }
  }, [filter, q]);

  useEffect(() => { void load(); }, [load]);
  /** 当前选中申请的配额快照：档位规则必须按申请时 quotaId 取，不能一律取默认配额。 */
  const selectedQuotaId = useMemo(() => rows.find((r) => r.id === selectedId)?.quotaId || '', [rows, selectedId]);
  useEffect(() => {
    let alive = true;
    setRules(null);
    fetchPriorityRules(selectedQuotaId || undefined)
      .then((r) => { if (alive) setRules(r); })
      .catch(() => { if (alive) setRules(null); });
    return () => { alive = false; };
  }, [selectedQuotaId]);
  useEffect(() => {
    let alive = true;
    if (!selectedId) { setAdviceRuns([]); setReferencedAdviceId(null); return () => { alive = false; }; }
    void (async () => {
      try {
        const r = await apiFetch<{ runs?: AdviceRun[]; referencedAdviceId?: string | null }>(
          `/api/requests/${encodeURIComponent(selectedId)}/advice-runs`,
        );
        let runs = r.runs || [];
        const ref = r.referencedAdviceId || null;
        if (ref && !runs.some((x) => x.id === ref)) {
          try {
            const ex = await apiFetch<{ runs?: AdviceRun[] }>(
              `/api/requests/${encodeURIComponent(selectedId)}/advice-runs?adviceId=${encodeURIComponent(ref)}`,
            );
            runs = [...(ex.runs || []), ...runs];
          } catch { /* ignore */ }
        }
        if (alive) { setAdviceRuns(runs); setReferencedAdviceId(ref); }
      } catch { if (alive) { setAdviceRuns([]); setReferencedAdviceId(null); } }
    })();
    return () => { alive = false; };
  }, [selectedId, adviceTick]);

  /** 选中「审批记录」时拉动作流水（谁在什么时候批/驳）—— 区分加载中 / 失败 / 真实为空 */
  useEffect(() => {
    let alive = true;
    setEventFilter('all');
    setEventPage(1);
    if (!selectedId || filter !== 'handled') { setEvents([]); setEventsError(null); setEventsLoading(false); return; }
    setEvents([]);
    setEventsError(null);
    setEventsLoading(true);
    void (async () => {
      try {
        const r = await apiFetch<{ events?: RequestEvent[] }>(`/api/requests/${encodeURIComponent(selectedId)}/events`);
        if (alive) setEvents(r.events || []);
      } catch (err) {
        // 失败不能伪装成「历史数据」空态：保留已加载行并展示失败 + 重试
        if (alive) setEventsError(err instanceof Error ? err.message : String(err));
      } finally {
        if (alive) setEventsLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [selectedId, filter, eventsRetryTick]);

  const selected = useMemo(() => rows.find((r) => r.id === selectedId) || null, [rows, selectedId]);
  /** 预检展示必须按审批人当前 draft（override 后）计算，不能用原申请 selected.totalCards 冒充最终审批规格。 */
  const draftTotalCards = selected ? computeDraftTotalCards(draft, selected) : 0;
  const draftPriority = evaluatePriorityDraft(rules, selected?.priorityLevel, draftTotalCards);
  const filteredEvents = useMemo(() => filterEvents(events, eventFilter), [events, eventFilter]);
  const eventPageInfo = useMemo(() => paginateEvents(filteredEvents, eventPage, EVENT_PAGE_SIZE), [filteredEvents, eventPage]);

  // 切换选中单子时重置三块结论
  useEffect(() => {
    if (!selected) { setDraft(null); return; }
    setDraft(draftOf(selected));
    setAdvice(null); setPrecheck(null); setStale(false); setNote(selected.reviewNote || ''); setMsg(null);
  }, [selectedId]); // eslint-disable-line react-hooks/exhaustive-deps

  const patchDraft = (patch: Partial<Draft>) => {
    setDraft((d) => (d ? { ...d, ...patch } : d));
    // 改一个字段就作废全部结论 —— 这是「不能沿用旧结论」的实现点
    setStale(true);
    setAdvice(null); setPrecheck(null); setMsg(null);
  };

  /** 重新预检：三块一起跑（大模型 + 准入 + 资源） */
  const runPrecheck = async () => {
    if (!selected || !draft) return;
    setBusy('precheck');
    setMsg(null);
    try {
      const payload = {
        title: selected.title, purpose: selected.purpose,
        replicas: Number(draft.replicas), gpu: Number(draft.gpu),
        cpu: Number(draft.cpu), memory: Number(draft.memory),
        hours: draft.hours ? Number(draft.hours) : null,
        outputPath: draft.outputPath,
        requestId: selected.id,
        explain: true,
      };
      const [a, p] = await Promise.all([
        apiJson<Advice>('/api/requests/review-advice', 'POST', payload),
        /**
         * 规格映射（要求 ③）：allocation-plan 的 draft 入参是
         * { replicas, gpu, cpu, memory }（memory 不带单位，内部拼 GiB）。
         * 「8 卡 × 2 副本」= replicas:2, gpu:8 —— 卡数绝不能塞进 replicas。
         */
        apiJson<{
          draft?: { plan?: Precheck } | null;
          sampledAt?: string;
          protectedId?: string;
        }>('/api/cloud/aliyun/allocation-plan', 'POST', {
          draft: {
            replicas: draft.replicas, gpu: draft.gpu,
            cpu: draft.cpu, memory: draft.memory,
          },
        }).catch(() => null),
      ]);
      setAdvice(a);
      setAdviceTick((t) => t + 1);
      setPrecheck(p?.draft?.plan ? {
        plan: p.draft.plan,
        sampledAt: p.sampledAt || null,
        reserveNode: p.protectedId || '',
      } : null);
      setStale(false);
      setMsg({ ok: true, text: '预检完成。三块结论都基于当前规格与实时资源。' });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally { setBusy(''); }
  };

  const approve = async () => {
    if (!selected) return;
    setBusy('approve');
    setMsg(null);
    try {
      const out = await apiJson<{ request: Row & { createFailed?: boolean; createError?: string } }>(
        `/api/requests/${selected.id}/review`, 'POST',
        {
          status: 'approved',
          /**
           * 带上当前规格版本：服务端会与库里比对，
           * 不一致说明「打开页面之后有人改过规格」，返回 SPEC_VERSION_CONFLICT 让人刷新。
           */
          specVersion: selected.specVersion ?? null,
          note,
          create: true,
          adviceId: advice?.adviceId || undefined,
          // 改过规格就把新规格带上（服务端按这个创建，不是按原申请）
          ...(stale ? {
            override: {
              replicas: Number(draft?.replicas), gpu: Number(draft?.gpu),
              cpu: Number(draft?.cpu), memory: Number(draft?.memory),
              hours: draft?.hours ? Number(draft.hours) : null,
            },
              image: draft?.image, command: draft?.command, inputPath: draft?.inputPath,
          } : {}),
        },
      );
      const r = out.request;
      if (r.createFailed) {
        setMsg({ ok: false, text: `已批准但创建失败，状态已回滚：${r.createError}` });
      } else {
        setMsg({ ok: true, text: `已批准并创建成功，workloadId = ${r.workloadId || '（未返回）'}` });
      }
      await load();
      setAdviceTick((t) => t + 1);
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally { setBusy(''); }
  };

  const reject = async () => {
    if (!selected) return;
    if (!note.trim()) { setMsg({ ok: false, text: '驳回必须填写理由，申请人要知道为什么不通过。' }); return; }
    setBusy('reject');
    setMsg(null);
    try {
      await apiJson(`/api/requests/${selected.id}/review`, 'POST', { status: 'rejected', note, adviceId: advice?.adviceId || undefined });
      setMsg({ ok: true, text: '已驳回，理由已回传给申请人。' });
      await load();
      setAdviceTick((t) => t + 1);
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally { setBusy(''); }
  };

  const canApprove = advice?.admission.ok === true && advice?.verdict !== 'no' && !stale && !draftPriority.over;

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold text-dark-100">
            <ClipboardCheck className="h-6 w-6 text-accent-500" />算力审批
          </h1>
          <p className="mt-1 text-dark-400">
            复核大模型意见、准入校验与资源预检，通过后才会真实创建任务。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <div role="tablist" aria-label="审批列表筛选" className="flex items-center gap-1">
            <button
              type="button"
              ref={pendingTabRef}
              role="tab"
              aria-selected={filter === 'pending'}
              tabIndex={filter === 'pending' ? 0 : -1}
              className={`rounded border px-2.5 py-1 text-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/50 ${filter === 'pending' ? 'border-accent-500 bg-accent-500/10 text-accent-300 font-medium' : 'border-dark-700 text-dark-300 hover:bg-dark-800'}`}
              onClick={() => chooseTab('pending')}
              onKeyDown={onTabKeyDown}
              data-testid="tab-pending"
            >
              待审批{counts ? `(${counts.pending})` : ''}
            </button>
            <button
              type="button"
              ref={handledTabRef}
              role="tab"
              aria-selected={filter === 'handled'}
              tabIndex={filter === 'handled' ? 0 : -1}
              className={`rounded border px-2.5 py-1 text-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/50 ${filter === 'handled' ? 'border-accent-500 bg-accent-500/10 text-accent-300 font-medium' : 'border-dark-700 text-dark-300 hover:bg-dark-800'}`}
              onClick={() => chooseTab('handled')}
              onKeyDown={onTabKeyDown}
              data-testid="tab-handled"
            >
              审批记录{counts ? `(${counts.handled})` : ''}
            </button>
          </div>
          <input
            className={`${input} w-40`}
            placeholder="搜标题/申请人/workloadId"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            data-testid="review-search"
          />
          <button type="button" className={btn} onClick={() => void load()} disabled={loading}>
            <RefreshCw className="mr-1 inline h-3 w-3" />刷新
          </button>
        </div>
      </header>

      {msg && (
        <div role="status" className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${msg.ok ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300' : 'border-amber-500/40 bg-amber-500/10 text-amber-300'}`}>
          <span>{msg.text}</span>
          {!msg.ok && (
            <button type="button" className={btn} onClick={() => void load()} disabled={loading}>
              重试
            </button>
          )}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[300px_1fr]">
        {/* 待审列表 */}
        <section className="glass max-h-[70vh] space-y-1 overflow-y-auto rounded-xl p-3">
          <h2 className="mb-2 text-xs font-semibold text-dark-300">
            {filter === 'pending' ? `待审批（${counts?.pending ?? rows.length}）` : `审批记录（${counts?.handled ?? rows.length}）`}
          </h2>
          {loading && (
            <div className="space-y-1.5" aria-label="加载中">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-12 animate-pulse rounded border border-dark-700/40 bg-dark-800/40" />
              ))}
            </div>
          )}
          {/* 空态要区分「筛选后为空」与「真的没有」—— 否则管理员会以为系统没数据 */}
          {!loading && !loadError && rows.length === 0 && (
            <div className="py-2 text-xs text-dark-500" data-testid="review-empty">
              {filter === 'pending' ? (
                <>
                  <p>当前没有待审批申请，并非没有审批记录。</p>
                  {counts && counts.handled > 0 ? (
                    <button type="button" className={`${btn} mt-1.5`} onClick={() => chooseTab('handled')}>
                      查看审批记录（{counts.handled}）
                    </button>
                  ) : (
                    <p className="mt-1 text-dark-600">还没有已处理的审批记录。</p>
                  )}
                </>
              ) : <p>还没有已处理的审批记录。</p>}
            </div>
          )}
          {!loading && loadError && (
            <div className="py-2 text-xs text-amber-300" data-testid="review-load-error">
              <p>加载失败：{loadError}（记录是否存在待确认）</p>
              <button type="button" className={`${btn} mt-1.5`} onClick={() => void load()}>重试</button>
            </div>
          )}
          {rows.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => setSelectedId(r.id)}
              className={`w-full rounded border p-2 text-left text-xs transition-colors ${
                r.id === selectedId ? 'border-accent-500/50 bg-accent-500/10' : 'border-dark-700/60 hover:bg-dark-800'
              }`}
            >
              <span className="block truncate text-dark-100">{r.title}</span>
              <span className="mt-0.5 block text-[10px] text-dark-500">
                {r.userName} · {r.orgName || '无组织'} · {r.totalCards} 卡 · <PriorityBadge level={r.priorityLevel} rules={rules} /> · {r.status === 'pending' ? '待审批'
                  : r.status === 'approved' ? '已批准'
                    : r.status === 'expired' ? '已过期'
                      : r.status === 'withdrawn' ? '已撤回'
                        : '已驳回'}
                  {r.reviewerName ? ` · 审批人 ${r.reviewerName}` : ''}
              </span>
                {r.status !== 'pending' && (
                  <span className="mt-0.5 block text-[10px] text-dark-600">
                    {fmt(r.reviewedAt)} · {r.workloadId ? `已创建 ${r.workloadId}` : (r.createError ? '创建失败' : '未创建')}
                  </span>
                )}
            </button>
          ))}
        </section>

        {/* 复核面板 */}
        <section className="glass space-y-3 rounded-xl p-4">
          {!selected && (
            <div className="py-8 text-center text-xs text-dark-500">
              {rows.length === 0
                ? '当前没有可复核的申请。'
                : '从左边选择一条申请开始复核。'}
            </div>
          )}
          {selected && (
            <>
              {selected.status !== 'pending' && (
                <div data-testid="review-history-detail" className="space-y-2 text-xs">
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h2 className="text-sm font-semibold text-dark-100">{selected.title}</h2>
                      <span className="text-[10px] text-dark-500">提交 {fmt(selected.createdAt)}</span>
                    </div>
                    <p className="mt-1 text-xs text-dark-400">
                      {selected.userName} · {selected.orgName || '无组织'} · 申请 {selected.replicas} × {selected.gpu} 卡 = {selected.totalCards} 卡 · 档位 <PriorityBadge level={selected.priorityLevel || rules?.defaultLevel || 'P1'} rules={rules} />
                    </p>
                  </div>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
                    <div><dt className="text-dark-500">结论</dt><dd>{selected.status === 'approved' ? '已批准' : selected.status === 'expired' ? '已过期' : selected.status === 'withdrawn' ? '已撤回' : '已驳回'}</dd></div>
                    <div><dt className="text-dark-500">审批时间</dt><dd>{fmt(selected.reviewedAt)}</dd></div>
                    <div><dt className="text-dark-500">审批人</dt><dd>{selected.reviewerName || '—'}</dd></div>
                    <div><dt className="text-dark-500">{selected.status === 'rejected' ? '驳回理由' : '审批意见'}</dt><dd>{selected.reviewNote || '—'}</dd></div>
                    <div><dt className="text-dark-500">创建结果</dt><dd>{selected.workloadId ? '已创建' : (selected.createError ? '创建失败' : '未创建')}</dd></div>
                    <div><dt className="text-dark-500">workloadId</dt><dd className="font-mono">{selected.workloadId || '—'}</dd></div>
                  </dl>
                  {(() => {
                    const sp = (selected.approvedSpec || {}) as Record<string, unknown>;
                    const hasPolicy = ['priorityPolicy', 'quotaGpuType', 'zone', 'capCards'].some((k) => sp[k] != null);
                    const lvl = String(sp.priorityLevel || selected.priorityLevel || rules?.defaultLevel || 'P1');
                    return (
                      <p data-testid="priority-snapshot-summary" className="text-[11px] text-dark-400">
                        {hasPolicy
                          ? <>档位快照：<PriorityBadge level={lvl} rules={rules} /> · {levelZoneLabel(lvl)}（上限 {String(sp.capCards ?? '—')} 卡）· 配额 {String(sp.quotaGpuType || '—')}（{String(sp.quotaId || '—')}）· 策略 {String(sp.priorityPolicy || '—')}</>
                          : '历史快照（旧审批未记录档位策略，不回填）'}
                      </p>
                    );
                  })()}
                  {(() => {
                    const run = adviceRuns.find((r) => r.id === referencedAdviceId) || null;
                    return (
                      <div data-testid="advice-snapshot-card" className="text-[11px] text-dark-400">
                        <span className="text-dark-500">AI 意见快照：</span>
                        {run ? (
                          <>
                            <span>引用快照 {fmt(run.at)} · 模型 {run.model || '未配置'} · 规则结论 {run.verdict}</span>
                            {run.adviceText ? (
                              <span className="block whitespace-pre-wrap text-dark-300">
                                {run.adviceText}{run.adviceTextTruncated ? '（建议文本已截断）' : ''}
                              </span>
                            ) : null}
                            {run.modelError ? <span className="block text-amber-300">{run.modelError}</span> : null}
                            <span className="block text-dark-500">AI 建议，非审批结论</span>
                          </>
                        ) : (
                          <span className="text-dark-500">未记录 AI 意见</span>
                        )}
                      </div>
                    );
                  })()}
                  {selected.createError && <p className="text-red-300">创建失败：{selected.createError}</p>}
                  <div className="border-t border-dark-700/60 pt-2">
                      <p className="mb-1 text-dark-400">审批动作流水</p>
                      {eventsLoading ? (
                        <p data-testid="review-events-loading" className="flex items-center gap-1 text-[11px] text-dark-500">
                          <Loader2 className="h-3 w-3 animate-spin" />流水加载中…
                        </p>
                      ) : eventsError ? (
                        <div data-testid="review-events-error" role="alert" className="text-[11px] text-amber-300">
                          流水加载失败：{eventsError}
                          <button type="button" className="ml-2 underline hover:text-amber-100"
                            onClick={() => setEventsRetryTick((t) => t + 1)}>重试</button>
                        </div>
                      ) : events.length === 0 ? (
                        isLegacyRequest(selected.createdAt) ? (
                          <p className="text-[11px] text-dark-500" data-testid="review-events-legacy">事件流水自 2026-12-16 起记录，此申请为历史数据；最终状态见上方</p>
                        ) : (
                          <p className="text-[11px] text-dark-500" data-testid="review-events-empty">暂无事件流水，最终状态见上方</p>
                        )
                      ) : (
                        <div>
                          <div className="mb-1.5 flex flex-wrap gap-1" data-testid="review-events-filters">
                            {EVENT_FILTERS.map((f) => (
                              <button
                                key={f.key}
                                type="button"
                                data-testid={`review-events-filter-${f.key}`}
                                aria-pressed={eventFilter === f.key}
                                onClick={() => { setEventFilter(f.key); setEventPage(1); }}
                                className={`rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
                                  eventFilter === f.key
                                    ? 'border-accent-500/50 bg-accent-500/15 text-accent-200'
                                    : 'border-dark-700 text-dark-400 hover:bg-dark-800'
                                }`}
                              >
                                {f.label}
                              </button>
                            ))}
                          </div>
                          <p className="mb-1 text-[10px] text-dark-500" data-testid="review-events-count">
                            共 {events.length} 条{eventFilter !== 'all' ? ` · 当前筛选 ${filteredEvents.length} 条` : ''}
                          </p>
                          {filteredEvents.length === 0 ? (
                            <p className="text-[11px] text-dark-500" data-testid="review-events-empty-filter">当前筛选下没有动作记录</p>
                          ) : (
                            <ul className="space-y-1" data-testid="review-events">
                              {eventPageInfo.items.map((ev) => (
                                <li key={ev.id} className="text-[11px] text-dark-300">
                                  <span className="font-mono text-dark-500">{fmt(ev.at ?? null)}</span> · {eventActionLabel(ev.action)} · {ev.actorName || '—'}
                                  {ev.note ? ` · ${ev.note}` : ''}
                                  {ev.workloadId ? ` · workloadId ${ev.workloadId}` : ''}
                                  {(ev.errorCode || ev.errorMessage) ? ` · 错误 ${[ev.errorCode, ev.errorMessage].filter(Boolean).join(' ')}` : ''}
                                </li>
                              ))}
                            </ul>
                          )}
                          {eventPageInfo.pages > 1 && (
                            <div className="mt-1.5 flex items-center gap-2 text-[10px] text-dark-500" data-testid="review-events-pager">
                              <span>第 {eventPageInfo.page}/{eventPageInfo.pages} 页</span>
                              <button type="button" className="underline disabled:opacity-40" disabled={eventPageInfo.page <= 1}
                                onClick={() => setEventPage(eventPageInfo.page - 1)}>上一页</button>
                              <button type="button" className="underline disabled:opacity-40" disabled={eventPageInfo.page >= eventPageInfo.pages}
                                onClick={() => setEventPage(eventPageInfo.page + 1)}>下一页</button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                </div>
              )}
              <div hidden={selected.status !== 'pending'}>
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-dark-100">{selected.title}</h2>
                  <span className="text-[10px] text-dark-500">提交 {fmt(selected.createdAt)}</span>
                </div>
                <p className="mt-1 text-xs text-dark-400">
                  {selected.userName} · {selected.orgName || '无组织'} · 申请 {selected.replicas} × {selected.gpu} 卡 = {selected.totalCards} 卡
                </p>
                {selected.purpose && <p className="mt-1 whitespace-pre-wrap text-xs text-dark-400">{selected.purpose}</p>}
                {rules?.applicable ? (
                  <div data-testid="priority-precheck-card" className="mt-2 rounded border border-dark-700/60 bg-dark-900/40 p-2 text-[11px] text-dark-300">
                    <p className="mb-1 text-dark-400">档位预检（只读 · 后端规则）</p>
                    <p>
                      档位 <PriorityBadge level={draftPriority.effectiveLevel} rules={rules} />
                      {` · 拟批准合计 ${draftTotalCards} 卡 / 当前档位上限 ${draftPriority.cap ?? '—'} 卡 · 将占用 ${levelZoneLabel(draftPriority.effectiveLevel)}`}
                    </p>
                    {draftTotalCards !== selected.totalCards && (
                      <p className="mt-0.5 text-amber-300" data-testid="priority-draft-changed">
                        原申请 {selected.totalCards} 卡；已按当前审批 draft 重算为 {draftTotalCards} 卡。
                      </p>
                    )}
                    {draftPriority.over && (
                      <p className="mt-0.5 text-red-300" role="alert" data-testid="priority-draft-over-limit">
                        拟批准 {draftTotalCards} 卡超过当前档位上限 {draftPriority.cap} 卡，请调整规格后再审批/创建。
                      </p>
                    )}
                    {rules.zone && (
                      <p className="mt-0.5 text-dark-500">
                        {`配额 ${rules.zone.quotaTotal} 卡 = P0 预留 ${rules.zone.p0Cards} + 常规 ${rules.zone.normalPoolCards} + DSW ${rules.zone.dswCards}；P0 超预留可用常规池余量（最高 ${rules.singleCap?.P0 ?? 88} 卡），P1/P2 仅用常规池（${rules.singleCap?.P1 ?? rules.zone.normalPoolCards} 卡）不借 P0 预留。`}
                      </p>
                    )}
                    <p className="mt-0.5 text-dark-500">审批通过时仍会按实时占用复核（fail-closed）；不抢占、不插队。</p>
                  </div>
                ) : null}
              <div data-testid="advice-snapshot-card" className="mt-2 rounded border border-sky-500/30 bg-sky-500/5 p-2 text-[11px] text-dark-300">
                      <p className="mb-1 text-sky-300">AI 意见快照（AI 建议，非审批结论）</p>
                      {stale ? (
                        <p className="text-amber-300">规格已修改，旧 AI 意见已失效；请重新运行 AI 复核。</p>
                      ) : (() => {
                        const run = adviceRuns[0] || null;
                        if (!run) return <p className="text-dark-500">尚未运行 AI 复核</p>;
                        return (
                          <>
                            <p className="text-dark-400">{fmt(run.at)} · 模型 {run.model || '未配置'} · 规则结论 {run.verdict}</p>
                            {run.reason ? <p className="mt-0.5 text-dark-400">规则理由：{run.reason}</p> : null}
                            {run.adviceText ? (
                              <p className="mt-0.5 whitespace-pre-wrap text-dark-300">
                                {run.adviceText}{run.adviceTextTruncated ? '（建议文本已截断）' : ''}
                              </p>
                            ) : null}
                            {run.modelError ? <p className="mt-0.5 text-amber-300">{run.modelError}</p> : null}
                          </>
                        );
                      })()}
                    </div>
                    </div>

              {/* 改规格 */}
              <div className="rounded border border-dark-700/60 p-2">
                <p className="mb-2 text-[11px] text-dark-400">
                  规格（改任意字段都会作废下面三块结论，必须重新预检）
                </p>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
                  {([['replicas', 'Worker 数'], ['gpu', '每 Worker 卡数'], ['cpu', 'CPU 核'], ['memory', '内存 GiB'], ['hours', '时长(小时)']] as const).map(([k, label]) => (
                    <label key={k} className="text-[10px] text-dark-500">{label}
                      <input className={input} value={draft?.[k] ?? ''} onChange={(e) => patchDraft({ [k]: e.target.value })} />
                    </label>
                  ))}
                  <label className="text-[10px] text-dark-500">输出路径
                    <input className={input} value={draft?.outputPath ?? ''} placeholder="/mnt/data/…" onChange={(e) => patchDraft({ outputPath: e.target.value })} />
                  </label>
                  <label className="text-[10px] text-dark-500 sm:col-span-2">镜像
                    <input className={input} value={draft?.image ?? ''} placeholder="registry/xxx:tag"
                      onChange={(e) => patchDraft({ image: e.target.value })} />
                  </label>
                  <label className="text-[10px] text-dark-500 sm:col-span-2">启动命令
                    <input className={input} value={draft?.command ?? ''} placeholder="python train.py"
                      onChange={(e) => patchDraft({ command: e.target.value })} />
                  </label>
                  <label className="text-[10px] text-dark-500">输入子路径
                    <input className={input} value={draft?.inputPath ?? ''} placeholder="datasets/coco"
                      onChange={(e) => patchDraft({ inputPath: e.target.value })} />
                  </label>
                {/*
                  v3：最终规格里的「跑什么」—— 镜像/模板、启动命令、挂载、输入路径。
                  这些不在这里改（改它们等于换一个任务），但审批人必须看到，
                  否则批的是「8 卡跑某个东西」，而具体跑什么完全不知道。
                */}
                <dl className="mt-2 space-y-1 rounded-lg border border-dark-700/60 px-3 py-2 text-[11px]">
                  <div className="flex gap-2">
                    <dt className="w-20 shrink-0 text-dark-500">镜像</dt>
                    <dd className="text-dark-200 break-all">{selected.image || '—'}{selected.templateId ? `（模板 ${selected.templateId}）` : ''}</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="w-20 shrink-0 text-dark-500">启动命令</dt>
                    <dd className="text-dark-200 break-all"><code>{selected.command || '—'}</code></dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="w-20 shrink-0 text-dark-500">挂载</dt>
                    <dd className="text-dark-200 break-all">
                      {(selected.mountIds && selected.mountIds.length)
                        ? selected.mountIds.join('、')
                        : '—'}
                      {selected.inputPath ? ` · 输入 ${selected.inputPath}` : ''}
                    </dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="w-20 shrink-0 text-dark-500">规格版本</dt>
                    <dd className="text-dark-200">v{selected.specVersion ?? 0}</dd>
                  </div>
                </dl>

                {/*
                  提交态与 PAI 状态**分开显示**。
                  合在一起会让人以为「已批准」等于「已创建」，
                  而实际上批准之后还可能提交失败/待对账。
                */}
                {selected.status === 'approved' && (
                  <p className="mt-1 text-[11px] text-dark-400">
                    本地提交态：
                    {selected.workloadId
                      ? <span className="text-emerald-300">已提交（{selected.workloadId}）</span>
                      : selected.createError
                        ? <span className="text-red-300">失败 · {selected.createError}</span>
                        : <span className="text-amber-300">未提交</span>}
                  </p>
                )}
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <button type="button" className={btn} disabled={busy !== ''} onClick={() => void runPrecheck()}>
                    {busy === 'precheck' ? '预检中…' : stale ? '重新预检' : '跑预检'}
                  </button>
                  {stale && <span className="text-[10px] text-amber-300">规格已改，结论作废</span>}
                </div>
              </div>

              {/*
                stale 视觉反馈（P2.2 第 3 项）：
                改规格后三块结论整块变灰 + 顶部一条醒目提示。
                原来只有一行小字「规格已改，结论作废」，很容易被忽略 ——
                而这三块结论是批准的依据，用错结论比看不到结论更危险。
              */}
              {stale && (advice || precheck) && (
                <p className="rounded border border-amber-500/50 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-300">
                  ⚠ 规格已修改，下面三块结论是基于**旧规格**的，已失效。请点「重新预检」。
                </p>
              )}

              {/* ① 大模型意见 */}
              <div className={`rounded border p-2 transition-opacity ${
                stale && advice ? 'border-dark-700/40 opacity-40' : 'border-sky-500/30 bg-sky-500/5'
              }`}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[10px] text-sky-300">① 大模型复核</span>
                  {advice && <span className={`rounded px-1.5 py-0.5 text-[10px] ${VERDICT[advice.verdict].cls}`}>{VERDICT[advice.verdict].label}</span>}
                </div>
                {!advice && <p className="mt-1 text-[11px] text-dark-500">未预检</p>}
                {advice && (
                  <>
                    <p className="mt-1 text-[11px] text-dark-300">{advice.reason}</p>
                    {advice.model && <p className="mt-1 whitespace-pre-wrap border-t border-sky-500/20 pt-1 text-[10px] text-dark-400">{advice.model}</p>}
                    {advice.modelError && <p className="mt-1 text-[10px] text-amber-300">{advice.modelError}</p>}
                  </>
                )}
              </div>

              {/* ② 准入校验 */}
              <div className={`rounded border border-dark-700/60 p-2 transition-opacity ${
                stale && advice ? 'opacity-40' : ''
              }`}>
                <span className="text-[10px] text-dark-400">② 准入校验（输出路径 / 时长）</span>
                {!advice && <p className="mt-1 text-[11px] text-dark-500">未预检</p>}
                {advice && advice.admission.ok && advice.checks.length === 0 && (
                  <p className="mt-1 text-[11px] text-emerald-300">✓ 通过</p>
                )}
                {advice && (!advice.admission.ok || advice.checks.length > 0) && (
                  <ul className="mt-1 space-y-1">
                    {advice.admission.blockers.map((b, i) => (
                      <li key={`b${i}`} className="text-[11px] text-red-300">✕ {b.reason}</li>
                    ))}
                    {advice.checks.map((c, i) => (
                      <li key={`c${i}`} className={`text-[11px] ${c.level === 'warn' ? 'text-amber-300' : 'text-dark-400'}`}>
                        {c.level === 'warn' ? '!' : '·'} {c.title}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* ③ 资源预检 */}
              <div className={`rounded border border-dark-700/60 p-2 transition-opacity ${
                stale && precheck ? 'opacity-40' : ''
              }`}>
                <span className="text-[10px] text-dark-400">③ 资源预检（实时节点余量）</span>
                {!precheck && <p className="mt-1 text-[11px] text-dark-500">未预检</p>}
                {precheck && (
                  <>
                    {/* 要求 ①：unknown 绝不能显示成绿勾 —— 那是「没核全」，不是「能放下」 */}
                    <p className={`mt-1 text-[11px] ${
                      precheck.plan.status === 'candidate' ? 'text-emerald-300'
                        : precheck.plan.status === 'wait' ? 'text-amber-300' : 'text-amber-300'
                    }`}>
                      {precheck.plan.status === 'candidate' ? '账面可安排'
                        : precheck.plan.status === 'wait' ? '需要排队'
                          : '无法预检，请刷新'}
                      ：{precheck.plan.reason}
                    </p>
                    {precheck.plan.placements.length > 0 && (
                      <p className="mt-1 break-all text-[10px] text-dark-500">
                        预计落点：{precheck.plan.placements.join('、')}
                      </p>
                    )}
                    {/* 要求 ②：采样时间必须可见，否则会被当成实时数 */}
                    {precheck.sampledAt && (
                      <p className="mt-1 text-[10px] text-dark-600">
                        采样于 {new Date(precheck.sampledAt).toLocaleString()}（即时快照，不缓存；改规格后请重新预检）
                      </p>
                    )}
                    {/* protectedId 为空 = 未设高速通道，结论没排除任何节点 */}
                    {!precheck.reserveNode && (
                      <p className="mt-0.5 text-[10px] text-dark-600">
                        当前未设高速通道（本结论未排除任何节点）
                      </p>
                    )}
                    {precheck.reserveNode && (
                      <p className="mt-0.5 break-all text-[10px] text-dark-600">
                        已排除高速通道保留节点：{precheck.reserveNode}
                      </p>
                    )}
                  </>
                )}
              </div>

              {/* 过期提示：拍单时就要看到，不能等点了才知道 */}
              {(selected.status === 'expired' || selected.expired) && (
                <p className="rounded border border-dark-600 bg-dark-800/60 px-2 py-1.5 text-[11px] text-dark-300">
                  {selected.status === 'expired'
                    ? '这条审批已超过 24 小时有效期，已作废。需要资源请让申请人重新提交。'
                    : '这条审批已超过 24 小时有效期（时间上超期，尚未标记作废）。创建任务会被拒绝。'}
                </p>
              )}

              {/* 操作 */}
              <div className="space-y-2 border-t border-dark-800 pt-3">
                <input
                  className={input}
                  aria-label="审批意见"
                  placeholder="审批意见（驳回时必填，会回传给申请人）"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="reject-template-btn"
                    className={btn}
                    disabled={selected.status !== 'pending'}
                    onClick={() => setNote('卡数/档位请改选常规池后重提（或调整卡数到所选档位上限以内）。')}
                  >填入退回理由模板</button>
                  <button
                    type="button"
                    disabled={busy !== '' || !canApprove || selected.status !== 'pending'}
                    onClick={() => void approve()}
                    className={`${btn} border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10`}
                  >
                    <Check className="mr-1 inline h-3 w-3" />
                    {busy === 'approve' ? '创建中…' : '通过并创建'}
                  </button>
                  <button
                    type="button"
                    disabled={busy !== '' || selected.status !== 'pending'}
                    onClick={() => void reject()}
                    className={`${btn} border-red-500/40 text-red-300 hover:bg-red-500/10`}
                  >
                    <X className="mr-1 inline h-3 w-3" />驳回
                  </button>
                  {!canApprove && selected.status === 'pending' && (
                    <span className="flex items-center gap-1 text-[10px] text-amber-300">
                      <AlertTriangle className="h-3 w-3" />
                      {stale ? '规格已改，需先重新预检' : '准入未通过或结论为 no，不能批准'}
                    </span>
                  )}
                </div>

                {selected.workloadId && (
                  <p className="text-[11px] text-emerald-300">
                    已创建任务：<code className="text-dark-200">{selected.workloadId}</code>
                  </p>
                )}
                {selected.createError && (
                  <p className="text-[11px] text-red-300">上次创建失败（状态已回滚）：{selected.createError}</p>
                )}
              </div>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
