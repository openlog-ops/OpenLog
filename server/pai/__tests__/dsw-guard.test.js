/**
 * DSW 结构核对（规则 v0.4 R1 / R4）。
 *
 * 三条要守住的性质：
 *   1. **现状 10/12 会告警**，构造的 1/8 不告警
 *   2. **按状态去重**：状态未变时每天最多一条；状态一变立刻报
 *   3. **永不处置**：模块里不存在任何 stop/delete 路径
 *
 * 依赖全部注入，所以整份测试不碰网络。
 */
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import {
  summarizeDsw, evaluateDsw, formatDswAlert, createDswGuard,
  pickDswInstances, DSW_EXPECTED_INSTANCES,
} from '../dsw-guard.js';
import { DSW_CARDS } from '../admission.js';

/** 现状：10 实例 / 12 卡（配额接口实测形态） */
const REAL_WORKLOADS = [4, 1, 0, 0, 0, 2, 0, 1, 0, 4].map((gpuCards, i) => ({
  id: `dsw-probe${i}`, name: `dev-${i}`, type: 'dsw', gpuCards,
}));

/** 合规：1 实例 / 8 卡 */
const GOOD_WORKLOADS = [{ id: 'dsw-one', name: 'dev', type: 'dsw', gpuCards: 8 }];

const quietLogger = { log() {}, warn() {} };

describe('取数与汇总', () => {
  it('只挑 dsw- 前缀，不误收 DLC 任务', () => {
    const mixed = [
      { id: 'dlc-abc', gpuCards: 8 },
      { id: 'dsw-xyz', gpuCards: 2 },
      { id: 'weird', name: 'dsw-by-name', gpuCards: 4 },
    ];
    expect(pickDswInstances(mixed).map((w) => w.id)).toEqual(['dsw-xyz', 'weird']);
  });

  it('现状形态汇总为 10 实例 / 12 卡', () => {
    expect(summarizeDsw(REAL_WORKLOADS)).toMatchObject({ count: 10, cards: 12 });
  });

  it('gpuCards 缺失按 0 计，不抛错', () => {
    expect(summarizeDsw([{ id: 'dsw-a' }]).cards).toBe(0);
  });
});

describe('★偏离判定：现状 10/12 与构造 1/8', () => {
  it('现状 10 实例 / 12 卡 → 偏离，两条原因都在', () => {
    const v = evaluateDsw(summarizeDsw(REAL_WORKLOADS));
    expect(v.deviated).toBe(true);
    expect(v.reasons.join()).toMatch(/实例数 10，期望 1/);
    expect(v.reasons.join()).toMatch(/卡数合计 12，期望 8/);
  });

  it('★构造 1 实例 / 8 卡 → 不偏离', () => {
    expect(evaluateDsw(summarizeDsw(GOOD_WORKLOADS)).deviated).toBe(false);
  });

  it('1 实例但 16 卡 → 偏离（卡数超）', () => {
    const v = evaluateDsw(summarizeDsw([{ id: 'dsw-a', gpuCards: 16 }]));
    expect(v.deviated).toBe(true);
    expect(v.reasons.join()).toMatch(/卡数合计 16，期望 8/);
  });

  it('2 实例但只有 8 卡 → 偏离（实例数超）', () => {
    const v = evaluateDsw(summarizeDsw([{ id: 'dsw-a', gpuCards: 4 }, { id: 'dsw-b', gpuCards: 4 }]));
    expect(v.deviated).toBe(true);
    expect(v.reasons.join()).toMatch(/实例数 2，期望 1/);
  });

  it('告警正文必须带「当前 / 期望」两组数字', () => {
    const s = summarizeDsw(REAL_WORKLOADS);
    const text = formatDswAlert(s, evaluateDsw(s).reasons);
    expect(text).toMatch(/当前 10 实例 \/ 12 卡/);
    expect(text).toMatch(/期望 1 实例 \/ 8 卡/);
    expect(text).toMatch(/不会自动处置/);
  });

  it('常量与 admission 一致（不各写一份）', () => {
    expect(DSW_EXPECTED_INSTANCES).toBe(1);
    expect(DSW_CARDS).toBe(8);
  });
});

describe('★按状态去重', () => {
  it('状态未变时，同一天只告警一次', async () => {
    let clock = 1_000_000;
    const notify = vi.fn(async () => ({ ok: true }));
    const g = createDswGuard({
      enabled: true, getWorkloads: async () => REAL_WORKLOADS,
      notify, logger: quietLogger, now: () => clock,
    });

    const r1 = await g.tick();
    expect(r1.notified).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);

    clock += 10 * 60 * 1000;            // +10 分钟，状态未变
    const r2 = await g.tick();
    expect(r2.suppressed).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);   // 没再发

    clock += 24 * 60 * 60 * 1000;       // 过了一天
    const r3 = await g.tick();
    expect(r3.notified).toBe(true);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('★状态一变立刻报（不等 24h）', async () => {
    let clock = 1_000_000;
    let workloads = REAL_WORKLOADS;
    const notify = vi.fn(async () => ({ ok: true }));
    const g = createDswGuard({
      enabled: true, getWorkloads: async () => workloads,
      notify, logger: quietLogger, now: () => clock,
    });

    await g.tick();                        // 10/12
    expect(notify).toHaveBeenCalledTimes(1);

    clock += 60 * 1000;
    workloads = [{ id: 'dsw-a', gpuCards: 20 }];   // 变成 1/20（卡数不同）
    const r = await g.tick();
    expect(r.notified).toBe(true);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('★恶化必须立刻报：实例数 10 → 15（同一天内，不等 24h）', async () => {
    let clock = 1_000_000;
    let workloads = REAL_WORKLOADS;        // 10 实例 / 12 卡
    const notify = vi.fn(async () => ({ ok: true }));
    const g = createDswGuard({
      enabled: true, getWorkloads: async () => workloads,
      notify, logger: quietLogger, now: () => clock,
    });

    await g.tick();                        // 首次偏离 → 报
    expect(notify).toHaveBeenCalledTimes(1);

    clock += 10 * 60 * 1000;
    // 同一个 id 集合，再塞 5 个（实例数恶化到 15）
    workloads = [...REAL_WORKLOADS, ...[1, 2, 3, 4, 5].map((i) => ({ id: `dsw-extra${i}`, gpuCards: 0 }))];
    const r = await g.tick();
    expect(r.notified).toBe(true);         // 立刻报，不是 suppressed
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('★恶化必须立刻报：卡数 12 → 40（实例数不变）', async () => {
    let clock = 1_000_000;
    let workloads = [{ id: 'dsw-a', gpuCards: 12 }];   // 1 实例但卡数超
    const notify = vi.fn(async () => ({ ok: true }));
    const g = createDswGuard({
      enabled: true, getWorkloads: async () => workloads,
      notify, logger: quietLogger, now: () => clock,
    });

    await g.tick();
    expect(notify).toHaveBeenCalledTimes(1);

    clock += 10 * 60 * 1000;
    workloads = [{ id: 'dsw-a', gpuCards: 40 }];       // 同一个实例，卡数恶化
    const r = await g.tick();
    expect(r.notified).toBe(true);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('仅 id 变化、程度不变 → 不因「恶化」报警（但新建实例仍会触发）', async () => {
    let clock = 1_000_000;
    let workloads = [{ id: 'dsw-a', gpuCards: 12 }];
    const notify = vi.fn(async () => ({ ok: true }));
    const g = createDswGuard({
      enabled: true, getWorkloads: async () => workloads,
      notify, logger: quietLogger, now: () => clock,
    });
    await g.tick();
    expect(notify).toHaveBeenCalledTimes(1);

    clock += 10 * 60 * 1000;
    // 换成另一个 id、卡数相同 → 属于「新建实例」，按语义应当报（不是被抑制）
    workloads = [{ id: 'dsw-b', gpuCards: 12 }];
    const r = await g.tick();
    expect(r.notified).toBe(true);
    expect(String(notify.mock.calls[1][0])).toMatch(/出现新建实例/);
  });

  it('回到合规后，再偏离会立即报（签名被清空）', async () => {
    let clock = 1_000_000;
    let workloads = REAL_WORKLOADS;
    /**
     * 合规态**复用已有 id**（dsw-probe0）。
     *
     * 若换成一组全新的 id，会额外触发「出现新建实例」这条 —— 那是真实语义
     * （确实新建了实例），但不是本用例要测的东西。用例要测的是
     * 「签名随状态清空，回到偏离能立即报」，所以只改卡数、不改 id 集合。
     */
    const GOOD_SAME_IDS = [{ id: 'dsw-probe0', name: 'dev', gpuCards: 8 }];
    const notify = vi.fn(async () => ({ ok: true }));
    const g = createDswGuard({
      enabled: true, getWorkloads: async () => workloads,
      notify, logger: quietLogger, now: () => clock,
    });

    await g.tick();                            // 偏离 → 报
    clock += 60 * 1000;
    workloads = GOOD_SAME_IDS;
    await g.tick();                            // 合规 → 不报
    clock += 60 * 1000;
    workloads = REAL_WORKLOADS;
    const r = await g.tick();                  // 又偏离 → 立即报
    expect(r.notified).toBe(true);
    expect(notify).toHaveBeenCalledTimes(2);
  });
});

describe('★新建实例识别', () => {
  it('首次核对只建基线，不把已有实例当「新建」', async () => {
    const notify = vi.fn(async () => ({ ok: true }));
    const g = createDswGuard({
      enabled: true, getWorkloads: async () => REAL_WORKLOADS,
      notify, logger: quietLogger,
    });
    const r = await g.tick();
    expect(r.summary.count).toBe(10);
    // 告警正文里不应出现「出现新建实例」
    expect(String(notify.mock.calls[0][0])).not.toMatch(/新建实例/);
  });

  it('下一轮出现新 id → 报「出现新建实例」', async () => {
    let workloads = GOOD_WORKLOADS;
    let clock = 1_000_000;
    const notify = vi.fn(async () => ({ ok: true }));
    const g = createDswGuard({
      enabled: true, getWorkloads: async () => workloads,
      notify, logger: quietLogger, now: () => clock,
    });
    await g.tick();                       // 1/8 合规，无告警
    expect(notify).not.toHaveBeenCalled();

    clock += 60 * 1000;
    workloads = [...GOOD_WORKLOADS, { id: 'dsw-new', gpuCards: 0 }];
    await g.tick();
    expect(String(notify.mock.calls[0][0])).toMatch(/出现新建实例 1 个：dsw-new/);
  });
});

describe('★永不处置（硬约束）', () => {
  it('模块源码里不存在 stop / delete 类调用', () => {
    const src = fs.readFileSync(new URL('../dsw-guard.js', import.meta.url), 'utf8');
    // 只允许出现注释里的说明，不允许出现可执行调用
    const codeOnly = src
      .split('\n')
      .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
      .join('\n');
    expect(codeOnly).not.toMatch(/stopInstance|deleteInstance|stopJob|deleteJob/);
  });

  it('偏离时只调用 notify，不返回任何处置字段', async () => {
    const notify = vi.fn(async () => ({ ok: true }));
    const g = createDswGuard({
      enabled: true, getWorkloads: async () => REAL_WORKLOADS,
      notify, logger: quietLogger,
    });
    const r = await g.tick();
    expect(r.deviated).toBe(true);
    expect(Object.keys(r).sort()).toEqual(['deviated', 'notified', 'ok', 'summary', 'suppressed']);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('未启用时 start() 不建定时器', () => {
    const g = createDswGuard({ getWorkloads: async () => [], logger: quietLogger });
    expect(g.start()).toMatchObject({ started: false });
    expect(g.isRunning()).toBe(false);
  });

  it('取数失败只跳过本轮，不告警也不崩', async () => {
    const notify = vi.fn(async () => ({ ok: true }));
    const g = createDswGuard({
      enabled: true,
      getWorkloads: async () => { throw new Error('network down'); },
      notify, logger: quietLogger,
    });
    const r = await g.tick();
    expect(r.skipped).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  });
});
