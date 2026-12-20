/**
 * 档位展示工具：P0 紧急 / P1 常规 / 旧 P2 / 旧单默认（不裸显示 P0/P1/P2）。
 */
import { describe, it, expect } from 'vitest';
import { levelLabel, levelZoneLabel, type PriorityRules } from '../priority';

const RULES = {
  policyVersion: 'v', quotaId: 'q', gpuType: 'GP7V', applicable: true, p0Available: true,
  levels: [
    { key: 'P0', label: 'P0 紧急', title: 'P0 紧急 · 16 卡预留 + 常规池余量可叠加（最高 88）', zone: 'p0', singleCap: 88, poolCap: 88, description: 'd0' },
    { key: 'P1', label: 'P1 常规', title: 'P1 常规 · 72 卡共享池（默认）', zone: 'normal', singleCap: 72, poolCap: 72, description: 'd1' },
  ],
  zone: { quotaTotal: 96, dswCards: 8, p0Cards: 16, normalPoolCards: 72 },
  singleCap: { P0: 88, P1: 72 }, poolCap: { P0: 88, P1: 72 },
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
