/**
 * 档位展示工具：P0 紧急 / P1 常规 / 旧 P2 / 旧单默认（不裸显示 P0/P1/P2）。
 */
import { describe, it, expect } from 'vitest';
import { levelLabel, levelZoneLabel, computeDraftTotalCards, evaluatePriorityDraft, type PriorityRules } from '../priority';

const RULES = {
  policyVersion: 'v', quotaId: 'q', gpuType: 'GP7V', applicable: true, p0Available: true,
  levels: [
    { key: 'P0', label: 'P0 紧急', title: 'P0 紧急 · 16 卡预留 + 常规池余量可叠加（最高 88）', zone: 'p0', singleCap: 88, poolCap: 16, description: 'd0' },
    { key: 'P1', label: 'P1 常规', title: 'P1 常规 · 72 卡共享池（默认）', zone: 'normal', singleCap: 72, poolCap: 72, description: 'd1' },
  ],
  zone: { quotaTotal: 96, dswCards: 8, p0Cards: 16, normalPoolCards: 72 },
  singleCap: { P0: 88, P1: 72 }, poolCap: { P0: 16, P1: 72 },
  defaultLevel: 'P1', message: null, notes: [],
} as PriorityRules;

describe('★ 档位标签', () => {
  it('P0/P1 来自规则 label；P2 显示「常规池（P2 旧档）」；缺失显示旧单默认', () => {
    expect(levelLabel('P0', RULES)).toBe('P0 紧急');
    expect(levelLabel('P1', RULES)).toBe('P1 常规');
    expect(levelLabel('P2', RULES)).toBe('常规池（P2 旧档）');
    expect(levelLabel(undefined, RULES)).toBe('常规池（旧单默认）');
    expect(levelLabel('p0', RULES)).toBe('P0 紧急');
  });
  it('无规则时的兜底标签不裸显示：P0 紧急 / P1 常规', () => {
    expect(levelLabel('P0', null)).toBe('P0 紧急');
    expect(levelLabel('P1', null)).toBe('P1 常规');
  });
  it('levelZoneLabel：P0 → P0 预留 + 常规池余量；其它 → 常规池', () => {
    expect(levelZoneLabel('P0')).toBe('P0 预留 + 常规池余量');
    expect(levelZoneLabel('P1')).toBe('常规池');
    expect(levelZoneLabel(undefined)).toBe('常规池');
  });
});

  describe('审批预检辅助（draft 总量/档位上限/超限）', () => {
    it('draft 总量按 override 后的 replicas/gpu 计算；缺失回退原申请', () => {
      expect(computeDraftTotalCards({ replicas: '8', gpu: '11' }, { replicas: 1, gpu: 16 })).toBe(88);
      expect(computeDraftTotalCards({ replicas: '', gpu: '' }, { replicas: 4, gpu: 2 })).toBe(0);
      expect(computeDraftTotalCards(null, { replicas: 4, gpu: 2 })).toBe(8);
    });
    it('P0 16→88 允许（上限 88）；96 超限；P1 72 允许/80 超限；A100/L20 applicable=false 不超限', () => {
      expect(evaluatePriorityDraft(RULES, 'P0', 16)).toEqual({ effectiveLevel: 'P0', cap: 88, over: false });
      expect(evaluatePriorityDraft(RULES, 'P0', 88)).toEqual({ effectiveLevel: 'P0', cap: 88, over: false });
      expect(evaluatePriorityDraft(RULES, 'P0', 96)).toEqual({ effectiveLevel: 'P0', cap: 88, over: true });
      expect(evaluatePriorityDraft(RULES, 'P1', 72)).toEqual({ effectiveLevel: 'P1', cap: 72, over: false });
      expect(evaluatePriorityDraft(RULES, 'P1', 80).over).toBe(true);
      const a100 = { ...RULES, applicable: false, p0Available: false, levels: [], singleCap: {}, poolCap: {}, zone: null };
      expect(evaluatePriorityDraft(a100, 'P0', 96)).toEqual({ effectiveLevel: 'P0', cap: null, over: false });
    });
  });
