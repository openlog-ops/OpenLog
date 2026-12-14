/**
 * 隔离守卫回归（离线，不连任何数据库）。
 *
 * 这个文件本身**不调用 initDb** —— 它只测「判定逻辑」。
 * 所以可以安全地在本机跑，不会碰到运行库。
 *
 * 重点覆盖复审指出的漏判：
 *   只设 `OPENLOG_PG_HOST` + `OPENLOG_PG_DATABASE`（不设连接串）时，
 *   `resolveDbConfig` 会因 `hasPgParts` 选中 PostgreSQL，
 *   而 v1 守卫只查连接串，误判为 SQLite 并放行。
 */
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  resolveActualDbTarget as resolveTargetRaw, isIsolatedTarget,
  assertIsolated as assertIsolatedRaw,
  defaultDataDir, defaultDbIdentity, ISOLATION_ACK_ENV,
} from './helpers/isolated-db.mjs';
import { resolveDbConfig } from '../index.js';

/**
 * 注意：本文件**静态 import 了 db 模块**，所以 `SQLITE_PATH` 已按当前 env 固定。
 * 这些用例只测「判定逻辑」，不测「实际打开哪个文件」——
 * 后者必须用 `initIsolatedDb()`（它会核实 getSqlitePath() 并对不上就抛错），
 * 见 isolated-path-mismatch.test.mjs。
 */
const resolveActualDbTarget = (env) => resolveTargetRaw(resolveDbConfig, env);
const assertIsolated = (env) => assertIsolatedRaw(resolveDbConfig, env);

describe('守卫与 initDb 共用同一套配置解析', () => {
  it('守卫的目标类型与 resolveDbConfig 判定一致（多种组合）', () => {
    const combos = [
      {},
      { OPENLOG_DATA_DIR: '/tmp/openlog-test-a' },
      { OPENLOG_DB_TYPE: 'postgres' },
      { OPENLOG_DB_TYPE: 'sqlite' },
      { OPENLOG_DATABASE_URL: 'postgres://u:p@h:5432/x' },
      { OPENLOG_PG_HOST: 'pg.internal' },
      { OPENLOG_PG_DATABASE: 'op' },
      { OPENLOG_PG_USER: 'app' },
      { OPENLOG_MYSQL_HOST: 'my.internal', OPENLOG_MYSQL_DATABASE: 'op' },
    ];
    for (const env of combos) {
      const cfg = resolveDbConfig(env);
      const target = resolveActualDbTarget(env);
      const expectType = cfg.type || 'sqlite';
      expect(target.type, JSON.stringify(env)).toBe(expectType);
    }
  });

  it('默认 sqlite 路径与 db 模块口径一致（仓库 data/openlog.db）', () => {
    const expected = `${defaultDataDir()}/openlog.db`;
    expect(defaultDbIdentity().location).toBe(expected);
    expect(resolveActualDbTarget({}).location).toBe(expected);
  });
});

describe('★复审指出的漏判：只配 PG 主机与库名', () => {
  it('仅 OPENLOG_PG_HOST + OPENLOG_PG_DATABASE → 判为 postgres 且拒绝', () => {
    const env = { OPENLOG_PG_HOST: 'pg.internal', OPENLOG_PG_DATABASE: 'openlog' };
    const target = resolveActualDbTarget(env);
    expect(target.type).toBe('postgres');          // v1 会误判成 sqlite
    expect(target.location).toBe('pg.internal/openlog');
    const v = isIsolatedTarget(target);
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/显式隔离确认/);
  });

  it('仅 OPENLOG_PG_USER 也会选中 postgres（hasPgParts 覆盖 user）', () => {
    const target = resolveActualDbTarget({ OPENLOG_PG_USER: 'app' });
    expect(target.type).toBe('postgres');
    expect(isIsolatedTarget(target).ok).toBe(false);
  });

  it('同样配置加上 ACK 后才放行', () => {
    const env = {
      OPENLOG_PG_HOST: 'pg.test.internal', OPENLOG_PG_DATABASE: 'openlog_iso',
      [ISOLATION_ACK_ENV]: '1',
    };
    const target = resolveActualDbTarget(env);
    expect(target.type).toBe('postgres');
    expect(isIsolatedTarget(target).ok).toBe(true);
  });
});

describe('SQLite 判定', () => {
  it('默认环境拒绝', () => {
    expect(() => assertIsolated({})).toThrow(/拒绝初始化/);
  });

  it('临时目录放行', () => {
    const t = assertIsolated({ OPENLOG_DATA_DIR: '/tmp/openlog-test-x' });
    expect(t.type).toBe('sqlite');
    expect(t.location).toContain('/tmp/openlog-test-x');
  });

  it('仓库 data/ 一律拒绝（含子目录）', () => {
    const repoData = defaultDataDir();
    // 只测「确实落在 repoData 之下」的路径；用 path.join 构造，避免手拼字符串跑偏
    const dirs = [repoData, path.join(repoData, 'sub'), path.join(repoData, 'a', 'b')];
    for (const dir of dirs) {
      const v = isIsolatedTarget(resolveActualDbTarget({ OPENLOG_DATA_DIR: dir }));
      expect(v.ok, dir).toBe(false);
    }
  });

  it('用 .. 想从 data/ 绕出去，归一化后仍按真实落点判定', () => {
    const repoData = defaultDataDir();
    // data/../data 归一化后还是 data → 拒绝
    const sneaky = path.join(repoData, '..', 'data');
    expect(isIsolatedTarget(resolveActualDbTarget({ OPENLOG_DATA_DIR: sneaky })).ok).toBe(false);
    // data/../../.. 归一化后到了仓库外 → 视为隔离路径，放行（这是合理的：
    // 它确实不在 data/ 下了，守卫只按落点判定，不按字符串形态）
    const outside = path.join(repoData, '..', '..', '..', 'tmpx');
    const v = isIsolatedTarget(resolveActualDbTarget({ OPENLOG_DATA_DIR: outside }));
    expect(v.ok).toBe(true);
  });

  it('与默认库逐字相同的路径拒绝（并给出具体原因）', () => {
    const v = isIsolatedTarget(resolveActualDbTarget({}));
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/与默认库完全相同/);
  });
});

describe('PG / MySQL 判定：库名不算隔离依据', () => {
  it('库名含 test 但无 ACK → 拒绝', () => {
    for (const url of [
      'postgres://u:p@h:5432/openlog_test',
      'postgres://u:p@h:5432/test_openlog',
      'postgres://u:p@h:5432/openlog_isolation',
    ]) {
      const v = isIsolatedTarget(resolveActualDbTarget({ OPENLOG_DATABASE_URL: url }));
      expect(v.ok, url).toBe(false);
    }
  });

  it('有 ACK 但没库名 → 拒绝（无法确认目标）', () => {
    const v = isIsolatedTarget(resolveActualDbTarget({
      OPENLOG_DB_TYPE: 'postgres',
      [ISOLATION_ACK_ENV]: '1',
    }));
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/未指明数据库名/);
  });

  it('ACK 值必须是字符串 "1"，其它值不算', () => {
    for (const ack of ['true', 'yes', '0', '']) {
      const t = resolveActualDbTarget({
        OPENLOG_DATABASE_URL: 'postgres://u:p@h:5432/x', [ISOLATION_ACK_ENV]: ack,
      });
      expect(t.acked, ack).toBe(false);
    }
  });
});

describe('错误信息可操作', () => {
  it('拒绝时打印实际目标、来源变量与设置方式', () => {
    try {
      assertIsolated({});
      throw new Error('应当抛出');
    } catch (err) {
      expect(err.code).toBe('NOT_ISOLATED');
      expect(err.message).toMatch(/实际目标：sqlite/);
      expect(err.message).toMatch(/OPENLOG_DATA_DIR=/);
      expect(err.message).toMatch(/禁止回退到默认库/);
    }
  });
});
