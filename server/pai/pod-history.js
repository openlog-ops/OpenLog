/**
 * 实例的 pod 历史映射（批 3）。
 *
 * ## 为什么单独一张表
 *
 * TSDB 的标签是**序列级**的，不是点级的。把 pod 写进 `pai_dsw_gpu_utilization` 的标签，
 * 30 天 8 个 pod 会把一个实例裂成 8 条序列，趋势就少一半。但管理员会问「历史 pod 呢」——
 * 所以另存这张轻量表（每个 pod 一行，min/max 时间戳只增不减）。
 *
 * ## 数据来源
 *
 * - 回填脚本：从**点上的 pod 字段**按 (instanceId, pod) 聚合 min/max ts
 * - 实时采集器：每次 GetInstance 拿当前 PodName 做一次 upsert（first=last=now）
 *
 * 表由 `db/index.js` 建（主键 (instance_id, pod_name)）；SQLite / PostgreSQL 同 SQL。
 */
import { getDb } from '../db/index.js';

function normEntry(e) {
  const instanceId = String(e?.instanceId || e?.instance_id || '');
  const podName = String(e?.podName || e?.pod_name || e?.pod || '');
  const first = Number(e?.firstMs ?? e?.tsMs ?? e?.ts ?? 0);
  const last = Number(e?.lastMs ?? e?.tsMs ?? e?.ts ?? 0);
  if (!instanceId || !podName || !Number.isFinite(first) || !Number.isFinite(last)) return null;
  return { instanceId, podName, firstMs: Math.min(first, last), lastMs: Math.max(first, last) };
}

/**
 * 写入/合并 pod 历史（每个 pod 一行，min/max 只增不减）。
 * 用 SELECT + INSERT/UPDATE 而不是 ON CONFLICT —— 避免 LEAST/GREATEST（SQLite 无）的方言差异。
 * @returns {Promise<{ok:boolean, written?:number, error?:string}>}
 */
export async function recordInstancePods(entries) {
  const db = getDb();
  if (!db) return { ok: false, error: 'db 未就绪' };
  const list = (Array.isArray(entries) ? entries : []).map(normEntry).filter(Boolean);
  if (list.length === 0) return { ok: true, written: 0 };
  const nowSec = Math.floor(Date.now() / 1000);
  let written = 0;
  for (const e of list) {
    const row = await db.get(
      'SELECT first_seen_ms, last_seen_ms FROM pai_instance_pods WHERE instance_id = ? AND pod_name = ?',
      e.instanceId, e.podName,
    );
    if (!row) {
      await db.run(
        `INSERT INTO pai_instance_pods (instance_id, pod_name, first_seen_ms, last_seen_ms, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        e.instanceId, e.podName, e.firstMs, e.lastMs, nowSec,
      );
    } else {
      const firstMs = Math.min(Number(row.first_seen_ms), e.firstMs);
      const lastMs = Math.max(Number(row.last_seen_ms), e.lastMs);
      await db.run(
        `UPDATE pai_instance_pods SET first_seen_ms = ?, last_seen_ms = ?, updated_at = ?
         WHERE instance_id = ? AND pod_name = ?`,
        firstMs, lastMs, nowSec, e.instanceId, e.podName,
      );
    }
    written += 1;
  }
  return { ok: true, written };
}

/** 从 DSW GetMetrics 的原始点里抽 pod 历史（点上有 pod 字段） */
export function podsFromDswPoints(instanceId, datapoints) {
  let arr = datapoints;
  if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch { arr = []; } }
  if (!Array.isArray(arr)) return [];
  const byPod = new Map();
  for (const p of arr) {
    const pod = String(p?.pod || '');
    const ts = Number(p?.timestamp ?? p?.ts) || 0;
    if (!pod || !ts) continue;
    const cur = byPod.get(pod);
    if (!cur) byPod.set(pod, { firstMs: ts, lastMs: ts });
    else { cur.firstMs = Math.min(cur.firstMs, ts); cur.lastMs = Math.max(cur.lastMs, ts); }
  }
  return [...byPod.entries()].map(([podName, r]) => ({
    instanceId: String(instanceId), podName, firstMs: r.firstMs, lastMs: r.lastMs,
  }));
}

/** 查某实例的 pod 历史（按首次出现升序） */
export async function listInstancePods(instanceId) {
  const db = getDb();
  if (!db) return { ok: false, pods: [], error: 'db 未就绪' };
  const id = String(instanceId || '');
  if (!id) return { ok: true, pods: [] };
  const rows = await db.all(
    `SELECT pod_name, first_seen_ms, last_seen_ms FROM pai_instance_pods
     WHERE instance_id = ? ORDER BY first_seen_ms ASC`,
    id,
  );
  return {
    ok: true,
    pods: (rows || []).map((r) => ({
      pod: r.pod_name, firstSeenMs: Number(r.first_seen_ms), lastSeenMs: Number(r.last_seen_ms),
    })),
  };
}
