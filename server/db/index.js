/**
 * 统一数据库层
 * 支持 SQLite（本地默认）、PostgreSQL（连接池）、MySQL（连接池）
 *
 * 设计要点（1000 台服务器场景）：
 *  - PostgreSQL / MySQL 都用**连接池**，不是单连接 —— 单连接会把所有查询串行化，
 *    换库不但没扩容反而更慢；
 *  - SQL 统一用 `?` 占位，PostgreSQL 在适配层转换成 `$1,$2…`（业务代码不用关心方言）；
 *  - 显式配置的数据库连不上时**直接报错**，不再静默回退到本地 SQLite
 *    （生产环境静默回退 = 数据写到了没人知道的地方）；
 *  - 建表用方言化的类型/默认值（SQLite 的 `strftime`、PG 的 `EXTRACT`、MySQL 的 `UNIX_TIMESTAMP`）。
 */

import Database from 'better-sqlite3';
import { errorMessage } from '../errors.js';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { existsSync, mkdirSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const { Pool: PgPool } = pg;

const __dirname = dirname(fileURLToPath(import.meta.url));
// OPENLOG_DATA_DIR 让测试与容器把数据库放到隔离位置；不设置时行为与以前完全一致。
// 没有这个开关时 `npm test` 会直接读写生产库 data/openlog.db。
const DATA_DIR = process.env.OPENLOG_DATA_DIR || join(__dirname, '../../data');
const SQLITE_PATH = join(DATA_DIR, 'openlog.db');

let db = null;
let dbType = null; // 'sqlite' | 'mysql' | 'postgres'
let rawDb = null;  // 原生连接 / 连接池
/** SQLite 事务串行队列：单连接只能排队，否则并发会撞 BEGIN IMMEDIATE */
let sqliteTxQueue = Promise.resolve();
/**
 * 迁移失败注入器（**仅供测试**）。
 *
 * 迁移链路上的失败点大多被刻意吞掉了（`CREATE INDEX` 兜「已存在」、
 * `ensureColumns` 补列失败只打 warn 让服务继续起），这是为了升级平滑，
 * 但也导致「迁移失败」这条路径在真实环境里几乎无法稳定复现 ——
 * 而这恰恰是最需要验证的路径（失败后必须报告未就绪、且再次初始化要重跑）。
 *
 * 所以留一个显式注入点：设了它就抛出，用来确定性地测失败与恢复。
 * 生产代码不会设置它，`null` 时零开销。
 */
let migrationFailureInjector = null;

/** 测试专用：设置/清除迁移失败注入。传 null 清除。 */
export function __setMigrationFailureInjector(fn) {
  migrationFailureInjector = typeof fn === 'function' ? fn : null;
}
/** 专用事务连接（与主连接隔离，避免事务吞掉普通写入） */
let sqliteTxConn = null;
/** 是否已发生过事务（用于跳过空闲路径的等待开销） */
let sqliteTxUsed = false;

// ─── 参数与占位符归一 ─────────────────────────────────────────────────────

/**
 * 统一参数形式：既支持 `db.run(sql, a, b)`，也支持 `db.run(sql, [a, b])`。
 * （历史代码两种写法都有，适配层必须都吃下）
 */
export function normalizeParams(params) {
  if (params.length === 1 && Array.isArray(params[0])) return params[0];
  return params;
}

/**
 * 把 `?` 占位符转换成 PostgreSQL 的 `$1, $2…`。
 *
 * 必须跳过字符串字面量与注释里的 `?`（`WHERE note = 'a?b'` 不能被改坏），
 * 所以这里是一个小状态机，而不是简单的 split/join。
 */
export function toPgPlaceholders(sql) {
  const text = String(sql ?? '');
  let out = '';
  let i = 0;
  let n = 0;
  let quote = null; // "'" | '"' | '`'
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === quote) {
        // 处理 '' 转义
        if (text[i + 1] === quote) { out += text[i + 1]; i += 2; continue; }
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; out += ch; i += 1; continue; }
    // 行注释
    if (ch === '-' && text[i + 1] === '-') {
      const end = text.indexOf('\n', i);
      if (end === -1) { out += text.slice(i); break; }
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '?') { n += 1; out += `$${n}`; i += 1; continue; }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * 等待当前未结束的 SQLite 事务。
 *
 * 为什么主连接的写入要等：
 *   事务跑在独立连接上并持有文件写锁。主连接此时写入会被 SQLite 直接拒
 *   （`database is locked` —— busy_timeout 对显式 BEGIN 的冲突不生效）。
 *   那会让「与审批无关的写入」在审批期间莫名其妙失败。
 *
 *   所以让主连接的写入**排队等事务结束**再执行：对外表现为「稍慢一点」，
 *   而不是「报错」或更糟的「报告成功但被回滚」。
 *
 * 超时保护：万一某笔事务忘了 COMMIT/ROLLBACK，10 秒后放弃并放行，
 * 放行后写入会撞锁并报错 —— 比无限等待容易诊断。
 */
async function waitTxIdleForWrite() {
  if (!sqliteTxUsed) return;          // 从未开过事务：零开销直接放行
  const tail = sqliteTxQueue;
  let timer = null;
  try {
    await Promise.race([
      tail,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('等待事务结束超时（10s），可能是某笔事务未提交')),
          10_000,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}


// ─── SQLite 适配层 ─────────────────────────────────────────────────────────

function adaptSQLite(conn) {
  return {
    run(sql, ...params) {
      // 单条语句
      const cleanSql = sql.replace(/returning.*/i, '').trim();
      const stmt = conn.prepare(cleanSql);
      return { changes: stmt.run(...normalizeParams(params)).changes };
    },
    get(sql, ...params) {
      return conn.prepare(sql).get(...normalizeParams(params));
    },
    all(sql, ...params) {
      return conn.prepare(sql).all(...normalizeParams(params));
    },
    exec(sql) {
      conn.exec(sql);
    }
  };
}

function adaptMySQL(conn) {
  return {
    async run(sql, ...params) {
      const [r] = await conn.execute(sql, normalizeParams(params));
      return { changes: r.affectedRows, insertId: r.insertId };
    },
    async get(sql, ...params) {
      const [rows] = await conn.execute(sql, normalizeParams(params));
      return rows[0] || null;
    },
    async all(sql, ...params) {
      const [rows] = await conn.execute(sql, normalizeParams(params));
      return rows;
    },
    async exec(sql) {
      await conn.query(sql);
    }
  };
}

/**
 * PostgreSQL 适配层（连接池）。
 *
 * 关键差异：
 *  - 占位符是 `$1,$2`，业务代码统一写 `?`，这里转换；
 *  - `pool.query()` 会自动从池里取连接并释放，不需要手工 connect/release；
 *  - 多语句 DDL 只有「不带参数」时才能一次执行（简单查询协议），迁移里的建表都走 exec；
 *  - JSONB 字段插入字符串即可（PG 会隐式转换），读出时 pg 已 parse 成对象，
 *    为了和 SQLite 行为一致（SQLite 返回字符串），读 JSON 列时由业务层兜底解析。
 */
function adaptPostgres(pool) {
  return {
    async run(sql, ...params) {
      const r = await pool.query(toPgPlaceholders(sql), normalizeParams(params));
      return { changes: r.rowCount ?? 0, insertId: r.rows?.[0]?.id ?? null };
    },
    async get(sql, ...params) {
      const r = await pool.query(toPgPlaceholders(sql), normalizeParams(params));
      return r.rows[0] || null;
    },
    async all(sql, ...params) {
      const r = await pool.query(toPgPlaceholders(sql), normalizeParams(params));
      return r.rows;
    },
    async exec(sql) {
      await pool.query(sql);
    }
  };
}

// ─── 慢查询埋点 ──────────────────────────────────────────────────────────

/** 慢查询接收器（由 server/index.js 注入 createSlowQueryLog 的 record） */
let slowQuerySink = null;

/**
 * 注册慢查询接收器。
 *
 * 为什么用注入而不是让 db 直接 import 慢查询模块：db 层是最底层，让它依赖监控模块
 * 会形成「底层依赖上层」的倒挂，也会让 db 的单测被迫拖上监控。注入保持单向。
 *
 * @param {((entry: {sql: string, ms: number, source: string}) => void) | null} fn
 */
export function setSlowQuerySink(fn) {
  slowQuerySink = typeof fn === 'function' ? fn : null;
}

/**
 * 给适配层包一层耗时统计。
 *
 * 用 `process.hrtime.bigint()`（单调时钟）而不是 `Date.now()`：NTP 校时会让
 * Date.now 回跳，产生负耗时。开销约 50ns/次，相对一次 SQL 往返可忽略。
 *
 * 埋点自身**绝不能抛**（吞掉），否则一次统计失败会把正常查询带崩。
 * 失败（reject）的查询也记 —— 慢的超时查询正是要抓的对象。
 */
export function withSlowLog(adapter) {
  if (!adapter) return adapter;
  for (const name of ['run', 'get', 'all', 'exec']) {
    const orig = adapter[name];
    if (typeof orig !== 'function') continue;
    adapter[name] = function timedOp(sql, ...rest) {
      const t0 = process.hrtime.bigint();
      const report = () => {
        if (!slowQuerySink) return;
        try {
          slowQuerySink({ sql: String(sql ?? ''), ms: Number(process.hrtime.bigint() - t0) / 1e6, source: `db.${name}` });
        } catch { /* 统计失败不影响查询 */ }
      };
      let out;
      try {
        out = orig.call(this, sql, ...rest);
      } catch (err) {
        report();
        throw err;
      }
      if (out && typeof out.then === 'function') {
        return out.then((v) => { report(); return v; }, (err) => { report(); throw err; });
      }
      report();
      return out;
    };
  }
  return adapter;
}

// ─── 配置解析（纯函数，便于测试）──────────────────────────────────────────

/**
 * 从环境变量解析数据库配置。
 *
 * 支持：
 *   OPENLOG_DB_TYPE=sqlite|postgres|mysql       显式指定
 *   OPENLOG_DATABASE_URL=postgres://u:p@h:5432/db
 *   OPENLOG_PG_HOST / OPENLOG_PG_PORT / OPENLOG_PG_USER / OPENLOG_PG_PASSWORD / OPENLOG_PG_DATABASE
 *   OPENLOG_PG_POOL_MAX（默认 10）
 *   OPENLOG_MYSQL_HOST / ...（可选）
 *
 * @returns {{ type?:string, connectionString?:string, postgresConfig?:object, mysqlConfig?:object, explicit:boolean }}
 */
export function resolveDbConfig(env = process.env) {
  const raw = String(env.OPENLOG_DB_TYPE || env.DB_TYPE || '').trim().toLowerCase();
  const typeMap = { pg: 'postgres', postgresql: 'postgres', postgres: 'postgres', mysql: 'mysql', sqlite: 'sqlite', sqlite3: 'sqlite' };
  const type = typeMap[raw] || '';
  const url = String(env.OPENLOG_DATABASE_URL || env.DATABASE_URL || '').trim();

  const pgConfig = {
    host: env.OPENLOG_PG_HOST || undefined,
    port: env.OPENLOG_PG_PORT ? Number(env.OPENLOG_PG_PORT) : undefined,
    user: env.OPENLOG_PG_USER || undefined,
    password: env.OPENLOG_PG_PASSWORD || undefined,
    database: env.OPENLOG_PG_DATABASE || undefined,
    max: env.OPENLOG_PG_POOL_MAX ? Number(env.OPENLOG_PG_POOL_MAX) : undefined,
    idleTimeoutMillis: env.OPENLOG_PG_IDLE_TIMEOUT_MS ? Number(env.OPENLOG_PG_IDLE_TIMEOUT_MS) : undefined,
  };
  const hasPgParts = Boolean(pgConfig.host || pgConfig.user || pgConfig.database);

  const mysqlConfig = {
    host: env.OPENLOG_MYSQL_HOST || undefined,
    port: env.OPENLOG_MYSQL_PORT ? Number(env.OPENLOG_MYSQL_PORT) : undefined,
    user: env.OPENLOG_MYSQL_USER || undefined,
    password: env.OPENLOG_MYSQL_PASSWORD || undefined,
    database: env.OPENLOG_MYSQL_DATABASE || undefined,
  };
  const hasMysqlParts = Boolean(mysqlConfig.host || mysqlConfig.user || mysqlConfig.database);

  // URL 的 scheme 决定类型
  let urlType = '';
  if (/^postgres(ql)?:\/\//i.test(url)) urlType = 'postgres';
  else if (/^mysql:\/\//i.test(url)) urlType = 'mysql';

  const effectiveType = type || urlType || (hasPgParts ? 'postgres' : hasMysqlParts ? 'mysql' : '');
  const explicit = Boolean(effectiveType) || Boolean(url) || hasPgParts || hasMysqlParts;

  return {
    type: effectiveType || undefined,
    connectionString: url || undefined,
    postgresConfig: effectiveType === 'postgres' ? pgConfig : undefined,
    mysqlConfig: effectiveType === 'mysql' ? mysqlConfig : undefined,
    explicit,
  };
}

// ─── 初始化 ────────────────────────────────────────────────────────────────

/**
 * 初始化数据库。
 *
 * @param {{ type?:string, connectionString?:string, postgresConfig?:object, mysqlConfig?:object, explicit?:boolean }} [config]
 *   不传则读环境变量；都不配 → SQLite（WAL）。
 *   显式配置的库连不上会 **抛错**，不会静默回退到 SQLite
 *   （否则生产换库时数据库写到了没人知道的地方）。
 */
export async function initDb(config = {}) {
  if (db) return db;

  const envConfig = resolveDbConfig();
  const merged = { ...envConfig, ...config };
  const explicit = config.explicit ?? envConfig.explicit;
  const { type, connectionString, mysqlConfig, postgresConfig } = merged;

  const failures = [];

  if (type === 'postgres' || postgresConfig) {
    try {
      const cfg = postgresConfig || {};
      const pool = new PgPool({
        ...(connectionString ? { connectionString } : {}),
        host: cfg.host || (connectionString ? undefined : 'localhost'),
        port: cfg.port || (connectionString ? undefined : 5432),
        user: cfg.user || (connectionString ? undefined : 'postgres'),
        password: cfg.password ?? (connectionString ? undefined : ''),
        database: cfg.database || (connectionString ? undefined : 'openlog'),
        max: Number(cfg.max) || 10,
        idleTimeoutMillis: Number(cfg.idleTimeoutMillis) || 30_000,
        connectionTimeoutMillis: 5_000,
        // 连接池里出现的问题是异步事件，不能让它变成 uncaughtException
        allowExitOnIdle: false,
      });
      pool.on('error', (err) => console.error('[DB] PostgreSQL 连接池错误:', errorMessage(err)));
      // 立刻探活，连不上就别装作成功
      await pool.query('SELECT 1');
      rawDb = pool;
      dbType = 'postgres';
      db = withSlowLog(adaptPostgres(pool));
      console.log(`[DB] PostgreSQL connected: ${connectionString ? '(URL)' : `${cfg.host || 'localhost'}:${cfg.port || 5432}`} 连接池上限 ${(Number(cfg.max) || 10)}`);
    } catch (err) {
      failures.push(`PostgreSQL: ${errorMessage(err)}`);
      if (rawDb) { try { await rawDb.end(); } catch { /* 忽略 */ } }
      rawDb = null; db = null; dbType = null;
    }
  }

  if (!db && (type === 'mysql' || mysqlConfig)) {
    try {
      const cfg = mysqlConfig || {};
      const pool = mysql.createPool({
        ...(connectionString ? { uri: connectionString } : {}),
        host: cfg.host || 'localhost',
        port: cfg.port || 3306,
        user: cfg.user || 'root',
        password: cfg.password || '',
        database: cfg.database || 'openlog',
        waitForConnections: true,
        connectionLimit: Number(cfg.max) || 10,
        queueLimit: 0,
        connectTimeout: 5000,
      });
      await pool.query('SELECT 1');
      rawDb = pool;
      dbType = 'mysql';
      db = withSlowLog(adaptMySQL(pool));
      console.log(`[DB] MySQL connected: ${cfg.host || 'localhost'} 连接池上限 ${Number(cfg.max) || 10}`);
    } catch (err) {
      failures.push(`MySQL: ${errorMessage(err)}`);
      if (rawDb) { try { await rawDb.end(); } catch { /* 忽略 */ } }
      rawDb = null; db = null; dbType = null;
    }
  }

  if (!db && type && type !== 'sqlite') {
    // 显式指定了远程库却连不上：直接失败，不静默落回本地 SQLite
    throw new Error(`[DB] 指定的数据库不可用 → ${failures.join('; ') || `未知类型 ${type}`}`);
  }

  if (!db) {
    // 默认：SQLite
    try {
      mkdirSync(DATA_DIR, { recursive: true });
      const conn = new Database(SQLITE_PATH);
      conn.pragma('journal_mode = WAL');
      conn.pragma('foreign_keys = ON');
      // 1000 台场景写入更频繁，NORMAL 比默认 FULL 少一次 fsync，崩溃最多丢最后一个事务
      conn.pragma('synchronous = NORMAL');
      conn.pragma('busy_timeout = 5000');
      rawDb = conn;
      dbType = 'sqlite';
      db = withSlowLog(adaptSQLite(conn));
      console.log('[DB] SQLite initialized:', SQLITE_PATH);
    } catch (err) {
      throw new Error(`[DB] 无法初始化数据库: ${errorMessage(err)}`);
    }
  }

  if (explicit && dbType === 'sqlite' && type !== 'sqlite') {
    console.warn('[DB] ⚠️ 未检测到数据库配置，使用本地 SQLite');
  }

  /**
   * 迁移失败必须让整个模块回到「未初始化」状态。
   *
   * 复审发现的缺陷：`db` 在上面就赋值了，所以迁移抛错后 `isDbReady()` 仍是 true；
   * 更糟的是失败的连接被缓存着，同进程再次 `initDb()` 命中 `if (db) return db`，
   * **直接跳过那次没跑完的迁移** —— 于是应用带着半迁移的库继续跑。
   *
   * 这里的处理：
   *   · 关掉失败的连接（不留在池里）
   *   · 清空 db / rawDb / dbType（让 isDbReady() 说真话）
   *   · 原样抛出原错误（不包装成「未知错误」，否则排查时丢失信息）
   * 修好之后再次 initDb() 会重新建连、重新跑迁移。
   */
  try {
    await runMigrations();
    // kv 全量进内存：让 getKv 保持同步语义（异步适配器下也成立）
    await loadKvCache();
  } catch (err) {
    await discardFailedConnection();
    /**
     * 保留原始错误信息。`[DB] 迁移失败` 前缀只用于日志识别，
     * 原 error 挂到 `cause` 与 message 尾部，调用方与日志都能看到真因。
     */
    const wrapped = new Error(`[DB] 迁移失败，已回滚初始化状态: ${errorMessage(err)}`);
    wrapped.cause = err;
    wrapped.code = err?.code || 'DB_MIGRATION_FAILED';
    throw wrapped;
  }
  return db;
}

/**
 * 丢弃失败的连接并清空模块状态。
 *
 * 单独抽出来是因为它有两个调用场景：迁移失败、以及将来任何「初始化后段出错」。
 * 关闭动作要吞掉自身异常 —— 关不上也要把「清空状态」做完，
 * 否则会出现「连接关不掉、状态也没清」的更坏局面。
 */
async function discardFailedConnection() {
  const conn = rawDb;
  const type = dbType;
  rawDb = null;
  db = null;
  dbType = null;
  sqliteTxUsed = false;
  if (conn) {
    try {
      if (type === 'mysql' || type === 'postgres') await conn.end();
      else conn.close();
    } catch { /* 关闭失败不影响状态清理 */ }
  }
  try {
    if (sqliteTxConn) { sqliteTxConn.close(); }
  } catch { /* ignore */ }
  sqliteTxConn = null;
}

export function getDb() {
  if (!db) throw new Error('DB not initialized. Call initDb() first.');
  return db;
}

/**
 * 数据库是否已就绪。
 *
 * 启动时 initDb() 失败（比如 PG 密码不对）**不会**让进程退出，因为那会让
 * 容器在 --restart 策略下无限重启、日志被刷掉。但路由不能继续往下跑：
 * 以前 db 为 null 时每个 DB 路由都会抛 `Cannot read properties of null
 * (reading 'all')` 这种英文 TypeError，前端只看到一句莫名其妙的报错。
 *
 * 现在用它在 API 层统一返回 503 + 中文原因（见 server/index.js 的 DB 闸门）。
 */
export function isDbReady() {
  return Boolean(db);
}

export function getDbType() {
  return dbType;
}

/**
 * 原生连接 / 连接池（PG 的 Pool、SQLite 的 better-sqlite3 实例、MySQL 的 pool）。
 *
 * 为什么必须导出：监控的 DB 采样器要在**独立连接**上执行
 * `SET LOCAL statement_timeout`（会话级 SET 会污染池里其它请求），
 * 而适配层 `getDb()` 把这一层藏起来了。拿不到时返回 null，调用方要降级。
 */
/**
 * 在一个数据库事务里执行 `fn`。
 *
 * ## 两种方言的差别（复审发现的两个真实缺陷）
 *
 * **SQLite**：better-sqlite3 是**单连接**。并发时第二个 `BEGIN IMMEDIATE` 会报
 * `cannot start a transaction within a transaction` —— 之前就是这样，
 * 并发请求拿到的不是「业务冲突」而是一个驱动层错误。
 * 修法：**串行化**。SQLite 本来就只有一把写锁，排队是它的自然形态。
 * 排队在 `fn` 之外完成，所以两个请求是「先后各拿到一次冲突判定」，
 * 而不是「一起撞在 BEGIN 上」。
 *
 * **PG / MySQL**：`pool.query` 每次可能拿不同连接，`BEGIN` 与后续语句
 * 不在同一会话 → 事务根本不成立。
 * 修法：从池里 `connect()` 拿**同一个 client**，全程用它，最后 `release()`。
 *
 * ## 契约
 *
 * `fn(db)` 收到的 `db` 只有 `run/get/all`，且**都绑定在本事务的连接上**。
 * 事务内要读写的模块（如 `claimSubmission`）必须用这个传入的 `db`，
 * 不能自己去 `getDb()` —— 那会拿到池里的另一条连接，事务就散了。
 */
/**
 * 专用的 SQLite 事务连接（单例）。
 *
 * 与主连接**分开**是刻意的 —— 见 `withTransaction` 里的说明：
 * 同一连接上的事务会吞掉事务外的普通写入。
 *
 * pragma 与主连接保持一致（WAL / busy_timeout / foreign_keys），
 * 否则两边对锁与约束的预期不同，会出难查的差异。
 */
function getTxConnection() {
  if (!sqliteTxConn) {
    sqliteTxConn = new Database(SQLITE_PATH);
    sqliteTxConn.pragma('journal_mode = WAL');
    sqliteTxConn.pragma('foreign_keys = ON');
    sqliteTxConn.pragma('synchronous = NORMAL');
    sqliteTxConn.pragma('busy_timeout = 5000');
  }
  return sqliteTxConn;
}

/** 把同步的 better-sqlite3 连接包装成与 getDb() 相同的 async 形状 */
function wrapSqliteTx(conn) {
  return {
    async run(sql, ...params) {
      const r = conn.prepare(sql).run(...normalizeParams(params));
      return { changes: r.changes ?? 0, insertId: r.lastInsertRowid ?? null };
    },
    async get(sql, ...params) {
      return conn.prepare(sql).get(...normalizeParams(params)) || null;
    },
    async all(sql, ...params) {
      return conn.prepare(sql).all(...normalizeParams(params)) || [];
    },
  };
}

export async function withTransaction(fn) {
  const type = getDbType();

  if (type === 'sqlite') {
    /**
     * 串行队列：上一笔事务彻底结束（提交或回滚）之后才放行下一笔。
     * 用 Promise 链而不是信号量 —— 队列本身就是 1。
     */
    const prev = sqliteTxQueue;
    let release;
    sqliteTxQueue = new Promise((resolve) => { release = resolve; });
    await prev.catch(() => {});

    /**
     * **事务跑在自己的连接上，不用主连接。**
     *
     * 复审发现的问题：SQLite 主连接只有一个。事务里 `BEGIN` 之后，
     * 事务外的普通写入（走同一个 `getDb()`）会被卷进这笔事务 ——
     * 调用方拿到「写入成功」，随后事务 ROLLBACK，那条写入就无声消失了。
     *
     * 独立连接把两者彻底隔开：
     *   · 事务在 txConn 上 BEGIN/COMMIT/ROLLBACK
     *   · 普通写入走主连接，不受事务边界影响
     *   · 两者之间由 SQLite 的**文件写锁**保证互斥；busy_timeout 让主连接
     *     在事务持锁期间等待而不是立刻 SQLITE_BUSY
     */
    const conn = getTxConnection();
    sqliteTxUsed = true;
    const txDb = wrapSqliteTx(conn);
    try {
      conn.prepare('BEGIN IMMEDIATE').run();
      const out = await fn(txDb);
      conn.prepare('COMMIT').run();
      return out;
    } catch (err) {
      try { conn.prepare('ROLLBACK').run(); } catch { /* 回滚失败也要把原错误抛出去 */ }
      throw err;
    } finally {
      release();
    }
  }

  // PG / MySQL：必须绑定同一个 client
  const pool = getRawDb();
  if (!pool || typeof pool.connect !== 'function') {
    throw new Error(`withTransaction: ${type} 需要连接池的 connect()，当前不可用`);
  }
  const client = await pool.connect();
  /** 把 client 包装成与 getDb() 相同的 run/get/all 形状，且**全部走这条连接** */
  const wrap = {
    async run(sql, ...params) {
      const r = await client.query(toPgPlaceholders(sql), normalizeParams(params));
      return { changes: r.rowCount ?? 0, insertId: null };
    },
    async get(sql, ...params) {
      const r = await client.query(toPgPlaceholders(sql), normalizeParams(params));
      return r.rows?.[0] || null;
    },
    async all(sql, ...params) {
      const r = await client.query(toPgPlaceholders(sql), normalizeParams(params));
      return r.rows || [];
    },
  };
  try {
    await client.query('BEGIN');
    const out = await fn(wrap);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* 保留原错误 */ }
    throw err;
  } finally {
    client.release();
  }
}

export function getRawDb() {
  return rawDb;
}

/** SQLite 数据文件路径（WAL 大小要读 `-wal` 兄弟文件）。非 SQLite 返回 null。 */
export function getSqlitePath() {
  return dbType === 'sqlite' ? SQLITE_PATH : null;
}

/**
 * **初始化之前**就能拿到的 SQLite 路径（模块加载时按当时的 env 固定）。
 *
 * 为什么需要它：`getSqlitePath()` 在 `initDb()` 之前返回 null（dbType 还没设），
 * 调用方无法在「建库 + 跑迁移」之前核实目标是否是自己核准的那条路径 ——
 * 结果是路径不符也先把旧路径的库建出来、迁移跑完，再报错，**已经写进去了**。
 *
 * 有了这个函数，调用方可以在 initDb 之前比对：
 *   核准路径 !== getConfiguredSqlitePath() → 直接退出，一个字节都不写。
 *
 * 它返回的是**模块加载时**的值。若模块已被提前加载，这里就是那个旧值 ——
 * 这正是要暴露给调用方的事实。
 */
export function getConfiguredSqlitePath() {
  return SQLITE_PATH;
}

/**
 * 数据库概况（健康检查端点用）。
 *
 * 连接池水位直接反映「是不是把池打满了」：`waiting > 0` 持续出现说明池太小，
 * 得调 OPENLOG_PG_POOL_MAX。MySQL 的 mysql2 池把连接数组藏在 `pool.pool._allConnections`
 * 里，所以在 getDbInfo 里做了兜底读取。
 */
export function getDbInfo() {
  const info = { type: dbType || null, ready: Boolean(db) };
  if (!rawDb) return info;

  if (dbType === 'postgres') {
    info.dialect = 'postgresql';
    info.pool = {
      total: rawDb.totalCount ?? null,
      idle: rawDb.idleCount ?? null,
      waiting: rawDb.waitingCount ?? null,
      max: rawDb.options?.max ?? null,
    };
    info.host = rawDb.options?.host || (rawDb.options?.connectionString ? '(URL)' : null);
    info.database = rawDb.options?.database || null;
  } else if (dbType === 'mysql') {
    info.dialect = 'mysql';
    const inner = rawDb.pool || {};
    info.pool = {
      total: inner._allConnections?.length ?? null,
      idle: inner._freeConnections?.length ?? null,
      waiting: inner._connectionQueue?.length ?? null,
      max: inner.config?.connectionLimit ?? null,
    };
    info.host = inner.config?.host || null;
    info.database = inner.config?.database || null;
  } else if (dbType === 'sqlite') {
    info.dialect = 'sqlite';
    info.sqlite = { path: SQLITE_PATH };
    try {
      // 页面日志/库大小，方便判断要不要上 PG
      info.sqlite.fileSize = existsSync(SQLITE_PATH) ? statSync(SQLITE_PATH).size : null;
    } catch { /* 忽略 */ }
  }
  return info;
}

/**
 * 探活：执行一次最轻的查询，返回耗时。
 * 端点用它区分「进程活着但数据库断了」。
 */
export async function pingDb() {
  if (!db) return { ok: false, error: '数据库未初始化' };
  const started = Date.now();
  try {
    if (dbType === 'postgres' || dbType === 'mysql') {
      await db.get('SELECT 1 AS ok');
    } else {
      db.get('SELECT 1 AS ok');
    }
    return { ok: true, latencyMs: Date.now() - started };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - started, error: errorMessage(err) };
  }
}

// ─── 迁移 ─────────────────────────────────────────────────────────────────

/**
 * 各方言的类型/默认值映射。
 *
 * 差异点（踩过才知道）：
 *  - 时间戳用「秒」存整数：SQLite INTEGER、PG/MySQL BIGINT（INTEGER 32 位会在 2038 溢出）
 *  - 默认值：SQLite `strftime('%s','now')`、PG `EXTRACT(EPOCH FROM now())::BIGINT`、MySQL `UNIX_TIMESTAMP()`
 *  - MySQL 的 TEXT 不能直接做主键 → 主键/键列用 VARCHAR
 *  - JSON：PG 用 JSONB（可索引）、MySQL/SQLite 用 JSON
 */
export function schemaDialect(type) {
  if (type === 'postgres') {
    return {
      id: 'TEXT', key: 'TEXT', text: 'TEXT', json: 'JSONB', epoch: 'BIGINT',
      now: 'EXTRACT(EPOCH FROM now())::BIGINT',
    };
  }
  if (type === 'mysql') {
    return {
      id: 'VARCHAR(64)', key: 'VARCHAR(191)', text: 'LONGTEXT', json: 'JSON', epoch: 'BIGINT',
      now: 'UNIX_TIMESTAMP()',
    };
  }
  return {
    id: 'TEXT', key: 'TEXT', text: 'TEXT', json: 'JSON', epoch: 'INTEGER',
    now: "strftime('%s', 'now')",
  };
}

/** 建表/建索引：方言化 DDL（纯函数，便于测试生成结果） */
export function buildSchemaSql(type) {
  const d = schemaDialect(type);
  const statements = [];

  statements.push(`
    CREATE TABLE IF NOT EXISTS machines (
      id ${d.id} PRIMARY KEY,
      type ${d.text} NOT NULL DEFAULT 'local',
      name ${d.text} NOT NULL,
      host ${d.text},
      port INTEGER,
      ssh_user ${d.text},
      log_path ${d.text},
      created_at ${d.epoch} DEFAULT (${d.now}),
      updated_at ${d.epoch} DEFAULT (${d.now})
    )
  `);

  statements.push(`
    CREATE TABLE IF NOT EXISTS log_records (
      id ${d.id} PRIMARY KEY,
      machine_id ${d.text} NOT NULL,
      source_type ${d.text} NOT NULL,
      source_name ${d.text} NOT NULL,
      content ${d.text} NOT NULL,
      severity ${d.text} NOT NULL DEFAULT 'error',
      timestamp ${d.epoch},
      parsed ${d.json},
      created_at ${d.epoch} DEFAULT (${d.now}),
      FOREIGN KEY (machine_id) REFERENCES machines(id) ON DELETE CASCADE
    )
  `);

  statements.push(`
    CREATE TABLE IF NOT EXISTS analysis_records (
      id ${d.id} PRIMARY KEY,
      log_record_id ${d.text} NOT NULL,
      machine_id ${d.text} NOT NULL,
      diagnosis ${d.text} NOT NULL,
      suggestion ${d.text},
      severity ${d.text},
      model ${d.text},
      token_used INTEGER,
      created_at ${d.epoch} DEFAULT (${d.now}),
      FOREIGN KEY (log_record_id) REFERENCES log_records(id) ON DELETE CASCADE,
      FOREIGN KEY (machine_id) REFERENCES machines(id) ON DELETE CASCADE
    )
  `);

  statements.push(`
    CREATE TABLE IF NOT EXISTS alert_configs (
      id ${d.id} PRIMARY KEY,
      machine_id ${d.text} NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      patterns ${d.text} NOT NULL DEFAULT '*.log',
      severity_filter ${d.text} DEFAULT 'error',
      cooldown_minutes INTEGER DEFAULT 5,
      webhook_url ${d.text},
      created_at ${d.epoch} DEFAULT (${d.now}),
      updated_at ${d.epoch} DEFAULT (${d.now}),
      FOREIGN KEY (machine_id) REFERENCES machines(id) ON DELETE CASCADE
    )
  `);

  statements.push(`
    CREATE TABLE IF NOT EXISTS kv_store (
      key ${d.key} PRIMARY KEY,
      value ${d.text} NOT NULL,
      updated_at ${d.epoch} DEFAULT (${d.now})
    )
  `);

  statements.push(`
    CREATE TABLE IF NOT EXISTS skills (
      id ${d.id} PRIMARY KEY,
      name ${d.text} NOT NULL,
      command ${d.text} NOT NULL,
      description ${d.text} DEFAULT '',
      content ${d.text} DEFAULT '',
      category ${d.text} DEFAULT '通用',
      is_default INTEGER DEFAULT 0,
      created_at ${d.epoch} DEFAULT (${d.now}),
      updated_at ${d.epoch} DEFAULT (${d.now})
    )
  `);

  /**
   * 用户与角色。
   *
   * 和其它表一起在这里建，而不是在 auth 模块里另起一轮 DDL —— 原因是
   * 多个进程（测试并行、蓝绿部署）同时启动时，独立的一轮建表会额外抢
   * SQLite 写锁（busy_timeout 5s），把启动拖长到超时。
   * 并入统一建表流程后，锁竞争窗口和原来一样。
   */
  statements.push(`
    CREATE TABLE IF NOT EXISTS app_users (
      id ${d.id} PRIMARY KEY,
      username ${d.text} NOT NULL UNIQUE,
      display_name ${d.text} NOT NULL DEFAULT '',
      password_hash ${d.text} NOT NULL,
      role ${d.text} NOT NULL DEFAULT 'viewer',
      org_id ${d.text},
      type ${d.text} NOT NULL DEFAULT 'human',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at ${d.epoch} DEFAULT (${d.now}),
      updated_at ${d.epoch} DEFAULT (${d.now}),
      last_login_at ${d.epoch}
    )
  `);

  statements.push(`
    CREATE TABLE IF NOT EXISTS app_orgs (
      id ${d.id} PRIMARY KEY,
      name ${d.text} NOT NULL UNIQUE,
      description ${d.text} DEFAULT '',
      can_apply INTEGER NOT NULL DEFAULT 0,
      created_at ${d.epoch} DEFAULT (${d.now})
    )
  `);

  /**
   * 算力申请单。
   *
   * 为什么要落库而不是直接建单：申请是「有人要、有人批」的流程，
   * 必须留下谁申请的、谁批的、批了多少。直接建单就没有这条链。
   *
   * 状态机：pending → approved / rejected。approved 之后再改单要重新走一遍。
   */
  statements.push(`
    CREATE TABLE IF NOT EXISTS app_requests (
      id ${d.id} PRIMARY KEY,
      user_id ${d.id} NOT NULL,
      org_id ${d.id},
      title ${d.text} NOT NULL,
      purpose ${d.text} DEFAULT '',
      replicas INTEGER NOT NULL DEFAULT 1,
      gpu INTEGER NOT NULL DEFAULT 1,
      cpu INTEGER NOT NULL DEFAULT 8,
      memory INTEGER NOT NULL DEFAULT 64,
      hours INTEGER,
      priority INTEGER NOT NULL DEFAULT 0,
      status ${d.text} NOT NULL DEFAULT 'pending',
      reviewer_id ${d.id},
      review_note ${d.text},
      created_at ${d.epoch} DEFAULT (${d.now}),
      reviewed_at ${d.epoch},
      user_seen_at ${d.epoch},
      workload_id ${d.text},
      create_error ${d.text},
      output_path ${d.text},
      expires_at INTEGER,
      image ${d.text} DEFAULT '',
      template_id ${d.text} DEFAULT '',
      command ${d.text} DEFAULT '',
      input_path ${d.text} DEFAULT '',
      mount_ids ${d.text} DEFAULT '',
      spec_version INTEGER NOT NULL DEFAULT 0,
      approved_spec ${d.text} DEFAULT '',
      priority_level ${d.text} DEFAULT 'P1',
      quota_id ${d.text},
      gpu_type ${d.text}
    )
  `);

  /**
   * 审批动作流水（P0 产品意见）：只追加、不改写。
   *
   * app_requests 只存「当前态」；审批被驳回后重提、创建失败回滚、撤回都
   * 会覆盖/删除当前态，历史动作就丢了。这张表记「谁在什么时候做了什么」：
   *   submit / approve / reject / expire / withdraw / create_ok / create_fail / rollback
   * actor_name 存当时的姓名快照（用户改名也不影响历史）。
   */
  statements.push(`
    CREATE TABLE IF NOT EXISTS app_request_events (
      id ${d.id} PRIMARY KEY,
      request_id ${d.id} NOT NULL,
      action ${d.key} NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      actor_id ${d.id},
      actor_name ${d.text} DEFAULT '',
      at ${d.epoch} DEFAULT (${d.now}),
      note ${d.text} DEFAULT '',
      from_status ${d.text} DEFAULT '',
      to_status ${d.text} DEFAULT '',
      workload_id ${d.text},
      error_code ${d.text} DEFAULT '',
      error_message ${d.text} DEFAULT '',
      advice_id ${d.text}
    )
  `);

  /**
   * AI 意见快照（E）：只追加，不覆盖旧记录。
   * id 是每条 run 的 UUID（PK）；request_id 指向申请；seq 为每申请内单调序号（同秒多次也稳定选最新）。
   * input_hash 由服务端用 canonicalAdviceInput 计算（不接受客户端自报），审批时与最终快照比对。
   */
  statements.push(`
    CREATE TABLE IF NOT EXISTS app_request_advice_runs (
      id ${d.id} PRIMARY KEY,
      request_id ${d.id} NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      stage ${d.text} NOT NULL DEFAULT 'review',
      actor_id ${d.id},
      actor_name ${d.text} DEFAULT '',
      at ${d.epoch} DEFAULT (${d.now}),
      provider ${d.text} DEFAULT '',
      model ${d.text} DEFAULT '',
      prompt_version ${d.text} DEFAULT '',
      input_hash ${d.text} DEFAULT '',
      spec_version INTEGER NOT NULL DEFAULT 0,
      verdict ${d.text} DEFAULT '',
      reason ${d.text} DEFAULT '',
      checks ${d.json},
      admission ${d.json},
      advice_text ${d.text} DEFAULT '',
      advice_text_truncated INTEGER NOT NULL DEFAULT 0,
      model_error ${d.text} DEFAULT ''
    )
  `);

  /**
   * 内置角色的权限覆盖。
   *
   * 内置角色（admin/operator/viewer/applicant）的默认权限写在代码里，
   * 但部署之间的差异是真实的：有的团队要 admin 也能提交申请，
   * 有的要 operator 不能停训练。所以允许 root 覆盖**单个内置角色**的权限集合。
   *
   * 安全边界：root 自己的权限不参与覆盖（root 是身份不是权限集合），
   * 且任何覆盖都不能包含 root-only 权限点。
   */
  statements.push(`
    CREATE TABLE IF NOT EXISTS app_role_permissions (
      role ${d.key} PRIMARY KEY,
      permissions ${d.text} NOT NULL DEFAULT '[]',
      updated_at ${d.epoch} DEFAULT (${d.now})
    )
  `);

  statements.push(`
    CREATE TABLE IF NOT EXISTS app_roles (
      id ${d.id} PRIMARY KEY,
      name ${d.text} NOT NULL UNIQUE,
      description ${d.text} DEFAULT '',
      permissions ${d.text} NOT NULL DEFAULT '[]',
      created_at ${d.epoch} DEFAULT (${d.now})
    )
  `);

  /**
   * 受控挂载（NAS/OSS）。**独立表，不进 app_requests**。
   *
   * 为什么要独立：挂载可被多条申请复用，且含连接配置与凭据引用。
   * 与业务表分离后，才能保证「申请 / 日志 / 模型输入永远查不到连接参数」。
   *
   * `credential_ref` 只存引用键（指向环境变量或密钥库），不存明文。
   * `container_path` 是容器内挂载点 —— 校验输出路径归属靠它，不是靠 URI。
   * `config_version` 用于「配置变更须重新复核」的判定。
   */
  statements.push(`
    CREATE TABLE IF NOT EXISTS app_mounts (
      id ${d.id} PRIMARY KEY,
      name ${d.text} NOT NULL,
      kind ${d.text} NOT NULL DEFAULT 'nas',
      uri ${d.text} DEFAULT '',
      container_path ${d.text} NOT NULL DEFAULT '',
      config_json ${d.text} DEFAULT '',
      credential_ref ${d.text} DEFAULT '',
      scope_type ${d.text} NOT NULL DEFAULT 'global',
      scope_id ${d.text} DEFAULT '',
      writable INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 0,
      config_version INTEGER NOT NULL DEFAULT 1,
      created_at ${d.epoch} DEFAULT (${d.now}),
      updated_at ${d.epoch} DEFAULT (${d.now})
    )
  `);

  /**
   * 提交记录（原子防重与对账）。
   *
   * 状态：submitting → submitted / failed / unconfirmed
   *
   * **跨版本防重靠数据库约束，不靠「先查询再插入」**（v3 派单明确要求）：
   * 下面的部分唯一索引保证「同一 request_id 至多一条活跃记录」，
   * 活跃 = submitting / submitted / unconfirmed（failed 不算活跃，可重试）。
   * 「改 spec_version 想绕过」在数据库层就被拦住。
   */
  statements.push(`
    CREATE TABLE IF NOT EXISTS app_submissions (
      id ${d.id} PRIMARY KEY,
      request_id ${d.id} NOT NULL,
      spec_version INTEGER NOT NULL DEFAULT 0,
      state ${d.text} NOT NULL DEFAULT 'submitting',
      workload_id ${d.text} DEFAULT '',
      client_token ${d.text} NOT NULL DEFAULT '',
      attempt INTEGER NOT NULL DEFAULT 1,
      started_at ${d.epoch} DEFAULT (${d.now}),
      settled_at ${d.epoch},
      reconciled_at ${d.epoch},
      error_code ${d.text} DEFAULT '',
      error_text ${d.text} DEFAULT ''
    )
  `);

  /**
   * 部分唯一索引：同一申请至多一条「活跃」提交记录。
   *
   * failed 被排除 —— 它表示云端明确未受理，允许按原批准版本重试。
   * 其余三态都算活跃：有 JobId 的不能再发，待确认的必须先对账。
   */
  statements.push(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_app_submissions_active
      ON app_submissions (request_id)
      WHERE state IN ('submitting', 'submitted', 'unconfirmed')
  `);

  statements.push(`
    CREATE INDEX IF NOT EXISTS idx_app_submissions_request
      ON app_submissions (request_id, spec_version)
  `);

  /**
   * 日报留痕（C 批）。
   *
   * 每天 9:00 的 PAI 日报 / DSW 日报此前只写日志或发 webhook —— 页面查不到历史。
   * 这里落库：`kind` = pai | dsw，`day` = 北京时间 YYYY-MM-DD，
   * **同一 (kind, day) 只保留一条**（覆盖）—— 9:00 定时与手动生成可能都跑一次，
   * 存两份几乎相同的 markdown 只会让历史列表出现重复项。
   *
   * kind/day 用 `d.key`（MySQL 的 TEXT 不能做唯一索引的一部分）；markdown 用 `d.text`。
   */
  statements.push(`
    CREATE TABLE IF NOT EXISTS pai_daily_reports (
      id ${d.id} PRIMARY KEY,
      kind ${d.key} NOT NULL,
      day ${d.key} NOT NULL,
      quota ${d.key} NOT NULL DEFAULT '',
      title ${d.text} DEFAULT '',
      markdown ${d.text} NOT NULL DEFAULT '',
      created_at ${d.epoch} DEFAULT (${d.now}),
      updated_at ${d.epoch} DEFAULT (${d.now})
    )
  `);
  statements.push(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_pai_daily_reports_kind_day_quota
      ON pai_daily_reports (kind, day, quota)
  `);
  statements.push(`
    CREATE INDEX IF NOT EXISTS idx_pai_daily_reports_day
      ON pai_daily_reports (day DESC)
  `);


  /**
   * 实例的 pod 历史（批 3）：`instance_id -> pod_name -> [first,last]`。
   *
   * 为什么单独一张表：TSDB 的序列标签是序列级、不是点级 ——
   * 把 pod 写进 `pai_dsw_gpu_utilization` 的标签，30 天 8 个 pod 会把一个实例裂成 8 条序列。
   * 但管理员会问「历史 pod 呢」——所以另存这张轻量表（每个 pod 一行）。
   *
   * 回填脚本从「点上的 pod 字段」聚合 min/max ts；实时采集器用 GetInstance.PodName upsert。
   * 主键 (instance_id, pod_name)：同一 pod 只一行，min/max 只增不减。
   */
  statements.push(`
    CREATE TABLE IF NOT EXISTS pai_instance_pods (
      instance_id ${d.key} NOT NULL,
      pod_name ${d.key} NOT NULL,
      first_seen_ms ${d.epoch} NOT NULL,
      last_seen_ms ${d.epoch} NOT NULL,
      updated_at ${d.epoch} DEFAULT (${d.now}),
      PRIMARY KEY (instance_id, pod_name)
    )
  `);


  return statements;
}

const CREATE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_log_records_machine ON log_records(machine_id)`,
  `CREATE INDEX IF NOT EXISTS idx_log_records_timestamp ON log_records(timestamp)`,
  `CREATE INDEX IF NOT EXISTS idx_analysis_records_log ON analysis_records(log_record_id)`,
  `CREATE INDEX IF NOT EXISTS idx_app_users_username ON app_users(username)`,
  `CREATE INDEX IF NOT EXISTS idx_app_users_org ON app_users(org_id)`,
  `CREATE INDEX IF NOT EXISTS idx_app_requests_status ON app_requests(status)`,
  `CREATE INDEX IF NOT EXISTS idx_app_requests_user ON app_requests(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_app_request_events_request ON app_request_events(request_id, at)`,
  `CREATE INDEX IF NOT EXISTS idx_app_request_advice_runs_request ON app_request_advice_runs(request_id, seq)`,
];

// ─── 幂等补列（先探测，绝不盲改）──────────────────────────────────────────────
//
// 老写法是「先执行 ALTER，报错就当列已存在」（try/catch 空块）。
// 后果：PostgreSQL 每次启动都会在**服务端日志**里刷两条
//   ERROR: column "content" of relation "skills" already exists
// 每次重启两条，既污染 openlog-pg 的日志，也会被容器 LogWatch 当成 ERROR 采成告警
// —— 幂等迁移不该产生噪声。
//
// 现在分两步：先按方言探测已有列名（information_schema / PRAGMA table_info），
// 只对**确实缺失**的列生成 ALTER。探测失败也不许让启动失败：按「本次跳过」处理，
// 只记一次 warn。

/**
 * 生成「探测某张表已有列名」的查询语句。
 *
 * @param {'sqlite'|'postgres'|'mysql'} dbType 数据库方言
 * @param {string} [tableName='skills'] 表名
 * @returns {string} 一条只读查询；结果行交给 columnNamesFromProbe 归一化
 */
export function columnProbeSql(dbType, tableName = 'skills') {
  const table = String(tableName || 'skills').replace(/'/g, "''");
  if (dbType === 'postgres') {
    // 限定 current_schema()：同一个库里可能有多套 schema 各有一张同名表，
    // 不加限定会把别的 schema 的列当成「已存在」而漏补。
    return `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${table}'`;
  }
  if (dbType === 'mysql') {
    // MySQL 的 information_schema 是全局的，必须用 DATABASE() 限定当前库，
    // 否则同一实例里别的库有同名表时探测结果会串。
    return `SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = '${table}'`;
  }
  return `PRAGMA table_info(${table})`;
}

/**
 * 把三种方言的探测结果行归一化成「列名数组」。
 *
 * SQLite 的 PRAGMA 返回 `{ cid, name, type … }`；PG/MySQL 走列名，
 * 而且 MySQL 的 information_schema 列在结果里大小写不固定，所以三个键都认。
 *
 * @param {'sqlite'|'postgres'|'mysql'} dbType 数据库方言
 * @param {Array<object|string>} rows 探测查询返回的行
 * @returns {string[]} 归一化后的列名（不可用的行直接跳过）
 */
export function columnNamesFromProbe(dbType, rows) {
  const list = Array.isArray(rows) ? rows : [];
  const names = [];
  for (const row of list) {
    if (typeof row === 'string' && row) { names.push(row); continue; }
    if (!row || typeof row !== 'object') continue;
    const name = row.name ?? row.column_name ?? row.COLUMN_NAME ?? row.Field ?? row.FIELD;
    if (name) names.push(String(name));
  }
  return names;
}

/**
 * 纯函数：wanted 里哪些列在 existing 里还没有。
 *
 * 比较用小写：PG / MySQL 对未加引号的标识符一律折叠成小写，SQLite 的标识符
 * 本身大小写不敏感，所以 `CONTENT` 与 `content` 必须算同一列（否则会重复 ALTER 报错）。
 *
 * @param {string[]} existingNames 探测到的已有列名
 * @param {string[]} wantedNames 期望存在的列名
 * @returns {string[]} 缺失的列名（保持 wantedNames 的顺序，重复项只留一个）
 */
export function missingColumns(existingNames, wantedNames) {
  const existing = new Set();
  for (const raw of Array.isArray(existingNames) ? existingNames : []) {
    const key = String(raw ?? '').trim().toLowerCase();
    if (key) existing.add(key);
  }
  const seen = new Set();
  const missing = [];
  for (const raw of Array.isArray(wantedNames) ? wantedNames : []) {
    const name = String(raw ?? '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (existing.has(key) || seen.has(key)) continue;
    seen.add(key);
    missing.push(name);
  }
  return missing;
}

/**
 * 生成一条 ADD COLUMN 语句（全文件唯一拼 ALTER 的地方）。
 *
 * @param {string} table 表名
 * @param {string} column 列名
 * @param {string} definition 方言化列定义（类型 + 默认值）
 * @returns {string} 单条 ALTER 语句
 */
export function addColumnSql(table, column, definition) {
  return `ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`;
}

/**
 * skills 表需要补齐的列（方言差异只在这里说一次）。
 *
 * MySQL 的 TEXT/LONGTEXT 不接受字面量 DEFAULT（5.7 直接报错，8.0.13 起只支持表达式默认），
 * 所以 MySQL 不补默认值；该列由 createSkill 始终写入 `content || ''`，不会留 NULL。
 *
 * @param {'sqlite'|'postgres'|'mysql'} dbType 数据库方言
 * @returns {Array<{ name: string, definition: string }>} 期望存在的列及列定义
 */
export function skillsColumnSpecs(dbType) {
  const d = schemaDialect(dbType);
  const contentDefinition = dbType === 'mysql' ? d.text : `${d.text} DEFAULT ''`;
  return [
    { name: 'content', definition: contentDefinition },
    { name: 'is_default', definition: 'INTEGER DEFAULT 0' },
  ];
}

/**
 * 纯函数：根据已有列名算出本次需要执行的 ALTER 语句。
 *
 * 列都在 → 返回空数组（零语句，零报错）；缺哪列生成哪条。
 *
 * @param {'sqlite'|'postgres'|'mysql'} dbType 数据库方言
 * @param {string} table 表名
 * @param {Array<{ name: string, definition: string }>} specs 期望的列
 * @param {string[]} existingNames 探测到的已有列名
 * @returns {string[]} 需要执行的 ALTER 语句（顺序与 specs 一致）
 */
export function planAddColumnSql(dbType, table, specs, existingNames) {
  const list = (Array.isArray(specs) ? specs : []).filter(s => s && s.name);
  const missing = new Set(missingColumns(existingNames, list.map(s => s.name)));
  const statements = [];
  for (const spec of list) {
    if (!missing.has(spec.name)) continue;
    statements.push(addColumnSql(table, spec.name, spec.definition));
  }
  return statements;
}

/**
 * 幂等补列：探测 → 算差集 → 只对缺失的列执行 ALTER。
 *
 * 语义要求（比正确性更重要）：**任何异常都不许让启动失败**。
 *  - 探测失败（权限不足 / 表还不存在 / 方言不支持）→ 记一次 warn，本次跳过补列；
 *  - 单条 ALTER 失败（并发启动抢着建）→ 收集起来最后记一次 warn，继续往下走。
 *
 * @param {{
 *   db: any,
 *   dbType: 'sqlite'|'postgres'|'mysql',
 *   table?: string,
 *   specs?: Array<{ name: string, definition: string }>,
 *   logger?: { warn: (msg: string) => void },
 * }} opts db 为适配层（需要 all/exec），logger 默认 console
 * @returns {Promise<{
 *   probed: boolean, existing: string[], missing: string[],
 *   added: string[], skipped?: string, error?: string,
 * }>} probed=false 表示探测失败；added 为实际成功补上的列
 */
export async function ensureColumns({
  db: conn, dbType: type, table = 'skills', specs = null, logger = console,
} = {}) {
  const columns = (Array.isArray(specs) ? specs : skillsColumnSpecs(type)).filter(s => s && s.name);
  const result = { probed: false, existing: [], missing: [], added: [] };

  let rows;
  try {
    // SQLite 适配层是同步的，PG/MySQL 是异步的 —— Promise.resolve 把两种都抹平
    rows = await Promise.resolve(conn.all(columnProbeSql(type, table)));
  } catch (err) {
    result.skipped = 'probe-failed';
    result.error = errorMessage(err);
    logger.warn(`[DB] ${table} 列探测失败，本次跳过补列: ${result.error}`);
    return result;
  }

  result.probed = true;
  result.existing = columnNamesFromProbe(type, rows);
  if (result.existing.length === 0) {
    // 空结果通常意味着表不在当前 schema/库里：这时盲目 ALTER 会造出另一种错，
    // 直接跳过并提示，让建表那条链自己去报真正的错。
    result.skipped = 'no-columns';
    logger.warn(`[DB] ${table} 未探测到任何列，本次跳过补列`);
    return result;
  }

  const missing = missingColumns(result.existing, columns.map(s => s.name));
  result.missing = missing;
  const statements = planAddColumnSql(type, table, columns, result.existing);
  const errors = [];
  for (let i = 0; i < statements.length; i += 1) {
    try {
      await Promise.resolve(conn.exec(statements[i]));
      result.added.push(missing[i]);
    } catch (err) {
      errors.push(`${missing[i]}: ${errorMessage(err)}`);
    }
  }
  if (errors.length) {
    result.error = errors.join('; ');
    logger.warn(`[DB] ${table} 补列失败（服务继续启动）: ${result.error}`);
  }
  return result;
}

/**
 * 日志持久化约定的「本地文件」虚拟主机 id。
 *
 * 为什么 db 层要认识这个常量：`log_records.machine_id` 是指向 `machines(id)` 的
 * 硬外键，而采集侧（server/index.js 的 saveLog）一直写的是 `machine_id: 'default'`。
 * 两边各写各的字符串、库里又没有这一行，结果就是**所有**持久化插入都被外键拒掉，
 * 而且只体现在一条 console.warn 里（P0-2）。把 id 定义在这一层，播种也在这里做，
 * 任何调用 initDb() 的进程都不会再踩这个坑。
 */
export const DEFAULT_LOCAL_MACHINE_ID = 'default';
export const DEFAULT_LOCAL_MACHINE_NAME = '本地日志文件';

/**
 * 方言化的「确保默认 machines 行存在」SQL（纯函数，便于断言生成结果）。
 *
 * 三方言写法不同，但语义一致 = INSERT ... ON CONFLICT DO NOTHING：
 *  - SQLite：`INSERT OR IGNORE`
 *  - PostgreSQL：`ON CONFLICT (id) DO NOTHING`
 *  - MySQL：`INSERT IGNORE`
 * 之所以不用 `INSERT ... WHERE NOT EXISTS`：并发下会互相竞争，ON CONFLICT 交给库解决。
 */
export function defaultMachineSeedSql(type, { id = DEFAULT_LOCAL_MACHINE_ID, name = DEFAULT_LOCAL_MACHINE_NAME } = {}) {
  const head = type === 'sqlite'
    ? 'INSERT OR IGNORE INTO machines (id, type, name) VALUES (?, ?, ?)'
    : type === 'mysql'
      ? 'INSERT IGNORE INTO machines (id, type, name) VALUES (?, ?, ?)'
      : 'INSERT INTO machines (id, type, name) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING';
  return { sql: head, params: [id, 'local', name] };
}

async function runMigrations() {
  if (!db) return;

  // 测试注入点：抛错即模拟「迁移中途失败」（生产上不会设置）
  if (typeof migrationFailureInjector === "function") {
    await migrationFailureInjector({ db, dbType });
  }

  // 多配额（第 3 步）：老库 pai_daily_reports 可能缺 quota 列 —— 在 buildSchemaSql 创建
  // 新唯一索引 (kind, day, quota) 之前先补列；新库探测不到表会跳过，随后建表即可。
  const dq = schemaDialect(dbType);
  await ensureColumns({
    db, dbType, table: 'pai_daily_reports',
    specs: [{ name: 'quota', definition: `${dq.key} NOT NULL DEFAULT ''` }],
  });

  // 建表（逐条 exec：PostgreSQL 的多语句只在不带参数时可用，但单条更好定位错误）
  for (const sql of buildSchemaSql(dbType)) {
    await db.exec(sql);
  }

  // 多配额：老唯一索引 (kind, day) 会挡住「同一时刻两配额两份日报」→ 删掉，换 (kind, day, quota)
  try {
    await db.exec(dbType === 'mysql'
      ? 'DROP INDEX uq_pai_daily_reports_kind_day ON pai_daily_reports'
      : 'DROP INDEX IF EXISTS uq_pai_daily_reports_kind_day');
  } catch { /* 索引不存在 / 已删 */ }

  // 索引：MySQL 不支持 CREATE INDEX IF NOT EXISTS，统一用 try/catch 兜住「已存在」
  for (const sql of CREATE_INDEXES) {
    try { await db.exec(sql); } catch { /* 已存在 */ }
  }

  // 兼容旧数据：补列。先探测再决定，缺哪列补哪列（各库都不支持 ADD COLUMN IF NOT EXISTS）
  await ensureColumns({ db, dbType });

  /**
   * app_users 的增量列。
   *
   * 这张表比 skills 晚引入，早期库里的 admin 账号没有 org_id / type。
   * 不补的话，老部署升级后登录会报「列不存在」。
   * 用同一套「先探测再补」的机制，避免每次启动刷 ALTER 报错。
   */
  const d = schemaDialect(dbType);
  await ensureColumns({
    db, dbType, table: 'app_users',
    specs: [
      { name: 'org_id', definition: d.text },
      { name: 'type', definition: `${d.text} DEFAULT 'human'` },
    ],
  });

  // app_orgs / app_requests 也会随功能演进加列：同样「先探测再补」，
  // 否则老库升级后 UPDATE 会因缺列失败（表已存在时 CREATE TABLE IF NOT EXISTS 不会加列）。
  await ensureColumns({
    db, dbType, table: 'app_orgs',
    specs: [{ name: 'can_apply', definition: 'INTEGER NOT NULL DEFAULT 0' }],
  });

  await ensureColumns({
    db, dbType, table: 'app_requests',
    specs: [
      { name: 'user_seen_at', definition: 'INTEGER' },
      { name: 'workload_id', definition: d.text },
      { name: 'create_error', definition: d.text },
      { name: 'output_path', definition: d.text },
      { name: 'expires_at', definition: 'INTEGER' },
      { name: 'image', definition: d.text },
      { name: 'template_id', definition: d.text },
      { name: 'command', definition: d.text },
      { name: 'input_path', definition: d.text },
      { name: 'mount_ids', definition: d.text },
      { name: 'spec_version', definition: 'INTEGER DEFAULT 0' },
      { name: 'approved_spec', definition: d.text },
      /**
       * 优先级等级 P0/P1/P2（规则 v0.4 R2/R5）。
       *
       * **DEFAULT 'P1' 就是迁移策略**：老数据一律填 P1，不按旧的 `priority`（boolean）
       * 推断 —— 那个字段只是一个从未参与任何判定的复选框，
       * 用它追授「可进 16 卡区」的资格，等于让历史遗留的真假值决定今天的权限。
       * 若管理员日后确认当年勾选过的人应视为 P0，那是一次显式的数据迁移，单独做、单独审计。
       */
      { name: 'priority_level', definition: `${d.text} DEFAULT 'P1'` },
      /** 申请时的作业配额快照（多配额守卫）：新请求提交时写入；旧请求可空 */
      { name: 'quota_id', definition: d.text },
      { name: 'gpu_type', definition: d.text },
    ],
  });

  await ensureColumns({
    db, dbType, table: 'app_request_events',
    specs: [{ name: 'advice_id', definition: d.text }],
  });

  // 播种默认 machines 行：machines 表刚建好时是空的，而 log_records 的
  // machine_id 外键要求它存在。失败只 warn —— 播种失败不该让启动失败，
  // 运行时 server/index.js 的 ensureLogPersistenceMachine 还会再补一次。
  try {
    const seed = defaultMachineSeedSql(dbType);
    await Promise.resolve(db.run(seed.sql, seed.params));
  } catch (err) {
    console.warn('[DB] 播种默认 machines 记录失败（日志持久化可能被外键拒绝）:', errorMessage(err));
  }
}

// ─── CRUD helpers ────────────────────────────────────────────────────────────

export function upsertMachine(machine) {
  const now = Math.floor(Date.now() / 1000);
  return db.run(
    `INSERT INTO machines (id, type, name, host, port, ssh_user, log_path, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       type=excluded.type, name=excluded.name, host=excluded.host,
       port=excluded.port, ssh_user=excluded.ssh_user, log_path=excluded.log_path,
       updated_at=excluded.updated_at`,
    [machine.id, machine.type, machine.name, machine.host, machine.port,
     machine.ssh_user, machine.log_path, now]
  );
}

export function getMachine(id) {
  return db.get(`SELECT * FROM machines WHERE id = ?`, id);
}

export function listMachines() {
  return db.all(`SELECT * FROM machines ORDER BY created_at DESC`);
}

export function deleteMachine(id) {
  return db.run(`DELETE FROM machines WHERE id = ?`, id);
}

export function insertLogRecord(record) {
  return db.run(
    `INSERT INTO log_records (id, machine_id, source_type, source_name, content, severity, timestamp, parsed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [record.id, record.machine_id, record.source_type, record.source_name,
     record.content, record.severity, record.timestamp, record.parsed ? JSON.stringify(record.parsed) : null]
  );
}

export function listLogRecords({ machine_id, severity, limit = 100, offset = 0 } = {}) {
  let sql = `SELECT * FROM log_records WHERE 1=1`;
  const params = [];
  if (machine_id) { sql += ` AND machine_id = ?`; params.push(machine_id); }
  if (severity) { sql += ` AND severity = ?`; params.push(severity); }
  sql += ` ORDER BY timestamp DESC LIMIT ? OFFSET ?`;
  params.push(limit, offset);
  return db.all(sql, ...params);
}

export function insertAnalysis(record) {
  return db.run(
    `INSERT INTO analysis_records (id, log_record_id, machine_id, diagnosis, suggestion, severity, model, token_used)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [record.id, record.log_record_id, record.machine_id, record.diagnosis,
     record.suggestion, record.severity, record.model, record.token_used]
  );
}

/**
 * 清理过期记录（保留策略）。
 *
 * 之前 logPersistenceMaxAge（默认 7 天）只在手动 `DELETE /api/logs/history` 时生效，
 * 没有任何定时任务 —— 开了持久化 + 几千台机器时，log_records 会无上限增长，
 * 最终把磁盘和查询都拖死。这个函数给后台维护任务调用。
 *
 * @param {{ logDays?: number, analysisDays?: number }} [opts]
 * @returns {Promise<{ logs:number, analyses:number }>}
 */
export async function pruneOldRecords({ logDays = 7, analysisDays = 30 } = {}) {
  // 数据库没连上时后台保留任务仍会照常触发（定时器不看 DB 状态），
  // 直接 `db.run` 会抛 "Cannot read properties of null (reading 'run')"，
  // 每 60s 往日志里刷一条。连不上就静默跳过，等 DB 恢复后自然继续。
  if (!db) return { logs: 0, analyses: 0, skipped: true };
  const nowSec = Math.floor(Date.now() / 1000);
  const results = { logs: 0, analyses: 0 };
  if (logDays > 0) {
    // log_records 的 timestamp 是毫秒；旧数据可能为空，用 created_at 兜底
    const cutoffMs = (nowSec - logDays * 86400) * 1000;
    const cutoffSec = nowSec - logDays * 86400;
    const r = await db.run(
      `DELETE FROM log_records WHERE (timestamp IS NOT NULL AND timestamp < ?) OR (timestamp IS NULL AND created_at < ?)`,
      cutoffMs, cutoffSec,
    );
    results.logs = r?.changes || 0;
  }
  if (analysisDays > 0) {
    const cutoffSec = nowSec - analysisDays * 86400;
    const r = await db.run(`DELETE FROM analysis_records WHERE created_at < ?`, cutoffSec);
    results.analyses = r?.changes || 0;
  }
  return results;
}

/** WAL checkpoint：长时间高频写之后把 WAL 收敛回主库，避免 -wal 无限增长 */
export async function checkpoint() {
  try {
    if (dbType !== 'sqlite' || !rawDb) return false;
    rawDb.pragma('wal_checkpoint(TRUNCATE)');
    return true;
  } catch {
    return false;
  }
}

export async function listAnalysis({ machine_id, log_record_id, limit = 50 } = {}) {
  let sql = `SELECT * FROM analysis_records WHERE 1=1`;
  const params = [];
  if (machine_id) { sql += ` AND machine_id = ?`; params.push(machine_id); }
  if (log_record_id) { sql += ` AND log_record_id = ?`; params.push(log_record_id); }
  sql += ` ORDER BY created_at DESC LIMIT ?`;
  params.push(limit);
  return db.all(sql, ...params);
}

// ─── KV Store (settings 等) ─────────────────────────────────────────────────
//
// 为什么加内存缓存：`getKv` 被 `loadSettings()` / `ensureSettings()` 这类**同步**函数调用，
// 而 MySQL / PostgreSQL 适配层是异步的 —— 直接 `db.get()` 会返回 Promise，
// 于是 PG 下读到的配置全是 undefined（真实 bug）。
// 做法：启动时把整表读进 Map，读走内存（同步），写先更新内存再异步落库。
// kv_store 存的是配置/小数据（几十条），全量缓存完全划算。

const kvCache = new Map();
let kvFlushChain = Promise.resolve();

/** 启动时加载 kv 全表到内存（异步）。SQLite 也走这条路，保持行为一致。 */
export async function loadKvCache() {
  const rows = await db.all(`SELECT key, value FROM kv_store`);
  kvCache.clear();
  for (const row of rows || []) {
    let parsed;
    try { parsed = JSON.parse(row.value); } catch { parsed = row.value; }
    kvCache.set(row.key, parsed);
  }
  return kvCache.size;
}

/** 测试用：清空缓存状态 */
export function _resetKvCache() {
  kvCache.clear();
  kvFlushChain = Promise.resolve();
}

/** 同步读（内存）。未加载时返回 null。 */
export function getKv(key) {
  return kvCache.has(key) ? kvCache.get(key) : null;
}

/** 异步直读数据库里的最新 kv（跨进程/多实例读取持久状态用；不使用内存快照）。 */
export async function readKvFresh(key) {
  if (!db) return null;
  try {
    const row = await db.get(`SELECT value FROM kv_store WHERE key = ?`, [key]);
    if (!row) return null;
    try { return JSON.parse(row.value); } catch { return row.value; }
  } catch { return null; }
}

/** 写：更新内存 + 异步落库（返回 Promise 便于需要确定性的调用方 await） */
export function setKv(key, value) {
  kvCache.set(key, value);
  const now = Math.floor(Date.now() / 1000);
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  const write = () => db.run(
    `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    [key, str, now]
  );
  // 串行化：同一 key 连续写时保持落库顺序
  const p = kvFlushChain.then(write).catch(err => {
    console.error('[DB] kv 落库失败:', errorMessage(err));
  });
  kvFlushChain = p;
  return p;
}

/**
 * 严格写 KV：与 setKv 相同（先更新内存 + 串行落库），但**不吞写入异常** —— 失败会 reject 给调用方。
 * 供需要「写失败保留重试」的持久化适配器使用（如 MFU 列表状态）；不改变其它 setKv 调用行为。
 */
export async function setKvStrict(key, value) {
  if (!db) throw new Error('DB not initialized. Call initDb() first.');
  kvCache.set(key, value);
  const now = Math.floor(Date.now() / 1000);
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  const write = () => db.run(
    `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    [key, str, now]
  );
  const p = kvFlushChain.then(write, write);
  kvFlushChain = p.catch(() => {}); // 失败不打断后续写入链
  await p; // 失败向调用方抛出
}

export function deleteKv(key) {
  kvCache.delete(key);
  const p = kvFlushChain.then(() => db.run(`DELETE FROM kv_store WHERE key = ?`, key)).catch(err => {
    console.error('[DB] kv 删除失败:', errorMessage(err));
  });
  kvFlushChain = p;
  return p;
}

/** 等待所有 kv 写入落库（退出/测试用） */
export function flushKvWrites() {
  return kvFlushChain;
}

// ─── Skills ────────────────────────────────────────────────────────────────

export function listSkills() {
  return db.all(`SELECT * FROM skills ORDER BY category, name`);
}

export function getSkill(id) {
  return db.get(`SELECT * FROM skills WHERE id = ?`, id);
}

export function createSkill(skill) {
  const now = Math.floor(Date.now() / 1000);
  return db.run(
    `INSERT INTO skills (id, name, command, description, content, category, is_default, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [skill.id, skill.name, skill.command, skill.description || '', skill.content || '', skill.category || '通用', skill.is_default ? 1 : 0, now, now]
  );
}

export function updateSkill(id, skill) {
  const now = Math.floor(Date.now() / 1000);
  return db.run(
    `UPDATE skills SET name=?, command=?, description=?, content=?, category=?, updated_at=? WHERE id=?`,
    [skill.name, skill.command, skill.description || '', skill.content || '', skill.category || '通用', now, id]
  );
}

export function deleteSkill(id) {
  return db.run(`DELETE FROM skills WHERE id = ?`, id);
}

/**
 * 幂等补齐内置技能（启动时调用）。
 *
 * 为什么要这一步：内置技能原先只在 scripts/init-db.js 里「库里没有内置技能时才播种」，
 * 于是**新增的内置技能对已部署实例永远不生效**（老库有技能 → 跳过播种）。
 * 这里改成按 id 检查：缺哪个补哪个，已存在的不动（不覆盖用户可见的旧内容）。
 *
 * @param {Array<object>} skills 内置技能清单
 * @returns {Promise<{added: string[], skipped: number}>}
 */
export async function ensureBuiltinSkills(skills) {
  const list = Array.isArray(skills) ? skills : [];
  const added = [];
  let skipped = 0;
  for (const skill of list) {
    if (!skill?.id || !skill?.name) continue;
    const existing = await db.get('SELECT id FROM skills WHERE id = ?', skill.id);
    if (existing) { skipped++; continue; }
    await createSkill({ ...skill, is_default: 1 });
    added.push(skill.name);
  }
  return { added, skipped };
}

/** kv 列表（内存缓存；prefix 过滤） */
export function listKv(prefix = '') {
  const out = [];
  for (const [key, value] of kvCache) {
    if (prefix && !key.startsWith(prefix)) continue;
    out.push({ key, value: typeof value === 'string' ? value : JSON.stringify(value) });
  }
  out.sort((a, b) => a.key.localeCompare(b.key));
  return out;
}

// ─── Alert Configs ─────────────────────────────────────────────────────────

export function getAlertConfig(machine_id) {
  return db.get(`SELECT * FROM alert_configs WHERE machine_id = ?`, machine_id);
}

export function upsertAlertConfig(config) {
  const now = Math.floor(Date.now() / 1000);
  return db.run(
    `INSERT INTO alert_configs (id, machine_id, enabled, patterns, severity_filter, cooldown_minutes, webhook_url, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       enabled=excluded.enabled, patterns=excluded.patterns,
       severity_filter=excluded.severity_filter, cooldown_minutes=excluded.cooldown_minutes,
       webhook_url=excluded.webhook_url, updated_at=excluded.updated_at`,
    [config.id, config.machine_id, config.enabled ? 1 : 0, config.patterns,
     config.severity_filter, config.cooldown_minutes, config.webhook_url, now]
  );
}

export function listAlertConfigs() {
  return db.all(`SELECT * FROM alert_configs ORDER BY machine_id`);
}

/**
 * 关闭数据库。
 * 连接池的 `end()` 是异步的，这里返回 Promise 方便优雅退出时 await；
 * 老调用点（不 await）依然可用。
 */
export function closeDb() {
  if (!rawDb) return Promise.resolve();
  const conn = rawDb;
  const type = dbType;
  rawDb = null; db = null; dbType = null;
  try {
    if (type === 'mysql') return Promise.resolve(conn.end()).catch(() => {});
    if (type === 'postgres') return Promise.resolve(conn.end()).catch(() => {});
    conn.close();
  } catch { /* 忽略 */ }
  return Promise.resolve();
}
