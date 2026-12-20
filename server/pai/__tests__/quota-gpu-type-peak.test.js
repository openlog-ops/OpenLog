/**
 * T3 测试补强：真实 resolveQuotaGpuType 逻辑（mock PAI listQuotas）→ 峰值 → /mfu 路由路径；
 * 别名 GU7E→A100-80G、GU8IS→L20 不影响非 GP7V 的 P0/P2 拒绝。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import http from 'node:http';

const mocks = vi.hoisted(() => ({
  listQuotas: vi.fn(),
  getJob: vi.fn(),
  getPodLogs: vi.fn(),
}));

vi.mock('../quota.js', () => ({
  listQuotas: mocks.listQuotas,
  getQuota: vi.fn(), listNodes: vi.fn(), listNodePods: vi.fn(), listQuotaWorkloads: vi.fn(),
}));
vi.mock('../dlc.js', () => ({
  getJob: mocks.getJob, getPodLogs: mocks.getPodLogs,
  getJobPagedLogs: vi.fn(), getJobEvents: vi.fn(), getJobMetrics: vi.fn(), stopJob: vi.fn(), listJobs: vi.fn(),
}));

import {
  resolveQuotaGpuType, _resetQuotaGpuTypeCacheForTests,
  priorityApplicable, priorityApplicableForSnapshot, buildPriorityRules,
} from '../priority-rules.js';
import { lookupPeakInfo } from '../../gpu-mfu.js';
import createCloudRouter from '../../routes/cloud.js';

const QUOTAS = [
  { quotaId: 'q-a100', gpuType: 'GU7E', gpuSpec: 'A100-80G', allocatableGpu: 8 },
  { quotaId: 'q-l20', gpuType: 'GU8IS', gpuSpec: 'GU8IS', allocatableGpu: 8 },
  { quotaId: 'q-gp7v', gpuType: 'GP7V', gpuSpec: 'GP7V', allocatableGpu: 96 },
];

beforeEach(() => {
  delete process.env.OPENLOG_PAI_QUOTA;
  delete process.env.OPENLOG_PAI_QUOTA_GPU_TYPE;
  delete process.env.OPENLOG_PAI_QUOTA_GPU_TYPE_MAP;
  process.env.ALIBABA_CLOUD_ACCESS_KEY_ID = 'test-ak';
  process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET = 'test-sk';
  process.env.OPENLOG_PAI_REGION = 'cn-wulanchabu';
  process.env.OPENLOG_PAI_JOB_WORKSPACE = 'ws-test';
  _resetQuotaGpuTypeCacheForTests();
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.listQuotas.mockResolvedValue({ ok: true, quotas: QUOTAS });
});

async function start() {
  const app = express();
  app.use(express.json());
  app.use(createCloudRouter({ ensureSettings: () => ({}), saveSettings: () => {}, getTsdbStore: () => null }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

const PERF_LINE = 'PERF ' + JSON.stringify({
  step: 1, tokens: 1000, seconds: 1.0, cards: 1, model: 'probe-mlp', dtype: 'bf16',
  params_active: 0.268435456, objective: 'sft', tuning: 'full', stage: 'train',
});

describe('T3 配额代号 → 峰值与优先级边界', () => {
  it('GU7E→A100-80G（312）、GU8IS→L20（119.5/fp8 239）、GP7V→123 官方；别名不改非 GP7V 判定', async () => {
    expect(await resolveQuotaGpuType({ quotaId: 'q-a100' })).toBe('A100-80G');
    expect(await resolveQuotaGpuType({ quotaId: 'q-l20' })).toBe('L20');
    expect(await resolveQuotaGpuType({ quotaId: 'q-gp7v' })).toBe('GP7V');
    expect(lookupPeakInfo('A100-80G', 'bf16')).toMatchObject({ tflops: 312, source: 'nvidia-a100-datasheet', confidence: 'verified', dense: true });
    expect(lookupPeakInfo('L20', 'bf16')).toMatchObject({ tflops: 119.5, source: 'spec-table-2026-12-20', confidence: 'rated-unverified', dense: true });
    expect(lookupPeakInfo('L20', 'fp8').tflops).toBe(239);
    expect(lookupPeakInfo('GP7V', 'bf16')).toMatchObject({ tflops: 123, source: 'official-2026-12-17', confidence: 'verified' });
    // 原始代号直接查峰值也兼容
    expect(lookupPeakInfo('GU7E', 'bf16').tflops).toBe(312);
    expect(lookupPeakInfo('GU8IS', 'bf16').tflops).toBe(119.5);

    for (const g of ['GU7E', 'GU8IS', 'A100-80G', 'L20']) {
      expect(priorityApplicable(g)).toBe(false);
      expect(priorityApplicableForSnapshot({ quotaId: 'q-a100', gpuType: g })).toBe(false);
      const rules = buildPriorityRules({ quotaId: 'q-a100', gpuType: g });
      expect(rules.applicable).toBe(false);
      expect(rules.p0Available).toBe(false);
      expect(rules.levels).toEqual([]); // P0/P2 不可用/不展示
    }
    expect(priorityApplicable('GP7V')).toBe(true);
  });

  it('/mfu 路由：A100（GU7E 配额）→ A100-80G peak 312；L20（GU8IS 配额）→ L20 peak 119.5', async () => {
    mocks.getJob.mockImplementation(async ({ jobId }) => ({
      ok: true,
      body: {
        Pods: [{ PodId: `pod-${jobId}` }], RequestGPU: 1, DisplayName: 'probe-mlp', Status: 'Succeeded',
        ResourceId: jobId === 'job-a100' ? 'q-a100' : 'q-l20',
      },
    }));
    mocks.getPodLogs.mockImplementation(async ({ podId }) => ({ ok: true, body: { Logs: [PERF_LINE] } }));
    const h = await start();
    try {
      const ra = await fetch(`${h.base}/api/cloud/aliyun/jobs/job-a100/mfu`);
      const ba = await ra.json();
      expect(ra.status).toBe(200);
      expect(ba).toMatchObject({ ok: true, available: true, gpuName: 'A100-80G', peakTflops: 312, cards: 1, samples: 1, mfuCaliber: '6p' });
      expect(ba.mfu).toBeGreaterThan(0);

      const rl = await fetch(`${h.base}/api/cloud/aliyun/jobs/job-l20/mfu`);
      const bl = await rl.json();
      expect(rl.status).toBe(200);
      expect(bl).toMatchObject({ ok: true, available: true, gpuName: 'L20', peakTflops: 119.5, cards: 1, samples: 1, mfuCaliber: '6p' });
      expect(bl.mfu).toBeGreaterThan(ba.mfu); // 同吞吐下 L20 峰值更低 → MFU 更高
      expect(bl.mfu).toBeCloseTo(ba.mfu * 312 / 119.5, 1);
    } finally { await h.close(); }
  });
});
