/**
 * 僵尸任务判定（P1-1）。
 *
 * 这个模块的风险不对称：
 *   · 漏判 → 僵尸继续占卡，损失是「少用几小时」
 *   · 误判 → 正常训练被停，损失是「几天的训练白跑」
 * 所以断言里有很大比重在测「什么情况下**不应该**动手」。
 */
import { describe, it, expect } from 'vitest';
import {
  parseProgress, progressFingerprint, detectZombies, buildZombieMessage,
  STALL_THRESHOLD_MS, GRACE_PERIOD_MS,
} from '../zombie.js';

const H = 60 * 60 * 1000;

describe('从日志抽进度', () => {
  it('优先读结构化 PROGRESS 行，取最后一条', () => {
    const text = [
      'PROGRESS {"epoch":1,"step":100,"loss":2.1}',
      'some noise',
      'PROGRESS {"epoch":2,"step":800,"loss":1.7}',
    ].join('\n');
    expect(parseProgress(text)).toMatchObject({ step: 800, epoch: 2, source: 'structured' });
  });

  it('结构化行坏了一行时往前找，不判定「无进度」', () => {
    const text = 'PROGRESS {"epoch":1,"step":100}\nPROGRESS {broken json}\n';
    expect(parseProgress(text)).toMatchObject({ step: 100, source: 'structured' });
  });

  it('tqdm 分页快照重复时取进度最大的，而不是最后出现的', () => {
    // 真实场景：翻页拿到重复内容，末尾反而是更早的 0%
    const text = '50%|█████     | 500/1000\n60%|██████    | 600/1000\n0%|          | 0/1000\n';
    expect(parseProgress(text).step).toBe(600);
  });

  it('识别 epoch 与 step 关键字的写法差异', () => {
    expect(parseProgress('Epoch: 3 loss 1.2').epoch).toBe(3);
    expect(parseProgress('step=1200 loss=0.8').step).toBe(1200);
    expect(parseProgress('iteration 4500').step).toBe(4500);
  });

  it('不把「8/16 卡」这种配置误当成进度', () => {
    // total < 10 的比例对直接忽略
    expect(parseProgress('using 8/16 gpus')).toBeNull();
  });

  it('资源描述与真进度混在一起时，只认进度', () => {
    const text = [
      'using 8/16 gpus across 2/6 nodes',
      'Epoch 1/10 step 1200/4000 loss=0.83',
    ].join('\n');
    const r = parseProgress(text);
    // 必须抓到 4000 这一档，而不是 8 或 16
    expect(r.step).toBeGreaterThanOrEqual(1200);
    expect(r.epoch).toBe(1);
  });

  it('「8/16 卡」不带进度上下文时不算进度', () => {
    expect(parseProgress('allocated 8/16 卡')).toBeNull();
    expect(parseProgress('8/16 nodes ready')).toBeNull();
  });

  it('抽不到就返回 null，绝不猜测', () => {
    expect(parseProgress('')).toBeNull();
    expect(parseProgress('starting training...')).toBeNull();
    expect(parseProgress(null)).toBeNull();
  });
});

describe('进度指纹', () => {
  it('step 或 epoch 变化才算前进', () => {
    expect(progressFingerprint({ step: 100, epoch: 1 })).toBe('100|1');
    expect(progressFingerprint({ step: 100, epoch: 1 })).toBe('100|1');
    expect(progressFingerprint({ step: 101, epoch: 1 })).not.toBe('100|1');
  });

  it('loss 抖动不算前进（否则会误判正在收敛的任务）', () => {
    expect(progressFingerprint({ step: 100, epoch: 1, loss: 2.0 }))
      .toBe(progressFingerprint({ step: 100, epoch: 1, loss: 1.1 }));
  });

  it('无进度返回 null', () => {
    expect(progressFingerprint(null)).toBeNull();
  });
});

describe('僵尸判定', () => {
  const t0 = 1_800_000_000_000;
  const job = (progress, status = 'Running', id = 'job-1') => ({
    jobId: id, name: 'train-a', owner: 'alice', cards: 8, status, progress,
  });

  it('进度在变时什么都不做', () => {
    const s = new Map([['job-1', { fingerprint: '100|1', changedAt: t0 }]]);
    const r = detectZombies([job({ step: 200, epoch: 1 })], s, { now: t0 + 3 * H });
    expect(r.actions).toEqual([]);
    expect(r.nextState.get('job-1').fingerprint).toBe('200|1');
  });

  it('停滞满 2 小时先通知，不直接停', () => {
    const s = new Map([['job-1', { fingerprint: '100|1', changedAt: t0 }]]);
    const r = detectZombies([job({ step: 100, epoch: 1 })], s, { now: t0 + STALL_THRESHOLD_MS });
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0].kind).toBe('notify');
    expect(r.actions[0].stalledMinutes).toBe(120);
  });

  it('通知后窗口内不重复通知、也不停', () => {
    const s = new Map([['job-1', { fingerprint: '100|1', changedAt: t0, notifiedAt: t0 + STALL_THRESHOLD_MS }]]);
    const r = detectZombies([job({ step: 100, epoch: 1 })], s, { now: t0 + STALL_THRESHOLD_MS + H });
    expect(r.actions).toEqual([]);
  });

  it('通知后再等满 2 小时仍停滞 → 停止', () => {
    const notifiedAt = t0 + STALL_THRESHOLD_MS;
    const s = new Map([['job-1', { fingerprint: '100|1', changedAt: t0, notifiedAt }]]);
    const r = detectZombies([job({ step: 100, epoch: 1 })], s, { now: notifiedAt + GRACE_PERIOD_MS });
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0].kind).toBe('stop');
  });

  it('等待窗口内进度恢复 → 撤销通知状态，不会停', () => {
    const notifiedAt = t0 + STALL_THRESHOLD_MS;
    const s = new Map([['job-1', { fingerprint: '100|1', changedAt: t0, notifiedAt }]]);
    const r = detectZombies([job({ step: 300, epoch: 2 })], s, { now: notifiedAt + H });
    expect(r.actions).toEqual([]);
    expect(r.nextState.get('job-1').notifiedAt).toBeUndefined();
  });

  it('管理员忽略后永不停', () => {
    const s = new Map([['job-1', { fingerprint: '100|1', changedAt: t0, notifiedAt: t0, ignored: true }]]);
    const r = detectZombies([job({ step: 100, epoch: 1 })], s, { now: t0 + 100 * H });
    expect(r.actions).toEqual([]);
  });

  it('抽不到进度时不动手，只记录', () => {
    const s = new Map([['job-1', { fingerprint: '100|1', changedAt: t0 }]]);
    const r = detectZombies([job(null)], s, { now: t0 + 100 * H });
    expect(r.actions).toEqual([]);
    expect(r.notes.join()).toMatch(/抽不到/);
  });

  it('非 Running 的任务不参与判定并从状态里清掉', () => {
    const s = new Map([['job-1', { fingerprint: '100|1', changedAt: t0 }]]);
    const r = detectZombies([job({ step: 100, epoch: 1 }, 'Succeeded')], s, { now: t0 + 100 * H });
    expect(r.actions).toEqual([]);
    expect(r.nextState.has('job-1')).toBe(false);
  });

  it('已停止的任务不会被重复停', () => {
    const s = new Map([['job-1', { fingerprint: '100|1', changedAt: t0, stoppedAt: t0 + H }]]);
    const r = detectZombies([job({ step: 100, epoch: 1 })], s, { now: t0 + 100 * H });
    expect(r.actions).toEqual([]);
  });

  it('多个任务各自独立判定', () => {
    const s = new Map([
      ['a', { fingerprint: '1|1', changedAt: t0 }],
      ['b', { fingerprint: '9|9', changedAt: t0 }],
    ]);
    const r = detectZombies([
      { ...job({ step: 2, epoch: 1 }, 'Running', 'a') },
      { ...job({ step: 9, epoch: 9 }, 'Running', 'b') },
    ], s, { now: t0 + STALL_THRESHOLD_MS + H });
    expect(r.actions.map((a) => a.jobId)).toEqual(['b']);
  });
});

describe('通知文案', () => {
  it('提醒与已停用不同措辞，便于一眼区分', () => {
    const notify = buildZombieMessage({ kind: 'notify', jobId: 'j', name: 'n', owner: 'o', cards: 8, stalledMinutes: 120 });
    const stop = buildZombieMessage({ kind: 'stop', jobId: 'j', name: 'n', owner: 'o', cards: 8, stalledMinutes: 120, waitedMinutes: 120 });
    expect(notify.title).toMatch(/提醒/);
    expect(stop.title).toMatch(/已自动停止/);
    expect(notify.level).toBe('warning');
    expect(stop.level).toBe('error');
  });

  it('提醒里写明「会被自动停」和「可忽略」，不留悬念', () => {
    const m = buildZombieMessage({ kind: 'notify', jobId: 'j', name: 'n', owner: 'o', cards: 8, stalledMinutes: 121 });
    expect(m.markdown).toMatch(/自动停止/);
    expect(m.markdown).toMatch(/忽略/);
    expect(m.markdown).toMatch(/121 分钟/);
  });

  it('停止消息给出恢复办法（checkpoint 路径要求）', () => {
    const m = buildZombieMessage({ kind: 'stop', jobId: 'j', name: 'n', owner: 'o', cards: 8, stalledMinutes: 121, waitedMinutes: 120 });
    expect(m.markdown).toMatch(/\/mnt\/data/);
  });
});
