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
  deleteIdleInstanceCuller: vi.fn(),
}));

const { runCullerSweep, normalizeCullerPolicy, thresholdsFor } = await import('../culler-scheduler.js');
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
    // 默认不自动停：DSW 写代码时 GPU 恒 0%，按利用率回收必然误杀
    expect(p.maxIdleTimeInMinutes).toBe(525600);
  });

  /**
   * 回归：PAI 的闲置判定是「任一维度低于阈值」（OR），不是「两个都低」（AND）。
   * 0 在 OR 下恒假 = 关闭该维度。默认把 CPU 关掉、只认 GPU，
   * 否则 GPU 满载（40–95%）但 CPU 低的训练任务会从启动起就被判闲置，
   * 120 分钟准点被停（243 上 LiuZezhou20261112 的实际事故）。
   */
  it('默认关闭 CPU 判据、只认 GPU', () => {
    const p = normalizeCullerPolicy();
    expect(p.cpuPercentThreshold).toBe(0);
    expect(p.gpuPercentThreshold).toBe(10);
  });

  it('0 是合法值，不能被默认值吃掉', () => {
    const p = normalizeCullerPolicy({ cpuPercentThreshold: 0, gpuPercentThreshold: 0 });
    expect(p.cpuPercentThreshold).toBe(0);
    expect(p.gpuPercentThreshold).toBe(0);
  });

  it('百分比阈值夹到 0..100', () => {
    expect(normalizeCullerPolicy({ cpuPercentThreshold: 150 }).cpuPercentThreshold).toBe(100);
    expect(normalizeCullerPolicy({ gpuPercentThreshold: -5 }).gpuPercentThreshold).toBe(0);
    expect(normalizeCullerPolicy({ cpuPercentThreshold: 33.7 }).cpuPercentThreshold).toBe(33);
  });

  it('非法数值回落默认，不产生 NaN', () => {
    const p = normalizeCullerPolicy({ intervalMinutes: 'abc', maxIdleTimeInMinutes: NaN });
    expect(p.intervalMinutes).toBe(10);
    expect(p.maxIdleTimeInMinutes).toBe(525600);
  });

  it('enabled=false 时明确关闭', () => {
    expect(normalizeCullerPolicy({ enabled: false }).enabled).toBe(false);
  });
});

describe('runCullerSweep · 阈值护栏', () => {
  it('两个维度都是 0 时跳过整轮，不请求上游', async () => {
    const r = await runCullerSweep({
      ...BASE, policy: { cpuPercentThreshold: 0, gpuPercentThreshold: 0 }, logger: SILENT,
    });
    expect(r.disabled).toBe(true);
    expect(r.reason).toContain('都为 0');
    expect(quota.listQuotaWorkloads).not.toHaveBeenCalled();
  });
});

describe('runCullerSweep · 幂等', () => {
  it('已配置的实例一律不动（尊重用户手工调的阈值）', async () => {
    wl([{ id: 'dsw-a', type: 'dsw', name: 'A' }]);
    dsw.getInstance.mockResolvedValue({
      ok: true,
      body: { InstanceName: 'A', IdleInstanceCuller: { MaxIdleTimeInMinutes: 30 } },
    });
    const r = await runCullerSweep({ ...BASE, policy: { enforceExisting: false }, logger: SILENT });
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

  it('下发的阈值来自 policy（GPU 实例）', async () => {
    wl([{ id: 'dsw-d', type: 'dsw', gpuCards: 4 }]);
    dsw.getInstance.mockResolvedValue({ ok: true, body: { IdleInstanceCuller: null } });
    dsw.createIdleInstanceCuller.mockResolvedValue({ ok: true });
    await runCullerSweep({ ...BASE, policy: { cpuPercentThreshold: 5, gpuPercentThreshold: 3, maxIdleTimeInMinutes: 60 }, logger: SILENT });
    expect(dsw.createIdleInstanceCuller).toHaveBeenCalledWith(false, expect.objectContaining({
      cpuPercentThreshold: 5, gpuPercentThreshold: 3, maxIdleTimeInMinutes: 60,
    }));
  });
});

describe('thresholdsFor · 按实例类型选阈值', () => {
  /**
   * 回归：PAI 对非 GPU 实例强制要求 CPU 阈值 > 0 ——
   * 给 cpu-code（32 核 0 卡）下发 cpu=0 会直接 400 ValidationError。
   * 所以纯 CPU 实例必须走另一套：cpu 保持 > 0，靠拉长闲置时长保命。
   */
  it('GPU 实例：关 CPU 判据、只认 GPU', () => {
    const p = normalizeCullerPolicy();
    expect(thresholdsFor({ gpuCards: 2 }, p)).toEqual({
      cpuPercentThreshold: 0, gpuPercentThreshold: 10, maxIdleTimeInMinutes: 525600,
    });
  });

  it('纯 CPU 实例：CPU 阈值必须 > 0，且闲置时长放宽到 24h', () => {
    const p = normalizeCullerPolicy();
    const t = thresholdsFor({ gpuCards: 0 }, p);
    expect(t.cpuPercentThreshold).toBeGreaterThan(0);
    expect(t.gpuPercentThreshold).toBe(0);
    expect(t.maxIdleTimeInMinutes).toBe(525600);
  });

  it('gpuCards 缺失按纯 CPU 处理（保守：不会因 cpu=0 被拒）', () => {
    expect(thresholdsFor({}, normalizeCullerPolicy()).cpuPercentThreshold).toBeGreaterThan(0);
  });

  it('cpuOnlyCpuPercentThreshold 传 0 会被夹到 1（PAI 不接受 0）', () => {
    expect(normalizeCullerPolicy({ cpuOnlyCpuPercentThreshold: 0 }).cpuOnlyCpuPercentThreshold).toBe(1);
  });
});

describe('runCullerSweep · 收敛已有配置', () => {
  it('已存在但阈值不一致 → 删掉重建为策略值', async () => {
    wl([{ id: 'dsw-old', type: 'dsw', gpuCards: 2, name: 'old' }]);
    dsw.getInstance.mockResolvedValue({
      ok: true,
      body: { InstanceName: 'old', IdleInstanceCuller: { CpuPercentThreshold: 20, GpuPercentThreshold: 0, MaxIdleTimeInMinutes: 120 } },
    });
    dsw.deleteIdleInstanceCuller.mockResolvedValue({ ok: true });
    dsw.createIdleInstanceCuller.mockResolvedValue({ ok: true });
    const r = await runCullerSweep({ ...BASE, logger: SILENT });
    expect(dsw.deleteIdleInstanceCuller).toHaveBeenCalled();
    expect(dsw.createIdleInstanceCuller).toHaveBeenCalledWith(false, expect.objectContaining({
      instanceId: 'dsw-old', cpuPercentThreshold: 0, gpuPercentThreshold: 10, maxIdleTimeInMinutes: 525600,
    }));
    expect(r.converged).toBe(1);
  });

  it('已存在且与策略一致 → 不重复下发', async () => {
    wl([{ id: 'dsw-same', type: 'dsw', gpuCards: 2 }]);
    dsw.getInstance.mockResolvedValue({
      ok: true,
      body: { IdleInstanceCuller: { CpuPercentThreshold: 0, GpuPercentThreshold: 10, MaxIdleTimeInMinutes: 525600 } },
    });
    const r = await runCullerSweep({ ...BASE, logger: SILENT });
    expect(r.alreadyConfigured).toBe(1);
    expect(r.converged).toBe(0);
    expect(dsw.deleteIdleInstanceCuller).not.toHaveBeenCalled();
  });
});
