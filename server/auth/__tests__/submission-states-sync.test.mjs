/**
 * 防重索引与活跃状态常量的一致性守卫。
 *
 * ## 为什么要这条
 *
 * 跨版本防重**完全依赖** `idx_app_submissions_active` 的部分唯一索引：
 *
 *   CREATE UNIQUE INDEX idx_app_submissions_active ON app_submissions (request_id)
 *     WHERE state IN ('submitting','submitted','unconfirmed')
 *
 * 但 DDL 里的状态列表与 `ACTIVE_STATES` 常量是**两份独立表述**（建索引没法参数化）。
 * 将来若给状态机加一个「活跃」新态（例如 retrying），只改常量、漏改索引 WHERE 子句：
 *   · 代码看起来一切正常
 *   · 数据库层防重对该新态**静默失效**
 *   · 不会报错，只会在某天被人发现建了重复任务
 *
 * 所以这里不测「防重逻辑」，而是测「两份表述是否还一致」—— 漂移就立刻红。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

let handle;
let ACTIVE_STATES;

beforeAll(async () => {
  handle = await initIsolatedDb();
  ({ ACTIVE_STATES } = await import('../submissions.js'));
});
afterAll(() => handle?.cleanup());

/** 从建索引的 SQL 里抽出 WHERE ... IN (…) 的状态集合 */
function statesFromIndexSql(sql) {
  const m = /\bIN\s*\(([^)]*)\)/i.exec(String(sql || ''));
  if (!m) return null;
  return m[1]
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean)
    .sort();
}

describe('防重索引的活跃态必须与 ACTIVE_STATES 一致', () => {
  it('索引存在且是唯一索引', async () => {
    const rows = await handle.db.getDb().all(
      "SELECT name, sql FROM sqlite_master WHERE type='index' AND name='idx_app_submissions_active'",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].sql).toMatch(/CREATE\s+UNIQUE\s+INDEX/i);
  });

  it('★索引 WHERE 里的状态集合 === ACTIVE_STATES（漂移就红）', async () => {
    const rows = await handle.db.getDb().all(
      "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_app_submissions_active'",
    );
    const fromIndex = statesFromIndexSql(rows?.[0]?.sql);
    expect(fromIndex, '未能从索引 SQL 中解析出状态集合').not.toBeNull();

    expect(fromIndex).toEqual([...ACTIVE_STATES].sort());
  });

  it('索引注册的每一个状态都确实是活跃态（反向：常量里没有的不许出现）', () => {
    // 常量本身是「活跃态」的唯一定义处；索引只能引用它的子集/全集
    expect([...ACTIVE_STATES].sort()).toEqual(['submitted', 'submitting', 'unconfirmed']);
  });
});
