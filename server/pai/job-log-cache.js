/**
 * /mfu 需要的 PAI 作业日志短 TTL 缓存（只为缓解 /mfu 的 getPodLogs 频控）。
 *
 * - 成功结果缓存 ttlMs（默认 60s；OPENLOG_PAI_JOB_LOG_CACHE_TTL_MS 可配，0 = 不缓存成功结果）
 * - 同 key 并发单飞：同一 key 同时只打一次上游，其余调用等待并共享结果（coalesced=true）
 * - 失败不缓存为成功；限流类失败（ExceedQuota/Too many queued queries/请求超时/429 等）
 *   给一个短的退避哨兵（默认 5s；OPENLOG_PAI_JOB_LOG_RATE_LIMIT_BACKOFF_MS），
 *   退避期内直接返回明确错误（backoff=true, retryAfterMs），避免反复打满上游；
 *   普通失败不做成功缓存、立即重试也会重新打上游。
 * - 返回体保留原有 getPodLogs 结果，额外标记 cached/cachedAt/cacheAgeMs/coalesced/backoff，便于辨别
 * - 只用于 /api/cloud/aliyun/jobs/:id/mfu；不改变既有日志查看器 /api/cloud/aliyun/jobs/:id/logs
 */
export const DEFAULT_JOB_LOG_CACHE_TTL_MS = 60_000;
export const DEFAULT_JOB_LOG_RATE_LIMIT_BACKOFF_MS = 5000;
export const DEFAULT_JOB_LOG_CACHE_MAX_ENTRIES = 500;

export function createJobLogCache({
  ttlMs = DEFAULT_JOB_LOG_CACHE_TTL_MS,
  rateLimitBackoffMs = DEFAULT_JOB_LOG_RATE_LIMIT_BACKOFF_MS,
  maxEntries = DEFAULT_JOB_LOG_CACHE_MAX_ENTRIES,
  now = () => Date.now(),
  isRateLimit = null,
} = {}) {
  const successes = new Map(); // key -> { value, at, expiresAt }
  const rateLimits = new Map(); // key -> { result, at, expiresAt }
  const inflight = new Map(); // key -> Promise
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 0 ? Number(ttlMs) : DEFAULT_JOB_LOG_CACHE_TTL_MS;
  const backoff = Number.isFinite(Number(rateLimitBackoffMs)) && Number(rateLimitBackoffMs) >= 0 ? Number(rateLimitBackoffMs) : DEFAULT_JOB_LOG_RATE_LIMIT_BACKOFF_MS;
  const max = Number.isFinite(Number(maxEntries)) ? Math.max(1, Math.floor(Number(maxEntries))) : DEFAULT_JOB_LOG_CACHE_MAX_ENTRIES;

  const iso = (ms) => new Date(ms).toISOString();
  const defaultRateLimit = (r) => /(?:ExceedQuota|Too many queued queries|TooManyRequests|rate.?limit|throttl|请求超时|timeout|429)/i
    .test(`${r?.code || ''} ${r?.error || ''}`);

  function trimSuccess() {
    if (successes.size <= max) return;
    const sorted = [...successes.entries()].sort((a, b) => a[1].at - b[1].at);
    const remove = successes.size - max;
    for (let i = 0; i < remove; i++) successes.delete(sorted[i][0]);
  }

  /**
   * @param {string} key 缓存键（调用方用 jobId|podId|line 等）
   * @param {() => Promise<any>} fetcher 上游日志读取（如 getPodLogs）
   */
  async function fetchJobLog(key, fetcher) {
    const k = String(key || '');
    if (!k) {
      const direct = await fetcher();
      return { ...direct, cached: false, coalesced: false, backoff: false };
    }
    const t = now();
    const hit = successes.get(k);
    if (hit && ttl > 0 && t < hit.expiresAt) {
      return { ...hit.value, cached: true, cachedAt: iso(hit.at), cacheAgeMs: Math.max(0, t - hit.at) };
    }
    if (hit && t >= hit.expiresAt) successes.delete(k);

    const limited = rateLimits.get(k);
    if (limited) {
      if (t < limited.expiresAt) {
        return { ...limited.result, cached: false, coalesced: false, backoff: true, retryAfterMs: Math.max(0, limited.expiresAt - t) };
      }
      rateLimits.delete(k);
    }

    const existing = inflight.get(k);
    if (existing) {
      const shared = await existing;
      return { ...shared, cached: false, coalesced: true };
    }

    const p = (async () => {
      let res;
      try {
        res = await fetcher();
      } catch (e) {
        res = { ok: false, code: 'JOB_LOG_FETCH_ERROR', error: String(e?.message || e) };
      }
      const at = now();
      if (res && res.ok) {
        if (ttl > 0) {
          successes.set(k, { value: res, at, expiresAt: at + ttl });
          trimSuccess();
        }
        return { ...res, cached: false, coalesced: false, cachedAt: iso(at), cacheAgeMs: 0, fetchedAt: iso(at), backoff: false };
      }
      const failed = res || { ok: false, code: 'JOB_LOG_FETCH_ERROR', error: '未知日志读取错误' };
      const rate = typeof isRateLimit === 'function' ? Boolean(isRateLimit(failed)) : defaultRateLimit(failed);
      if (rate && backoff > 0) rateLimits.set(k, { result: failed, at, expiresAt: at + backoff });
      return { ...failed, cached: false, coalesced: false, backoff: false };
    })();
    inflight.set(k, p);
    try {
      return await p;
    } finally {
      inflight.delete(k);
    }
  }

  return {
    fetch: fetchJobLog,
    clear() { successes.clear(); rateLimits.clear(); inflight.clear(); },
    size() { return successes.size; },
  };
}
