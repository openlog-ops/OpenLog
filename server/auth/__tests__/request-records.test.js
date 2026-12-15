/**
 * 审批「记录」能力（产品意见 P0）：
 *   · listRequests: status='handled'（已处理 = 非 pending）、q 搜索、reviewerName
 *   · requestCounts: 各状态计数（handled = total - pending）
 *   · 事件流水：submit / reject / approve 各写一条 app_request_events
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

let dir; let R; let users; let db; let orgs; let root; let app; let org;
let ensureTestMount; let TEST_MOUNT_ID; let TEST_CONTAINER_PATH;
let handle;
beforeAll(async () => {
  handle = await initIsolatedDb();
  dir = process.env.OPENLOG_DATA_DIR;
  ({ ensureTestMount, TEST_MOUNT_ID, TEST_CONTAINER_PATH } = await import('./helpers/request-fixture.mjs'));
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

const applicant = () => ({ id: app.id, username: app.username, enabled: true, orgId: org.id, role: 'applicant' });
const mk = (title) => R.createRequest(applicant(), {
  title, replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1,
  outputPath: `${TEST_CONTAINER_PATH}/run`, mountIds: [TEST_MOUNT_ID], image: 'test:latest', command: 'sleep 1',
});

describe('★审批记录（handled）与计数', () => {
  it('提交后：pending=1；驳回后 handled=1 且可按 handled 列出', async () => {
    const req1 = await mk('record-test-reject');
    let c = await R.requestCounts({ id: root.id, role: 'root' });
    expect(c.pending).toBe(1);
    expect(c.handled).toBe(0);
    await R.reviewRequest({ id: root.id, role: 'root', username: root.username, displayName: root.displayName }, req1.id, { status: 'rejected', note: '不行' });
    c = await R.requestCounts({ id: root.id, role: 'root' });
    expect(c.pending).toBe(0);
    expect(c.handled).toBe(1);
    expect(c.rejected).toBe(1);

    const listed = await R.listRequests({ id: root.id, role: 'root' }, { status: 'handled' });
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(req1.id);
    expect(listed[0].reviewNote).toBe('不行');
    expect(listed[0].reviewerName).toBeTruthy();
    // 待审批列表应查不到它
    expect(await R.listRequests({ id: root.id, role: 'root' }, { status: 'pending' })).toHaveLength(0);
  });

  it('q 搜索：按标题 / 申请人能查到', async () => {
    const hit = await R.listRequests({ id: root.id, role: 'root' }, { q: 'record-test' });
    expect(hit).toHaveLength(1);
    const byUser = await R.listRequests({ id: root.id, role: 'root' }, { q: app.username });
    expect(byUser.length).toBeGreaterThanOrEqual(1);
  });

  it('★ 事件流水：submit → reject 各一条，带 actorName 与 note', async () => {
    const listed = await R.listRequests({ id: root.id, role: 'root' }, { status: 'handled' });
    const id = listed[0].id;
    const { listRequestEvents } = await import('../request-events.js');
    const evs = await listRequestEvents(id);
    expect(evs.map((e) => e.action)).toEqual(['submit', 'reject']);
    expect(evs[0].actorName).toBeTruthy();
    expect(evs[1].note).toBe('不行');
    expect(evs[1].toStatus).toBe('rejected');
  });

  it('★ 批准（不创建）也会写 approve 事件', async () => {
    const req2 = await mk('record-test-approve');
    await R.reviewRequest({ id: root.id, role: 'root', username: root.username, displayName: root.displayName }, req2.id, { status: 'approved' });
    const { listRequestEvents } = await import('../request-events.js');
    const evs = await listRequestEvents(req2.id);
    expect(evs.map((e) => e.action)).toEqual(['submit', 'approve']);
    const c = await R.requestCounts({ id: root.id, role: 'root' });
    expect(c.approved).toBe(1);
    expect(c.handled).toBe(2);
  });
});
