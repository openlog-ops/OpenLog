import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
export { compareValues as compareTableValues };

export const PAGE_SIZES = [10, 20, 50] as const;
export type TableSortDir = 'asc' | 'desc' | 'default';
export interface TableQueryState {
  page: number;
  pageSize: number;
  sortKey: string | null;
  sortDir: TableSortDir;
  q: string;
  filters: Record<string, string>;
}
export interface FilterOption { value: string; label: string; }
export interface TableFilterConfig {
  key: string; label: string; default: string; options: FilterOption[];
}
export interface TableQueryConfig {
  prefix: string;
  defaultPageSize?: number;
  sortKeys: string[];
  filters: TableFilterConfig[];
}
export interface TableColumn<T> {
  key: string;
  label: string;
  sortable?: boolean;
  type?: 'string' | 'number' | 'date' | 'enum';
  sortValue?: (row: T) => unknown;
}
export interface ClientTableView<T> {
  rows: T[];
  total: number;
  matched: number;
  pages: number;
  page: number;
  start: number;
  end: number;
}

const PREFIXES = ['n', 'w', 'j', 's', 'i', 'a', 'f', 'p', 'r'];
const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });
const isNull = (v: unknown): boolean => v === null || v === undefined || v === '';

export function defaultTableState(config: TableQueryConfig): TableQueryState {
  const filters: Record<string, string> = {};
  for (const f of config.filters) filters[f.key] = f.default;
  return {
    page: 1, pageSize: config.defaultPageSize || 10, sortKey: null, sortDir: 'default', q: '', filters,
  };
}
function allowedPageSize(n: number, fallback: number) {
  return (PAGE_SIZES as readonly number[]).includes(n) ? n : fallback;
}
export function normalizeTableState(state: TableQueryState, config: TableQueryConfig): TableQueryState {
  const def = defaultTableState(config);
  const page = Number.isFinite(Number(state.page)) ? Math.max(1, Math.floor(Number(state.page))) : def.page;
  const pageSize = allowedPageSize(Number(state.pageSize), def.pageSize);
  const sortKey = state.sortKey && config.sortKeys.includes(state.sortKey) ? state.sortKey : null;
  const sortDir: TableSortDir = sortKey ? (state.sortDir === 'desc' ? 'desc' : state.sortDir === 'asc' ? 'asc' : 'default') : 'default';
  const filters: Record<string, string> = { ...def.filters };
  for (const f of config.filters) {
    const val = state.filters?.[f.key];
    if (val != null && f.options.some((o) => o.value === val)) filters[f.key] = val;
  }
  return { page, pageSize, sortKey, sortDir, q: String(state.q || ''), filters };
}
export function readTableState(config: TableQueryConfig): TableQueryState {
  if (typeof window === 'undefined') return defaultTableState(config);
  const params = new URLSearchParams(window.location.search);
  const pre = config.prefix + '_';
  const def = defaultTableState(config);
  const filters: Record<string, string> = { ...def.filters };
  for (const f of config.filters) {
    const val = params.get(pre + f.key);
    if (val != null && f.options.some((o) => o.value === val)) filters[f.key] = val;
  }
  return normalizeTableState({
    page: Number(params.get(pre + 'p')) || 1,
    pageSize: Number(params.get(pre + 'ps')) || def.pageSize,
    sortKey: params.get(pre + 'sort'), sortDir: (params.get(pre + 'o') as TableSortDir) || 'default',
    q: params.get(pre + 'q') || '', filters,
  }, config);
}
export function writeTableState(config: TableQueryConfig, state: TableQueryState, replace = false) {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.search);
  const pre = config.prefix + '_';
  for (const key of [...params.keys()]) if (key.startsWith(pre)) params.delete(key);
  const def = defaultTableState(config);
  if (state.page > 1) params.set(pre + 'p', String(state.page));
  if (state.pageSize !== def.pageSize) params.set(pre + 'ps', String(state.pageSize));
  if (state.sortKey && state.sortDir !== 'default') { params.set(pre + 'sort', state.sortKey); params.set(pre + 'o', state.sortDir); }
  if (state.q) params.set(pre + 'q', state.q);
  for (const f of config.filters) if (state.filters[f.key] !== f.default) params.set(pre + f.key, state.filters[f.key]);
  try { window.history[replace ? 'replaceState' : 'pushState']({}, '', `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}${window.location.hash}`); } catch { /* ignore */ }
}
export function clearAllTableUrlParams() {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.search);
  for (const key of [...params.keys()]) if (PREFIXES.some((p) => key.startsWith(p + '_'))) params.delete(key);
  try { window.history.replaceState({}, '', `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}${window.location.hash}`); } catch { /* ignore */ }
  window.dispatchEvent(new Event('openlog:table-reset'));
}
export function useTableQuery(config: TableQueryConfig) {
  const [state, setState] = useState<TableQueryState>(() => readTableState(config));
  const stateRef = useRef<TableQueryState>(state);
  useEffect(() => {
    const apply = (next: TableQueryState) => { stateRef.current = next; setState(next); };
    const onPop = () => apply(readTableState(config));
    const onReset = () => apply(defaultTableState(config));
    window.addEventListener('popstate', onPop);
    window.addEventListener('openlog:table-reset', onReset);
    return () => { window.removeEventListener('popstate', onPop); window.removeEventListener('openlog:table-reset', onReset); };
  }, [config]);
  const update = useCallback((patch: Partial<TableQueryState>, opts: { replace?: boolean } = {}) => {
    // Keep history writes outside React state updater: StrictMode may call updaters twice,
    // which would duplicate pushState entries and break back/forward.
    const next = normalizeTableState({ ...stateRef.current, ...patch }, config);
    stateRef.current = next;
    setState(next);
    writeTableState(config, next, !!opts.replace);
  }, [config]);
  return { state, update };
}

export function compareValues(a: unknown, b: unknown, dir: 'asc' | 'desc', type: TableColumn<unknown>['type'] = 'string') {
  const an = isNull(a), bn = isNull(b);
  if (an || bn) return an && bn ? 0 : an ? 1 : -1;
  let c: number;
  if (type === 'number') {
    const x = Number(a), y = Number(b);
    c = Number.isFinite(x) && Number.isFinite(y) ? x - y : collator.compare(String(a), String(b));
  } else if (type === 'date') {
    const x = Date.parse(String(a)), y = Date.parse(String(b));
    c = Number.isFinite(x) && Number.isFinite(y) ? x - y : collator.compare(String(a), String(b));
  } else c = collator.compare(String(a), String(b));
  return dir === 'desc' ? -c : c;
}
export function sortTableRows<T>(
  rows: T[], state: TableQueryState, columns: TableColumn<T>[], defaultComparator: (a: T, b: T) => number, idOf: (row: T) => string,
) {
  const out = rows.slice();
  if (state.sortKey && state.sortDir !== 'default') {
    const col = columns.find((c) => c.key === state.sortKey && c.sortable);
    if (col) {
      const get = col.sortValue || ((r: T) => (r as Record<string, unknown>)[col.key]);
      out.sort((a, b) => compareValues(get(a), get(b), state.sortDir as 'asc' | 'desc', col.type) || collator.compare(idOf(a), idOf(b)));
      return out;
    }
  }
  out.sort((a, b) => defaultComparator(a, b));
  return out;
}
export function clientTableView<T>(
  rows: T[], state: TableQueryState,
  opts: {
    columns: TableColumn<T>[]; defaultComparator: (a: T, b: T) => number; idOf: (r: T) => string;
    searchFields: Array<(r: T) => string | null | undefined>;
    filterFns?: Record<string, (r: T, value: string) => boolean>;
  },
): ClientTableView<T> {
  let out = rows;
  const q = state.q.trim().toLowerCase();
  if (q) out = out.filter((r) => opts.searchFields.some((get) => String(get(r) ?? '').toLowerCase().includes(q)));
  for (const [key, val] of Object.entries(state.filters)) {
    const fn = opts.filterFns?.[key];
    if (fn) out = out.filter((r) => fn(r, val));
  }
  out = sortTableRows(out, state, opts.columns, opts.defaultComparator, opts.idOf);
  const total = rows.length, matched = out.length;
  const pages = matched > 0 ? Math.ceil(matched / state.pageSize) : 0;
  const page = pages > 0 ? Math.min(Math.max(1, state.page), pages) : 1;
  const start = pages > 0 ? (page - 1) * state.pageSize : 0;
  return { rows: pages > 0 ? out.slice(start, start + state.pageSize) : [], total, matched, pages, page, start, end: start + (pages > 0 ? Math.min(state.pageSize, matched - start) : 0) };
}
export function useClientTable<T>(
  rows: T[], config: TableQueryConfig,
  opts: {
    columns: TableColumn<T>[]; defaultComparator: (a: T, b: T) => number; idOf: (r: T) => string;
    searchFields: Array<(r: T) => string | null | undefined>;
    filterFns?: Record<string, (r: T, value: string) => boolean>;
  },
) {
  const { state, update } = useTableQuery(config);
  const view = useMemo(() => clientTableView(rows, state, opts), [rows, state, opts]);
  useEffect(() => {
    if (state.page !== view.page) update({ page: view.page }, { replace: true });
  }, [state.page, view.page, update]);
  return { state, update, view };
}
export function cycleSort(state: TableQueryState, key: string) {
  if (state.sortKey !== key) return { sortKey: key, sortDir: 'asc' as TableSortDir };
  if (state.sortDir === 'asc') return { sortKey: key, sortDir: 'desc' as TableSortDir };
  return { sortKey: null, sortDir: 'default' as TableSortDir };
}
export function tableRangeInfo(matched: number, total: number, page: number, pages: number, start: number, end: number) {
  const range = matched > 0 ? `${start + 1}–${end}` : '0';
  return `匹配 ${matched} / 共 ${total} 条 · 当前 ${range} 条 · 第 ${pages > 0 ? page : 0} / ${pages} 页`;
}

/* ---------- small presentational controls ---------- */
const inputCls = 'h-10 md:h-8 rounded border border-dark-700 bg-dark-800 px-2 text-[11px] text-dark-200 outline-none focus:border-sky-500/50';
export const selectArrowStyle = {
  backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath d='M2 4l4 4 4-4' fill='none' stroke='%2394a3b8' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E")`,
  backgroundRepeat: 'no-repeat', backgroundPosition: 'right 0.55rem center', backgroundSize: '12px 12px',
} as const;
const selectCls = 'h-10 md:h-8 min-w-[96px] max-w-full shrink-0 appearance-none text-ellipsis whitespace-nowrap rounded border border-dark-700 bg-dark-800 pl-2 pr-8 text-[11px] text-dark-200 outline-none focus:border-sky-500/50';
const btnCls = 'min-h-[40px] md:min-h-[28px] rounded border border-dark-700 bg-dark-800/60 px-2 py-0.5 text-[10px] text-dark-400 hover:text-dark-100 disabled:opacity-40';

export function TableToolbar({
  prefix, state, update, searchPlaceholder, filters, sortOptions, defaultSortLabel, loading, onRefresh, testPrefix,
}: {
  prefix: string; state: TableQueryState; update: (patch: Partial<TableQueryState>, opts?: { replace?: boolean }) => void;
  searchPlaceholder: string; filters: TableFilterConfig[]; sortOptions: Array<{ key: string; label: string }>;
  defaultSortLabel?: string; loading?: boolean; onRefresh?: () => void; testPrefix?: string;
}) {
  const [search, setSearch] = useState(state.q);
  useEffect(() => { setSearch(state.q); }, [state.q]);
  useEffect(() => {
    if (search === state.q) return;
    const t = setTimeout(() => update({ q: search.trim(), page: 1 }, { replace: true }), 300);
    return () => clearTimeout(t);
  }, [search, state.q, update]);
  const sortValue = state.sortKey ? `${state.sortKey}:${state.sortDir === 'desc' ? 'desc' : 'asc'}` : 'default';
  const test = testPrefix || prefix;
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-dark-700/60 bg-dark-800/30 px-2.5 py-2" data-testid={`toolbar-${test}`}>
      <label className="flex w-full min-w-0 shrink-0 items-center gap-1.5 text-[11px] text-dark-500 sm:w-48 md:w-60">
        <span className="sr-only">搜索</span>
        <input type="search" className={`${inputCls} w-full min-w-0`} aria-label="搜索" data-testid={`search-${test}`} placeholder={searchPlaceholder} value={search} onChange={(e) => setSearch(e.target.value)} />
      </label>
      {filters.map((f) => (
        <label key={f.key} className="flex min-w-0 max-w-full shrink-0 items-center gap-1.5 text-[11px] text-dark-500">
          <span className="whitespace-nowrap">{f.label}</span>
          <select className={`${selectCls} max-w-[180px]`} style={selectArrowStyle} aria-label={`${f.label}筛选`} data-testid={`filter-${test}-${f.key}`} value={state.filters[f.key] ?? f.default} onChange={(e) => update({ filters: { ...state.filters, [f.key]: e.target.value }, page: 1 })}>
            {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </label>
      ))}
      <label className="flex min-w-0 max-w-full shrink-0 items-center gap-1.5 text-[11px] text-dark-500">
        <span className="whitespace-nowrap">排序</span>
        <select className={`${selectCls} max-w-[230px]`} style={selectArrowStyle} aria-label="排序" data-testid={`sort-${test}`} value={sortValue} onChange={(e) => {
          const v = e.target.value;
          if (v === 'default') update({ sortKey: null, sortDir: 'default', page: 1 });
          else { const [key, dir] = v.split(':'); update({ sortKey: key, sortDir: dir === 'desc' ? 'desc' : 'asc', page: 1 }); }
        }}>
          <option value="default">默认排序</option>
          {sortOptions.flatMap((o) => [
            <option key={`${o.key}:asc`} value={`${o.key}:asc`}>{o.label} 升序 ↑</option>,
            <option key={`${o.key}:desc`} value={`${o.key}:desc`}>{o.label} 降序 ↓</option>,
          ])}
        </select>
      </label>
      <button type="button" className={btnCls} data-testid={`clear-${test}`} disabled={!state.q && filters.every((f) => state.filters[f.key] === f.default)} onClick={() => update({ q: '', filters: Object.fromEntries(filters.map((f) => [f.key, f.default])), page: 1 })}>清除筛选</button>
      {onRefresh && <button type="button" className={`${btnCls} w-[72px] text-center`} onClick={onRefresh} disabled={loading}>{loading ? '读取中…' : '刷新'}</button>}
      {defaultSortLabel && <span className="w-full text-[10px] leading-4 text-dark-600">默认排序：{defaultSortLabel}</span>}
    </div>
  );
}

export function SortTh({
  label, sortKey, state, onSort, num, prefix, className, title,
}: {
  label: string; sortKey?: string; state: TableQueryState; onSort: (key: string) => void; num?: boolean; prefix?: string; className?: string; title?: string;
}) {
  if (!sortKey) return <th className={`${num ? 'text-right' : 'text-left'} ${className || ''}`} title={title}>{label}</th>;
  const active = state.sortKey === sortKey && (state.sortDir === 'asc' || state.sortDir === 'desc');
  const aria = active ? (state.sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
  return (
    <th scope="col" aria-sort={aria} className={`${num ? 'text-right' : 'text-left'} ${className || ''}`} title={title}>
      <button type="button" className="inline-flex min-h-[40px] md:min-h-[28px] items-center gap-1 text-inherit hover:text-dark-200" data-testid={prefix ? `sort-btn-${prefix}-${sortKey}` : undefined} onClick={() => onSort(sortKey)} aria-label={`${label}${active ? (state.sortDir === 'asc' ? ' 升序' : ' 降序') : ' 默认排序'}`}>
        {label}<span aria-hidden="true" className={`text-[10px] ${active ? (state.sortDir === 'asc' ? "text-sky-400 after:content-['↑']" : "text-sky-400 after:content-['↓']") : "text-dark-600 after:content-['↕']"}`} />
      </button>
    </th>
  );
}

export function TablePager({
  prefix, state, update, loading, matched, total, pages, page, start, end, extraInfo, title,
}: {
  prefix: string; state: TableQueryState; update: (patch: Partial<TableQueryState>, opts?: { replace?: boolean }) => void;
  loading?: boolean; matched: number; total: number; pages: number; page: number; start: number; end: number;
  extraInfo?: string; title?: string;
}) {
  const now = pages > 0 ? page : 0;
  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-dark-500">
      <div className="min-w-0 flex-1 whitespace-nowrap overflow-hidden text-ellipsis" role="status" aria-live="polite" data-testid={`info-${prefix}`}>
        {tableRangeInfo(matched, total, page, pages, start, end)}{loading ? ' · 更新中…' : ''}{extraInfo ? ` · ${extraInfo}` : ''}
      </div>
      <nav className="flex flex-wrap items-center gap-1.5" aria-label={`${title || '表格'}分页`}>
        <button type="button" className={btnCls} data-testid={`first-${prefix}`} disabled={loading || pages === 0 || page <= 1} onClick={() => update({ page: 1 })}>« 首页</button>
        <button type="button" className={btnCls} data-testid={`prev-${prefix}`} disabled={loading || pages === 0 || page <= 1} onClick={() => update({ page: page - 1 })}>‹ 上一页</button>
        <span className="whitespace-nowrap px-1 text-dark-300" data-testid={`page-${prefix}`} aria-live="polite">第 {now} / {pages} 页</span>
        <button type="button" className={btnCls} data-testid={`next-${prefix}`} disabled={loading || pages === 0 || page >= pages} onClick={() => update({ page: page + 1 })}>下一页 ›</button>
        <button type="button" className={btnCls} data-testid={`last-${prefix}`} disabled={loading || pages === 0 || page >= pages} onClick={() => update({ page: pages })}>末页 »</button>
        <select className={`${selectCls} w-[112px]`} style={selectArrowStyle} aria-label="每页条数" data-testid={`pagesize-${prefix}`} value={String(state.pageSize)} onChange={(e) => update({ pageSize: Number(e.target.value), page: 1 })}>
          {PAGE_SIZES.map((n) => <option key={n} value={n}>每页 {n} 条</option>)}
        </select>
      </nav>
    </div>
  );
}
