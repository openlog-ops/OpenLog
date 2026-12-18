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
    expect(container.textContent).toContain('当前配额没有活跃工作负载');
    await act(async () => {
      root!.render(createElement(AllWorkloadsSection, {
        rows: null, loading: false, error: 'boom', onRefresh: vi.fn(), onOpenJob: vi.fn(), onOpenDsw: vi.fn(),
      }));
    });
    expect(container.textContent).toContain('读取失败：boom');
  });
});

describe('AllWorkloadsSection（B 文案 + C 最近作业）', () => {
  it('标题为「活跃工作负载」+ 说明；最近作业单独一块（含已结束），行详情 → onOpenJob', async () => {
    const onOpenJob = vi.fn();
    const recent = [
      { id: 'dlc36osuj7pashve', name: 'mfu-probe-1card', status: 'Succeeded', gpuCards: 1, createdAt: '2026-12-16T14:51:56Z', finishedAt: '2026-12-16T14:52:47Z', synthetic: true },
      { id: 'dlc-stopped', name: 'old job', status: 'Stopped', gpuCards: 2, createdAt: '2026-12-14T00:00:00Z', finishedAt: null },
    ];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(AllWorkloadsSection, {
        rows: [], loading: false, error: '', onRefresh: vi.fn(), onOpenJob, onOpenDsw: vi.fn(),
        recentJobs: recent, recentLoading: false, recentError: '', onRefreshRecent: vi.fn(), recentTotalCount: 2,
      }));
    });
    expect(container.textContent).toContain('活跃工作负载（0）');
    expect(container.textContent).toContain('已结束作业见下方「最近作业」');
    expect(container.querySelector('[data-testid="recent-jobs"]')?.textContent).toContain('最近作业（含已结束，当前工作空间');
    expect(container.textContent).toContain('不含其它 workspace 的（如 dlcm9）');
    expect(container.querySelector('[data-testid="recent-job-dlc36osuj7pashve"]')?.textContent).toContain('Succeeded');
    expect(container.querySelector('[data-testid="recent-job-synthetic-dlc36osuj7pashve"]')?.textContent).toContain('合成基准');
    expect(container.querySelector('[data-testid="all-workload-dlc36osuj7pashve"]')).toBeNull();
    await act(async () => {
      (container!.querySelector('[data-testid="recent-job-detail-dlc36osuj7pashve"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenJob).toHaveBeenCalledWith('dlc36osuj7pashve');
    await act(async () => {
      (container!.querySelector('[data-testid="recent-job-detail-dlc-stopped"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenJob).toHaveBeenCalledWith('dlc-stopped');
  });

  it('最近作业空/失败文案', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(AllWorkloadsSection, {
        rows: [], loading: false, error: '', onRefresh: vi.fn(), onOpenJob: vi.fn(), onOpenDsw: vi.fn(),
        recentJobs: [], recentLoading: false, recentError: '', onRefreshRecent: vi.fn(), recentTotalCount: 0,
      }));
    });
    expect(container.querySelector('[data-testid="recent-jobs"]')?.textContent).toContain('当前工作空间没有最近作业');
    await act(async () => {
      root!.render(createElement(AllWorkloadsSection, {
        rows: [], loading: false, error: '', onRefresh: vi.fn(), onOpenJob: vi.fn(), onOpenDsw: vi.fn(),
        recentJobs: null, recentLoading: false, recentError: 'boom', onRefreshRecent: vi.fn(),
      }));
    });
    expect(container.querySelector('[data-testid="recent-jobs"]')?.textContent).toContain('读取失败：boom');
  });
});

describe('AllWorkloadsSection（C2：mode chip + 状态点，不加聚合 MFU 列）', () => {
  it('活跃/最近作业显示「推断·待确认」mode chip 与 有 MFU/缺 X/多阶段·看详情 状态点；表头无 MFU 列', async () => {
    const rows = [
      { id: 'dlc-a', name: 'text2cad_qwen38_27b_v95_unsloth', type: 'dlc', status: 'Running', gpuCards: 16, inferred: { objective: 'sft', tuning: 'lora', framework: 'unsloth' }, mfuStatus: 'has' },
      { id: 'dlc-b', name: 'point2cad-sft-9b', type: 'dlc', status: 'Running', gpuCards: 8, inferred: { objective: 'sft', tuning: 'lora' }, mfuStatus: 'missing', mfuRef: 71.66 },
    ] as unknown as WorkloadRow[];
    const recent = [
      { id: 'dlc36osuj7pashve', name: 'mfu-probe-1card', status: 'Succeeded', gpuCards: 1, synthetic: true, inferred: { framework: 'megatron' }, mfuStatus: 'multi' },
      { id: 'dlc-lora-ref', name: 'lora-real', status: 'Succeeded', gpuCards: 1, mfuStatus: 'missing', mfuRef: 71.66 },
    ];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(AllWorkloadsSection, {
        rows, loading: false, error: '', onRefresh: vi.fn(), onOpenJob: vi.fn(), onOpenDsw: vi.fn(),
        recentJobs: recent, recentLoading: false, recentError: '', onRefreshRecent: vi.fn(), recentTotalCount: 1,
      }));
    });
    const chips = Array.from(container.querySelectorAll('[data-testid="mode-chip"]')).map((x) => x.textContent);
    expect(chips.some((c) => (c || '').includes('推断·待确认 SFT · LoRA · unsloth'))).toBe(true);
    expect(chips.some((c) => (c || '').includes('推断·待确认 megatron'))).toBe(true);
    expect(container.querySelector('[data-testid="mfu-status-has"]')?.textContent).toBe('有 MFU');
    expect(container.querySelector('[data-testid="mfu-status-missing"]')?.textContent).toBe('缺 X');
    expect(container.querySelector('[data-testid="mfu-status-multi"]')?.textContent).toBe('多阶段·看详情');

    // C：LoRA 无 flops 列表仍显示缺 X，但旁注 + hover 展示全参等效参考值
    const notes = Array.from(container.querySelectorAll('[data-testid="mfu-ref-note"]')).map((x) => x.textContent || '');
    expect(notes.length).toBe(2);
    expect(notes.every((t) => t.includes('参考 71.66%（全参等效）'))).toBe(true);
    const missingDot = container.querySelector('[data-testid="mfu-status-missing"]') as HTMLElement;
    expect(missingDot.title).toContain('全参等效参考 71.66%');
    expect(missingDot.title).toContain('非实际 MFU');
    // 表头不新增聚合 MFU 列
    const headers = Array.from(container.querySelectorAll('th')).map((x) => x.textContent || '');
    expect(headers.some((h) => h.includes('MFU'))).toBe(false);
  });
});
