/**
 * CreateJob 的请求体校验（任务 A）。
 *
 * 这是**唯一会花掉算力**的写操作，所以校验必须在发送前把问题全抓出来。
 * 重点测两类：
 *   · 缺字段 / 数量非法 → 不发
 *   · 合法体 → 字段名与嵌套层级正确（写错了 PAI 会 400，而 400 的报错很难看出是哪个字段）
 */
import { describe, it, expect } from 'vitest';
import { buildCreateJobBody, createJob } from '../dlc.js';

/**
 * 灵骏路径的最小合法体。
 * 关键：resourceId 必填（= 配额 ID），EcsSpec 必须留空。
 */
const base = {
  displayName: 'smoke-test',
  image: 'registry.example.com/base:latest',
  command: 'sleep 60',
  gpuPerWorker: 1,
  workers: 1,
  maxRunningMinutes: 10,
  resourceType: 'Lingjun',
  resourceId: 'quota-test-1',
};

describe('请求体校验', () => {
  it('最小合法体能通过', () => {
    const r = buildCreateJobBody(base);
    expect(r.ok).toBe(true);
    expect(r.problems).toEqual([]);
  });

  it('缺任务名 / 镜像 / 命令各自报出来（一次报全，不是只报第一个）', () => {
    const r = buildCreateJobBody({});
    expect(r.ok).toBe(false);
    expect(r.problems.join()).toMatch(/任务名/);
    expect(r.problems.join()).toMatch(/镜像/);
    expect(r.problems.join()).toMatch(/命令/);
  });

  it('卡数为负或非整数被拒', () => {
    expect(buildCreateJobBody({ ...base, gpuPerWorker: -1 }).ok).toBe(false);
    expect(buildCreateJobBody({ ...base, gpuPerWorker: 1.5 }).ok).toBe(false);
  });

  it('单 Worker 超 16 卡被拒', () => {
    expect(buildCreateJobBody({ ...base, gpuPerWorker: 17 }).ok).toBe(false);
  });

  /**
   * v0.4（2026-12-14）**取消了 32 卡单次上限**。
   *
   * 依据：v3 派单原文「普通训练不设人为 32 卡总限」；且该上限与分区容量语义冲突 ——
   * 一个 P1 请求 40 卡，报「超过 32」是无依据的人造约束，报「超过常规池可用」才是真实约束。
   * 现在卡数约束由准入校验按分区容量表达，创建体本身不再拦总卡数。
   *
   * 单 Worker ≤16、Worker 数 ≤8 两个结构上限**仍然保留**（下面两条用例守着）。
   */
  it('★64 卡（16×4）不再被拒 —— 32 卡总量上限已取消', () => {
    const r = buildCreateJobBody({ ...base, gpuPerWorker: 16, workers: 4 });
    expect(r.ok).toBe(true);
    expect(r.body.JobSpecs[0].PodCount).toBe(4);
    expect(r.body.JobSpecs[0].ResourceConfig.GPU).toBe('16');
  });

  it('Worker 数超 8 被拒', () => {
    expect(buildCreateJobBody({ ...base, gpuPerWorker: 0, workers: 9 }).ok).toBe(false);
  });

  it('时长非法被拒', () => {
    // 0 是合法值（表示不限，实测真实任务就是 0），负数才非法
    expect(buildCreateJobBody({ ...base, maxRunningMinutes: -5 }).ok).toBe(false);
    expect(buildCreateJobBody({ ...base, maxRunningMinutes: 'abc' }).ok).toBe(false);
  });
});

describe('请求体结构', () => {
  it('WorkspaceId 顶层与 JobSpecs 都带上（实测顶层是必需的）', () => {
    const r = buildCreateJobBody({ ...base, workspaceId: 'ws-1' });
    expect(r.body.WorkspaceId).toBe('ws-1');
    expect(r.body.JobSpecs[0].WorkspaceId).toBe('ws-1');
  });

  it('灵骏路径：EcsSpec 必须是空字符串，资源走 ResourceId', () => {
    const r = buildCreateJobBody(base);
    expect(r.body.JobSpecs[0].EcsSpec).toBe('');
    expect(r.body.ResourceType).toBe('Lingjun');
    expect(r.body.ResourceId).toBe('quota-test-1');
  });

  it('灵骏路径缺 ResourceId 被拒（这是 5 轮探测才找到的根因）', () => {
    const r = buildCreateJobBody({ ...base, resourceId: '' });
    expect(r.ok).toBe(false);
    expect(r.problems.join()).toMatch(/ResourceId/);
  });

  it('不传时长时强制写 7 天上限（没有上限的任务会一直占卡）', () => {
    const r = buildCreateJobBody({ ...base, maxRunningMinutes: undefined });
    expect(r.body.JobMaxRunningTimeMinutes).toBe(10080);
    expect(r.body).not.toHaveProperty('MaxRunningTimeMinutes');
  });

  it('时长 0 表示不限，按原值传（不是当成未填）', () => {
    const r = buildCreateJobBody({ ...base, maxRunningMinutes: 0 });
    expect(r.body.JobMaxRunningTimeMinutes).toBe(0);
    expect(r.body).not.toHaveProperty('MaxRunningTimeMinutes');
  });

    it('★显式时长落到 JobMaxRunningTimeMinutes（10 分钟 → 10）', () => {
      const r = buildCreateJobBody({ ...base, maxRunningMinutes: 10 });
      expect(r.body.JobMaxRunningTimeMinutes).toBe(10);
    });

    it('★小数分钟向上取整（10.2 → 11），不静默截断', () => {
      const r = buildCreateJobBody({ ...base, maxRunningMinutes: 10.2 });
      expect(r.body.JobMaxRunningTimeMinutes).toBe(11);
    });

  it('CPU / 内存按卡数给合理默认，且可被显式覆盖', () => {
    const auto = buildCreateJobBody(base).body.JobSpecs[0].ResourceConfig;
    // PAI 的 ResourceConfig 四个字段**全是字符串**（实测传数字会报 unmarshal 错误）
    expect(Number(auto.CPU)).toBeGreaterThanOrEqual(8);
    expect(auto.CPU).toMatch(/^\d+$/);
    expect(auto.GPU).toBe('1');
    expect(auto.Memory).toMatch(/Gi$/);

    const manual = buildCreateJobBody({ ...base, cpuPerWorker: 32, memoryPerWorker: '256Gi' }).body.JobSpecs[0].ResourceConfig;
    expect(manual.CPU).toBe('32');
    expect(manual.Memory).toBe('256Gi');
  });

  it('单 Worker 结构正确：Type=Worker + PodCount', () => {
    const spec = buildCreateJobBody({ ...base, workers: 2, gpuPerWorker: 8 }).body.JobSpecs[0];
    expect(spec.Type).toBe('Worker');
    expect(spec.PodCount).toBe(2);
    expect(spec.ResourceConfig.GPU).toBe('8');   // 字符串，见上一条注释
  });

  it('不塞空 Envs / 空 DataSources（空对象会被 PAI 当非法值）', () => {
    const r = buildCreateJobBody(base);
    expect(r.body.JobSpecs[0].Envs).toBeUndefined();
    expect(r.body.DataSources).toBeUndefined();
  });
});

describe('创建开关', () => {
  it('未启用时直接拒绝，不调 API', async () => {
    const r = await createJob({ credentials: { accessKeyId: 'a', accessKeySecret: 'b' }, regionId: 'r', spec: base, allowCreate: false });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('CREATE_DISABLED');
  });

  it('校验不过时不发请求，并带回问题清单', async () => {
    const r = await createJob({
      credentials: { accessKeyId: 'a', accessKeySecret: 'b' }, regionId: 'r',
      spec: {}, allowCreate: true,
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('INVALID_SPEC');
    expect(r.problems.length).toBeGreaterThan(0);
  });
});
