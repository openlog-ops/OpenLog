import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import createCloudRouter from '../../routes/cloud.js';
import { getQuota, listNodePods, listNodes, listQuotaWorkloads } from '../quota.js';

vi.mock('../quota.js', () => ({ getQuota: vi.fn(), listNodePods: vi.fn(), listNodes: vi.fn(), listQuotaWorkloads: vi.fn() }));

const servers = [];
const empty = { nodeId: '', revision: 0 };
const draft = { replicas: 1, gpu: 16, cpu: 10, memory: 60 };
const raw = (NodeName, gpu = 16) => ({ NodeName, NodeStatus: 'Ready', ResourceGroupId: 'group',
  AllocatableGPU: String(gpu), AllocatableCPU: '100', AllocatableMemory: '1024Gi' });
let dir;
function inventory(nodes, count = nodes.length) {
  listNodes.mockResolvedValue({ ok: true, body: { Nodes: nodes, TotalCount: count } });
}

async function session() {
  const app = express();
  app.use(express.json());
  app.use(createCloudRouter({ ensureSettings: () => ({}), saveSettings: () => {} }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  servers.push(server);
  const post = async (endpoint, body = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/cloud/aliyun/allocation-${endpoint}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const plan = async (body = {}) => { const r = await post('plan', body); expect(r.status).toBe(200); return r.body; };
  const save = (s, nodeId, expectedRevision = s.reservePolicy.revision) => post('reserve', { snapshotId: s.snapshotId, nodeId, expectedRevision });
  return { post, plan, save };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlog-reserve-'));
  vi.stubEnv('OPENLOG_DATA_DIR', dir);
  vi.stubEnv('OPENLOG_DEMO', '0');
  vi.stubEnv('OPENLOG_PAI_QUOTA', 'quota-A');
  vi.stubEnv('OPENLOG_PAI_REGION', 'region-A');
  vi.stubEnv('ALIBABA_CLOUD_ACCESS_KEY_ID', 'test');
  vi.stubEnv('ALIBABA_CLOUD_ACCESS_KEY_SECRET', 'test');
  inventory([raw('A'), raw('B'), raw('small', 8)]);
  getQuota.mockResolvedValue({ ok: true, quota: { allocatableGpu: 40, usedGpu: 0 } });
  listQuotaWorkloads.mockResolvedValue({ ok: true, body: { Workloads: [], TotalCount: 0 }, workloads: [] });
  listNodePods.mockResolvedValue({ ok: true, body: { TotalCount: 0, NodePodInfos: [] } });
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise(resolve => s.close(resolve))));
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks(); vi.unstubAllEnvs();
});

describe('manual allocation reserve (HTTP, mocked PAI reads)', () => {
  it('never auto-selects; persists private scoped state across routers and ignores client overrides', async () => {
    const first = await session();
    const s = await first.plan({ protectedId: 'A', draft });
    // 核心意图：**不自动选节点** —— protectedId 为空、策略为空。
    // draft.plan 不再要求 unknown：未设保留节点时预检是可用的
    // （预检是建单前唯一的核算手段，卡在「先选节点」等于功能不可用）。
    expect(s).toMatchObject({ protectedId: '', reservePolicy: empty });
    expect(['candidate', 'wait', 'unknown']).toContain(s.draft.plan.status);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(await first.save(s, 'A')).toEqual({ status: 200, body: { reservePolicy: { nodeId: 'A', revision: 1 } } });
    const files = fs.readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(fs.statSync(path.join(dir, files[0])).mode & 0o777).toBe(0o600);

    const second = await session();
    const saved = await second.plan({ protectedId: 'B', draft });
    expect(saved).toMatchObject({ reservePolicy: { nodeId: 'A', revision: 1 }, protectedId: 'A', draft: { plan: { placements: ['B'] } } });
    expect((await second.post('assistant', { snapshotId: saved.snapshotId, nodeId: 'B' })).body.scenarios[0].nodeId).toBe('B');
    expect((await second.plan({ draft, draftLane: 'priority' })).draft.plan.placements).toEqual(['A']);
    expect((await first.save(s, 'B', 0)).status).toBe(409); // independent router, same durable CAS
  });

  it('keeps a missing or resized reserve, returns unknown, and requires explicit replacement', async () => {
    const c = await session();
    await c.save(await c.plan(), 'A');
    for (const nodes of [[raw('B')], [raw('A', 8), raw('B')]]) {
      inventory(nodes);
      const s = await c.plan({ protectedId: 'B', draft });
      // 核心意图：保留节点消失/变尺寸时，不偷偷换一个节点继续用 ——
      // protectedId 置空、策略仍是原来那个（等 root 显式替换）。
      // draft.plan 允许 candidate/wait：预检现在不再因「没有可用保留节点」而整体不可用。
      expect(s).toMatchObject({ protectedId: '', reservePolicy: { nodeId: 'A', revision: 1 } });
      expect(['candidate', 'wait', 'unknown']).toContain(s.draft.plan.status);
      for (const id of ['', ' ', null, 'missing', 'A']) expect((await c.save(s, id)).status).toBe(400);
    }
    expect((await c.save(await c.plan(), 'B')).body.reservePolicy).toEqual({ nodeId: 'B', revision: 2 });
  });

  it('rejects incomplete, duplicate, expired, superseded, unknown and wrong-scope snapshots', async () => {
    const c = await session();
    const original = await c.plan();
    inventory([raw('A')], 2);
    const partial = await c.plan();
    expect((await c.save(partial, 'A')).status).toBe(409);
    expect((await c.save(original, 'A')).status).toBe(409);
    inventory([raw('A'), raw('A')]);
    expect((await c.save(await c.plan(), 'A')).status).toBe(409);
    inventory([raw('A')]);
    const s = await c.plan();
    vi.stubEnv('OPENLOG_PAI_QUOTA', 'quota-B');
    expect((await c.save(s, 'A')).status).toBe(409);
    vi.stubEnv('OPENLOG_PAI_QUOTA', 'quota-A');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(s.sampledAt) + 300001);
    expect((await c.save(s, 'A')).status).toBe(409);
    clock.mockRestore();
    expect((await c.save({ ...s, snapshotId: 'unknown' }, 'A')).status).toBe(409);
    expect((await c.save(s, 'A', '0')).status).toBe(400);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('racing writers cannot adopt both choices or replay stale revisions', async () => {
    const c = await session();
    const s = await c.plan();
    const outcomes = await Promise.all(['A', 'B'].map(id => c.save(s, id)));
    expect(outcomes.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await c.save(s, 'B', 1)).status).toBe(409);
    const winner = outcomes.find(r => r.status === 200).body.reservePolicy;
    expect((await c.plan()).reservePolicy).toEqual(winner);
    for (const [env, changed] of [['OPENLOG_PAI_REGION', 'region-B'], ['OPENLOG_PAI_QUOTA', 'quota-B']]) {
      const old = process.env[env]; vi.stubEnv(env, changed);
      expect((await c.plan()).reservePolicy).toEqual(empty);
      vi.stubEnv(env, old);
      expect((await c.plan()).reservePolicy).toEqual(winner);
    }
  });

  it('uses configured scope, not query overrides, and passes through local workload ownership', async () => {
    const c = await session();
    const w = { id: 'running', name: 'task', user: 'fixture-user', type: 'dlc', phase: 'Running', scheduledGpuCards: 2 };
    listQuotaWorkloads.mockImplementation(async ({ status }) => { const rows = status === 'Dequeued' ? [w] : [];
      return { ok: true, body: { Workloads: rows, TotalCount: rows.length }, workloads: rows }; });
    const route = 'plan?regionId=other&quotaId=other';
    const r = await c.post(route);
    expect(r.status).toBe(200);
    expect(r.body.scope).toBe('region-A:quota-A');
    expect(r.body.active[0].owner).toBe('fixture-user');
    vi.stubEnv('OPENLOG_PAI_QUOTA', '');
    expect((await c.post(route)).status).toBe(409);
  });

  it('fails closed on corrupt disk state without overwriting it; demo never reads or writes it', async () => {
    const c = await session();
    await c.save(await c.plan(), 'A');
    const s = await c.plan();
    const file = path.join(dir, fs.readdirSync(dir)[0]);
    fs.writeFileSync(file, '{');
    expect((await c.post('plan', { protectedId: 'B', draft })).status).toBe(503);
    expect((await c.save(s, 'B')).status).toBe(503);
    vi.stubEnv('OPENLOG_DEMO', '1');
    const demo = await c.plan();
    expect(demo.reservePolicy).toEqual(empty);
    expect((await c.save(demo, 'demo-node-1')).status).toBe(409);
    expect(fs.readFileSync(file, 'utf8')).toBe('{');
  });
});
