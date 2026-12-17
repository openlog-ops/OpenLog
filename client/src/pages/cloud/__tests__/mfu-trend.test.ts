import { describe, it, expect } from 'vitest';
import { STAGE_COLORS, splitSeriesByGap, fmtTrendValue } from '../mfuTrend';

describe('T4 mfuTrend 纯函数', () => {
  it('缺口 > max(2.5×中位间隔, 10min) 才断线；不补点', () => {
    const pts = [
      { ts: 0, value: 1 }, { ts: 300000, value: 2 }, { ts: 600000, value: 3 }, { ts: 1800000, value: 4 },
    ];
    const segs = splitSeriesByGap(pts);
    expect(segs.length).toBe(2);
    expect(segs[0].map((p) => p.ts)).toEqual([0, 300000, 600000]);
    expect(segs[1].map((p) => p.ts)).toEqual([1800000]);
    // 连续点不断
    expect(splitSeriesByGap(pts.slice(0, 3)).length).toBe(1);
    // 空/非法点被过滤
    expect(splitSeriesByGap([{ ts: Number.NaN, value: 1 }, { ts: 0, value: Number.POSITIVE_INFINITY }])).toEqual([]);
  });
  it('固定色板 4 色；数值格式 mfu/tokens', () => {
    expect(STAGE_COLORS.length).toBe(4);
    expect(new Set(STAGE_COLORS).size).toBe(4);
    expect(fmtTrendValue('mfu', 3.37)).toBe('3.4%');
    expect(fmtTrendValue('tokensPerSecond', 1234)).toBe('1.2k');
  });
});
