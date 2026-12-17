import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { setKvStrict } from '../db/index.js';
import { createMfuStatusPersistenceAdapter } from '../pai/mfu-status-cache.js';

describe('T6 残留：setKvStrict（生产严格写）与 index 接线', () => {
  it('DB 未初始化/写入失败时 setKvStrict reject（不吞错），供 MFU 持久化保留 dirty', async () => {
    await expect(setKvStrict('k-strict-test', { a: 1 })).rejects.toThrow(/DB not initialized/);
  });
  it('server/index.js 使用 setKvStrict + createMfuStatusPersistenceAdapter（不再用吞错的 setKv）', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'server/index.js'), 'utf8');
    expect(src).toContain('createMfuStatusPersistenceAdapter');
    expect(src).toContain('setKvStrict(key, value)');
    expect(createMfuStatusPersistenceAdapter({ read: async () => null, write: async () => {} })).toBeTruthy();
  });
});
