/**
 * 用户、密码与会话。
 *
 * 关键不变量：
 *   1. 密码哈希永不回传（publicUser 不含 password_hash）
 *   2. 最后一名可用管理员不能被降级/禁用/删除 —— 否则整个系统再也进不去
 *   3. 会话 token 改角色后立刻按新角色算（payload 不缓存角色）
 *   4. 篡改 token 一律无效
 *
 * 用户名带随机后缀：数据库模块是进程内单例（initDb 检测到已初始化会复用），
 * 同进程里别的测试可能已建过用户，固定名字会互相踩。随机后缀让每个用例独立，
 * 不依赖「先清库」这种脆弱前置。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let dir;
let users;
let session;
let n = 0;
/** 每次调用都返回新的唯一用户名；同一用例内要复用的话先存到变量 */
const uniq = (base) => `${base}${(++n).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlog-auth-'));
  const db = await import('../../db/index.js');
  await db.initDb({ type: 'sqlite', path: path.join(dir, 'db.sqlite') });
  users = await import('../users.js');
  session = await import('../session.js');
  await users.ensureUserSchema();
});

afterAll(() => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('密码哈希', () => {
  it('同一密码两次哈希不同（盐随机），但都能校验通过', () => {
    const a = users.hashPassword('correct horse battery');
    const b = users.hashPassword('correct horse battery');
    expect(a).not.toBe(b);
    expect(users.verifyPassword('correct horse battery', a)).toBe(true);
    expect(users.verifyPassword('correct horse battery', b)).toBe(true);
    expect(users.verifyPassword('wrong password here', a)).toBe(false);
  });

  it('拒绝过短密码', () => {
    expect(() => users.hashPassword('short')).toThrow(/至少/);
  });

  it('畸形哈希不抛错，只返回 false', () => {
    for (const bad of ['', 'x', 'scrypt$a$b$c$d$e', 'plain$1$2$3$4$5', null]) {
      expect(users.verifyPassword('anything', bad)).toBe(false);
    }
  });
});

describe('用户 CRUD', () => {
  it('创建后不回传密码哈希', async () => {
    const name = uniq('alice');
    const u = await users.createUser({ username: name, password: 'a-long-password-1', role: 'operator' });
    expect(u).toMatchObject({ username: name, role: 'operator', enabled: true });
    expect(JSON.stringify(u)).not.toContain('password_hash');
    expect(JSON.stringify(u)).not.toContain('scrypt');
  });

  it('用户名大小写归一：大写建一次，小写再建报 409', async () => {
    const name = uniq('bob');
    await users.createUser({ username: name.toUpperCase(), password: 'another-long-pass' });
    await expect(users.createUser({ username: name, password: 'another-long-pass' }))
      .rejects.toMatchObject({ status: 409 });
  });

  it('非法用户名与角色被拒', async () => {
    await expect(users.createUser({ username: 'A B', password: 'x-long-enough-1' })).rejects.toMatchObject({ status: 400 });
    await expect(users.createUser({ username: uniq('carl'), password: 'x-long-enough-1', role: 'superuser' })).rejects.toMatchObject({ status: 400 });
  });

  it('改显示名与角色立即可见', async () => {
    const u = await users.createUser({ username: uniq('dave'), password: 'dave-password-11', role: 'viewer' });
    const upd = await users.updateUser(u.id, { displayName: '戴夫', role: 'operator' });
    expect(upd.displayName).toBe('戴夫');
    expect(upd.role).toBe('operator');
  });
});

describe('最后一名管理员保护', () => {
  it('有第二个管理员时，降级第一个是允许的；把第二个降到零个时报 LAST_ADMIN', async () => {
    const a = await users.createUser({ username: uniq('root'), password: 'root-password-11', role: 'admin' });
    const b = await users.createUser({ username: uniq('root'), password: 'root-password-22', role: 'admin' });

    // 降级 a（此时 b 仍是管理员）→ 允许
    expect((await users.updateUser(a.id, { role: 'viewer' })).role).toBe('viewer');

    // 此时只剩 b。降级 b → 系统将没有任何管理员 → 必须拒绝
    const others = await users.countEnabledAdmins(b.id);
    if (others === 0) {
      await expect(users.updateUser(b.id, { role: 'viewer' }))
        .rejects.toMatchObject({ status: 409, code: 'LAST_ADMIN' });
      await expect(users.updateUser(b.id, { enabled: false }))
        .rejects.toMatchObject({ status: 409, code: 'LAST_ADMIN' });
      await expect(users.deleteUser(b.id)).rejects.toMatchObject({ status: 409, code: 'LAST_ADMIN' });
    }

    // 把 a 升回管理员后，就能降级/删除 b
    await users.updateUser(a.id, { role: 'admin' });
    expect(await users.deleteUser(b.id)).toBe(true);

    /**
     * 删掉 b 之后，a **可能**是最后一名可用管理员 —— 这只在库里没有别的 enabled admin 时成立。
     *
     * 不能无条件断言「降级/删除必须被拒」：同一 TEST_TMP 下重复运行会残留其他用例建的用户，
     * 那种情况下 a 不是最后一名，降级本来就该成功。
     * （本文件属共享库模式，先跑的用例会留下用户 —— 所以断言必须按实际前提分支。）
     *
     * 两种情况都断言真实语义，不留「跳过」分支：
     *   · a 是最后一名 → 降级与删除都必须被拒（LAST_ADMIN）
     *   · 库里还有别的 → a 不是最后一名，降级与删除都应当成功
     */
    const otherAdmins = await users.countEnabledAdmins(a.id);
    if (otherAdmins === 0) {
      await expect(users.updateUser(a.id, { role: 'viewer' }))
        .rejects.toMatchObject({ status: 409, code: 'LAST_ADMIN' });
      await expect(users.deleteUser(a.id))
        .rejects.toMatchObject({ status: 409, code: 'LAST_ADMIN' });
    } else {
      expect((await users.updateUser(a.id, { role: 'viewer' })).role).toBe('viewer');
      expect(await users.deleteUser(a.id)).toBe(true);
    }
  });

  it('禁用的管理员不算「可用管理员」', async () => {
    const u = await users.createUser({ username: uniq('off'), password: 'off-admin-pass-1', role: 'admin' });
    await users.updateUser(u.id, { enabled: false });
    // 它已被禁用，所以不应该被 countEnabledAdmins 算进去
    expect(await users.countEnabledAdmins(u.id)).toBe(await users.countEnabledAdmins(''));
    await users.deleteUser(u.id);
  });
});

describe('会话 token', () => {
  it('签发的 token 能验签并还原 userId', () => {
    const t = session.signSession('user-1');
    expect(session.parseSession(t).userId).toBe('user-1');
  });

  it('篡改 payload 或签名一律无效', () => {
    const t = session.signSession('user-1');
    const [v, body, mac] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ uid: 'admin', iat: 0, exp: 9e9 })).toString('base64url');
    expect(session.parseSession(`${v}.${forged}.${mac}`)).toBeNull();
    expect(session.parseSession(`${v}.${body}.${mac.slice(0, -2)}xx`)).toBeNull();
    expect(session.parseSession('garbage')).toBeNull();
    expect(session.parseSession('')).toBeNull();
  });

  it('过期 token 无效', () => {
    const past = Date.now() - session.sessionTtlMs - 1000;
    expect(session.parseSession(session.signSession('user-1', past))).toBeNull();
  });

  it('payload 里不带角色（改角色要立刻生效，不能靠旧 token 撑 12 小时）', () => {
    const t = session.signSession('user-1');
    const payload = JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8'));
    expect(payload).not.toHaveProperty('role');
    expect(Object.keys(payload).sort()).toEqual(['exp', 'iat', 'uid']);
  });
});

describe('authenticate', () => {
  it('共享令牌已彻底移除（传什么都不会被当成有效凭据）', async () => {
    // 曾经这里有一把全公司共用的 token，它绕过所有角色判定 = 人人 root。
    expect(await session.authenticate('shared-secret-token', {})).toBeNull();
    expect(await session.authenticate('anything-at-all', {})).toBeNull();
  });

  it('服务账号走会话令牌，角色与普通账号同样判定', async () => {
    const u = await users.createUser({
      username: uniq('svc'), password: 'service-pass-11', role: 'operator', type: 'service',
    });
    const r = await session.authenticate(session.signSession(u.id), {});
    expect(r).toMatchObject({ kind: 'service', role: 'operator' });
    await users.deleteUser(u.id);
  });

  it('无 token 且不允许回环时返回 null', async () => {
    expect(await session.authenticate('', {})).toBeNull();
  });

  it('回环免鉴权只在显式允许时生效，且按 root 身份', async () => {
    expect(await session.authenticate('', { isLoopback: true, allowLoopback: true }))
      .toMatchObject({ kind: 'loopback', role: 'root' });
    // 生产环境（allowLoopback=false）不放行
    expect(await session.authenticate('', { isLoopback: true, allowLoopback: false })).toBeNull();
  });

  it('被禁用的用户即使 token 有效也不通过', async () => {
    const u = await users.createUser({ username: uniq('dis'), password: 'disabled-pass-1', role: 'operator' });
    await users.updateUser(u.id, { enabled: false });
    session.forgetUser(u.id);
    expect(await session.authenticate(session.signSession(u.id), {})).toBeNull();
    await users.deleteUser(u.id);
  });

  it('会话用户的角色来自库，不是 token', async () => {
    const u = await users.createUser({ username: uniq('promo'), password: 'promote-pass-1', role: 'viewer' });
    const t = session.signSession(u.id);
    expect((await session.authenticate(t, {})).role).toBe('viewer');
    await users.updateUser(u.id, { role: 'admin' });
    session.forgetUser(u.id);
    expect((await session.authenticate(t, {})).role).toBe('admin');
    await users.updateUser(u.id, { role: 'viewer' });
    await users.deleteUser(u.id);
  });
});

describe('bootstrapFirstAdmin', () => {
  it('库里已有用户时不重复创建', async () => {
    /**
     * 前置：库里已经存在 root。
     *
     * bootstrapFirstAdmin 的语义是「已有用户但**没有 root**」（老部署从共享令牌升级上来）
     * 才把最早的 admin 提升为 root —— 所以「已有用户」本身不足以保证返回 null。
     * 原断言默认了「有用户就必然有 root」，单独跑本文件时不成立（没有别的文件建过 root），
     * 于是它会真的去提升一个 admin 并返回该用户，把用例判红。
     */
    const db = await import('../../db/index.js');
    const roots = await db.getDb().all("SELECT id FROM app_users WHERE role = 'root' LIMIT 1");
    if (!roots.length) {
      await users.createUser({ username: uniq('bootroot'), password: 'boot-root-pass-1', role: 'root' });
    }
    const before = await users.countUsers();
    expect(await users.bootstrapFirstAdmin({ dataDir: dir, logger: { warn() {} } })).toBeNull();
    expect(await users.countUsers()).toBe(before);
  });
});
