import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  classifyMfuStatus, recordMfuStatus, getMfuStatus, _clearMfuStatusCache,
  configureMfuStatusPersistence, createMfuStatusPersistenceAdapter, loadMfuStatuses, flushMfuStatusPersistence,
  getMfuStatusInfo, MFU_STATUS_KV_KEY, MFU_STATUS_CACHE_MAX,
} from '../mfu-status-cache.js';

describe('mfu-status-cache（列表状态轻量缓存）', () => {
  beforeEach(() => { configureMfuStatusPersistence(null); _clearMfuStatusCache(); });

  it('classifyMfuStatus：has = available 且非参考；multi = MULTI_STAGE；其余 missing；无缓存返回 null', () => {
    expect(classifyMfuStatus({ available: true, mfu: 3.37, mfuReferenceOnly: false })).toBe('has');
    expect(classifyMfuStatus({ available: true, mfu: 2, mfuReferenceOnly: true })).toBe('missing'); // LoRA 6P 仅参考不算有 MFU
    expect(classifyMfuStatus({ available: false, code: 'MISSING_PEAK' })).toBe('missing');
    expect(classifyMfuStatus({ available: false, code: 'NO_PERF_LINES' })).toBe('missing');
    expect(classifyMfuStatus({ available: false, code: 'MULTI_STAGE', stages: [{}, {}] })).toBe('multi');
    expect(classifyMfuStatus({ available: false, stages: [{}, {}] })).toBe('multi');
    expect(classifyMfuStatus(null)).toBe('missing');
    expect(getMfuStatus('never-seen')).toBeNull();
  });

  it('record/get 写入与覆盖；_clear 清空', () => {
    expect(recordMfuStatus('dlc-a', { available: true, mfu: 3, mfuReferenceOnly: false })).toBe('has');
    expect(getMfuStatus('dlc-a')).toBe('has');
    expect(recordMfuStatus('dlc-a', { available: false, code: 'MISSING_PEAK' })).toBe('missing');
    expect(getMfuStatus('dlc-a')).toBe('missing');
    recordMfuStatus('dlc-m', { available: false, code: 'MULTI_STAGE' });
    expect(getMfuStatus('dlc-m')).toBe('multi');
    _clearMfuStatusCache();
    expect(getMfuStatus('dlc-a')).toBeNull();
  });
});

describe('T6 mfu-status-cache 持久化/多副本', () => {
  let mem;
  let adapter;
  beforeEach(() => {
    mem = {};
    _clearMfuStatusCache();
    adapter = {
      read: vi.fn(async (key) => (Object.prototype.hasOwnProperty.call(mem, key) ? JSON.parse(JSON.stringify(mem[key])) : null)),
      write: vi.fn(async (key, value) => { mem[key] = JSON.parse(JSON.stringify(value)); }),
      logger: vi.fn(),
    };
    configureMfuStatusPersistence(adapter);
  });
  afterEach(() => {
    configureMfuStatusPersistence(null);
    _clearMfuStatusCache();
  });

  it('重启恢复：has/missing/multi 落 KV → 清空内存模拟重启 → load force 恢复', async () => {
    recordMfuStatus('dlc-h', { available: true, mfu: 3.37, mfuReferenceOnly: false }, 100);
    recordMfuStatus('dlc-m', { available: false, code: 'MISSING_PEAK' }, 200);
    recordMfuStatus('dlc-x', { available: false, code: 'MULTI_STAGE', stages: [{}, {}] }, 300);
    const f = await flushMfuStatusPersistence();
    expect(f.ok).toBe(true);
    expect(adapter.write).toHaveBeenCalledWith(MFU_STATUS_KV_KEY, expect.objectContaining({
      'dlc-h': { status: 'has', at: 100 }, 'dlc-m': { status: 'missing', at: 200 }, 'dlc-x': { status: 'multi', at: 300 },
    }));
    _clearMfuStatusCache(); // 仅清内存（适配器仍在）
    expect(getMfuStatus('dlc-h')).toBeNull();
    const l = await loadMfuStatuses({ force: true });
    expect(l.ok).toBe(true);
    expect(l.loaded).toBe(3);
    expect(getMfuStatus('dlc-h')).toBe('has');
    expect(getMfuStatus('dlc-m')).toBe('missing');
    expect(getMfuStatus('dlc-x')).toBe('multi');
  });

  it('多实例：实例 B 从共享持久层读到 A 写入的状态；TTL 内不重复读，force 可强制刷新', async () => {
    recordMfuStatus('dlc-a', { available: true, mfu: 4, mfuReferenceOnly: false }, 1000);
    await flushMfuStatusPersistence();
    _clearMfuStatusCache(); // 模拟实例 B（内存空，持久层共享）
    const l1 = await loadMfuStatuses({ force: true });
    expect(l1.loaded).toBe(1);
    expect(getMfuStatus('dlc-a')).toBe('has');
    const readCalls = adapter.read.mock.calls.length;
    const l2 = await loadMfuStatuses({ maxAgeMs: 5000 });
    expect(l2.cached).toBe(true);
    expect(adapter.read.mock.calls.length).toBe(readCalls); // TTL 内不重复读
    await loadMfuStatuses({ force: true });
    expect(adapter.read.mock.calls.length).toBeGreaterThan(readCalls);
    // 持久层出现更新状态（另一实例写入），force 重新加载覆盖旧值
    mem[MFU_STATUS_KV_KEY]['dlc-a'] = { status: 'missing', at: 2000 };
    await loadMfuStatuses({ force: true });
    expect(getMfuStatus('dlc-a')).toBe('missing');
  });

  it('写失败不影响 record 返回值/内存状态；flush 失败保留 dirty，恢复后可重试成功', async () => {
    adapter.write.mockRejectedValueOnce(new Error('db down'));
    expect(() => recordMfuStatus('dlc-f', { available: true, mfu: 1, mfuReferenceOnly: false }, 100)).not.toThrow();
    expect(getMfuStatus('dlc-f')).toBe('has');
    const f1 = await flushMfuStatusPersistence();
    expect(f1.ok).toBe(false);
    expect(f1.error).toContain('db down');
    expect(adapter.logger).toHaveBeenCalled();
    expect(getMfuStatus('dlc-f')).toBe('has');
    const f2 = await flushMfuStatusPersistence(); // dirty 保留，下次重试
    expect(f2.ok).toBe(true);
    expect(mem[MFU_STATUS_KV_KEY]['dlc-f'].status).toBe('has');
  });

  it('上限：超过 MFU_STATUS_CACHE_MAX 清理 at 最旧；快照最多 5000 条', async () => {
    for (let i = 0; i < MFU_STATUS_CACHE_MAX + 1; i++) {
      recordMfuStatus(`dlc-${i}`, { available: false, code: 'MISSING_PEAK' }, i + 1);
    }
    await flushMfuStatusPersistence();
    const snap = mem[MFU_STATUS_KV_KEY];
    expect(Object.keys(snap).length).toBe(MFU_STATUS_CACHE_MAX);
    expect(snap['dlc-0']).toBeUndefined(); // at 最小 → 被清理
    expect(snap['dlc-1']).toBeTruthy();
    expect(snap[`dlc-${MFU_STATUS_CACHE_MAX}`]).toBeTruthy();
  });

  it('读失败不抛错并重置 TTL（下次重试）；无适配器时 no-op', async () => {
    adapter.read.mockRejectedValueOnce(new Error('read down'));
    const r1 = await loadMfuStatuses({ force: true });
    expect(r1.ok).toBe(false);
    const r2 = await loadMfuStatuses();
    expect(r2.ok).toBe(true); // 自动重试并成功
    configureMfuStatusPersistence(null);
    expect(await loadMfuStatuses({ force: true })).toMatchObject({ ok: true, skipped: true });
  });
});

describe('T6 残留：生产适配器（严格写）失败 → dirty 保留 → 重试成功', () => {
  afterEach(() => { configureMfuStatusPersistence(null); _clearMfuStatusCache(); });

  it('createMfuStatusPersistenceAdapter 不吞写失败；record 主流程不受影响，dirty 重试后落库', async () => {
    let fail = true;
    let writes = 0;
    const persisted = {};
    const adapter = createMfuStatusPersistenceAdapter({
      read: async (key) => persisted[key] ?? null,
      write: async (key, value) => {
        if (fail) throw new Error('kv write failed (strict)');
        writes++;
        persisted[key] = JSON.parse(JSON.stringify(value));
      },
      logger: vi.fn(),
    });
    _clearMfuStatusCache();
    configureMfuStatusPersistence(adapter);
    expect(() => recordMfuStatus('dlc-strict', { available: true, mfu: 2.5, mfuReferenceOnly: false }, 500)).not.toThrow();
    expect(getMfuStatus('dlc-strict')).toBe('has');
    const f1 = await flushMfuStatusPersistence();
    expect(f1.ok).toBe(false);
    expect(f1.error).toContain('kv write failed');
    expect(getMfuStatus('dlc-strict')).toBe('has'); // 主流程/内存状态不受影响
    expect(persisted[MFU_STATUS_KV_KEY]).toBeUndefined();
    fail = false;
    const f2 = await flushMfuStatusPersistence(); // dirty 保留 → 重试成功
    expect(f2.ok).toBe(true);
    expect(writes).toBeGreaterThanOrEqual(1);
    expect(persisted[MFU_STATUS_KV_KEY]['dlc-strict']).toMatchObject({ status: 'has', at: 500 });
  });
});

describe('C：LoRA 无 flops 列表参考值 mfuRef（缓存/持久化/重启恢复）', () => {
  afterEach(() => { configureMfuStatusPersistence(null); _clearMfuStatusCache(); });
  it('record 参考值：状态仍 missing，mfuRef 被缓存并持久化；清内存重启后恢复；非参考覆盖时清掉 mfuRef', async () => {
    const mem = {};
    configureMfuStatusPersistence(createMfuStatusPersistenceAdapter({
      read: async (k) => mem[k] ?? null, write: async (k, v) => { mem[k] = JSON.parse(JSON.stringify(v)); }, logger: vi.fn(),
    }));
    _clearMfuStatusCache();
    expect(recordMfuStatus('dlc-lora-ref', { available: true, mfu: 71.66, mfuReferenceOnly: true }, 100)).toBe('missing');
    expect(getMfuStatusInfo('dlc-lora-ref')).toEqual({ status: 'missing', mfuRef: 71.66 });
    await flushMfuStatusPersistence();
    expect(mem[MFU_STATUS_KV_KEY]['dlc-lora-ref']).toMatchObject({ status: 'missing', at: 100, mfuRef: 71.66 });
    _clearMfuStatusCache(); // 重启
    await loadMfuStatuses({ force: true });
    expect(getMfuStatusInfo('dlc-lora-ref')).toEqual({ status: 'missing', mfuRef: 71.66 });
    // 之后真实 MFU 可用的结果覆盖 → 不再带 mfuRef
    recordMfuStatus('dlc-lora-ref', { available: true, mfu: 50, mfuReferenceOnly: false }, 200);
    expect(getMfuStatusInfo('dlc-lora-ref')).toEqual({ status: 'has', mfuRef: null });
  });
});
