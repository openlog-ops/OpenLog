// @vitest-environment jsdom
/**
 * Cloud 规则页「档位与分区」表：取后端能力接口渲染；非 GP7V 显示不适用；失败显示错误。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const apiFetchMock = vi.fn();
vi.mock('../../../api/client', () => ({ apiFetch: (...a: unknown[]) => apiFetchMock(...a) }));

import PriorityRulesCard from '../PriorityRulesCard';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement | null = null;
let root: Root | null = null;
async function mount(quotaId?: string) {
  container = document.createElement('div'); document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(createElement(PriorityRulesCard, { quotaId })); });
  await act(async () => { await Promise.resolve(); });
  return container;
}
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; apiFetchMock.mockReset(); });

const GP7V = {
  policyVersion: '2026-12-20.1', quotaId: 'q-gp7v', gpuType: 'GP7V', applicable: true, p0Available: true,
  levels: [
    { key: 'P0', label: 'P0 紧急', title: 'P0 紧急 · 16 卡预留 + 常规池余量可叠加（最高 88）', zone: 'p0', singleCap: 88, poolCap: 16, description: 'P0 描述（先用 16 卡预留，超出用常规池余量）' },
    { key: 'P1', label: 'P1 常规', title: 'P1 常规 · 72 卡共享池（默认）', zone: 'normal', singleCap: 72, poolCap: 72, description: 'P1 描述' },
  ],
  zone: { quotaTotal: 96, dswCards: 8, p0Cards: 16, normalPoolCards: 72 },
  singleCap: { P0: 88, P1: 72 }, poolCap: { P0: 16, P1: 72 },
  defaultLevel: 'P1', message: null, notes: [],
};

describe('★ PriorityRulesCard', () => {
  beforeEach(() => { apiFetchMock.mockReset(); });

  it('GP7V：渲染 P0/P1 两行（P0 88、P1 72）+ 96=8+16+72 分区 + P0 可用常规余量 + P2 历史说明', async () => {
    apiFetchMock.mockResolvedValue(GP7V);
    const el = await mount();
    expect(el.querySelector('thead')?.textContent).toContain('预留/自有池上限');
    expect(el.textContent).not.toContain('池上限 88');
    const rowP0 = el.querySelector('[data-testid="priority-rules-row-P0"]')?.textContent || '';
    expect(rowP0).toContain('88 卡');
    expect(rowP0).toContain('预留池 16 卡（单次最高 88 卡，可借常规池余量）');
    expect(rowP0).not.toContain('P0 专属池 88');
      expect(el.textContent).toContain('规则版本 2026-12-20.1');
    expect(el.querySelector('[data-testid="priority-rules-row-P1"]')?.textContent).toContain('72 卡');
    expect(el.textContent).toContain('P0 先用 16 卡预留');
      expect(el.textContent).toContain('不借用 P0 预留');
    expect(el.textContent).toContain('P2 为历史低优先级标签');
    expect(el.textContent).not.toMatch(/P2 · /);
  });

  it('非 GP7V：显示不适用文案，不渲染表', async () => {
    apiFetchMock.mockResolvedValue({ ...GP7V, applicable: false, p0Available: false, levels: [], zone: null, message: '优先级：不适用（仅 GP7V 配额支持 P0/P1/P2 分级）' });
    const el = await mount();
    expect(el.querySelector('[data-testid="priority-rules-not-applicable"]')?.textContent).toContain('不适用');
    expect(el.querySelector('[data-testid="priority-rules-row-P0"]')).toBeNull();
  });

  it('接口失败：显示错误提示', async () => {
    apiFetchMock.mockRejectedValue(new Error('boom'));
    const el = await mount();
    expect(el.textContent).toContain('档位规则加载失败');
  });
});
