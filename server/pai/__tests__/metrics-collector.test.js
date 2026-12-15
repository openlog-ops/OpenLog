/**
 * PAI 指标采集器（A 批）。
 *
 * 三条要守住的性质：
 *   1. **点数与标签正确**：节点卡 80 量级、DSW 每卡一条，标签 {node,gpu} / {instanceId,instanceName,gpu}
 *   2. **幂等**：同一 (series, ts) 重复写不产生重复点（用真 better-sqlite3 + 真 tsdb store 验）
 *   3. **失败跳过不阻塞**：单实例/整轮失败只记日志，不影响其它数据写入
 */
import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createTsdbStore } from '../../tsdb/store.js';
import {
  createMetricsCollector, samplesFromLiveSnapshot, samplesFromDswEntry,
  NODE_METRIC, DSW_METRIC,
} from '../metrics-collector.js';

const quiet = { log() {}, info() {}, warn() {} };

function makeAsyncAdapter(sqlite) {
  return {
    async run(sql, ...params) {
      const flat = params.length === 1 && Array.isArray(params[0]) ? params[0] : params;
      const info = sqlite.prepare(sql).run(...flat);
      return { changes: info.changes, lastID: info.lastInsertRowid };
    },
    async get(sql, ...params) {
      const flat = params.length === 1 && Array.isArray(params[0]) ? params[0] : params;
      return sqlite.prepare(sql).get(...flat);
    },
    async all(sql, ...params) {
      const flat = params.length === 1 && Array.isArray(params[0]) ? params[0] : params;
      return sqlite.prepare(sql).all(...flat);
    },
  };
}

describe('样本构造', () => {
  it('live 快照 cards → 节点卡级样本，标签 {node,gpu}', () => {
    const snap = {
      ok: true,
      cards: [
        { nodeId: 'n1', gpu: 0, utilization: 12.5, at: '2026-12-14T10:30:00.000Z' },
        { nodeId: 'n1', gpu: 1, utilization: 0, at: '2026-12-14T10:30:00.000Z' },
        { nodeId: 'n2', gpu: 0, utilization: 90, at: '2026-12-14T10:30:00.000Z' },
      ],
    };
    const s = samplesFromLiveSnapshot(snap);
    expect(s).toHaveLength(3);
    expect(s[0]).toMatchObject({
      name: NODE_METRIC, labels: { node: 'n1', gpu: '0' }, value: 12.5,
    });
    expect(s[0].timestamp).toBe(Date.parse('2026-12-14T10:30:00.000Z'));
  });

  it('缺字段的卡被跳过，不产生 NaN 样本', () => {
    const s = samplesFromLiveSnapshot({ cards: [{ nodeId: 'n1', gpu: 0 }, { nodeId: '', gpu: 1, utilization: 1 }] });
    expect(s).toHaveLength(0);
  });

  it('DSW：每个 gpu 取最新点，标签 {instanceId,instanceName,gpu}', () => {
    const entry = {
      instanceId: 'dsw-abc', instanceName: 'my-dev',
      datapoints: [
        { timestamp: 1000, gpu: '0', Value: 10 },
        { timestamp: 2000, gpu: '0', Value: 20 },   // 最新
        { timestamp: 2000, gpu: '1', Value: 0 },
      ],
    };
    const s = samplesFromDswEntry(entry);
    expect(s).toHaveLength(2);
    const g0 = s.find((x) => x.labels.gpu === '0');
    expect(g0).toMatchObject({
      name: DSW_METRIC, labels: { instanceId: 'dsw-abc', instanceName: 'my-dev', gpu: '0' },
      value: 20, timestamp: 2000,
    });
  });

  it('Datapoints 是 JSON 字符串也能解析', () => {
    const s = samplesFromDswEntry({ instanceId: 'd', datapoints: JSON.stringify([{ timestamp: 5, gpu: '0', Value: 1 }]) });
    expect(s).toHaveLength(1);
  });
});

describe('采集器 tick：依赖注入', () => {
  const mkCollector = (over = {}) => createMetricsCollector({
    logger: quiet,
    getSnapshot: async () => ({ ok: true, cards: [
      { nodeId: 'n1', gpu: 0, utilization: 5, at: '2026-12-14T10:30:00.000Z' },
    ] }),
    listDswIds: async () => ['dsw-a'],
    getInstanceInfo: async () => ({ TenantId: 't1', PodName: 'pod-a', InstanceName: 'dev-a' }),
    buildDimensions: ({ instance, instanceId }) => (instance?.TenantId && instance?.PodName
      ? { userId: instance.TenantId, jobId: instanceId, regionId: 'cn-wulanchabu', pod: instance.PodName } : null),
    getMetrics: async () => [{ timestamp: 1765700000000, gpu: '0', Value: 33 }],
    writeSamples: vi.fn(async (s) => ({ written: s.length })),
    ...over,
  });

  it('两类样本都写入：节点 + DSW', async () => {
    const writeSamples = vi.fn(async (s) => ({ written: s.length }));
    const c = mkCollector({ writeSamples });
    await c.tick();
    expect(writeSamples).toHaveBeenCalledTimes(1);
    const sent = writeSamples.mock.calls[0][0];
    expect(sent.filter((s) => s.name === NODE_METRIC)).toHaveLength(1);
    expect(sent.filter((s) => s.name === DSW_METRIC)).toHaveLength(1);
  });

  it('★单实例失败不阻塞其它：一个实例抛错，另一实例仍写入', async () => {
    const writeSamples = vi.fn(async (s) => ({ written: s.length }));
    const c = mkCollector({
      listDswIds: async () => ['dsw-bad', 'dsw-ok'],
      getInstanceInfo: async (id) => {
        if (id === 'dsw-bad') throw new Error('GetInstance 失败');
        return { TenantId: 't', PodName: 'p', InstanceName: 'ok' };
      },
      writeSamples,
    });
    await c.tick();
    const sent = writeSamples.mock.calls[0][0];
    expect(sent.filter((s) => s.name === DSW_METRIC)).toHaveLength(1);
    expect(sent.find((s) => s.name === DSW_METRIC).labels.instanceId).toBe('dsw-ok');
  });

  it('无 PodName（实例未运行）→ 跳过并记入 errors，不写该实例样本', async () => {
    const writeSamples = vi.fn(async (s) => ({ written: s.length }));
    const c = mkCollector({
      getInstanceInfo: async () => ({ TenantId: 't' }),   // 没 PodName
      writeSamples,
    });
    const r = await c.tick();
    expect(r.errors).toBeGreaterThan(0);
    expect(writeSamples.mock.calls[0][0].filter((s) => s.name === DSW_METRIC)).toHaveLength(0);
  });

  it('整轮快照失败 → 仍尝试 DSW；不抛错', async () => {
    const writeSamples = vi.fn(async (s) => ({ written: s.length }));
    const c = mkCollector({ getSnapshot: async () => { throw new Error('cms down'); }, writeSamples });
    await expect(c.tick()).resolves.toBeTruthy();
    expect(writeSamples.mock.calls[0][0].filter((s) => s.name === NODE_METRIC)).toHaveLength(0);
    expect(writeSamples.mock.calls[0][0].filter((s) => s.name === DSW_METRIC)).toHaveLength(1);
  });

  it('上一轮未结束时再 tick 被跳过（不叠加）', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const c = mkCollector({ getSnapshot: async () => { await gate; return { ok: true, cards: [] }; } });
    const p1 = c.tick();
    const p2 = await c.tick();
    expect(p2.skipped).toBe('running');
    release();
    await p1;
  });

  it('未启用时 start() 不建定时器', () => {
    const c = mkCollector({ enabled: false });
    expect(c.start()).toMatchObject({ started: false });
    expect(c.isRunning()).toBe(false);
  });
});

describe('★幂等：同一 (series, ts) 重复写不产生重复点（真 sqlite + 真 tsdb store）', () => {
  it('同一轮跑两次 → ts_sample 行数不变', async () => {
    const sqlite = new Database(':memory:');
    const adapter = makeAsyncAdapter(sqlite);
    const store = createTsdbStore({ getDb: () => adapter, getDbType: () => 'sqlite', now: () => 1_700_000_000_000 });
    expect(await store.ensureSchema()).toBe(true);

    const c = createMetricsCollector({
      logger: quiet,
      getSnapshot: async () => ({ ok: true, cards: [
        { nodeId: 'n1', gpu: 0, utilization: 5, at: '2026-12-14T10:30:00.000Z' },
        { nodeId: 'n1', gpu: 1, utilization: 7, at: '2026-12-14T10:30:00.000Z' },
      ] }),
      listDswIds: async () => ['dsw-a'],
      getInstanceInfo: async () => ({ TenantId: 't1', PodName: 'pod-a', InstanceName: 'dev-a' }),
      buildDimensions: ({ instance, instanceId }) => ({ userId: instance.TenantId, jobId: instanceId, regionId: 'r', pod: instance.PodName }),
      getMetrics: async () => [{ timestamp: 1765700000000, gpu: '0', Value: 33 }],
      writeSamples: (samples) => store.writeSamples(samples),
    });

    await c.tick();
    const after1 = sqlite.prepare('SELECT COUNT(*) n FROM ts_sample').get().n;
    await c.tick();
    const after2 = sqlite.prepare('SELECT COUNT(*) n FROM ts_sample').get().n;
    expect(after1).toBe(3);
    expect(after2).toBe(after1);    // ★ 不重复

    const names = sqlite.prepare('SELECT name FROM ts_series ORDER BY name').all().map((r) => r.name);
    expect(names).toContain(NODE_METRIC);
    expect(names).toContain(DSW_METRIC);
  });
});

describe('★采集器记录 pod 历史（批 3）', () => {
  const mk = (over = {}) => createMetricsCollector({
    logger: quiet,
    getSnapshot: async () => ({ ok: true, cards: [] }),
    listDswIds: async () => ['dsw-a'],
    getInstanceInfo: async () => ({ TenantId: 't1', PodName: 'pod-a', InstanceName: 'dev-a' }),
    buildDimensions: ({ instance, instanceId }) => ({ userId: instance.TenantId, jobId: instanceId, regionId: 'r', pod: instance.PodName }),
    getMetrics: async () => [{ timestamp: 1765700000000, gpu: '0', Value: 33 }],
    writeSamples: vi.fn(async (x) => ({ written: x.length })),
    ...over,
  });

  it('拿到 PodName 时调用 recordPod（instanceId/podName/tsMs）', async () => {
    const recordPod = vi.fn(async () => ({ ok: true }));
    const c = mk({ recordPod });
    await c.tick();
    expect(recordPod).toHaveBeenCalledTimes(1);
    const arg = recordPod.mock.calls[0][0];
    expect(arg.instanceId).toBe('dsw-a');
    expect(arg.podName).toBe('pod-a');
    expect(typeof arg.tsMs).toBe('number');
  });

  it('recordPod 抛错不影响采集（样本照样写入）', async () => {
    const writeSamples = vi.fn(async (x) => ({ written: x.length }));
    const c = mk({ recordPod: async () => { throw new Error('db down'); }, writeSamples });
    const r = await c.tick();
    expect(r.errors).toBe(0);
    expect(writeSamples.mock.calls[0][0].filter((s) => s.name === DSW_METRIC)).toHaveLength(1);
  });

  it('没 PodName 时（实例未运行）不调用 recordPod', async () => {
    const recordPod = vi.fn(async () => ({ ok: true }));
    const c = mk({ getInstanceInfo: async () => ({ TenantId: 't1' }), recordPod });
    await c.tick();
    expect(recordPod).not.toHaveBeenCalled();
  });
});

describe('★多配额采集（第 2 步）', () => {
  it('listQuotaIds 存在 → 逐个配额取 live/dsw，样本带 quota 标签', async () => {
    const getSnapshot = vi.fn(async (q) => ({ ok: true, cards: [
      { nodeId: `${q}-node`, gpu: 0, utilization: 50, at: '2026-12-14T10:30:00.000Z' },
    ] }));
    const listDswIds = vi.fn(async (q) => [`dsw-${q}`]);
    const writeSamples = vi.fn(async (s) => ({ written: s.length }));
    const c = createMetricsCollector({
      logger: quiet,
      listQuotaIds: async () => ['qa', 'qb'],
      getSnapshot,
      listDswIds,
      getInstanceInfo: async (id) => ({ TenantId: 't', PodName: `pod-${id}`, InstanceName: `n-${id}` }),
      buildDimensions: ({ instance, instanceId }) => ({ userId: instance.TenantId, jobId: instanceId, regionId: 'r', pod: instance.PodName }),
      getMetrics: async () => [{ timestamp: 1765700000000, gpu: '0', Value: 10 }],
      writeSamples,
    });
    await c.tick();
    const sent = writeSamples.mock.calls[0][0];
    const nodes = sent.filter((x) => x.name === NODE_METRIC);
    const dsw = sent.filter((x) => x.name === DSW_METRIC);
    expect(nodes).toHaveLength(2);
    expect(nodes.map((x) => x.labels.quota).sort()).toEqual(['qa', 'qb']);
    expect(nodes.find((x) => x.labels.quota === 'qa').labels).toMatchObject({ node: 'qa-node', gpu: '0' });
    expect(dsw).toHaveLength(2);
    expect(dsw.map((x) => x.labels.quota).sort()).toEqual(['qa', 'qb']);
    expect(getSnapshot).toHaveBeenCalledWith('qa');
    expect(getSnapshot).toHaveBeenCalledWith('qb');
    expect(listDswIds).toHaveBeenCalledWith('qa');
    expect(listDswIds).toHaveBeenCalledWith('qb');
  });

  it('没给 listQuotaIds → 旧单配额行为（样本无 quota 标签）', async () => {
    const writeSamples = vi.fn(async (s) => ({ written: s.length }));
    const c = createMetricsCollector({
      logger: quiet,
      getSnapshot: async () => ({ ok: true, cards: [{ nodeId: 'n1', gpu: 0, utilization: 5, at: '2026-12-14T10:30:00.000Z' }] }),
      listDswIds: async () => [],
      getInstanceInfo: async () => ({}), buildDimensions: () => null,
      getMetrics: async () => [], writeSamples,
    });
    await c.tick();
    const s0 = writeSamples.mock.calls[0][0][0];
    expect(s0.labels.quota).toBeUndefined();
  });
});
