/**
 * 开发机日报：只读、只报、不处置。
 *
 * 决策 6 的边界必须被测试守住：报告里**不能**出现「已停止 / 将停止」之类动作，
 * 也不能因为某台设备读不到就整份失败。
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../quota.js', () => ({ listQuotaWorkloads: vi.fn() }));
vi.mock('../dsw.js', () => ({ getIdleInstanceCuller: vi.fn() }));
vi.mock('../attribution-live.js', () => ({ getAttribution: vi.fn() }));

const { collectDswUsage, buildDswDailyReport, humanMinutes } = await import('../dsw-daily-report.js');
const quota = await import('../quota.js');
const dsw = await import('../dsw.js');
const attr = await import('../attribution-live.js');

describe('humanMinutes', () => {
  it('分钟/小时转换', () => {
    expect(humanMinutes(45)).toBe('45 分钟');
    expect(humanMinutes(185)).toBe('3 小时 5 分钟');
    expect(humanMinutes(120)).toBe('2 小时');
    expect(humanMinutes(null)).toBe('—');
  });
});

describe('collectDswUsage', () => {
  it('只取 DSW，跳过 DLC', async () => {
    quota.listQuotaWorkloads.mockResolvedValue({
      ok: true,
      workloads: [
        { id: 'dsw-a', type: 'dsw', name: 'dev-a', gpuCards: 2, user: 'AliyunReservedSSO-mt-pai-dev-zengtao(Role)' },
        { id: 'dlc-b', type: 'dlc', name: 'train', gpuCards: 16 },
      ],
    });
    dsw.getIdleInstanceCuller.mockResolvedValue({ ok: true, body: { IdleTimeInMinutes: 185 } });
    attr.getAttribution.mockResolvedValue({ ok: true, byWorkload: [{ workloadId: 'dsw-a', avgUtilization: 3, idleCards: 2 }] });
    const r = await collectDswUsage({ credentials: {}, regionId: 'r', quotaId: 'q' });
    expect(r.ok).toBe(true);
    expect(r.rows).toHaveLength(1);
    expect(r.totalCards).toBe(2);
    expect(r.rows[0]).toMatchObject({ name: 'dev-a', idleMinutes: 185, avgUtilization: 3 });
  });

  it('单台闲置读取失败不影响整份', async () => {
    quota.listQuotaWorkloads.mockResolvedValue({
      ok: true,
      workloads: [{ id: 'dsw-a', type: 'dsw', name: 'a', gpuCards: 1 }, { id: 'dsw-b', type: 'dsw', name: 'b', gpuCards: 1 }],
    });
    dsw.getIdleInstanceCuller
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ ok: true, body: { IdleTimeInMinutes: 10 } });
    attr.getAttribution.mockResolvedValue({ ok: false });
    const r = await collectDswUsage({ credentials: {}, regionId: 'r', quotaId: 'q' });
    expect(r.ok).toBe(true);
    expect(r.rows).toHaveLength(2);
    expect(r.rows.find(x => x.name === 'a').idleMinutes).toBeNull();
  });
});

describe('buildDswDailyReport', () => {
  it('输出表头与合计，且不含任何停止动作', () => {
    const usage = {
      totalCards: 3,
      rows: [
        { name: 'dev-a', user: 'AliyunReservedSSO-mt-pai-dev-zengtao(Role)', gpuCards: 2, idleMinutes: 185, avgUtilization: 3 },
        { name: 'dev-b', user: '项泽凯', gpuCards: 1, idleMinutes: null, avgUtilization: null },
      ],
    };
    const { title, markdown } = buildDswDailyReport(usage, { ymd: '2026-12-11' });
    expect(title).toContain('2026-12-11');
    expect(markdown).toContain('共 **2 台**');
    expect(markdown).toContain('3 卡');
    expect(markdown).toContain('zengtao');   // 长用户名取末段
    expect(markdown).toContain('3 小时 5 分钟');
    // 只报不处置：不得出现停止类字眼
    expect(markdown).not.toMatch(/已停止|将停止|已回收|已关闭该实例/);
  });

  it('没有开发机时给出空态', () => {
    const { markdown } = buildDswDailyReport({ rows: [], totalCards: 0 }, { ymd: '2026-12-11' });
    expect(markdown).toContain('没有运行中的开发机');
  });
});
