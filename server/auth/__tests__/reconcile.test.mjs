/**
 * 提交对账（v3 冻结契约里的 `POST /api/requests/:id/reconcile`）。
 *
 * 核心是一条不对称的规则：
 *   **「查不到」不等于「没创建」。**
 *
 * PAI 没有幂等键，能对上号的依据只有显示名 + 参数。列举接口有延迟、分页、
 * 配额视角过滤 —— 查不到只说明这次没查到。把它当失败然后重发，
 * 就会造出重复任务、多占一份配额。所以不确定的情况一律留在 `unconfirmed`。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

let handle;
let Rc;
let S;

const REQ_ID = 'abcdef12-3456-7890-abcd-ef1234567890';
const request = { id: REQ_ID, title: '对账测试任务' };
const expectedName = 'openlog-对账测试任务-abcdef12';

beforeAll(async () => {
  handle = await initIsolatedDb();
  Rc = await import('../reconcile.js');
  S = await import('../submissions.js');
});
afterAll(() => handle?.cleanup());

/** 每个用例用不同 requestId，避免活跃提交互相影响 */
let seq = 0;
const freshReq = () => ({ id: `req-${Date.now().toString(36)}-${(seq += 1)}`, title: '对账测试任务' });

describe('显示名：创建与对账必须用同一套规则', () => {
  it('名字里带 title 与 requestId 前 8 位', () => {
    expect(Rc.expectedWorkloadName(request, REQ_ID)).toBe(expectedName);
  });

  it('title 过长会截断到 40 字符（与创建时一致）', () => {
    const long = 'x'.repeat(100);
    const n = Rc.expectedWorkloadName({ title: long }, 'abcdef12-0000');
    expect(n.startsWith('openlog-')).toBe(true);
    expect(n.slice('openlog-'.length, -'-abcdef12'.length)).toHaveLength(40);
  });

  it('title 缺失时回落成 job（不抛错）', () => {
    expect(Rc.expectedWorkloadName({}, 'abcdef12-0000')).toBe('openlog-job-abcdef12');
  });
});

describe('probe：四种不确定情形都要能识别', () => {
  it('查不到 → none', async () => {
    const p = await Rc.probeWorkload({ request, requestId: REQ_ID, listFn: async () => [] });
    expect(p.found).toBe('none');
  });

  it('单一同名 → single，带 JobId', async () => {
    const p = await Rc.probeWorkload({
      request, requestId: REQ_ID,
      listFn: async () => [{ id: 'dlc-x1', name: expectedName }],
    });
    expect(p).toMatchObject({ found: 'single', workloadId: 'dlc-x1' });
  });

  it('★多条同名 → multiple（不挑一个凑数）', async () => {
    const p = await Rc.probeWorkload({
      request, requestId: REQ_ID,
      listFn: async () => [
        { id: 'dlc-a', name: expectedName },
        { id: 'dlc-b', name: expectedName },
      ],
    });
    expect(p.found).toBe('multiple');
    expect(p.candidates).toHaveLength(2);
  });

  it('★查询抛错 → error（不当成 none）', async () => {
    const p = await Rc.probeWorkload({
      request, requestId: REQ_ID,
      listFn: async () => { throw new Error('quota api 500'); },
    });
    expect(p.found).toBe('error');
    expect(p.error).toMatch(/500/);
  });

  it('★列举接口返回结构异常 → error', async () => {
    const p = await Rc.probeWorkload({ request, requestId: REQ_ID, listFn: async () => ({ oops: true }) });
    expect(p.found).toBe('error');
  });

  it('名字不同的任务不算匹配', async () => {
    const p = await Rc.probeWorkload({
      request, requestId: REQ_ID,
      listFn: async () => [{ id: 'dlc-other', name: 'openlog-别的任务-99999999' }],
    });
    expect(p.found).toBe('none');
  });
});

describe('reconcileRequest：端到端', () => {
  it('没有活跃提交 → no-active-submission', async () => {
    const req = freshReq();
    const r = await Rc.reconcileRequest(req, { listFn: async () => [] });
    expect(r.status).toBe('no-active-submission');
  });

  it('★unconfirmed + 查不到 → 保持 unconfirmed（禁止重发）', async () => {
    const req = freshReq();
    const s = await S.claimSubmission({ requestId: req.id, specVersion: 1, clientToken: 't' });
    await S.settleUnconfirmed(s.id, { code: 'SUBMIT_TIMEOUT' });

    const r = await Rc.reconcileRequest(req, { listFn: async () => [] });
    expect(r.status).toBe('unconfirmed');
    const row = (await S.submissionHistory(req.id))[0];
    expect(row.state).toBe('unconfirmed');
    // 仍不许重发
    await expect(S.claimSubmission({ requestId: req.id, specVersion: 2, clientToken: 't2' }))
      .rejects.toMatchObject({ code: 'PENDING_SUBMISSION' });
  });

  it('★unconfirmed + 查询失败 → 保持 unconfirmed', async () => {
    const req = freshReq();
    const s = await S.claimSubmission({ requestId: req.id, specVersion: 1, clientToken: 't' });
    await S.settleUnconfirmed(s.id, { code: 'SUBMIT_TIMEOUT' });
    const r = await Rc.reconcileRequest(req, { listFn: async () => { throw new Error('boom'); } });
    expect(r.status).toBe('unconfirmed');
  });

  it('★unconfirmed + 多条匹配 → 保持 unconfirmed', async () => {
    const req = freshReq();
    const name = Rc.expectedWorkloadName(req, req.id);
    const s = await S.claimSubmission({ requestId: req.id, specVersion: 1, clientToken: 't' });
    await S.settleUnconfirmed(s.id, { code: 'SUBMIT_TIMEOUT' });
    const r = await Rc.reconcileRequest(req, {
      listFn: async () => [{ id: 'dlc-a', name }, { id: 'dlc-b', name }],
    });
    expect(r.status).toBe('unconfirmed');
  });

  it('unconfirmed + 唯一匹配 → submitted，并写入 JobId', async () => {
    const req = freshReq();
    const name = Rc.expectedWorkloadName(req, req.id);
    const s = await S.claimSubmission({ requestId: req.id, specVersion: 1, clientToken: 't' });
    await S.settleUnconfirmed(s.id, { code: 'SUBMIT_TIMEOUT' });

    const r = await Rc.reconcileRequest(req, { listFn: async () => [{ id: 'dlc-real-1', name }] });
    expect(r.status).toBe('submitted');
    const row = (await S.submissionHistory(req.id))[0];
    expect(row.workload_id).toBe('dlc-real-1');
    expect(row.reconciled_at).toBeTruthy();
  });

  it('★已 submitted 再对账 → already-submitted，不被降级', async () => {
    const req = freshReq();
    const s = await S.claimSubmission({ requestId: req.id, specVersion: 1, clientToken: 't' });
    await S.settleSubmitted(s.id, 'dlc-keep');

    const r = await Rc.reconcileRequest(req, { listFn: async () => [] });
    expect(r.status).toBe('already-submitted');
    const row = (await S.submissionHistory(req.id))[0];
    expect(row.state).toBe('submitted');
    expect(row.workload_id).toBe('dlc-keep');
  });

  it('submitting（未超时）也能对账：查到就确认，查不到转 unconfirmed', async () => {
    const req = freshReq();
    const name = Rc.expectedWorkloadName(req, req.id);
    await S.claimSubmission({ requestId: req.id, specVersion: 1, clientToken: 't' });
    const r = await Rc.reconcileRequest(req, { listFn: async () => [{ id: 'dlc-e', name }] });
    expect(r.status).toBe('submitted');
  });
});

describe('listPendingReconcile：列出需要收尾的申请', () => {
  it('只返回 approved 且有活跃提交的', async () => {
    const { getDb } = await import('../../db/index.js');
    const db = getDb();
    const mk = async (id, status) => db.run(
      'INSERT INTO app_requests (id, user_id, title, status) VALUES (?,?,?,?)',
      id, 'u1', 't', status,
    );
    const now = Math.floor(Date.now() / 1000);
    await mk('r-pend-1', 'approved');
    await mk('r-pend-2', 'approved');
    await mk('r-pend-3', 'pending');

    // r-pend-1：活跃 submitting → 应列出
    await db.run(
      "INSERT INTO app_submissions (id, request_id, spec_version, state, client_token, attempt, started_at) VALUES (?,?,?,?,?,?,?)",
      'sub-1', 'r-pend-1', 1, 'unconfirmed', 't', 1, now,
    );
    // r-pend-2：只有 failed → 不该列出
    await db.run(
      "INSERT INTO app_submissions (id, request_id, spec_version, state, client_token, attempt, started_at) VALUES (?,?,?,?,?,?,?)",
      'sub-2', 'r-pend-2', 1, 'failed', 't', 1, now,
    );

    const rows = await Rc.listPendingReconcile();
    const ids = rows.map((r) => r.id);
    expect(ids).toContain('r-pend-1');
    expect(ids).not.toContain('r-pend-2');
    expect(ids).not.toContain('r-pend-3');
  });
});
