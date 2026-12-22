// @vitest-environment jsdom
/**
 * 审批页 tab（待审批/审批记录）行为：
 *  - 首次进入 pending 空且 handled>0 → 自动落 handled 一次（保留默认落点）
 *  - 用户点「待审批」→ 停在 pending 显示空态，不被自动逻辑弹回 / 不再发 handled 请求
 *  - q 搜索无匹配不自动切（纯函数条件）
 *  - 自动落只一次（未手动切过 tab，后续 refresh 也不再自动切）
 *  - 快速切 tab 的乱序响应不覆盖当前 tab
 *  - 键盘左右键 + 焦点跟随；role=tablist/tab + aria-selected（不是 aria-pressed）；tab 非 disabled
 *  - sessionStorage 持久化：刷新/重挂载停在用户选择
 *  - 请求失败显示错误态，不伪装成空态
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { shouldAutoFallback } from '../reviewTabState';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(), apiJson: vi.fn(), fetchPriorityRules: vi.fn(),
}));
vi.mock('../../api/client', () => ({ apiFetch: mocks.apiFetch, apiJson: mocks.apiJson }));
vi.mock('../../utils/priority', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/priority')>();
  return {
    ...actual,
    fetchPriorityRules: mocks.fetchPriorityRules,
    levelZoneLabel: () => '',
    levelLabel: () => '',
  };
});

import Review from '../Review';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement | null = null;
let root: Root | null = null;

interface PendingCall { url: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }
let calls: PendingCall[] = [];

const counts = (pending: number, handled: number) => ({
  pending, approved: handled, rejected: 0, expired: 0, withdrawn: 0, handled, total: pending + handled,
});
const row = (id: string, title: string, status = 'pending') => ({
  id, userName: 'u1', orgName: 'org', title, purpose: 'p', replicas: 1, gpu: 1, cpu: 8, memory: 16,
  hours: 1, status, reviewNote: '', createdAt: null, reviewedAt: null, totalCards: 1, workloadId: null, createError: '',
});

function installApiMock() {
  mocks.apiFetch.mockImplementation((url: string) => {
    if (String(url).startsWith('/api/requests?')) {
      return new Promise((resolve, reject) => { calls.push({ url: String(url), resolve, reject }); });
    }
    return Promise.resolve({ runs: [], events: [], referencedAdviceId: null });
  });
}

beforeEach(() => {
  window.sessionStorage.clear();
  calls = [];
  mocks.apiFetch.mockReset(); mocks.apiJson.mockReset(); mocks.fetchPriorityRules.mockReset();
  mocks.fetchPriorityRules.mockResolvedValue(null);
  mocks.apiJson.mockResolvedValue({});
  installApiMock();
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null; calls = [];
});

async function renderPage() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(createElement(Review)); });
  await act(async () => { await Promise.resolve(); });
}
function callsOf(status: 'pending' | 'handled') {
  return calls.filter((c) => c.url.includes(`status=${status}`));
}
async function resolveCall(c: PendingCall, body: unknown) {
  await act(async () => { c.resolve(body); await Promise.resolve(); });
}
async function click(el: Element) {
  await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); await Promise.resolve(); });
}
async function setInput(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(el, value);
  await act(async () => { el.dispatchEvent(new Event('input', { bubbles: true })); await Promise.resolve(); });
}

describe('shouldAutoFallback（纯函数）', () => {
  const base = { filter: 'pending' as const, q: '', pending: 0, handled: 2, tabTouched: false, autoFallbackDone: false };
  it('仅首次未触碰、无搜索词、counts.pending=0 且 handled>0 时为 true', () => {
    expect(shouldAutoFallback(base)).toBe(true);
  });
  it('q 非空（搜索 pending 无匹配）不自动切', () => {
    expect(shouldAutoFallback({ ...base, q: 'nomatch' })).toBe(false);
    expect(shouldAutoFallback({ ...base, q: '  ' })).toBe(true); // 纯空白视为无搜索词
  });
  it('以 counts.pending 为准（不依赖当前筛选后的列表长度）', () => {
    expect(shouldAutoFallback({ ...base, pending: 1 })).toBe(false);
    expect(shouldAutoFallback({ ...base, handled: 0 })).toBe(false);
  });
  it('用户切过 tab / 自动落已执行 → 不再自动切', () => {
    expect(shouldAutoFallback({ ...base, tabTouched: true })).toBe(false);
    expect(shouldAutoFallback({ ...base, autoFallbackDone: true })).toBe(false);
    expect(shouldAutoFallback({ ...base, filter: 'handled' })).toBe(false);
  });
});

describe('Review 审批 tab（jsdom）', () => {
  it('首屏 pending 空 + handled2 → 自动落 handled（2 条）；点待审批停 pending 显示空态、不再发 handled 请求', async () => {
    await renderPage();
    expect(container!.querySelector('[role="tablist"]')).toBeTruthy();
    const pBtn = container!.querySelector('[data-testid="tab-pending"]') as HTMLButtonElement;
    const hBtn = container!.querySelector('[data-testid="tab-handled"]') as HTMLButtonElement;
    expect(pBtn.getAttribute('role')).toBe('tab');
    expect(pBtn.hasAttribute('aria-pressed')).toBe(false);
    expect(pBtn.disabled).toBe(false); // 当前 tab 不是 disabled
    expect(callsOf('pending').length).toBe(1);

    await resolveCall(callsOf('pending')[0], { requests: [], counts: counts(0, 2) });
    await act(async () => { await Promise.resolve(); });
    expect(callsOf('handled').length).toBe(1); // 自动落 handled（一次）
    expect(hBtn.getAttribute('aria-selected')).toBe('true');
    expect(pBtn.getAttribute('aria-selected')).toBe('false');
    expect(pBtn.disabled).toBe(false);
    expect(hBtn.className).toContain('border-accent-500');

    await resolveCall(callsOf('handled')[0], {
      requests: [row('r1', '已批A', 'approved'), row('r2', '已批B', 'approved')], counts: counts(0, 2),
    });
    expect(container!.textContent).toContain('已批A');
    expect(container!.textContent).toContain('已批B');
    expect(container!.querySelector('[data-testid="review-empty"]')).toBeNull();

    const handledBefore = callsOf('handled').length;
    await click(pBtn); // 用户点「待审批(0)」→ 发 pending 请求
    expect(callsOf('pending').length).toBe(2);
    expect(callsOf('handled').length).toBe(handledBefore); // 点击本身不触发 handled
    const pending2 = callsOf('pending')[1];
    await resolveCall(pending2, { requests: [], counts: counts(0, 2) });
    await act(async () => { await Promise.resolve(); });
    // 不再弹回 handled、没有第二次 handled 请求
    expect(callsOf('handled').length).toBe(handledBefore);
    expect(pBtn.getAttribute('aria-selected')).toBe('true');
    expect(hBtn.getAttribute('aria-selected')).toBe('false');
    expect(pBtn.className).toContain('border-accent-500');
    expect(hBtn.className).not.toContain('border-accent-500');
    expect(container!.textContent).toContain('当前没有待审批申请，并非没有审批记录');
    expect(container!.textContent).toContain('查看审批记录（2）');
    // 点空态「查看审批记录」→ 切 handled 并加载
    const viewBtn = Array.from(container!.querySelectorAll('button')).find((b) => (b.textContent || '').includes('查看审批记录（2）')) as HTMLButtonElement;
    await click(viewBtn);
    expect(callsOf('handled').length).toBe(handledBefore + 1);
    await resolveCall(callsOf('handled')[handledBefore], {
      requests: [row('r1', '已批A', 'approved'), row('r2', '已批B', 'approved')], counts: counts(0, 2),
    });
    expect(hBtn.getAttribute('aria-selected')).toBe('true');
    expect(container!.textContent).toContain('已批A');
  });

  it('搜索 q 无匹配不自动切（停在 pending）；纯函数已测 q 条件', async () => {
    await renderPage();
    await resolveCall(callsOf('pending')[0], { requests: [row('p1', '待审1')], counts: counts(1, 1) });
    await act(async () => { await Promise.resolve(); });
    expect(container!.querySelector('[data-testid="tab-pending"]')!.getAttribute('aria-selected')).toBe('true');
    const input = container!.querySelector('[data-testid="review-search"]') as HTMLInputElement;
    await setInput(input, 'nomatch');
    const pendingCalls = callsOf('pending');
    expect(pendingCalls.length).toBe(2);
    expect(pendingCalls[1].url).toContain('q=nomatch');
    await resolveCall(pendingCalls[1], { requests: [], counts: counts(0, 2) });
    await act(async () => { await Promise.resolve(); });
    expect(callsOf('handled').length).toBe(0);
    expect(container!.querySelector('[data-testid="tab-pending"]')!.getAttribute('aria-selected')).toBe('true');
    expect(container!.textContent).toContain('当前没有待审批申请');
  });

  it('自动落只执行一次：未手动切过 tab，后续刷新 pending 空也不再自动切 handled', async () => {
    await renderPage();
    await resolveCall(callsOf('pending')[0], { requests: [row('p1', '待审1')], counts: counts(1, 0) });
    await act(async () => { await Promise.resolve(); });
    const refreshBtn = Array.from(container!.querySelectorAll('button')).find((b) => (b.textContent || '').includes('刷新')) as HTMLButtonElement;
    await click(refreshBtn);
    const pendingCalls = callsOf('pending');
    expect(pendingCalls.length).toBe(2);
    await resolveCall(pendingCalls[1], { requests: [], counts: counts(0, 2) });
    await act(async () => { await Promise.resolve(); });
    expect(callsOf('handled').length).toBe(0);
    expect(container!.querySelector('[data-testid="tab-pending"]')!.getAttribute('aria-selected')).toBe('true');
    expect(container!.textContent).toContain('当前没有待审批申请');
  });

  it('快速切 tab 乱序响应：旧（handled）响应晚到不覆盖新 filter/rows', async () => {
    await renderPage();
    await resolveCall(callsOf('pending')[0], { requests: [row('p1', '待审1')], counts: counts(1, 1) });
    await act(async () => { await Promise.resolve(); });
    const pBtn = container!.querySelector('[data-testid="tab-pending"]') as HTMLButtonElement;
    const hBtn = container!.querySelector('[data-testid="tab-handled"]') as HTMLButtonElement;
    await click(hBtn); // 发 handled（seq2）
    await click(pBtn); // 发 pending（seq3）；handled 的 seq2 变过期
    const handledReq = callsOf('handled')[0];
    const pendingReq = callsOf('pending')[1];
    expect(handledReq).toBeTruthy(); expect(pendingReq).toBeTruthy();
    // 先回 pending（当前），再回 handled（过期）——过期响应不得覆盖
    await resolveCall(pendingReq, { requests: [row('p2', '待审2')], counts: counts(1, 1) });
    await resolveCall(handledReq, { requests: [row('h1', '已批旧响应', 'approved')], counts: counts(0, 1) });
    await act(async () => { await Promise.resolve(); });
    expect(pBtn.getAttribute('aria-selected')).toBe('true');
    expect(container!.textContent).toContain('待审2');
    expect(container!.textContent).not.toContain('已批旧响应');
  });

  it('键盘 ArrowRight/Left 切换并移动焦点；aria-selected 更新', async () => {
    await renderPage();
    await resolveCall(callsOf('pending')[0], { requests: [row('p1', '待审1')], counts: counts(1, 1) });
    await act(async () => { await Promise.resolve(); });
    const pBtn = container!.querySelector('[data-testid="tab-pending"]') as HTMLButtonElement;
    const hBtn = container!.querySelector('[data-testid="tab-handled"]') as HTMLButtonElement;
    pBtn.focus();
    await act(async () => {
      pBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await Promise.resolve();
    });
    expect(hBtn.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(hBtn);
    expect(callsOf('handled').length).toBe(1);
    await resolveCall(callsOf('handled')[0], { requests: [row('h1', '已批1', 'approved')], counts: counts(0, 1) });
    await act(async () => { await Promise.resolve(); });

    hBtn.focus();
    await act(async () => {
      hBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      await Promise.resolve();
    });
    expect(pBtn.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(pBtn);
  });

  it('sessionStorage：用户选过 pending 后刷新（重挂载）停在 pending，不再自动落 handled', async () => {
    window.sessionStorage.setItem('openlog.review.filter', 'pending');
    await renderPage();
    // 存储为 pending → 首次就请求 pending，且不会自动切
    expect(callsOf('pending').length).toBe(1);
    expect(callsOf('handled').length).toBe(0);
    await resolveCall(callsOf('pending')[0], { requests: [], counts: counts(0, 2) });
    await act(async () => { await Promise.resolve(); });
    expect(callsOf('handled').length).toBe(0);
    expect(container!.querySelector('[data-testid="tab-pending"]')!.getAttribute('aria-selected')).toBe('true');

    // 点 handled → 持久化 handled；重新挂载后首屏直接 handled，不发 pending
    await click(container!.querySelector('[data-testid="tab-handled"]') as HTMLButtonElement);
    expect(window.sessionStorage.getItem('openlog.review.filter')).toBe('handled');
    await resolveCall(callsOf('handled')[0], { requests: [row('h1', '已批1', 'approved')], counts: counts(0, 1) });
    await act(async () => { await Promise.resolve(); });
    act(() => root!.unmount()); root = null; calls = [];
    container!.remove(); container = null;
    await renderPage();
    expect(callsOf('pending').length).toBe(0);
    expect(callsOf('handled').length).toBe(1);
    await resolveCall(callsOf('handled')[0], { requests: [row('h1', '已批1', 'approved')], counts: counts(0, 1) });
    expect(container!.querySelector('[data-testid="tab-handled"]')!.getAttribute('aria-selected')).toBe('true');
    expect(container!.textContent).toContain('已批1');
  });

  it('请求失败显示错误态，不伪装成「没有待审批」空态', async () => {
    await renderPage();
    await act(async () => { callsOf('pending')[0].reject(new Error('boom')); await Promise.resolve(); });
    expect(container!.querySelector('[data-testid="review-load-error"]')?.textContent).toContain('加载失败：boom');
    expect(container!.querySelector('[data-testid="review-empty"]')).toBeNull();
  });
});
