/**
 * DLC 训练 MFU 列表状态轻量缓存（进程内，不落库）。
 *
 * 为什么需要：/workloads 与 /recent-jobs 列表不能逐行拉日志/调 /mfu（PAI 频控、延迟），
 * 所以列表只读这个缓存；没有缓存 → null（前端显示「看详情」，不猜）。
 *
 * 写入方：
 *   - GET /api/cloud/aliyun/jobs/:id/mfu（现算后写入）
 *   - dlc-mfu-collector（采集评估后写入）
 *
 * 状态：
 *   'has'     → available && mfu != null && !mfuReferenceOnly（真实 MFU/FLOPs 口径 MFU）
 *   'multi'   → MULTI_STAGE（多阶段，不合成单一 MFU，看详情）
 *   'missing' → 其余（缺字段/缺峰值/无 PERF/LoRA 6P 仅参考等）
 *   null      → 无缓存（列表不显示状态，改显示「看详情」）
 */
export const MFU_STATUS_CACHE_MAX = 5000;

const cache = new Map(); // jobId -> { status: 'has'|'missing'|'multi', at: number }

export function classifyMfuStatus(ev) {
  if (!ev) return 'missing';
  if (ev.code === 'MULTI_STAGE' || (Array.isArray(ev.stages) && ev.stages.length > 1)) return 'multi';
  if (ev.available && ev.mfu != null && !ev.mfuReferenceOnly) return 'has';
  return 'missing';
}

export function recordMfuStatus(jobId, ev, at = Date.now()) {
  const id = String(jobId || '').trim();
  if (!id) return null;
  const status = classifyMfuStatus(ev);
  // 简单容量上限：超限删最早插入项，避免长时间进程内存无限增长
  if (!cache.has(id) && cache.size >= MFU_STATUS_CACHE_MAX) {
    const first = cache.keys().next();
    if (!first.done) cache.delete(first.value);
  }
  cache.set(id, { status, at });
  return status;
}

export function getMfuStatus(jobId) {
  const id = String(jobId || '').trim();
  if (!id) return null;
  const v = cache.get(id);
  return v ? v.status : null;
}

/** 测试用：清空缓存 */
export function _clearMfuStatusCache() {
  cache.clear();
}
