// @vitest-environment jsdom
/** JobDrawer GPU 效率手动刷新：只刷新 detail、不碰 MFU/日志、15s 限流、单飞、AbortSignal、失败保留旧值、切 job 防旧响应。 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const apiFetchMock = vi.fn();
vi.mock('../../../api/client', () => ({ apiFetch: (...args: unknown[]) => apiFetchMock(...args) }));
vi.mock('../../../hooks/useRole', () => ({ useRole: () => ({ can: () => true, user: { role: 'root' }, loading: false }) }));
vi.mock('../MfuTrendSection', () => ({ default: () => null }));
import JobDrawer from '../JobDrawer';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); host?.remove(); root = null; host = null; vi.restoreAllMocks(); });
beforeEach(() => { apiFetchMock.mockReset(); });

const detail = (id: string, value: number, status = 'Running') => ({
  ok: true, jobId: id, job: { JobId: id, DisplayName: `job ${id}`, Status: status, GpuEfficiency: value },
  gpuEfficiency: value, gpuEfficiencySource: 'pai-dlc:GetJob', events: [], gaps: [],
  capabilities: { canRead: true, canStop: status === 'Running', stopReason: 'x' },
});
const mfu = { ok: true, jobId: 'x', available: false, code: 'NO_LOGS', reason: 'no logs', emptyKind: 'NO_LOGS' };
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };
const deferred = <T,>() => { let resolve!: (v: T) => void, reject!: (e: unknown) => void; const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
async function render(jobId = 'job-a') {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root!.render(createElement(JobDrawer, { jobId, onClose: () => {} })); });
  await flush();
}
const callsFor = (suffix: string) => apiFetchMock.mock.calls.filter((c) => String(c[0]).endsWith(suffix));

describe('JobDrawer GPU 效率手动刷新', () => {
  it('刷新只请求 detail（带 AbortSignal），不请求 /mfu 或 /logs；单飞、成功更新值', async () => {
    const pending = deferred<unknown>();
    let detailCalls = 0;
    apiFetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith('/mfu')) return mfu;
      if (u.endsWith('/logs')) return { ok: true, jobId: 'job-a', podId: null, scope: 'job', lineCount: 0, lines: [] };
      if (u.endsWith('/jobs/job-a')) {
        detailCalls += 1;
        if (detailCalls === 1) return detail('job-a', 96.15);
        return pending.promise;
      }
      return {};
    });
    await render('job-a');
    expect(host!.textContent).toContain('96.15%');
    const btn = host!.querySelector('[data-testid="job-gpu-efficiency-refresh"]') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    await act(async () => { btn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flush();
    // 刷新请求还没返回：单飞；再次点击不应新增请求
    expect(detailCalls).toBe(2);
    await act(async () => { (host!.querySelector('[data-testid="job-gpu-efficiency-refresh"]') as HTMLButtonElement)?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flush();
    expect(detailCalls).toBe(2);
    // AbortSignal 传给 apiFetch
    const detailCall = apiFetchMock.mock.calls.find((c) => String(c[0]).endsWith('/jobs/job-a') && c[1]);
    expect(detailCall?.[1]?.signal).toBeTruthy();
    // 刷新中仍保留旧值 + 更新中
    expect(host!.textContent).toContain('96.15%');
    expect(host!.textContent).toContain('更新中…');
    await act(async () => { pending.resolve(detail('job-a', 97.25)); await Promise.resolve(); });
    await flush();
    expect(host!.textContent).toContain('97.25%');
    expect(callsFor('/mfu')).toHaveLength(1); // 只有首次加载，不随 detail 刷新触发
    expect(callsFor('/logs')).toHaveLength(0);
  });

  it('15s 限流：15 秒内再次点击不发请求，超过后可再刷新', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    let detailCalls = 0;
    apiFetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith('/mfu')) return mfu;
      if (u.endsWith('/jobs/job-a')) { detailCalls += 1; return detail('job-a', 96.15 + detailCalls); }
      return {};
    });
    await render('job-a');
    expect(detailCalls).toBe(1);
    const refresh = async () => {
      const btn = host!.querySelector('[data-testid="job-gpu-efficiency-refresh"]') as HTMLButtonElement;
      await act(async () => { btn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
      await flush();
    };
    await refresh(); expect(detailCalls).toBe(2);
    vi.spyOn(Date, 'now').mockReturnValue(1_014_000); // 14s
    await refresh(); expect(detailCalls).toBe(2);
    vi.spyOn(Date, 'now').mockReturnValue(1_015_001); // 15s+
    await refresh(); expect(detailCalls).toBe(3);
  });

  it('刷新失败保留旧值并显示失败提示；后续仍可重试', async () => {
    let detailCalls = 0;
    apiFetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith('/mfu')) return mfu;
      if (u.endsWith('/jobs/job-a')) { detailCalls += 1; if (detailCalls === 1) return detail('job-a', 96.15); throw new Error('network'); }
      return {};
    });
    await render('job-a');
    const btn = host!.querySelector('[data-testid="job-gpu-efficiency-refresh"]') as HTMLButtonElement;
    await act(async () => { btn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flush();
    expect(host!.textContent).toContain('96.15%');
    expect(host!.textContent).toContain('读取失败，稍后重试');
    expect(host!.querySelector('[data-testid="job-gpu-efficiency-value"]')?.textContent).toBe('96.15%');
  });

  it('切 jobId：旧任务迟到响应不覆盖新任务值（旧请求 Abort/丢弃）', async () => {
    const aPending = deferred<unknown>();
    apiFetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith('/mfu')) return mfu;
      if (u.endsWith('/jobs/job-a')) return aPending.promise;
      if (u.endsWith('/jobs/job-b')) return detail('job-b', 22);
      return {};
    });
    await render('job-a');
    await act(async () => { root!.render(createElement(JobDrawer, { jobId: 'job-b', onClose: () => {} })); });
    await flush();
    expect(host!.textContent).toContain('22%');
    await act(async () => { aPending.resolve(detail('job-a', 96.15)); await Promise.resolve(); });
    await flush();
    expect(host!.textContent).toContain('22%');
    expect(host!.textContent).not.toContain('96.15%');
  });
});
