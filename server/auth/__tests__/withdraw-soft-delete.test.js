/**
 * C：撤回改软删除（保留申请行、状态 withdrawn、事务 + 条件更新 + 并发只成功一方）。
 * 隔离库（initIsolatedDb）→ 不触 main/主库/default data。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

let handle; let R; let users; let orgs; let db; let root; let org; let app;
let ensureTestMount; let trainingSpec; let TEST_CONTAINER_PATH;

beforeAll(async () => {
  handle = await initIsolatedDb();
  ({ ensureTestMount, trainingSpec, TEST_CONTAINER_PATH } = await import('./helpers/request-fixture.mjs'));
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
});
afterAll(async () => { try { await handle?.cleanup?.(); } catch { /* ignore */ } });

const applicant = () => ({ id: app.id, username: app.username, displayName: app.displayName || app.username, enabled: true, orgId: org.id, role: 'applicant' });
const rootUser = () => ({ id: root.id, username: root.username, displayName: root.displayName || root.username, role: 'root' });
const mk = (title) => R.createRequest(applicant(), trainingSpec({
  title, outputPath: `${TEST_CONTAINER_PATH}/run-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
}));

async function eventsOf(id) {
  const { listRequestEvents } = await import('../request-events.js');
  return listRequestEvents(id);
}

describe('★ C 撤回软删除', () => {
  it('撤回后行仍在 → status=withdrawn，恰好 1 条 withdraw 事件；计数/列表口径一致', async () => {
    // 清掉前序用例可能遗留的 pending（避免「仅一张待审批」挡新增）
    const before = await R.requestCounts({ id: root.id, role: 'root' });
    const req = await mk('withdraw-soft-1');
    await R.withdrawRequest(applicant(), req.id);

    const row = await db.getDb().get('SELECT * FROM app_requests WHERE id = ?', req.id);
    expect(row).toBeTruthy();
    expect(row.status).toBe('withdrawn');

    const evs = await eventsOf(req.id);
    expect(evs.map((e) => e.action)).toEqual(['submit', 'withdraw']);
    expect(evs[1].toStatus).toBe('withdrawn');
    expect(evs[1].actorId).toBe(String(app.id));

    const c = await R.requestCounts({ id: root.id, role: 'root' });
    expect(c.pending).toBe(before.pending);       // 提交 +1 又撤回 -1
    expect(c.withdrawn).toBe((before.withdrawn || 0) + 1);
    expect(c.handled).toBe(before.handled + 1);   // handled 含 withdrawn
    expect(c.total).toBe(before.total + 1);

    // 待审批列表不含它；handled 与 status=withdrawn 都能查到；unseen=false
    const pending = await R.listRequests(rootUser(), { status: 'pending' });
    expect(pending.some((r) => r.id === req.id)).toBe(false);
    const handled = await R.listRequests(rootUser(), { status: 'handled' });
    const h = handled.find((r) => r.id === req.id);
    expect(h).toBeTruthy();
    expect(h.status).toBe('withdrawn');
    expect(h.unseen).toBe(false);
    const onlyWithdrawn = await R.listRequests(rootUser(), { status: 'withdrawn' });
    expect(onlyWithdrawn.some((r) => r.id === req.id)).toBe(true);
    // 申请人自己的列表也能看到（我的申请保留该行）
    const mine = await R.listRequests(applicant(), { status: 'withdrawn' });
    expect(mine.some((r) => r.id === req.id)).toBe(true);
  });

  it('再次撤回 → 409；撤回后再审批 → 409；且不再新增事件', async () => {
    const req = await mk('withdraw-again');
    await R.withdrawRequest(applicant(), req.id);
    const evsBefore = (await eventsOf(req.id)).length;

    await expect(R.withdrawRequest(applicant(), req.id)).rejects.toMatchObject({ status: 409 });
    await expect(R.reviewRequest(rootUser(), req.id, { status: 'rejected', note: 'x' })).rejects.toMatchObject({ status: 409 });
    expect((await eventsOf(req.id)).length).toBe(evsBefore);
  });

  it('非本人撤回 → 403；不存在 → 404', async () => {
    const req = await mk('withdraw-owner');
    const other = await users.createUser({ username: `other${Date.now().toString(36)}`, password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
    await expect(R.withdrawRequest({ id: other.id, username: other.username, role: 'applicant' }, req.id)).rejects.toMatchObject({ status: 403 });
    await expect(R.withdrawRequest(applicant(), 'no-such-id')).rejects.toMatchObject({ status: 404 });
    // 清理 pending，避免阻塞后面用例的「仅一张待审批」
    await R.withdrawRequest(applicant(), req.id);
  });

  it('★ 并发：审批 vs 撤回只成功一方（另一 409），状态与事件一致', async () => {
    const req = await mk('withdraw-race');
    const [a, b] = await Promise.allSettled([
      R.reviewRequest(rootUser(), req.id, { status: 'rejected', note: '并发审批' }),
      R.withdrawRequest(applicant(), req.id),
    ]);
    const fulfilled = [a, b].filter((r) => r.status === 'fulfilled');
    const rejected = [a, b].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason?.status).toBe(409);

    const row = await db.getDb().get('SELECT * FROM app_requests WHERE id = ?', req.id);
    const evs = await eventsOf(req.id);
    const actions = evs.map((e) => e.action).filter((x) => x !== 'submit');
    // 最终状态与事件一致：要么 rejected（reject 事件），要么 withdrawn（withdraw 事件）
    if (row.status === 'withdrawn') {
      expect(actions).toEqual(['withdraw']);
    } else {
      expect(row.status).toBe('rejected');
      expect(actions).toEqual(['reject']);
    }
  });

  it('撤回后不占「仅一张待审批」名额：可立即提交新申请', async () => {
    const req = await mk('withdraw-slot');
    await R.withdrawRequest(applicant(), req.id);
    const next = await mk('withdraw-slot-new');
    expect(next.id).toBeTruthy();
    // 清理：撤回新单，避免影响其它用例
    await R.withdrawRequest(applicant(), next.id);
  });
});
