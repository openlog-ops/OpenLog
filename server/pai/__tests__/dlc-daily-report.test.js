import { describe, it, expect } from 'vitest';
import { buildDlcDailyReport } from '../dlc-daily-report.js';

describe('DLC 训练日报', () => {
  it('输出活跃 DLC、GPU 利用率和 PERF/MFU 状态，并明确不自动停止', () => {
    const report = buildDlcDailyReport({
      totalCards: 16, running: 1, queued: 1,
      rows: [
        { jobId: 'dlc-a', name: 'train-a', user: 'developer-role', status: 'Running', gpuCards: 8, avgUtilization: 72.4, mfu: '有', createdAt: '2026-12-29T01:00:00Z' },
        { jobId: 'dlc-b', name: 'train-b', user: 'user-b', status: 'Queuing', gpuCards: 8, avgUtilization: null, mfu: '—', createdAt: '2026-12-29T02:00:00Z' },
      ],
    }, { ymd: '2026-12-29' });
    expect(report.title).toBe('DLC 训练日报 · 2026-12-29');
    expect(report.markdown).toContain('活跃 DLC **2 个**');
    expect(report.markdown).toContain('train-a');
    expect(report.markdown).toContain('train-b');
    expect(report.markdown).toContain('72%');
    expect(report.markdown).toContain('MFU 状态');
    expect(report.markdown).toContain('不自动停止训练任务');
  });

  it('没有活跃 DLC 时仍生成日报', () => {
    const report = buildDlcDailyReport({ rows: [], totalCards: 0, running: 0, queued: 0 }, { ymd: '2026-12-29' });
    expect(report.markdown).toContain('当前没有活跃 DLC 训练任务');
  });
});
