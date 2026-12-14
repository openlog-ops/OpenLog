/**
 * ★R5 的适用字段清单：批准快照 → 创建体的映射必须逐字段成立。
 *
 * ## 为什么单独一个文件
 *
 * 我在**优先级**上贯彻了「创建时按快照取值」，还写了测试守着
 * 「批准后改申请单不改变快照」—— 但**卡数直接用了行值**，读出来才发现。
 * 根因不是选错数据源，而是**把一条原则当成了一处修补**：
 * 落实在它恰好出现的那一个字段上，就以为做完了。
 *
 * 所以这个文件的组织方式是**按字段列清单**，而不是按 issue 组织：
 *
 *   image / command / inputPath / mountIds / gpu / replicas / cpu / memory / hours
 *
 * 每一行都要能回答「创建时取的是快照还是行值」。将来快照加字段，就加一行。
 *
 * ## 约束
 *
 * `createJob` 是动态导入的（requests.js:398），这里 mock 掉它来**捕获创建体**，
 * 不触碰任何真实 PAI。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

// fixture 会间接 import db（mounts.js → db/index.js），静态导入会让 SQLITE_PATH
// 在隔离环境设好之前就固定 —— 守卫会直接拦下。所以改为动态导入。
let ensureTestMount;
let TEST_MOUNT_ID;
let TEST_CONTAINER_PATH;

/** 捕获每次 createJob 收到的 spec */
const captured = [];

vi.mock('../../pai/dlc.js', () => ({
  createJob: vi.fn(async (args) => {
    captured.push(args);
    // 造一个成功的返回，让审批流程走完（写入 workload_id）
    return { ok: true, jobId: `mock-job-${captured.length}`, raw: {} };
  }),
  // 其它导出保持最小可用，避免被间接引用时报错
  DEFAULT_MAX_RUNNING_MINUTES: 7 * 24 * 60,
}));

let handle;
let requestsMod;
let users;
let dbm;

const EMPTY_ZONE_USAGE = {
  ok: true, p0InUseCards: 0, p0ActiveCount: 0, normalInUseCards: 0, normalActiveCount: 0,
};

beforeAll(async () => {
  handle = await initIsolatedDb();
  dbm = await import('../../db/index.js');
  ({ ensureTestMount, TEST_MOUNT_ID, TEST_CONTAINER_PATH } = await import('./helpers/request-fixture.mjs'));
  await ensureTestMount();
  users = await import('../users.js');
  await users.ensureUserSchema();
  requestsMod = await import('../requests.js');
});

afterAll(() => handle?.cleanup());

async function makeApplicant() {
  const orgs = await import('../orgs.js');
  const suffix = Math.random().toString(36).slice(2, 7);
  const org = await orgs.createOrg({ name: `o${suffix}`, canApply: true });
  const u = await users.createUser({
    username: `u${suffix}`, password: 'applicant-pass-1', role: 'applicant', orgId: org.id,
  });
  return { id: u.id, username: u.username, enabled: true, orgId: org.id, role: 'applicant' };
}

async function rootReviewer() {
  // 隔离库是空的，没有预置 root —— 按需建一个（审批权限需要 root 或 apply.review）
  const rows = await dbm.getDb().all("SELECT id FROM app_users WHERE role='root' LIMIT 1");
  if (rows.length) return { id: rows[0].id, role: 'root' };
  const root = await users.createUser({
    username: 'root-reviewer', password: 'root-pass-1234', role: 'root',
  });
  return { id: root.id, role: 'root' };
}

const applied = () => ({
  title: '快照字段映射', replicas: 1, gpu: 8, cpu: 8, memory: 64, hours: 1,
  outputPath: `${TEST_CONTAINER_PATH}/o`, mountIds: [TEST_MOUNT_ID],
  image: 'applied:1', command: 'python applied.py', inputPath: 'in/applied',
  priorityLevel: 'P1',
});

const OVERRIDE = {
  replicas: 2, gpu: 16, cpu: 32, memory: 128, hours: 3,
  image: 'approved:2', command: 'python approved.py', inputPath: 'in/approved',
};

describe('★批准快照 → 创建体：逐字段核对（R5 适用字段清单）', () => {
  it('override 改过的每个字段，创建体里都取**快照值**而不是申请时的行值', async () => {
    captured.length = 0;
    const applicant = await makeApplicant();
    const req = await requestsMod.createRequest(applicant, applied());
    const reviewer = await rootReviewer();

    await requestsMod.reviewRequest(reviewer, req.id, {
      status: 'approved',
      override: OVERRIDE,
      createScope: {
        credentials: { accessKeyId: 'a', accessKeySecret: 'b' },
        regionId: 'r', workspaceId: 'ws-test-0001',
        zoneUsage: EMPTY_ZONE_USAGE,
      },
    });

    expect(captured).toHaveLength(1);
    const spec = captured[0].spec;

    // ── 逐字段断言（每一行都是 R5 的一个适用点）──
    expect(spec.image, 'image 必须取快照').toBe('approved:2');
    expect(spec.command, 'command 必须取快照').toBe('python approved.py');
    /**
     * inputPath **不落在顶层字段**，而是折进 DataSources 的 `Uri`
     * （见 `mounts.js` 的 buildDataSources：子路径拼进 Uri，不用独立的 SubPath）。
     * 所以这里断言 Uri 里出现的是**快照值** `in/approved`，而不是申请时的 `in/applied`。
     */
    const uris = (spec.dataSources || []).map((d) => d.Uri).join(' ');
    expect(uris, 'inputPath 必须取快照').toContain('in/approved');
    expect(uris, '不能出现申请时的旧值').not.toContain('in/applied');

    // 显示名规则来自 reconcile.js，创建与对账必须用同一套（否则对账找不到任务）
    expect(spec.displayName, 'displayName 必须是 openlog-<title>-<id8>').toMatch(/^openlog-.+-.{8}$/);
    expect(spec.gpuPerWorker, 'gpu 必须取快照（16 而不是申请时的 8）').toBe(16);
    expect(spec.workers, 'replicas 必须取快照（2 而不是 1）').toBe(2);
    expect(spec.cpuPerWorker, 'cpu 必须取快照').toBe(32);
    expect(spec.memoryPerWorker, 'memory 必须取快照').toBe('128Gi');
    expect(spec.maxRunningMinutes, 'hours 必须取快照（3h → 180 分钟，不是 1h→60）').toBe(180);
  });

  it('★未 override 时，快照值 = 申请值（不因走快照而丢失原始规格）', async () => {
    captured.length = 0;
    const applicant = await makeApplicant();
    const req = await requestsMod.createRequest(applicant, applied());
    const reviewer = await rootReviewer();

    await requestsMod.reviewRequest(reviewer, req.id, {
      status: 'approved',
      createScope: {
        credentials: { accessKeyId: 'a', accessKeySecret: 'b' },
        regionId: 'r', workspaceId: 'ws-test-0001',
        zoneUsage: EMPTY_ZONE_USAGE,
      },
    });

    const spec = captured[0].spec;
    expect(spec.image).toBe('applied:1');
    expect(spec.gpuPerWorker).toBe(8);
    expect(spec.workers).toBe(1);
    expect(spec.maxRunningMinutes).toBe(60);   // 1 小时
  });
});
