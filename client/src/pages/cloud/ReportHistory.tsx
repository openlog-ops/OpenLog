/**
 * 日报历史：真实服务端分页/搜索/排序/类型筛选（#419/#420）。
 * 默认 day DESC → updated_at DESC；每页 10/20/50，默认 10。服务端 limit/offset/sort/order/q/kind，
 * 支持 Abort + 序号丢弃旧响应、错误保留旧列表、URL 前缀 r_ 状态。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../api/client';
import MarkdownBody from '../../components/MarkdownBody';
import {
  type TableQueryConfig, useTableQuery, TableToolbar, TablePager,
} from './tableQuery';

interface ReportItem { id:string; kind:string; day:string; title?:string; markdown:string; created_at?:number; updated_at?:number; }
interface ListResp { ok:boolean; items?:ReportItem[]; total?:number; matched?:number; error?:string; }
const KIND_LABEL: Record<string,string> = { pai:'PAI 日报', dsw:'开发机日报' };
const REPORT_QUERY: TableQueryConfig = {
  prefix:'r', sortKeys:['day'],
  filters:[{ key:'kind', label:'类型', default:'all', options:[{value:'all',label:'全部类型'},{value:'pai',label:'PAI 日报'},{value:'dsw',label:'开发机日报'},{value:'dlc',label:'DLC 训练日报'}] }],
};
const REPORT_COLUMNS = [{ key:'day', label:'日期', sortable:true, type:'date' as const }];

export default function ReportHistory({ pending = false, quotaId }: { pending?: boolean; quotaId?: string } = {}) {
  const reportQuery = useTableQuery(REPORT_QUERY);
  const state = reportQuery.state;
  const update = reportQuery.update;
  const [items, setItems] = useState<ReportItem[]>([]);
  const [total, setTotal] = useState(0);
  const [matched, setMatched] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [serverMeta, setServerMeta] = useState<{ page?:number; pageSize?:number } | null>(null);
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const prevQuotaRef = useRef(quotaId);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const ac = new AbortController(); abortRef.current = ac;
    const seq = ++seqRef.current;
    setLoading(true); setError(null);
    try {
      const q = new URLSearchParams();
      if (quotaId) q.set('quotaId', quotaId);
      if (state.filters.kind && state.filters.kind !== 'all') q.set('kind', state.filters.kind);
      if (state.q.trim()) q.set('q', state.q.trim());
      q.set('sort', 'day');
      q.set('order', state.sortKey === 'day' && state.sortDir === 'asc' ? 'asc' : 'desc');
      q.set('limit', String(state.pageSize));
      q.set('offset', String((state.page - 1) * state.pageSize));
      const r = await apiFetch<ListResp>(`/api/cloud/aliyun/reports?${q.toString()}`, { signal: ac.signal });
      if (seq !== seqRef.current) return;
      if (r?.ok === false) {
        setError(r.error || '读取失败');
        // 出错保留旧列表，不把旧数据伪造成当前成功结果
        return;
      }
      const nextItems = Array.isArray(r.items) ? r.items : [];
      const m = Number(r.matched ?? r.total) || 0;
      setItems(nextItems);
      setTotal(Number(r.total) || 0);
      setMatched(m);
      setServerMeta({ page: state.page, pageSize: state.pageSize });
      const pages = m > 0 ? Math.ceil(m / state.pageSize) : 0;
      if (pages > 0 && state.page > pages) update({ page: pages }, { replace: true });
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return;
      if (seq !== seqRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [quotaId, state, update]);

  useEffect(() => {
    if (prevQuotaRef.current === quotaId) return;
    prevQuotaRef.current = quotaId;
    setItems([]); setTotal(0); setMatched(0); setError(null); setOpenId(null);
    update({ page:1, q:'', filters:{ kind:'all' }, sortKey:null, sortDir:'default' }, { replace:true });
  }, [quotaId, update]);
  useEffect(() => { if (!pending) void load(); return () => abortRef.current?.abort(); }, [load, pending]);

  const pages = matched > 0 ? Math.ceil(matched / state.pageSize) : 0;
  const page = pages > 0 ? Math.min(Math.max(1, state.page), pages) : 1;
  const start = pages > 0 ? (page - 1) * state.pageSize : 0;
  const end = start + (items.length || 0);
  const sortSelectValue = state.sortKey === 'day' ? `day:${state.sortDir === 'asc' ? 'asc' : 'desc'}` : 'default';

  return (
    <section className="glass rounded-xl p-5 min-h-[280px]" data-testid="report-history">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-dark-200">日报历史</h2>
          <span className="text-[10px] text-dark-500">每日 9:00 与手动生成都会落库（同日覆盖） · 服务端分页</span>
        </div>
        <span className="text-[10px] text-dark-600">默认 day DESC → updated_at DESC；每页 10/20/50</span>
      </div>
      <TableToolbar prefix="r" testPrefix="reports" state={state} update={update} searchPlaceholder="搜索标题 / 日期（服务端）" filters={REPORT_QUERY.filters} sortOptions={REPORT_COLUMNS} defaultSortLabel="日期 day DESC → updated_at DESC（默认）" loading={loading} onRefresh={() => void load()} />
      {error && (
        <div role="alert" className="mb-2 flex items-center gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-300">
          <span>读取失败：{error}</span>
          <button type="button" onClick={() => void load()} className="rounded border border-amber-500/40 px-2 py-0.5 text-[10px]">重试</button>
        </div>
      )}
      {!error && !loading && items.length === 0 && (
        <p className="text-[11px] text-dark-500" data-testid="report-history-empty">
          {state.q || state.filters.kind !== 'all' ? '没有匹配的日报；可清除筛选后重试。' : '还没有日报记录 —— 每天 9:00 定时或点「生成日报」后会出现在这里'}
        </p>
      )}
      {items.length > 0 && (
        <div className="space-y-1.5 max-h-[360px] overflow-y-auto pr-1" data-testid="report-history-list">
          {items.map((r) => {
            const open = openId === r.id;
            return (
              <div key={r.id} className="rounded border border-dark-700/60">
                <button type="button" onClick={() => setOpenId(open ? null : r.id)} className="w-full flex items-center gap-2 px-3 py-1.5 text-left hover:bg-dark-800/60" data-testid="report-history-item">
                  <span className="px-1.5 py-0.5 rounded text-[10px] bg-dark-700 text-dark-300">{KIND_LABEL[r.kind] || r.kind}</span>
                  <span className="report-day text-[11px] font-mono text-dark-200">{r.day}</span>
                  <span className="text-[11px] text-dark-400 truncate flex-1">{r.title || ''}</span>
                  <span className="text-[10px] text-dark-600">{open ? '收起' : '展开'}</span>
                </button>
                {open && (<div className="border-t border-dark-700/60 px-3 py-2 max-h-96 overflow-y-auto" data-testid="report-history-body"><MarkdownBody text={r.markdown || ''} /></div>)}
              </div>
            );
          })}
        </div>
      )}
      <TablePager prefix="reports" state={state} update={update} loading={loading} matched={matched} total={total} pages={pages} page={page} start={start} end={end} title="日报历史" extraInfo={serverMeta && (state.q || state.filters.kind !== 'all') ? '服务端搜索/筛选已生效' : undefined} />
      <select data-testid="report-sort" value={sortSelectValue} onChange={(e) => {
        const val = e.target.value;
        if (val === 'day:asc') update({ sortKey:'day', sortDir:'asc', page:1 });
        else if (val === 'day:desc') update({ sortKey:'day', sortDir:'desc', page:1 });
        else update({ sortKey:null, sortDir:'default', page:1 });
      }} className="sr-only" aria-hidden="true" tabIndex={-1} />
    </section>
  );
}
