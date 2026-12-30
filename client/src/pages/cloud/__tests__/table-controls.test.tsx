// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { clientTableView, compareValues } from '../tableQuery';
import AllWorkloadsSection, { type WorkloadRow, type RecentJobRow } from '../AllWorkloadsSection';
import ReportHistory from '../ReportHistory';

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('../../../api/client', () => ({ apiFetch: mocks.apiFetch, ApiError: class extends Error {} }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement | null = null; let root: Root | null = null;
const flush = async (ms = 20) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; window.history.replaceState({}, '', '/cloud'); vi.clearAllMocks(); });
function mount(el: React.ReactElement) { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container); act(() => { root!.render(el); }); return container; }
function mouse(el: Element) { act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); }
function change(el: Element, value: string) { const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value); act(() => { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }); }
const rows100 = (n = 100): WorkloadRow[] => Array.from({ length: n }, (_, i) => ({ id: `w-${String(i).padStart(3, '0')}`, name: `任务 ${i}`, type: i % 2 ? 'dsw' : 'dlc', status: 'Running', gpuCards: (i * 7) % 17, queuePosition: null, user: i % 2 ? 'bob' : 'alice' }));
const recentRows = (n = 10): RecentJobRow[] => Array.from({ length: n }, (_, i) => ({ id: `j-${i}`, name: `作业 ${i}`, status: i % 2 ? 'Failed' : 'Succeeded', gpuCards: i + 1, createdAt: '2026-12-20T00:00:00Z', effectiveAt: `2026-12-${String(10 + i).padStart(2, '0')}T00:00:00Z` }));

describe('tableQuery pure helpers', () => {
  it('typed comparator: number/string/date, null always last in asc and desc, stable id tie', () => {
    expect(compareValues(null, 0, 'asc', 'number')).toBe(1);
    expect(compareValues(0, null, 'desc', 'number')).toBe(-1);
    expect(compareValues(null, 'x', 'desc', 'string')).toBe(1);
    expect(compareValues(2, 10, 'asc', 'number')).toBeLessThan(0);
    expect(compareValues('2026-12-02', '2026-12-01', 'asc', 'date')).toBeGreaterThan(0);
  });
  it('1000-row fixture: only current page, matched/total/pages, field search, null last, desc', () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ id: `r-${String(i).padStart(4, '0')}`, name: i === 999 ? 'needle' : `name-${i}`, cards: i === 998 ? null : (i * 13) % 50 }));
    const base = { columns: [{ key: 'name', label: 'name', sortable: true, type: 'string' as const }, { key: 'cards', label: 'cards', sortable: true, type: 'number' as const }], defaultComparator: (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id), idOf: (r: { id: string }) => r.id, searchFields: [(r: { name: string }) => r.name] };
    const v = clientTableView(rows, { page: 100, pageSize: 10, sortKey: null, sortDir: 'default', q: '', filters: {} }, base);
    expect(v.total).toBe(1000); expect(v.matched).toBe(1000); expect(v.pages).toBe(100); expect(v.rows).toHaveLength(10); expect(v.rows[0].id).toBe('r-0990');
    const searched = clientTableView(rows, { page: 1, pageSize: 10, sortKey: null, sortDir: 'default', q: 'needle', filters: {} }, base);
    expect(searched.matched).toBe(1); expect(searched.rows[0].id).toBe('r-0999'); expect(searched.pages).toBe(1);
    const sorted = clientTableView(rows, { page: 1, pageSize: 10, sortKey: 'cards', sortDir: 'desc', q: '', filters: {} }, base);
    expect(sorted.rows[0].cards).toBe(49); // desc, null last
    const lastPage = clientTableView(rows, { page: 100, pageSize: 10, sortKey: 'cards', sortDir: 'desc', q: '', filters: {} }, base);
    expect(lastPage.rows[lastPage.rows.length - 1].cards).toBeNull();
  });
});

describe('AllWorkloadsSection client paging/sort/search/URL', () => {
  it('100-row fixture only renders current page; next/size/sort/search/clear and URL state work', async () => {
    window.history.replaceState({}, '', '/cloud');
    const c = mount(createElement(AllWorkloadsSection, { rows: rows100(), loading: false, error: '', onRefresh: vi.fn(), onOpenJob: vi.fn(), onOpenDsw: vi.fn(), workloadsComplete: true }));
    expect(c.querySelectorAll('[data-testid^="all-workload-w-"]').length).toBe(10);
    expect(c.querySelector('[data-testid="info-workloads"]')?.textContent).toContain('匹配 100 / 共 100 条');
    expect(c.querySelector('[data-testid="info-workloads"]')?.textContent).toContain('第 1 / 10 页');
    mouse(c.querySelector('[data-testid="next-workloads"]')!); await flush();
    expect(c.querySelector('[data-testid="all-workload-w-010"]')).toBeTruthy();
    expect(c.querySelector('[data-testid="info-workloads"]')?.textContent).toContain('11–20');
    change(c.querySelector('[data-testid="pagesize-workloads"]')!, '20'); await flush();
    expect(c.querySelectorAll('[data-testid^="all-workload-w-"]').length).toBe(20);
    expect(c.querySelector('[data-testid="info-workloads"]')?.textContent).toContain('第 1 / 5 页');
    // 排序：申请卡降序；首行应为 gpuCards 最大项
    mouse(c.querySelector('[data-testid="sort-workloads"]')!);
    change(c.querySelector('[data-testid="sort-workloads"]')!, 'gpuCards:desc'); await flush();
    // 校验降序序列非增
    const cards = [...c.querySelectorAll('tbody tr[data-testid^="all-workload-"]')].map((tr) => Number(tr.children[3]?.textContent || 0));
    expect(cards.every((v, i) => i === 0 || cards[i - 1] >= v)).toBe(true);
    // 搜索 300ms debounce + 字段命中 + URL 写入
    change(c.querySelector('[data-testid="search-workloads"]')!, 'w-099'); await flush(360);
    expect(c.querySelectorAll('[data-testid^="all-workload-w-"]').length).toBe(1);
    expect(c.querySelector('[data-testid="all-workload-w-099"]')).toBeTruthy();
    expect(window.location.search).toContain('w_q=w-099');
    expect(c.querySelector('[data-testid="info-workloads"]')?.textContent).toContain('匹配 1 / 共 100 条');
    mouse(c.querySelector('[data-testid="clear-workloads"]')!); await flush();
    expect(c.querySelectorAll('[data-testid^="all-workload-w-"]').length).toBe(20);
    expect(window.location.search).not.toContain('w_q=');
    expect(window.location.search).toContain('w_sort=gpuCards'); // sort preserved after clear filters
    // complete=false warning
  });
  it('URL restore (w_ps=20,w_p=2,w_sort=name,w_o=desc) and complete=false warning', async () => {
    window.history.replaceState({}, '', '/cloud?w_ps=20&w_p=2&w_sort=name&w_o=desc');
    const c = mount(createElement(AllWorkloadsSection, { rows: rows100(50), loading: false, error: '', onRefresh: vi.fn(), onOpenJob: vi.fn(), onOpenDsw: vi.fn(), workloadsComplete: false }));
    expect(c.querySelector('[data-testid="info-workloads"]')?.textContent).toContain('第 2 / 3 页');
    expect(c.querySelector('[data-testid="info-workloads"]')?.textContent).toContain('21–40');
    expect(c.querySelector('[data-testid="workloads-incomplete"]')?.textContent).toContain('complete=false');
    expect(c.querySelector('[data-testid="all-workload-w-029"]')).toBeTruthy(); // desc: 49.. then 29.. page2
  });
});

describe('AllWorkloadsSection recent server meta/controls', () => {
  it('uses server page/total/matched/hasMore for display; next/filter/sort call hook update and empty row has clear', async () => {
    window.history.replaceState({}, '', '/cloud');
    const update = vi.fn();
    const state = { page: 2, pageSize: 10, sortKey: null, sortDir: 'default' as const, q: '', filters: { status: 'all' } };
    const c = mount(createElement(AllWorkloadsSection, { rows: [], loading: false, error: '', onRefresh: vi.fn(), onOpenJob: vi.fn(), onOpenDsw: vi.fn(), recentJobs: recentRows(10), recentLoading: false, recentError: '', onRefreshRecent: vi.fn(), recentControls: { state, update, meta: { pageNumber: 2, pageSize: 10, totalCount: 100, matchedCount: 35, hasMore: true, complete: true } } }));
    expect(c.querySelector('[data-testid="info-recentJobs"]')?.textContent).toContain('匹配 35 / 共 100 条');
    expect(c.querySelector('[data-testid="info-recentJobs"]')?.textContent).toContain('第 2 / 4 页');
    mouse(c.querySelector('[data-testid="next-recentJobs"]')!);
    expect(update).toHaveBeenCalledWith({ page: 3 });
    change(c.querySelector('[data-testid="filter-recentJobs-status"]')!, 'Failed');
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ filters: expect.objectContaining({ status: 'Failed' }), page: 1 }));
    change(c.querySelector('[data-testid="sort-recentJobs"]')!, 'name:asc');
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ sortKey: 'name', sortDir: 'asc', page: 1 }));
    // empty current page still renders empty row + clear
    if (root) act(() => root!.unmount()); container?.remove();
    root = createRoot(container = document.createElement('div')); document.body.appendChild(container);
    act(() => { root!.render(createElement(AllWorkloadsSection, { rows: [], loading: false, error: '', onRefresh: vi.fn(), onOpenJob: vi.fn(), onOpenDsw: vi.fn(), recentJobs: [], recentLoading: false, recentError: '', onRefreshRecent: vi.fn(), recentControls: { state: { ...state, q: 'x', filters: { status: 'Failed' } }, update, meta: { pageNumber: 1, pageSize: 10, totalCount: 100, matchedCount: 0, complete: true } } })); });
    expect(container.textContent).toContain('没有匹配的数据');
    const clear = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('清除筛选'));
    expect(clear).toBeTruthy(); mouse(clear!);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ q: '', filters: { status: 'all' }, page: 1 }));
  });
  it('recent-jobs complete=false 且无筛选时显示可能不可见/未读全，不显示确定无作业', async () => {
    window.history.replaceState({}, '', '/cloud');
    const update = vi.fn();
    const state = { page: 1, pageSize: 10, sortKey: null, sortDir: 'default' as const, q: '', filters: { status: 'all' } };
    const c = mount(createElement(AllWorkloadsSection, { rows: [], loading: false, error: '', onRefresh: vi.fn(), onOpenJob: vi.fn(), onOpenDsw: vi.fn(), recentJobs: [], recentLoading: false, recentError: '', onRefreshRecent: vi.fn(), recentControls: { state, update, meta: { pageNumber: 1, pageSize: 10, totalCount: null, matchedCount: 0, complete: false, fetchedCount: 0, scope: 'workspace-visible', showOwn: false } } }));
    expect(c.querySelector('[data-testid="recent-jobs"]')?.textContent).toContain('当前身份可能不可见/未读全');
    expect(c.querySelector('[data-testid="recent-jobs"]')?.textContent).not.toContain('当前工作空间可见范围内没有最近作业');
  });
});

describe('ReportHistory server paging/search/sort/error', () => {
  it('sends limit/offset/sort/order/quota; next page resets; sort asc; search debounce; error keeps old items', async () => {
    window.history.replaceState({}, '', '/cloud');
    const mkItems = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r-${i}`, kind: i % 2 ? 'pai' : 'dsw', day: `2026-12-${String(20 - i).padStart(2, '0')}`, title: `日报 ${i}`, markdown: '# hi' }));
    mocks.apiFetch.mockResolvedValue({ ok: true, items: mkItems(10), total: 25, matched: 25 });
    const c = mount(createElement(ReportHistory, { quotaId: 'q-gp7v' })); await flush(30);
    expect(mocks.apiFetch.mock.calls[0][0]).toContain('limit=10'); expect(mocks.apiFetch.mock.calls[0][0]).toContain('offset=0'); expect(mocks.apiFetch.mock.calls[0][0]).toContain('sort=day'); expect(mocks.apiFetch.mock.calls[0][0]).toContain('order=desc'); expect(mocks.apiFetch.mock.calls[0][0]).toContain('quotaId=q-gp7v');
    expect(c.querySelector('[data-testid="info-reports"]')?.textContent).toContain('匹配 25 / 共 25 条');
    expect(c.querySelector('[data-testid="info-reports"]')?.textContent).toContain('第 1 / 3 页');
    mouse(c.querySelector('[data-testid="next-reports"]')!); await flush(30);
    expect(mocks.apiFetch.mock.calls.at(-1)![0]).toContain('offset=10');
    change(c.querySelector('[data-testid="sort-reports"]')!, 'day:asc'); await flush(30);
    expect(mocks.apiFetch.mock.calls.at(-1)![0]).toContain('order=asc');
    expect(mocks.apiFetch.mock.calls.at(-1)![0]).toContain('offset=0');
    change(c.querySelector('[data-testid="search-reports"]')!, 'alpha'); await flush(380);
    expect(mocks.apiFetch.mock.calls.at(-1)![0]).toContain('q=alpha');
    // error keeps old list + retry button; in-flight responses update via seq/Abort
    mocks.apiFetch.mockRejectedValueOnce(new Error('boom')); await flush(30);
    // trigger a reload via refresh button; old items stay until failure settles
    const refresh = [...c.querySelectorAll('button')].find((b) => b.textContent === '刷新');
    mouse(refresh!); await flush(30);
    expect(c.textContent).toContain('读取失败：boom');
    expect(c.querySelectorAll('[data-testid="report-history-item"]').length).toBe(10);
  });
});
