/**
 * E · AI 意见快照：append-only / seq 稳定选最新 / 截断 / hash 规范化 /
 * reviewRequest 引用校验（错申请、旧 spec、同 spec 不同 override）/ 事件 advice_id / 迁移幂等。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

let handle; let R; let users; let orgs; let db; let root; let org; let app; let app2;
let ensureTestMount; let trainingSpec; let TEST_CONTAINER_PATH;
let AR; let events;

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
  events = await import('../request-events.js');
  root = await db.getDb().get("SELECT * FROM app_users WHERE role = 'root' LIMIT 1");
  if (!root) root = await users.createUser({ username: `root${Date.now().toString(36)}`, password: 'root-pass-1', role: 'root' });
  org = await orgs.createOrg({ name: `组${Date.now().toString(36)}`, canApply: true });
  app = await users.createUser({ username: `app${Date.now().toString(36)}`, password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
  app2 = await users.createUser({ username: `app2${Date.now().toString(36)}`, password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
});
afterAll(async () => { try { await handle?.cleanup?.(); } catch { /* ignore */ } });

const applicant = () => ({ id: app.id, username: app.username, displayName: app.displayName || app.username, enabled: true, orgId: org.id, role: 'applicant' });
const rootUser = () => ({ id: root.id, username: root.username, displayName: root.displayName || root.username, role: 'root' });
const spec = (over = {}) => trainingSpec({
  title: `adv-${Math.random().toString(36).slice(2, 8)}`,
  outputPath: `${TEST_CONTAINER_PATH}/run-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  ...over,
});
async function clearPending() {
  const rows = await db.getDb().all("SELECT id FROM app_requests WHERE user_id = ? AND status = 'pending'", String(app.id));
  for (const r of rows) await R.withdrawRequest(applicant(), r.id);
}
async function mk(over) { await clearPending(); return R.createRequest(applicant(), spec(over)); }
async function clearPending2() {
  const rows = await db.getDb().all("SELECT id FROM app_requests WHERE user_id = ? AND status = 'pending'", String(app2.id));
  for (const r of rows) await R.withdrawRequest({ id: app2.id, username: app2.username, enabled: true, role: 'applicant' }, r.id);
}
async function mk2(over) { await clearPending2(); return R.createRequest({ id: app2.id, username: app2.username, displayName: app2.displayName || app2.username, enabled: true, orgId: org.id, role: 'applicant' }, spec(over)); }
function hashOf(req) {
  return AR.adviceInputHash({
    title: req.title, purpose: req.purpose, replicas: req.replicas, gpu: req.gpu,
    cpu: req.cpu, memory: req.memory, hours: req.hours, outputPath: req.outputPath,
  });
}
async function addRun(req, over = {}) {
  return AR.appendAdviceRun({
    requestId: req.id, actorId: root.id, actorName: root.username,
    inputHash: hashOf(req), specVersion: req.specVersion,
    verdict: 'ok', reason: '规则通过', checks: [], admission: { ok: true },
    adviceText: '建议', ...over,
  });
}

describe('★ E 模块：append-only / seq / 截断 / hash', () => {
  it('同秒多次追加：UUID + seq 单调递增，list 最新在前（seq 倒序），不覆盖旧条', async () => {
    const req = await mk({ title: 'adv-seq' });
    const a1 = await addRun(req, { adviceText: '第一版' });
    const a2 = await AR.appendAdviceRun({
      requestId: req.id, inputHash: hashOf(req), specVersion: req.specVersion,
      verdict: 'wait', reason: 'r2', adviceText: 'x'.repeat(5000),
    });
    const a3 = await addRun(req, { adviceText: '第三版', modelError: '超时' });
    expect(a1.ok && a2.ok && a3.ok).toBe(true);
    expect(a1.id).not.toBe(a2.id);
    expect([a1.seq, a2.seq, a3.seq]).toEqual([1, 2, 3]);
    expect(a2.truncated).toBe(true);

    const runs = await AR.listAdviceRuns(req.id);
    expect(runs.map((r) => r.seq)).toEqual([3, 2, 1]);
    expect(runs[0].id).toBe(a3.id);
    expect(runs[2].adviceText).toBe('第一版'); // 旧条仍在、未被覆盖
    expect(runs[1].adviceText.length).toBe(AR.ADVICE_TEXT_MAX);
    expect(runs[1].adviceTextTruncated).toBe(true);
    expect(runs[0].modelError).toBe('超时');
  });

  it('hash 规范化：字段顺序/数字字符串不影响；规格变化会变', () => {
    const base = { title: 'T', purpose: 'P', replicas: 1, gpu: 8, cpu: 8, memory: 64, hours: '1', outputPath: '/mnt/nas/x' };
    const reordered = { outputPath: '/mnt/nas/x', hours: 1, memory: '64', cpu: '8', gpu: '8', replicas: '1', purpose: 'P', title: 'T' };
    expect(AR.adviceInputHash(base)).toBe(AR.adviceInputHash(reordered));
    expect(AR.adviceInputHash(base)).not.toBe(AR.adviceInputHash({ ...base, gpu: 4 }));
  });
});

describe('★ E reviewRequest 引用校验与事件 advice_id', () => {
  it('合法 adviceId：批准成功 → approved_spec.adviceId、approve 事件 advice_id、referencedAdviceIdOf', async () => {
    const req = await mk({ title: 'adv-approve', replicas: 1, gpu: 8, hours: 1 });
    const run = await addRun(req);
    const out = await R.reviewRequest(rootUser(), req.id, { status: 'approved', adviceId: run.id });
    expect(out.status).toBe('approved');
    const row = await db.getDb().get('SELECT approved_spec FROM app_requests WHERE id = ?', req.id);
    expect(JSON.parse(row.approved_spec).adviceId).toBe(run.id);
    const evs = await events.listRequestEvents(req.id);
    expect(evs.find((e) => e.action === 'approve').adviceId).toBe(run.id);
    expect(await AR.referencedAdviceIdOf(req.id)).toBe(run.id);
  });

  it('驳回也支持引用 adviceId（事件 advice_id）', async () => {
    const req = await mk({ title: 'adv-reject', replicas: 1, gpu: 2, hours: 1 });
    const run = await addRun(req);
    await R.reviewRequest(rootUser(), req.id, { status: 'rejected', note: '规格不行', adviceId: run.id });
    const evs = await events.listRequestEvents(req.id);
    expect(evs.find((e) => e.action === 'reject').adviceId).toBe(run.id);
    expect(await AR.referencedAdviceIdOf(req.id)).toBe(run.id);
  });

  it('不带 adviceId → 事件 advice_id 为空、referencedAdviceIdOf 为 null', async () => {
    const req = await mk({ title: 'adv-none', replicas: 1, gpu: 2, hours: 1 });
    await R.reviewRequest(rootUser(), req.id, { status: 'approved' });
    const evs = await events.listRequestEvents(req.id);
    expect(evs.find((e) => e.action === 'approve').adviceId).toBeNull();
    expect(await AR.referencedAdviceIdOf(req.id)).toBeNull();
  });

  it('不存在的 adviceId → 400 ADVICE_INVALID；别的申请的 adviceId → 400 ADVICE_INVALID', async () => {
    const req = await mk({ title: 'adv-wrong', replicas: 1, gpu: 2, hours: 1 });
    await expect(R.reviewRequest(rootUser(), req.id, { status: 'approved', adviceId: 'no-such-id' }))
      .rejects.toMatchObject({ status: 400, code: 'ADVICE_INVALID' });

    const otherReq = await mk2({ title: 'adv-other', replicas: 1, gpu: 2, hours: 1 });
    const otherRun = await addRun(otherReq);
    await expect(R.reviewRequest(rootUser(), req.id, { status: 'approved', adviceId: otherRun.id }))
      .rejects.toMatchObject({ status: 400, code: 'ADVICE_INVALID' });
    const row = await db.getDb().get('SELECT status FROM app_requests WHERE id = ?', req.id);
    expect(row.status).toBe('pending');
  });

  it('旧 spec_version 的 adviceId → 409 ADVICE_SPEC_MISMATCH', async () => {
    const req = await mk({ title: 'adv-old-spec', replicas: 1, gpu: 2, hours: 1 });
    const run = await addRun(req, { specVersion: Math.max(0, Number(req.specVersion) - 1) });
    await expect(R.reviewRequest(rootUser(), req.id, { status: 'approved', adviceId: run.id }))
      .rejects.toMatchObject({ status: 409, code: 'ADVICE_SPEC_MISMATCH' });
  });

  it('★ 同 spec_version 但 override 改了规格 → 409 ADVICE_INPUT_MISMATCH', async () => {
    const req = await mk({ title: 'adv-override', replicas: 1, gpu: 8, hours: 1 });
    const run = await addRun(req);
    await expect(R.reviewRequest(rootUser(), req.id, {
      status: 'approved',
      adviceId: run.id,
      override: {
        replicas: 1, gpu: 4, cpu: req.cpu, memory: req.memory, hours: req.hours,
        outputPath: req.outputPath, image: req.image, command: req.command,
      },
    })).rejects.toMatchObject({ status: 409, code: 'ADVICE_INPUT_MISMATCH' });
    const row = await db.getDb().get('SELECT status FROM app_requests WHERE id = ?', req.id);
    expect(row.status).toBe('pending');
  });
});

describe('★ E 迁移幂等', () => {
  it('closeDb 后重新 initDb：迁移不报错，表/列在，旧快照保留', async () => {
    const req = await mk({ title: 'adv-migrate', replicas: 1, gpu: 2, hours: 1 });
    const run = await addRun(req, { adviceText: '迁移前写入' });

    db.closeDb();
    await db.initDb({});
    expect(db.isDbReady()).toBe(true);
    const rows = await AR.listAdviceRuns(req.id);
    expect(rows.some((r) => r.id === run.id && r.adviceText === '迁移前写入')).toBe(true);
    // 再跑一遍迁移（幂等）
    db.closeDb();
    await db.initDb({});
    expect((await AR.listAdviceRuns(req.id)).some((r) => r.id === run.id)).toBe(true);
    // 新列/表存在
    const row = await db.getDb().get('SELECT * FROM app_request_advice_runs WHERE id = ?', run.id);
    expect(Object.keys(row)).toEqual(expect.arrayContaining(['input_hash', 'advice_text_truncated', 'model_error', 'seq']));
    const evCols = await db.getDb().all("SELECT name FROM pragma_table_info('app_request_events')");
    expect(evCols.map((c) => c.name)).toContain('advice_id');
  });
});
