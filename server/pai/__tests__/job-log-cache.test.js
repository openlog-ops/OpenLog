import { describe, it, expect, vi } from 'vitest';
import { createJobLogCache } from '../job-log-cache.js';

const okRes = (logs) => ({ ok: true, body: { Logs: logs || ['PERF {}'] }, code: null, error: null });

describe('T7 job-log-cache（/mfu 日志短 TTL 缓存）', () => {
  it('重复调用只打一次上游；命中标 cached/cachedAt/cacheAgeMs', async () => {
    let t = 1000;
    const fetcher = vi.fn(async () => okRes());
    const cache = createJobLogCache({ ttlMs: 60_000, now: () => t });
    const r1 = await cache.fetch('job1|pod1|2000', fetcher);
    expect(r1.ok).toBe(true);
    expect(r1.cached).toBe(false);
    expect(r1.cachedAt).toBeTruthy();
    t += 5000;
    const r2 = await cache.fetch('job1|pod1|2000', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(r2.ok).toBe(true);
    expect(r2.cached).toBe(true);
    expect(r2.cachedAt).toBe(r1.cachedAt);
    expect(r2.cacheAgeMs).toBe(5000);
    expect(r2.body).toEqual(r1.body);
  });

  it('TTL 过期后再次打上游；新 cachedAt；TTL=0 不缓存', async () => {
    let t = 0;
    const fetcher = vi.fn(async () => okRes());
    const cache = createJobLogCache({ ttlMs: 1000, now: () => t });
    await cache.fetch('k', fetcher);
    t = 999;
    await cache.fetch('k', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    t = 1000;
    const r3 = await cache.fetch('k', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(r3.cached).toBe(false);

    const fetcher0 = vi.fn(async () => okRes());
    const cache0 = createJobLogCache({ ttlMs: 0, now: () => 0 });
    await cache0.fetch('k', fetcher0);
    await cache0.fetch('k', fetcher0);
    expect(fetcher0).toHaveBeenCalledTimes(2); // TTL=0 关闭成功缓存
  });

  it('普通失败不缓存为成功：下一次立即重新打上游；成功后缓存', async () => {
    let t = 0;
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ ok: false, code: 'SOME_ERROR', error: 'upstream failed' })
      .mockResolvedValueOnce(okRes());
    const cache = createJobLogCache({ ttlMs: 60_000, rateLimitBackoffMs: 5000, now: () => t });
    const r1 = await cache.fetch('k', fetcher);
    expect(r1.ok).toBe(false);
    expect(r1.cached).toBe(false);
    expect(r1.backoff).toBe(false);
    t += 10;
    const r2 = await cache.fetch('k', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2); // 失败没被当成功缓存
    expect(r2.ok).toBe(true);
    expect(r2.cached).toBe(false);
    t += 10;
    const r3 = await cache.fetch('k', fetcher);
    expect(r3.cached).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('fetcher 抛错 → 返回明确错误、不缓存；下次重试', async () => {
    const fetcher = vi.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(okRes());
    const cache = createJobLogCache({ ttlMs: 60_000 });
    const r1 = await cache.fetch('k', fetcher);
    expect(r1.ok).toBe(false);
    expect(r1.code).toBe('JOB_LOG_FETCH_ERROR');
    expect(r1.error).toContain('boom');
    const r2 = await cache.fetch('k', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(r2.ok).toBe(true);
  });

  it('并发合并：同 key 3 个并发调用只打一次上游，等待者 coalesced=true', async () => {
    let resolve;
    const fetcher = vi.fn(() => new Promise((r) => { resolve = r; }));
    const cache = createJobLogCache({ ttlMs: 60_000 });
    const p1 = cache.fetch('k', fetcher);
    const p2 = cache.fetch('k', fetcher);
    const p3 = cache.fetch('k', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    resolve(okRes());
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(r1.ok).toBe(true);
    expect(r1.coalesced).toBe(false);
    expect(r2.coalesced).toBe(true);
    expect(r3.coalesced).toBe(true);
    // 完成后再调用 → 命中缓存，不再打上游
    const r4 = await cache.fetch('k', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(r4.cached).toBe(true);
  });

  it('限流失败退避：退避窗口内不重复打上游并返回明确错误（backoff/retryAfterMs）；窗口后重试', async () => {
    let t = 0;
    const limited = { ok: false, code: 'ExceedQuota', error: 'Too many queued queries' };
    const fetcher = vi.fn()
      .mockResolvedValueOnce(limited)
      .mockResolvedValueOnce(okRes());
    const cache = createJobLogCache({ ttlMs: 60_000, rateLimitBackoffMs: 5000, now: () => t });
    const r1 = await cache.fetch('k', fetcher);
    expect(r1.ok).toBe(false);
    expect(r1.backoff).toBe(false);
    expect(r1.code).toBe('ExceedQuota');
    t += 1000;
    const r2 = await cache.fetch('k', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1); // 退避中不重复打上游
    expect(r2.ok).toBe(false);
    expect(r2.backoff).toBe(true);
    expect(r2.code).toBe('ExceedQuota');
    expect(r2.retryAfterMs).toBe(4000);
    expect(r2.cached).toBe(false);
    t += 4000;
    const r3 = await cache.fetch('k', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(r3.ok).toBe(true);
  });

  it('成功缓存上限：超过 maxEntries 清理最旧', async () => {
    let t = 0;
    const fetcher = vi.fn(async () => okRes());
    const cache = createJobLogCache({ ttlMs: 60_000, maxEntries: 2, now: () => t });
    await cache.fetch('a', fetcher); t += 1;
    await cache.fetch('b', fetcher); t += 1;
    await cache.fetch('c', fetcher); t += 1;
    expect(cache.size()).toBe(2);
    await cache.fetch('a', fetcher); // a 被清理 → 重新上游
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
});

describe('T7 退避覆盖：429 / timeout 同样进入限流退避窗口', () => {
  it.each([
    ['429', { ok: false, code: 'TooManyRequests', error: 'HTTP 429 Too Many Requests' }],
    ['timeout', { ok: false, code: 'Timeout', error: '请求超时（10000ms）' }],
  ])('%s 失败后窗口内不重复打上游并返 backoff/retryAfterMs', async (_name, failure) => {
    let t = 0;
    const fetcher = vi.fn().mockResolvedValueOnce(failure).mockResolvedValueOnce(okRes());
    const cache = createJobLogCache({ ttlMs: 60_000, rateLimitBackoffMs: 5000, now: () => t });
    const r1 = await cache.fetch('k-' + _name, fetcher);
    expect(r1.ok).toBe(false);
    t = 2000;
    const r2 = await cache.fetch('k-' + _name, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(r2.backoff).toBe(true);
    expect(r2.retryAfterMs).toBe(3000);
    t = 5000;
    const r3 = await cache.fetch('k-' + _name, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(r3.ok).toBe(true);
  });
});
