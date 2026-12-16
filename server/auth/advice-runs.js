/**
 * AI 意见快照（E）：app_request_advice_runs 只追加、不覆盖。
 *
 * - id 是每条 run 的 UUID（PK）；request_id 指向申请；seq 为每申请内单调序号
 *   （同一秒多次调用也能稳定取「最新」）。
 * - input_hash 由服务端 canonicalAdviceInput 规范化计算（不接受客户端自报），
 *   审批时与最终快照（含 override）比对。
 * - advice_text 截断到 4000 字符并设置 advice_text_truncated 标志。
 */
import crypto from 'node:crypto';
import { getDb } from '../db/index.js';

export const ADVICE_TEXT_MAX = 4000;

/** 影响 AI 复核结论的输入字段（规范化）—— 服务端计算 hash 的唯一口径 */
export function canonicalAdviceInput(input = {}) {
  const rawHours = input.hours;
  const hours = rawHours == null || rawHours === '' ? null : Number(rawHours);
  return {
    title: String(input.title ?? '').trim(),
    purpose: String(input.purpose ?? '').trim(),
    replicas: Number(input.replicas) || 1,
    gpu: Number(input.gpu) || 0,
    cpu: Number(input.cpu) || 0,
    memory: Number(input.memory) || 0,
    hours: Number.isFinite(hours) ? hours : null,
    outputPath: String(input.outputPath ?? '').trim(),
  };
}

export function adviceInputHash(input) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalAdviceInput(input))).digest('hex');
}

function safeJson(v, fallback) {
  try { return typeof v === 'string' ? JSON.parse(v) : (v ?? fallback); } catch { return fallback; }
}

function toRun(r) {
  return {
    id: r.id,
    requestId: r.request_id,
    seq: Number(r.seq) || 0,
    stage: r.stage || 'review',
    actorId: r.actor_id || null,
    actorName: r.actor_name || '',
    at: Number(r.at) || 0,
    provider: r.provider || '',
    model: r.model || '',
    promptVersion: r.prompt_version || '',
    inputHash: r.input_hash || '',
    specVersion: Number(r.spec_version) || 0,
    verdict: r.verdict || '',
    reason: r.reason || '',
    checks: safeJson(r.checks, []),
    admission: safeJson(r.admission, {}),
    adviceText: r.advice_text || '',
    adviceTextTruncated: Boolean(r.advice_text_truncated),
    modelError: r.model_error || '',
  };
}

export async function appendAdviceRun({
  requestId, stage = 'review', actorId = null, actorName = '', provider = '', model = '',
  promptVersion = '', inputHash = '', specVersion = 0, verdict = '', reason = '',
  checks = [], admission = null, adviceText = '', modelError = '', at = null,
  db: dbOverride = null,
} = {}) {
  if (!requestId) return { ok: false, error: '缺少 requestId' };
  const db = dbOverride || getDb();
  if (!db) return { ok: false, error: '数据库未就绪' };
  const id = crypto.randomUUID();
  const ts = at ?? Math.floor(Date.now() / 1000);
  const text = String(adviceText || '');
  const truncated = text.length > ADVICE_TEXT_MAX;
  try {
    let seq = 1;
    try {
      const r = await db.get(
        'SELECT COALESCE(MAX(seq), 0) AS m FROM app_request_advice_runs WHERE request_id = ?',
        String(requestId),
      );
      seq = Number(r?.m || 0) + 1;
    } catch { /* 探测失败就用 1 */ }
    await db.run(
      `INSERT INTO app_request_advice_runs
        (id, request_id, seq, stage, actor_id, actor_name, at, provider, model, prompt_version,
         input_hash, spec_version, verdict, reason, checks, admission, advice_text, advice_text_truncated, model_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, String(requestId), seq, String(stage || 'review'),
      actorId ? String(actorId) : null, String(actorName || ''), ts,
      String(provider || ''), String(model || ''), String(promptVersion || ''), String(inputHash || ''),
      Number(specVersion) || 0, String(verdict || ''), String(reason || '').slice(0, 2000),
      JSON.stringify(Array.isArray(checks) ? checks : []),
      JSON.stringify(admission && typeof admission === 'object' ? admission : {}),
      text.slice(0, ADVICE_TEXT_MAX), truncated ? 1 : 0, String(modelError || '').slice(0, 1000),
    );
    return { ok: true, id, seq, truncated };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

/** 某申请的 AI 意见快照：按 seq 倒序（最新在前） */
export async function listAdviceRuns(requestId, { limit = 20 } = {}) {
  const db = getDb();
  if (!db) return [];
  const n = Math.min(Math.max(1, Number(limit) || 20), 50);
  const rows = await db.all(
    'SELECT * FROM app_request_advice_runs WHERE request_id = ? ORDER BY seq DESC, at DESC LIMIT ?',
    String(requestId), n,
  );
  return (rows || []).map(toRun);
}

export async function getAdviceRun(id) {
  const db = getDb();
  if (!db || !id) return null;
  const rows = await db.all('SELECT * FROM app_request_advice_runs WHERE id = ?', String(id));
  return rows?.[0] ? toRun(rows[0]) : null;
}

/** 该申请审批事件里最近一次被引用的 adviceId（无则 null） */
export async function referencedAdviceIdOf(requestId) {
  const db = getDb();
  if (!db) return null;
  try {
    const r = await db.get(
      "SELECT advice_id FROM app_request_events WHERE request_id = ? AND advice_id IS NOT NULL AND advice_id <> '' ORDER BY seq DESC LIMIT 1",
      String(requestId),
    );
    return r?.advice_id || null;
  } catch { return null; }
}
