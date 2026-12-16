// @vitest-environment jsdom
/**
 * B：设置页「算力审批」入口收敛 —— 只显示待审批计数 + 前往 /review；不再提供批准/驳回/AI 复核。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

const apiFetchMock = vi.fn();
vi.mock('../../../api/client', () => ({
  apiFetch: (...a: unknown[]) => apiFetchMock(...a),
  apiJson: vi.fn(async () => ({})),
}));

import ReviewSection from '../ReviewSection';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(onNavigate?: () => void) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(MemoryRouter, { initialEntries: ['/'] },
      createElement(Routes, null,
        createElement(Route, { path: '/', element: createElement(ReviewSection, { onNavigate }) }),
        createElement(Route, { path: '/review', element: createElement('div', { 'data-testid': 'review-page' }, 'review') }),
      )));
  });
  await act(async () => { await Promise.resolve(); });
  return container;
}

beforeEach(() => { apiFetchMock.mockReset(); });
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove(); root = null; container = null;
});

describe('★ B ReviewSection 入口页', () => {
  it('显示与 /review 同口径的待审批计数 +「前往审批工作台」；点击进入 /review 并回调', async () => {
    apiFetchMock.mockResolvedValue({ requests: [], counts: { pending: 3 } });
    const onNavigate = vi.fn();
    await mount(onNavigate);
    expect(apiFetchMock.mock.calls[0][0]).toContain('/api/requests');
    expect(container?.querySelector('[data-testid="review-entry-count"]')?.textContent).toContain('待审批 3 条');
    const btn = container?.querySelector('[data-testid="review-entry-go"]') as HTMLButtonElement;
    expect(btn.textContent).toContain('前往审批工作台');
    await act(async () => { btn.click(); });
    expect(container?.querySelector('[data-testid="review-page"]')).not.toBeNull();
    expect(onNavigate).toHaveBeenCalledTimes(1);
    // 不再有批准/驳回/AI 复核控件
    expect(container?.textContent).not.toContain('大模型复核');
    expect(container?.querySelectorAll('button').length).toBeLessThanOrEqual(2);
  });

  it('计数加载失败 → 显示「待审批数暂未加载」，不以 0 冒充', async () => {
    apiFetchMock.mockRejectedValue(new Error('boom'));
    await mount();
    const txt = container?.querySelector('[data-testid="review-entry-count"]')?.textContent || '';
    expect(txt).toContain('待审批数暂未加载');
    expect(txt).not.toContain('待审批 0 条');
  });

  it('源码守卫：入口页不调用 review / review-advice；AdminPanel 传 onNavigate', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(path.join(process.cwd(), 'client/src/pages/settings/ReviewSection.tsx'), 'utf8');
    expect(src).not.toMatch(/review-advice/);
    expect(src).not.toMatch(/\/review`.*POST|apiJson\(`\/api\/requests\/\$\{id\}\/review`/);
    expect(src).toMatch(/navigate\('\/review'\)/);
    const panel = fs.readFileSync(path.join(process.cwd(), 'client/src/components/AdminPanel.tsx'), 'utf8');
    expect(panel).toMatch(/<ReviewSection onNavigate=\{onClose\} \/>/);
  });
});
