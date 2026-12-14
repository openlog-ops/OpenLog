/**
 * ★角色旅程：applicant 从「登录态」走到「提交申请成功」。
 *
 * ## 为什么需要这一层
 *
 * 2026-12-14 的缺陷（`d25fed3`）：`applicant` 只有 `apply.request`，
 * 而 `/api/mounts` 未登记 → 落到默认的 `cloud.view` → 申请页拿不到挂载清单 →
 * 而 v0.4 要求「必须选至少一个授权挂载」→ **申请根本提交不了**。
 *
 * 三处各自都"对"（角色定义、字段裁剪、默认规则），
 * 缺的是「角色 → 权限 → 页面所需接口」这条链的整体视角。
 *
 * **本批测试覆盖了各模块的正确性**（mounts 契约、对账、准入、快照），
 * 但没有一条跨越这条链 —— 这个文件补的就是那一条。
 *
 * 它不连 PAI：提交申请只落库，跑到 `POST /api/requests → 201` 就够。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { createServer } from 'node:http';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

let handle;
let server;
let base;
let dbm;
let users;
let TEST_CONTAINER_PATH;
let TEST_MOUNT_ID;

/** 走真实 HTTP：起一个装着「假登录 + 真 rbac + 真 auth 路由」的 app */
async function startApp({ userId, role }) {
  const { default: createAuthRouter } = await import('../routes.js');
  const { rbacMiddleware } = await import('../rbac.js');

  const app = express();
  app.use(express.json());
  // 假登录：只负责把 req.auth 放好，权限判定交给真实的 rbac
  app.use((req, _res, next) => {
    req.auth = { user: { id: userId, role }, role };
    next();
  });
  app.use(rbacMiddleware());
  app.use(createAuthRouter({ ensureSettings: () => ({}) }));

  const s = createServer(app);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { server: s, base: `http://127.0.0.1:${s.address().port}` };
}

beforeAll(async () => {
  handle = await initIsolatedDb();
  dbm = await import('../../db/index.js');
  const fx = await import('./helpers/request-fixture.mjs');
  ({ TEST_CONTAINER_PATH, TEST_MOUNT_ID } = fx);
  await fx.ensureTestMount();
  users = await import('../users.js');
  await users.ensureUserSchema();
});

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  handle?.cleanup();
});

async function makeApplicant() {
  const orgs = await import('../orgs.js');
  const suffix = Math.random().toString(36).slice(2, 7);
  const org = await orgs.createOrg({ name: `jo${suffix}`, canApply: true });
  const u = await users.createUser({
    username: `ju${suffix}`, password: 'applicant-pass-1', role: 'applicant', orgId: org.id,
  });
  // 前提断言：这个角色确实只有 apply.request（否则本用例测不到缺陷）
  const { resolvePermissions } = await import('../permissions.js');
  expect([...resolvePermissions({ role: 'applicant' }).permissions]).toEqual(['apply.request']);
  return u;
}

describe('★applicant 旅程：登录态 → 读挂载 → 提交申请', () => {
  it('两步都通：GET /api/mounts 200，POST /api/requests 201', async () => {
    const u = await makeApplicant();
    const app = await startApp({ userId: u.id, role: 'applicant' });
    server = app.server; base = app.base;

    // ── 第一步：申请页加载时要读挂载清单 ──
    const listRes = await fetch(`${base}/api/mounts`);
    expect(listRes.status, 'applicant 必须能读挂载清单（缺陷版本此处 403）').toBe(200);
    const listBody = await listRes.json();
    expect(Array.isArray(listBody.mounts)).toBe(true);
    expect(listBody.mounts.length, '至少有一个可见挂载，否则页面依然选不了').toBeGreaterThan(0);

    // 白名单仍然生效：不返回后端存储地址
    const first = listBody.mounts[0];
    expect(first).toHaveProperty('id');
    expect(first).toHaveProperty('containerPath');
    expect(first).not.toHaveProperty('uri');
    expect(first).not.toHaveProperty('credentialRef');

    // ── 第二步：带着选中的挂载提交申请 ──
    const submitRes = await fetch(`${base}/api/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '旅程用例',
        replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1,
        outputPath: `${TEST_CONTAINER_PATH}/journey`,
        mountIds: [first.id],
        image: 'journey:1',
        command: 'python train.py',
        priorityLevel: 'P1',
      }),
    });
    expect(submitRes.status, `提交应成功，实际 ${submitRes.status}`).toBe(201);
    const body = await submitRes.json();
    // 路由返回的是 { request: {...} }，不是裸对象
    const created = body.request;
    expect(created, '201 必须带回创建的申请').toBeTruthy();
    expect(created.id).toBeTruthy();
    expect(created.status).toBe('pending');
    expect(created.priorityLevel).toBe('P1');
  });

  it('★反向：这次放行没有顺带放宽云服务观测面', async () => {
    /**
     * 注意：`viewer` 角色**有** `cloud.view`（见 permissions.js），
     * 所以拿它测「读挂载被拒」是错的 —— 它本来就该能读。
     * 真正要守的是：applicant 拿到挂载清单之后，**别的接口没有被顺带放宽**。
     */
    const u = await makeApplicant();
    const app = await startApp({ userId: u.id, role: 'applicant' });
    try {
      const accounts = await fetch(`${app.base}/api/cloud/accounts`);
      expect(accounts.status, '云服务要 cloud.view，applicant 不该有').toBe(403);

      // 写挂载仍要 cloud.operate
      const post = await fetch(`${app.base}/api/mounts`, { method: 'POST' });
      expect(post.status).toBe(403);
    } finally {
      await new Promise((r) => app.server.close(r));
    }
  });
});
