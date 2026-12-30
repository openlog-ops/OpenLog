/**
 * DLC 详情/停止控制面路由行为测试（express + mock PAI）。
 * 覆盖：GpuEfficiency 规范化/来源、metrics 显式 opt-in、canStop 活动白名单、stop 终态/env/三道确认守卫。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import http from 'node:http';

const mocks = vi.hoisted(() => ({
  getJob: vi.fn(), getJobEvents: vi.fn(), getJobMetrics: vi.fn(), stopJob: vi.fn(),
  getJobPagedLogs: vi.fn(), getPodLogs: vi.fn(), listJobs: vi.fn(),
}));
vi.mock('../pai/dlc.js', () => ({
  getJob: mocks.getJob, getJobEvents: mocks.getJobEvents, getJobMetrics: mocks.getJobMetrics, stopJob: mocks.stopJob,
  getJobPagedLogs: mocks.getJobPagedLogs, getPodLogs: mocks.getPodLogs, listJobs: mocks.listJobs,
}));
import createCloudRouter from '../routes/cloud.js';

const store = { cloudAccounts: [] };
async function start() {
  const app = express(); app.use(express.json());
  app.use(createCloudRouter({ ensureSettings: () => store, saveSettings: () => {} }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}
const job = (status = 'Running', extra = {}) => ({ ok: true, body: { JobId: 'dlc-x', Status: status, GpuEfficiency: 96.15, Pods: [], ...extra } });
beforeEach(() => {
  process.env.ALIBABA_CLOUD_ACCESS_KEY_ID = 'test-ak';
  process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET = 'test-sk';
  process.env.OPENLOG_PAI_QUOTA = 'q-gp7v';
  process.env.OPENLOG_PAI_REGION = 'cn-wulanchabu';
  process.env.OPENLOG_PAI_WORKSPACE = 'ws-test';
  process.env.OPENLOG_PAI_JOB_WORKSPACE = 'ws-test';
  delete process.env.OPENLOG_DLC_ALLOW_STOP;
  delete process.env.OPENLOG_DEMO;
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.getJob.mockResolvedValue(job());
  mocks.getJobEvents.mockResolvedValue({ ok: true, body: { Events: [] } });
  mocks.getJobMetrics.mockResolvedValue({ ok: true, body: { JobId: 'dlc-x', PodMetrics: null } });
  mocks.stopJob.mockResolvedValue({ ok: true, status: 200 });
});
afterEach(() => { delete process.env.OPENLOG_DLC_ALLOW_STOP; delete process.env.OPENLOG_DEMO; });

describe('GET /api/cloud/aliyun/jobs/:id（详情契约）', () => {
  it('GpuEfficiency 规范化：数值 96.15/0 保留，缺失/null/字符串/负数/>100 → null；来源固定', async () => {
    const h = await start();
    try {
      for (const [raw, expected] of [[96.15, 96.15], [0, 0], [null, null], [undefined, null], ['96.15', null], [-1, null], [101, null], [NaN, null]]) {
        mocks.getJob.mockResolvedValue(job('Running', { GpuEfficiency: raw }));
        const r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-x`);
        const b = await r.json();
        expect(r.status).toBe(200);
        expect(b.gpuEfficiency).toBe(expected);
        expect(b.gpuEfficiencySource).toBe('pai-dlc:GetJob');
      }
    } finally { await h.close(); }
  });

  it('默认不调用 GetJobMetrics；仅 ?metrics=1 才调用，PodMetrics null 原样返回且不报错', async () => {
    const h = await start();
    try {
      let r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-x`);
      let b = await r.json();
      expect(r.status).toBe(200); expect(b.metrics).toBeNull();
      expect(mocks.getJobMetrics).not.toHaveBeenCalled();
      r = await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-x?metrics=1`);
      b = await r.json();
      expect(r.status).toBe(200); expect(b.metrics).toEqual({ JobId: 'dlc-x', PodMetrics: null });
      expect(mocks.getJobMetrics).toHaveBeenCalledTimes(1);
      expect(b.gaps.filter((g) => g.api === 'GetJobMetrics')).toHaveLength(0);
    } finally { await h.close(); }
  });

  it('canStop 活动白名单：活动状态 true；终态/未知/GetJob 失败/env=0 false + reason', async () => {
    const h = await start();
    try {
      for (const s of ['Running', 'Queuing', 'Queued', 'Creating', 'EnvPreparing', 'Pending']) {
        mocks.getJob.mockResolvedValue(job(s));
        const b = await (await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-x`)).json();
        expect(b.capabilities.canStop, s).toBe(true);
      }
      for (const s of ['Succeeded', 'Failed', 'Stopped', 'Canceled', 'Unknown', '']) {
        mocks.getJob.mockResolvedValue(job(s));
        const b = await (await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-x`)).json();
        expect(b.capabilities.canStop, s || 'empty').toBe(false);
        expect(b.capabilities.stopReason).toBeTruthy();
      }
      mocks.getJob.mockResolvedValue({ ok: false, code: 'OperationForbidden', error: 'forbidden' });
      let b = await (await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-x`)).json();
      expect(b.ok).toBe(false); expect(b.capabilities.canStop).toBe(false); expect(b.gpuEfficiency).toBeNull();
      process.env.OPENLOG_DLC_ALLOW_STOP = '0';
      mocks.getJob.mockResolvedValue(job('Running'));
      b = await (await fetch(`${h.base}/api/cloud/aliyun/jobs/dlc-x`)).json();
      expect(b.capabilities.canStop).toBe(false);
      expect(b.capabilities.stopReason).toContain('OPENLOG_DLC_ALLOW_STOP=0');
    } finally { await h.close(); }
  });
});

describe('POST /api/cloud/aliyun/jobs/:id/stop（终态/env/确认守卫）', () => {
  const post = (base, body) => fetch(`${base}/api/cloud/aliyun/jobs/dlc-x/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  it('终态 409 JOB_NOT_STOPPABLE 且不调用 StopJob', async () => {
    mocks.getJob.mockResolvedValue(job('Succeeded'));
    const h = await start();
    try {
      const r = await post(h.base, { confirmJobId: 'dlc-x', confirmPhrase: 'STOP' });
      const b = await r.json();
      expect(r.status).toBe(409); expect(b.code).toBe('JOB_NOT_STOPPABLE');
      expect(mocks.stopJob).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });
  it('GetJob 失败 502 JOB_STATE_UNAVAILABLE 且不调用 StopJob', async () => {
    mocks.getJob.mockResolvedValue({ ok: false, code: 'OperationForbidden', error: 'forbidden' });
    const h = await start();
    try {
      const r = await post(h.base, { confirmJobId: 'dlc-x', confirmPhrase: 'STOP' });
      const b = await r.json();
      expect(r.status).toBe(502); expect(b.code).toBe('JOB_STATE_UNAVAILABLE');
      expect(mocks.stopJob).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });
  it('env=0 返回 403 STOP_DISABLED 且不调用 StopJob', async () => {
    process.env.OPENLOG_DLC_ALLOW_STOP = '0';
    const h = await start();
    try {
      const r = await post(h.base, { confirmJobId: 'dlc-x', confirmPhrase: 'STOP' });
      const b = await r.json();
      expect(r.status).toBe(403); expect(b.code).toBe('STOP_DISABLED');
      expect(mocks.stopJob).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });
  it('保留三道确认：ID/STOP 不匹配为 400 且不调用 StopJob', async () => {
    const h = await start();
    try {
      let r = await post(h.base, { confirmJobId: 'wrong', confirmPhrase: 'STOP' });
      expect(r.status).toBe(400); expect((await r.json()).code).toBe('CONFIRM_JOBID_REQUIRED');
      r = await post(h.base, { confirmJobId: 'dlc-x', confirmPhrase: 'stop' });
      expect(r.status).toBe(400); expect((await r.json()).code).toBe('CONFIRM_PHRASE_REQUIRED');
      expect(mocks.stopJob).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });
  it('Running 且三道确认通过 → 200 并调用 StopJob', async () => {
    const h = await start();
    try {
      const r = await post(h.base, { confirmJobId: 'dlc-x', confirmPhrase: 'STOP' });
      const b = await r.json();
      expect(r.status).toBe(200); expect(b.ok).toBe(true); expect(b.stopped).toBe(true);
      expect(mocks.stopJob).toHaveBeenCalledTimes(1);
      expect(mocks.stopJob).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'dlc-x' }));
    } finally { await h.close(); }
  });
});
