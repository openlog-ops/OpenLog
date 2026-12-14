/**
 * 提交记录与原子领取（v3 派单 B 侧核心）。
 *
 * ## 为什么单独一个模块
 *
 * 「批准并提交」要做的事有严格顺序，且每一步都可能失败：
 *   ① 校验最终规格与版本
 *   ② 写批准快照（事务内）
 *   ③ 原子创建提交记录（事务内，靠数据库约束防重）
 *   ④ **事务提交之后**才调 PAI
 *   ⑤ 按结果回写提交记录
 *
 * 顺序错了会留下难对账的状态（比如 PAI 已受理但事务回滚、本地完全没痕迹）。
 * 把这段封装在一个模块里，让「顺序」只有一个实现。
 *
 * ## 跨版本防重
 *
 * 数据库上有部分唯一索引：
 *   `ON app_submissions(request_id) WHERE state IN ('submitting','submitted','unconfirmed')`
 *
 * 这意味着「同一申请至多一条活跃提交」，**改 spec_version 也绕不过去** ——
 * 靠的是约束，不是「先查询再插入」（那种在并发下会漏）。
 */
import { getDb } from '../db/index.js';

export class SubmissionError extends Error {
  constructor(status, message, code = 'SUBMISSION_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** 活跃态：这三种状态下不允许再发起首次提交 */
export const ACTIVE_STATES = Object.freeze(['submitting', 'submitted', 'unconfirmed']);

/**
 * `submitting` 超过这个时长视为「结果待确认」。
 *
 * **不是重试许可** —— 只是把「卡住了」这件事显式化，让人去看。
 *
 * 默认 10 分钟。可用 `OPENLOG_SUBMIT_TIMEOUT_SECONDS` 覆盖，
 * 目的是让隔离验收用更短的阈值（300s）而**不动生产默认值**。
 * 只接受正整数；非法值直接回落默认，避免把超时设成 0 导致所有提交立刻转待确认。
 */
export function submitTimeoutSeconds() {
  const raw = Number(process.env.OPENLOG_SUBMIT_TIMEOUT_SECONDS);
  return Number.isFinite(raw) && raw > 0 ? raw : 10 * 60;
}

/** 默认阈值常量（保持向后兼容的导出；实际判定请用 submitTimeoutSeconds()） */
export const SUBMITTING_TIMEOUT_SECONDS = 10 * 60;

/**
 * 判断一个数据库错误是不是「唯一约束冲突」。**必须方言无关**。
 *
 * 三种方言报的完全不是一回事：
 *   · SQLite：message = `UNIQUE constraint failed: app_submissions.request_id`，无错误码
 *   · PG    ：code = `23505`（unique_violation），
 *             message = `duplicate key value violates unique constraint "…"`
 *   · MySQL ：code = `ER_DUP_ENTRY`，errno = `1062`
 *
 * 只匹配 SQLite 文案的后果（由验收方在真实 PG 上发现）：
 * 数据库**正确拦住了**重复领取，但原始 PG 错误没被识别，
 * 管理员双击审批看到的是 `duplicate key value violates unique constraint …`，
 * 而不是「该申请还有一次提交未结清…」。
 * **数据没坏，但错误契约漂了** —— 前端没法据此给出可操作提示。
 *
 * 判定顺序：错误码优先（权威），文案兜底（老驱动没有码）。
 */
export function isUniqueViolation(err) {
  if (!err) return false;
  const code = err.code ?? err.errno;
  if (code === '23505' || code === 23505) return true;          // PostgreSQL
  if (code === 'ER_DUP_ENTRY' || code === 1062) return true;    // MySQL
  const msg = String(err.message || err);
  return /UNIQUE constraint failed|duplicate key value violates unique constraint|Duplicate entry/i.test(msg);
}


const now = () => Math.floor(Date.now() / 1000);
const newId = () => `sub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * 查某申请当前的活跃提交（没有则 null）。
 *
 * 用于：① 提交前拦截 ② 界面展示「为什么不能再发」
 */
export async function activeSubmission(requestId, db = null) {
  const conn = db || getDb();
  const rows = await conn.all(
    `SELECT * FROM app_submissions
     WHERE request_id = ? AND state IN (${ACTIVE_STATES.map(() => '?').join(',')})
     ORDER BY started_at DESC LIMIT 1`,
    String(requestId), ...ACTIVE_STATES,
  );
  return rows?.[0] || null;
}

/** 某申请的全部提交历史（按时间倒序） */
export async function submissionHistory(requestId) {
  return getDb().all(
    'SELECT * FROM app_submissions WHERE request_id = ? ORDER BY started_at DESC, attempt DESC',
    String(requestId),
  );
}

/**
 * 原子领取：尝试为某申请创建一条 `submitting` 记录。
 *
 * 成功返回记录；已存在活跃提交则抛 409。
 *
 * **为什么可靠**：`INSERT` 与唯一索引在同一事务语义下，
 * 两个并发请求只有一个能成功，另一个拿到约束错误 —— 不需要「先查后插」。
 *
 * @param {{ requestId:string, specVersion:number, clientToken:string, attempt?:number }} input
 */
export async function claimSubmission({ requestId, specVersion, clientToken, attempt = 1, db = null }) {
  /**
   * `db` 是**事务连接**（由 `withTransaction` 传入）。
   *
   * 必须用它，不能自己 `getDb()` —— 那会拿到池里的另一条连接，
   * INSERT 就不在业务事务里了：审批状态回滚了但提交记录留着，是半条状态。
   * 默认 `getDb()` 只用于「不需要事务」的独立调用（如测试、对账）。
   */
  const conn = db || getDb();
  const id = newId();
  try {
    await conn.run(
      `INSERT INTO app_submissions (id, request_id, spec_version, state, client_token, attempt, started_at)
       VALUES (?, ?, ?, 'submitting', ?, ?, ?)`,
      id, String(requestId), Number(specVersion) || 0, String(clientToken || ''), Number(attempt) || 1, now(),
    );
  } catch (err) {
    if (isUniqueViolation(err)) {
      /**
       * 唯一约束命中 = 已有活跃提交。**不区分同版本还是跨版本**：
       * 两种情况都不允许再发首提（跨版本也一样，必须先对账）。
       */
      throw new SubmissionError(
        409,
        '该申请还有一次提交未结清（创建中 / 已提交 / 结果待确认），请先对账再决定下一步。',
        'PENDING_SUBMISSION',
      );
    }
    throw err;
  }
  return (await conn.all('SELECT * FROM app_submissions WHERE id = ?', id))?.[0];
}

/** 提交成功：写入 JobId 并转 submitted */
export async function settleSubmitted(submissionId, workloadId) {
  const wid = String(workloadId || '').trim();
  if (!wid) {
    /**
     * **拿到成功却缺 JobId**：不能算 submitted —— 那样以后无法核实身份。
     * 转 unconfirmed，等对账。
     */
    const r = await getDb().run(
      "UPDATE app_submissions SET state='unconfirmed', settled_at=?, error_code='MISSING_JOB_ID', error_text=? "
      + "WHERE id = ? AND state IN ('submitting','unconfirmed')",
      now(), '云端返回成功但没有 JobId', String(submissionId),
    );
    return { state: 'unconfirmed', updated: (r?.changes ?? 0) > 0 };
  }
  /**
   * **条件更新**：只允许从 submitting / unconfirmed 转 submitted。
   * 已经 submitted 的再收到「成功」是重复响应，不重复写、也不改 JobId。
   */
  const r = await getDb().run(
    "UPDATE app_submissions SET state='submitted', workload_id=?, settled_at=? "
    + "WHERE id = ? AND state IN ('submitting','unconfirmed')",
    wid, now(), String(submissionId),
  );
  const updated = (r?.changes ?? 0) > 0;
  if (!updated) {
    const cur = (await getDb().all('SELECT state, workload_id FROM app_submissions WHERE id = ?', String(submissionId)))?.[0];
    return { state: cur?.state || 'unknown', workloadId: cur?.workload_id || wid, updated: false, skipped: true };
  }
  return { state: 'submitted', workloadId: wid, updated: true };
}

/** 明确失败（云端未受理）：允许按原批准版本重试 */
export async function settleFailed(submissionId, { code = '', text = '' } = {}) {
  /**
   * **只允许 submitting → failed**。
   *
   * 为什么这条必须卡死：迟到/重复的失败响应如果把 submitted 降级成 failed，
   * 这条记录就离开了「活跃提交」的部分唯一索引（索引只覆盖 submitting/submitted/unconfirmed），
   * 于是同一申请可以被再次领取 —— **重复创建一个已经存在的云端任务**。
   * JobId 还留着更糟：看起来有凭据，实际没有索引保护。
   *
   * 用条件更新而不是「先读再判断再写」，避免并发下的 TOCTOU。
   */
  const r = await getDb().run(
    "UPDATE app_submissions SET state='failed', settled_at=?, error_code=?, error_text=? "
    + "WHERE id = ? AND state = 'submitting'",
    now(), String(code).slice(0, 80), String(text).slice(0, 300), String(submissionId),
  );
  const updated = (r?.changes ?? 0) > 0;
  if (!updated) {
    const cur = (await getDb().all('SELECT state, workload_id FROM app_submissions WHERE id = ?', String(submissionId)))?.[0];
    return { state: cur?.state || 'unknown', updated: false, skipped: true, reason: '已确认的提交不被迟到的失败响应覆盖' };
  }
  return { state: 'failed', updated: true };
}

/** 结果待确认（超时/中断/写库失败）：**禁止自动重发**，必须先对账 */
export async function settleUnconfirmed(submissionId, { code = '', text = '' } = {}) {
  // 同样只在 submitting 时生效；已经 submitted 的不许被「待确认」覆盖
  const r = await getDb().run(
    "UPDATE app_submissions SET state='unconfirmed', settled_at=?, error_code=?, error_text=? "
    + "WHERE id = ? AND state = 'submitting'",
    now(), String(code).slice(0, 80), String(text).slice(0, 300), String(submissionId),
  );
  const updated = (r?.changes ?? 0) > 0;
  if (!updated) {
    const cur = (await getDb().all('SELECT state FROM app_submissions WHERE id = ?', String(submissionId)))?.[0];
    return { state: cur?.state || 'unknown', updated: false, skipped: true };
  }
  return { state: 'unconfirmed', updated: true };
}

/**
 * 把超时未结算的 `submitting` 转成 `unconfirmed`。
 *
 * **这不是重试许可** —— 只是把「卡住」的事实显式化，让人去看。
 * 派单要求：10 分钟是进入待确认的阈值。
 */
export async function expireStaleSubmitting(nowSeconds = now()) {
  const rows = await getDb().all("SELECT id, started_at FROM app_submissions WHERE state='submitting'");
  const limit = submitTimeoutSeconds();
  const targets = rows.filter((r) => nowSeconds - Number(r.started_at || 0) >= limit);
  for (const r of targets) {
    await getDb().run(
      "UPDATE app_submissions SET state='unconfirmed', settled_at=?, error_code='SUBMIT_TIMEOUT', error_text=? WHERE id = ? AND state='submitting'",
      nowSeconds, '提交超过 10 分钟未结算，需对账', String(r.id),
    );
  }
  return { scanned: rows.length, moved: targets.length, ids: targets.map((r) => r.id) };
}

/**
 * 对账结果的三条硬规则（派单明确）。
 *
 * 返回 `nextState`：
 *   · `submitted`     —— 查到唯一匹配且 JobId 一致
 *   · `unconfirmed`   —— **查不到 / 多条 / 查询异常，一律留在这里，禁止重发**
 *
 * @param {{ found:'none'|'single'|'multiple'|'error', workloadId?:string, expectedWorkloadId?:string }} probe
 */
export function decideReconcile(probe) {
  const kind = String(probe?.found || 'error');
  if (kind === 'single') {
    const wl = String(probe.workloadId || '');
    const expected = String(probe.expectedWorkloadId || '');
    if (expected && wl && wl !== expected) {
      // 匹配到的不是我们记录的那个 JobId → 身份存疑，不认
      return { nextState: 'unconfirmed', reason: '匹配到的 JobId 与本地记录不一致，需人工确认' };
    }
    return { nextState: 'submitted', workloadId: wl, reason: '对账确认已受理' };
  }
  if (kind === 'none') {
    return { nextState: 'unconfirmed', reason: '查不到不等于没创建，保持待确认，禁止重发' };
  }
  if (kind === 'multiple') {
    return { nextState: 'unconfirmed', reason: '多条匹配，无法确定哪条是自己的，禁止重发' };
  }
  return { nextState: 'unconfirmed', reason: '查询本身失败，保持待确认，禁止重发' };
}

/**
 * 应用对账结果。
 *
 * **只允许 unconfirmed → submitted / 仍 unconfirmed**；
 * 不允许把已核实的较新状态被迟到响应覆盖回去。
 */
export async function applyReconcile(submissionId, decision) {
  const cur = (await getDb().all('SELECT * FROM app_submissions WHERE id = ?', String(submissionId)))?.[0];
  if (!cur) throw new SubmissionError(404, '提交记录不存在', 'SUBMISSION_NOT_FOUND');

  // 已提交的不接受降级（迟到响应不得覆盖已核实的新状态）
  if (cur.state === 'submitted' && decision.nextState !== 'submitted') {
    return { state: cur.state, updated: false, skipped: true, reason: '已是 submitted，忽略迟到的待确认结论' };
  }

  /**
   * SQL 层再限一次：已 submitted 的行不接受任何对账写入（含冲突 JobId）。
   * 前面虽然已经读了 cur，但并发下状态可能已变 —— 条件更新才是真正的保护。
   */
  if (decision.nextState === 'submitted') {
    const r = await getDb().run(
      "UPDATE app_submissions SET state='submitted', workload_id=COALESCE(NULLIF(?, ''), workload_id), reconciled_at=? "
      + "WHERE id = ? AND state IN ('submitting','unconfirmed')",
      String(decision.workloadId || ''), now(), String(submissionId),
    );
    return { state: 'submitted', updated: (r?.changes ?? 0) > 0 };
  }
  const r = await getDb().run(
    "UPDATE app_submissions SET state='unconfirmed', reconciled_at=?, error_text=? "
    + "WHERE id = ? AND state IN ('submitting','unconfirmed')",
    now(), String(decision.reason || '').slice(0, 300), String(submissionId),
  );
  return { state: 'unconfirmed', updated: (r?.changes ?? 0) > 0 };
}
