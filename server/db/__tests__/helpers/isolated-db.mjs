/**
 * 隔离数据库守卫（v3：修路径错位）。
 *
 * ## 版本史
 *
 * v1：自己复现了一遍「怎么判断连到哪」。漏洞：只查 `OPENLOG_DB_TYPE` 与连接串，
 *     漏了 `OPENLOG_PG_HOST`/`OPENLOG_PG_DATABASE` → 只配 PG 主机+库名时误判为 SQLite 放行。
 * v2：改为复用 `resolveDbConfig`。但**顶部静态 import 了 db 模块**，
 *     而该模块在求值时就把 `SQLITE_PATH` 定死了 ——
 *     之后 `initIsolatedDb()` 再设临时目录，守卫推算的是新目录 B，
 *     `initDb()` 实际打开的却是旧目录 A。**守卫与初始化又脱钩了。**
 * v3（本版）：
 *     ① **本模块不 import db 模块**（否则会固定 SQLITE_PATH）
 *     ② `resolveDbConfig` 由调用方注入 —— 谁持有模块谁传进来，天然是同一份
 *     ③ `initIsolatedDb()` 保证「先设 env → 再加载模块 → 再 initDb」
 *     ④ **initDb 之后立刻用 `getSqlitePath()` 核实实际文件**，不等于核准路径就关闭连接并抛错
 *     ⑤ 覆盖「模块已被提前加载」的情形：会在 initDb 后、任何写入前中止
 *
 * ## 核心原则
 *
 * **只比对推算值不算通过**（复审明确要求）。必须断言实际打开的 SQLite 文件
 * 等于预先核准的临时路径。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 显式确认隔离的环境变量（PG 必须有；SQLite 靠路径核实，不需要） */
export const ISOLATION_ACK_ENV = 'OPENLOG_ISOLATED_DB_ACK';

/** 默认 data 目录 —— 与 db 模块的 `join(__dirname,'../../data')` 等价 */
export function defaultDataDir() {
  return path.resolve(fileURLToPath(new URL('../../../../data', import.meta.url)));
}

/** 默认库标识 */
export function defaultDbIdentity() {
  return { type: 'sqlite', location: path.join(defaultDataDir(), 'openlog.db') };
}

/**
 * 推算「按当前 env，initDb 会连到哪里」。
 *
 * **`resolveDbConfig` 由调用方注入** —— 本模块不 import db 模块，
 * 避免在模块求值阶段固定 `SQLITE_PATH`。
 *
 * @param {(env: object) => object} resolveDbConfig db 模块的同名导出
 * @param {object} [env]
 */
export function resolveActualDbTarget(resolveDbConfig, env = process.env) {
  if (typeof resolveDbConfig !== 'function') {
    throw new Error('resolveActualDbTarget 需要传入 db 模块的 resolveDbConfig（避免本模块静态加载 db）');
  }
  const cfg = resolveDbConfig(env);

  if (cfg.type === 'postgres' || cfg.type === 'mysql') {
    const pg = cfg.postgresConfig || cfg.mysqlConfig || {};
    let host = pg.host || '(unset)';
    let database = pg.database || '(unset)';
    if (cfg.connectionString) {
      try {
        const u = new URL(cfg.connectionString);
        host = u.hostname || host;
        database = u.pathname.replace(/^\//, '') || database;
      } catch { /* 解析失败保留 config 值 */ }
    }
    return {
      type: cfg.type, location: `${host}/${database}`, host, database,
      viaEnv: cfg.connectionString
        ? 'OPENLOG_DATABASE_URL'
        : (pg.host || pg.database ? 'OPENLOG_PG_*' : 'OPENLOG_DB_TYPE'),
      acked: String(env[ISOLATION_ACK_ENV] || '') === '1',
    };
  }

  const dataDir = env.OPENLOG_DATA_DIR ? path.resolve(env.OPENLOG_DATA_DIR) : defaultDataDir();
  return {
    type: 'sqlite',
    location: path.join(dataDir, 'openlog.db'),
    viaEnv: env.OPENLOG_DATA_DIR ? 'OPENLOG_DATA_DIR' : '(未设置，用默认)',
  };
}

/** 判定目标是否隔离。SQLite 看路径；PG 只认显式 ACK。 */
export function isIsolatedTarget(target) {
  if (target.type === 'sqlite') {
    const def = path.resolve(defaultDbIdentity().location);
    const loc = path.resolve(target.location);
    if (loc === def) return { ok: false, reason: `与默认库完全相同：${def}` };
    const repoData = defaultDataDir();
    if (loc === repoData || loc.startsWith(repoData + path.sep)) {
      return { ok: false, reason: `落在仓库 data/ 目录内：${loc}` };
    }
    return { ok: true };
  }
  if (!target.acked) {
    return {
      ok: false,
      reason: `${target.type} 目标缺少显式隔离确认（需要 ${ISOLATION_ACK_ENV}=1）`
        + '—— 库名是否含 test 不作为隔离依据',
    };
  }
  if (!target.database || target.database === '(unset)') {
    return { ok: false, reason: `${target.type} 目标未指明数据库名，无法确认隔离` };
  }
  return { ok: true };
}

/** 断言隔离；不隔离抛 NOT_ISOLATED。 */
export function assertIsolated(resolveDbConfig, env = process.env) {
  const target = resolveActualDbTarget(resolveDbConfig, env);
  const verdict = isIsolatedTarget(target);
  if (!verdict.ok) {
    const err = new Error([
      '拒绝初始化：数据库目标不是隔离环境',
      `  实际目标：${target.type} → ${target.location}`,
      `  来源变量：${target.viaEnv}`,
      `  原因：${verdict.reason}`,
      '',
      '设置方式：',
      '  SQLite： OPENLOG_DATA_DIR=/tmp/openlog-test-xxx',
      `  PG：     OPENLOG_DATABASE_URL=postgres://u:p@testhost:5432/<db> ${ISOLATION_ACK_ENV}=1`,
      '禁止回退到默认库。',
    ].join('\n'));
    err.code = 'NOT_ISOLATED';
    throw err;
  }
  return target;
}

/**
 * 安全删除临时目录。
 *
 * **只删「自己用 mkdtemp 建出来的那种目录」**，绝不递归删父目录。
 *
 * 起因：我在测试里写过 `fs.rmSync(path.dirname(dir), { recursive: true })` ——
 * 那会删到系统临时目录 `T` 本身。虽然通常因占用/权限失败，但这是不可接受的写法。
 * 这里把判断固化成代码，而不是靠每次写的时候想起来。
 *
 * 三条必须同时满足：
 *   ① 在 os.tmpdir() 之下
 *   ② 目录名以 openlog- 开头（本套夹具的约定前缀）
 *   ③ 不是 os.tmpdir() 本身、也不是它的直接父级
 */
export function safeRemoveTempDir(dir) {
  if (!dir) return { removed: false, reason: 'no-dir' };
  const resolved = path.resolve(dir);
  const tmpRoot = path.resolve(os.tmpdir());

  if (resolved === tmpRoot) return { removed: false, reason: 'refuse-tmp-root' };
  if (resolved === path.dirname(tmpRoot)) return { removed: false, reason: 'refuse-tmp-parent' };
  if (!resolved.startsWith(tmpRoot + path.sep)) return { removed: false, reason: 'outside-tmp' };
  if (!path.basename(resolved).startsWith('openlog-')) {
    return { removed: false, reason: 'unexpected-prefix' };
  }

  try {
    fs.rmSync(resolved, { recursive: true, force: true });
    return { removed: true };
  } catch (err) {
    return { removed: false, reason: String(err?.message || err) };
  }
}

/** 清掉所有可能把连接引向远端的变量 */
function clearRemoteDbEnv() {
  for (const k of [
    'OPENLOG_DATABASE_URL', 'DATABASE_URL', 'OPENLOG_DB_TYPE', 'DB_TYPE',
    'OPENLOG_PG_HOST', 'OPENLOG_PG_PORT', 'OPENLOG_PG_USER',
    'OPENLOG_PG_PASSWORD', 'OPENLOG_PG_DATABASE', 'OPENLOG_PG_POOL_MAX',
    'OPENLOG_MYSQL_HOST', 'OPENLOG_MYSQL_PORT', 'OPENLOG_MYSQL_USER',
    'OPENLOG_MYSQL_PASSWORD', 'OPENLOG_MYSQL_DATABASE',
    ISOLATION_ACK_ENV,
  ]) {
    delete process.env[k];
  }
}

/**
 * 建立隔离 SQLite 环境，并**核实实际打开的文件**。
 *
 * 顺序保证（这是 v3 的关键）：
 *   ① 先设 `OPENLOG_DATA_DIR`（在任何 import db 模块之前）
 *   ② 再动态 `import('../../index.js')` —— 此时 `SQLITE_PATH` 才按新 env 计算
 *   ③ `initDb()`
 *   ④ **`getSqlitePath()` 核实实际路径 === 核准路径**，不等则关闭连接并抛错
 *
 * 为什么要 ④：如果 db 模块在别处被**提前静态加载**过，`SQLITE_PATH` 已固定，
 * ② 拿到的还是旧值 —— 只比对推算值发现不了，必须看实际打开的文件。
 * 这种情况会在 initDb 后、任何业务写入前被拦下。
 *
 * @returns {Promise<{dir:string,target:object,actualPath:string,db:object,cleanup:()=>void}>}
 */
export async function initIsolatedDb({ keep = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlog-iso-'));
  process.env.OPENLOG_DATA_DIR = dir;
  clearRemoteDbEnv();

  // ② 设好 env 之后才加载 db 模块
  const db = await import('../../index.js');

  // 用同一份 resolveDbConfig 判定
  const target = assertIsolated(db.resolveDbConfig);

  /**
   * ③ **在 initDb 之前**比对「数据库将使用的路径」与「本轮核准的路径」。
   *
   * 这一步必须在建库和跑迁移之前做（复审要求）。
   * 之前是在 initDb 之后查 getSqlitePath()，那时旧路径的库已经建好、迁移已跑完 ——
   * 报错归报错，文件已经落下去了。
   *
   * `getConfiguredSqlitePath()` 返回模块加载时固定的常量，
   * 所以模块被提前加载这种情况，在这里就能被发现，一个字节都不会写。
   */
  const willUse = db.getConfiguredSqlitePath();
  if (!willUse || path.resolve(willUse) !== path.resolve(target.location)) {
    const err = new Error([
      'SQLite 路径错位：拒绝初始化（尚未建库、尚未跑迁移）',
      `  守卫核准：${target.location}`,
      `  将使用：  ${willUse || '(null)'}`,
      '',
      '常见原因：db 模块在本函数之前已被静态 import，SQLITE_PATH 已按旧 env 固定。',
      '修法：把 initIsolatedDb() 放在所有 `import ../db/index.js` 之前，或改为动态 import。',
      '',
      '这一检查发生在 initDb 之前，所以不会在旧路径上创建任何文件。',
    ].join('\n'));
    err.code = 'SQLITE_PATH_MISMATCH';
    err.approvedPath = target.location;
    err.wouldUsePath = willUse || null;
    safeRemoveTempDir(dir);
    throw err;
  }

  await db.initDb({});

  /**
   * ④ 初始化后再核实一次**实际**打开的路径 —— 防止中间有别的代码改动。
   * 这一步是兜底；真正拦住问题的是 ③。
   */
  const actualPath = db.getSqlitePath();
  if (!actualPath || path.resolve(actualPath) !== path.resolve(target.location)) {
    try { await db.closeDb?.(); } catch { /* ignore */ }
    const err = new Error([
      'SQLite 路径错位：初始化后核实失败（已阻止后续业务写入）',
      `  守卫核准：${target.location}`,
      `  实际打开：${actualPath || '(null)'}`,
    ].join('\n'));
    err.code = 'SQLITE_PATH_MISMATCH_AFTER_INIT';
    safeRemoveTempDir(dir);
    throw err;
  }

  return {
    dir,
    target,
    actualPath,
    db,
    cleanup() {
      if (keep) return;
      try { db.closeDb?.(); } catch { /* ignore */ }
      safeRemoveTempDir(dir);
    },
  };
}
