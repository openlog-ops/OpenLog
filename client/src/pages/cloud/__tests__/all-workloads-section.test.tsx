// @vitest-environment jsdom
/**
 * 全部工作负载区块：不按空转卡过滤 —— DLC 无论空转卡 0 还是 >0 都能点「详情」打开 JobDrawer；
 * DSW 走 InstanceDrawer。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import AllWorkloadsSection, { type WorkloadRow } from '../AllWorkloadsSection';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
});

// 额外字段 idleCards 模拟归因表可能给的属性：区块必须忽略它
const rows = [
  { id: 'dlc-no-idle', name: 'dlc 正在跑（空转 0）', type: 'dlc', status: 'Running', gpuCards: 16, queuePosition: null, user: 'u1', idleCards: 0 },
  { id: 'dlc-idle', name: 'dlc 有空转', type: 'dlc', status: 'Running', gpuCards: 8, queuePosition: null, user: 'u2', idleCards: 3 },
  { id: 'dsw-1', name: 'dsw 实例', type: 'dsw', status: 'Running', gpuCards: 4, queuePosition: null, user: 'u3' },
] as unknown as WorkloadRow[];

describe('AllWorkloadsSection', () => {
  it('空转卡 0 和 >0 的 DLC 都列出且有「详情」→ onOpenJob；DSW → onOpenDsw', async () => {
    const onOpenJob = vi.fn();
    const onOpenDsw = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(AllWorkloadsSection, {
        rows, loading: false, error: '', onRefresh: vi.fn(), onOpenJob, onOpenDsw,
      }));
    });
    const dlcNoIdleBtn = container.querySelector('[data-testid="all-workload-detail-dlc-no-idle"]') as HTMLButtonElement;
    const dlcIdleBtn = container.querySelector('[data-testid="all-workload-detail-dlc-idle"]') as HTMLButtonElement;
    const dswBtn = container.querySelector('[data-testid="all-workload-detail-dsw-1"]') as HTMLButtonElement;
    expect(dlcNoIdleBtn).toBeTruthy();
    expect(dlcIdleBtn).toBeTruthy();
    expect(dswBtn).toBeTruthy();
    await act(async () => { dlcNoIdleBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(onOpenJob).toHaveBeenCalledWith('dlc-no-idle');
    await act(async () => { dlcIdleBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(onOpenJob).toHaveBeenCalledWith('dlc-idle');
    await act(async () => { dswBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(onOpenDsw).toHaveBeenCalledWith('dsw-1');
  });

  it('可按任务 ID 打开详情（已结束的 DLC 也能进 JobDrawer）', async () => {
    const onOpenJob = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(AllWorkloadsSection, {
        rows: [], loading: false, error: '', onRefresh: vi.fn(), onOpenJob, onOpenDsw: vi.fn(),
      }));
    });
    const input = container.querySelector('[data-testid="job-id-input"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, 'dlcm9q3nvtoidejp');
    await act(async () => { input.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => {
      (container!.querySelector('[data-testid="job-id-open"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenJob).toHaveBeenCalledWith('dlcm9q3nvtoidejp');
  });

  it('空列表/失败文案', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(AllWorkloadsSection, {
        rows: [], loading: false, error: '', onRefresh: vi.fn(), onOpenJob: vi.fn(), onOpenDsw: vi.fn(),
      }));
    });
    expect(container.textContent).toContain('当前配额没有工作负载');
    await act(async () => {
      root!.render(createElement(AllWorkloadsSection, {
        rows: null, loading: false, error: 'boom', onRefresh: vi.fn(), onOpenJob: vi.fn(), onOpenDsw: vi.fn(),
      }));
    });
    expect(container.textContent).toContain('读取失败：boom');
  });
});
