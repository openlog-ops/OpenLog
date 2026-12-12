/**
 * 准入校验（P1-2 输出路径 / P1-3 时长上限）。
 *
 * 守的是两个「错了就白跑」的场景：
 *   · 路径写到容器本地盘 → 训练跑完，产物随容器销毁
 *   · 时长没上限 → 卡死的任务把卡占死一周
 *
 * 这些断言不测「逻辑对不对」，测的是**申请人实际会遇到的那几个坑**：
 * 相对路径、`..` 绕过、本地盘、超期。
 */
import { describe, it, expect } from 'vitest';
import {
  checkOutputPath, checkRunningTime, checkAdmission,
  PERSISTENT_MOUNTS, DEFAULT_MAX_RUNNING_MINUTES,
} from '../admission.js';

describe('输出路径（P1-2）', () => {
  it('持久化挂载点下方的路径通过', () => {
    for (const p of ['/mnt/data/run1', '/mnt/nas/ckpt/a', '/mnt/data']) {
      expect(checkOutputPath(p).ok, p).toBe(true);
    }
  });

  it('挂载点本身通过，但相似前缀不通过', () => {
    expect(checkOutputPath('/mnt/datax/run').ok).toBe(false);
    expect(checkOutputPath('/mnt/nas-backup/x').ok).toBe(false);
  });

  it('容器本地盘一律拒绝，并说清「任务结束即销毁」', () => {
    for (const p of ['/root/out', '/tmp/ckpt', '/var/tmp/x', '/dev/shm/y', '/local/z']) {
      const r = checkOutputPath(p);
      expect(r.ok, p).toBe(false);
      expect(r.reason).toMatch(/本地盘|销毁/);
    }
  });

  it('未声明路径时拒绝', () => {
    for (const v of ['', '   ', null, undefined]) {
      const r = checkOutputPath(v);
      expect(r.ok).toBe(false);
      expect(r.reason).toMatch(/必须声明/);
    }
  });

  it('相对路径拒绝（落点取决于容器工作目录）', () => {
    const r = checkOutputPath('output/run1');
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/绝对路径/);
  });

  it('用 .. 绕过挂载点限制会被归一化后拦下', () => {
    // 归一化后是 /root/out，必须拒绝
    const r = checkOutputPath('/mnt/data/../../root/out');
    expect(r.ok).toBe(false);
    expect(r.normalized).toBe('/root/out');
  });

  it('重复斜杠与 . 被归一化后仍能识别为合法', () => {
    const r = checkOutputPath('/mnt//data/./run1/');
    expect(r.ok).toBe(true);
    expect(r.normalized).toBe('/mnt/data/run1');
  });

  it('持久化挂载点清单与派单一致', () => {
    expect(PERSISTENT_MOUNTS).toEqual(['/mnt/data', '/mnt/nas']);
  });
});

describe('运行时长（P1-3）', () => {
  it('默认上限是 7 天', () => {
    expect(DEFAULT_MAX_RUNNING_MINUTES).toBe(10080);
  });

  it('不填时按默认上限，不报错', () => {
    const r = checkRunningTime(null);
    expect(r.ok).toBe(true);
    expect(r.minutes).toBe(10080);
  });

  it('上限以内通过', () => {
    expect(checkRunningTime(60).ok).toBe(true);
    expect(checkRunningTime(10080).ok).toBe(true);
  });

  it('超过 7 天被拒，并要求人工批准', () => {
    const r = checkRunningTime(10081);
    expect(r.ok).toBe(false);
    expect(r.needsApproval).toBe(true);
    expect(r.reason).toMatch(/7 天|人工/);
  });

  it('管理员人工批准后放行', () => {
    const r = checkRunningTime(20000, { approvedOverride: true });
    expect(r.ok).toBe(true);
    expect(r.reason).toMatch(/人工批准/);
  });

  it('非法值被拒', () => {
    for (const v of [0, -5, 'abc', NaN]) {
      expect(checkRunningTime(v).ok, String(v)).toBe(false);
    }
  });

  it('小数向上取整（不让人用 10080.4 钻空子）', () => {
    expect(checkRunningTime(10080.4).ok).toBe(false);
    expect(checkRunningTime(60.2).minutes).toBe(61);
  });
});

describe('checkAdmission 汇总', () => {
  it('两项都合法时通过，并给出归一化结果', () => {
    const r = checkAdmission({ outputPath: '/mnt/data//run1/', runningMinutes: 120 });
    expect(r.ok).toBe(true);
    expect(r.blockers).toEqual([]);
    expect(r.normalized).toEqual({ outputPath: '/mnt/data/run1', runningMinutes: 120 });
  });

  it('两项都有问题时一起报出来（不只报第一个）', () => {
    const r = checkAdmission({ outputPath: '/root/x', runningMinutes: 99999 });
    expect(r.ok).toBe(false);
    expect(r.blockers.map((b) => b.field).sort()).toEqual(['outputPath', 'runningMinutes']);
  });

  it('人工批准只影响时长，不影响路径', () => {
    const r = checkAdmission({ outputPath: '/root/x', runningMinutes: 99999, approvedOverride: true });
    expect(r.ok).toBe(false);
    expect(r.blockers).toHaveLength(1);
    expect(r.blockers[0].field).toBe('outputPath');
  });
});
