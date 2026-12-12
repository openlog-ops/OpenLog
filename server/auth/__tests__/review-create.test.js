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
import os from 'node:os';
import path from 'node:path';

let dir;
let requestsMod;
let users;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlog-review-'));
  const db = await import('../../db/index.js');
  await db.initDb({ type: 'sqlite', path: path.join(dir, 'db.sqlite') });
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
    { title: '单元测试任务', replicas: 1, gpu: 1, cpu: 8, memory: 64, hours: 1, outputPath: '/mnt/data/ut' },
  );
  return { req, root };
}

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
      { status: 'approved', createScope: { credentials: null, regionId: 'r', workspaceId: '206821' } },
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
      { status: 'approved', createScope: { credentials: null, regionId: 'r', workspaceId: '206821' } },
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
      { status: 'approved', createScope: { credentials: { accessKeyId: 'a', accessKeySecret: 'b' }, regionId: 'r', workspaceId: '206821' } },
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
