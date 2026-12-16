/**
 * E · HTTP 路由级：review-advice 落快照（模型失败也记 model_error）、GET advice-runs 权限矩阵、
 * 非 pending/不存在拒绝、/advise 不落快照、review 透传 adviceId。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { createServer } from 'node:http';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

let handle; let server; let base; let currentAuth;
let db; let users; let orgs; let R; let AR; let root; let org; let app; let app2; let reviewer;
let ensureTestMount; let trainingSpec; let TEST_CONTAINER_PATH;

async function startApp() {
  const { default: createAuthRouter } = await import('../routes.js');
  const { rbacMiddleware } = await import('../rbac.js');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = currentAuth; next(); });
  app.use(rbacMiddleware({
    getCustomRoles: async () => Object.fromEntries((await orgs.listCustomRoles()).map((r) => [r.id, r])),
    getBuiltinOverrides: async () => ({}),
  }));
  app.use(createAuthRouter({ ensureSettings: () => ({}) }));
  const s = createServer(app);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return s;
}

async function http(path, { method = 'GET', body, auth } = {}) {
  if (auth !== undefined) currentAuth = auth;
  const r = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
  return { status: r.status, body: json };
}

beforeAll(async () => {
  handle = await initIsolatedDb();
  ({ ensureTestMount, trainingSpec, TEST_CONTAINER_PATH } = await import('./helpers/request-fixture.mjs'));
  db = await import('../../db/index.js');
  await ensureTestMount();
  users = await import('../users.js');
  await users.ensureUserSchema();
  orgs = await import('../orgs.js');
  R = await import('../requests.js');
  AR = await import('../advice-runs.js');
  root = await db.getDb().get("SELECT * FROM app_users WHERE role = 'root' LIMIT 1");
  if (!root) root = await users.createUser({ username: `root${Date.now().toString(36)}`, password: 'root-pass-1', role: 'root' });
  org = await orgs.createOrg({ name: `组${Date.now().toString(36)}`, canApply: true });
  app = await users.createUser({ username: `app${Date.now().toString(36)}`, password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
  app2 = await users.createUser({ username: `app2${Date.now().toString(36)}`, password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
  const role = await orgs.createCustomRole({ name: `审批员${Date.now().toString(36)}`, permissions: ['apply.review'] });
  reviewer = await users.createUser({ username: `rev${Date.now().toString(36)}`, password: 'reviewer-pass-1', role: role.id, orgId: org.id });
  server = await startApp();
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await handle?.cleanup?.(); } catch { /* ignore */ }
});

const authOf = (u) => ({ user: { id: u.id, username: u.username, displayName: u.displayName || u.username, role: u.role }, role: u.role });
const rootAuth = () => authOf(root);
const appAuth = () => authOf(app);
const app2Auth = () => authOf(app2);
const revAuth = () => authOf(reviewer);

async function clearPending(u) {
  const rows = await db.getDb().all("SELECT id FROM app_requests WHERE user_id = ? AND status = 'pending'", String(u.id));
  for (const r of rows) await R.withdrawRequest({ id: u.id, username: u.username, displayName: u.username, enabled: true, role: u.role, orgId: org.id }, r.id);
}
async function mk(u, over = {}) {
  await clearPending(u);
  return R.createRequest(
    { id: u.id, username: u.username, displayName: u.displayName || u.username, enabled: true, role: u.role, orgId: org.id },
    trainingSpec({ title: `adv-${Math.random().toString(36).slice(2, 8)}`, outputPath: `${TEST_CONTAINER_PATH}/run-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, ...over }),
  );
}
const adviceBody = (req, over = {}) => ({
  requestId: req.id, title: req.title, purpose: req.purpose, replicas: req.replicas, gpu: req.gpu,
  cpu: req.cpu, memory: req.memory, hours: req.hours, outputPath: req.outputPath, explain: true, ...over,
});

describe('★ E HTTP：review-advice 落快照', () => {
  it('调用 → 200 + adviceId；模型未配置 → modelError 记录但规则 verdict 保留；刷新（再次查询）仍在；重复调用追加新条', async () => {
    const req = await mk(app, { title: 'adv-http', replicas: 1, gpu: 3, hours: 1 });
    const r1 = await http('/api/requests/review-advice', { method: 'POST', body: adviceBody(req), auth: rootAuth() });
    expect(r1.status).toBe(200);
    expect(r1.body.adviceId).toBeTruthy();
    expect(r1.body.snapshotSaved).toBe(true);
    expect(r1.body.modelError).toContain('模型未配置');
    expect(r1.body.verdict).toBeTruthy();

    const g1 = await http(`/api/requests/${req.id}/advice-runs`, { auth: rootAuth() });
    expect(g1.status).toBe(200);
    expect(g1.body.runs).toHaveLength(1);
    const run1 = g1.body.runs[0];
    expect(run1.id).toBe(r1.body.adviceId);
    expect(run1.modelError).toContain('模型未配置');
    expect(run1.verdict).toBe(r1.body.verdict);  // 规则结论保留，未伪造
    expect(run1.adviceText).toBe('');
    expect(run1.inputHash).toBeTruthy();
    expect(run1.promptVersion).toBeTruthy();

    const r2 = await http('/api/requests/review-advice', { method: 'POST', body: adviceBody(req), auth: rootAuth() });
    expect(r2.status).toBe(200);
    expect(r2.body.adviceId).not.toBe(r1.body.adviceId);
    const g2 = await http(`/api/requests/${req.id}/advice-runs`, { auth: rootAuth() });
    expect(g2.body.runs).toHaveLength(2);
    expect(g2.body.runs[0].id).toBe(r2.body.adviceId); // 最新在前
    expect(g2.body.runs[1].id).toBe(r1.body.adviceId);
  });

  it('申请不存在 → 404 REQUEST_NOT_FOUND；已处理（非 pending）→ 409 NOT_REVIEWABLE 且不产生记录', async () => {
    const r404 = await http('/api/requests/review-advice', { method: 'POST', body: { ...adviceBody({}), requestId: 'no-such', explain: true }, auth: rootAuth() });
    expect(r404.status).toBe(404);
    expect(r404.body.code).toBe('REQUEST_NOT_FOUND');

    const req = await mk(app, { title: 'adv-processed', replicas: 1, gpu: 2, hours: 1 });
    await R.reviewRequest({ id: root.id, username: root.username, displayName: root.username, role: 'root' }, req.id, { status: 'rejected', note: 'x' });
    const before = await AR.listAdviceRuns(req.id);
    const r409 = await http('/api/requests/review-advice', { method: 'POST', body: adviceBody(req), auth: rootAuth() });
    expect(r409.status).toBe(409);
    expect(r409.body.code).toBe('NOT_REVIEWABLE');
    expect((await AR.listAdviceRuns(req.id)).length).toBe(before.length);
  });

  it('/api/requests/advise（不带 requestId）不产生任何快照', async () => {
    const req = await mk(app, { title: 'adv-plain-advise', replicas: 1, gpu: 2, hours: 1 });
    const before = await AR.listAdviceRuns(req.id);
    const r = await http('/api/requests/advise', { method: 'POST', body: { ...adviceBody(req), requestId: undefined, explain: false }, auth: appAuth() });
    expect(r.status).toBe(200);
    expect((await AR.listAdviceRuns(req.id)).length).toBe(before.length);
  });
});

describe('★ E HTTP：advice-runs 权限矩阵', () => {
  it('owner 可读、root 可读、有 apply.review 的审批人可读、其他人 403；?adviceId= 精确取 / 不存在 404', async () => {
    const req = await mk(app, { title: 'adv-perm', replicas: 1, gpu: 2, hours: 1 });
    const r = await http('/api/requests/review-advice', { method: 'POST', body: adviceBody(req), auth: rootAuth() });
    const adviceId = r.body.adviceId;
    expect(adviceId).toBeTruthy();

    expect((await http(`/api/requests/${req.id}/advice-runs`, { auth: appAuth() })).status).toBe(200);
    expect((await http(`/api/requests/${req.id}/advice-runs`, { auth: rootAuth() })).status).toBe(200);
    expect((await http(`/api/requests/${req.id}/advice-runs`, { auth: revAuth() })).status).toBe(200);
    expect((await http(`/api/requests/${req.id}/advice-runs`, { auth: app2Auth() })).status).toBe(403);

    const exact = await http(`/api/requests/${req.id}/advice-runs?adviceId=${encodeURIComponent(adviceId)}`, { auth: rootAuth() });
    expect(exact.status).toBe(200);
    expect(exact.body.runs).toHaveLength(1);
    expect(exact.body.runs[0].id).toBe(adviceId);

    const wrong = await http(`/api/requests/${req.id}/advice-runs?adviceId=no-such`, { auth: rootAuth() });
    expect(wrong.status).toBe(404);
    expect(wrong.body.code).toBe('ADVICE_NOT_FOUND');
  });
});

describe('★ E HTTP：review 路由透传 adviceId', () => {
  it('合法 adviceId → 审批成功且 referencedAdviceId 指向该快照；非法 adviceId → 400 ADVICE_INVALID', async () => {
    const req = await mk(app, { title: 'adv-review-route', replicas: 1, gpu: 2, hours: 1 });
    const r = await http('/api/requests/review-advice', { method: 'POST', body: adviceBody(req), auth: rootAuth() });
    const adviceId = r.body.adviceId;

    const bad = await http(`/api/requests/${req.id}/review`, { method: 'POST', body: { status: 'approved', adviceId: 'no-such' }, auth: rootAuth() });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('ADVICE_INVALID');

    const ok = await http(`/api/requests/${req.id}/review`, { method: 'POST', body: { status: 'approved', adviceId }, auth: rootAuth() });
    expect(ok.status).toBe(200);
    const runs = await http(`/api/requests/${req.id}/advice-runs`, { auth: rootAuth() });
    expect(runs.body.referencedAdviceId).toBe(adviceId);
  });
});
