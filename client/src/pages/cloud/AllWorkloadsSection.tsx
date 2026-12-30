/**
 * 工作负载列表（两块，分开显示不合并）：
 *  1) 活跃工作负载（Running + 排队）—— 前端分页/排序/筛选（有界快照）
 *  2) 最近作业（含已结束）—— 服务端分页/排序/状态筛选（由 Cloud 传入 query state）
 */
import { useState } from 'react';
import {
  type TableColumn, type TableQueryConfig, type TableQueryState,
  useClientTable, cycleSort, TableToolbar, SortTh, TablePager,
} from './tableQuery';

export interface WorkloadRow {
  id: string; name: string; type: string; status: string; gpuCards: number;
  queuePosition?: number | null; user?: string; quotaId?: string; synthetic?: boolean;
  inferred?: { objective?: string | null; tuning?: string | null; framework?: string | null } | null;
  mfuStatus?: 'has' | 'missing' | 'multi' | null; mfuRef?: number | null;
}
export interface RecentJobRow {
  id: string; name: string; status: string; gpuCards: number;
  createdAt?: string | null; startedAt?: string | null; finishedAt?: string | null; effectiveAt?: string | null;
  synthetic?: boolean; inferred?: { objective?: string | null; tuning?: string | null; framework?: string | null } | null;
  mfuStatus?: 'has' | 'missing' | 'multi' | null; mfuRef?: number | null;
}
export interface RecentQueryMeta {
  pageNumber?: number; pageSize?: number; totalCount?: number | null; matchedCount?: number;
  hasMore?: boolean; complete?: boolean; fetchedCount?: number;
  scope?: string; showOwn?: boolean;
}

const WORKLOAD_STATUS_RANK: Record<string, number> = { Running:0, Queuing:1, Queued:1, Creating:2, EnvPreparing:2, Pending:2, Succeeded:3, Failed:4, Stopped:5, Canceled:6 };
const RECENT_STATUS_RANK: Record<string, number> = { Succeeded:0, Failed:1, Stopped:2, Canceled:3, Running:4, Queuing:5, Queued:5 };
const W_QUERY: TableQueryConfig = {
  prefix:'w', sortKeys:['name','type','status','gpuCards','user'],
  filters:[
    { key:'type', label:'类型', default:'all', options:[{value:'all',label:'全部类型'},{value:'dlc',label:'DLC'},{value:'dsw',label:'DSW'}] },
    { key:'status', label:'状态', default:'all', options:[{value:'all',label:'全部状态'},{value:'Running',label:'Running'},{value:'Queuing',label:'Queuing'},{value:'Pending',label:'Pending'},{value:'Creating',label:'Creating'}] },
  ],
};
const J_QUERY: TableQueryConfig = {
  prefix:'j', sortKeys:['time','name','status','gpuCards'],
  filters:[{ key:'status', label:'状态', default:'all', options:[
    {value:'all',label:'全部状态'},{value:'Succeeded',label:'Succeeded'},{value:'Failed',label:'Failed'},{value:'Stopped',label:'Stopped'},{value:'Canceled',label:'Canceled'},{value:'Running',label:'Running'},{value:'Queuing',label:'Queuing'},{value:'Pending',label:'Pending'},
  ] }],
};
const W_COLUMNS: TableColumn<WorkloadRow>[] = [
  { key:'name', label:'工作负载', sortable:true, type:'string' },
  { key:'type', label:'类型', sortable:true, type:'string' },
  { key:'status', label:'状态', sortable:true, type:'number', sortValue:(r) => WORKLOAD_STATUS_RANK[r.status] ?? 99 },
  { key:'gpuCards', label:'申请卡', sortable:true, type:'number' },
  { key:'user', label:'用户', sortable:true, type:'string' },
];
const J_COLUMNS: TableColumn<RecentJobRow>[] = [
  { key:'name', label:'作业', sortable:true, type:'string' },
  { key:'status', label:'状态', sortable:true, type:'number', sortValue:(r) => RECENT_STATUS_RANK[r.status] ?? 99 },
  { key:'gpuCards', label:'卡数', sortable:true, type:'number' },
  { key:'time', label:'结束/创建时间', sortable:true, type:'date', sortValue:(r) => r.effectiveAt || r.finishedAt || r.startedAt || r.createdAt || null },
];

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
  workloadsComplete, recentControls,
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
  workloadsComplete?: boolean | null;
  recentControls?: { state: TableQueryState; update: (patch: Partial<TableQueryState>, opts?: { replace?: boolean }) => void; meta: RecentQueryMeta | null };
}) {
  const [manualId, setManualId] = useState('');
  const workloadTable = useClientTable(rows || [], W_QUERY, {
    columns: W_COLUMNS, idOf: (r) => r.id, searchFields: [(r) => r.name, (r) => r.id, (r) => r.user || ''],
    defaultComparator: (a, b) => {
      const ra = a.status === 'Running' ? 0 : (a.status === 'Queuing' || a.status === 'Queued') ? 1 : 2;
      const rb = b.status === 'Running' ? 0 : (b.status === 'Queuing' || b.status === 'Queued') ? 1 : 2;
      if (ra !== rb) return ra - rb;
      if (ra === 1) { const qa = a.queuePosition ?? Number.MAX_SAFE_INTEGER, qb = b.queuePosition ?? Number.MAX_SAFE_INTEGER; if (qa !== qb) return qa - qb; }
      return a.id.localeCompare(b.id);
    },
    filterFns: {
      type: (r, v) => v === 'all' || r.type === v,
      status: (r, v) => v === 'all' || r.status === v,
    },
  });
  const wState = workloadTable.state, wUpdate = workloadTable.update, wv = workloadTable.view;

  // server recent controls (from Cloud); fallback keeps direct-component consumers intact
  const jState = recentControls?.state;
  const jUpdate = recentControls?.update;
  const jMeta = recentControls?.meta || null;
  const jMatched = jMeta?.matchedCount ?? recentJobs?.length ?? 0;
  const jTotal = jMeta?.totalCount ?? recentTotalCount ?? jMatched;
  const jPages = jMatched > 0 ? Math.ceil(jMatched / ((jState?.pageSize) || 20)) : 0;
  const jPage = jMeta?.pageNumber ?? jState?.page ?? 1;
  const jStart = jMatched > 0 ? (jPage - 1) * ((jState?.pageSize) || 20) : 0;
  const jEnd = jStart + (recentJobs?.length || 0);
  const jHasFilters = Boolean(jState?.q?.trim()) || Boolean(jState?.filters?.status && jState.filters.status !== 'all');
  const jIncomplete = jMeta?.complete === false;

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
        </div>
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <input data-testid="job-id-input" value={manualId} onChange={(e) => setManualId(e.target.value)} placeholder="按任务 ID 打开详情（含已结束的 DLC）" className="w-72 rounded border border-dark-700 bg-dark-800 px-2 py-1 text-[11px] font-mono text-dark-200 outline-none focus:border-sky-500/40" />
          <button type="button" data-testid="job-id-open" onClick={() => { const id = manualId.trim(); if (id) onOpenJob(id); }} className="text-[11px] px-2.5 py-1 rounded border border-dark-700 text-dark-400 hover:text-sky-300 hover:border-sky-500/40">打开详情</button>
        </div>
        {workloadsComplete === false && (
          <p role="status" data-testid="workloads-incomplete" className="mb-2 text-[11px] text-amber-300">工作负载快照未读全（complete=false，仅加载 {rows?.length ?? 0} 条 / 上限 1000）；不冒充全局，排序/筛选仅覆盖已加载项。</p>
        )}
        {error && <p role="alert" className="text-[11px] text-amber-300/80">读取失败：{error}</p>}
        {!error && loading && rows == null && <p className="text-[11px] text-dark-500">读取中…</p>}
        {!error && rows && rows.length === 0 && <p className="text-[11px] text-dark-500">当前配额没有活跃工作负载。</p>}
        {rows && rows.length > 0 && (
          <>
            <TableToolbar prefix="w" testPrefix="workloads" state={wState} update={wUpdate} searchPlaceholder="搜索工作负载 / ID / 用户" filters={W_QUERY.filters} sortOptions={W_COLUMNS.filter((c) => c.sortable).map((c) => ({ key: c.key, label: c.label }))} defaultSortLabel="Running 优先 → Queuing queuePosition ASC → 其他 → ID ASC" loading={loading} onRefresh={onRefresh} />
            <div className="max-h-64 overflow-auto" data-testid="workloads-table-scroll">
              <table className="w-full text-xs" aria-label="活跃工作负载">
                <caption className="sr-only">活跃工作负载</caption>
                <thead className="sticky top-0 z-10 bg-dark-900/95 backdrop-blur">
                  <tr className="text-dark-500 border-b border-dark-700/60">
                    {W_COLUMNS.map((c) => (
                      <SortTh key={c.key} prefix="workloads" label={c.label} sortKey={c.sortable ? c.key : undefined} state={wState} onSort={(k) => wUpdate({ ...cycleSort(wState, k), page: 1 })} num={c.key === 'gpuCards'} className="sticky top-0 z-10 bg-dark-900/95 backdrop-blur" />
                    ))}
                    <th scope="col" className="sticky top-0 z-10 bg-dark-900/95 backdrop-blur text-right py-1.5 font-normal">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {wv.rows.length === 0 ? (
                    <tr><td colSpan={6} className="py-4 text-center text-[11px] text-dark-500">没有匹配的数据<button type="button" className="ml-2 text-sky-300 underline" onClick={() => wUpdate({ q: '', filters: { type: 'all', status: 'all' }, page: 1 })}>清除筛选</button></td></tr>
                  ) : wv.rows.map((w) => (
                    <tr key={w.id} data-testid={`all-workload-${w.id}`} className="border-b border-dark-800/60 last:border-0">
                      <td className="py-1.5 pr-3 text-dark-300 truncate max-w-[260px]" title={w.id}>
                        {w.name || w.id}<ModeChip inferred={w.inferred} /><MfuStatusDot status={w.mfuStatus} mfuRef={w.mfuRef} />
                        {w.synthetic && <span data-testid={`all-workload-synthetic-${w.id}`} className="ml-1 px-1 py-0.5 rounded text-[9px] bg-sky-500/15 text-sky-300 align-middle">合成基准</span>}
                      </td>
                      <td className="py-1.5 pr-3"><span className={`px-1.5 py-0.5 rounded text-[10px] ${w.type === 'dlc' ? 'bg-purple-500/20 text-purple-300' : 'bg-sky-500/20 text-sky-300'}`}>{(w.type || 'workload').toUpperCase()}</span></td>
                      <td className="py-1.5 pr-3 text-dark-400">{w.status || '—'}{w.queuePosition != null ? ` · 队列 #${w.queuePosition}` : ''}</td>
                      <td className="py-1.5 pr-3 text-right font-mono text-dark-300">{w.gpuCards ?? 0}</td>
                      <td className="py-1.5 pr-3 text-dark-400 truncate max-w-[140px]" title={w.user || ''}>{w.user || '—'}</td>
                      <td className="py-1.5 text-right whitespace-nowrap">
                        <button data-testid={`all-workload-detail-${w.id}`} onClick={() => (w.type === 'dsw' ? onOpenDsw(w.id) : onOpenJob(w.id))} title={w.type === 'dsw' ? '实例详情与操作' : '训练任务详情（事件/日志/训练 MFU，不含停止）'} className="text-[10px] px-2 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-sky-300 hover:border-sky-500/40">详情</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <TablePager prefix="workloads" state={wState} update={wUpdate} matched={wv.matched} total={wv.total} pages={wv.pages} page={wv.page} start={wv.start} end={wv.end} title="活跃工作负载" />
          </>
        )}
      </section>

      <section data-testid="recent-jobs" className="glass rounded-xl p-5">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-sm font-semibold text-dark-200">最近作业（含已结束，当前工作空间{recentControls ? (jMeta?.complete === false ? ` · 已加载 ${jMeta?.fetchedCount ?? recentJobs?.length ?? 0} 条（未读全）` : jTotal != null ? ` · 共 ${jTotal}` : '') : recentTotalCount != null ? ` · 共 ${recentTotalCount}` : ''}）</h2>
            <span className="text-[10px] text-dark-600">当前工作空间（OPENLOG_PAI_JOB_WORKSPACE）的最近作业；不含其它 workspace 的（如 dlcm9）；查询使用工作空间可见范围（ShowOwn=false），如为空但预期有任务请确认 RAM/工作空间可见范围；点「详情」看事件/日志/训练 MFU</span>
          </div>
          {onRefreshRecent && <button onClick={onRefreshRecent} disabled={recentLoading} className="w-[76px] text-center text-[11px] px-2.5 py-1 rounded border border-dark-700 text-dark-400 hover:text-dark-200 disabled:opacity-50">{recentLoading ? '读取中…' : '刷新'}</button>}
        </div>
        {recentControls && (
          <TableToolbar prefix="j" testPrefix="recentJobs" state={recentControls.state} update={recentControls.update} searchPlaceholder="搜索作业名 / ID（服务端）" filters={J_QUERY.filters} sortOptions={J_COLUMNS.filter((c) => c.sortable).map((c) => ({ key: c.key, label: c.label }))} defaultSortLabel="有效时间（finishedAt || startedAt || createdAt）DESC，同时间 ID 次级" loading={recentLoading} onRefresh={onRefreshRecent} />
        )}
        {jMeta?.complete === false && recentControls && <p role="status" className="mb-2 text-[11px] text-amber-300" data-testid="recent-jobs-incomplete">最近作业快照未读全（complete=false）；仅基于已加载 {jMeta?.fetchedCount ?? recentJobs?.length ?? 0} 条过滤/排序，不冒充全局。</p>}
        {recentError && <p role="alert" className="text-[11px] text-amber-300/80">读取失败：{recentError}</p>}
        {!recentError && recentLoading && recentJobs == null && <p className="text-[11px] text-dark-500">读取中…</p>}
        {!recentError && recentJobs && recentJobs.length === 0 && !recentControls && <p className="text-[11px] text-dark-500">当前工作空间没有最近作业。</p>}
        {recentJobs && recentJobs.length > 0 && !recentControls && (
          <div className="max-h-64 overflow-auto">
            <table className="w-full text-xs"><thead><tr className="text-dark-500 border-b border-dark-700/60"><th className="text-left py-1.5 pr-3 font-normal">作业</th><th className="text-left py-1.5 pr-3 font-normal">状态</th><th className="text-right py-1.5 pr-3 font-normal">卡数</th><th className="text-left py-1.5 pr-3 font-normal">结束/创建时间</th><th className="text-right py-1.5 font-normal">操作</th></tr></thead><tbody>
              {recentJobs.map((j) => (
                <tr key={j.id} data-testid={`recent-job-${j.id}`} className="border-b border-dark-800/60 last:border-0">
                  <td className="py-1.5 pr-3 text-dark-300 max-w-[300px]"><span className="truncate block" title={j.name || j.id}>{j.name || j.id}<ModeChip inferred={j.inferred} /><MfuStatusDot status={j.mfuStatus} mfuRef={j.mfuRef} />{j.synthetic && <span data-testid={`recent-job-synthetic-${j.id}`} className="ml-1 px-1 py-0.5 rounded text-[9px] bg-sky-500/15 text-sky-300 align-middle" title="合成基准（非真实训练）">合成基准</span>}</span><span className="block text-[10px] text-dark-600 font-mono">{j.id}</span></td>
                  <td className="py-1.5 pr-3 text-dark-400">{j.status || '—'}</td><td className="py-1.5 pr-3 text-right font-mono text-dark-300">{j.gpuCards ?? 0}</td><td className="py-1.5 pr-3 text-dark-500 whitespace-nowrap">{fmtTime(j.finishedAt || j.createdAt)}</td>
                  <td className="py-1.5 text-right whitespace-nowrap"><button data-testid={`recent-job-detail-${j.id}`} onClick={() => onOpenJob(j.id)} title="训练任务详情（事件/日志/训练 MFU，不含停止）" className="text-[10px] px-2 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-sky-300 hover:border-sky-500/40">详情</button></td>
                </tr>
              ))}
            </tbody></table>
          </div>
        )}
        {recentJobs && recentControls && jState && jUpdate && (
          <>
            <div className="max-h-64 overflow-auto" data-testid="recent-table-scroll">
              <table className="w-full text-xs" aria-label="最近作业">
                <caption className="sr-only">最近作业</caption>
                <thead className="sticky top-0 z-10 bg-dark-900/95 backdrop-blur"><tr className="text-dark-500 border-b border-dark-700/60">
                  {J_COLUMNS.map((c) => <SortTh key={c.key} prefix="recentJobs" label={c.label} sortKey={c.key} state={jState} onSort={(k) => jUpdate({ ...cycleSort(jState, k), page: 1 })} num={c.key === 'gpuCards'} className="sticky top-0 z-10 bg-dark-900/95 backdrop-blur" />)}
                  <th scope="col" className="sticky top-0 z-10 bg-dark-900/95 backdrop-blur text-right py-1.5 font-normal">操作</th>
                </tr></thead>
                <tbody>
                  {recentJobs.length === 0 ? (
                    jIncomplete && !jHasFilters
                      ? <tr><td colSpan={5} className="py-4 text-center text-[11px] text-amber-300">当前身份可能不可见/未读全，无法确认是否存在最近作业；请确认 RAM/工作空间可见范围后刷新。</td></tr>
                      : <tr><td colSpan={5} className="py-4 text-center text-[11px] text-dark-500">{jHasFilters ? '没有匹配的数据' : '当前工作空间可见范围内没有最近作业'}<button type="button" className="ml-2 text-sky-300 underline" onClick={() => jUpdate({ q: '', filters: { status: 'all' }, page: 1 })}>清除筛选</button></td></tr>
                  ) : recentJobs.map((j) => (
                    <tr key={j.id} data-testid={`recent-job-${j.id}`} className="border-b border-dark-800/60 last:border-0">
                      <td className="py-1.5 pr-3 text-dark-300 max-w-[300px]"><span className="truncate block" title={j.name || j.id}>{j.name || j.id}<ModeChip inferred={j.inferred} /><MfuStatusDot status={j.mfuStatus} mfuRef={j.mfuRef} />{j.synthetic && <span data-testid={`recent-job-synthetic-${j.id}`} className="ml-1 px-1 py-0.5 rounded text-[9px] bg-sky-500/15 text-sky-300 align-middle" title="合成基准（非真实训练）">合成基准</span>}</span><span className="block text-[10px] text-dark-600 font-mono">{j.id}</span></td>
                      <td className="py-1.5 pr-3 text-dark-400">{j.status || '—'}</td><td className="py-1.5 pr-3 text-right font-mono text-dark-300">{j.gpuCards ?? 0}</td><td className="py-1.5 pr-3 text-dark-500 whitespace-nowrap">{fmtTime(j.effectiveAt || j.finishedAt || j.startedAt || j.createdAt)}</td>
                      <td className="py-1.5 text-right whitespace-nowrap"><button data-testid={`recent-job-detail-${j.id}`} onClick={() => onOpenJob(j.id)} title="训练任务详情（事件/日志/训练 MFU，不含停止）" className="text-[10px] px-2 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-sky-300 hover:border-sky-500/40">详情</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {(
              <TablePager prefix="recentJobs" state={jState} update={jUpdate} loading={recentLoading} matched={jMatched} total={jTotal} pages={jPages} page={jPage} start={jStart} end={jEnd} title="最近作业" extraInfo={recentControls?.meta ? `complete=${recentControls.meta.complete !== false}` : undefined} />
            )}
          </>
        )}
      </section>
    </>
  );
}
