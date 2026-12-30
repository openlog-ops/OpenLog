/**
 * DLC MFU 路由级测试（express + mock PAI）：正常出数 / L20 有峰值 / 未知型号缺峰值 / 无 Pod / PAI 失败。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  getJob: vi.fn(), getPodLogs: vi.fn(), getJobPagedLogs: vi.fn(),
  stopJob: vi.fn(), getJobEvents: vi.fn(), getJobMetrics: vi.fn(),
  resolveQuotaGpuType: vi.fn(),
  listQuotaWorkloads: vi.fn(), getQuota: vi.fn(), listNodes: vi.fn(), listNodePods: vi.fn(), listQuotas: vi.fn(),
  listJobs: vi.fn(),
}));
vi.mock('../pai/dlc.js', () => ({
  getJob: mocks.getJob, getJobEvents: mocks.getJobEvents, getJobMetrics: mocks.getJobMetrics,
  stopJob: mocks.stopJob, getJobPagedLogs: mocks.getJobPagedLogs, getPodLogs: mocks.getPodLogs,
  listJobs: mocks.listJobs,
}));
vi.mock('../pai/priority-rules.js', () => ({ resolveQuotaGpuType: mocks.resolveQuotaGpuType }));
vi.mock('../pai/quota.js', () => ({
  getQuota: mocks.getQuota, listNodes: mocks.listNodes, listNodePods: mocks.listNodePods,
  listQuotaWorkloads: mocks.listQuotaWorkloads, listQuotas: mocks.listQuotas,
}));

import { _clearMfuStatusCache, configureMfuStatusPersistence, recordMfuStatus, MFU_STATUS_KV_KEY } from '../pai/mfu-status-cache.js';
import createCloudRouter from '../routes/cloud.js';

const store = { cloudAccounts: [] };
async function start() {
  const app = express();
  app.use(express.json());
  app.use(createCloudRouter({ ensureSettings: () => store, saveSettings: () => {} }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

const dir = path.join(process.cwd(), 'server/pai/__tests__/fixtures');
const dlcm9 = JSON.parse(fs.readFileSync(path.join(dir, 'dlcm9-qwen4-perf-samples.json'), 'utf8'));
const probe = JSON.parse(fs.readFileSync(path.join(dir, 'probe-mfu-perf.json'), 'utf8'));
const dlLines = dlcm9.samples.map((s) => `QWEN4_PERF ${JSON.stringify(s)}`);
const probeLines = probe.samples.map((s) => `QWEN4_PERF ${JSON.stringify(s)}`);

beforeEach(() => {
  _clearMfuStatusCache();
  process.env.ALIBABA_CLOUD_ACCESS_KEY_ID = 'test-ak';
  process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET = 'test-sk';
  process.env.OPENLOG_PAI_QUOTA = 'q-gp7v';
  process.env.OPENLOG_PAI_REGION = 'cn-wulanchabu';
  process.env.OPENLOG_PAI_JOB_WORKSPACE = 'ws-test';
  for (const m of Object.values(mocks)) m.mockReset();
});

describe('GET /api/cloud/aliyun/jobs/:id/mfu', () => {
  it('dlcm9 fixture：200 → tokens/s 1843.68、MFU 3.37%、样本 457、cards 8、P 3B 来自模型名、peak 123', async () => {
    mocks.getJob.mockResolvedValue({ ok: true, body: {
      Pods: [{ PodId: 'pod-1' }], RequestGPU: 8, DisplayName: dlcm9.job.displayName, ResourceId: 'q-gp7v',
    } });
    mocks.getPodLogs.mockResolvedValue({ ok: true, body: { Logs: dlLines } });
    mocks.resolveQuotaGpuType.mockResolvedValue('GP7V');
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-test/mfu`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.ok).toBe(true);
      expect(b.available).toBe(true);
      expect(b.tokensPerSec).toBe(1843.68);
      expect(b.mfu).toBe(3.37);
      expect(b.samples).toBe(457);
      expect(b.cards).toBe(8);
      expect(b.paramsActiveB).toBe(3);
      expect(b.paramsSource).toBe('name');
      expect(b.peakTflops).toBe(123);
      expect(b.quotaId).toBe('q-gp7v');
      expect(b.gpuName).toBe('GP7V');
      expect(b.fetchedAt).toBeTruthy();
      expect(mocks.getPodLogs).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'dlc-test', podId: 'pod-1', line: 2000 }));
      expect(mocks.resolveQuotaGpuType).toHaveBeenCalledWith({ quotaId: 'q-gp7v' });
    } finally { await h.close(); }
  });

  it('NVIDIA L20 有峰值（稠密 119.5）：available:true、MFU 3.47（dlcm9 fixture，8 卡）', async () => {
    mocks.getJob.mockResolvedValue({ ok: true, body: { Pods: [{ PodId: 'pod-l20' }], RequestGPU: 8, DisplayName: dlcm9.job.displayName, ResourceId: 'q-l20' } });
    mocks.getPodLogs.mockResolvedValue({ ok: true, body: { Logs: dlLines } });
    mocks.resolveQuotaGpuType.mockResolvedValue('NVIDIA L20');
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-l20/mfu`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.available).toBe(true);
      expect(b.peakTflops).toBe(119.5);
      expect(b.tokensPerSec).toBe(1843.68);
      expect(b.mfu).toBe(3.47);
    } finally { await h.close(); }
  });

  it('未知型号（NVIDIA L200）仍缺峰值：available:false / MISSING_PEAK、tokens/s 仍给、mfu:null（不写 0）', async () => {
    mocks.getJob.mockResolvedValue({ ok: true, body: { Pods: [{ PodId: 'pod-2' }], RequestGPU: 1, DisplayName: 'probe-mlp', ResourceId: 'q-l200' } });
    mocks.getPodLogs.mockResolvedValue({ ok: true, body: { Logs: probeLines } });
    mocks.resolveQuotaGpuType.mockResolvedValue('NVIDIA L200');
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-l200/mfu`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.available).toBe(false);
      expect(b.code).toBe('MISSING_PEAK');
      expect(b.tokensPerSec).toBe(151703.7);
      expect(b.mfu).toBeNull();
    } finally { await h.close(); }
  });

  it('无 Pod（排队/启动中）→ 200 available:false code NO_POD；PAI 失败 → 502 带 error/permission', async () => {
    mocks.getJob.mockResolvedValue({ ok: true, body: { Pods: [], RequestGPU: 1 } });
    let h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-q/mfu`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.code).toBe('NO_POD');
      expect(b.available).toBe(false);
    } finally { await h.close(); }

    mocks.getJob.mockResolvedValue({ ok: true, body: { Pods: [{ PodId: 'p' }], RequestGPU: 1 } });
    mocks.getPodLogs.mockResolvedValue({ ok: false, code: 'OperationForbidden', error: 'No permission paidlc:GetPodLogs for resource: dlcjob-1' });
    h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-perm/mfu`);
      const b = await r.json();
      expect(r.status).toBe(502);
      expect(b.code).toBe('OperationForbidden');
      expect(b.permission).toBeTruthy();
    } finally { await h.close(); }
  });
});

describe('GET /api/cloud/aliyun/workloads（全部工作负载；DLC 详情入口不依赖空转）', () => {
  it('返回 Running + 排队的 DLC/DSW（不按 idleCards 过滤），DLC 排在前面', async () => {
    const rawWl = [
      { WorkloadId: 'dsw-1', WorkloadName: 'dev', WorkloadType: 'dsw', WorkloadStatus: 'Running' },
      { WorkloadId: 'dlc-running', WorkloadName: 'dlc 正常跑（空转 0）', WorkloadType: 'dlc', WorkloadStatus: 'Running' },
      { WorkloadId: 'dlc-queued', WorkloadName: 'dlc 排队', WorkloadType: 'dlc', WorkloadStatus: 'Queuing' },
    ];
    const normalized = [
      { id: 'dsw-1', name: 'dev', type: 'dsw', status: 'Running', gpuCards: 4, queuePosition: null, user: 'u0' },
      { id: 'dlc-running', name: 'dlc 正常跑（空转 0）', type: 'dlc', status: 'Running', gpuCards: 16, queuePosition: null, user: 'u1' },
      { id: 'dlc-queued', name: 'dlc 排队', type: 'dlc', status: 'Queuing', gpuCards: 8, queuePosition: 1, user: 'u2' },
    ];
    mocks.listQuotaWorkloads.mockResolvedValue({ ok: true, body: { Workloads: rawWl, TotalCount: 3 }, workloads: normalized, total: 3 });
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/workloads?quotaId=q-gp7v`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.ok).toBe(true);
      expect(b.quotaId).toBe('q-gp7v');
      expect(b.workloads.map((w) => w.id)).toEqual(['dlc-queued', 'dlc-running', 'dsw-1']);
      expect(b.workloads.find((w) => w.id === 'dlc-running')).toMatchObject({ type: 'dlc', status: 'Running', gpuCards: 16 });
      expect(b.workloads.find((w) => w.id === 'dlc-queued').queuePosition).toBe(1);
      expect(mocks.listQuotaWorkloads).toHaveBeenCalled();
    } finally { await h.close(); }
  });
});

describe('GET /api/cloud/aliyun/recent-jobs（最近作业，含已结束）', () => {
  it('ListJobs(workspace) → 按 createdAt 倒序、字段齐全、totalCount/complete', async () => {
    mocks.listJobs.mockResolvedValue({ ok: true, totalCount: 3, jobs: [
      { JobId: 'dlc-old', DisplayName: 'old', Status: 'Stopped', RequestGPU: 1, GmtCreateTime: '2026-12-14T00:00:00Z', GmtFinishTime: '2026-12-14T00:01:00Z' },
      { JobId: 'dlc-new', DisplayName: 'new', Status: 'Succeeded', RequestGPU: 2, GmtCreateTime: '2026-12-16T00:00:00Z', GmtRunningTime: '2026-12-16T00:00:30Z', GmtFinishTime: '2026-12-16T00:01:00Z' },
      { JobId: 'dlc-run', DisplayName: 'run', Status: 'Running', RequestGPU: 4, GmtCreateTime: '2026-12-15T00:00:00Z' },
    ] });
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/recent-jobs?pageSize=2`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.ok).toBe(true);
      expect(b.totalCount).toBe(3);
      expect(b.complete).toBe(true); // #419 new contract: snapshot complete flag (all 3 loaded); hasMore reflects page slice
      expect(b.scope).toBe('workspace-visible');
      expect(b.showOwn).toBe(false);
      expect(b.matchedCount).toBe(3);
      expect(b.hasMore).toBe(true);
      expect(b.jobs.map((j) => j.id)).toEqual(['dlc-new', 'dlc-run']);
      expect(b.jobs[0]).toMatchObject({ name: 'new', status: 'Succeeded', gpuCards: 2, startedAt: '2026-12-16T00:00:30Z', finishedAt: '2026-12-16T00:01:00Z' });
      expect(b.jobs[1]).toMatchObject({ status: 'Running', createdAt: '2026-12-15T00:00:00Z' });
      const r2 = await fetch(`${h.base}/api/cloud/aliyun/recent-jobs?pageSize=2&pageNumber=2`);
      const b2 = await r2.json();
      expect(b2.jobs.map((j) => j.id)).toEqual(['dlc-old']);
      expect(b2.hasMore).toBe(false);
      expect(mocks.listJobs).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws-test', showOwn: false, pageNumber: 1 }));
    } finally { await h.close(); }
  });

  it('ListJobs 失败 → 502 带 error/code/permission', async () => {
    mocks.listJobs.mockResolvedValue({ ok: false, code: 'OperationForbidden', error: 'No permission paidlc:ListJobs for resource: ws', hint: 'hint' });
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/recent-jobs`);
      const b = await r.json();
      expect(r.status).toBe(502);
      expect(b.ok).toBe(false);
      expect(b.code).toBe('OperationForbidden');
      expect(b.permission).toBeTruthy();
    } finally { await h.close(); }
  });
});

describe('B 批：MFU 元数据 / >100 / 合成基准（路由）', () => {
  it('GP7V + mfu-probe DisplayName + 超 100% 数据 → flags/caveat/peakSource/achievedTflops/synthetic', async () => {
    const logs = 'PERF ' + JSON.stringify({ step: 1, tokens: 8000, seconds: 1, cards: 1, model: 'probe-mlp', dtype: 'bf16', params_active: 3 });
    mocks.getJob.mockResolvedValue({ ok: true, body: { Pods: [{ PodId: 'pod-b1' }], RequestGPU: 1, DisplayName: 'mfu-probe-1card-20261217', ResourceId: 'q-gp7v' } });
    mocks.getPodLogs.mockResolvedValue({ ok: true, body: { Logs: logs } });
    mocks.resolveQuotaGpuType.mockResolvedValue('GP7V');
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-b1/mfu`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.available).toBe(true);
      expect(b.mfu).toBe(117.07);
      expect(b.flags).toContain('MFU_GT_100');
      expect(b.caveat).toBeTruthy();
      expect(b.achievedTflops).toBe(144);
      expect(b.peakSource).toBe('official-2026-12-17');
      expect(b.peakConfidence).toBe('verified');
      expect(b.synthetic).toBe(true);
      expect(b.syntheticLabel).toBe('合成基准（非真实训练）');
    } finally { await h.close(); }
  });
});

describe('C1：多阶段 API stage 分解', () => {
  it('RL train+rollout 两阶段：顶层 MULTI_STAGE，stages[] 各自 available/mfu/tokens/s', async () => {
    const logs = [
      'PERF ' + JSON.stringify({ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16', params_active: 3, objective: 'rl', stage: 'train' }),
      'PERF ' + JSON.stringify({ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16', params_active: 3, objective: 'rl', stage: 'rollout', flops: 6.24e12, flops_source: 'measured' }),
    ].join('\n');
    mocks.getJob.mockResolvedValue({ ok: true, body: { Pods: [{ PodId: 'pod-ms' }], RequestGPU: 1, DisplayName: 'multi-stage-job', ResourceId: 'q-ms' } });
    mocks.getPodLogs.mockResolvedValue({ ok: true, body: { Logs: logs } });
    mocks.resolveQuotaGpuType.mockResolvedValue('A100');
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-multi/mfu`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.available).toBe(false);
      expect(b.code).toBe('MULTI_STAGE');
      expect(b.mfu).toBeNull();
      expect(b.tokensPerSec).toBeNull();
      expect(b.stages.length).toBe(2);
      const tr = b.stages.find((x) => x.stage === 'train');
      const ro = b.stages.find((x) => x.stage === 'rollout');
      expect(tr.available).toBe(true);
      expect(tr.mfu).toBe(2.88);
      expect(tr.tokensPerSec).toBe(500);
      expect(ro.available).toBe(true);
      expect(ro.mfuCaliber).toBe('flops');
      expect(ro.mfu).toBe(1);
      expect(ro.tokensPerSec).toBe(500);
    } finally { await h.close(); }
  });
});

describe('C2：inferred / emptyKind 分类 / 列表 inferred', () => {
  it('无 Pod + EnvPreparing：emptyKind=NO_LOGS，inferred 来自 DisplayName/UserCommand/Image', async () => {
    mocks.getJob.mockResolvedValue({ ok: true, body: { Pods: [], Status: 'EnvPreparing', DisplayName: 'text2cad_qwen38_27b_v95_unsloth', UserCommand: 'bash launch_dlc.sh --lora', Image: 'ppu-train', RequestGPU: 16 } });
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-env/mfu`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.code).toBe('NO_POD');
      expect(b.emptyKind).toBe('NO_LOGS');
      expect(b.inferred).toMatchObject({ objective: 'sft', tuning: 'lora', framework: 'unsloth' });
    } finally { await h.close(); }
  });

  it('Running 无 PERF → RUNNING_NO_PERF；Succeeded 无 PERF → HISTORICAL_NO_STRUCTURED；有 PERF 缺峰值 → PERF_MISSING_FIELDS', async () => {
    const h = await start();
    try {
      mocks.getJob.mockResolvedValue({ ok: true, body: { Pods: [{ PodId: 'p-c2' }], Status: 'Running', DisplayName: 'job-a', RequestGPU: 1 } });
      mocks.getPodLogs.mockResolvedValue({ ok: true, body: { Logs: '' } });
      mocks.resolveQuotaGpuType.mockResolvedValue('GP7V');
      let r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-run/mfu`);
      let b = await r.json();
      expect(b.emptyKind).toBe('RUNNING_NO_PERF');
      expect(b.code).toBe('NO_PERF_LINES');

      mocks.getJob.mockResolvedValue({ ok: true, body: { Pods: [{ PodId: 'p-c2' }], Status: 'Succeeded', DisplayName: 'job-old', RequestGPU: 1 } });
      r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-old/mfu`);
      b = await r.json();
      expect(b.emptyKind).toBe('HISTORICAL_NO_STRUCTURED');

      const perfNoPeak = 'PERF ' + JSON.stringify({ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'fp8', params_active: 3 });
      mocks.getJob.mockResolvedValue({ ok: true, body: { Pods: [{ PodId: 'p-c2' }], Status: 'Running', DisplayName: 'job-fp8', RequestGPU: 1 } });
      mocks.getPodLogs.mockResolvedValue({ ok: true, body: { Logs: perfNoPeak } });
      mocks.resolveQuotaGpuType.mockResolvedValue('GP7V');
      r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-fp8/mfu`);
      b = await r.json();
      expect(b.code).toBe('MISSING_PEAK');
      expect(b.emptyKind).toBe('PERF_MISSING_FIELDS');
    } finally { await h.close(); }
  });

  it('列表条目带 inferred/mfuStatus（/recent-jobs）', async () => {
    mocks.listJobs.mockResolvedValue({ ok: true, totalCount: 1, jobs: [
      { JobId: 'dlc-u', DisplayName: 'text2cad_qwen38_27b_v95_unsloth', Status: 'Succeeded', RequestGPU: 16, GmtCreateTime: '2026-12-17T00:00:00Z' },
    ] });
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/recent-jobs`);
      const b = await r.json();
      expect(b.jobs[0].inferred).toMatchObject({ objective: 'sft', tuning: 'lora', framework: 'unsloth' });
      expect(b.jobs[0].mfuStatus).toBeNull();
    } finally { await h.close(); }
  });
});

describe('C2 补：mfuStatus 轻量缓存（评估入口写 / 列表读）', () => {
  it('/mfu 写入 has/missing/multi；/workloads 与 /recent-jobs 读缓存；无缓存 null', async () => {
    const hasLogs = 'PERF ' + JSON.stringify({ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16', params_active: 3 });
    const multiLogs = [
      'PERF ' + JSON.stringify({ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16', params_active: 3, objective: 'rl', stage: 'train' }),
      'PERF ' + JSON.stringify({ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16', params_active: 3, objective: 'rl', stage: 'rollout', flops: 6.24e12, flops_source: 'measured' }),
    ].join('\n');
    const logsByJob = { 'dlc-has': hasLogs, 'dlc-miss': '', 'dlc-multi': multiLogs };
    mocks.getJob.mockImplementation(async (opts) => ({ ok: true, body: { Pods: [{ PodId: `pod-${opts.jobId}` }], Status: opts.jobId === 'dlc-miss' ? 'Running' : 'Succeeded', DisplayName: `job-${opts.jobId}`, RequestGPU: 1, ResourceId: 'q' } }));
    mocks.getPodLogs.mockImplementation(async (opts) => ({ ok: true, body: { Logs: logsByJob[opts.jobId] ?? '' } }));
    mocks.resolveQuotaGpuType.mockResolvedValue('GP7V');
    const h = await start();
    try {
      // 评估入口写缓存（3 个：has / missing / multi）；dlc-null 从未打开详情 → 无缓存
      await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-has/mfu`);
      await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-miss/mfu`);
      await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-multi/mfu`);

      const wl = ['dlc-has', 'dlc-miss', 'dlc-multi', 'dlc-null'].map((id) => ({ id, name: id, type: 'dlc', status: 'Running', gpuCards: 1, queuePosition: null, user: '' }));
      mocks.listQuotaWorkloads.mockResolvedValue({ ok: true, body: { Workloads: wl.map((w) => ({ WorkloadId: w.id, WorkloadName: w.name, WorkloadType: w.type, WorkloadStatus: w.status })), TotalCount: 4 }, workloads: wl, total: 4 });
      let r = await fetch(`${h.base}/api/cloud/aliyun/workloads?quotaId=q-gp7v`);
      let b = await r.json();
      expect(r.status).toBe(200);
      const wm = Object.fromEntries(b.workloads.map((w) => [w.id, w.mfuStatus]));
      expect(wm).toMatchObject({ 'dlc-has': 'has', 'dlc-miss': 'missing', 'dlc-multi': 'multi', 'dlc-null': null });

      mocks.listJobs.mockResolvedValue({ ok: true, totalCount: 4, jobs: ['dlc-has', 'dlc-miss', 'dlc-multi', 'dlc-null'].map((id) => ({ JobId: id, DisplayName: id, Status: 'Succeeded', RequestGPU: 1, GmtCreateTime: '2026-12-17T00:00:00Z' })) });
      r = await fetch(`${h.base}/api/cloud/aliyun/recent-jobs`);
      b = await r.json();
      expect(r.status).toBe(200);
      const rm = Object.fromEntries(b.jobs.map((j) => [j.id, j.mfuStatus]));
      expect(rm).toMatchObject({ 'dlc-has': 'has', 'dlc-miss': 'missing', 'dlc-multi': 'multi', 'dlc-null': null });
    } finally { await h.close(); }
  });
});

describe('T6 recent-jobs 读取持久化状态（多实例/重启）', () => {
  it('内存缓存为空时从 KV 恢复 mfuStatus（multi/has/missing 不丢）', async () => {
    const mem = { [MFU_STATUS_KV_KEY]: {
      'dlc-persisted-multi': { status: 'multi', at: Date.now() },
      'dlc-persisted-has': { status: 'has', at: Date.now() },
    } };
    configureMfuStatusPersistence({ read: async (key) => mem[key] ?? null, write: async () => {}, logger: () => {} });
    _clearMfuStatusCache();
    mocks.listJobs.mockResolvedValue({ ok: true, totalCount: 2, jobs: [
      { JobId: 'dlc-persisted-multi', DisplayName: 'm', Status: 'Succeeded', RequestGPU: 1, GmtCreateTime: '2026-12-16T00:00:00Z' },
      { JobId: 'dlc-persisted-has', DisplayName: 'h', Status: 'Succeeded', RequestGPU: 1, GmtCreateTime: '2026-12-16T00:01:00Z' },
    ] });
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/recent-jobs?pageSize=20`);
      const b = await r.json();
      expect(r.status).toBe(200);
      const byId = Object.fromEntries(b.jobs.map((j) => [j.id, j.mfuStatus]));
      expect(byId['dlc-persisted-multi']).toBe('multi');
      expect(byId['dlc-persisted-has']).toBe('has');
    } finally {
      await h.close();
      configureMfuStatusPersistence(null);
      _clearMfuStatusCache();
    }
  });
});

describe('T7 /mfu 日志短 TTL 缓存（同 key 复用 + 标记 cached/at）', () => {
  it('同一作业连续两次 /mfu：getPodLogs 只打一次；第二次 logCached=true 且 logCachedAt 有值', async () => {
    mocks.getJob.mockResolvedValue({ ok: true, body: {
      Pods: [{ PodId: 'pod-cache-1' }], RequestGPU: 1, DisplayName: probe.job.displayName, Status: 'Succeeded', ResourceId: 'q-gp7v',
    } });
    mocks.getPodLogs.mockResolvedValue({ ok: true, body: { Logs: probeLines } });
    mocks.resolveQuotaGpuType.mockResolvedValue('GP7V');
    const h = await start();
    try {
      const r1 = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-cache-test/mfu`);
      const b1 = await r1.json();
      expect(r1.status).toBe(200);
      expect(b1.ok).toBe(true);
      expect(b1.logCached).toBe(false);
      expect(b1.logCachedAt).toBeTruthy();
      expect(mocks.getPodLogs).toHaveBeenCalledTimes(1);

      const r2 = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-cache-test/mfu`);
      const b2 = await r2.json();
      expect(r2.status).toBe(200);
      expect(b2.ok).toBe(true);
      expect(b2.logCached).toBe(true);
      expect(b2.logCachedAt).toBe(b1.logCachedAt);
      expect(mocks.getPodLogs).toHaveBeenCalledTimes(1);
    } finally { await h.close(); }
  });
});

describe('T7 可配 TTL：OPENLOG_PAI_JOB_LOG_CACHE_TTL_MS=0 关闭成功缓存', () => {
  it('两次 /mfu 各打一次 getPodLogs（TTL=0）', async () => {
    const old = process.env.OPENLOG_PAI_JOB_LOG_CACHE_TTL_MS;
    process.env.OPENLOG_PAI_JOB_LOG_CACHE_TTL_MS = '0';
    mocks.getJob.mockResolvedValue({ ok: true, body: { Pods: [{ PodId: 'pod-ttl0' }], RequestGPU: 1, DisplayName: 'probe-mlp', Status: 'Succeeded', ResourceId: 'q-gp7v' } });
    mocks.getPodLogs.mockResolvedValue({ ok: true, body: { Logs: probeLines } });
    mocks.resolveQuotaGpuType.mockResolvedValue('GP7V');
    const h = await start();
    try {
      await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-ttl0/mfu`);
      await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-ttl0/mfu`);
      expect(mocks.getPodLogs).toHaveBeenCalledTimes(2);
    } finally {
      await h.close();
      if (old === undefined) delete process.env.OPENLOG_PAI_JOB_LOG_CACHE_TTL_MS; else process.env.OPENLOG_PAI_JOB_LOG_CACHE_TTL_MS = old;
    }
  });
});

describe('T7 测试补强：路由级 TTL 过期/并发 singleflight/普通失败不缓存/限流退避', () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function mockJobAndLogs(podId, logs = probeLines) {
    mocks.getJob.mockResolvedValue({ ok: true, body: {
      Pods: [{ PodId: podId }], RequestGPU: 1, DisplayName: probe.job.displayName, Status: 'Succeeded', ResourceId: 'q-gp7v',
    } });
    mocks.resolveQuotaGpuType.mockResolvedValue('GP7V');
    return logs;
  }

  it('TTL 过期后再打上游（路由级）：TTL=60ms，第一次 false/第二次 80ms 后 cached=false 且 getPodLogs=2', async () => {
    const old = process.env.OPENLOG_PAI_JOB_LOG_CACHE_TTL_MS;
    process.env.OPENLOG_PAI_JOB_LOG_CACHE_TTL_MS = '60';
    mockJobAndLogs('pod-ttl-expire');
    mocks.getPodLogs.mockResolvedValue({ ok: true, body: { Logs: probeLines } });
    const h = await start();
    try {
      const r1 = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-ttl-expire/mfu`);
      const b1 = await r1.json();
      expect(b1.logCached).toBe(false);
      expect(mocks.getPodLogs).toHaveBeenCalledTimes(1);
      await sleep(100);
      const r2 = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-ttl-expire/mfu`);
      const b2 = await r2.json();
      expect(r2.status).toBe(200);
      expect(b2.logCached).toBe(false);
      expect(mocks.getPodLogs).toHaveBeenCalledTimes(2);
    } finally {
      await h.close();
      if (old === undefined) delete process.env.OPENLOG_PAI_JOB_LOG_CACHE_TTL_MS; else process.env.OPENLOG_PAI_JOB_LOG_CACHE_TTL_MS = old;
    }
  });

  it('3 个并发 /mfu singleflight：getPodLogs 只打 1 次，其他请求带 coalesced 或 cached 标记', async () => {
    mockJobAndLogs('pod-concurrent');
    mocks.getPodLogs.mockImplementation(async () => {
      await sleep(80);
      return { ok: true, body: { Logs: probeLines } };
    });
    const h = await start();
    try {
      const rs = await Promise.all([
        fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-concurrent/mfu`),
        fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-concurrent/mfu`),
        fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-concurrent/mfu`),
      ]);
      const bs = await Promise.all(rs.map((r) => r.json()));
      expect(rs.every((r) => r.status === 200)).toBe(true);
      expect(bs.every((b) => b.ok === true)).toBe(true);
      expect(mocks.getPodLogs).toHaveBeenCalledTimes(1);
      const reused = bs.filter((b) => b.logCached === true || b.logCoalesced === true).length;
      expect(reused).toBeGreaterThanOrEqual(2);
      expect(bs.some((b) => b.logCoalesced === true)).toBe(true);
    } finally { await h.close(); }
  });

  it('普通失败不缓存为成功：第一次 502，第二次重新打上游并 200（cached=false）', async () => {
    mockJobAndLogs('pod-fail-once');
    mocks.getPodLogs
      .mockResolvedValueOnce({ ok: false, code: 'SOME_ERR', error: 'upstream boom' })
      .mockResolvedValueOnce({ ok: true, body: { Logs: probeLines } });
    const h = await start();
    try {
      const r1 = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-fail-once/mfu`);
      const b1 = await r1.json();
      expect(r1.status).toBe(502);
      expect(b1.logBackoff).toBe(false);
      expect(b1.code).toBe('SOME_ERR');
      const r2 = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-fail-once/mfu`);
      const b2 = await r2.json();
      expect(r2.status).toBe(200);
      expect(b2.ok).toBe(true);
      expect(b2.logCached).toBe(false);
      expect(mocks.getPodLogs).toHaveBeenCalledTimes(2);
    } finally { await h.close(); }
  });

  it('限流失败退避窗口内不打上游：两次 /mfu 只打一次 getPodLogs，第二次 502 + logBackoff=true + retryAfterMs', async () => {
    mockJobAndLogs('pod-ratelimit');
    mocks.getPodLogs.mockResolvedValue({ ok: false, code: 'ExceedQuota', error: 'Too many queued queries' });
    const h = await start();
    try {
      const r1 = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-ratelimit/mfu`);
      const b1 = await r1.json();
      expect(r1.status).toBe(502);
      expect(b1.logBackoff).toBe(false);
      expect(b1.code).toBe('ExceedQuota');
      const r2 = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-ratelimit/mfu`);
      const b2 = await r2.json();
      expect(r2.status).toBe(502);
      expect(b2.code).toBe('ExceedQuota');
      expect(b2.logBackoff).toBe(true);
      expect(b2.logRetryAfterMs).toBeGreaterThan(0);
      expect(b2.logCached).toBe(false);
      expect(mocks.getPodLogs).toHaveBeenCalledTimes(1);
    } finally { await h.close(); }
  });
});

describe('C：recent-jobs 返回 LoRA 无 flops 的 mfuRef 参考值', () => {
  it('状态仍 missing，但 mfuRef=71.66 随列表返回', async () => {
    process.env.OPENLOG_PAI_QUOTA = 'q-gp7v';
    process.env.OPENLOG_PAI_REGION = 'cn-wulanchabu';
    process.env.OPENLOG_PAI_JOB_WORKSPACE = 'ws-test';
    recordMfuStatus('dlc-ref-list', { available: true, mfu: 71.66, mfuReferenceOnly: true });
    mocks.listJobs.mockResolvedValue({ ok: true, totalCount: 1, jobs: [
      { JobId: 'dlc-ref-list', DisplayName: 'lora-real', Status: 'Succeeded', RequestGPU: 1, GmtCreateTime: '2026-12-18T00:00:00Z' },
    ] });
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/recent-jobs?pageSize=20`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.jobs[0]).toMatchObject({ id: 'dlc-ref-list', mfuStatus: 'missing', mfuRef: 71.66 });
    } finally { await h.close(); }
  });
});
