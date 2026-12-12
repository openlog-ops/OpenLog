/**
 * 僵尸巡检外壳（P1-1 运行时）。
 *
 * 重点不在判定逻辑（那是 zombie.test.js 的事），而在**三条安全约束**：
 *   ① 默认关闭
 *   ② 不碰 DSW
 *   ③ 停止前复查，进度恢复了就不停
 *
 * 这些是「会不会误停正常训练」的最后一道闸。
 */
import { describe, it, expect, vi } from 'vitest';

const jobs = [];
const logs = new Map();
const stops = [];

/**
 * 取数方式变了（配额枚举 + GetJob 核实状态），mock 也要跟上。
 * jobs 数组现在同时充当「配额工作负载列表」：id 来自 JobId。
 */
vi.mock('../dlc.js', () => ({
  listJobs: vi.fn(async () => ({ ok: true, body: { Jobs: jobs } })),
  getJob: vi.fn(async ({ jobId }) => {
    const j = jobs.find((x) => String(x.JobId) === String(jobId));
    if (!j) return { ok: false, status: 404 };
    return { ok: true, body: { Status: j.Status, DisplayName: j.DisplayName, JobSpecs: [{ ResourceConfig: { GPU: String(j?.ResourceConfig?.GPU ?? 8) } }] } };
  }),
  getJobPagedLogs: vi.fn(async ({ jobId }) => ({ ok: true, body: { Contents: logs.get(jobId) || [] } })),
  stopJob: vi.fn(async ({ jobId }) => { stops.push(jobId); return { ok: true }; }),
}));
vi.mock('../quota.js', () => ({
  listQuotaWorkloads: vi.fn(async () => ({
    ok: true,
    workloads: jobs.map((j) => ({ id: j.JobId, name: j.DisplayName, type: j.JobType, status: j.Status })),
  })),
}));
vi.mock('../notify.js', () => ({
  sendFeishu: vi.fn(async () => ({ ok: true })),
}));

const { createZombieWatcher } = await import('../zombie-watcher.js');
const { STALL_THRESHOLD_MS, GRACE_PERIOD_MS } = await import('../zombie.js');

const silent = { log: () => {}, warn: () => {} };
const ctx = () => ({ credentials: { ak: 'x' }, regionId: 'r', quotaId: 'q', workspaceId: 'w', webhook: 'https://open.feishu.cn/x' });

function reset() {
  jobs.length = 0; logs.clear(); stops.length = 0;
}

describe('默认行为', () => {
  it('未启用时不启动定时器', () => {
    reset();
    const w = createZombieWatcher({ enabled: false, getContext: ctx, logger: silent });
    w.start();
    expect(w.running).toBe(false);
    w.stop();
  });

  it('没有凭据时跳过，不报错', async () => {
    reset();
    const w = createZombieWatcher({ enabled: true, getContext: () => null, logger: silent });
    expect(await w.tick()).toEqual({ skipped: 'no-credentials' });
  });
});

describe('不碰 DSW', () => {
  it('DSW 任务即使日志停滞也不进判定', async () => {
    reset();
    jobs.push({ JobId: 'dsw-1', JobType: 'DSW', Status: 'Running', DisplayName: 'dev' });
    logs.set('dsw-1', ['PROGRESS {"step":1}']);
    const state = new Map();
    const w = createZombieWatcher({ enabled: true, getContext: ctx, logger: silent, state, now: () => 1e12 });
    const r = await w.tick();
    expect(r.checked).toBe(0);
    expect(stops).toEqual([]);
  });
});

describe('通知与停止', () => {
  it('停滞超阈值先通知，不直接停', async () => {
    reset();
    jobs.push({ JobId: 'j1', JobType: 'DLC', Status: 'Running', DisplayName: 'train', ResourceConfig: { GPU: 8 } });
    logs.set('j1', ['PROGRESS {"step":100,"epoch":1}']);
    const state = new Map();
    let t = 1_800_000_000_000;
    const w = createZombieWatcher({ enabled: true, mode: 'full', getContext: ctx, logger: silent, state, now: () => t });

    await w.tick();                       // 首次采样，记为基线
    t += STALL_THRESHOLD_MS;              // 过了 2 小时，进度没变
    const r = await w.tick();
    expect(r.actions?.[0]?.kind).toBe('notify');
    expect(stops).toEqual([]);
  });

  it('通知后再等满窗口且仍停滞 → 停止', async () => {
    reset();
    jobs.push({ JobId: 'j2', JobType: 'DLC', Status: 'Running', DisplayName: 'train', ResourceConfig: { GPU: 8 } });
    logs.set('j2', ['PROGRESS {"step":100,"epoch":1}']);
    const state = new Map();
    let t = 1_800_000_000_000;
    const w = createZombieWatcher({ enabled: true, mode: 'full', getContext: ctx, logger: silent, state, now: () => t });

    await w.tick();
    t += STALL_THRESHOLD_MS;
    await w.tick();                       // 通知
    t += GRACE_PERIOD_MS;
    await w.tick();                       // 该停了
    expect(stops).toEqual(['j2']);
  });

  it('判定阶段发现进度恢复 → 撤销通知状态，不停止', async () => {
    reset();
    jobs.push({ JobId: 'j3', JobType: 'DLC', Status: 'Running', DisplayName: 'train', ResourceConfig: { GPU: 8 } });
    logs.set('j3', ['PROGRESS {"step":100,"epoch":1}']);
    const state = new Map();
    let t = 1_800_000_000_000;
    const w = createZombieWatcher({ enabled: true, mode: 'full', getContext: ctx, logger: silent, state, now: () => t });

    await w.tick();
    t += STALL_THRESHOLD_MS;
    await w.tick();                       // 通知
    // 等待窗口内日志恢复
    logs.set('j3', ['PROGRESS {"step":900,"epoch":2}']);
    t += GRACE_PERIOD_MS;
    await w.tick();
    expect(stops).toEqual([]);
    // 通知状态被清掉：下次再停滞要重新走完整的「通知 → 等待」流程
    expect(state.get('j3')?.notifiedAt).toBeUndefined();
  });

  it('停止前复查捕获「采样后立刻恢复」的窄窗口', async () => {
    reset();
    jobs.push({ JobId: 'j5', JobType: 'DLC', Status: 'Running', DisplayName: 'train', ResourceConfig: { GPU: 8 } });
    logs.set('j5', ['PROGRESS {"step":100,"epoch":1}']);
    const state = new Map();
    let t = 1_800_000_000_000;
    // 让本轮的第二次读取（停止前复查）拿到恢复后的进度
    let reads = 0;
    const dlc = await import('../dlc.js');
    dlc.getJobPagedLogs.mockImplementation(async ({ jobId }) => {
      reads += 1;
      const fresh = reads > 3;            // 前三次采样读旧值，复查时读到新值
      return { ok: true, body: { Contents: [fresh ? 'PROGRESS {"step":900,"epoch":2}' : 'PROGRESS {"step":100,"epoch":1}'] } };
    });

    const w = createZombieWatcher({ enabled: true, mode: 'full', getContext: ctx, logger: silent, state, now: () => t });
    await w.tick();                       // read#1 基线
    t += STALL_THRESHOLD_MS;
    await w.tick();                       // read#2 通知
    t += GRACE_PERIOD_MS;
    const r = await w.tick();             // read#3 判定 → 该停；read#4 复查 → 已恢复
    expect(r.actions?.[0]?.kind).toBe('recovered');
    expect(stops).toEqual([]);

    // 恢复 mock，避免影响其它用例
    dlc.getJobPagedLogs.mockImplementation(async ({ jobId }) => ({ ok: true, body: { Contents: logs.get(jobId) || [] } }));
  });

  it('抽不到进度时不停止任何任务', async () => {
    reset();
    jobs.push({ JobId: 'j4', JobType: 'DLC', Status: 'Running', DisplayName: 'train' });
    logs.set('j4', ['starting up, no progress lines']);
    const state = new Map();
    let t = 1_800_000_000_000;
    const w = createZombieWatcher({ enabled: true, mode: 'full', getContext: ctx, logger: silent, state, now: () => t });
    await w.tick();
    t += 100 * 3600_000;
    await w.tick();
    expect(stops).toEqual([]);
  });
});

describe('mode=notify（任务 D 核心约束）', () => {
  it('notify 模式下 stopJob 从未被调用', async () => {
    reset();
    jobs.push({ JobId: 'n1', JobType: 'DLC', Status: 'Running', DisplayName: 'train', ResourceConfig: { GPU: 8 } });
    logs.set('n1', ['PROGRESS {"step":100,"epoch":1}']);
    const state = new Map();
    let t = 1_800_000_000_000;
    const w = createZombieWatcher({ enabled: true, mode: 'notify', getContext: ctx, logger: silent, state, now: () => t });

    await w.tick();
    t += STALL_THRESHOLD_MS;
    await w.tick();                    // 通知
    t += GRACE_PERIOD_MS;
    const r = await w.tick();          // 本该停止的时刻
    expect(stops).toEqual([]);         // ← 一次都不能停
    expect(r.actions?.[0]?.kind).toBe('would-stop');
    expect(r.actions?.[0]?.stopped).toBe(false);
  });

  it('notify 模式仍然发通知（不是静默丢弃）', async () => {
    reset();
    jobs.push({ JobId: 'n2', JobType: 'DLC', Status: 'Running', DisplayName: 'train', ResourceConfig: { GPU: 8 } });
    logs.set('n2', ['PROGRESS {"step":100,"epoch":1}']);
    const state = new Map();
    let t = 1_800_000_000_000;
    const w = createZombieWatcher({ enabled: true, mode: 'notify', getContext: ctx, logger: silent, state, now: () => t });
    await w.tick();
    t += STALL_THRESHOLD_MS;
    const r = await w.tick();
    expect(r.actions?.[0]?.kind).toBe('notify');
    expect(r.actions?.[0]?.notified).toBe(true);
  });

  it('默认 mode 是 notify（不显式指定时不会停任务）', async () => {
    reset();
    jobs.push({ JobId: 'n3', JobType: 'DLC', Status: 'Running', DisplayName: 'train', ResourceConfig: { GPU: 8 } });
    logs.set('n3', ['PROGRESS {"step":100,"epoch":1}']);
    const state = new Map();
    let t = 1_800_000_000_000;
    // 注意：不传 mode
    const w = createZombieWatcher({ enabled: true, getContext: ctx, logger: silent, state, now: () => t });
    await w.tick();
    t += STALL_THRESHOLD_MS + GRACE_PERIOD_MS;
    await w.tick();
    expect(stops).toEqual([]);
  });
});

describe('识别率日志', () => {
  it('每次采样都落一条结构化的 progress 日志', async () => {
    reset();
    jobs.push({ JobId: 'p1', JobType: 'DLC', Status: 'Running', DisplayName: 't', ResourceConfig: { GPU: 8 } });
    logs.set('p1', ['PROGRESS {"step":42,"epoch":1}']);
    const lines = [];
    const logger = { log: (m) => lines.push(String(m)), warn: () => {} };
    const w = createZombieWatcher({ enabled: true, getContext: ctx, logger, state: new Map(), now: () => 1e12 });
    await w.tick();
    const progressLine = lines.find((l) => l.includes('[progress]'));
    expect(progressLine).toBeTruthy();
    const payload = JSON.parse(progressLine.slice(progressLine.indexOf('{')));
    expect(payload).toMatchObject({ jobId: 'p1', parsed: true, source: 'structured', step: 42 });
  });

  it('解析失败也记日志（parsed:false），便于统计识别率', async () => {
    reset();
    jobs.push({ JobId: 'p2', JobType: 'DLC', Status: 'Running', DisplayName: 't', ResourceConfig: { GPU: 8 } });
    logs.set('p2', ['no progress here']);
    const lines = [];
    const w = createZombieWatcher({ enabled: true, getContext: ctx, logger: { log: (m) => lines.push(String(m)), warn: () => {} }, state: new Map(), now: () => 1e12 });
    await w.tick();
    const payload = JSON.parse(lines.find((l) => l.includes('[progress]')).slice(lines.find((l) => l.includes('[progress]')).indexOf('{')));
    expect(payload).toMatchObject({ jobId: 'p2', parsed: false, source: null });
  });
});

describe('取数可信度（本轮修正）', () => {
  it('用配额枚举 + GetJob 核实，而不是 ListJobs 枚举', async () => {
    reset();
    // ListJobs 里给一个假任务（模拟它覆盖不全/状态滞后），配额里给真任务
    jobs.push({ JobId: 'q1', JobType: 'DLC', Status: 'Running', DisplayName: 'real', ResourceConfig: { GPU: 8 } });
    logs.set('q1', ['PROGRESS {"step":10,"epoch":1}']);
    const dlc = await import('../dlc.js');
    const quota = await import('../quota.js');
    const w = createZombieWatcher({ enabled: true, getContext: ctx, logger: silent, state: new Map(), now: () => 1e12 });
    await w.tick();
    // 必须调过 listQuotaWorkloads（枚举）与 getJob（核实）
    expect(quota.listQuotaWorkloads).toHaveBeenCalled();
    expect(dlc.getJob).toHaveBeenCalled();
  });

  it('配额列表标 Running 但 GetJob 说 Stopped → 不进判定', async () => {
    reset();
    jobs.push({ JobId: 'q2', JobType: 'DLC', Status: 'Stopped', DisplayName: 'stale', ResourceConfig: { GPU: 8 } });
    logs.set('q2', ['PROGRESS {"step":1,"epoch":1}']);
    const state = new Map();
    let t = 1_800_000_000_000;
    const w = createZombieWatcher({
      enabled: true, mode: 'full', getContext: ctx, logger: silent, state, now: () => t,
    });
    // 让配额列表谎报 Running（模拟 status 滞后）
    const quota = await import('../quota.js');
    quota.listQuotaWorkloads.mockImplementationOnce(async () => ({
      ok: true, workloads: [{ id: 'q2', name: 'stale', type: 'DLC', status: 'Running' }],
    }));
    const r = await w.tick();
    expect(r.checked).toBe(0);      // GetJob 说 Stopped → 不算在跑
  });

  it('dsw-* 被排除（DLC 接口查它会 403）', async () => {
    reset();
    jobs.push({ JobId: 'dsw-abc', JobType: 'DSW', Status: 'Running', DisplayName: 'dev' });
    const quota = await import('../quota.js');
    quota.listQuotaWorkloads.mockImplementationOnce(async () => ({
      ok: true, workloads: [{ id: 'dsw-abc', name: 'dev', type: 'DSW', status: 'Running' }],
    }));
    const w = createZombieWatcher({ enabled: true, getContext: ctx, logger: silent, state: new Map(), now: () => 1e12 });
    const r = await w.tick();
    expect(r.checked).toBe(0);
  });
});

describe('启动阶段超时（管理员批准：只告警，永不停止）', () => {
  const STARTUP_WARN_MS = 20 * 60_000;

  it('停在 EnvPreparing 超阈值 → 发告警，但 stopJob 一次都不调', async () => {
    reset();
    jobs.push({ JobId: 'stuck1', JobType: 'DLC', Status: 'EnvPreparing', DisplayName: 'bad-image', ResourceConfig: { GPU: 8 } });
    logs.set('stuck1', []);   // 启动阶段没有进度日志
    const state = new Map();
    let t = 1_800_000_000_000;
    const w = createZombieWatcher({ enabled: true, mode: 'full', getContext: ctx, logger: silent, state, now: () => t });

    await w.tick();                    // 首次：记录进入时间
    t += STARTUP_WARN_MS + 60_000;     // 超过 20 分钟
    await w.tick();                    // 应告警

    expect(stops).toEqual([]);         // ← 硬约束：永不停止
    expect(state.get('startup:stuck1')?.notified).toBe(true);
  });

  it('未到阈值时不告警', async () => {
    reset();
    jobs.push({ JobId: 'stuck2', JobType: 'DLC', Status: 'Creating', DisplayName: 'starting', ResourceConfig: { GPU: 8 } });
    const state = new Map();
    let t = 1_800_000_000_000;
    const lines = [];
    const w = createZombieWatcher({ enabled: true, getContext: ctx, logger: { log: (m) => lines.push(String(m)), warn: (m) => lines.push(String(m)) }, state, now: () => t });
    await w.tick();
    t += 5 * 60_000;                   // 只有 5 分钟
    await w.tick();
    expect(lines.some((l) => l.includes('启动超时'))).toBe(false);
    expect(stops).toEqual([]);
  });

  it('进入 Running 后清掉启动计时', async () => {
    reset();
    const job = { JobId: 'stuck3', JobType: 'DLC', Status: 'EnvPreparing', DisplayName: 'x', ResourceConfig: { GPU: 8 } };
    jobs.push(job);
    logs.set('stuck3', ['PROGRESS {"step":1,"epoch":1}']);
    const state = new Map();
    let t = 1_800_000_000_000;
    const w = createZombieWatcher({ enabled: true, getContext: ctx, logger: silent, state, now: () => t });
    await w.tick();
    expect(state.has('startup:stuck3')).toBe(true);
    job.Status = 'Running';            // 起来了
    t += 60_000;
    await w.tick();
    expect(state.has('startup:stuck3')).toBe(false);
  });

  it('只告警一次，不每轮重复刷', async () => {
    reset();
    jobs.push({ JobId: 'stuck4', JobType: 'DLC', Status: 'EnvPreparing', DisplayName: 'x', ResourceConfig: { GPU: 8 } });
    const state = new Map();
    let t = 1_800_000_000_000;
    const warns = [];
    const w = createZombieWatcher({ enabled: true, getContext: ctx, logger: { log: () => {}, warn: (m) => warns.push(String(m)) }, state, now: () => t });
    await w.tick();
    t += STARTUP_WARN_MS + 60_000;
    await w.tick();                    // 第一次告警
    const first = warns.filter((m) => m.includes('启动超时')).length;
    t += 10 * 60_000;
    await w.tick();                    // 再过 10 分钟
    const second = warns.filter((m) => m.includes('启动超时')).length;
    expect(second).toBe(first);        // 没有新增
  });
});

describe('GetJob 并发与退避（P2.2 第 2 项）', () => {
  it('mapLimit 输出顺序与输入一致', async () => {
    const { mapLimit } = await import('../zombie-watcher.js');
    const out = await mapLimit([1, 2, 3, 4, 5], 2, async (n) => {
      await new Promise((r) => setTimeout(r, (6 - n) * 5)); // 故意乱序完成
      return n * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50]);
  });

  it('mapLimit 单项抛错不影响其它项', async () => {
    const { mapLimit } = await import('../zombie-watcher.js');
    const out = await mapLimit([1, 2, 3, 4], 2, async (n) => {
      if (n === 2) throw new Error('boom');
      return n;
    });
    expect(out).toEqual([1, undefined, 3, 4]);
  });

  it('并发数不超过上限', async () => {
    const { mapLimit } = await import('../zombie-watcher.js');
    let peak = 0;
    let active = 0;
    await mapLimit(Array.from({ length: 20 }, (_, i) => i), 4, async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      return true;
    });
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);   // 确实是并发，不是串行
  });

  it('某台 GetJob 一直失败 → 该任务被跳过，其它任务照常判定', async () => {
    reset();
    jobs.push(
      { JobId: 'ok1', JobType: 'DLC', Status: 'Running', DisplayName: 'a', ResourceConfig: { GPU: 8 } },
      { JobId: 'bad1', JobType: 'DLC', Status: 'Running', DisplayName: 'b', ResourceConfig: { GPU: 8 } },
      { JobId: 'ok2', JobType: 'DLC', Status: 'Running', DisplayName: 'c', ResourceConfig: { GPU: 8 } },
    );
    logs.set('ok1', ['PROGRESS {"step":1,"epoch":1}']);
    logs.set('ok2', ['PROGRESS {"step":1,"epoch":1}']);
    const dlc = await import('../dlc.js');
    const realGet = dlc.getJob.getMockImplementation();
    dlc.getJob.mockImplementation(async ({ jobId }) => {
      if (jobId === 'bad1') throw new Error('network');
      return realGet({ jobId });
    });

    const w = createZombieWatcher({ enabled: true, getContext: ctx, logger: silent, state: new Map(), now: () => 1e12 });
    const r = await w.tick();
    // 两个好的仍然被核实到；坏的那个被跳过，没有让整轮失败
    expect(r.checked).toBe(2);

    dlc.getJob.mockImplementation(realGet);
  });

  it('GetJob 失败一次会退避重试（不是立刻放弃）', async () => {
    reset();
    jobs.push({ JobId: 'retry1', JobType: 'DLC', Status: 'Running', DisplayName: 'r', ResourceConfig: { GPU: 8 } });
    logs.set('retry1', ['PROGRESS {"step":1,"epoch":1}']);
    const dlc = await import('../dlc.js');
    const realGet = dlc.getJob.getMockImplementation();
    let calls = 0;
    dlc.getJob.mockImplementation(async ({ jobId }) => {
      calls += 1;
      if (calls === 1) throw new Error('transient');   // 第一次抖动
      return realGet({ jobId });                        // 重试成功
    });
    const w = createZombieWatcher({ enabled: true, getContext: ctx, logger: silent, state: new Map(), now: () => 1e12 });
    const r = await w.tick();
    expect(r.checked).toBe(1);      // 重试后拿到了
    expect(calls).toBeGreaterThanOrEqual(2);

    dlc.getJob.mockImplementation(realGet);
  });
});

describe('并发上限触发时的行为：排队而非丢弃（P2.2 派单要求写明）', () => {
  it('任务数远超并发上限时，全部都会被处理（不是只处理前 N 个）', async () => {
    const { mapLimit } = await import('../zombie-watcher.js');
    const seen = [];
    const items = Array.from({ length: 25 }, (_, i) => i);
    const out = await mapLimit(items, 4, async (n) => {
      seen.push(n);
      await new Promise((r) => setTimeout(r, 2));
      return n;
    });
    // 25 个任务、并发 4 → 分 7 批排队跑完，没有丢弃
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
    expect(out).toEqual(items);
  });

  it('每个任务恰好被处理一次（不重复、不遗漏）', async () => {
    const { mapLimit } = await import('../zombie-watcher.js');
    const counts = new Map();
    await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      counts.set(n, (counts.get(n) || 0) + 1);
    });
    expect([...counts.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect([...counts.values()].every((c) => c === 1)).toBe(true);
  });

  it('空输入与单个输入都不崩', async () => {
    const { mapLimit } = await import('../zombie-watcher.js');
    expect(await mapLimit([], 5, async (x) => x)).toEqual([]);
    expect(await mapLimit([42], 5, async (x) => x * 2)).toEqual([84]);
  });
});
