/**
 * 闲置自动停止的自动巡检。
 *
 * 核心不变量：**幂等**。巡检每 10 分钟跑一次，同一批实例会被反复看到，
 * 所以必须先读 IdleInstanceCuller、已配置的跳过 —— 否则会把用户手工调过的
 * 阈值覆盖掉。这条比「能配置上」更重要。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../quota.js', () => ({
  listQuotaWorkloads: vi.fn(),
}));
vi.mock('../dsw.js', () => ({
  getInstance: vi.fn(),
  createIdleInstanceCuller: vi.fn(),
}));

const { runCullerSweep, normalizeCullerPolicy } = await import('../culler-scheduler.js');
const quota = await import('../quota.js');
const dsw = await import('../dsw.js');

const BASE = { credentials: { accessKeyId: 'a', accessKeySecret: 'b' }, regionId: 'r', quotaId: 'q', workspaceId: 'w' };
const SILENT = { info: () => {}, warn: () => {} };

afterEach(() => { vi.clearAllMocks(); });

function wl(list) {
  quota.listQuotaWorkloads.mockResolvedValue({ ok: true, workloads: list });
}

describe('normalizeCullerPolicy', () => {
  it('缺省值合理', () => {
    const p = normalizeCullerPolicy();
    expect(p.enabled).toBe(true);
    expect(p.intervalMinutes).toBe(10);
    expect(p.maxIdleTimeInMinutes).toBe(120);
  });

  it('非法数值回落默认，不产生 NaN', () => {
    const p = normalizeCullerPolicy({ intervalMinutes: 'abc', maxIdleTimeInMinutes: NaN });
    expect(p.intervalMinutes).toBe(10);
    expect(p.maxIdleTimeInMinutes).toBe(120);
  });

  it('enabled=false 时明确关闭', () => {
    expect(normalizeCullerPolicy({ enabled: false }).enabled).toBe(false);
  });
});

describe('runCullerSweep · 幂等', () => {
  it('已配置的实例一律不动（尊重用户手工调的阈值）', async () => {
    wl([{ id: 'dsw-a', type: 'dsw', name: 'A' }]);
    dsw.getInstance.mockResolvedValue({
      ok: true,
      body: { InstanceName: 'A', IdleInstanceCuller: { MaxIdleTimeInMinutes: 30 } },
    });
    const r = await runCullerSweep({ ...BASE, logger: SILENT });
    expect(r.alreadyConfigured).toBe(1);
    expect(r.newlyConfigured).toBe(0);
    expect(dsw.createIdleInstanceCuller).not.toHaveBeenCalled();
  });

  it('未配置的才下发', async () => {
    wl([{ id: 'dsw-b', type: 'dsw', name: 'B' }]);
    dsw.getInstance.mockResolvedValue({
      ok: true, body: { InstanceName: 'B', RequestedResource: { GPU: '4' }, UserName: '王骁', IdleInstanceCuller: null },
    });
    dsw.createIdleInstanceCuller.mockResolvedValue({ ok: true, status: 200 });
    const r = await runCullerSweep({ ...BASE, logger: SILENT });
    expect(r.newlyConfigured).toBe(1);
    expect(r.applied[0]).toMatchObject({ instanceId: 'dsw-b', gpuCards: 4, userName: '王骁' });
  });

  it('DLC 一律跳过——停了会丢训练进度', async () => {
    wl([
      { id: 'dlc-x', type: 'dlc', name: 'train' },
      { id: 'dsw-c', type: 'dsw', name: 'C' },
    ]);
    dsw.getInstance.mockResolvedValue({ ok: true, body: { IdleInstanceCuller: null } });
    dsw.createIdleInstanceCuller.mockResolvedValue({ ok: true });
    const r = await runCullerSweep({ ...BASE, logger: SILENT });
    expect(r.skippedDlc).toBe(1);
    expect(r.scanned).toBe(1);
  });

  it('单个实例读取失败不中断整轮', async () => {
    wl([{ id: 'dsw-1', type: 'dsw' }, { id: 'dsw-2', type: 'dsw' }]);
    dsw.getInstance
      .mockResolvedValueOnce({ ok: false, code: 'NoPermissionError', error: 'x' })
      .mockResolvedValueOnce({ ok: true, body: { IdleInstanceCuller: null } });
    dsw.createIdleInstanceCuller.mockResolvedValue({ ok: true });
    const r = await runCullerSweep({ ...BASE, logger: SILENT });
    expect(r.failed).toBe(1);
    expect(r.newlyConfigured).toBe(1);   // 第二个仍然处理了
  });

  it('关闭时直接返回，不请求任何接口', async () => {
    const r = await runCullerSweep({ ...BASE, policy: { enabled: false }, logger: SILENT });
    expect(r.disabled).toBe(true);
    expect(quota.listQuotaWorkloads).not.toHaveBeenCalled();
  });

  it('下发的阈值来自 policy', async () => {
    wl([{ id: 'dsw-d', type: 'dsw' }]);
    dsw.getInstance.mockResolvedValue({ ok: true, body: { IdleInstanceCuller: null } });
    dsw.createIdleInstanceCuller.mockResolvedValue({ ok: true });
    await runCullerSweep({ ...BASE, policy: { cpuPercentThreshold: 5, gpuPercentThreshold: 3, maxIdleTimeInMinutes: 60 }, logger: SILENT });
    expect(dsw.createIdleInstanceCuller).toHaveBeenCalledWith(false, expect.objectContaining({
      cpuPercentThreshold: 5, gpuPercentThreshold: 3, maxIdleTimeInMinutes: 60,
    }));
  });
});
