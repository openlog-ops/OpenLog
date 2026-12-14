/**
 * 每日使用趋势的日聚合 + 单实例历史聚合（B 批）。
 *
 * 口径（d24 定稿）：
 *   · 天按**北京时间**切（UTC+8），不是 UTC
 *   · 空转 = utilization <= 0（与归因页一致）
 *   · 平均利用率 = 当天所有采样点的平均
 *   · 空转卡数 = 当天各采样时刻「空转卡数」的**平均**（按时刻求平均，不是按序列）
 */
import { describe, it, expect, vi } from 'vitest';
import {
  beijingDayKey, beijingDayStartMs, aggregateOneDay, collectDailyUsage, aggregateHistorySeries,
} from '../usage-daily.js';

describe('北京时间切日', () => {
  it('UTC 16:00 之后算北京时间第二天', () => {
    // 2026-12-14T16:30:00Z = 北京时间 12-15 00:30
    expect(beijingDayKey(Date.parse('2026-12-14T16:30:00.000Z'))).toBe('2026-12-15');
    // 同一时刻再往前 1 小时 = 北京时间 12-14 23:30
    expect(beijingDayKey(Date.parse('2026-12-14T15:30:00.000Z'))).toBe('2026-12-14');
  });

  it('beijingDayStartMs 是 UTC 前一天 16:00Z', () => {
    expect(beijingDayStartMs('2026-12-15')).toBe(Date.parse('2026-12-14T16:00:00.000Z'));
  });
});

describe('aggregateOneDay：两个数', () => {
  it('空转卡数按「每个时刻」求平均，不是按序列', () => {
    const series = [
      { points: [{ ts: 1, value: 0 }, { ts: 2, value: 0 }] },    // 两个时刻都空转
      { points: [{ ts: 1, value: 50 }, { ts: 2, value: 0 }] },   // 只有第二个时刻空转
      { points: [{ ts: 1, value: 10 }, { ts: 2, value: 10 }] },  // 从不空转
    ];
    const r = aggregateOneDay({ series });
    // 时刻1: 1 张空转；时刻2: 2 张空转 → 平均 1.5
    expect(r.idleCards).toBe(1.5);
    // 平均利用率 = (0+0+50+0+10+10)/6 = 11.67
    expect(r.avgUtilization).toBe(11.67);
    expect(r.samples).toBe(6);
    expect(r.seriesCount).toBe(3);
  });

  it('空数据 → avgUtilization null，idleCards 0（不报错）', () => {
    expect(aggregateOneDay({ series: [] })).toEqual({ avgUtilization: null, idleCards: 0, samples: 0, seriesCount: 0 });
  });

  it('NaN 值被跳过，不污染平均值', () => {
    const r = aggregateOneDay({ series: [{ points: [{ ts: 1, value: 'x' }, { ts: 2, value: 10 }] }] });
    expect(r.avgUtilization).toBe(10);
    expect(r.samples).toBe(1);
  });
});

describe('collectDailyUsage：近 N 天按天查', () => {
  it('返回 N 条，按天递增，且窗口互相不重叠（北京日界）', async () => {
    const calls = [];
    const store = { queryRange: vi.fn(async (q) => { calls.push(q); return { series: [] }; }) };
    const now = Date.parse('2026-12-14T03:00:00.000Z');   // 北京 11:00
    const r = await collectDailyUsage({ store, days: 3, nowMs: now });
    expect(r.ok).toBe(true);
    expect(r.items).toHaveLength(3);
    expect(r.items.map((x) => x.day)).toEqual(['2026-12-12', '2026-12-13', '2026-12-14']);
    expect(calls).toHaveLength(3);
    // 相邻两天的窗口不重叠、且第二天起点 = 前一天起点 + 24h
    for (let i = 1; i < calls.length; i += 1) {
      expect(calls[i].start - calls[i - 1].start).toBe(86400_000);
      expect(calls[i - 1].end).toBeLessThan(calls[i].start);
    }
  });

  it('最后一天是「今天」截止到 now，不是整天', async () => {
    const calls = [];
    const store = { queryRange: vi.fn(async (q) => { calls.push(q); return { series: [] }; }) };
    const now = Date.parse('2026-12-14T03:00:00.000Z');
    await collectDailyUsage({ store, days: 1, nowMs: now });
    expect(calls[0].end).toBe(now);
  });

  it('queryRange 抛错时那天的 error 被记下来，其它天仍继续', async () => {
    let n = 0;
    const store = { queryRange: vi.fn(async () => { n += 1; if (n === 1) throw new Error('boom'); return { series: [] }; }) };
    const r = await collectDailyUsage({ store, days: 2, nowMs: Date.parse('2026-12-14T03:00:00.000Z') });
    expect(r.items[0].error).toContain('boom');
    expect(r.items[1].error).toBeUndefined();
  });

  it('days 被夹到 1..30（TSDB 保留期）', async () => {
    const store = { queryRange: vi.fn(async () => ({ series: [] })) };
    const r = await collectDailyUsage({ store, days: 999, nowMs: Date.parse('2026-12-14T03:00:00.000Z') });
    expect(r.items).toHaveLength(30);
    expect(r.days).toBe(30);
  });
});

describe('★aggregateHistorySeries：单实例历史聚合', () => {
  it('按 gpu 拆 + 每个时间点求各卡平均', () => {
    const seriesList = [
      { labels: { gpu: '0' }, points: [{ ts: 100, value: 20 }, { ts: 200, value: 40 }] },
      { labels: { gpu: '1' }, points: [{ ts: 100, value: 10 }, { ts: 200, value: 0 }] },
    ];
    const r = aggregateHistorySeries(seriesList);
    expect(r.points).toEqual([{ ts: 100, value: 15 }, { ts: 200, value: 20 }]);
    expect(r.series).toHaveLength(2);
    expect(r.series.find((s) => s.gpu === '1').points).toHaveLength(2);
  });

  it('空输入不崩', () => {
    expect(aggregateHistorySeries(undefined)).toEqual({ points: [], series: [] });
  });
});
