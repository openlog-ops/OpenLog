/**
 * 迁移失败后的状态与恢复（复审门槛：数据保全）。
 *
 * ## 复审发现的缺陷
 *
 * `db` 在迁移之前就被赋值，所以迁移抛错后 `isDbReady()` 仍返回 true；
 * 更糟的是失败的连接被缓存着，同进程再次 `initDb()` 命中 `if (db) return db`，
 * **直接跳过那次没跑完的迁移** —— 应用会带着半迁移的库继续跑。
 *
 * ## 本文件验证四件事
 *
 *   ① 迁移失败 → `isDbReady()` 为 false（不谎报就绪）
 *   ② 迁移失败 → 原错误与 cause 都保留（不吞成「未知错误」）
 *   ③ 修好之后再次 `initDb()` 会**真正重跑**迁移
 *   ④ 恢复过程中旧数据的 status / reviewed_at / workload_id 不变
 *
 * 失败用显式注入点制造（`__setMigrationFailureInjector`），因为真实迁移链路上的
 * 失败大多被刻意吞掉了（为了升级平滑），无法稳定复现。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

let dir;
let dbm;

/** 每个用例一套干净的临时库目录 + 全新的 db 模块实例 */
async function freshModule() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlog-mig-'));
  process.env.OPENLOG_DATA_DIR = dir;
  for (const k of [
    'OPENLOG_DATABASE_URL', 'DATABASE_URL', 'OPENLOG_DB_TYPE', 'DB_TYPE',
    'OPENLOG_PG_HOST', 'OPENLOG_PG_DATABASE', 'OPENLOG_PG_USER',
  ]) delete process.env[k];
  // 每个用例用独立的模块实例：模块内的 db/rawDb 是单例，复用会互相污染
  const url = new URL('../index.js', import.meta.url).href;
  return import(`${url}?case=${Math.random().toString(36).slice(2)}`);
}

beforeEach(async () => {
  dbm = await freshModule();
});
afterEach(() => {
  try { dbm?.__setMigrationFailureInjector?.(null); } catch { /* ignore */ }
  try { dbm?.closeDb?.(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

/** 在临时库里预先铺一条「旧审批」，用于核对保全 */
function seedLegacyRequest() {
  const file = path.join(dir, 'openlog.db');
  const conn = new Database(file);
  conn.exec(`CREATE TABLE IF NOT EXISTS app_requests (
    id TEXT PRIMARY KEY, user_id TEXT, org_id TEXT, title TEXT, purpose TEXT,
    replicas INTEGER, gpu INTEGER, cpu INTEGER, memory INTEGER, hours INTEGER,
    priority INTEGER, status TEXT, reviewer_id TEXT, review_note TEXT,
    created_at INTEGER, reviewed_at INTEGER, user_seen_at INTEGER,
    workload_id TEXT, create_error TEXT, output_path TEXT
  )`);
  conn.prepare(`INSERT INTO app_requests
    (id, user_id, title, status, reviewed_at, workload_id)
    VALUES (?,?,?,?,?,?)`).run('legacy-1', 'u1', '旧审批', 'approved', 1700000000, 'dlc-legacy');
  conn.close();
}

function readLegacy() {
  const file = path.join(dir, 'openlog.db');
  const conn = new Database(file, { readonly: true });
  const row = conn.prepare(
    'SELECT status, reviewed_at, workload_id FROM app_requests WHERE id = ?',
  ).get('legacy-1');
  conn.close();
  return row;
}

describe('迁移失败：不谎报就绪', () => {
  it('★迁移抛错后 isDbReady() 为 false', async () => {
    dbm.__setMigrationFailureInjector(() => { throw new Error('模拟迁移失败'); });
    await expect(dbm.initDb({})).rejects.toThrow(/迁移失败/);
    expect(dbm.isDbReady()).toBe(false);
  });

  it('★错误信息与原 cause 都保留（不吞成未知错误）', async () => {
    dbm.__setMigrationFailureInjector(() => { throw new Error('磁盘写满了'); });
    try {
      await dbm.initDb({});
      throw new Error('应当抛出');
    } catch (err) {
      expect(err.message).toMatch(/磁盘写满了/);
      expect(err.cause?.message).toMatch(/磁盘写满了/);
      expect(err.code).toBeTruthy();
    }
  });

  it('失败后失败的连接不被缓存：再次 initDb 仍会重新尝试', async () => {
    dbm.__setMigrationFailureInjector(() => { throw new Error('第一次失败'); });
    await expect(dbm.initDb({})).rejects.toThrow(/第一次失败/);
    // 清掉注入 → 第二次应当成功（说明没有被 `if (db) return db` 短路）
    dbm.__setMigrationFailureInjector(null);
    await expect(dbm.initDb({})).resolves.toBeTruthy();
    expect(dbm.isDbReady()).toBe(true);
  });
});

describe('恢复：再次初始化会真正重跑迁移', () => {
  it('★修好后重跑迁移，表结构与新列齐全', async () => {
    dbm.__setMigrationFailureInjector(() => { throw new Error('先失败'); });
    await expect(dbm.initDb({})).rejects.toThrow(/先失败/);

    dbm.__setMigrationFailureInjector(null);
    await dbm.initDb({});
    expect(dbm.isDbReady()).toBe(true);

    const g = dbm.getDb();
    const tables = (await g.all("SELECT name FROM sqlite_master WHERE type='table'")).map((r) => r.name);
    // 本批新增的两张表必须存在 —— 证明迁移真的跑完了，不是跳过的
    expect(tables).toContain('app_mounts');
    expect(tables).toContain('app_submissions');
    // 旧表的新列也要在（app_requests.image 等）
    const cols = (await g.all('PRAGMA table_info(app_requests)')).map((c) => c.name);
    expect(cols).toContain('image');
    expect(cols).toContain('approved_spec');
    expect(cols).toContain('spec_version');
  });

  it('★恢复过程中旧审批的 status / reviewed_at / workload_id 不变', async () => {
    seedLegacyRequest();
    const before = readLegacy();
    expect(before).toEqual({ status: 'approved', reviewed_at: 1700000000, workload_id: 'dlc-legacy' });

    // 第一次：失败
    dbm.__setMigrationFailureInjector(() => { throw new Error('失败一次'); });
    await expect(dbm.initDb({})).rejects.toThrow(/失败一次/);
    expect(readLegacy()).toEqual(before);          // 失败不该动数据

    // 第二次：成功
    dbm.__setMigrationFailureInjector(null);
    await dbm.initDb({});
    expect(readLegacy()).toEqual(before);          // 成功迁移也不该动这三个字段

    // 而且这次新列确实补上了（证明迁移真跑过）
    const g = dbm.getDb();
    const row = (await g.all(
      'SELECT status, reviewed_at, workload_id, image, spec_version FROM app_requests WHERE id = ?',
      'legacy-1',
    ))[0];
    expect(row.status).toBe('approved');
    expect(row.workload_id).toBe('dlc-legacy');
    /**
     * 新增的文本列在**旧行上**是 NULL —— `ensureColumns` 的 definition 是 `d.text`
     * （只有类型，没有 `DEFAULT ''`），SQLite 补列时不回填。
     * 这不算缺陷：`publicRequest` 等处都是 `row.image || ''` 的写法，读出来仍是空串。
     * 这里如实断言 NULL，避免"看起来有默认值"的误解。
     */
    expect(row.image).toBeNull();
    expect(row.spec_version).toBe(0);   // 这列有 DEFAULT 0，旧行会被填 0
  });

  it('迁移可重复执行：连续两次成功初始化不报错、不重复插种子', async () => {
    await dbm.initDb({});
    const g = dbm.getDb();
    const first = (await g.all('SELECT COUNT(*) AS n FROM app_mounts'))[0].n;
    dbm.closeDb();
    await dbm.initDb({});
    const second = (await dbm.getDb().all('SELECT COUNT(*) AS n FROM app_mounts'))[0].n;
    expect(second).toBe(first);
  });
});
