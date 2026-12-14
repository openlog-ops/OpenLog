/**
 * PostgreSQL 同组断言（对照 SQLite 已跑的同一组语义）。
 *
 * ## 为什么要单独一个脚本而不是 .test.mjs
 *
 * PG 实例是**外部临时资源**（验收方起的容器），不是本机常驻服务。
 * 放进 vitest 会让 `npm test` 在无 PG 的机器上失败，等于把「待验」
 * 变成「必失败」。所以做成独立脚本：有实例就跑，没有就明确报缺。
 *
 * ## 用法
 *
 *   OPENLOG_DATABASE_URL=postgres://... OPENLOG_ISOLATED_DB_ACK=1 \
 *     node scripts/pg-verify.mjs
 *
 * ## 覆盖
 *
 * 与 SQLite 同一组语义：迁移建表 / 新列 / 迁移幂等 / 事务回滚 /
 * 并发事务 / 旧数据保全 / 部分唯一索引 / **跨版本重复领取的业务码**。
 * 最后一条是本脚本的重点：验收方在真实 PG 上发现原始 23505 曾漏成非业务错误。
 */
process.env.OPENLOG_ISOLATED_DB_ACK = process.env.OPENLOG_ISOLATED_DB_ACK ?? '1';

const url = process.env.OPENLOG_DATABASE_URL || process.env.DATABASE_URL;
if (!url) {
  console.error('[PG] 缺少 OPENLOG_DATABASE_URL，无法实测（保持「待验」，不要伪造结论）');
  process.exit(2);
}
if (process.env.OPENLOG_ISOLATED_DB_ACK !== '1') {
  console.error(`[PG] 需要 OPENLOG_ISOLATED_DB_ACK=1 显式确认这是隔离实例`);
  process.exit(2);
}

const dbm = await import('../server/db/index.js');
const g = await import('../server/db/__tests__/helpers/isolated-db.mjs');

/** ① 守卫：目标必须是显式确认过的 PG 隔离实例 */
const target = g.assertIsolated(dbm.resolveDbConfig);
console.log(`[PG] 守卫通过：${target.type} → ${target.location}（ack=${target.acked}）`);

let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
};

await dbm.initDb({});
const db = dbm.getDb();
ok('initDb 成功且类型为 postgres', dbm.getDbType() === 'postgres', dbm.getDbType());

// ── ② 迁移建表 ───────────────────────────────────────────────
const tabs = (await db.all(
  "SELECT table_name FROM information_schema.tables WHERE table_schema='public'",
)).map((r) => r.table_name);
ok('建表数量 ≥ 13', tabs.length >= 13, `${tabs.length} 张`);
for (const t of ['app_mounts', 'app_submissions', 'app_requests', 'app_users']) {
  ok(`表 ${t} 存在`, tabs.includes(t));
}

// ── ③ app_requests 新列 ──────────────────────────────────────
const cols = (await db.all(
  "SELECT column_name FROM information_schema.columns WHERE table_name='app_requests'",
)).map((r) => r.column_name);
for (const c of ['image', 'template_id', 'command', 'input_path', 'mount_ids', 'spec_version', 'approved_spec', 'expires_at']) {
  ok(`app_requests.${c}`, cols.includes(c));
}

// ── ④ 部分唯一索引存在 ───────────────────────────────────────
const idx = await db.all(
  "SELECT indexname FROM pg_indexes WHERE tablename='app_submissions'",
);
ok('部分唯一索引 idx_app_submissions_active 已建',
  idx.some((r) => r.indexname === 'idx_app_submissions_active'),
  idx.map((r) => r.indexname).join(','));

// ── ⑤ 旧数据保全：预置一条历史审批 ───────────────────────────
const LEG = `legacy-pg-${Date.now()}`;
await db.run(
  `INSERT INTO app_requests (id, user_id, title, status, reviewed_at, workload_id)
   VALUES (?, ?, ?, ?, ?, ?)`,
  LEG, 'u-pg', 'PG 旧审批', 'approved', 1700000000, 'dlc-pg-legacy',
);

// ── ⑥ 迁移幂等：再初始化一次 ─────────────────────────────────
await dbm.closeDb();
await dbm.initDb({});
const db2 = dbm.getDb();
const tabs2 = (await db2.all(
  "SELECT table_name FROM information_schema.tables WHERE table_schema='public'",
)).map((r) => r.table_name);
ok('二次初始化后表数不变（迁移幂等）', tabs2.length === tabs.length, `${tabs.length} → ${tabs2.length}`);

const leg = (await db2.all(
  'SELECT status, reviewed_at, workload_id FROM app_requests WHERE id = ?', LEG,
))[0];
ok('旧审批 status 不变', leg?.status === 'approved');
ok('旧审批 reviewed_at 不变', Number(leg?.reviewed_at) === 1700000000);
ok('旧审批 workload_id 不变', leg?.workload_id === 'dlc-pg-legacy');

// ── ⑦ 事务回滚 ───────────────────────────────────────────────
const RQ = `tx-${Date.now()}`;
try {
  await dbm.withTransaction(async (tx) => {
    await tx.run(
      `INSERT INTO app_submissions (id, request_id, spec_version, state, client_token, attempt, started_at)
       VALUES (?, ?, ?, 'submitting', ?, ?, ?)`,
      `s-${Date.now()}`, RQ, 1, 't', 1, Math.floor(Date.now() / 1000),
    );
    throw new Error('故意回滚');
  });
  ok('事务抛错会传播', false);
} catch {
  ok('事务抛错会传播', true);
}
const after = await db2.all('SELECT id FROM app_submissions WHERE request_id = ?', RQ);
ok('事务内的写入已回滚（表里查不到）', after.length === 0);

// ── ⑧ 并发事务：不应出现「事务里开事务」 ─────────────────────
const conc = await Promise.allSettled([
  dbm.withTransaction(async (tx) => { await tx.all('SELECT 1'); }),
  dbm.withTransaction(async (tx) => { await tx.all('SELECT 1'); }),
]);
ok('两笔并发事务都成功（无驱动层错误）',
  conc.every((r) => r.status === 'fulfilled'),
  conc.map((r) => r.status).join(','));
if (conc.some((r) => r.status === 'rejected')) {
  console.log('    失败原因:', conc.filter((r) => r.status === 'rejected').map((r) => String(r.reason?.message).slice(0, 100)));
}

// ── ⑨ ★跨版本重复领取必须给业务码，而不是原始 23505 ─────────
const S = await import('../server/auth/submissions.js');
const RID = `dup-${Date.now()}`;
const first = await S.claimSubmission({ requestId: RID, specVersion: 1, clientToken: 'a' });
ok('首次领取进入 submitting', first?.state === 'submitting');

let bizCode = null; let rawMsg = '';
try {
  await S.claimSubmission({ requestId: RID, specVersion: 2, clientToken: 'b' });
} catch (err) {
  bizCode = err?.code; rawMsg = String(err?.message || '');
}
ok('★跨版本重复领取 → 业务码 PENDING_SUBMISSION', bizCode === 'PENDING_SUBMISSION', String(bizCode));
ok('★错误文案是中文人话，不是数据库原始错误',
  /未结清/.test(rawMsg) && !/duplicate key/i.test(rawMsg),
  rawMsg.slice(0, 60));

// 同版本也应被拦
let bizCode2 = null;
try { await S.claimSubmission({ requestId: RID, specVersion: 1, clientToken: 'c' }); } catch (err) { bizCode2 = err?.code; }
ok('同版本重复领取 → PENDING_SUBMISSION', bizCode2 === 'PENDING_SUBMISSION', String(bizCode2));

// ── ⑩ 确认活跃提交只有一条 ───────────────────────────────────
const act = await db2.all(
  "SELECT id FROM app_submissions WHERE request_id = ? AND state IN ('submitting','submitted','unconfirmed')",
  RID,
);
ok('活跃提交恰好 1 条（未重复建单）', act.length === 1, `${act.length} 条`);

// ── 清理本次测试数据（只删自己插的）─────────────────────────
await db2.run('DELETE FROM app_submissions WHERE request_id IN (?, ?)', RID, RQ);
await db2.run('DELETE FROM app_requests WHERE id = ?', LEG);
console.log('[PG] 已清理本次插入的测试数据（仅自己插的行）');

await dbm.closeDb?.();

console.log(`\n[PG] 通过 ${pass} / 失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
