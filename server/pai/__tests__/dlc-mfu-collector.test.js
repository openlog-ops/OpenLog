/**
 * DLC MFU 采集器（依赖注入，离线单测）：遍历作业 → 解析 → 写 TSDB；失败跳过；缺峰值只写 tok/s。
 */
import { describe, it, expect } from 'vitest';
import { createDlcMfuCollector } from '../dlc-mfu-collector.js';
import { DLC_TOKENS_METRIC, DLC_MFU_METRIC } from '../training-mfu.js';
import { getMfuStatus, _clearMfuStatusCache } from '../mfu-status-cache.js';

const perfText = [
  'QWEN4_PERF {"step":1,"tokens":4096,"seconds":0.0271,"cards":1,"params_active":134217728,"dtype":"autocast_bf16","model":"probe-mlp"}',
  'QWEN4_PERF {"step":2,"tokens":4096,"seconds":0.027,"cards":1,"params_active":134217728,"dtype":"autocast_bf16","model":"probe-mlp"}',
  'QWEN4_PERF {"step":3,"tokens":4096,"seconds":0.027,"cards":1,"params_active":134217728,"dtype":"autocast_bf16","model":"probe-mlp"}',
  'QWEN4_PERF {"step":4,"tokens":4096,"seconds":0.027,"cards":1,"params_active":134217728,"dtype":"autocast_bf16","model":"probe-mlp"}',
  'QWEN4_PERF {"step":5,"tokens":4096,"seconds":0.0271,"cards":1,"params_active":134217728,"dtype":"autocast_bf16","model":"probe-mlp"}',
].join('\n');
const quiet = { info() {}, warn() {}, log() {} };

describe('dlc-mfu-collector', () => {
  it('遍历 jobs → 解析 → 写 tokens/s + mfu；单个作业失败不影响其它', async () => {
    const writes = [];
    const c = createDlcMfuCollector({
      intervalMs: 1000, initialDelayMs: 0,
      listJobs: async () => [
        { id: 'dlc-1', name: 'probe-mlp', gpuCards: 1, quotaId: 'q1', gpuName: 'GP7V' },
        { id: 'dlc-2', name: 'qwen4-35b-a3b-x', gpuCards: 8, quotaId: 'q1', gpuName: 'GP7V' },
      ],
      getJobText: async (job) => job.id === 'dlc-1' ? { ok: true, text: perfText } : { ok: false, error: 'NO_LOGS' },
      writeSamples: async (samples) => { writes.push(...samples); return { written: samples.length }; },
      logger: quiet, now: () => 1000,
    });
    const r = await c.tick();
    expect(r.jobs).toBe(2);
    expect(r.errors).toBe(1);
    expect(r.withData).toBe(1);
    expect(writes.map((x) => x.name).sort()).toEqual([DLC_MFU_METRIC, DLC_TOKENS_METRIC].sort());
    const mfu = writes.find((x) => x.name === DLC_MFU_METRIC);
    expect(mfu.label0).toBeUndefined();
    expect(mfu.labels).toMatchObject({ jobId: 'dlc-1', quotaId: 'q1', model: 'probe-mlp' });
    expect(mfu.value).toBeCloseTo(99.32, 2);
    expect(mfu.timestamp).toBe(1000);
  });

  it('缺峰值（未知型号 NVIDIA L200）只写 tokens/s、不写 mfu（也不写 0）；全部失败不写 TSDB', async () => {
    const writes = [];
    const c = createDlcMfuCollector({
      listJobs: async () => [{ id: 'dlc-3', name: 'probe-mlp', gpuCards: 1, quotaId: 'q', gpuName: 'NVIDIA L200' }],
      getJobText: async () => ({ ok: true, text: perfText }),
      writeSamples: async (s) => { writes.push(...s); return { written: s.length }; },
      logger: quiet, now: () => 1,
    });
    const r = await c.tick();
    expect(writes.map((x) => x.name)).toEqual([DLC_TOKENS_METRIC]);
    expect(r.errors).toBe(0);
    expect(r.jobsOut[0]).toMatchObject({ available: false, code: 'MISSING_PEAK', tokensPerSec: 151703.7, mfu: null });

    let called = false;
    const c2 = createDlcMfuCollector({
      listJobs: async () => [{ id: 'dlc-x', name: 'x', gpuCards: 1, quotaId: 'q', gpuName: 'GP7V' }],
      getJobText: async () => ({ ok: false, error: 'boom' }),
      writeSamples: async () => { called = true; return { written: 1 }; },
      logger: quiet,
    });
    const r2 = await c2.tick();
    expect(called).toBe(false);
    expect(r2.errors).toBe(1);
    expect(r2.written).toBe(0);
  });

  it('NVIDIA L20 有峰值 → 写 tokens/s + mfu（不再缺峰值）', async () => {
    const text = 'QWEN4_PERF ' + JSON.stringify({ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16' });
    const writes = [];
    const c = createDlcMfuCollector({
      listJobs: async () => [{ id: 'dlc-l20', name: 'qwen3.6-35b-a3b', gpuCards: 1, quotaId: 'q', gpuName: 'NVIDIA L20' }],
      getJobText: async () => ({ ok: true, text }),
      writeSamples: async (s) => { writes.push(...s); return { written: s.length }; },
      logger: quiet, now: () => 1,
    });
    const r = await c.tick();
    expect(writes.map((x) => x.name).sort()).toEqual([DLC_TOKENS_METRIC, DLC_MFU_METRIC].sort());
    expect(writes.find((x) => x.name === DLC_MFU_METRIC).value).toBe(7.53);
    expect(r.jobsOut[0]).toMatchObject({ available: true });
  });

  it('enabled=false 不启动；start/stop 不抛', () => {
    const c = createDlcMfuCollector({ enabled: false, listJobs: async () => [], getJobText: async () => ({ ok: false }), writeSamples: async () => ({ written: 0 }), logger: quiet });
    expect(c.start()).toEqual({ started: false });
    expect(c.isRunning()).toBe(false);
    c.stop();
    const c2 = createDlcMfuCollector({ listJobs: async () => [], getJobText: async () => ({ ok: false }), writeSamples: async () => ({ written: 0 }), logger: quiet, initialDelayMs: 0, intervalMs: 100000 });
    expect(c2.start()).toEqual({ started: true });
    expect(c2.isRunning()).toBe(true);
    c2.stop();
    expect(c2.isRunning()).toBe(false);
  });
  it('多阶段：TSDB 写 stage/role 标签序列（不写无 stage 的作业级）', async () => {
    const text = [
      'PERF ' + JSON.stringify({ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16', params_active: 3, objective: 'rl', stage: 'train' }),
      'PERF ' + JSON.stringify({ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16', params_active: 3, objective: 'rl', stage: 'rollout', flops: 6.24e12, flops_source: 'measured' }),
    ].join('\n');
    const writes = [];
    const c = createDlcMfuCollector({
      listJobs: async () => [{ id: 'dlc-multi', name: 'multi-stage-job', gpuCards: 1, quotaId: 'q', gpuName: 'A100' }],
      getJobText: async () => ({ ok: true, text }),
      writeSamples: async (samples) => { writes.push(...samples); return { written: samples.length }; },
      logger: quiet, now: () => 2000,
    });
    const r = await c.tick();
    expect(r.samples).toBeGreaterThan(0);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((x) => x.labels.stage && x.labels.role)).toBe(true);
    expect(writes.some((x) => x.labels.stage === 'train' && x.name === DLC_MFU_METRIC)).toBe(true);
    expect(writes.some((x) => x.labels.stage === 'rollout' && x.name === DLC_MFU_METRIC)).toBe(true);
    expect(writes.filter((x) => x.labels.stage == null)).toEqual([]);
  });
  it('评估后写 mfuStatus 缓存（available 且非参考 → has）', async () => {
    _clearMfuStatusCache();
    const c = createDlcMfuCollector({
      listJobs: async () => [{ id: 'dlc-cache', name: 'probe-mlp', gpuCards: 1, quotaId: 'q', gpuName: 'GP7V' }],
      getJobText: async () => ({ ok: true, text: perfText }),
      writeSamples: async (samples) => ({ written: samples.length }),
      logger: quiet, now: () => 3000,
    });
    await c.tick();
    expect(getMfuStatus('dlc-cache')).toBe('has');
  });
});
