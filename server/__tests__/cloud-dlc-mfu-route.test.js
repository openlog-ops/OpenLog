/**
 * DLC MFU 路由级测试（express + mock PAI）：正常出数 / 缺峰值(L20) / 无 Pod / PAI 失败。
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
}));
vi.mock('../pai/dlc.js', () => ({
  getJob: mocks.getJob, getJobEvents: mocks.getJobEvents, getJobMetrics: mocks.getJobMetrics,
  stopJob: mocks.stopJob, getJobPagedLogs: mocks.getJobPagedLogs, getPodLogs: mocks.getPodLogs,
}));
vi.mock('../pai/priority-rules.js', () => ({ resolveQuotaGpuType: mocks.resolveQuotaGpuType }));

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
  process.env.ALIBABA_CLOUD_ACCESS_KEY_ID = 'test-ak';
  process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET = 'test-sk';
  process.env.OPENLOG_PAI_QUOTA = 'q-gp7v';
  process.env.OPENLOG_PAI_REGION = 'cn-wulanchabu';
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

  it('L20（缺峰值）：available:false / MISSING_PEAK、tokens/s 仍给、mfu:null（不写 0）', async () => {
    mocks.getJob.mockResolvedValue({ ok: true, body: { Pods: [{ PodId: 'pod-2' }], RequestGPU: 1, DisplayName: 'probe-mlp', ResourceId: 'q-l20' } });
    mocks.getPodLogs.mockResolvedValue({ ok: true, body: { Logs: probeLines } });
    mocks.resolveQuotaGpuType.mockResolvedValue('L20');
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-l20/mfu`);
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
