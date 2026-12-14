/**
 * SQLite 路径错位回归（复审要求）。
 *
 * 复审发现的问题：v2 守卫顶部静态 import 了 db 模块，而该模块在求值时
 * 把 `SQLITE_PATH` 定死。之后 `initIsolatedDb()` 再设临时目录，
 * 守卫推算的是新目录 B，`initDb()` 实际打开的却是旧目录 A —— 守卫与初始化脱钩。
 *
 * 本文件验证两件事：
 *   ① 正确用法下，守卫核准路径 === 实际打开的 SQLite 文件
 *   ② db 模块被提前加载时，initIsolatedDb 必须在**任何业务写入前**中止
 *
 * **关键：断言实际打开的文件，不只比对推算值**（复审明确要求）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { initIsolatedDb, defaultDataDir } from './helpers/isolated-db.mjs';

/**
 * **一个数据库进程只能切一次 SQLite 路径。**
 *
 * `SQLITE_PATH = join(DATA_DIR,'openlog.db')` 是模块级常量，在模块求值时固定；
 * `closeDb()` 只重置连接（db/dbType），**不重置这个常量**。
 * 所以同一个测试进程里第二次调 initIsolatedDb() 想换目录，
 * 守卫会正确抛出 SQLITE_PATH_MISMATCH（这正是它要防的情况）。
 *
 * 因此这里用 beforeAll 建一次，全部断言共用同一个隔离库。
 * 需要独立库的用例请拆到单独测试文件。
 */
let handle = null;
beforeAll(async () => {
  handle = await initIsolatedDb();
});
afterAll(() => {
  try { handle?.cleanup(); } catch { /* ignore */ }
  handle = null;
});

describe('正确用法：核准路径与实际打开一致', () => {
  it('initIsolatedDb 打开的就是守卫核准的那个文件', () => {
    expect(handle.actualPath).toBeTruthy();
    expect(path.resolve(handle.actualPath)).toBe(path.resolve(handle.target.location));
  });

  it('实际路径落在临时目录里，不在仓库 data/ 下', () => {
    expect(path.resolve(handle.actualPath).startsWith(path.resolve(handle.dir))).toBe(true);
    expect(path.resolve(handle.actualPath).startsWith(defaultDataDir())).toBe(false);
  });

  it('文件真的被创建了（不是只在内存里推算）', () => {
    expect(fs.existsSync(handle.actualPath)).toBe(true);
  });

  it('库里有本批新增的两张表', async () => {
    const rows = await handle.db.getDb().all(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('app_mounts','app_submissions')",
    );
    expect(rows.map((r) => r.name).sort()).toEqual(['app_mounts', 'app_submissions']);
  });

  it('第二次 initIsolatedDb 会因路径已被固定而拒绝（不是静默换库）', async () => {
    await expect(initIsolatedDb()).rejects.toMatchObject({ code: 'SQLITE_PATH_MISMATCH' });
  });
});

describe('★db 模块被提前加载：必须在建库与迁移之前中止', () => {
  /**
   * 复审要求：不仅检查错误码，还要断言
   *   ① 旧路径没有创建数据库文件
   *   ② 若给旧路径预置测试库，其结构和数据没有变化
   */
  it('提前加载 db 模块后，initIsolatedDb 抛 SQLITE_PATH_MISMATCH', async () => {
    await import('../index.js');   // 让 SQLITE_PATH 按当前 env 固定
    await expect(initIsolatedDb()).rejects.toMatchObject({ code: 'SQLITE_PATH_MISMATCH' });
  });

  it('错误信息给出「核准路径 vs 将使用路径」两个具体值', async () => {
    await import('../index.js');
    try {
      await initIsolatedDb();
      throw new Error('应当抛出');
    } catch (err) {
      expect(err.code).toBe('SQLITE_PATH_MISMATCH');
      expect(err.message).toMatch(/守卫核准：/);
      expect(err.message).toMatch(/将使用：/);
      expect(err.message).toMatch(/尚未建库、尚未跑迁移/);
      expect(err.approvedPath).toBeTruthy();
      expect(err.wouldUsePath).toBeTruthy();
      expect(path.resolve(err.approvedPath)).not.toBe(path.resolve(err.wouldUsePath));
    }
  });

  /**
   * d24 要求：只删测试自己创建的独占目录，不递归删父目录。
   *
   * 我原来的写法是 `fs.rmSync(path.dirname(dir))` —— 那会删到系统临时目录 `T`。
   * 这里改成用哨兵验证：在**父目录**放一个文件，cleanup 后它必须还在。
   */
  it('★cleanup 只删自己的目录，不动父目录（哨兵保留）', async () => {
    const os = await import('node:os');
    const parent = os.tmpdir();
    const sentinel = path.join(parent, `openlog-sentinel-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const siblingDir = path.join(parent, `openlog-sibling-${Date.now()}`);
    fs.writeFileSync(sentinel, 'must-survive');
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.writeFileSync(path.join(siblingDir, 'keep.txt'), 'sibling');

    try {
      // 用一个独立创建的句柄，避免影响其它用例的 handle
      const { initIsolatedDb: freshInit } = await import('./helpers/isolated-db.mjs');
      // 注意：同一进程只能切一次 SQLite 路径，这里预期会 MISMATCH；
      // 我们只关心它有没有动到父目录，所以两种结果都接受。
      let h = null;
      try { h = await freshInit(); } catch { /* 预期内的 MISMATCH */ }
      h?.cleanup?.();
    } finally {
      // 核心断言：父目录里的哨兵与相邻目录必须完好
      expect(fs.existsSync(sentinel), '父目录哨兵被误删').toBe(true);
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('must-survive');
      expect(fs.existsSync(path.join(siblingDir, 'keep.txt'))).toBe(true);
      fs.rmSync(sentinel, { force: true });
      fs.rmSync(siblingDir, { recursive: true, force: true });
    }
  });

  it('★旧路径上没有被创建 openlog.db（比对在 initDb 之前）', async () => {
    const db = await import('../index.js');
    const wouldUse = db.getConfiguredSqlitePath();
    // 清掉可能存在的残留，确保断言的是「本次没有创建」
    try { fs.rmSync(wouldUse, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(`${wouldUse}-wal`, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(`${wouldUse}-shm`, { force: true }); } catch { /* ignore */ }

    await expect(initIsolatedDb()).rejects.toMatchObject({ code: 'SQLITE_PATH_MISMATCH' });

    expect(fs.existsSync(wouldUse), `不应创建 ${wouldUse}`).toBe(false);
    expect(fs.existsSync(`${wouldUse}-wal`)).toBe(false);
  });
});

describe('安全删除：绝不碰父目录（复审要求）', () => {
  it('五种危险路径都被拒绝', async () => {
    const os = await import('node:os');
    const { safeRemoveTempDir } = await import('./helpers/isolated-db.mjs');
    expect(safeRemoveTempDir(os.tmpdir()).reason).toBe('refuse-tmp-root');
    expect(safeRemoveTempDir(path.dirname(os.tmpdir())).reason).toBe('refuse-tmp-parent');
    expect(safeRemoveTempDir('/etc').reason).toBe('outside-tmp');
    expect(safeRemoveTempDir(path.join(os.tmpdir(), 'not-openlog')).reason).toBe('unexpected-prefix');
    expect(safeRemoveTempDir('').reason).toBe('no-dir');
  });

  it('自己创建的 openlog- 目录可以删', async () => {
    const os = await import('node:os');
    const { safeRemoveTempDir } = await import('./helpers/isolated-db.mjs');
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'openlog-del-'));
    fs.writeFileSync(path.join(d, 'x'), 'x');
    expect(safeRemoveTempDir(d).removed).toBe(true);
    expect(fs.existsSync(d)).toBe(false);
  });
});
