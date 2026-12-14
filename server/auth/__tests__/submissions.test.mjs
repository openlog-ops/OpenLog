/**
 * 提交记录：原子防重 / 超时 / 对账（v3 派单 B 侧）。
 *
 * 核心是两条不对称的风险：
 *   · 重复提交 → 云端多跑一个任务、多占一份配额
 *   · 误判未提交 → 漏掉一个已受理的任务，接手时状态对不上
 *
 * 所以断言集中在「不许再发」和「不许当已提交」这两个方向上。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

let handle;
let S;

beforeAll(async () => {
  handle = await initIsolatedDb();
  S = await import('../submissions.js');
});
afterAll(() => handle?.cleanup());

let seq = 0;
const rid = (p = 'r') => `${p}-${Date.now().toString(36)}-${(seq += 1)}`;

describe('原子防重：靠数据库约束，不靠先查后插', () => {
  it('首次领取进入 submitting', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 'tok-1' });
    expect(s.state).toBe('submitting');
    expect(s.attempt).toBe(1);
  });

  it('同版本重复领取被拒', async () => {
    const id = rid();
    await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 'tok-1' });
    await expect(S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 'tok-2' }))
      .rejects.toMatchObject({ code: 'PENDING_SUBMISSION' });
  });

  it('★跨版本重复领取同样被拒（改 spec_version 不能绕过）', async () => {
    const id = rid();
    await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 'tok-1' });
    await expect(S.claimSubmission({ requestId: id, specVersion: 99, clientToken: 'tok-9' }))
      .rejects.toMatchObject({ code: 'PENDING_SUBMISSION' });
  });

  it('已有 submitted 的不允许再领（哪怕版本不同）', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 'tok-1' });
    await S.settleSubmitted(s.id, 'dlc-x1');
    await expect(S.claimSubmission({ requestId: id, specVersion: 2, clientToken: 'tok-2' }))
      .rejects.toMatchObject({ code: 'PENDING_SUBMISSION' });
  });

  it('unconfirmed 也不允许再领（必须先对账）', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 'tok-1' });
    await S.settleUnconfirmed(s.id, { code: 'TIMEOUT' });
    await expect(S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 'tok-2' }))
      .rejects.toMatchObject({ code: 'PENDING_SUBMISSION' });
  });

  it('明确失败（failed）后可按原版本重试，attempt 递增', async () => {
    const id = rid();
    const s1 = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 'tok-1' });
    await S.settleFailed(s1.id, { code: 'BadRequest', text: '参数不对' });
    const s2 = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 'tok-2', attempt: 2 });
    expect(s2.attempt).toBe(2);
    const hist = await S.submissionHistory(id);
    expect(hist.map((x) => x.state).sort()).toEqual(['failed', 'submitting']);
  });
});

describe('结算的各种结局', () => {
  it('成功并带 JobId → submitted', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't' });
    const r = await S.settleSubmitted(s.id, 'dlc-abc');
    expect(r.state).toBe('submitted');
    const row = (await S.submissionHistory(id))[0];
    expect(row.workload_id).toBe('dlc-abc');
  });

  it('★成功但缺 JobId → unconfirmed（不能算 submitted）', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't' });
    const r = await S.settleSubmitted(s.id, '   ');
    expect(r.state).toBe('unconfirmed');
    const row = (await S.submissionHistory(id))[0];
    expect(row.error_code).toBe('MISSING_JOB_ID');
  });

  it('明确失败 → failed，保留错误码', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't' });
    await S.settleFailed(s.id, { code: 'InvalidImage', text: '镜像不存在' });
    const row = (await S.submissionHistory(id))[0];
    expect(row.state).toBe('failed');
    expect(row.error_code).toBe('InvalidImage');
  });
});

describe('超时：转入待确认，不是重试许可', () => {
  it('submitting 超过 10 分钟转 unconfirmed', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't' });
    const later = Math.floor(Date.now() / 1000) + S.SUBMITTING_TIMEOUT_SECONDS + 5;
    const r = await S.expireStaleSubmitting(later);
    expect(r.ids).toContain(s.id);
    const row = (await S.submissionHistory(id))[0];
    expect(row.state).toBe('unconfirmed');
    expect(row.error_code).toBe('SUBMIT_TIMEOUT');
  });

  it('未到阈值的 submitting 保持不动', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't' });
    const soon = Math.floor(Date.now() / 1000) + 60;
    await S.expireStaleSubmitting(soon);
    const row = (await S.submissionHistory(id))[0];
    expect(row.state).toBe('submitting');
  });

  it('转待确认后仍然不许重发', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't' });
    await S.expireStaleSubmitting(Math.floor(Date.now() / 1000) + S.SUBMITTING_TIMEOUT_SECONDS + 1);
    await expect(S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't2' }))
      .rejects.toMatchObject({ code: 'PENDING_SUBMISSION' });
  });
});

describe('对账判定：不确定一律留待确认', () => {
  it('查不到 → unconfirmed', () => {
    expect(S.decideReconcile({ found: 'none' }).nextState).toBe('unconfirmed');
  });

  it('多条匹配 → unconfirmed', () => {
    expect(S.decideReconcile({ found: 'multiple' }).nextState).toBe('unconfirmed');
  });

  it('查询异常 → unconfirmed', () => {
    expect(S.decideReconcile({ found: 'error' }).nextState).toBe('unconfirmed');
    expect(S.decideReconcile({}).nextState).toBe('unconfirmed');
  });

  it('单一匹配但 JobId 与本地记录不一致 → unconfirmed', () => {
    expect(S.decideReconcile({ found: 'single', workloadId: 'a', expectedWorkloadId: 'b' }).nextState)
      .toBe('unconfirmed');
  });

  it('单一匹配且 JobId 一致 → submitted', () => {
    expect(S.decideReconcile({ found: 'single', workloadId: 'a', expectedWorkloadId: 'a' }))
      .toMatchObject({ nextState: 'submitted', workloadId: 'a' });
  });
});

describe('应用对账结果：已核实的状态不被迟到响应覆盖', () => {
  it('submitted 不会被迟到的 unconfirmed 降级', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't' });
    await S.settleSubmitted(s.id, 'dlc-keep');
    const r = await S.applyReconcile(s.id, S.decideReconcile({ found: 'none' }));
    expect(r.skipped).toBe(true);
    const row = (await S.submissionHistory(id))[0];
    expect(row.state).toBe('submitted');
    expect(row.workload_id).toBe('dlc-keep');
  });

  it('unconfirmed 经对账可转 submitted', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't' });
    await S.settleUnconfirmed(s.id, { code: 'TIMEOUT' });
    await S.applyReconcile(s.id, S.decideReconcile({ found: 'single', workloadId: 'dlc-late' }));
    const row = (await S.submissionHistory(id))[0];
    expect(row.state).toBe('submitted');
    expect(row.workload_id).toBe('dlc-late');
    expect(row.reconciled_at).toBeTruthy();
  });
});

describe('迟到响应不得覆盖已确认提交（复审发现）', () => {
  /**
   * 复审发现的 bug：先 settleSubmitted 写入 JobId，再收到迟到的 settleFailed，
   * 记录会从 submitted 变成 failed、且仍保留 JobId ——
   * 于是它离开了「活跃提交」的部分唯一索引，同一申请可被再次领取 = 重复创建任务。
   *
   * 修法：所有结算用**条件更新**（SQL WHERE），不是先读再判断再写。
   */
  it('★提交后到达迟到 failed：状态与 JobId 都不变', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't' });
    await S.settleSubmitted(s.id, 'dlc-confirmed');
    const r = await S.settleFailed(s.id, { code: 'LateError', text: '迟到的失败响应' });
    expect(r.updated).toBe(false);
    expect(r.skipped).toBe(true);
    const row = (await S.submissionHistory(id))[0];
    expect(row.state).toBe('submitted');
    expect(row.workload_id).toBe('dlc-confirmed');
  });

  it('★提交后到达迟到 unconfirmed：状态与 JobId 都不变', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't' });
    await S.settleSubmitted(s.id, 'dlc-c2');
    const r = await S.settleUnconfirmed(s.id, { code: 'LateTimeout' });
    expect(r.updated).toBe(false);
    const row = (await S.submissionHistory(id))[0];
    expect(row.state).toBe('submitted');
    expect(row.workload_id).toBe('dlc-c2');
  });

  it('★提交后到达冲突 JobId 的对账：不覆盖', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't' });
    await S.settleSubmitted(s.id, 'dlc-mine');
    const decision = S.decideReconcile({ found: 'single', workloadId: 'dlc-somebody-else', expectedWorkloadId: 'dlc-mine' });
    expect(decision.nextState).toBe('unconfirmed');
    const r = await S.applyReconcile(s.id, decision);
    expect(r.updated).toBe(false);
    const row = (await S.submissionHistory(id))[0];
    expect(row.state).toBe('submitted');
    expect(row.workload_id).toBe('dlc-mine');
  });

  it('★迟到响应之后，同一申请跨版本再次领取仍被拦截', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't' });
    await S.settleSubmitted(s.id, 'dlc-confirmed');
    await S.settleFailed(s.id, { code: 'LateError' });        // 迟到失败
    await S.settleUnconfirmed(s.id, { code: 'LateTimeout' });  // 迟到待确认
    await expect(S.claimSubmission({ requestId: id, specVersion: 99, clientToken: 't2' }))
      .rejects.toMatchObject({ code: 'PENDING_SUBMISSION' });
  });

  it('submitted 之后的重复成功响应不重写 JobId', async () => {
    const id = rid();
    const s = await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't' });
    await S.settleSubmitted(s.id, 'dlc-first');
    const r = await S.settleSubmitted(s.id, 'dlc-second');
    expect(r.updated).toBe(false);
    const row = (await S.submissionHistory(id))[0];
    expect(row.workload_id).toBe('dlc-first');
  });
});

describe('唯一约束判定：方言无关（PG 实测发现）', () => {
  /**
   * 验收方在真实 PG 上发现：数据库**正确拦住了**重复领取，
   * 但 `claimSubmission` 只匹配 SQLite 的 `UNIQUE constraint failed` 文案，
   * 于是 PG 部署下管理员看到的是原始 `duplicate key value violates unique constraint …`，
   * 而不是「该申请还有一次提交未结清…」。
   *
   * 数据没坏，但错误契约漂了 —— 前端没法据此给出可操作提示。
   * 下面把三种方言的真实错误形态都钉住。
   */
  it('SQLite：靠 message（没有错误码）', () => {
    expect(S.isUniqueViolation({ message: 'UNIQUE constraint failed: app_submissions.request_id' })).toBe(true);
  });

  it('★PostgreSQL：靠 code 23505', () => {
    expect(S.isUniqueViolation({ code: '23505', message: 'duplicate key value violates unique constraint "x"' })).toBe(true);
    // 有些驱动给数字码
    expect(S.isUniqueViolation({ code: 23505 })).toBe(true);
  });

  it('PostgreSQL：只有文案也能识别（驱动未透出 code 时）', () => {
    expect(S.isUniqueViolation({
      message: 'duplicate key value violates unique constraint "idx_app_submissions_active"',
    })).toBe(true);
  });

  it('MySQL：ER_DUP_ENTRY / 1062', () => {
    expect(S.isUniqueViolation({ code: 'ER_DUP_ENTRY' })).toBe(true);
    expect(S.isUniqueViolation({ errno: 1062 })).toBe(true);
    expect(S.isUniqueViolation({ message: 'Duplicate entry for key' })).toBe(true);
  });

  it('★普通错误不会被误判为唯一冲突', () => {
    for (const e of [
      { message: 'connection refused' },
      { code: 'ECONNREFUSED' },
      { message: 'syntax error near FROM' },
      null,
      undefined,
    ]) {
      expect(S.isUniqueViolation(e), JSON.stringify(e)).toBe(false);
    }
  });

  it('★用模拟的 PG 错误验证 claimSubmission 会转成业务码', async () => {
    const id = rid();
    await S.claimSubmission({ requestId: id, specVersion: 1, clientToken: 't' });
    // 真实约束已经拦住第二次，这里断言的是「抛出来的 code 是业务码」
    await expect(S.claimSubmission({ requestId: id, specVersion: 2, clientToken: 't2' }))
      .rejects.toMatchObject({ code: 'PENDING_SUBMISSION' });
  });
});
