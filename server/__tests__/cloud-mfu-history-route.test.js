/**
 * T4：GET /api/cloud/aliyun/jobs/:id/mfu/history（只读 TSDB 既有序列）
 * - 兼容旧无 stage 序列（stage=train, legacy=true）
 * - stage 筛选后 series 只留该 stage，但 stages 始终返回全量
 * - range 校验 / TSDB 未启用 / TSDB 报错
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import http from 'node:http';
import createCloudRouter from '../routes/cloud.js';

const mocks = vi.hoisted(() => ({ queryRange: vi.fn() }));

async function start(store) {
  const app = express();
  app.use(express.json());
  app.use(createCloudRouter({
    ensureSettings: () => ({}), saveSettings: () => {},
    ...(store ? { getTsdbStore: () => store } : {}),
  }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

function rows() {
  return (metricName) => {
    if (metricName === 'pai_dlc_mfu') return { series: [
      { labels: { jobId: 'j1', quotaId: 'q', model: 'm' }, points: [{ ts: 1000, value: 3.37 }, { ts: 400000, value: 3.5 }, { ts: 700000, value: 3.6 }] },
      { labels: { jobId: 'j1', quotaId: 'q', model: 'm', stage: 'rollout', role: 'actor' }, points: [{ ts: 1000, value: 1.2 }] },
    ] };
    if (metricName === 'pai_dlc_tokens_per_second') return { series: [
      { labels: { jobId: 'j1', quotaId: 'q', model: 'm' }, points: [{ ts: 1000, value: 100 }] },
      { labels: { jobId: 'j1', quotaId: 'q', model: 'm', stage: 'rollout', role: 'actor' }, points: [{ ts: 1000, value: 50 }] },
    ] };
    return { series: [] };
  };
}

beforeEach(() => { mocks.queryRange.mockReset(); });

describe('T4 GET /api/cloud/aliyun/jobs/:id/mfu/history', () => {
  it('返回 mfu/tokensPerSecond 序列；旧无 stage → train legacy=true；stages 全量；不补 0', async () => {
    mocks.queryRange.mockImplementation(async ({ metricName }) => rows()(metricName));
    const h = await start({ queryRange: mocks.queryRange });
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/jobs/j1/mfu/history?range=24h&end=1000000`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.ok).toBe(true);
      expect(b.jobId).toBe('j1');
      expect(b.range).toBe('24h');
      expect(b.stages).toEqual(['train', 'rollout']);
      expect(b.series.length).toBe(4);
      const legacyTrain = b.series.find((s) => s.metric === 'mfu' && s.stage === 'train');
      expect(legacyTrain).toMatchObject({ role: 'actor', legacy: true });
      expect(legacyTrain.points.map((p) => p.value)).toEqual([3.37, 3.5, 3.6]);
      const rolloutTok = b.series.find((s) => s.metric === 'tokensPerSecond' && s.stage === 'rollout');
      expect(rolloutTok.points[0].value).toBe(50);
      // 查询参数：jobId matcher + 时间窗；两个指标各查一次
      const calls = mocks.queryRange.mock.calls.map((c) => c[0]);
      expect(calls.map((c) => c.metricName).sort()).toEqual(['pai_dlc_mfu', 'pai_dlc_tokens_per_second']);
      expect(calls[0].matchers).toEqual([{ name: 'jobId', value: 'j1' }]);
      expect(calls[0].start).toBe(1000000 - 24 * 3600e3);
      expect(calls[0].end).toBe(1000000);
      // 不插值/不补 0：点数与原始点一致（train mfu 3 个点，中间空档不补点）
      expect(legacyTrain.points.length).toBe(3);
    } finally { await h.close(); }
  });

  it('stage=rollout：series 仅该阶段；stages 仍保留 train/rollout（UI 下拉不塌缩）', async () => {
    mocks.queryRange.mockImplementation(async ({ metricName }) => rows()(metricName));
    const h = await start({ queryRange: mocks.queryRange });
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/jobs/j1/mfu/history?range=24h&end=1000000&stage=rollout`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.stage).toBe('rollout');
      expect(b.series.every((s) => s.stage === 'rollout')).toBe(true);
      expect(b.series.length).toBe(2);
      expect(b.stages).toEqual(['train', 'rollout']);
    } finally { await h.close(); }
  });

  it('range 非法 → 400 BAD_RANGE；TSDB 未启用 → 503；查询报错 → 500', async () => {
    const h1 = await start({ queryRange: mocks.queryRange });
    try {
      const r = await fetch(`${h1.base}/api/cloud/aliyun/jobs/j1/mfu/history?range=2h`);
      const b = await r.json();
      expect(r.status).toBe(400);
      expect(b.code).toBe('BAD_RANGE');
    } finally { await h1.close(); }
    const h2 = await start(null);
    try {
      const r = await fetch(`${h2.base}/api/cloud/aliyun/jobs/j1/mfu/history`);
      expect(r.status).toBe(503);
      expect((await r.json()).code).toBe('TSDB_DISABLED');
    } finally { await h2.close(); }
    mocks.queryRange.mockResolvedValue({ error: 'db down' });
    const h3 = await start({ queryRange: mocks.queryRange });
    try {
      const r = await fetch(`${h3.base}/api/cloud/aliyun/jobs/j1/mfu/history?range=24h`);
      expect(r.status).toBe(500);
      expect((await r.json()).code).toBe('MFU_HISTORY_FAILED');
    } finally { await h3.close(); }
  });

  it('无历史数据 → ok:true, series:[], stages:[]（UI 显示空态而不是报错）', async () => {
    mocks.queryRange.mockResolvedValue({ series: [] });
    const h = await start({ queryRange: mocks.queryRange });
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/jobs/j1/mfu/history?range=24h`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.ok).toBe(true);
      expect(b.series).toEqual([]);
      expect(b.stages).toEqual([]);
    } finally { await h.close(); }
  });
});
