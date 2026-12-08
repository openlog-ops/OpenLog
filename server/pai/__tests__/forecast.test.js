/**
 * 资源需求预估。
 *
 * 最重要的两条不变量：
 *   1. **利用率 < 5% 时不给缩减建议** —— 那可能只是任务在冷启动，
 *      硬给「建议 1 卡」会把人劝退，而真相是它刚开始跑
 *   2. **没有数据时不臆测** —— 原样返回申请量，标记低置信度
 */
import { describe, it, expect } from 'vitest';
import { analyzeUtilization, suggestCards, profileByUser, estimateHeadroom } from '../forecast.js';

describe('analyzeUtilization', () => {
  it('剔除冷启动段后算稳态', () => {
    // 前 6 个点 3%，后 24 个点 22%
    const pts = Array.from({ length: 30 }, (_, i) => ({ ts: i, value: i < 6 ? 3 : 22 }));
    const a = analyzeUtilization(pts);
    expect(a.coldStartAvg).toBeLessThan(5);
    expect(a.steadyAvg).toBeCloseTo(22, 0);
    expect(a.reliable).toBe(true);
  });

  it('空序列不抛错', () => {
    const a = analyzeUtilization([]);
    expect(a.samples).toBe(0);
    expect(a.reliable).toBe(false);
  });

  it('样本太少时标记不可信', () => {
    const a = analyzeUtilization([{ ts: 1, value: 30 }]);
    expect(a.reliable).toBe(false);
  });
});

describe('suggestCards · 保守原则', () => {
  it('8 卡 @ 22% → 建议 2 卡', () => {
    const s = suggestCards(8, 22);
    expect(s.suggestedCards).toBe(2);
    expect(s.wasteCards).toBe(6);
  });

  it('利用率 < 5% 时不建议缩减（可能只是冷启动）', () => {
    const s = suggestCards(8, 0);
    expect(s.suggestedCards).toBe(8);
    expect(s.wasteCards).toBe(0);
    expect(s.confidence).toBe('low');
    expect(s.reason).toContain('冷启动');
  });

  it('3& 也不行（边界）', () => {
    const s = suggestCards(16, 3);
    expect(s.wasteCards).toBe(0);
  });

  it('利用率高时不建议缩减', () => {
    const s = suggestCards(8, 90);
    expect(s.suggestedCards).toBe(8);
    expect(s.wasteCards).toBe(0);
  });

  it('0 卡任务不产生负值', () => {
    const s = suggestCards(0, 50);
    expect(s.suggestedCards).toBe(0);
    expect(s.wasteCards).toBe(0);
  });
});

describe('profileByUser', () => {
  it('按人聚合申请与实际，算出可回收卡数', () => {
    const r = profileByUser([
      { user: '张三', gpuCards: 8, steadyUtilization: 22, type: 'dlc' },
      { user: '张三', gpuCards: 4, steadyUtilization: 60, type: 'dlc' },
      { user: '李四', gpuCards: 2, steadyUtilization: null, type: 'dsw' },
    ]);
    const zhang = r.find((u) => u.user === '张三');
    expect(zhang.tasks).toBe(2);
    expect(zhang.requestedCards).toBe(12);
    // 8@22% → 2，4@60% → 3（round(4*60/75)=3）
    expect(zhang.effectiveCards).toBe(5);
    expect(zhang.reclaimableCards).toBe(7);
    expect(zhang.dataCoverage).toBe(1);
  });

  it('没数据的任务按申请量计入（不冤枉人）', () => {
    const r = profileByUser([{ user: '王五', gpuCards: 8, steadyUtilization: null, type: 'dsw' }]);
    expect(r[0].effectiveCards).toBe(8);
    expect(r[0].reclaimableCards).toBe(0);
    expect(r[0].dataCoverage).toBe(0);
  });

  it('按可回收卡数降序', () => {
    const r = profileByUser([
      { user: 'A', gpuCards: 8, steadyUtilization: 60, type: 'dlc' },
      { user: 'B', gpuCards: 16, steadyUtilization: 20, type: 'dlc' },
    ]);
    expect(r[0].user).toBe('B');
  });
});

describe('estimateHeadroom', () => {
  it('算名义空闲与可腾空间', () => {
    const h = estimateHeadroom({
      totalCards: 96, allocatedCards: 89,
      workloads: [
        { gpuCards: 16, steadyUtilization: 57 },   // → 12
        { gpuCards: 8, steadyUtilization: 22 },    // → 2
        { gpuCards: 4, steadyUtilization: 0 },     // → 4（不建议缩减）
      ],
    });
    expect(h.requestedCards).toBe(28);
    expect(h.effectiveCards).toBe(18);
    expect(h.reclaimableIfRightSized).toBe(10);
    expect(h.freeCards).toBe(7);
    expect(h.dataCoverage).toBeCloseTo(2 / 3, 2);
  });

  it('配额未知时不产生负数', () => {
    const h = estimateHeadroom({ totalCards: 0, allocatedCards: 10, workloads: [] });
    expect(h.freeCards).toBe(0);
  });
});

describe('buildSchedulePlans · 不可释放的闲置必须可见', () => {
  it('DLC 的空转卡不计入可释放，但要单独统计', async () => {
    const { buildSchedulePlans } = await import('../orchestrator.js');
    const r = buildSchedulePlans({
      nodes: [{ node: 'n1', freeCards: 2, freeCpu: 10, freeMemGiB: 40, totalCards: 16 }],
      workloads: [
        // DSW：利用率低 → 可释放
        { workloadId: 'dsw-a', workloadName: 'A', userName: '张三', workloadType: 'dsw', cards: 4, idleMinutes: 1440, node: 'n1', idleCards: 4 },
        // DLC：有 5 卡空转 → 不可释放，但要统计
        { workloadId: 'dlc-b', workloadName: 'B', userName: '李四', workloadType: 'dlc', cards: 16, idleMinutes: 1440, node: 'n1', idleCards: 5, avgUtilization: 16 },
      ],
      queue: [],
    });
    expect(r.summary.idleWorkloads).toBe(1);          // 只有 DSW
    expect(r.summary.idleCards).toBe(4);
    expect(r.summary.unreleasableWorkloads).toBe(1);  // DLC
    expect(r.summary.unreleasableIdleCards).toBe(5);  // 5 卡空转被看见
    // DLC 不产生任何可执行方案
    expect(r.plans.every((p) => p.kind !== 'release' || !p.id.includes('dlc-b'))).toBe(true);
  });

  it('没有可释放也没有队列时，方案为空但 summary 仍报出 DLC 空转', async () => {
    const { buildSchedulePlans } = await import('../orchestrator.js');
    const r = buildSchedulePlans({
      nodes: [{ node: 'n1', freeCards: 8, freeCpu: 100, freeMemGiB: 500, totalCards: 16 }],
      workloads: [{ workloadId: 'dlc-x', workloadType: 'dlc', cards: 8, idleMinutes: 1440, idleCards: 3, avgUtilization: 10 }],
      queue: [],
    });
    expect(r.plans).toHaveLength(0);
    expect(r.summary.idleWorkloads).toBe(0);
    expect(r.summary.unreleasableIdleCards).toBe(3);
  });
});
