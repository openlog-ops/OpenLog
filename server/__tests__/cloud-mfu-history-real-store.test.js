/**
 * T4 测试补强：真实（内存 SQLite）TSDB store 走 fetchMfuHistory + 路由。
 * 验证旧无 stage 序列兼容 train、stage 过滤但 stages 全量、jobId 过滤、range/end 窗口、TSDB 关闭 503。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import express from 'express';
import http from 'node:http';
import Database from 'better-sqlite3';
import { createTsdbStore } from '../tsdb/store.js';
import createCloudRouter from '../routes/cloud.js';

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
    async exec(sql) { sqlite.exec(sql); },
  };
}

const clock = 1_700_000_000_000;
let sqlite;
let store;

beforeAll(async () => {
  sqlite = new Database(':memory:');
  store = createTsdbStore({ getDb: () => makeAsyncAdapter(sqlite), getDbType: () => 'sqlite', now: () => clock });
  expect(await store.ensureSchema()).toBe(true);
  await store.writeSamples([
    { name: 'pai_dlc_mfu', labels: { jobId: 'j-real', quotaId: 'q', model: 'm' }, value: 3.37, timestamp: clock - 120000 },
    { name: 'pai_dlc_mfu', labels: { jobId: 'j-real', quotaId: 'q', model: 'm' }, value: 3.5, timestamp: clock - 60000 },
    { name: 'pai_dlc_mfu', labels: { jobId: 'j-real', quotaId: 'q', model: 'm', stage: 'rollout', role: 'actor' }, value: 1.2, timestamp: clock - 60000 },
    { name: 'pai_dlc_tokens_per_second', labels: { jobId: 'j-real', quotaId: 'q', model: 'm' }, value: 100, timestamp: clock - 60000 },
    { name: 'pai_dlc_tokens_per_second', labels: { jobId: 'j-real', quotaId: 'q', model: 'm', stage: 'rollout', role: 'actor' }, value: 50, timestamp: clock - 60000 },
    { name: 'pai_dlc_mfu', labels: { jobId: 'other-job' }, value: 99, timestamp: clock - 60000 }, // 不应出现在 j-real
    { name: 'pai_dlc_mfu', labels: { jobId: 'j-real' }, value: 88, timestamp: clock - 40 * 86400e3 }, // 在 24h 窗口外
  ]);
});

async function start(storeArg) {
  const app = express();
  app.use(express.json());
  app.use(createCloudRouter({
    ensureSettings: () => ({}), saveSettings: () => {},
    ...(storeArg ? { getTsdbStore: () => storeArg } : {}),
  }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

describe('T4 真实 TSDB store 集成（/mfu/history）', () => {
  it('旧无 stage → train legacy；stage 过滤但 stages 全量；jobId/时间窗过滤；不补点', async () => {
    const h = await start(store);
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/jobs/j-real/mfu/history?range=24h&end=${clock}`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.ok).toBe(true);
      expect(b.start).toBe(clock - 24 * 3600e3);
      expect(b.end).toBe(clock);
      expect(b.stages).toEqual(['train', 'rollout']);
      expect(b.series.length).toBe(4);
      const legacy = b.series.find((s) => s.metric === 'mfu' && s.stage === 'train');
      expect(legacy).toMatchObject({ role: 'actor', legacy: true });
      expect(legacy.points.map((p) => p.value)).toEqual([3.37, 3.5]); // 不补点、不含窗口外 88、不含 other-job
      expect(b.series.some((s) => s.role === 'actor' && s.stage === 'rollout' && s.points[0].value === 1.2)).toBe(true);

      const r2 = await fetch(`${h.base}/api/cloud/aliyun/jobs/j-real/mfu/history?range=24h&end=${clock}&stage=rollout`);
      const b2 = await r2.json();
      expect(r2.status).toBe(200);
      expect(b2.series.length).toBe(2);
      expect(b2.series.every((s) => s.stage === 'rollout')).toBe(true);
      expect(b2.stages).toEqual(['train', 'rollout']); // 过滤后仍返回全量 stages
    } finally { await h.close(); }
  });

  it('TSDB 关闭 503 / range 非法 400（真实路由）', async () => {
    const h1 = await start(null);
    try {
      const r = await fetch(`${h1.base}/api/cloud/aliyun/jobs/j-real/mfu/history?range=24h`);
      expect(r.status).toBe(503);
      expect((await r.json()).code).toBe('TSDB_DISABLED');
    } finally { await h1.close(); }
    const h2 = await start(store);
    try {
      const r = await fetch(`${h2.base}/api/cloud/aliyun/jobs/j-real/mfu/history?range=2h`);
      expect(r.status).toBe(400);
      expect((await r.json()).code).toBe('BAD_RANGE');
    } finally { await h2.close(); }
  });
});
