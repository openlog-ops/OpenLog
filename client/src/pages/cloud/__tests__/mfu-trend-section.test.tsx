// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('../../../api/client', () => ({ apiFetch: mocks.apiFetch }));

import MfuTrendSection from '../MfuTrendSection';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); host?.remove(); root = null; host = null; });

const history = {
  ok: true, jobId: 'j1', range: '24h', start: 0, end: 1800000, stage: null, stages: ['train', 'rollout'],
  series: [
    { metric: 'mfu', stage: 'train', role: 'actor', legacy: true, points: [{ ts: 0, value: 3.37 }, { ts: 300000, value: 3.5 }, { ts: 600000, value: 3.6 }, { ts: 1800000, value: 3.7 }] },
    { metric: 'mfu', stage: 'rollout', role: 'actor', points: [{ ts: 0, value: 1.2 }, { ts: 300000, value: 1.3 }] },
    { metric: 'tokensPerSecond', stage: 'train', role: 'actor', legacy: true, points: [{ ts: 0, value: 100 }, { ts: 300000, value: 110 }] },
  ],
};
async function render() {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root!.render(createElement(MfuTrendSection, { jobId: 'j1' })); });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}
function setSelect(testid: string, value: string) {
  const el = host!.querySelector(`[data-testid="${testid}"]`) as HTMLSelectElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

beforeEach(() => { mocks.apiFetch.mockReset(); });

describe('T4 MfuTrendSection（jsdom）', () => {
  it('初次拉取 history?range=24h；旧无 stage 序列按 train 显示；缺口断线（path 多个 M）；stage 选项/图例', async () => {
    mocks.apiFetch.mockResolvedValue(history);
    await render();
    expect(mocks.apiFetch.mock.calls[0][0]).toContain('/api/cloud/aliyun/jobs/j1/mfu/history?range=24h');
    const text = host!.textContent || '';
    expect(text).toContain('train（旧序列）');
    expect(text).toContain('rollout');
    expect(text).toContain('数据来源：TSDB');
    const stageSel = host!.querySelector('[data-testid="mfu-trend-stage"]') as HTMLSelectElement;
    expect([...stageSel.options].map((o) => o.value)).toEqual(['', 'train', 'rollout']);
    const line0 = host!.querySelector('[data-testid="mfu-trend-line-0"]') as SVGPathElement;
    expect(line0).toBeTruthy();
    // 0→300k→600k 与 1800000 之间缺口 1.2M > 750k → 两段 M
    expect((line0.getAttribute('d') || '').match(/M/g)?.length).toBe(2);
    expect(host!.querySelector('[data-testid="mfu-trend-chart"]')).toBeTruthy();
  });

  it('切换 range/stage 触发带参请求；stage=rollout 后只显示 rollout 序列且阶段列表不塌缩', async () => {
    mocks.apiFetch.mockImplementation(async (url: string) => {
      if (String(url).includes('stage=rollout')) {
        return { ...history, stage: 'rollout', series: history.series.filter((s) => s.stage === 'rollout') };
      }
      return history;
    });
    await render();
    await act(async () => { setSelect('mfu-trend-range', '7d'); await Promise.resolve(); });
    expect(mocks.apiFetch.mock.calls.some((c) => String(c[0]).includes('range=7d'))).toBe(true);
    await act(async () => { setSelect('mfu-trend-stage', 'rollout'); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(mocks.apiFetch.mock.calls.some((c) => String(c[0]).includes('stage=rollout'))).toBe(true);
    const text = host!.textContent || '';
    expect(text).toContain('rollout');
    expect(text).not.toContain('train（旧序列）');
    const stageSel = host!.querySelector('[data-testid="mfu-trend-stage"]') as HTMLSelectElement;
    expect([...stageSel.options].map((o) => o.value)).toEqual(['', 'train', 'rollout']);
  });

  it('切换 metric=tokens/s 用同批数据切换指标，不发新请求', async () => {
    mocks.apiFetch.mockResolvedValue(history);
    await render();
    const callsBefore = mocks.apiFetch.mock.calls.length;
    await act(async () => { setSelect('mfu-trend-metric', 'tokensPerSecond'); await Promise.resolve(); });
    expect(mocks.apiFetch.mock.calls.length).toBe(callsBefore);
    expect(host!.textContent).toContain('train（旧序列）');
    expect(host!.querySelector('[data-testid="mfu-trend-chart"]')).toBeTruthy();
  });

  it('无历史 → 空态；请求失败 → 错误文案', async () => {
    mocks.apiFetch.mockResolvedValue({ ok: true, jobId: 'j1', range: '24h', start: 0, end: 1000, stages: [], series: [] });
    await render();
    expect(host!.querySelector('[data-testid="mfu-trend-empty"]')?.textContent).toContain('暂无历史数据');
    expect(host!.querySelector('[data-testid="mfu-trend-chart"]')).toBeNull();

    await act(async () => { root!.unmount(); }); host!.remove(); root = null; host = null;
    mocks.apiFetch.mockRejectedValue(new Error('TSDB 未启用'));
    await render();
    expect(host!.querySelector('[data-testid="mfu-trend-error"]')?.textContent).toContain('读取 MFU 历史失败：TSDB 未启用');
  });
});

describe('T4 补强：>4 序列截断提示（固定 ≤4 色）', () => {
  it('5 个序列只画前 4 条并提示「仅显示前 4 个序列（共 5 个）」', async () => {
    const many = {
      ok: true, jobId: 'j-many', range: '24h', start: 0, end: 1000000, stage: null,
      stages: ['s1', 's2', 's3', 's4', 's5'],
      series: ['s1', 's2', 's3', 's4', 's5'].map((st, i) => ({
        metric: 'mfu', stage: st, role: 'actor', points: [{ ts: 0, value: i + 1 }, { ts: 300000, value: i + 2 }],
      })),
    };
    mocks.apiFetch.mockResolvedValue(many);
    await render();
    expect(host!.querySelectorAll('[data-testid="mfu-trend-line-0"], [data-testid="mfu-trend-line-1"], [data-testid="mfu-trend-line-2"], [data-testid="mfu-trend-line-3"]').length).toBe(4);
    expect(host!.querySelector('[data-testid="mfu-trend-line-4"]')).toBeNull();
    expect(host!.textContent).toContain('仅显示前 4 个序列（共 5 个）');
  });
});
