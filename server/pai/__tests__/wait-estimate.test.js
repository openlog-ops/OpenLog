/**
 * 等待时间预估（P2-2）。
 *
 * 这里最重要的是**不要给假数**：
 * 样本不足时说「无法估算」，而不是拿 3 个样本算个中位数糊弄人。
 * 排队时长直接影响用户要不要改提交时间，编一个数字代价很高。
 */
import { describe, it, expect } from 'vitest';
import {
  cardBucket, collectWaitSamples, estimateWait, describeWait, MIN_SAMPLES,
} from '../wait-estimate.js';

const job = (id, cards, waitMinutes, { type = 'DLC', omit } = {}) => {
  const created = new Date('2026-12-10T00:00:00Z');
  const started = new Date(created.getTime() + waitMinutes * 60000);
  const j = {
    JobId: id,
    JobType: type,
    GmtCreateTime: created.toISOString(),
    GmtStartTime: started.toISOString(),
    ResourceConfig: { GPU: cards },
  };
  if (omit) delete j[omit];
  return j;
};

describe('卡数分档', () => {
  it('同档位归到一起', () => {
    expect(cardBucket(1)).toBe('1');
    expect(cardBucket(2)).toBe('2');
    expect(cardBucket(3)).toBe('4');
    expect(cardBucket(8)).toBe('8');
    expect(cardBucket(16)).toBe('16');
    expect(cardBucket(24)).toBe('32+');
  });
});

describe('样本收集', () => {
  it('只收有创建与开始时间的作业', () => {
    const s = collectWaitSamples([
      job('a', 8, 60),
      job('b', 8, 60, { omit: 'GmtStartTime' }),   // 还没开始跑
      job('c', 8, 60, { omit: 'GmtCreateTime' }),
    ], { cards: 8 });
    expect(s).toHaveLength(1);
    expect(s[0].jobId).toBe('a');
  });

  it('负等待（时间字段错乱）被跳过而不是当成 0', () => {
    const bad = job('x', 8, 60);
    bad.GmtStartTime = new Date('2026-12-09T00:00:00Z').toISOString(); // 早于创建
    expect(collectWaitSamples([bad], { cards: 8 })).toHaveLength(0);
  });

  it('只匹配同卡数档', () => {
    const s = collectWaitSamples([job('a', 8, 60), job('b', 2, 60)], { cards: 8 });
    expect(s.map((x) => x.jobId)).toEqual(['a']);
  });

  it('可按类型筛选', () => {
    const s = collectWaitSamples([job('a', 8, 60, { type: 'DLC' }), job('b', 8, 60, { type: 'DSW' })], { cards: 8, type: 'DLC' });
    expect(s.map((x) => x.jobId)).toEqual(['a']);
  });
});

describe('估算', () => {
  it('样本不足时明确说无法估算', () => {
    const jobs = [job('a', 8, 60), job('b', 8, 90)];
    const r = estimateWait(jobs, { cards: 8 });
    expect(r.available).toBe(false);
    expect(r.samples).toBe(2);
    expect(r.reason).toMatch(/少于 5 个|无法给出/);
  });

  it('样本够时给中位数与四分位', () => {
    const jobs = [30, 60, 90, 120, 300, 600].map((m, i) => job(`j${i}`, 8, m));
    const r = estimateWait(jobs, { cards: 8 });
    expect(r.available).toBe(true);
    expect(r.samples).toBe(6);
    expect(r.medianMinutes).toBeGreaterThan(90);
    expect(r.medianMinutes).toBeLessThan(300);
    expect(r.p25Minutes).toBeLessThanOrEqual(r.medianMinutes);
    expect(r.p75Minutes).toBeGreaterThanOrEqual(r.medianMinutes);
  });

  it('中位数是真实样本值，不是平均值（不会被极端值拉走）', () => {
    // 五个样本里有一个 100 小时的离群值
    const jobs = [10, 20, 30, 40, 6000].map((m, i) => job(`j${i}`, 8, m));
    const r = estimateWait(jobs, { cards: 8 });
    expect(r.medianMinutes).toBe(30);
  });

  it('结论永远带「不代表承诺」的注脚', () => {
    const jobs = [30, 60, 90, 120, 300].map((m, i) => job(`j${i}`, 8, m));
    expect(estimateWait(jobs, { cards: 8 }).note).toMatch(/不代表/);
  });

  it('空输入不崩，返回不可用', () => {
    expect(estimateWait([], { cards: 8 }).available).toBe(false);
    expect(estimateWait(null, { cards: 8 }).available).toBe(false);
  });
});

describe('人话描述', () => {
  it('不可用时给出原因', () => {
    const r = estimateWait([job('a', 8, 60)], { cards: 8 });
    expect(describeWait(r)).toMatch(/无法估算|样本/);
  });

  it('可用时给出样本量与四分位区间', () => {
    const jobs = [30, 60, 90, 120, 300].map((m, i) => job(`j${i}`, 8, m));
    const text = describeWait(estimateWait(jobs, { cards: 8 }));
    expect(text).toMatch(/5 个样本/);
    expect(text).toMatch(/四分位/);
    expect(text).toMatch(/不能当作.*承诺/);
  });

  it('小时级显示用小时，分钟级用分钟', () => {
    const long = [120, 180, 240, 300, 600].map((m, i) => job(`j${i}`, 8, m));
    expect(describeWait(estimateWait(long, { cards: 8 }))).toMatch(/小时/);
  });
});
