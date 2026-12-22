/**
 * 审批通过 → 真实创建（任务 A2）。
 *
 * 派单的核心约束：**不能出现「批了但没创建」或「创建了但没记录」**。
 * 所以这里测的不是「创建成功」，而是两个失败方向：
 *   · 创建失败 → 审批状态必须回滚成 pending（否则申请人永远等不到资源）
 *   · 不传 createScope → 只记审批、不创建（审批流程不能被创建能力绑死）
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import { ensureTestMount, trainingSpec, TEST_MOUNT_ID, TEST_CONTAINER_PATH } from './helpers/request-fixture.mjs';
import os from 'node:os';
import path from 'node:path';

let dir;
let requestsMod;
let users;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlog-review-'));
  const db = await import('../../db/index.js');
  await db.initDb({ type: 'sqlite', path: path.join(dir, 'db.sqlite') });
  await ensureTestMount();
  users = await import('../users.js');
  await users.ensureUserSchema();
  requestsMod = await import('../requests.js');
});

afterAll(() => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const uniq = (p) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

/**
 * 系统只允许一个 root，所以 root 只建一次，后续用例复用。
 * 申请人每次新建（不同 org 隔离）。
 */
let sharedRoot = null;
async function getRoot() {
  if (sharedRoot) return sharedRoot;
  const rows = await (await import('../../db/index.js')).getDb().all("SELECT * FROM app_users WHERE role = 'root' LIMIT 1");
  sharedRoot = rows?.[0]
    ? { id: rows[0].id, role: 'root' }
    : await users.createUser({ username: uniq('root'), password: 'root-password-1', role: 'root' });
  return sharedRoot;
}

async function seed() {
  const org = await (await import('../orgs.js')).createOrg({ name: uniq('组'), canApply: true });
  const applicant = await users.createUser({ username: uniq('app'), password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
  const root = await getRoot();
  const req = await requestsMod.createRequest(
    { id: applicant.id, username: applicant.username, enabled: true, orgId: org.id, role: 'applicant' },
    { title: '单元测试任务', replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1, outputPath: `${TEST_CONTAINER_PATH}/run`, mountIds: [TEST_MOUNT_ID], image: 'test:latest', command: 'sleep 1' },
  );
  return { req, root };
}

/**
 * 测试用的「两区都空」占用快照。
 *
 * 生产路径不传这个字段（路由只从环境构造 createScope），所以它是**依赖注入**，
 * 不是「跳过校验」的开关 —— 校验逻辑照跑，只是数据来源换成固定值。
 */
const EMPTY_ZONE_USAGE = { ok: true, p0InUseCards: 0, p0ActiveCount: 0, normalInUseCards: 0, normalActiveCount: 0 };

describe('只记审批不创建', () => {
  it('不传 createScope 时审批成功但不产生 workloadId', async () => {
    const { req, root } = await seed();
    const out = await requestsMod.reviewRequest({ id: root.id, role: 'root' }, req.id, { status: 'approved' });
    expect(out.status).toBe('approved');
    expect(out.workloadId).toBeNull();
  });

  it('驳回时不创建', async () => {
    const { req, root } = await seed();
    const out = await requestsMod.reviewRequest({ id: root.id, role: 'root' }, req.id, { status: 'rejected', note: '规格不合理' });
    expect(out.status).toBe('rejected');
    expect(out.workloadId).toBeNull();
  });
});

describe('创建失败必须回滚', () => {
  it('创建返回失败 → 状态回到 pending，并记下原因', async () => {
    const { req, root } = await seed();
    // 用一个必然失败的范围：没有凭据
    const out = await requestsMod.reviewRequest(
      { id: root.id, role: 'root' }, req.id,
      { status: 'approved', createScope: { credentials: null, regionId: 'r', workspaceId: 'ws-test-0001', zoneUsage: EMPTY_ZONE_USAGE } },
    );
    expect(out.createFailed).toBe(true);
    expect(out.status).toBe('pending');       // ← 关键：回滚了
    expect(out.createError).toBeTruthy();
    expect(out.reviewedAt).toBeNull();        // 审批记录也被清掉
    expect(out.workloadId).toBeNull();
  });

  it('回滚后可以重新审批（不会被卡成已处理）', async () => {
    const { req, root } = await seed();
    await requestsMod.reviewRequest(
      { id: root.id, role: 'root' }, req.id,
      { status: 'approved', createScope: { credentials: null, regionId: 'r', workspaceId: 'ws-test-0001', zoneUsage: EMPTY_ZONE_USAGE } },
    );
    // 第二次审批应该还能进行（因为它已回到 pending）
    const out = await requestsMod.reviewRequest({ id: root.id, role: 'root' }, req.id, { status: 'rejected', note: '重试' });
    expect(out.status).toBe('rejected');
  });
});

describe('创建因任何原因失败都要回滚', () => {
  it('参数不全（缺 ResourceId）→ 回滚成 pending，不留在 approved', async () => {
    const { req, root } = await seed();
    const out = await requestsMod.reviewRequest(
      { id: root.id, role: 'root' }, req.id,
      { status: 'approved', createScope: { credentials: { accessKeyId: 'a', accessKeySecret: 'b' }, regionId: 'r', workspaceId: 'ws-test-0001', zoneUsage: EMPTY_ZONE_USAGE } },
    );
    /**
     * 这里不锁定具体错误文案：失败原因可能是「缺 ResourceId」「开关未开」
     * 「API 拒绝」等等。要守的是**不管因为什么失败，审批状态都必须回滚** ——
     * 否则申请人会停在「已批准」却永远等不到资源。
     */
    expect(out.createFailed).toBe(true);
    expect(out.status).toBe('pending');
    expect(String(out.createError).length).toBeGreaterThan(0);
  });
});

describe('管理员改规格（B 的要求）', () => {
  it('改规格后按新规格创建，并写回申请单', async () => {
    const { req, root } = await seed();
    // 原申请 1×1 卡，改成 1×2 卡
    const out = await requestsMod.reviewRequest(
      { id: root.id, role: 'root' }, req.id,
      { status: 'approved', override: { replicas: 1, gpu: 2, cpu: 16, memory: 128, hours: 2 } },
    );
    expect(out.replicas).toBe(1);
    expect(out.gpu).toBe(2);
    // 没传 createScope 所以不创建，但规格已经写回
    expect(out.workloadId).toBeNull();
  });

  it('改后的规格不合法（路径不合规）→ 拒绝，不写回', async () => {
    const { req, root } = await seed();
    await expect(requestsMod.reviewRequest(
      { id: root.id, role: 'root' }, req.id,
      { status: 'approved', override: { replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 2, outputPath: '/root/bad' } },
    )).rejects.toMatchObject({ code: 'OVERRIDE_INVALID' });
  });

  it('改后的时长超 7 天 → 拒绝', async () => {
    const { req, root } = await seed();
    await expect(requestsMod.reviewRequest(
      { id: root.id, role: 'root' }, req.id,
      { status: 'approved', override: { replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 24 * 8 } },
    )).rejects.toMatchObject({ code: 'OVERRIDE_INVALID' });
  });

  it('驳回时不接受 override（不能通过改规格绕过驳回）', async () => {
    const { req, root } = await seed();
    const out = await requestsMod.reviewRequest(
      { id: root.id, role: 'root' }, req.id,
      { status: 'rejected', note: '不合适', override: { replicas: 9, gpu: 9, cpu: 1, memory: 1 } },
    );
    expect(out.status).toBe('rejected');
    expect(out.replicas).toBe(1);   // 原规格没被改
  });
});

describe('批准快照：缺配置时拒绝创建，不回落默认值（v3 派单）', () => {
  /**
   * v3 明确要求「移除短测兜底」：
   * 以前缺命令会 `|| 'sleep 60'`、缺镜像会落到写死的训练镜像 ——
   * 那样会创建一个「看起来成功但根本不是用户要跑的东西」的任务。
   * 现在必须在调 PAI 之前报明确错误。
   */
  let rootId;
  let appUser;

  beforeAll(async () => {
    const { getDb } = await import('../../db/index.js');
    const rows = await getDb().all("SELECT id FROM app_users WHERE role='root' LIMIT 1");
    rootId = rows?.[0]?.id
      || (await users.createUser({ username: `r${Date.now().toString(36)}`, password: 'root-pass-1234', role: 'root' })).id;
    const orgs = await import('../orgs.js');
    const org = await orgs.createOrg({ name: `g${Date.now().toString(36)}`, canApply: true });
    appUser = await users.createUser({
      username: `a${Date.now().toString(36)}`,
      password: 'applicant-pass-1', role: 'applicant', orgId: org.id,
    });
  });

  /**
   * 每个用例建**新申请人**：同一用户同时只能有一条 pending，
   * 复用会撞上「你已有一张待审批的申请」。
   */
  const mkApplicant = async () => {
    const orgs = await import('../orgs.js');
    const org = await orgs.createOrg({ name: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, canApply: true });
    return users.createUser({
      username: `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      password: 'applicant-pass-1', role: 'applicant', orgId: org.id,
    });
  };

  const mkApprovedAttempt = async (mutate) => {
    const u = await mkApplicant();
    const req = await requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: u.orgId, role: 'applicant' },
      { title: 'spec-test', replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1,
        outputPath: `${TEST_CONTAINER_PATH}/run`, mountIds: [TEST_MOUNT_ID], image: 'test:latest', command: 'sleep 1' },
    );
    const dbm = await import('../../db/index.js');
    // 注意：传的是 getDb() 的返回值（连接），不是 getDb 函数本身
    await mutate(req.id, dbm.getDb());
    return requestsMod.reviewRequest({ id: rootId, role: 'root' }, req.id, {
      status: 'approved',
      createScope: { credentials: { accessKeyId: 'a', accessKeySecret: 'b' }, regionId: 'r', workspaceId: 'ws', zoneUsage: EMPTY_ZONE_USAGE },
    });
  };

  it('★缺启动命令 → 拒绝创建、回滚成 pending、原因指明「启动命令」', async () => {
    const out = await mkApprovedAttempt(async (id, getDb) => {
      await getDb.run("UPDATE app_requests SET command='' WHERE id = ?", id);
    });
    expect(out.status).toBe('pending');
    expect(out.createFailed).toBe(true);
    expect(out.createError).toMatch(/启动命令/);
    // 关键：不能出现「用 sleep 兜底跑起来了」的痕迹
    expect(out.workloadId).toBeNull();
  });

  it('★缺镜像 → 拒绝创建、原因指明「镜像」', async () => {
    const out = await mkApprovedAttempt(async (id, getDb) => {
      await getDb.run("UPDATE app_requests SET image='' WHERE id = ?", id);
    });
    expect(out.status).toBe('pending');
    expect(out.createError).toMatch(/镜像/);
    expect(out.workloadId).toBeNull();
  });

  it('批准时写入规格快照（approved_spec 可读且含关键字段）', async () => {
    const u = await mkApplicant();
    const req = await requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: u.orgId, role: 'applicant' },
      { title: 'snapshot-test', replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 2,
        outputPath: `${TEST_CONTAINER_PATH}/snap`, mountIds: [TEST_MOUNT_ID], image: 'snap:1', command: 'run.sh' },
    );
    const out = await requestsMod.reviewRequest({ id: rootId, role: 'root' }, req.id, { status: 'approved' });
    const dbm2 = await import('../../db/index.js');
    const row = (await dbm2.getDb().all('SELECT approved_spec, spec_version FROM app_requests WHERE id = ?', req.id))[0];
    const snap = JSON.parse(row.approved_spec);
    expect(snap).toMatchObject({
      image: 'snap:1', command: 'run.sh', gpu: 1, replicas: 1, hours: 2,
    });
    expect(snap.mountIds).toEqual([TEST_MOUNT_ID]);
    expect(snap.snapshotOf).toBe('approval');
    expect(out.approvedSpec).toBeTruthy();
  });
});

describe('★规格变更先合并再拍快照（v3 复审要求）', () => {
  let rootId2;
  const mkApp = async () => {
    const orgs = await import('../orgs.js');
    const org = await orgs.createOrg({ name: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, canApply: true });
    return users.createUser({
      username: `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      password: 'applicant-pass-1', role: 'applicant', orgId: org.id,
    });
  };
  beforeAll(async () => {
    const { getDb } = await import('../../db/index.js');
    const rows = await getDb().all("SELECT id FROM app_users WHERE role='root' LIMIT 1");
    rootId2 = rows?.[0]?.id || (await users.createUser({ username: `r${Date.now().toString(36)}`, password: 'root-pass-1234', role: 'root' })).id;
  });

  it('★原申请 8 卡、审批改成 1 卡 → 快照与最终请求都是 1 卡', async () => {
    const u = await mkApp();
    const req = await requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: u.orgId, role: 'applicant' },
      { title: 'shrink', replicas: 1, gpu: 8, cpu: 64, memory: 512, hours: 2,
        outputPath: `${TEST_CONTAINER_PATH}/shrink`, mountIds: [TEST_MOUNT_ID], image: 'img:1', command: 'run.sh' },
    );
    const out = await requestsMod.reviewRequest({ id: rootId2, role: 'root' }, req.id, {
      status: 'approved',
      override: { replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 2 },
    });
    // 申请单被改成 1 卡
    expect(out.gpu).toBe(1);
    // 快照也是 1 卡（不是原申请的 8）
    expect(out.approvedSpec).toMatchObject({ gpu: 1, cpu: 8, memory: 64, replicas: 1 });
    // 直接从库里再确认一次，排除「只是返回值对」
    const { getDb } = await import('../../db/index.js');
    const row = (await getDb().all('SELECT approved_spec FROM app_requests WHERE id = ?', req.id))[0];
    expect(JSON.parse(row.approved_spec)).toMatchObject({ gpu: 1 });
  });

  it('★变更后的规格校验失败 → 保持 pending，且不产生提交记录', async () => {
    const u = await mkApp();
    const req = await requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: u.orgId, role: 'applicant' },
      { title: 'badoverride', replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1,
        outputPath: `${TEST_CONTAINER_PATH}/ok`, mountIds: [TEST_MOUNT_ID], image: 'img:1', command: 'run.sh' },
    );
    await expect(requestsMod.reviewRequest({ id: rootId2, role: 'root' }, req.id, {
      status: 'approved',
      // /root 不在任何授权挂载下 → 准入拒绝
      override: { replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1, outputPath: '/root/bad' },
      createScope: { credentials: { accessKeyId: 'a', accessKeySecret: 'b' }, regionId: 'r', workspaceId: 'ws', zoneUsage: EMPTY_ZONE_USAGE },
    })).rejects.toMatchObject({ code: 'OVERRIDE_INVALID' });

    const { getDb } = await import('../../db/index.js');
    const row = (await getDb().all('SELECT status, approved_spec FROM app_requests WHERE id = ?', req.id))[0];
    expect(row.status).toBe('pending');
    expect(row.approved_spec || '').toBe('');
    // 没有提交记录（没发创建请求）
    const subs = await getDb().all('SELECT id FROM app_submissions WHERE request_id = ?', req.id);
    expect(subs).toHaveLength(0);
  });
});

describe('★并发：双击与跨版本只发一次创建（v3 复审要求）', () => {
  let rootId3;
  const mkApp2 = async () => {
    const orgs = await import('../orgs.js');
    const org = await orgs.createOrg({ name: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, canApply: true });
    return users.createUser({
      username: `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      password: 'applicant-pass-1', role: 'applicant', orgId: org.id,
    });
  };
  const mkReq = async (u, over = {}) => requestsMod.createRequest(
    { id: u.id, username: u.username, enabled: true, orgId: u.orgId, role: 'applicant' },
    { title: 'conc', replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1,
      outputPath: `${TEST_CONTAINER_PATH}/conc`, mountIds: [TEST_MOUNT_ID], image: 'img:1', command: 'run.sh', ...over },
  );

  beforeAll(async () => {
    const { getDb } = await import('../../db/index.js');
    const rows = await getDb().all("SELECT id FROM app_users WHERE role='root' LIMIT 1");
    rootId3 = rows?.[0]?.id || (await users.createUser({ username: `r${Date.now().toString(36)}`, password: 'root-pass-1234', role: 'root' })).id;
  });

  it('★同一申请双击：只成功一次，另一次得到业务冲突（不是驱动层错误）', async () => {
    const u = await mkApp2();
    const req = await mkReq(u);
    const scope = { credentials: { accessKeyId: 'a', accessKeySecret: 'b' }, regionId: 'r', workspaceId: 'ws', zoneUsage: EMPTY_ZONE_USAGE };
    const results = await Promise.allSettled([
      requestsMod.reviewRequest({ id: rootId3, role: 'root' }, req.id, { status: 'approved', createScope: scope }),
      requestsMod.reviewRequest({ id: rootId3, role: 'root' }, req.id, { status: 'approved', createScope: scope }),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    // 必须是业务冲突码，不能是 cannot start a transaction within a transaction 这类驱动错误
    expect(['ALREADY_REVIEWED', 'PENDING_SUBMISSION']).toContain(failed[0].reason?.code);
    expect(String(failed[0].reason?.message)).not.toMatch(/within a transaction/i);
  });

  it('★并发后最多一条活跃提交记录（不会重复建单）', async () => {
    const u = await mkApp2();
    const req = await mkReq(u);
    const scope = { credentials: { accessKeyId: 'a', accessKeySecret: 'b' }, regionId: 'r', workspaceId: 'ws', zoneUsage: EMPTY_ZONE_USAGE };
    await Promise.allSettled([
      requestsMod.reviewRequest({ id: rootId3, role: 'root' }, req.id, { status: 'approved', createScope: scope }),
      requestsMod.reviewRequest({ id: rootId3, role: 'root' }, req.id, { status: 'approved', createScope: scope }),
      requestsMod.reviewRequest({ id: rootId3, role: 'root' }, req.id, { status: 'approved', createScope: scope }),
    ]);
    const { getDb } = await import('../../db/index.js');
    const subs = await getDb().all(
      "SELECT id FROM app_submissions WHERE request_id = ? AND state IN ('submitting','submitted','unconfirmed')",
      req.id,
    );
    expect(subs.length).toBeLessThanOrEqual(1);
  });

  it('跨版本并发（两个不同 spec_version）也只发一次', async () => {
    const u = await mkApp2();
    const req = await mkReq(u);
    const { getDb } = await import('../../db/index.js');
    // 手工造一条已存在的活跃提交，模拟「另一版本已经在提交中」
    await getDb().run(
      "INSERT INTO app_submissions (id, request_id, spec_version, state, client_token, attempt, started_at) VALUES (?,?,?,?,?,?,?)",
      `pre-${Date.now()}`, req.id, 1, 'submitting', 'pre', 1, Math.floor(Date.now() / 1000),
    );
    await expect(requestsMod.reviewRequest({ id: rootId3, role: 'root' }, req.id, {
      status: 'approved',
      createScope: { credentials: { accessKeyId: 'a', accessKeySecret: 'b' }, regionId: 'r', workspaceId: 'ws', zoneUsage: EMPTY_ZONE_USAGE },
    })).rejects.toMatchObject({ code: 'PENDING_SUBMISSION' });
    // 审批状态回滚，且没有新增提交记录
    const row = (await getDb().all('SELECT status FROM app_requests WHERE id = ?', req.id))[0];
    expect(row.status).toBe('pending');
    const subs = await getDb().all('SELECT id FROM app_submissions WHERE request_id = ?', req.id);
    expect(subs).toHaveLength(1);
  });
});

describe('★审批人可直接修「跑什么」（镜像/命令/输入路径）', () => {
  let rid;
  const mk = async () => {
    const orgs = await import('../orgs.js');
    const org = await orgs.createOrg({ name: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, canApply: true });
    const u = await users.createUser({
      username: `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      password: 'applicant-pass-1', role: 'applicant', orgId: org.id,
    });
    return requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: u.orgId, role: 'applicant' },
      { title: 'spec-edit', replicas: 1, gpu: 8, cpu: 64, memory: 512, hours: 2,
        outputPath: `${TEST_CONTAINER_PATH}/e`, mountIds: [TEST_MOUNT_ID],
        image: 'orig:1', command: 'orig.sh', inputPath: 'orig-data' },
    );
  };
  beforeAll(async () => {
    const { getDb } = await import('../../db/index.js');
    const rows = await getDb().all("SELECT id FROM app_users WHERE role='root' LIMIT 1");
    rid = rows?.[0]?.id || (await users.createUser({ username: `r${Date.now().toString(36)}`, password: 'root-pass-1234', role: 'root' })).id;
  });

  it('★改镜像与命令后，快照记录的是新值', async () => {
    const req = await mk();
    const out = await requestsMod.reviewRequest({ id: rid, role: 'root' }, req.id, {
      status: 'approved',
      override: { replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 2,
        image: 'patched:2', command: 'patched.sh', inputPath: 'patched-data' },
    });
    expect(out.approvedSpec).toMatchObject({
      image: 'patched:2', command: 'patched.sh', inputPath: 'patched-data', gpu: 1,
    });
    expect(out.image).toBe('patched:2');
    expect(out.command).toBe('patched.sh');
  });

  it('★改成空镜像（且无模板）→ 拒绝，状态仍 pending', async () => {
    const req = await mk();
    await expect(requestsMod.reviewRequest({ id: rid, role: 'root' }, req.id, {
      status: 'approved',
      override: { replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 2, image: '', templateId: '' },
    })).rejects.toMatchObject({ code: 'OVERRIDE_INVALID' });
    const { getDb } = await import('../../db/index.js');
    const row = (await getDb().all('SELECT status, image FROM app_requests WHERE id = ?', req.id))[0];
    expect(row.status).toBe('pending');
    expect(row.image).toBe('orig:1');    // 原规格未被改
  });

  it('★改成空命令 → 拒绝', async () => {
    const req = await mk();
    await expect(requestsMod.reviewRequest({ id: rid, role: 'root' }, req.id, {
      status: 'approved',
      override: { replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 2, command: '' },
    })).rejects.toMatchObject({ code: 'OVERRIDE_INVALID' });
  });
});

describe('★创建失败回滚要清干净（快照与有效期）', () => {
  let rid4;
  const mk = async () => {
    const orgs = await import('../orgs.js');
    const org = await orgs.createOrg({ name: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, canApply: true });
    const u = await users.createUser({
      username: `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      password: 'applicant-pass-1', role: 'applicant', orgId: org.id,
    });
    return requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: u.orgId, role: 'applicant' },
      { title: 'rb', replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1,
        outputPath: `${TEST_CONTAINER_PATH}/rb`, mountIds: [TEST_MOUNT_ID], image: 'i:1', command: 'c' },
    );
  };
  beforeAll(async () => {
    const { getDb } = await import('../../db/index.js');
    const rows = await getDb().all("SELECT id FROM app_users WHERE role='root' LIMIT 1");
    rid4 = rows?.[0]?.id || (await users.createUser({ username: `r${Date.now().toString(36)}`, password: 'root-pass-1234', role: 'root' })).id;
  });

  it('★创建失败回滚后，approved_spec 与 expires_at 都被清空', async () => {
    const req = await mk();
    const out = await requestsMod.reviewRequest({ id: rid4, role: 'root' }, req.id, {
      status: 'approved',
      // 缺 workspace → NO_JOB_WORKSPACE，属于「明确未受理」
      createScope: { credentials: { accessKeyId: 'a', accessKeySecret: 'b' }, regionId: 'r', workspaceId: '', zoneUsage: EMPTY_ZONE_USAGE },
    });
    expect(out.status).toBe('pending');
    expect(out.createFailed).toBe(true);

    const { getDb } = await import('../../db/index.js');
    const row = (await getDb().all(
      'SELECT status, approved_spec, expires_at, reviewed_at, workload_id FROM app_requests WHERE id = ?', req.id,
    ))[0];
    expect(row.status).toBe('pending');
    expect(row.approved_spec).toBeNull();
    expect(row.expires_at).toBeNull();
    expect(row.reviewed_at).toBeNull();
    expect(row.workload_id).toBeNull();
    // 对外接口也不该再吐快照
    expect(out.approvedSpec).toBeNull();
  });
});

describe('★v0.4：优先级等级进数据流（R5）', () => {
  const mkApp = async (over = {}) => {
    const orgs = await import('../orgs.js');
    const org = await orgs.createOrg({ name: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, canApply: true });
    const u = await users.createUser({
      username: `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      password: 'applicant-pass-1', role: 'applicant', orgId: org.id,
    });
    return { u, org };
  };
  const base = {
    title: 'prio', replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1,
    outputPath: `${TEST_CONTAINER_PATH}/p`, mountIds: [TEST_MOUNT_ID], image: 'i:1', command: 'c',
  };

  it('不传优先级 → 缺省 P1（不是 P0）', async () => {
    const { u, org } = await mkApp();
    const req = await requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: org.id, role: 'applicant' }, { ...base },
    );
    expect(req.priorityLevel).toBe('P1');
  });

  it('显式 P0 → 落库并回显', async () => {
    const { u, org } = await mkApp();
    const req = await requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: org.id, role: 'applicant' },
      { ...base, priorityLevel: 'p0' },   // 小写也应被规范成 P0
    );
    expect(req.priorityLevel).toBe('P0');
  });

  it('★非法等级 → 400 INVALID_PRIORITY_LEVEL（不静默回落）', async () => {
    const { u, org } = await mkApp();
    await expect(requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: org.id, role: 'applicant' },
      { ...base, priorityLevel: 'P9' },
    )).rejects.toMatchObject({ code: 'INVALID_PRIORITY_LEVEL' });
  });

  it('★优先级必须进批准快照（创建时按快照取值）', async () => {
    const { u, org } = await mkApp();
    const { getDb } = await import('../../db/index.js');
    const rows = await getDb().all("SELECT id FROM app_users WHERE role='root' LIMIT 1");
    const rootId = rows[0].id;
    const req = await requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: org.id, role: 'applicant' },
      { ...base, priorityLevel: 'P0' },
    );
    const out = await requestsMod.reviewRequest({ id: rootId, role: 'root' }, req.id, { status: 'approved' });
    expect(out.approvedSpec).toMatchObject({ priorityLevel: 'P0' });
  });

  it('★批准后改申请单的 priority_level 不影响已拍快照', async () => {
    const { u, org } = await mkApp();
    const { getDb } = await import('../../db/index.js');
    const rows = await getDb().all("SELECT id FROM app_users WHERE role='root' LIMIT 1");
    const rootId = rows[0].id;
    const req = await requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: org.id, role: 'applicant' },
      { ...base, priorityLevel: 'P1' },
    );
    await requestsMod.reviewRequest({ id: rootId, role: 'root' }, req.id, { status: 'approved' });
    await getDb().run("UPDATE app_requests SET priority_level = 'P0' WHERE id = ?", req.id);
    const row = (await getDb().all('SELECT approved_spec FROM app_requests WHERE id = ?', req.id))[0];
    expect(JSON.parse(row.approved_spec).priorityLevel).toBe('P1');   // 快照仍是 P1
  });
});

describe('★v0.4 静态天花板：申请阶段就拦住超配额卡数', () => {
  const mkApp = async () => {
    const orgs = await import('../orgs.js');
    const org = await orgs.createOrg({ name: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, canApply: true });
    const u = await users.createUser({
      username: `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      password: 'applicant-pass-1', role: 'applicant', orgId: org.id,
    });
    return { u, org };
  };
  const base = {
    title: 'cap', cpu: 8, memory: 64, hours: 1,
    outputPath: `${TEST_CONTAINER_PATH}/c`, mountIds: [TEST_MOUNT_ID], image: 'i:1', command: 'c',
  };

  it('★P1 要 128 卡（8×16，超过配额 96）→ 拒绝，报常规池容量', async () => {
    const { u, org } = await mkApp();
    await expect(requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: org.id, role: 'applicant' },
      { ...base, replicas: 8, gpu: 16 },
    )).rejects.toMatchObject({ code: 'NORMAL_POOL_CAPACITY_EXCEEDED' });
  });

  it('★P0 要 32 卡（16 预留 + 16 常规）→ 放行', async () => {
    const { u, org } = await mkApp();
    const req = await requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: org.id, role: 'applicant' },
      { ...base, replicas: 4, gpu: 8, priorityLevel: 'P0' },
    );
    expect(req.totalCards).toBe(32);
  });
  it('★P0 要 96 卡（超过 88 上限）→ 拒绝，报 P0 申请上限', async () => {
    const { u, org } = await mkApp();
    await expect(requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: org.id, role: 'applicant' },
      { ...base, replicas: 8, gpu: 12, priorityLevel: 'P0' },
    )).rejects.toMatchObject({ code: 'P0_CAPACITY_EXCEEDED' });
  });

  it('P1 要 72 卡（恰好常规池上限）→ 放行', async () => {
    const { u, org } = await mkApp();
    const req = await requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: org.id, role: 'applicant' },
      { ...base, replicas: 8, gpu: 9 },   // 72 卡
    );
    expect(req.totalCards).toBe(72);
  });

  it('★P0 要 16 卡（恰好 P0 预留）→ 放行', async () => {
    const { u, org } = await mkApp();
    const req = await requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: org.id, role: 'applicant' },
      { ...base, replicas: 1, gpu: 16, priorityLevel: 'P0' },
    );
    expect(req.priorityLevel).toBe('P0');
    expect(req.totalCards).toBe(16);
  });

  it('报错文案带规则号与算式（不是笼统的「准入失败」）', async () => {
    const { u, org } = await mkApp();
    try {
      await requestsMod.createRequest(
        { id: u.id, username: u.username, enabled: true, orgId: org.id, role: 'applicant' },
        { ...base, replicas: 8, gpu: 16 },
      );
      throw new Error('应当抛出');
    } catch (err) {
      expect(err.message).toMatch(/常规池容量 72 卡/);
      expect(err.message).toMatch(/96 − 8 DSW − 16 P0 = 72/);
    }
  });
});

describe('#392 审批 override 档位上限集成/负向', () => {
  const base = {
    title: 'override-cap', cpu: 8, memory: 64, hours: 1,
    outputPath: `${TEST_CONTAINER_PATH}/override`, mountIds: [TEST_MOUNT_ID], image: 'i:1', command: 'c',
  };
  async function mkP0() {
    const org = await (await import('../orgs.js')).createOrg({ name: uniq('g'), canApply: true });
    const u = await users.createUser({ username: uniq('a'), password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
    const root = await getRoot();
    const req = await requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: org.id, role: 'applicant' },
      { ...base, replicas: 1, gpu: 16, priorityLevel: 'P0' },
    );
    return { req, root };
  }
  it('P0 原申请 16 卡 → override 88 卡（8×11）批准成功，快照 capCards=88', async () => {
    const { req, root } = await mkP0();
    const out = await requestsMod.reviewRequest({ id: root.id, role: 'root' }, req.id, {
      status: 'approved', override: { replicas: 8, gpu: 11, cpu: 8, memory: 64, hours: 1 },
    });
    expect(out.status).toBe('approved');
    expect(out.replicas).toBe(8); expect(out.gpu).toBe(11);
    expect(out.totalCards).toBe(88);
    const { getDb } = await import('../../db/index.js');
    const row = (await getDb().all('SELECT approved_spec FROM app_requests WHERE id = ?', req.id))[0];
    const snap = JSON.parse(row.approved_spec);
    expect(snap.capCards).toBe(88); expect(snap.zone).toBe('p0'); expect(snap.priorityLevel).toBe('P0');
  });
  it('P0 原申请 16 卡 → override 96 卡（8×12）超限拦截 P0_CAPACITY_EXCEEDED，申请保持 pending', async () => {
    const { req, root } = await mkP0();
    await expect(requestsMod.reviewRequest({ id: root.id, role: 'root' }, req.id, {
      status: 'approved', override: { replicas: 8, gpu: 12, cpu: 8, memory: 64, hours: 1 },
    })).rejects.toMatchObject({ code: 'P0_CAPACITY_EXCEEDED' });
    const { getDb } = await import('../../db/index.js');
    const row = (await getDb().all('SELECT status FROM app_requests WHERE id = ?', req.id))[0];
    expect(row.status).toBe('pending');
  });
});

describe('#394 P1 override 档位上限集成/负向', () => {
  const base = {
    title: 'p1-override-cap', cpu: 8, memory: 64, hours: 1,
    outputPath: `${TEST_CONTAINER_PATH}/p1override`, mountIds: [TEST_MOUNT_ID], image: 'i:1', command: 'c',
  };
  it('P1 原申请 1 卡 → override 80 卡（8×10）拦截 NORMAL_POOL_CAPACITY_EXCEEDED，保持 pending', async () => {
    const org = await (await import('../orgs.js')).createOrg({ name: uniq('g'), canApply: true });
    const u = await users.createUser({ username: uniq('a'), password: 'applicant-pass-1', role: 'applicant', orgId: org.id });
    const root = await getRoot();
    const req = await requestsMod.createRequest(
      { id: u.id, username: u.username, enabled: true, orgId: org.id, role: 'applicant' },
      { ...base, replicas: 1, gpu: 1, priorityLevel: 'P1' },
    );
    await expect(requestsMod.reviewRequest({ id: root.id, role: 'root' }, req.id, {
      status: 'approved', override: { replicas: 8, gpu: 10, cpu: 8, memory: 64, hours: 1 },
    })).rejects.toMatchObject({ code: 'NORMAL_POOL_CAPACITY_EXCEEDED' });
    const { getDb } = await import('../../db/index.js');
    const row = (await getDb().all('SELECT status FROM app_requests WHERE id = ?', req.id))[0];
    expect(row.status).toBe('pending');
  });
});
