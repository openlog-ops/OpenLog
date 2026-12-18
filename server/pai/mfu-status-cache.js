/**
 * DLC 训练 MFU 列表状态缓存（进程内 + 可注入 KV 持久化）。
 *
 * 为什么需要：/workloads 与 /recent-jobs 列表不能逐行拉日志/调 /mfu（PAI 频控、延迟），
 * 所以列表只读这个缓存；没有缓存 → null（前端显示「看详情」，不猜）。
 *
 * 写入方：
 *   - GET /api/cloud/aliyun/jobs/:id/mfu（现算后写入）
 *   - dlc-mfu-collector（采集评估后写入）
 * 读：
 *   - /api/cloud/aliyun/workloads、/api/cloud/aliyun/recent-jobs（先 loadMfuStatuses 刷新持久层）
 *
 * 状态（classify 规则不变）：
 *   'has'     → available && mfu != null && !mfuReferenceOnly
 *   'multi'   → MULTI_STAGE（多阶段，不合成单一 MFU）
 *   'missing' → 其余
 *   null      → 无缓存（列表显示「看详情」）
 *
 * 持久化：通过 configureMfuStatusPersistence({read, write, logger}) 注入 KV 适配器（生产在 server/index.js 装配）；
 * 单 key（MFU_STATUS_KV_KEY）整张快照，上限 MFU_STATUS_CACHE_MAX（按 at 最旧清理）。
 * 写入异步、debounce、失败不抛出（不影响 /mfu 主流程）；读取失败返回无缓存/old 状态，不阻断列表。
 */
export const MFU_STATUS_CACHE_MAX = 5000;
export const MFU_STATUS_KV_KEY = 'pai_mfu_status_v1';

const cache = new Map(); // jobId -> { status: 'has'|'missing'|'multi', at: number }
const VALID = new Set(['has', 'missing', 'multi']);

let persistAdapter = null; // { read(key)=>Promise<value>, write(key,value)=>Promise, logger? }
let lastLoadedAt = 0;
let dirty = false;
let flushTimer = null;
let writeChain = Promise.resolve();

export function classifyMfuStatus(ev) {
  if (!ev) return 'missing';
  if (ev.code === 'MULTI_STAGE' || (Array.isArray(ev.stages) && ev.stages.length > 1)) return 'multi';
  if (ev.available && ev.mfu != null && !ev.mfuReferenceOnly) return 'has';
  return 'missing';
}

/**
 * 构造生产/测试用的持久化适配器：write 的异常必须向上传播（不吞错），
 * 这样 flushMfuStatusPersistence 才能保留 dirty 并在下次重试。
 */
export function createMfuStatusPersistenceAdapter({ read, write, logger } = {}) {
  if (typeof read !== 'function' || typeof write !== 'function') return null;
  return {
    read: (key) => read(key),
    write: (key, value) => Promise.resolve().then(() => write(key, value)),
    ...(typeof logger === 'function' ? { logger } : {}),
  };
}

export function configureMfuStatusPersistence(adapter) {
  persistAdapter = adapter && typeof adapter === 'object' ? adapter : null;
  lastLoadedAt = 0;
}

function trimCache() {
  if (cache.size <= MFU_STATUS_CACHE_MAX) return;
  const sorted = [...cache.entries()].sort((a, b) => a[1].at - b[1].at);
  const removeCount = cache.size - MFU_STATUS_CACHE_MAX;
  for (let i = 0; i < removeCount; i++) cache.delete(sorted[i][0]);
}

function normalizeEntries(raw) {
  const out = new Map();
  let obj = raw;
  if (typeof obj === 'string') { try { obj = JSON.parse(obj); } catch { obj = null; } }
  if (!obj || typeof obj !== 'object') return out;
  for (const [id, v] of Object.entries(obj)) {
    if (!id || !v || typeof v !== 'object') continue;
    const status = String(v.status || '');
    const at = Number(v.at);
    if (!VALID.has(status) || !Number.isFinite(at)) continue;
    const entry = { status, at };
    if (v.mfuRef != null && Number.isFinite(Number(v.mfuRef))) entry.mfuRef = Number(v.mfuRef);
    const prev = out.get(id);
    if (!prev || at > prev.at) out.set(id, entry);
  }
  return out;
}

function schedulePersist() {
  if (!persistAdapter) return;
  dirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushMfuStatusPersistence();
  }, 300);
  if (typeof flushTimer.unref === 'function') flushTimer.unref();
}

export function recordMfuStatus(jobId, ev, at = Date.now()) {
  const id = String(jobId || '').trim();
  if (!id) return null;
  const status = classifyMfuStatus(ev);
  const entry = { status, at };
  // LoRA 无 flops：列表 MFU 列仍显示「缺 X」，但旁注/hover 展示全参等效参考值（非实际 MFU）
  if (ev?.mfuReferenceOnly && ev?.mfu != null && Number.isFinite(Number(ev.mfu))) entry.mfuRef = Number(ev.mfu);
  cache.set(id, entry);
  trimCache();
  schedulePersist();
  return status;
}

/** 列表展示用：状态 + 可选的 LoRA 全参等效参考值（mfuRef）。 */
export function getMfuStatusInfo(jobId) {
  const id = String(jobId || '').trim();
  if (!id) return null;
  const v = cache.get(id);
  return v ? { status: v.status, mfuRef: v.mfuRef ?? null } : null;
}

export function getMfuStatus(jobId) {
  return getMfuStatusInfo(jobId)?.status ?? null;
}

/**
 * 从持久层刷新（多实例/重启恢复）：合并持久条目（at 更新的覆盖本地旧值），并清理上限。
 * 失败只记录/返回失败，不抛错；maxAgeMs 内不重复读（默认 5s，避免列表高频打 DB）。
 */
export async function loadMfuStatuses({ maxAgeMs = 5000, force = false } = {}) {
  if (!persistAdapter || typeof persistAdapter.read !== 'function') return { ok: true, skipped: true, loaded: 0 };
  const now = Date.now();
  if (!force && now - lastLoadedAt < maxAgeMs) return { ok: true, cached: true, loaded: 0 };
  lastLoadedAt = now;
  try {
    const raw = await persistAdapter.read(MFU_STATUS_KV_KEY);
    const entries = normalizeEntries(raw);
    let loaded = 0;
    for (const [id, v] of entries) {
      const cur = cache.get(id);
      if (!cur || v.at > cur.at) { cache.set(id, v); loaded++; }
    }
    trimCache();
    return { ok: true, loaded };
  } catch (e) {
    lastLoadedAt = 0; // 失败下次重试
    return { ok: false, loaded: 0, error: String(e?.message || e) };
  }
}

/** 立即落库（debounce 定时器也会调用；测试/退出可显式 await）。失败不抛，保留 dirty 供下次重试。 */
export async function flushMfuStatusPersistence() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  const run = async () => {
    if (!persistAdapter || typeof persistAdapter.write !== 'function') return { ok: true, skipped: true };
    if (!dirty) return { ok: true, skipped: true };
    dirty = false;
    // 写入前合并持久层最新条目（若适配器可读），降低多实例互相覆盖丢状态的概率
    if (typeof persistAdapter.read === 'function') {
      try {
        const remote = normalizeEntries(await persistAdapter.read(MFU_STATUS_KV_KEY));
        for (const [id, v] of remote) {
          const cur = cache.get(id);
          if (!cur || v.at > cur.at) cache.set(id, v);
        }
        trimCache();
      } catch { /* 读取失败不阻塞写入本地快照 */ }
    }
    const sorted = [...cache.entries()].sort((a, b) => a[1].at - b[1].at).slice(-MFU_STATUS_CACHE_MAX);
    const snapshot = Object.fromEntries(sorted);
    try {
      await persistAdapter.write(MFU_STATUS_KV_KEY, snapshot);
      return { ok: true, count: sorted.length };
    } catch (e) {
      dirty = true;
      try { persistAdapter.logger?.('写入失败：' + String(e?.message || e)); } catch { /* ignore */ }
      return { ok: false, error: String(e?.message || e) };
    }
  };
  writeChain = writeChain.then(run, run);
  return writeChain;
}

/** 测试用：清空内存缓存并取消待写定时器（不解除持久化适配器）。 */
export function _clearMfuStatusCache() {
  cache.clear();
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  dirty = false;
  lastLoadedAt = 0;
  writeChain = Promise.resolve();
}
