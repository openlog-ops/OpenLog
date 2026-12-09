import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import express from 'express';
import createCloudRouter from '../routes/cloud.js';

const f = vi.hoisted(() => ({ list: vi.fn(), nodes: vi.fn(), quota: vi.fn(), instance: vi.fn(), stop: vi.fn(), attribution: vi.fn() }));
vi.mock('../pai/live.js', async (original) => ({ ...(await original()), credentialsFromEnv: () => ({ accessKeyId: 'fixture', accessKeySecret: 'fixture' }) }));
vi.mock('../pai/quota.js', async (original) => ({ ...(await original()), listQuotaWorkloads: f.list, listNodes: f.nodes, getQuota: f.quota }));
vi.mock('../pai/dsw.js', async (original) => ({ ...(await original()), getInstance: f.instance, stopInstance: f.stop }));
vi.mock('../pai/attribution-live.js', () => ({ getAttribution: f.attribution }));

let server, base;
const instanceId = 'dsw-example';
const running = { id: instanceId, workspaceId: 'example', type: 'dsw', phase: 'Running', scheduledGpuCards: 4 };
const queued = { id: 'dlc-example', type: 'dlc', queueStatus: 'Enqueued', gpuCards: 8, reason: '示例排队原因' };
const request = (p, body = {}) => fetch(`${base}/api/cloud/aliyun/schedule/${p}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));

beforeEach(async () => {
  vi.resetAllMocks();
  for (const k of ['OPENLOG_PAI_QUOTA', 'OPENLOG_PAI_WORKSPACE']) vi.stubEnv(k, 'example');
  vi.stubEnv('OPENLOG_DEMO', '0');
  f.list.mockResolvedValue({ ok: true, workloads: [running, queued], body: { Workloads: [{}, {}], TotalCount: 2 } });
  f.nodes.mockResolvedValue({ ok: true, nodes: [{ allocatedGpu: 0 }] });
  f.quota.mockResolvedValue({ ok: true, quota: { allocatableGpu: 16, usedGpu: 12 } });
  f.attribution.mockResolvedValue({ ok: true, byWorkload: [] });
  f.instance.mockResolvedValue({ ok: true, body: { InstanceId: instanceId, WorkspaceId: 'example', Status: 'Running', IdleInstanceCuller: { MaxIdleTimeInMinutes: 120, IdleTimeInMinutes: 125 } } });
  f.stop.mockResolvedValue({ ok: true });
  const app = express().use(express.json()).use(createCloudRouter({ ensureSettings: () => ({}), saveSettings: () => {} }));
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => { await new Promise((resolve) => server.close(resolve)); vi.unstubAllEnvs(); });

it('显示真实队列与原因、请求节点详细字段，不把配额余量当成节点可调度容量', async () => {
  const r = await request('plan');
  expect(r.body).toMatchObject({ queue: [{ taskId: queued.id, reason: queued.reason }], queueComplete: true,
    summary: { queueLength: 1, freeCardsNow: 4, blockedByFragmentation: null }, plans: [{ id: `release:${instanceId}` }] });
  expect(f.nodes).toHaveBeenCalledWith(expect.objectContaining({ verbose: true }));
  expect(f.stop).not.toHaveBeenCalled();
});

it('读取失败时队列为未知而非零', async () => {
  f.list.mockResolvedValue({ ok: false });
  expect((await request('plan')).body).toMatchObject({ queueComplete: false, summary: { queueLength: null } });
});

it('拒绝客户端指定的操作步骤，干跑不写，停机条件变化后拦截', async () => {
  const planId = `release:${instanceId}`;
  expect((await request('execute', { plan: { steps: [{ action: 'drain' }] } })).body.code).toBe('INVALID_PLAN');
  expect((await request('execute', { planId })).body.code).toBe('CONFIRM_REQUIRED');
  expect((await request('execute?dryRun=1', { planId })).body.dryRun).toBe(true);
  f.instance.mockResolvedValue({ ok: true, body: { InstanceId: instanceId, WorkspaceId: 'example', Status: 'Running', IdleInstanceCuller: null } });
  expect((await request('execute', { planId, confirmInstanceId: instanceId })).body.code).toBe('PLAN_STALE');
  expect(f.stop).not.toHaveBeenCalled();
});
