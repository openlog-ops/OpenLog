/**
 * 档位（P0/P1/P2）× 配额 gpuType × 快照 的集成测试（隔离库）。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

let handle; let R; let users; let orgs; let db; let root; let org; let app; let app2;
let ensureTestMount; let trainingSpec; let TEST_MOUNT_ID; let TEST_CONTAINER_PATH;

beforeAll(async () => {
  handle = await initIsolatedDb();
  ({ ensureTestMount, trainingSpec, TEST_MOUNT_ID, TEST_CONTAINER_PATH } = await import('./helpers/request-fixture.mjs'));
  db = await import('../../db/index.js');
  await ensureTestMount();
  users = await import('../users.js');
  await users.ensureUserSchema();
  orgs = await import('../orgs.js');
  R = await import('../requests.js');
  root = await db.getDb().get("SELECT * FROM app_users WHERE role = 'root' LIMIT 1");
  if (!root) root = await users.createUser({ username: `root${Date.now().toString(36)}`, password: 'root-pass-1', role: 'root' });
  org = await orgs.createOrg({ name: `组${Date.now().toString(36)}`, canApply: true });
  app = await users.createUser({ username: `app${Date.now().toString(36)}`, password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
  app2 = await users.createUser({ username: `app2${Date.now().toString(36)}`, password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
});
afterAll(async () => { try { await handle?.cleanup?.(); } catch { /* ignore */ } });

const applicant = (u) => ({ id: u.id, username: u.username, displayName: u.displayName || u.username, enabled: true, orgId: org.id, role: 'applicant' });
const rootUser = () => ({ id: root.id, username: root.username, displayName: root.displayName || root.username, role: 'root' });

function setQuota({ id = 'q-gp7v', gpuType = 'GP7V' } = {}) {
  if (id == null) delete process.env.OPENLOG_PAI_QUOTA; else process.env.OPENLOG_PAI_QUOTA = id;
  if (gpuType == null) delete process.env.OPENLOG_PAI_QUOTA_GPU_TYPE; else process.env.OPENLOG_PAI_QUOTA_GPU_TYPE = gpuType;
}
const spec = (over = {}) => trainingSpec({
  outputPath: `${TEST_CONTAINER_PATH}/run-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  ...over,
});
async function mk(u, over) { return R.createRequest(applicant(u), spec(over)); }
async function clearPending(u) {
  const rows = await db.getDb().all("SELECT id FROM app_requests WHERE user_id = ? AND status = 'pending'", String(u.id));
  for (const r of rows) await R.withdrawRequest(applicant(u), r.id);
}

describe('★ P0/P1/P2 × quota gpuType × 快照', () => {
  beforeEach(async () => {
    setQuota({ id: 'q-gp7v', gpuType: 'GP7V' });
    await clearPending(app);
    await clearPending(app2);
  });

  it('GP7V：提交写 quota_id/gpu_type 快照；审批快照带机器字段（priorityPolicy/quotaId/quotaGpuType/zone/capCards）', async () => {
    const req = await mk(app, { title: 'gp7v-p0-snap', replicas: 1, gpu: 8, priorityLevel: 'P0' });
    const row = await db.getDb().get('SELECT * FROM app_requests WHERE id = ?', req.id);
    expect(row.quota_id).toBe('q-gp7v');
    expect(row.gpu_type).toBe('GP7V');
    expect(req.priorityLevel).toBe('P0');
    expect(req.quotaId).toBe('q-gp7v');
    expect(req.quotaGpuType).toBe('GP7V');

    const out = await R.reviewRequest(rootUser(), req.id, { status: 'approved' });
    expect(out.status).toBe('approved');
    const snap = JSON.parse((await db.getDb().get('SELECT approved_spec FROM app_requests WHERE id = ?', req.id)).approved_spec);
    expect(snap.priorityLevel).toBe('P0');
    expect(snap.priorityPolicy).toBe('GP7V');
    expect(snap.quotaId).toBe('q-gp7v');
    expect(snap.quotaGpuType).toBe('GP7V');
    expect(snap.zone).toBe('p0');
    expect(snap.capCards).toBe(88);
    expect(snap.priorityPolicy).not.toMatch(/紧急|常规/); // 不存中文文案
  });

  it('GP7V：P0 32/88 卡可提交；P0 96 卡 → 400 P0_CAPACITY_EXCEEDED；P2 80 卡 → 同 P1 按常规池上限（NORMAL_POOL_CAPACITY_EXCEEDED）', async () => {
    await expect(mk(app, { priorityLevel: 'P0', replicas: 1, gpu: 16 })).resolves.toBeTruthy();
    await clearPending(app);
    await expect(mk(app, { priorityLevel: 'P0', replicas: 4, gpu: 8 })).resolves.toBeTruthy(); // 32 卡：16 预留 + 16 常规
    await clearPending(app);
    await expect(mk(app, { priorityLevel: 'P0', replicas: 8, gpu: 11 })).resolves.toBeTruthy(); // 88 卡静态上限
    await clearPending(app);
    await expect(mk(app, { priorityLevel: 'P0', replicas: 8, gpu: 12 })).rejects.toMatchObject({ code: 'P0_CAPACITY_EXCEEDED' }); // 96 卡
    await expect(mk(app, { priorityLevel: 'P2', replicas: 8, gpu: 10 })).rejects.toMatchObject({ code: 'NORMAL_POOL_CAPACITY_EXCEEDED' });
    // P2 与 P1 同池：6 卡可通过
    const p2 = await mk(app, { priorityLevel: 'P2', replicas: 1, gpu: 6 });
    expect(p2.priorityLevel).toBe('P2');
  });

  it('非 GP7V（A100-80G）：显式 P0/P2 → 400 PRIORITY_NOT_APPLICABLE；默认 P1 可提交且旁路 72 上限（80 卡可过）', async () => {
    setQuota({ id: 'q-a100', gpuType: 'A100-80G' });
    await expect(mk(app, { priorityLevel: 'P0', replicas: 1, gpu: 8 })).rejects.toMatchObject({ code: 'PRIORITY_NOT_APPLICABLE' });
    await expect(mk(app, { priorityLevel: 'P2', replicas: 1, gpu: 8 })).rejects.toMatchObject({ code: 'PRIORITY_NOT_APPLICABLE' });

    const req = await mk(app, { title: 'a100-p1', replicas: 8, gpu: 10 }); // 80 卡：GP7V 会超 72；非 GP7V 旁路
    expect(req.priorityLevel).toBe('P1');
    expect(req.quotaId).toBe('q-a100');
    expect(req.quotaGpuType).toBe('A100-80G');

    const out = await R.reviewRequest(rootUser(), req.id, { status: 'approved' });
    expect(out.status).toBe('approved');
    const snap = JSON.parse((await db.getDb().get('SELECT approved_spec FROM app_requests WHERE id = ?', req.id)).approved_spec);
    expect(snap.priorityPolicy).toBe('none');
    expect(snap.quotaGpuType).toBe('A100-80G');
    expect(snap.zone).toBeNull();
    expect(snap.capCards).toBeNull();
  });

  it('旧待审批行（quota_id/gpu_type 为空）：审批时按当次默认配额补写一次，快照可用', async () => {
    const req = await mk(app, { title: 'legacy-pending', replicas: 1, gpu: 4, priorityLevel: 'P1' });
    await db.getDb().run('UPDATE app_requests SET quota_id = NULL, gpu_type = NULL WHERE id = ?', req.id);
    const out = await R.reviewRequest(rootUser(), req.id, { status: 'approved' });
    expect(out.status).toBe('approved');
    const row = await db.getDb().get('SELECT quota_id, gpu_type FROM app_requests WHERE id = ?', req.id);
    expect(row.quota_id).toBe('q-gp7v');
    expect(row.gpu_type).toBe('GP7V');
    const snap = JSON.parse((await db.getDb().get('SELECT approved_spec FROM app_requests WHERE id = ?', req.id)).approved_spec);
    expect(snap.quotaId).toBe('q-gp7v');
    expect(snap.quotaGpuType).toBe('GP7V');
  });

  it('配额配置变更（多配额守卫）：审批时 409 QUOTA_CONFIG_CHANGED，文案「平台配额配置已变更，请重新提交申请」；申请保持 pending', async () => {
    setQuota({ id: 'q-gp7v', gpuType: 'GP7V' });
    const req = await mk(app, { title: 'quota-changed', priorityLevel: 'P1' });
    setQuota({ id: 'q-a100', gpuType: 'A100-80G' });
    await expect(R.reviewRequest(rootUser(), req.id, { status: 'approved' }))
      .rejects.toMatchObject({ status: 409, code: 'QUOTA_CONFIG_CHANGED' });
    const row = await db.getDb().get('SELECT status FROM app_requests WHERE id = ?', req.id);
    expect(row.status).toBe('pending');
  });


  it('配额已配置但 resolveQuotaGpuType 查询失败（返回空）→ fail-closed：显式 P0/P2 400 PRIORITY_NOT_APPLICABLE，默认 P1 可提交', async () => {
    // OPENLOG_PAI_QUOTA 指向未知/非 GP7V 配额；无 env 覆盖、无凭据 → resolveQuotaGpuType 返回 ''
    setQuota({ id: 'q-a100-unknown', gpuType: null });
    await expect(mk(app, { priorityLevel: 'P0', replicas: 1, gpu: 8 }))
      .rejects.toMatchObject({ status: 400, code: 'PRIORITY_NOT_APPLICABLE' });
    await expect(mk(app, { priorityLevel: 'P2', replicas: 1, gpu: 8 }))
      .rejects.toMatchObject({ status: 400, code: 'PRIORITY_NOT_APPLICABLE' });
    const req = await mk(app, { priorityLevel: 'P1', replicas: 1, gpu: 4 });
    expect(req.priorityLevel).toBe('P1');
    expect(req.quotaId).toBe('q-a100-unknown');
  });

  it('单配额不变（当前配额 == 快照）不误伤', async () => {
    setQuota({ id: 'q-gp7v', gpuType: 'GP7V' });
    const req = await mk(app, { title: 'single-quota-ok', priorityLevel: 'P0', replicas: 1, gpu: 4 });
    const out = await R.reviewRequest(rootUser(), req.id, { status: 'approved' });
    expect(out.status).toBe('approved');
  });
});
