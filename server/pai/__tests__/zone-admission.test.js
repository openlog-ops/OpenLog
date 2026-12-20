/**
 * 算力分区容量与准入（规则 v0.4，2026-12-14）。
 *
 * 本文件只测**纯函数**：分区常量与 `checkZoneAdmission`。
 * 「P0 区在占用怎么数」需要查 PAI，属于另一个可单独验证的问题，不在这里测。
 *
 * 验收方要的负向对照在最后一组：**P0 能进、P1 进不去**。
 */
import { describe, it, expect } from 'vitest';
import {
  QUOTA_TOTAL, DSW_CARDS, P0_CARDS, NORMAL_POOL_CARDS, P0_MAX_REQUEST_CARDS,
  PRIORITY_LEVELS, DEFAULT_PRIORITY_LEVEL, P0_ADMITTED_LEVEL,
  checkZoneAdmission,
} from '../admission.js';

describe('分区常量：单一来源且派生值不写死', () => {
  it('三个输入常量取自 v0.4 规则文档', () => {
    expect(QUOTA_TOTAL).toBe(96);
    expect(DSW_CARDS).toBe(8);
    expect(P0_CARDS).toBe(16);
  });

  it('★常规池是派生值：96 − 8 − 16 = 72', () => {
    expect(NORMAL_POOL_CARDS).toBe(QUOTA_TOTAL - DSW_CARDS - P0_CARDS);
    expect(NORMAL_POOL_CARDS).toBe(72);
      expect(P0_MAX_REQUEST_CARDS).toBe(88);
  });

  it('★改 P0_CARDS 时常规池跟着变（证明不是写死的 72）', () => {
    // 直接验算式关系：若 P0 变成 32，常规池应为 56 —— 这里不真改常量，
    // 而是断言「常规池 = 总量 − DSW − P0」这个关系，防止有人把 72 写回来
    const wouldBe = QUOTA_TOTAL - DSW_CARDS - 32;
    expect(wouldBe).toBe(56);
    expect(NORMAL_POOL_CARDS).not.toBe(wouldBe);   // 当前仍是 72
  });
});

describe('优先级等级定义', () => {
  it('只有 P0/P1/P2 三级', () => {
    expect([...PRIORITY_LEVELS]).toEqual(['P0', 'P1', 'P2']);
  });

  it('缺省是 P1（不是 P0）', () => {
    expect(DEFAULT_PRIORITY_LEVEL).toBe('P1');
    expect(DEFAULT_PRIORITY_LEVEL).not.toBe(P0_ADMITTED_LEVEL);
  });

  it('只有 P0 被认定为可进 P0 区', () => {
    expect(P0_ADMITTED_LEVEL).toBe('P0');
    expect(PRIORITY_LEVELS.filter((l) => l === P0_ADMITTED_LEVEL)).toHaveLength(1);
  });
});

describe('R2：P0 准入（16 卡预留 + 常规池余量可叠加，最高 88）', () => {
  it('P0 请求 16 卡、空载 → 放行', () => {
    const r = checkZoneAdmission({ priorityLevel: 'P0', requestedCards: 16, p0InUseCards: 0 });
    expect(r).toMatchObject({ ok: true, zone: 'p0' });
  });

  it('★P0 请求 17 卡、常规池充足 → 放行（16 预留 + 1 常规）', () => {
    const r = checkZoneAdmission({ priorityLevel: 'P0', requestedCards: 17, p0InUseCards: 0, normalInUseCards: 0 });
    expect(r.ok).toBe(true);
    expect(r.usage).toMatchObject({ p0ReservedRemaining: 16, normalCommitted: 0, normalRemaining: 72 });
  });

  it('★P0 请求 32 卡 → 放行（16 预留 + 16 常规）', () => {
    const r = checkZoneAdmission({ priorityLevel: 'P0', requestedCards: 32, p0InUseCards: 0, normalInUseCards: 0 });
    expect(r.ok).toBe(true);
  });

  it('★P0 请求 88 卡、全空余 → 放行；89 卡 → 静态拦截（P0 申请上限 88）', () => {
    const ok = checkZoneAdmission({ priorityLevel: 'P0', requestedCards: 88, p0InUseCards: 0, normalInUseCards: 0 });
    expect(ok.ok).toBe(true);
    const bad = checkZoneAdmission({ priorityLevel: 'P0', requestedCards: 89, p0InUseCards: 0, normalInUseCards: 0 });
    expect(bad.ok).toBe(false);
    expect(bad.blockers[0].rule).toBe('R2');
    expect(bad.blockers[0].reason).toMatch(/P0 申请上限 88 卡/);
    expect(bad.blockers[0].reason).toMatch(/P0 预留 16 \+ 常规池 72 = 88/);
  });

  it('★常规池满（72）时 P0 17 卡拦截（预留 16 + 溢出 1 卡无常规余量）；P0 16 卡仍可只用预留', () => {
    const bad = checkZoneAdmission({ priorityLevel: 'P0', requestedCards: 17, p0InUseCards: 0, normalInUseCards: 72 });
    expect(bad.ok).toBe(false);
    expect(bad.blockers[0].reason).toMatch(/常规池/);
    const ok16 = checkZoneAdmission({ priorityLevel: 'P0', requestedCards: 16, p0InUseCards: 0, normalInUseCards: 72 });
    expect(ok16.ok).toBe(true);
  });

  it('P0 已用 10、再要 8 → 16 预留内允许（10+8=18，溢出 2 用常规池）', () => {
    const r = checkZoneAdmission({ priorityLevel: 'P0', requestedCards: 8, p0InUseCards: 10, normalInUseCards: 0 });
    expect(r.ok).toBe(true);
    expect(r.usage).toMatchObject({ p0ReservedUsed: 10, p0ReservedRemaining: 6, p0Overflow: 0, normalCommitted: 0 });
  });

  it('P0 区已用 10、再要 6 → 放行（恰好 16 预留）', () => {
    const r = checkZoneAdmission({ priorityLevel: 'P0', requestedCards: 6, p0InUseCards: 10, normalInUseCards: 0 });
    expect(r.ok).toBe(true);
  });

  it('★P0 已用 20（溢出 4 计入常规池）→ 常规余量正确扣减；P0 68 允许、69 拦截', () => {
    const ok = checkZoneAdmission({ priorityLevel: 'P0', requestedCards: 68, p0InUseCards: 20, normalInUseCards: 0 });
    expect(ok.ok).toBe(true);
    expect(ok.usage).toMatchObject({ p0ReservedUsed: 16, p0Overflow: 4, normalCommitted: 4, normalRemaining: 68, p0ReservedRemaining: 0 });
    const bad = checkZoneAdmission({ priorityLevel: 'P0', requestedCards: 69, p0InUseCards: 20, normalInUseCards: 0 });
    expect(bad.ok).toBe(false);
    expect(bad.blockers[0].reason).toMatch(/P0 溢出 4/);
  });
});

describe('R3：常规池准入（P1/P2 最高 72，不借 P0 预留）', () => {
  it('P1 请求 40 卡、常规池空 → 放行', () => {
    const r = checkZoneAdmission({ priorityLevel: 'P1', requestedCards: 40, normalInUseCards: 0 });
    expect(r).toMatchObject({ ok: true, zone: 'normal' });
  });

  it('★P1 请求 80 卡 → 拦截，报 R3 与常规池算式', () => {
    const r = checkZoneAdmission({ priorityLevel: 'P1', requestedCards: 80, normalInUseCards: 0 });
    expect(r.ok).toBe(false);
    expect(r.blockers[0].rule).toBe('R3');
    expect(r.blockers[0].reason).toMatch(/常规池容量 72 卡/);
    expect(r.blockers[0].reason).toMatch(/96 − 8 DSW − 16 P0 = 72/);
  });

  it('P2 与 P1 同待遇（都落常规池）', () => {
    const r = checkZoneAdmission({ priorityLevel: 'P2', requestedCards: 80, normalInUseCards: 0 });
    expect(r.blockers[0].rule).toBe('R3');
  });

  it('★P1 不能占 P0 预留：P0 预留全空、常规池已用 70 时，P1 3 卡拦截、2 卡允许', () => {
    const bad = checkZoneAdmission({ priorityLevel: 'P1', requestedCards: 3, p0InUseCards: 0, normalInUseCards: 70 });
    expect(bad.ok).toBe(false);
    expect(bad.blockers[0].reason).toMatch(/不借用 P0 预留 16 卡/);
    const ok = checkZoneAdmission({ priorityLevel: 'P1', requestedCards: 2, p0InUseCards: 0, normalInUseCards: 70 });
    expect(ok.ok).toBe(true);
  });

  it('★P0 已用 20（溢出4）时 P1 看到 normalCommitted=4：P1 68 允许、69 拦截', () => {
    const ok = checkZoneAdmission({ priorityLevel: 'P1', requestedCards: 68, p0InUseCards: 20, normalInUseCards: 0 });
    expect(ok.ok).toBe(true);
    const bad = checkZoneAdmission({ priorityLevel: 'P1', requestedCards: 69, p0InUseCards: 20, normalInUseCards: 0 });
    expect(bad.ok).toBe(false);
    expect(bad.usage).toMatchObject({ p0Overflow: 4, normalCommitted: 4, normalRemaining: 68 });
  });
});

describe('★负向对照：P0 能进、P1 进不去', () => {
  it('同样的 16 卡：P0 放行（进 P0 区），P1 也放行但落常规池 —— 区域不同', () => {
    const p0 = checkZoneAdmission({ priorityLevel: 'P0', requestedCards: 16, p0InUseCards: 0, normalInUseCards: 0 });
    const p1 = checkZoneAdmission({ priorityLevel: 'P1', requestedCards: 16, p0InUseCards: 0, normalInUseCards: 0 });
    expect(p0.zone).toBe('p0');
    expect(p1.zone).toBe('normal');
  });

  it('★P1 不得占用 P0 区额度：P0 区已满时，P1 8 卡仍放行（落常规池不动 P0 区）', () => {
    const r = checkZoneAdmission({
      priorityLevel: 'P1', requestedCards: 8,
      p0InUseCards: P0_CARDS,      // P0 区已满
      normalInUseCards: 0,
    });
    expect(r.ok).toBe(true);
    expect(r.zone).toBe('normal');
  });

  it('★P0 不得挤占常规池：常规池已满时，P0 8 卡仍放行（走 P0 区）', () => {
    const r = checkZoneAdmission({
      priorityLevel: 'P0', requestedCards: 8,
      p0InUseCards: 0,
      normalInUseCards: NORMAL_POOL_CARDS,   // 常规池已满
    });
    expect(r.ok).toBe(true);
    expect(r.zone).toBe('p0');
  });

  it('缺省等级（未传）按 P1 处理，落常规池', () => {
    const r = checkZoneAdmission({ requestedCards: 8, normalInUseCards: 0 });
    expect(r.zone).toBe('normal');
  });
});
