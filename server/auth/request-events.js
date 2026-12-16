/**
 * 审批动作流水（app_request_events）—— 只追加、不改写。
 *
 * app_requests 只保存「当前态」：被驳回/创建失败回滚会把 status 改回 pending，
 * 撤回更是直接删行 —— 这些动作在表里查不到「谁在什么时候做了什么」。
 * 这里统一记动作：submit / approve / reject / expire / withdraw /
 * create_ok / create_fail / rollback。
 *
 * 写入失败不阻断主流程（流水是审计补充，不是审批前置条件）。
 */
import { randomUUID } from 'node:crypto';
import { getDb } from '../db/index.js';

/**
 * 追加一条审批事件。
 * @returns {Promise<{ok:boolean, id?:string}>}
 */
export async function appendRequestEvent({
  requestId, action, actorId = null, actorName = '', at = null,
  note = '', fromStatus = '', toStatus = '', workloadId = null,
  errorCode = '', errorMessage = '', adviceId = null,
  db: dbOverride = null,
} = {}) {
  if (!requestId || !action) return { ok: false };
  // 传 db：在 withTransaction 回调内必须复用同一个事务 db —— 用 getDb() 另起写会等锁（死锁 → 超时）
  const db = dbOverride || getDb();
  if (!db) return { ok: false };
  const ts = at ?? Math.floor(Date.now() / 1000);
  const id = randomUUID();
  try {
    // seq：同一请求内单调递增（同一秒内的 submit → approve 不能靠 UUID 排）
    let seq = 1;
    try {
      const r = await db.get('SELECT COALESCE(MAX(seq), 0) AS m FROM app_request_events WHERE request_id = ?', String(requestId));
      seq = Number(r?.m || 0) + 1;
    } catch { /* 探测失败就用 1 */ }
    await db.run(
      `INSERT INTO app_request_events
        (id, request_id, action, seq, actor_id, actor_name, at, note, from_status, to_status, workload_id, error_code, error_message, advice_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, String(requestId), String(action), seq, actorId ? String(actorId) : null, String(actorName || ''),
      ts, String(note || '').slice(0, 1000), String(fromStatus || ''), String(toStatus || ''),
      workloadId ? String(workloadId) : null, String(errorCode || '').slice(0, 120), String(errorMessage || '').slice(0, 500),
      adviceId ? String(adviceId) : null,
    );
    return { ok: true, id };
  } catch {
    // 流水失败不影响审批主流程
    return { ok: false };
  }
}

/** 某申请的事件时间线（按时间正序） */
export async function listRequestEvents(requestId) {
  const db = getDb();
  if (!db) return [];
  const rows = await db.all(
    'SELECT * FROM app_request_events WHERE request_id = ? ORDER BY seq ASC, at ASC',
    String(requestId),
  );
  return (rows || []).map((r) => ({
    id: r.id,
    requestId: r.request_id,
    action: r.action,
    actorId: r.actor_id || null,
    actorName: r.actor_name || '',
    at: Number(r.at) || 0,
    note: r.note || '',
    fromStatus: r.from_status || '',
    toStatus: r.to_status || '',
    workloadId: r.workload_id || null,
    errorCode: r.error_code || '',
    errorMessage: r.error_message || '',
    adviceId: r.advice_id || null,
  }));
}
