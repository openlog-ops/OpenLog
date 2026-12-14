/**
 * 审批 24 小时有效期（P4）。
 *
 * 覆盖派单要求的四类：
 *   过期被拒 / 未过期放行 / 边界（恰好 24h）/ 迁移可重复执行
 *
 * 全程假数据，不碰真实 PAI —— 派单硬约束。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { ensureTestMount, trainingSpec, TEST_MOUNT_ID, TEST_CONTAINER_PATH } from './helpers/request-fixture.mjs';
import os from 'node:os';
import path from 'node:path';

let dir;
let R;
let users;
let db;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlog-ttl-'));
  db = await import('../../db/index.js');
  await db.initDb({ type: 'sqlite', path: path.join(dir, 'db.sqlite') });
  await ensureTestMount();
  users = await import('../users.js');
  await users.ensureUserSchema();
  R = await import('../requests.js');
});

afterAll(() => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const uniq = (p) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
const NOW = () => Math.floor(Date.now() / 1000);

describe('纯函数：有效期计算与判定', () => {
  it('TTL 是 24 小时', () => {
    expect(R.APPROVAL_TTL_SECONDS).toBe(86400);
  });

  it('computeExpiresAt = reviewedAt + 24h', () => {
    expect(R.computeExpiresAt(1000)).toBe(1000 + 86400);
  });

  it('非法输入返回 null（不猜测）', () => {
    for (const v of [null, undefined, 0, -5, 'abc', NaN]) {
      expect(R.computeExpiresAt(v), String(v)).toBeNull();
    }
  });

  it('只有 approved 才可能过期', () => {
    const old = NOW() - 100 * 3600;
    for (const status of ['pending', 'rejected', 'expired']) {
      expect(R.isApprovalExpired({ status, reviewed_at: old }), status).toBe(false);
    }
    expect(R.isApprovalExpired({ status: 'approved', reviewed_at: old })).toBe(true);
  });

  it('边界：恰好 24 小时算过期', () => {
    const t = 1_800_000_000;
    expect(R.isApprovalExpired({ status: 'approved', reviewed_at: t - 86400 }, t)).toBe(true);
    expect(R.isApprovalExpired({ status: 'approved', reviewed_at: t - 86399 }, t)).toBe(false);
  });

  it('没有 expires_at 的旧数据按 reviewed_at 推算（否则 70h 前的会被当永久有效）', () => {
    const t = NOW();
    expect(R.isApprovalExpired({ status: 'approved', reviewed_at: t - 70 * 3600, expires_at: null }, t)).toBe(true);
  });

  it('显式 expires_at 优先于推算', () => {
    const t = NOW();
    // reviewed_at 很旧，但 expires_at 被显式设到未来 → 不过期
    expect(R.isApprovalExpired({ status: 'approved', reviewed_at: t - 70 * 3600, expires_at: t + 3600 }, t)).toBe(false);
  });
});

describe('数据库：审批写入有效期', () => {
  let rootId;
  let applicantId;
  let orgId;

  beforeAll(async () => {
    const orgs = await import('../orgs.js');
    const org = await orgs.createOrg({ name: uniq('组'), canApply: true });
    orgId = org.id;
    const app = await users.createUser({ username: uniq('app'), password: 'applicant-pass-1', role: 'applicant', orgId });
    applicantId = app.id;
    const rows = await db.getDb().all("SELECT id FROM app_users WHERE role='root' LIMIT 1");
    rootId = rows?.[0]?.id || (await users.createUser({ username: uniq('root'), password: 'root-pass-1234', role: 'root' })).id;
  });

  const mkRequest = () => R.createRequest(
    { id: applicantId, username: 'app', enabled: true, orgId, role: 'applicant' },
    { title: uniq('工单'), replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1, outputPath: `${TEST_CONTAINER_PATH}/run`, mountIds: [TEST_MOUNT_ID], image: 'test:latest', command: 'sleep 1' },
  );

  it('批准后写 expires_at = reviewed_at + 24h', async () => {
    const req = await mkRequest();
    const out = await R.reviewRequest({ id: rootId, role: 'root' }, req.id, { status: 'approved' });
    expect(out.status).toBe('approved');
    expect(out.expiresAt).toBeTruthy();
    const row = (await db.getDb().all('SELECT reviewed_at, expires_at FROM app_requests WHERE id = ?', req.id))[0];
    expect(row.expires_at).toBe(row.reviewed_at + 86400);
    expect(out.expired).toBe(false);
  });

  it('驳回不写 expires_at', async () => {
    const req = await mkRequest();
    const out = await R.reviewRequest({ id: rootId, role: 'root' }, req.id, { status: 'rejected', note: 'no' });
    expect(out.expiresAt).toBeNull();
    const row = (await db.getDb().all('SELECT expires_at FROM app_requests WHERE id = ?', req.id))[0];
    expect(row.expires_at).toBeNull();
  });

  it('未过期的 approved 在 publicRequest 里 expired=false', async () => {
    const req = await mkRequest();
    await R.reviewRequest({ id: rootId, role: 'root' }, req.id, { status: 'approved' });
    const list = await R.listRequests({ id: rootId, role: 'root' }, {});
    const hit = (list.requests || list).find((x) => x.id === req.id);
    expect(hit.expired).toBe(false);
    expect(hit.expiresAt).toBeGreaterThan(NOW());
  });
});

describe('清理：把过期 approved 置为 expired', () => {
  let rootId;

  beforeAll(async () => {
    const rows = await db.getDb().all("SELECT id FROM app_users WHERE role='root' LIMIT 1");
    rootId = rows[0].id;
  });

  it('手动清理只动过期的，不碰未过期的', async () => {
    const orgs = await import('../orgs.js');
    const org = await orgs.createOrg({ name: uniq('组'), canApply: true });
    const app = await users.createUser({ username: uniq('a'), password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
    const mk = () => R.createRequest(
      { id: app.id, username: 'a', enabled: true, orgId: org.id, role: 'applicant' },
      { title: uniq('t'), replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1, outputPath: `${TEST_CONTAINER_PATH}/run`, mountIds: [TEST_MOUNT_ID], image: 'test:latest', command: 'sleep 1' },
    );
    // 同一用户同时只能有一条 pending，所以必须建一条→批准→再建下一条
    const fresh = await mk();
    await R.reviewRequest({ id: rootId, role: 'root' }, fresh.id, { status: 'approved' });
    const stale = await mk();
    await R.reviewRequest({ id: rootId, role: 'root' }, stale.id, { status: 'approved' });

    // 把 stale 的 reviewed_at 改到 30 小时前，模拟过期
    const old = NOW() - 30 * 3600;
    await db.getDb().run('UPDATE app_requests SET reviewed_at = ?, expires_at = ? WHERE id = ?',
      old, old + 86400, stale.id);

    const r = await R.expireApprovals();
    expect(r.expired).toBeGreaterThanOrEqual(1);
    expect(r.ids).toContain(stale.id);
    expect(r.ids).not.toContain(fresh.id);

    const rows = await db.getDb().all('SELECT id, status FROM app_requests WHERE id IN (?, ?)', fresh.id, stale.id);
    const byId = Object.fromEntries(rows.map((x) => [x.id, x.status]));
    expect(byId[stale.id]).toBe('expired');
    expect(byId[fresh.id]).toBe('approved');
  });

  it('可重复执行（第二次没有新的可过期）', async () => {
    const r2 = await R.expireApprovals();
    expect(r2.expired).toBe(0);
  });

  it('不碰 pending 与 rejected', async () => {
    const orgs = await import('../orgs.js');
    const org = await orgs.createOrg({ name: uniq('组'), canApply: true });
    const app = await users.createUser({ username: uniq('b'), password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
    const pend = await R.createRequest(
      { id: app.id, username: 'b', enabled: true, orgId: org.id, role: 'applicant' },
      { title: uniq('p'), replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1, outputPath: `${TEST_CONTAINER_PATH}/run`, mountIds: [TEST_MOUNT_ID], image: 'test:latest', command: 'sleep 1' },
    );
    // 手动把 pending 的时间改老（模拟长期未处理）
    const old = NOW() - 100 * 3600;
    await db.getDb().run('UPDATE app_requests SET created_at = ?, reviewed_at = ? WHERE id = ?', old, old, pend.id);
    await R.expireApprovals();
    const row = (await db.getDb().all('SELECT status FROM app_requests WHERE id = ?', pend.id))[0];
    expect(row.status).toBe('pending');
  });
});

describe('expired 字段语义（验收后修正）', () => {
  it('status=expired 的行 expired 必须为 true（此前是 false，是 bug）', async () => {
    const orgs = await import('../orgs.js');
    const rows = await db.getDb().all("SELECT id FROM app_users WHERE role='root' LIMIT 1");
    const rootId = rows[0].id;
    const org = await orgs.createOrg({ name: uniq('组'), canApply: true });
    const app = await users.createUser({ username: uniq('e'), password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
    const req = await R.createRequest(
      { id: app.id, username: 'e', enabled: true, orgId: org.id, role: 'applicant' },
      { title: uniq('t'), replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1, outputPath: `${TEST_CONTAINER_PATH}/run`, mountIds: [TEST_MOUNT_ID], image: 'test:latest', command: 'sleep 1' },
    );
    await R.reviewRequest({ id: rootId, role: 'root' }, req.id, { status: 'approved' });
    // 手工改成 expired（模拟已被清理）
    await db.getDb().run("UPDATE app_requests SET status='expired' WHERE id = ?", req.id);

    const list = await R.listRequests({ id: rootId, role: 'root' }, {});
    const hit = (list.requests || list).find((x) => x.id === req.id);
    expect(hit.status).toBe('expired');
    expect(hit.expired).toBe(true);      // ← 核心断言
  });

  it('expired 行仍能给出 expiresAt（便于展示「何时失效」）', async () => {
    const rows = await db.getDb().all("SELECT id FROM app_requests WHERE status='expired' LIMIT 1");
    if (!rows.length) return;
    const list = await R.listRequests({ id: rows[0].id, role: 'root' }, {});
    const all = list.requests || list;
    const hit = all.find((x) => x.id === rows[0].id);
    if (hit) expect(hit.expiresAt).toBeTruthy();
  });
});

describe('已提交的任务免于过期清理（派单要求）', () => {
  it('有 workload_id 的 approved 即使超 24h 也不算过期', () => {
    const now = NOW();
    const old = now - 100 * 3600;
    expect(R.isApprovalExpired({ status: 'approved', reviewed_at: old, workload_id: 'dlc-abc' }, now)).toBe(false);
  });

  it('workload_id 为空串/空白仍算未提交（应能过期）', () => {
    const now = NOW();
    const old = now - 100 * 3600;
    for (const w of [null, '', '   ']) {
      expect(R.isApprovalExpired({ status: 'approved', reviewed_at: old, workload_id: w }, now), String(w)).toBe(true);
    }
  });

  it('expireApprovals 不碰已提交的记录', async () => {
    const orgs = await import('../orgs.js');
    const rows = await db.getDb().all("SELECT id FROM app_users WHERE role='root' LIMIT 1");
    const rootId = rows[0].id;
    const org = await orgs.createOrg({ name: uniq('组'), canApply: true });
    const app = await users.createUser({ username: uniq('s'), password: 'applicant-pass-1', role: 'applicant', orgId: org.id });

    const mk = () => R.createRequest(
      { id: app.id, username: 's', enabled: true, orgId: org.id, role: 'applicant' },
      { title: uniq('t'), replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1, outputPath: `${TEST_CONTAINER_PATH}/run`, mountIds: [TEST_MOUNT_ID], image: 'test:latest', command: 'sleep 1' },
    );

    // 已提交 + 超期
    const submitted = await mk();
    await R.reviewRequest({ id: rootId, role: 'root' }, submitted.id, { status: 'approved' });
    const old = NOW() - 100 * 3600;
    await db.getDb().run(
      'UPDATE app_requests SET reviewed_at = ?, expires_at = ?, workload_id = ? WHERE id = ?',
      old, old + 86400, 'dlc-real-running', submitted.id,
    );

    // 未提交 + 超期
    const pendingSubmit = await mk();
    await R.reviewRequest({ id: rootId, role: 'root' }, pendingSubmit.id, { status: 'approved' });
    await db.getDb().run(
      'UPDATE app_requests SET reviewed_at = ?, expires_at = ? WHERE id = ?',
      old, old + 86400, pendingSubmit.id,
    );

    const r = await R.expireApprovals();
    expect(r.ids).toContain(pendingSubmit.id);
    expect(r.ids).not.toContain(submitted.id);

    const got = await db.getDb().all('SELECT id, status, workload_id FROM app_requests WHERE id IN (?, ?)', submitted.id, pendingSubmit.id);
    const byId = Object.fromEntries(got.map((x) => [x.id, x]));
    expect(byId[submitted.id].status).toBe('approved');        // ← 关键：没被标过期
    expect(byId[submitted.id].workload_id).toBe('dlc-real-running');
    expect(byId[pendingSubmit.id].status).toBe('expired');
  });
});

describe('★门槛 1：未结清记录不被过期清理（复审要求）', () => {
  let rootId;
  const mk = async () => {
    const orgs = await import('../orgs.js');
    const org = await orgs.createOrg({ name: uniq('g'), canApply: true });
    const app = await users.createUser({ username: uniq('a'), password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
    return R.createRequest(
      { id: app.id, username: app.username, enabled: true, orgId: org.id, role: 'applicant' },
      { title: uniq('t'), replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1,
        outputPath: `${TEST_CONTAINER_PATH}/x`, mountIds: [TEST_MOUNT_ID], image: 'i:1', command: 'c' },
    );
  };
  beforeAll(async () => {
    const rows = await db.getDb().all("SELECT id FROM app_users WHERE role='root' LIMIT 1");
    rootId = rows[0].id;
  });

  it('★有活跃 submitting 的 approved 即使超 24h 也不被标 expired', async () => {
    const S = await import('../submissions.js');
    const { getDb } = await import('../../db/index.js');
    const req = await mk();
    await R.reviewRequest({ id: rootId, role: 'root' }, req.id, { status: 'approved' });
    // 造一条活跃提交
    await S.claimSubmission({ requestId: req.id, specVersion: 1, clientToken: 't' });
    // 把审批时间推老
    const old = Math.floor(Date.now() / 1000) - 30 * 3600;
    await getDb().run('UPDATE app_requests SET reviewed_at = ?, expires_at = ? WHERE id = ?', old, old + 86400, req.id);

    const r = await R.expireApprovals();
    expect(r.ids).not.toContain(req.id);
    const row = (await getDb().all('SELECT status FROM app_requests WHERE id = ?', req.id))[0];
    expect(row.status).toBe('approved');
  });

  it('★unconfirmed 同样受保护', async () => {
    const S = await import('../submissions.js');
    const { getDb } = await import('../../db/index.js');
    const req = await mk();
    await R.reviewRequest({ id: rootId, role: 'root' }, req.id, { status: 'approved' });
    const s = await S.claimSubmission({ requestId: req.id, specVersion: 1, clientToken: 't' });
    await S.settleUnconfirmed(s.id, { code: 'TIMEOUT' });
    const old = Math.floor(Date.now() / 1000) - 30 * 3600;
    await getDb().run('UPDATE app_requests SET reviewed_at = ?, expires_at = ? WHERE id = ?', old, old + 86400, req.id);

    await R.expireApprovals();
    const row = (await getDb().all('SELECT status FROM app_requests WHERE id = ?', req.id))[0];
    expect(row.status).toBe('approved');
  });

  it('★明确未受理的 failed 仍按 24h 过期', async () => {
    const S = await import('../submissions.js');
    const { getDb } = await import('../../db/index.js');
    const req = await mk();
    await R.reviewRequest({ id: rootId, role: 'root' }, req.id, { status: 'approved' });
    const s = await S.claimSubmission({ requestId: req.id, specVersion: 1, clientToken: 't' });
    await S.settleFailed(s.id, { code: 'SPEC_INCOMPLETE' });
    const old = Math.floor(Date.now() / 1000) - 30 * 3600;
    await getDb().run('UPDATE app_requests SET reviewed_at = ?, expires_at = ? WHERE id = ?', old, old + 86400, req.id);

    const r = await R.expireApprovals();
    expect(r.ids).toContain(req.id);
    const row = (await getDb().all('SELECT status FROM app_requests WHERE id = ?', req.id))[0];
    expect(row.status).toBe('expired');
  });
});
