/**
 * 日报留痕（C 批）：落库 + 覆盖 + 列表/单篇。
 *
 * 要守住的三条：
 *   1. **同日同 kind 覆盖**（unique (kind, day) + upsert）—— 9:00 定时与手动生成
 *      可能都跑一次，留两份几乎相同的 markdown 只会让历史列表出现重复项
 *   2. 列表按 day 倒序、可按 kind 过滤、分页
 *   3. 建表走 db/index.js（SQLite / PostgreSQL 两方言）—— 已由 db 测试覆盖；
 *      这里用真 sqlite 验证 upsert 的 SQL 跑得通
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

let handle;
let mod;
let dbm;

beforeAll(async () => {
  handle = await initIsolatedDb();
  mod = await import('../reports-store.js');
  dbm = await import('../../db/index.js');
});
afterAll(() => handle?.cleanup());
beforeEach(async () => { await dbm.getDb().run('DELETE FROM pai_daily_reports'); });

describe('写入与覆盖', () => {
  it('写入一条 pai 日报', async () => {
    const r = await mod.saveDailyReport({ kind: 'pai', day: '2026-12-14', title: 'PAI 日报', markdown: '# hi' });
    expect(r.ok).toBe(true);
    expect(r.id).toBe('rpt-pai-2026-12-14');
    const got = await mod.getDailyReport({ kind: 'pai', day: '2026-12-14' });
    expect(got.ok).toBe(true);
    expect(got.report.markdown).toBe('# hi');
  });

  it('★同日同 kind 再写 → 覆盖，不新增行', async () => {
    await mod.saveDailyReport({ kind: 'pai', day: '2026-12-14', title: 'v1', markdown: 'old' });
    await mod.saveDailyReport({ kind: 'pai', day: '2026-12-14', title: 'v2', markdown: 'new' });
    const rows = await dbm.getDb().all("SELECT * FROM pai_daily_reports WHERE kind='pai' AND day='2026-12-14'");
    expect(rows).toHaveLength(1);
    expect(rows[0].markdown).toBe('new');
    expect(rows[0].title).toBe('v2');
  });

  it('同日不同 kind 是两条（pai 与 dsw 各自一条）', async () => {
    await mod.saveDailyReport({ kind: 'pai', day: '2026-12-14', markdown: 'pai' });
    await mod.saveDailyReport({ kind: 'dsw', day: '2026-12-14', markdown: 'dsw' });
    const l = await mod.listDailyReports({});
    expect(l.total).toBe(2);
  });

  it('非法 kind / day 被拒', async () => {
    expect((await mod.saveDailyReport({ kind: 'xx', day: '2026-12-14' })).ok).toBe(false);
    expect((await mod.saveDailyReport({ kind: 'pai', day: '12-14' })).ok).toBe(false);
  });

  it('缺省 day 用北京时间今天', async () => {
    const r = await mod.saveDailyReport({ kind: 'pai', markdown: 'x' });
    expect(r.ok).toBe(true);
    expect(r.day).toBe(mod.todayBeijing());
  });
});

describe('列表与单篇', () => {
  it('按 day 倒序', async () => {
    await mod.saveDailyReport({ kind: 'pai', day: '2026-12-12', markdown: 'a' });
    await mod.saveDailyReport({ kind: 'pai', day: '2026-12-14', markdown: 'c' });
    await mod.saveDailyReport({ kind: 'pai', day: '2026-12-13', markdown: 'b' });
    const l = await mod.listDailyReports({});
    expect(l.items.map((x) => x.day)).toEqual(['2026-12-14', '2026-12-13', '2026-12-12']);
  });

  it('可按 kind 过滤、分页', async () => {
    for (const d of ['2026-12-12', '2026-12-13', '2026-12-14']) {
      await mod.saveDailyReport({ kind: 'pai', day: d, markdown: d });
      await mod.saveDailyReport({ kind: 'dsw', day: d, markdown: d });
    }
    const p = await mod.listDailyReports({ kind: 'dsw', limit: 2 });
    expect(p.total).toBe(3);
    expect(p.items).toHaveLength(2);
    expect(p.items[0].day).toBe('2026-12-14');
    const page2 = await mod.listDailyReports({ kind: 'dsw', limit: 2, offset: 2 });
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0].day).toBe('2026-12-12');
  });

  it('单篇 by id / by (kind, day)；查不到返回 NOT_FOUND', async () => {
    await mod.saveDailyReport({ kind: 'pai', day: '2026-12-14', markdown: 'M' });
    const byId = await mod.getDailyReport({ id: 'rpt-pai-2026-12-14' });
    expect(byId.ok).toBe(true);
    expect(byId.report.markdown).toBe('M');

    const byDay = await mod.getDailyReport({ kind: 'pai', day: '2026-12-14' });
    expect(byDay.report.markdown).toBe('M');

    const missing = await mod.getDailyReport({ kind: 'pai', day: '2020-01-01' });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe('NOT_FOUND');
  });
});

describe('★定时 + 手动都入库（模拟两条路径）', () => {
  it('9:00 写入后手动再写 → 一条，内容更新', async () => {
    await mod.saveDailyReport({ kind: 'pai', day: '2026-12-14', title: '9点', markdown: '定时内容' });
    await mod.saveDailyReport({ kind: 'pai', day: '2026-12-14', title: '手动', markdown: '手动内容' });
    const l = await mod.listDailyReports({ kind: 'pai' });
    expect(l.total).toBe(1);
    expect(l.items[0].markdown).toBe('手动内容');
  });
});

describe('★多配额（第 3 步）', () => {
  it('同一时刻两个配额各一份（默认配额存 ""，非默认存 quotaId）', async () => {
    const a = await mod.saveDailyReport({ kind: 'pai', day: '2026-12-15', markdown: 'gp7v', quota: 'q-default', defaultQuota: 'q-default' });
    const b = await mod.saveDailyReport({ kind: 'pai', day: '2026-12-15', markdown: 'a100', quota: 'q-a100', defaultQuota: 'q-default' });
    expect(a.ok).toBe(true); expect(a.id).toBe('rpt-pai-2026-12-15'); expect(a.quota).toBe('');
    expect(b.ok).toBe(true); expect(b.id).toBe('rpt-pai-2026-12-15-q-a100'); expect(b.quota).toBe('q-a100');

    const all = await mod.listDailyReports({});
    expect(all.total).toBe(2);
    const def = await mod.listDailyReports({ quota: 'q-default', defaultQuota: 'q-default' });
    expect(def.items.map((x) => x.markdown)).toEqual(['gp7v']);
    const a100 = await mod.listDailyReports({ quota: 'q-a100', defaultQuota: 'q-default' });
    expect(a100.items.map((x) => x.markdown)).toEqual(['a100']);
  });

  it('同一配额同日同 kind 再写 → 覆盖（不新增）', async () => {
    await mod.saveDailyReport({ kind: 'pai', day: '2026-12-15', markdown: 'v1', quota: 'q-a100', defaultQuota: 'q-default' });
    await mod.saveDailyReport({ kind: 'pai', day: '2026-12-15', markdown: 'v2', quota: 'q-a100', defaultQuota: 'q-default' });
    const rows = await dbm.getDb().all("SELECT * FROM pai_daily_reports WHERE quota='q-a100'");
    expect(rows).toHaveLength(1);
    expect(rows[0].markdown).toBe('v2');
  });

  it('默认配额列表包含旧数据（quota="" 的老行）', async () => {
    await mod.saveDailyReport({ kind: 'pai', day: '2026-12-14', markdown: 'legacy' });
    await mod.saveDailyReport({ kind: 'pai', day: '2026-12-15', markdown: 'new-default', quota: 'q-default', defaultQuota: 'q-default' });
    const def = await mod.listDailyReports({ quota: 'q-default', defaultQuota: 'q-default' });
    expect(def.items.map((x) => x.markdown)).toEqual(['new-default', 'legacy']);
  });
});
