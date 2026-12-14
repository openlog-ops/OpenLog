/**
 * 事务隔离：事务外的普通写入不得被静默吞掉（复审发现）。
 *
 * ## 复审发现的最坏情况
 *
 * 事务跑在主连接上时，`BEGIN` 之后事务外的写入会被卷进这笔事务：
 * 调用方拿到「写入成功」，随后 ROLLBACK，那条写入无声消失。
 * 这比「写入失败」危险得多 —— 失败至少会被人看到。
 *
 * ## 现在的语义
 *
 * 事务跑在**独立连接**上：
 *   · 事务内的写入只影响事务
 *   · 事务外的写入不会进入事务（不会被连带回滚）
 *   · 两者由 SQLite 的写锁互斥。事务持锁期间，事务外写入会得到明确的
 *     `database is locked`，而不是「假成功」
 *
 * ## 已知限制（如实记录，不掩饰）
 *
 * SQLite 是单写者模型：同一时刻只能有一个连接持有写锁。
 * 所以「事务期间的其他写入」只能做到**明确失败**，做不到「排队后成功」——
 * 后者需要把整个 db 层改成异步等待（会破坏现有同步便捷函数的契约）。
 * PostgreSQL 用真正的行级并发，不存在这个限制。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { initIsolatedDb } from './helpers/isolated-db.mjs';

let handle;
let dbm;

beforeAll(async () => {
  handle = await initIsolatedDb();
  dbm = await import('../index.js');
  await dbm.getDb().run('CREATE TABLE IF NOT EXISTS tx_iso (id TEXT)');
});
afterAll(() => handle?.cleanup());

describe('事务隔离', () => {
  it('★事务外的写入不会被静默吞掉（要么成功且保留，要么明确报错）', async () => {
    const g = dbm.getDb();
    await g.run('DELETE FROM tx_iso');

    // 事务：写一条，暂停，然后回滚
    const tx = dbm.withTransaction(async (db) => {
      await db.run("INSERT INTO tx_iso VALUES ('inside-tx')");
      await new Promise((r) => setTimeout(r, 80));
      throw new Error('故意回滚');
    }).catch(() => 'ROLLED_BACK');

    await new Promise((r) => setTimeout(r, 30));

    let outsideOutcome;
    try {
      await g.run("INSERT INTO tx_iso VALUES ('outside')");
      outsideOutcome = 'ok';
    } catch (err) {
      outsideOutcome = `error:${String(err.message).slice(0, 40)}`;
    }

    await tx;
    const rows = (await g.all('SELECT id FROM tx_iso')).map((x) => x.id);

    if (outsideOutcome === 'ok') {
      // 报告成功 → 必须真实存在（这正是复审要求的那条）
      expect(rows).toContain('outside');
    } else {
      // 明确失败也接受，但必须是「能看出是锁冲突」的错误，不能是别的静默问题
      expect(outsideOutcome).toMatch(/database is locked/i);
    }
    // 无论哪种，事务内的那条必须被回滚掉
    expect(rows).not.toContain('inside-tx');
  });

  it('事务提交后，事务外的写入正常可用', async () => {
    const g = dbm.getDb();
    await g.run('DELETE FROM tx_iso');
    await dbm.withTransaction(async (db) => {
      await db.run("INSERT INTO tx_iso VALUES ('committed')");
    });
    await g.run("INSERT INTO tx_iso VALUES ('after-tx')");
    const rows = (await g.all('SELECT id FROM tx_iso')).map((x) => x.id).sort();
    expect(rows).toEqual(['after-tx', 'committed']);
  });

  it('事务回滚不会撤销此前已提交的写入', async () => {
    const g = dbm.getDb();
    await g.run('DELETE FROM tx_iso');
    await g.run("INSERT INTO tx_iso VALUES ('before-tx')");
    await dbm.withTransaction(async (db) => {
      await db.run("INSERT INTO tx_iso VALUES ('will-rollback')");
      throw new Error('rollback');
    }).catch(() => {});
    const rows = (await g.all('SELECT id FROM tx_iso')).map((x) => x.id);
    expect(rows).toEqual(['before-tx']);
  });

  it('两笔事务严格串行，不会互相看见对方的中间状态', async () => {
    const g = dbm.getDb();
    await g.run('DELETE FROM tx_iso');
    const order = [];
    const t1 = dbm.withTransaction(async (db) => {
      order.push('t1-enter');
      await db.run("INSERT INTO tx_iso VALUES ('t1')");
      await new Promise((r) => setTimeout(r, 60));
      order.push('t1-exit');
    });
    const t2 = dbm.withTransaction(async (db) => {
      order.push('t2-enter');
      await db.run("INSERT INTO tx_iso VALUES ('t2')");
      order.push('t2-exit');
    });
    await Promise.all([t1, t2]);
    expect(order).toEqual(['t1-enter', 't1-exit', 't2-enter', 't2-exit']);
    const rows = (await g.all('SELECT id FROM tx_iso')).map((x) => x.id).sort();
    expect(rows).toEqual(['t1', 't2']);
  });
});
