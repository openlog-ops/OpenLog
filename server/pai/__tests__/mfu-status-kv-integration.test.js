/**
 * T6 真库集成（isolated SQLite + 真实 setKvStrict/readKvFresh）：
 * record → flush → 重启/latest 读取；DB 写失败 → dirty 保留 → 恢复提交。
 * 不用假 adapter；适配器直接接 db/index.js 的生产函数（与 server/index.js 接线一致）。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';
import {
  recordMfuStatus, getMfuStatus, _clearMfuStatusCache,
  configureMfuStatusPersistence, createMfuStatusPersistenceAdapter,
  flushMfuStatusPersistence, loadMfuStatuses, MFU_STATUS_KV_KEY,
} from '../mfu-status-cache.js';

let handle;
let db;

beforeAll(async () => {
  handle = await initIsolatedDb();
  db = await import('../../db/index.js');
});

afterAll(async () => {
  configureMfuStatusPersistence(null);
  _clearMfuStatusCache();
  try { await handle?.cleanup?.(); } catch { /* ignore */ }
});

beforeEach(() => {
  _clearMfuStatusCache();
  configureMfuStatusPersistence(createMfuStatusPersistenceAdapter({
    read: (key) => db.readKvFresh(key),
    write: (key, value) => db.setKvStrict(key, value),
    logger: vi.fn(),
  }));
});

describe('T6 真库集成：setKvStrict + readKvFresh', () => {
  it('record→flush 落真实 kv_store；清内存重启后 load 恢复；另一实例写最新值后 force load 读到最新', async () => {
    recordMfuStatus('dlc-kv-1', { available: true, mfu: 3.37, mfuReferenceOnly: false }, 1000);
    recordMfuStatus('dlc-kv-2', { available: false, code: 'MULTI_STAGE', stages: [{}, {}] }, 2000);
    const f = await flushMfuStatusPersistence();
    expect(f.ok).toBe(true);

    // 真库落库（raw SQL 验证）
    const row = await db.getDb().get('SELECT value FROM kv_store WHERE key = ?', [MFU_STATUS_KV_KEY]);
    expect(row?.value).toBeTruthy();
    const persisted = JSON.parse(row.value);
    expect(persisted['dlc-kv-1']).toEqual({ status: 'has', at: 1000 });
    expect(persisted['dlc-kv-2']).toEqual({ status: 'multi', at: 2000 });

    // 清内存模拟重启；readKvFresh 从真实 DB 恢复
    _clearMfuStatusCache();
    expect(getMfuStatus('dlc-kv-1')).toBeNull();
    const l = await loadMfuStatuses({ force: true });
    expect(l.ok).toBe(true);
    expect(l.loaded).toBe(2);
    expect(getMfuStatus('dlc-kv-1')).toBe('has');
    expect(getMfuStatus('dlc-kv-2')).toBe('multi');

    // 另一实例（直接写 DB 最新快照）更新 + 新增；本地 force load 读到最新
    const snap = await db.readKvFresh(MFU_STATUS_KV_KEY);
    snap['dlc-kv-1'] = { status: 'missing', at: 3000 };
    snap['dlc-kv-3'] = { status: 'has', at: 3100 };
    await db.setKvStrict(MFU_STATUS_KV_KEY, snap);
    await loadMfuStatuses({ force: true });
    expect(getMfuStatus('dlc-kv-1')).toBe('missing');
    expect(getMfuStatus('dlc-kv-3')).toBe('has');
  });

  it('DB 写失败（kv_store 被删）→ flush ok:false + dirty 保留 + 内存状态不丢；恢复表后重试成功提交', async () => {
    const dbh = db.getDb();
    const schemaRow = await dbh.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='kv_store'");
    expect(schemaRow?.sql).toBeTruthy();

    await dbh.exec('DROP TABLE kv_store'); // 强制真实 DB 写失败
    recordMfuStatus('dlc-db-fail', { available: true, mfu: 2.5, mfuReferenceOnly: false }, 4000);
    expect(getMfuStatus('dlc-db-fail')).toBe('has'); // 主流程/内存不受影响
    const f1 = await flushMfuStatusPersistence();
    expect(f1.ok).toBe(false);
    expect(String(f1.error)).toMatch(/no such table|kv_store/i);
    expect(getMfuStatus('dlc-db-fail')).toBe('has');
    expect(await db.readKvFresh(MFU_STATUS_KV_KEY)).toBeNull();

    // 恢复表结构 → 下一次 flush 因 dirty 保留而重试成功
    await dbh.exec(schemaRow.sql);
    const f2 = await flushMfuStatusPersistence();
    expect(f2.ok).toBe(true);
    const latest = await db.readKvFresh(MFU_STATUS_KV_KEY);
    expect(latest['dlc-db-fail']).toEqual({ status: 'has', at: 4000 });
    expect(getMfuStatus('dlc-db-fail')).toBe('has');
  });

  it('setKvStrict 真实写失败直接 reject（不被吞错）；恢复表后可写入', async () => {
    const dbh = db.getDb();
    const schemaRow = await dbh.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='kv_store'");
    await dbh.exec('DROP TABLE kv_store');
    await expect(db.setKvStrict('k-real-fail', { x: 1 })).rejects.toThrow();
    await dbh.exec(schemaRow.sql);
    await expect(db.setKvStrict('k-real-ok', { x: 2 })).resolves.toBeUndefined();
    expect(await db.readKvFresh('k-real-ok')).toEqual({ x: 2 });
  });
});
