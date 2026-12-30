// @vitest-environment jsdom
/** GPU 效率（PAI GpuEfficiency）展示块：有值/0/N/A/终态/加载/刷新/错误文案与语义。 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { GpuEfficiencyPanel } from '../JobDrawer';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); host?.remove(); root = null; host = null; });

async function render(props: Partial<Parameters<typeof GpuEfficiencyPanel>[0]> = {}) {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  const p = { value: 96.15, loading: false, refreshing: false, error: '', status: 'Running', onRefresh: vi.fn(), ...props };
  await act(async () => { root!.render(createElement(GpuEfficiencyPanel, p)); });
  return p;
}
async function click(el: Element) { await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); }

describe('GPU 效率（PAI GpuEfficiency）展示块', () => {
  it('有值：96.15% + 来源/非 MFU/不驱动自动回收，刷新按钮可用；标题不含旧“GPU 利用率”', async () => {
    const p = await render();
    const text = host!.textContent || '';
    expect(text).toContain('GPU 效率（PAI GpuEfficiency）');
    expect(text).toContain('任务级平台值 · 非实时 · 非 MFU');
    expect(host!.querySelector('[data-testid="job-gpu-efficiency-value"]')?.textContent).toBe('96.15%');
    expect(text).toContain('来源：PAI-DLC GetJob');
    expect(text).toContain('GpuEfficiency 与 MFU 口径不同，仅作校准参考；不驱动自动回收');
    expect(text).not.toContain('GPU 利用率');
    expect(text).not.toContain('暂无有效平台采样');
    expect(text).not.toContain('终态 · 不再刷新');
    const btn = host!.querySelector('[data-testid="job-gpu-efficiency-refresh"]') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    await click(btn);
    expect(p.onRefresh).toHaveBeenCalledTimes(1);
  });

  it('合法 0 显示 0%，不显示 N/A；null/缺失/负数/>100 显示 N/A + 原因，不显示 0%', async () => {
    await render({ value: 0, status: 'Succeeded' });
    expect(host!.querySelector('[data-testid="job-gpu-efficiency-value"]')?.textContent).toBe('0%');
    expect(host!.textContent).not.toContain('暂无有效平台采样');
    expect(host!.textContent).toContain('终态 · 不再刷新');
    expect(host!.querySelector('[data-testid="job-gpu-efficiency-refresh"]')).toBeNull();
    for (const v of [null, undefined, -1, 101, Number.NaN, '96.15' as unknown as number]) {
      await render({ value: v as number | null | undefined, status: 'Running' });
      expect(host!.querySelector('[data-testid="job-gpu-efficiency-value"]')?.textContent).toBe('N/A');
      expect(host!.textContent).toContain('暂无有效平台采样（任务过短或平台未返回）');
      expect(host!.querySelector('[data-testid="job-gpu-efficiency-value"]')?.textContent).not.toBe('0%');
    }
  });

  it('终态（Succeeded/Failed/Stopped）显示终态文案且没有刷新按钮；活动态有刷新按钮', async () => {
    for (const status of ['Succeeded', 'Failed', 'Stopped', 'Canceled']) {
      await render({ value: 12.5, status });
      expect(host!.textContent).toContain('终态 · 不再刷新');
      expect(host!.querySelector('[data-testid="job-gpu-efficiency-refresh"]')).toBeNull();
    }
    await render({ value: 12.5, status: 'EnvPreparing' });
    expect(host!.querySelector('[data-testid="job-gpu-efficiency-refresh"]')).toBeTruthy();
    expect(host!.textContent).not.toContain('终态 · 不再刷新');
  });

  it('加载显示读取中；刷新保留旧值并显示更新中；错误保留旧值并显示失败提示', async () => {
    await render({ value: 96.15, loading: true });
    expect(host!.querySelector('[data-testid="job-gpu-efficiency-value"]')?.textContent).toBe('读取中…');
    expect(host!.textContent).not.toContain('读取失败');
    await render({ value: 96.15, refreshing: true });
    expect(host!.querySelector('[data-testid="job-gpu-efficiency-value"]')?.textContent).toBe('96.15%');
    expect(host!.textContent).toContain('更新中…');
    await render({ value: 96.15, error: 'network failed' });
    expect(host!.querySelector('[data-testid="job-gpu-efficiency-value"]')?.textContent).toBe('96.15%');
    expect(host!.textContent).toContain('读取失败，稍后重试');
  });
});
