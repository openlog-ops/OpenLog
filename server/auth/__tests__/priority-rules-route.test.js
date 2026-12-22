/**
 * HTTP 路由级：GET /api/requests/priority-rules?quotaId=...
 * 锁定多配额档位契约：GP7V P0 singleCap=88/poolCap=16，A100/L20 不适用，非法 quota 400。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { createServer } from 'node:http';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

let handle;
let server;
let base;

beforeAll(async () => {
  handle = await initIsolatedDb();
  const db = await import('../../db/index.js');
  const users = await import('../users.js');
  const orgs = await import('../orgs.js');
  const { default: createAuthRouter } = await import('../routes.js');
  const { rbacMiddleware } = await import('../rbac.js');
  await users.ensureUserSchema();
  let root = await db.getDb().get("SELECT * FROM app_users WHERE role = 'root' LIMIT 1");
  if (!root) root = await users.createUser({ username: `root${Date.now().toString(36)}`, password: 'root-pass-1', role: 'root' });
  const currentAuth = {
    user: { id: root.id, username: root.username, displayName: root.displayName || root.username, role: root.role },
    role: root.role,
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = currentAuth; next(); });
  app.use(rbacMiddleware({
    getCustomRoles: async () => Object.fromEntries((await orgs.listCustomRoles()).map((r) => [r.id, r])),
    getBuiltinOverrides: async () => ({}),
  }));
  app.use(createAuthRouter({ ensureSettings: () => ({}) }));
  server = createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await handle?.cleanup?.(); } catch { /* ignore */ }
});

beforeEach(() => {
  process.env.OPENLOG_PAI_QUOTA_IDS = 'q-gp7v,q-a100,q-l20';
  process.env.OPENLOG_PAI_QUOTA = 'q-gp7v';
  process.env.OPENLOG_PAI_QUOTA_GPU_TYPE_MAP = JSON.stringify({
    'q-gp7v': 'GP7V', 'q-a100': 'A100-80G', 'q-l20': 'L20',
  });
  delete process.env.OPENLOG_PAI_QUOTA_GPU_TYPE;
});

afterEach(() => {
  delete process.env.OPENLOG_PAI_QUOTA_IDS;
  delete process.env.OPENLOG_PAI_QUOTA;
  delete process.env.OPENLOG_PAI_QUOTA_GPU_TYPE_MAP;
  delete process.env.OPENLOG_PAI_QUOTA_GPU_TYPE;
});

async function getRules(quotaId) {
  const qs = quotaId == null ? '' : `?quotaId=${encodeURIComponent(quotaId)}`;
  const r = await fetch(`${base}/api/requests/priority-rules${qs}`);
  const body = await r.json().catch(() => null);
  return { status: r.status, body };
}

describe('#392 priority-rules 路由契约', () => {
  it('GP7V：200 / policyVersion 2026-12-20.1 / P0 singleCap 88 + poolCap 16 / P1 72 / 新标题与 notes', async () => {
    const { status, body } = await getRules('q-gp7v');
    expect(status).toBe(200);
    expect(body).toMatchObject({
      policyVersion: '2026-12-20.1',
      quotaId: 'q-gp7v',
      gpuType: 'GP7V',
      applicable: true,
      p0Available: true,
      singleCap: { P0: 88, P1: 72 },
      poolCap: { P0: 16, P1: 72 },
    });
    expect(body.levels[0]).toMatchObject({ key: 'P0', singleCap: 88, poolCap: 16 });
    expect(body.levels[0].title).toContain('16 卡预留');
    expect(body.levels[0].title).toContain('最高 88');
    expect(body.levels[1]).toMatchObject({ key: 'P1', singleCap: 72, poolCap: 72 });
    expect(body.notes.join(' ')).toContain('P0 先用 16 卡预留');
    expect(body.notes.join(' ')).toContain('不借用 P0 预留');
  });

  it('未传 quotaId：回退默认配额 GP7V', async () => {
    const { status, body } = await getRules();
    expect(status).toBe(200);
    expect(body).toMatchObject({ quotaId: 'q-gp7v', applicable: true, singleCap: { P0: 88, P1: 72 }, poolCap: { P0: 16, P1: 72 } });
  });

  it('A100/L20：applicable=false / p0Available=false / levels=[] / singleCap/poolCap={}', async () => {
    for (const [qid, gpu] of [['q-a100', 'A100-80G'], ['q-l20', 'L20']]) {
      const { status, body } = await getRules(qid);
      expect(status, qid).toBe(200);
      expect(body, qid).toMatchObject({
        quotaId: qid, gpuType: gpu, applicable: false, p0Available: false,
        levels: [], singleCap: {}, poolCap: {},
      });
      expect(body.levels, qid).toEqual([]);
      expect(body.p0Available, qid).toBe(false);
      expect(body.message, qid).toContain('不适用');
    }
  });

  it('非法 quota：400 QUOTA_NOT_ALLOWED，不返回 GP7V fallback', async () => {
    const { status, body } = await getRules('q-bogus');
    expect(status).toBe(400);
    expect(body).toMatchObject({ ok: false, code: 'QUOTA_NOT_ALLOWED' });
    expect(body.error).toContain('不在白名单');
    expect(body.error).toContain('q-gp7v');
    expect(body.singleCap).toBeUndefined();
  });
});
