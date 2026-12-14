/**
 * 日报留痕：PAI 日报 / DSW 日报落库 + 查询（C 批）。
 *
 * ## 为什么需要
 *
 * 每天 9:00 的 PAI 日报 / DSW 日报此前只写日志或发 webhook —— 页面上查不到历史。
 * 这里落库，让「云服务」页能看到历史列表并点开看 markdown。
 *
 * ## 同日同 kind：**覆盖**（unique (kind, day) + upsert）
 *
 * 每天 9:00 定时与手动「生成日报」可能都跑一次，内容几乎相同；
 * 保留两份只会让历史列表出现重复项。所以 (kind, day) 唯一，后写的覆盖先写的。
 *
 * ## 方言
 *
 * 表由 `db/index.js` 的建表语句创建（`${d.key}` / `${d.text}` / `${d.epoch}`，三方言通用）。
 * 本模块只做读写；upsert 用 `ON CONFLICT(kind,day) DO UPDATE`（SQLite/PG）与
 * `ON DUPLICATE KEY UPDATE`（MySQL）。
 */
import { getDb, getDbType } from '../db/index.js';

/** 北京时间 YYYY-MM-DD（与 usage-daily 的 beijingDayKey 同口径） */
export function todayBeijing(ms = Date.now()) {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

const KINDS = ['pai', 'dsw'];

function normKind(kind) {
  const k = String(kind || '').toLowerCase();
  return KINDS.includes(k) ? k : null;
}

/**
 * 写入（覆盖同日同 kind）。
 * @returns {Promise<{ok:boolean, id?:string, day?:string, kind?:string, error?:string}>}
 */
export async function saveDailyReport({ kind, day, title = '', markdown = '' } = {}) {
  const k = normKind(kind);
  if (!k) return { ok: false, error: `kind 只能是 ${KINDS.join(' / ')}` };
  const d = String(day || todayBeijing()).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return { ok: false, error: 'day 需为 YYYY-MM-DD' };

  const db = getDb();
  if (!db) return { ok: false, error: 'db 未就绪' };
  const type = getDbType();
  const nowSec = Math.floor(Date.now() / 1000);
  const id = `rpt-${k}-${d}`;

  if (type === 'mysql') {
    await db.run(
      `INSERT INTO pai_daily_reports (id, kind, day, title, markdown, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE title = VALUES(title), markdown = VALUES(markdown), updated_at = VALUES(updated_at)`,
      id, k, d, String(title || ''), String(markdown || ''), nowSec, nowSec,
    );
  } else {
    // SQLite / PostgreSQL
    await db.run(
      `INSERT INTO pai_daily_reports (id, kind, day, title, markdown, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (kind, day) DO UPDATE SET
         title = excluded.title, markdown = excluded.markdown, updated_at = excluded.updated_at`,
      id, k, d, String(title || ''), String(markdown || ''), nowSec, nowSec,
    );
  }
  return { ok: true, id, kind: k, day: d };
}

/**
 * 列表（按 day 倒序；可按 kind 过滤；分页）。
 * @returns {Promise<{ok:boolean, items:Array, total:number, error?:string}>}
 */
export async function listDailyReports({ kind, limit = 20, offset = 0 } = {}) {
  const db = getDb();
  if (!db) return { ok: false, items: [], total: 0, error: 'db 未就绪' };
  const k = kind ? normKind(kind) : null;
  if (kind && !k) return { ok: false, items: [], total: 0, error: `kind 只能是 ${KINDS.join(' / ')}` };
  const lim = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
  const off = Math.max(0, Math.floor(Number(offset) || 0));

  const where = k ? 'WHERE kind = ?' : '';
  const params = k ? [k] : [];
  const cnt = await db.get(`SELECT COUNT(*) AS n FROM pai_daily_reports ${where}`, ...params);
  const rows = await db.all(
    `SELECT id, kind, day, title, markdown, created_at, updated_at
     FROM pai_daily_reports ${where}
     ORDER BY day DESC, updated_at DESC
     LIMIT ? OFFSET ?`,
    ...params, lim, off,
  );
  return {
    ok: true,
    total: Number(cnt?.n || 0),
    items: (rows || []).map((r) => ({
      id: r.id, kind: r.kind, day: r.day, title: r.title || '',
      markdown: r.markdown || '', created_at: Number(r.created_at) || 0,
      updated_at: Number(r.updated_at) || 0,
    })),
  };
}

/** 单篇：按 id 或 (kind, day) 取 */
export async function getDailyReport({ id, kind, day } = {}) {
  const db = getDb();
  if (!db) return { ok: false, error: 'db 未就绪' };
  let row = null;
  if (id) {
    row = await db.get('SELECT id, kind, day, title, markdown, created_at, updated_at FROM pai_daily_reports WHERE id = ?', String(id));
  } else if (kind && day) {
    const k = normKind(kind);
    if (!k) return { ok: false, error: `kind 只能是 ${KINDS.join(' / ')}` };
    row = await db.get(
      'SELECT id, kind, day, title, markdown, created_at, updated_at FROM pai_daily_reports WHERE kind = ? AND day = ?',
      k, String(day).slice(0, 10),
    );
  } else {
    return { ok: false, error: '需要 id 或 (kind, day)' };
  }
  if (!row) return { ok: false, error: '未找到该日报', code: 'NOT_FOUND' };
  return {
    ok: true,
    report: {
      id: row.id, kind: row.kind, day: row.day, title: row.title || '',
      markdown: row.markdown || '', created_at: Number(row.created_at) || 0,
      updated_at: Number(row.updated_at) || 0,
    },
  };
}

export const REPORT_KINDS = Object.freeze(KINDS);
