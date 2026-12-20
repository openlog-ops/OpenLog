/**
 * D4（a）：按卡数合计的 P0 并发准入 —— 8+8=16 两张都成功；9+8=17 只成功一张。
 * 隔离库 + mock dlc.createJob / quota.listQuotaWorkloads；验证创建串行锁下的占用记账原子。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { vi } from 'vitest';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

const jobState = vi.hoisted(() => ({ jobs: [], nextId: 1 }));
vi.mock('../../pai/dlc.js', () => ({
  createJob: vi.fn(async () => {
    const id = `mock-job-${jobState.nextId++}`;
    jobState.jobs.push({ id });
    return { ok: true, body: { JobId: id } };
  }),
}));
vi.mock('../../pai/quota.js', () => ({
  listQuotaWorkloads: vi.fn(async () => ({ ok: true, workloads: jobState.jobs.slice() })),
}));

let handle; let R; let users; let orgs; let db; let root; let org; let app; let app2;
let ensureTestMount; let trainingSpec; let TEST_CONTAINER_PATH; let resolveZoneUsage;

beforeAll(async () => {
  handle = await initIsolatedDb();
  ({ ensureTestMount, trainingSpec, TEST_CONTAINER_PATH } = await import('./helpers/request-fixture.mjs'));
  db = await import('../../db/index.js');
  await ensureTestMount();
  users = await import('../users.js');
  await users.ensureUserSchema();
  orgs = await import('../orgs.js');
  R = await import('../requests.js');
  ({ resolveZoneUsage } = await import('../../pai/zone-usage.js'));
  root = await db.getDb().get("SELECT * FROM app_users WHERE role = 'root' LIMIT 1");
  if (!root) root = await users.createUser({ username: `root${Date.now().toString(36)}`, password: 'root-pass-1', role: 'root' });
  org = await orgs.createOrg({ name: `组${Date.now().toString(36)}`, canApply: true });
  app = await users.createUser({ username: `capp${Date.now().toString(36)}`, password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
  app2 = await users.createUser({ username: `capp2${Date.now().toString(36)}`, password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
});
afterAll(async () => { try { await handle?.cleanup?.(); } catch { /* ignore */ } });

const applicant = (u) => ({ id: u.id, username: u.username, displayName: u.displayName || u.username, enabled: true, orgId: org.id, role: 'applicant' });
const rootUser = () => ({ id: root.id, username: root.username, displayName: root.displayName || root.username, role: 'root' });
const scope = () => ({ credentials: { accessKeyId: 'a', accessKeySecret: 'b' }, regionId: 'r', workspaceId: 'ws' });
const spec = (over = {}) => trainingSpec({
  outputPath: `${TEST_CONTAINER_PATH}/run-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  ...over,
});
async function clearPending() {
  for (const u of [app, app2]) {
    const rows = await db.getDb().all("SELECT id FROM app_requests WHERE user_id = ? AND status = 'pending'", String(u.id));
    for (const r of rows) await R.withdrawRequest(applicant(u), r.id);
  }
}
const mk = (u, over) => R.createRequest(applicant(u), spec(over));

describe('★ D4(a) P0 并发：8+8 成功、9+8 只成功一张（占用记账原子）', () => {
  beforeEach(async () => {
    process.env.OPENLOG_PAI_QUOTA = 'q-gp7v';
    process.env.OPENLOG_PAI_QUOTA_GPU_TYPE = 'GP7V';
    jobState.jobs = [];
    await clearPending();
  });

  it('8+8=16：两张 P0 都成功创建，P0 占用正好 16 卡', async () => {
    const r1 = await mk(app, { title: 'race-8-a', replicas: 1, gpu: 8, priorityLevel: 'P0' });
    const r2 = await mk(app2, { title: 'race-8-b', replicas: 1, gpu: 8, priorityLevel: 'P0' });
    const results = await Promise.allSettled([
      R.reviewRequest(rootUser(), r1.id, { status: 'approved', createScope: scope() }),
      R.reviewRequest(rootUser(), r2.id, { status: 'approved', createScope: scope() }),
    ]);
    expect(results.map((x) => x.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(jobState.jobs).toHaveLength(2);
    for (const r of results) expect(r.value.workloadId).toBeTruthy();

    const usage = await resolveZoneUsage({ listWorkloads: async () => jobState.jobs });
    expect(usage.ok).toBe(true);
    expect(usage.p0InUseCards).toBe(16);
    expect(usage.p0ActiveCount).toBe(2);
  });


  it('多配额 env 变更：审批时 409 QUOTA_CONFIG_CHANGED 且不创建任何 job（单配额同值不触发已由 priority-quota 覆盖）', async () => {
    process.env.OPENLOG_PAI_QUOTA = 'q-gp7v';
    process.env.OPENLOG_PAI_QUOTA_GPU_TYPE = 'GP7V';
    const req = await mk(app, { title: 'race-quota-changed', replicas: 1, gpu: 4, priorityLevel: 'P0' });
    const jobsBefore = jobState.jobs.length;
    process.env.OPENLOG_PAI_QUOTA = 'q-a100';
    process.env.OPENLOG_PAI_QUOTA_GPU_TYPE = 'A100-80G';
    await expect(R.reviewRequest(rootUser(), req.id, { status: 'approved', createScope: scope() }))
      .rejects.toMatchObject({ status: 409, code: 'QUOTA_CONFIG_CHANGED' });
    expect(jobState.jobs.length).toBe(jobsBefore);
    const row = await db.getDb().get('SELECT status FROM app_requests WHERE id = ?', req.id);
    expect(row.status).toBe('pending');
  });

  it('9+8=17：P0 溢出 1 卡使用常规池余量 → 两张都成功创建，p0InUse=17 / p0Overflow=1 / normalCommitted=1', async () => {
    const r1 = await mk(app, { title: 'race-9', replicas: 1, gpu: 9, priorityLevel: 'P0' });
    const r2 = await mk(app2, { title: 'race-8', replicas: 1, gpu: 8, priorityLevel: 'P0' });
    const results = await Promise.allSettled([
      R.reviewRequest(rootUser(), r1.id, { status: 'approved', createScope: scope() }),
      R.reviewRequest(rootUser(), r2.id, { status: 'approved', createScope: scope() }),
    ]);
    expect(results.map((x) => x.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(jobState.jobs).toHaveLength(2);
    const usage = await resolveZoneUsage({ listWorkloads: async () => jobState.jobs });
    expect(usage.p0InUseCards).toBe(17);
    expect(usage.p0ReservedUsed).toBe(16);
    expect(usage.p0Overflow).toBe(1);
    expect(usage.normalCommitted).toBe(1);
  });
  it('80+9=89：P0 溢出超过常规池余量 → 只成功一张，另一张 P0_ZONE_FULL', async () => {
    const a = await mk(app, { title: 'race-80b', replicas: 8, gpu: 10, priorityLevel: 'P0' });
    const b = await mk(app2, { title: 'race-9b', replicas: 1, gpu: 9, priorityLevel: 'P0' });
    const results = await Promise.allSettled([
      R.reviewRequest(rootUser(), a.id, { status: 'approved', createScope: scope() }),
      R.reviewRequest(rootUser(), b.id, { status: 'approved', createScope: scope() }),
    ]);
    const fulfilled = results.filter((x) => x.status === 'fulfilled');
    const rejected = results.filter((x) => x.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason?.code).toBe('P0_ZONE_FULL');
    expect(jobState.jobs).toHaveLength(1);
  });
});
