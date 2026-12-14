/**
 * 提交对账：把「结果待确认」的提交记录与 PAI 真实状态对齐。
 *
 * ## 为什么对账不能自动重发
 *
 * PAI 没有幂等键。我们唯一能把「云端某个任务」和「本地这次提交」对上号的依据是
 * **显示名 + 时间窗 + 参数**，三者都只是近似。所以对账的产物只有两种：
 *   · 唯一匹配且 JobId 一致 → 确认为 `submitted`
 *   · 其余所有情况（查不到 / 多条 / 查询失败 / JobId 不符）→ **保持 unconfirmed**
 *
 * 「查不到」尤其不能当成「没创建」—— 列举接口有延迟、分页、以及配额视角的过滤，
 * 查不到只说明这次没查到。把它当失败并重发，就会造出重复任务。
 *
 * ## 与派单的对应
 *
 * 派单要求「超时、进程中断或云端受理后写库失败时先对账；
 * 若 PAI 幂等机制或查询结果不足以排除重复，不自动重发」。
 * 本模块把「不足以排除重复」的判定固化在 `decideReconcile` 里（见 submissions.js）。
 */
import { getDb } from '../db/index.js';

/**
 * 从申请与提交记录推出「云端任务应该长什么样」，用于匹配。
 *
 * 显示名规则必须与创建时一致 —— 我们就是用这个名字找回自己的任务。
 */
export function expectedWorkloadName(request, requestId) {
  const title = String(request?.title || 'job').slice(0, 40);
  return `openlog-${title}-${String(requestId).slice(0, 8)}`;
}

/**
 * 在配额里找出可能属于这次提交的任务。
 *
 * @returns {Promise<{found:'none'|'single'|'multiple'|'error', workloadId?:string, candidates?:Array, error?:string}>}
 */
export async function probeWorkload({ request, requestId, listFn, nowSeconds = Math.floor(Date.now() / 1000) }) {
  const expected = expectedWorkloadName(request, requestId);

  let workloads;
  try {
    workloads = await listFn();
  } catch (err) {
    // 查询本身失败 → 一律当作「无法排除重复」
    return { found: 'error', error: String(err?.message || err).slice(0, 200) };
  }
  if (!Array.isArray(workloads)) return { found: 'error', error: '列举接口返回结构异常' };

  /**
   * 匹配规则：显示名完全相同。
   *
   * 不额外按时间窗过滤，因为「时间窗」在两种情况下会误杀：
   *   · 云端受理时间可能晚于本地 started_at 很久（排队）
   *   · 时钟偏移
   * 名字已经带 requestId 前 8 位，重名概率极低；多重匹配时 conservatively 返回 multiple。
   */
  const hits = workloads.filter((w) => String(w?.name || '') === expected);
  if (hits.length === 0) return { found: 'none', expected };
  if (hits.length > 1) {
    return {
      found: 'multiple',
      expected,
      candidates: hits.map((w) => ({ id: w.id, name: w.name, state: w.state })),
    };
  }
  return { found: 'single', workloadId: String(hits[0].id || ''), expected };
}

/**
 * 对账一个申请：只处理它当前那条活跃提交。
 *
 * @param {object} request 申请行
 * @param {{ listFn: Function }} deps
 * @returns {Promise<{status:string, submission?:object, decision?:object, note?:string}>}
 */
export async function reconcileRequest(request, { listFn } = {}) {
  const { submissionHistory, decideReconcile, applyReconcile } = await import('./submissions.js');
  const history = await submissionHistory(request.id);
  const active = history.find((s) => ['submitting', 'submitted', 'unconfirmed'].includes(s.state));
  if (!active) {
    return { status: 'no-active-submission', note: '这条申请没有未结清的提交，无需对账。' };
  }
  if (active.state === 'submitted') {
    return {
      status: 'already-submitted',
      submission: active,
      note: `已确认提交（JobId=${active.workload_id || '缺失'}），无需对账。`,
    };
  }

  const probe = await probeWorkload({ request, requestId: request.id, listFn });
  const decision = decideReconcile({
    ...probe,
    /**
     * 本地期望的 JobId：只有「云端受理过但本地写库失败」才可能有。
     * 这里传 active.workload_id —— 空串表示本地没有记录，
     * `decideReconcile` 对「expected 为空」不会做不符判定，交给 found 决定。
     */
    expectedWorkloadId: active.workload_id || '',
  });

  const applied = await applyReconcile(active.id, decision);
  return { status: applied.state, submission: { ...active, state: applied.state }, decision, probe };
}

/**
 * 找出所有「未结清」的申请，供批量对账用。
 *
 * 只返回 `approved` 且存在活跃提交的申请 —— 这些正是被 24h 清理刻意跳过的那些，
 * 需要人（或定时任务）来收尾。
 */
export async function listPendingReconcile() {
  return getDb().all(
    'SELECT r.* FROM app_requests r WHERE r.status = ?'
    + " AND EXISTS(SELECT 1 FROM app_submissions s WHERE s.request_id = r.id"
    + "            AND s.state IN ('submitting','unconfirmed'))"
    + ' ORDER BY r.reviewed_at ASC',
    'approved',
  );
}
