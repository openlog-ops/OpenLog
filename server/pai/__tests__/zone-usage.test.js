/**
 * 分区占用解析与动态校验接线（v0.4 R2/R3，Q2 定案）。
 *
 * 两件事必须被钉住：
 *   1. **求交**：本库 workload_id ∩ PAI 实时列表 —— 已结束的不算占用
 *   2. **fail-closed**：查询失败拒绝创建，且报错要能看出是依赖问题而非配额不足
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';
// 只静态导入不碰 db 的模块；zone-usage 会 import db，必须在隔离环境设好之后动态引入
import { P0_CARDS, NORMAL_POOL_CARDS } from '../admission.js';

let resolveZoneUsage;
let formatZoneBlock;
let formatZoneUnverified;
let listSubmittedRequests;

let handle;
let dbm;

beforeAll(async () => {
  handle = await initIsolatedDb();
  dbm = await import('../../db/index.js');
  ({
    resolveZoneUsage, formatZoneBlock, formatZoneUnverified, listSubmittedRequests,
  } = await import('../zone-usage.js'));
});
afterAll(() => handle?.cleanup());

/** 插一条「已提交」的申请 */
async function seedRequest({ id, priorityLevel, workloadId, gpu, replicas = 1 }) {
  await dbm.getDb().run(
    `INSERT INTO app_requests (id, user_id, title, status, priority_level, workload_id, gpu, replicas)
     VALUES (?,?,?,?,?,?,?,?)`,
    id, 'u1', 't', 'approved', priorityLevel, workloadId, gpu, replicas,
  );
}

const clear = () => dbm.getDb().run('DELETE FROM app_requests');

describe('求交：只算仍在 PAI 上的 workload', () => {
  it('★已结束的（不在实时列表里）不计占用', async () => {
    await clear();
    await seedRequest({ id: 'r-live', priorityLevel: 'P0', workloadId: 'job-live', gpu: 16 });
    await seedRequest({ id: 'r-done', priorityLevel: 'P0', workloadId: 'job-done', gpu: 16 });

    const u = await resolveZoneUsage({
      listWorkloads: async () => [{ id: 'job-live' }],   // 只有 job-live 还在
    });
    expect(u.ok).toBe(true);
    expect(u.p0InUseCards).toBe(16);      // 不是 32
    expect(u.p0ActiveCount).toBe(1);      // 不是 2
  });

  it('按 priority_level 分到两个区', async () => {
    await clear();
    await seedRequest({ id: 'p0-1', priorityLevel: 'P0', workloadId: 'j1', gpu: 8 });
    await seedRequest({ id: 'p1-1', priorityLevel: 'P1', workloadId: 'j2', gpu: 4, replicas: 2 });
    const u = await resolveZoneUsage({
      listWorkloads: async () => [{ id: 'j1' }, { id: 'j2' }],
    });
    expect(u.p0InUseCards).toBe(8);
    expect(u.normalInUseCards).toBe(8);   // 4 × 2
  });

  it('★P0 溢出常规池：p0InUse=20 → reservedUsed16/overflow4/normalCommitted8（常规4+溢出4）', async () => {
    await clear();
    await seedRequest({ id: 'p0-over', priorityLevel: 'P0', workloadId: 'j-over', gpu: 10, replicas: 2 });
    await seedRequest({ id: 'p1-norm', priorityLevel: 'P1', workloadId: 'j-norm', gpu: 4 });
    const u = await resolveZoneUsage({ listWorkloads: async () => [{ id: 'j-over' }, { id: 'j-norm' }] });
    expect(u.ok).toBe(true);
    expect(u).toMatchObject({ p0InUseCards: 20, p0ReservedUsed: 16, p0Overflow: 4, normalInUseCards: 4, normalCommitted: 8, normalRemaining: 64, p0ReservedRemaining: 0 });
  });

  it('没有 workload_id 的申请不计占用（没提交过）', async () => {
    await clear();
    await seedRequest({ id: 'no-job', priorityLevel: 'P0', workloadId: '', gpu: 16 });
    const rows = await listSubmittedRequests();
    expect(rows).toHaveLength(0);
  });
});

describe('★fail-closed', () => {
  it('查询抛错 → ok:false，不返回占用数字', async () => {
    const u = await resolveZoneUsage({
      listWorkloads: async () => { throw new Error('quota api 500'); },
    });
    expect(u.ok).toBe(false);
    expect(u.error).toMatch(/500/);
    expect(u.p0InUseCards).toBeUndefined();
  });

  it('返回结构异常 → ok:false', async () => {
    const u = await resolveZoneUsage({ listWorkloads: async () => ({ oops: true }) });
    expect(u.ok).toBe(false);
    expect(u.error).toMatch(/结构异常/);
  });

  it('报错文案要说清「是依赖问题，不是配额不足」', () => {
    const p0 = formatZoneUnverified('P0', 'connect ECONNREFUSED');
    expect(p0).toMatch(/无法核实P0 区占用（查询失败）/);
    expect(p0).toMatch(/不代表配额不足/);
    const np = formatZoneUnverified('P1', 'timeout');
    expect(np).toMatch(/无法核实常规池占用/);
  });
});

describe('拦截文案：必须带数字与 workload 数', () => {
  it('P0 溢出/常规池不足：给出预留、溢出、normalCommitted 与需求数字', () => {
    const text = formatZoneBlock(
      { rule: 'R2', reason: 'x' },
      {
        priorityLevel: 'P0', requestedCards: 8,
        usage: { p0InUseCards: 12, p0ActiveCount: 1, normalInUseCards: 72, normalActiveCount: 1 },
      },
    );
    expect(text).toMatch(/P0 预留已用 12\/16 卡/);
    expect(text).toMatch(/常规池已提交 72\/72 卡/);
    expect(text).toMatch(/本次 8 卡需 P0 预留 4 卡 \+ 常规池 4 卡/);
    expect(text).toMatch(/规则 R2/);
    expect(P0_CARDS).toBe(16);
  });

  it('常规池满/P0 溢出时同样带数字与 P1 不借预留说明', () => {
    const text = formatZoneBlock(
      { rule: 'R3', reason: 'x' },
      {
        priorityLevel: 'P1', requestedCards: 20,
        usage: { normalInUseCards: 60, normalActiveCount: 3, p0InUseCards: 0 },
      },
    );
    expect(text).toMatch(/常规池已提交 60\/72 卡/);
    expect(text).toMatch(/余量 12 卡/);
    expect(text).toMatch(/加本次 20 卡将超过容量 72 卡/);
    expect(text).toMatch(/不借用 P0 预留 16 卡/);
    expect(text).toMatch(/规则 R3/);
    expect(NORMAL_POOL_CARDS).toBe(72);
  });

  it('没有 usage 时（静态天花板路径）退回用 blocker.reason', () => {
    const text = formatZoneBlock(
      { rule: 'R3', reason: '该任务需要 80 卡，超出常规池容量 72 卡' },
      { priorityLevel: 'P1', requestedCards: 80, usage: null },
    );
    expect(text).toMatch(/超出常规池容量 72 卡/);
    expect(text).toMatch(/规则 R3/);
  });
});

describe('★显示名回查：覆盖「云端已建但本地没拿到 JobId」', () => {
  it('unconfirmed 且无 workload_id 的任务，按显示名计入占用', async () => {
    await clear();
    // 造一条 unconfirmed 的提交记录（无 workload_id）
    await dbm.getDb().run(
      `INSERT INTO app_requests (id, user_id, title, status, priority_level, workload_id, gpu, replicas)
       VALUES (?,?,?,?,?,?,?,?)`,
      'req-unconf-1', 'u1', '27B 微调', 'approved', 'P0', null, 16, 1,
    );
    await dbm.getDb().run(
      `INSERT INTO app_submissions (id, request_id, spec_version, state, client_token, attempt, started_at)
       VALUES (?,?,?,?,?,?,?)`,
      'sub-unconf-1', 'req-unconf-1', 1, 'unconfirmed', 't', 1, Math.floor(Date.now() / 1000),
    );

    // 云端确实有一个任务，名字符合 openlog-<title>-<id前8>
    const liveName = 'openlog-27B 微调-req-unco';   // requestId 前 8 位 = 'req-unco'
    const u = await resolveZoneUsage({
      listWorkloads: async () => [{ id: 'job-x', name: liveName }],
    });
    expect(u.ok).toBe(true);
    expect(u.p0InUseCards).toBe(16);      // 被算进去了
    expect(u.p0ActiveCount).toBe(1);
  });

  it('★对照：云端没有对应名字时，不计占用（不虚增）', async () => {
    await clear();
    await dbm.getDb().run(
      `INSERT INTO app_requests (id, user_id, title, status, priority_level, workload_id, gpu, replicas)
       VALUES (?,?,?,?,?,?,?,?)`,
      'req-unconf-2', 'u1', '别的任务', 'approved', 'P0', null, 16, 1,
    );
    await dbm.getDb().run(
      `INSERT INTO app_submissions (id, request_id, spec_version, state, client_token, attempt, started_at)
       VALUES (?,?,?,?,?,?,?)`,
      'sub-unconf-2', 'req-unconf-2', 1, 'unconfirmed', 't', 1, Math.floor(Date.now() / 1000),
    );

    const u = await resolveZoneUsage({
      listWorkloads: async () => [{ id: 'job-y', name: 'openlog-完全不相干-zzzzzzzz' }],
    });
    expect(u.p0InUseCards).toBe(0);
  });

  it('有 workload_id 时仍优先按 id 匹配（不因名字不同而漏算）', async () => {
    await clear();
    await dbm.getDb().run(
      `INSERT INTO app_requests (id, user_id, title, status, priority_level, workload_id, gpu, replicas)
       VALUES (?,?,?,?,?,?,?,?)`,
      'req-idmatch', 'u1', 't', 'approved', 'P0', 'job-exact', 8, 1,
    );
    const u = await resolveZoneUsage({
      listWorkloads: async () => [{ id: 'job-exact', name: '完全不同的名字' }],
    });
    expect(u.p0InUseCards).toBe(8);
  });
});

/**
 * ★卡数来源：取批准快照，不取行上的列值。
 *
 * ## 这组用例的性质：**防御性**，不是复现现网 bug
 *
 * 「行上 8 卡、快照 16 卡」这种分叉状态在现网**不可达** ——
 * `requests.js:651` 在 override 存在时会 `UPDATE … SET replicas = ?, gpu = ?`
 * 回写列，并用 `Object.assign(cur, …)` 同步内存行，所以列与快照始终一致。
 *
 * 那为什么还保留：记账规则应该绑在**审批事实（快照）**上，而不是绑在可能被
 * 其它路径（编辑、撤回重提、迁移脚本）改写的行上。这些用例是 SQL 直接构造的分叉，
 * 用来把「只认快照」这条规则钉死。
 *
 * `gpu: 0` 那条是**真实可达**的，守的是运算符选择（`!= null` 而非 `||`）。
 */
describe('★卡数来源：取批准快照，不取行上的列值（防御性，API 不可达分叉）', () => {
  it('★override 把 8 卡改成 16 卡批准 → 按 16 计（不按行上的 8）', async () => {
    await clear();
    await dbm.getDb().run(
      `INSERT INTO app_requests (id, user_id, title, status, priority_level, workload_id, gpu, replicas, approved_spec)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      'req-ovr-up', 'u1', 't', 'approved', 'P0', 'job-up', 8, 1,
      JSON.stringify({ gpu: 16, replicas: 1, priorityLevel: 'P0' }),
    );
    const u = await resolveZoneUsage({ listWorkloads: async () => [{ id: 'job-up' }] });
    expect(u.p0InUseCards).toBe(16);   // 不是 8
  });

  it('★override 把 16 卡改成 8 卡批准 → 按 8 计（不按行上的 16）', async () => {
    await clear();
    await dbm.getDb().run(
      `INSERT INTO app_requests (id, user_id, title, status, priority_level, workload_id, gpu, replicas, approved_spec)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      'req-ovr-dn', 'u1', 't', 'approved', 'P0', 'job-dn', 16, 1,
      JSON.stringify({ gpu: 8, replicas: 1, priorityLevel: 'P0' }),
    );
    const u = await resolveZoneUsage({ listWorkloads: async () => [{ id: 'job-dn' }] });
    expect(u.p0InUseCards).toBe(8);    // 不是 16；否则会挡住本可放行的申请
  });

  it('★v0.4 场景：两个「行上 8 卡、快照 16 卡」的任务 → 合计 32，P0 区超限可被发现', async () => {
    await clear();
    for (const i of [1, 2]) {
      await dbm.getDb().run(
        `INSERT INTO app_requests (id, user_id, title, status, priority_level, workload_id, gpu, replicas, approved_spec)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        `req-hit-${i}`, 'u1', 't', 'approved', 'P0', `job-hit-${i}`, 8, 1,
        JSON.stringify({ gpu: 16, replicas: 1, priorityLevel: 'P0' }),
      );
    }
    const u = await resolveZoneUsage({
      listWorkloads: async () => [{ id: 'job-hit-1' }, { id: 'job-hit-2' }],
    });
    // 若误用列值会得到 16（看似合规）；用快照才得到 32（真实超限）
    expect(u.p0InUseCards).toBe(32);
    expect(u.p0InUseCards).toBeGreaterThan(P0_CARDS);
  });

  it('无 approved_spec 时回退到行值（老数据兼容）', async () => {
    await clear();
    await dbm.getDb().run(
      `INSERT INTO app_requests (id, user_id, title, status, priority_level, workload_id, gpu, replicas, approved_spec)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      'req-nosnap', 'u1', 't', 'approved', 'P0', 'job-ns', 4, 2, null,
    );
    const u = await resolveZoneUsage({ listWorkloads: async () => [{ id: 'job-ns' }] });
    expect(u.p0InUseCards).toBe(8);    // 4 × 2
  });

  it('★gpu:0（纯 CPU 任务）是合法值，不能被 || 错算成行上的旧值', async () => {
    await clear();
    await dbm.getDb().run(
      `INSERT INTO app_requests (id, user_id, title, status, priority_level, workload_id, gpu, replicas, approved_spec)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      'req-cpu', 'u1', 't', 'approved', 'P0', 'job-cpu', 16, 1,
      JSON.stringify({ gpu: 0, replicas: 1, priorityLevel: 'P0' }),
    );
    const u = await resolveZoneUsage({ listWorkloads: async () => [{ id: 'job-cpu' }] });
    expect(u.p0InUseCards).toBe(0);    // 若用 || 会得到 16
  });
});
