/**
 * 用户与角色（数据层）。
 *
 * 现状背景：这个系统原先只有一把全局共享 token（data/.auth_token），
 * 所有浏览器、监控拨测、CI 脚本共用 —— 出问题时查不出是谁干的，
 * 也没法限制「只读的人不能点停止按钮」。这里补上最小可用的用户体系。
 *
 * 设计取舍：
 *   · 密码用 Node 内置 `scrypt`，不引入 bcrypt —— 少一个需要编译的原生依赖
 *   · 角色只有三级（admin/operator/viewer），够运维平台用；角色能力写在 rbac.js
 *   · 密码哈希格式自带参数（scrypt$N$r$p$salt$hash），以后调强度不影响老密码
 *   · 认证失败信息一律「用户名或密码错误」，不区分「用户不存在」—— 避免撞库探测
 */
import crypto from 'node:crypto';
import { getDb, isDbReady, schemaDialect } from '../db/index.js';

/**
 * 内置角色。
 *
 * root 是**身份层级**而不是权限集合：只有它能创建用户、配组织、配角色。
 * 这条能力不通过权限点分发 —— 否则任何拿到 user.manage 的人都能再造一个 root，
 * 「谁能管理平台」就没有答案了。
 *
 * 自定义角色（custom:xxx）由 root 在「组织与权限」页定义，存在 app_roles。
 */
export const ROLES = Object.freeze(['root', 'admin', 'operator', 'viewer', 'applicant']);

export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const MIN_PASSWORD = 10;

/** scrypt 参数：N=16384 在普通机器上约 50ms，够挡住离线爆破又不拖慢登录 */
const SCRYPT = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 32 });

export class UserError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || (status === 404 ? 'NOT_FOUND' : status === 409 ? 'CONFLICT' : 'INVALID');
  }
}

export function hashPassword(password) {
  const pwd = String(password ?? '');
  if (pwd.length < MIN_PASSWORD) {
    throw new UserError(400, `密码至少 ${MIN_PASSWORD} 个字符`, 'WEAK_PASSWORD');
  }
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pwd, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

/**
 * 校验密码。
 *
 * 用 `timingSafeEqual` 比时间恒定；长度不等时先比长度再返回 false
 * （timingSafeEqual 对不等长会抛错）。
 */
export function verifyPassword(password, stored) {
  const parts = String(stored ?? '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, keyB64] = parts;
  const N = Number(n);
  const rr = Number(r);
  const pp = Number(p);
  if (![N, rr, pp].every((v) => Number.isSafeInteger(v) && v > 0)) return false;
  let expected;
  let actual;
  try {
    expected = Buffer.from(keyB64, 'base64');
    actual = crypto.scryptSync(String(password ?? ''), Buffer.from(saltB64, 'base64'), expected.length, { N, r: rr, p: pp });
  } catch {
    return false;
  }
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

/**
 * 确认用户表可用。
 *
 * 表本身由 `db/index.js` 的 buildSchemaSql 统一创建（见那里的注释：
 * 独立一轮 DDL 会在多进程并行启动时额外抢 SQLite 写锁）。
 * 这里只做一次存在性探测，表缺失时明确报出来，而不是等到第一次登录才 500。
 */
export async function ensureUserSchema() {
  if (!isDbReady()) return false;
  try {
    await getDb().all('SELECT 1 FROM app_users LIMIT 1');
    return true;
  } catch (err) {
    throw new Error(`app_users 表不可用：${err?.message || err}`);
  }
}

/** 对外形状：**永不包含 password_hash** */
export function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    role: (() => {
      const r = String(row.role || 'viewer');
      if (ROLES.includes(r)) return r;
      return /^custom:[a-z0-9-]{3,40}$/.test(r) ? r : 'viewer';
    })(),
    orgId: row.org_id || null,
    type: row.type === 'service' ? 'service' : 'human',
    enabled: Number(row.enabled) !== 0,
    createdAt: Number(row.created_at) || null,
    updatedAt: Number(row.updated_at) || null,
    lastLoginAt: Number(row.last_login_at) || null,
  };
}

/**
 * 用户名 → 小写并校验格式。
 *
 * 统一小写的原因：`Admin` 和 `admin` 应该是同一个人，
 * 否则登录时会「明明建了账号却说密码错」。
 */
export function normalizeUsername(value) {
  const name = String(value ?? '').trim().toLowerCase();
  if (!USERNAME_RE.test(name)) {
    throw new UserError(400, '用户名需 3–32 位，只能用小写字母、数字、点、下划线、短横线，且以字母或数字开头', 'INVALID_USERNAME');
  }
  return name;
}

export function normalizeRole(value) {
  const role = String(value ?? '').trim();
  const lower = role.toLowerCase();
  if (ROLES.includes(lower)) return lower;
  // 自定义角色 id（custom:xxx）由 orgs 层保证存在性；这里只做形状校验
  if (/^custom:[a-z0-9-]{3,40}$/.test(role)) return role;
  throw new UserError(400, `角色只能是 ${ROLES.join(' / ')} 或自定义角色`, 'INVALID_ROLE');
}

/** 用户总数（判断是否还在首次初始化） */
export async function countUsers() {
  if (!isDbReady()) return 0;
  const rows = await getDb().all('SELECT COUNT(*) AS n FROM app_users');
  return Number(rows?.[0]?.n) || 0;
}

export async function findByUsername(username) {
  if (!isDbReady()) return null;
  const name = String(username ?? '').trim().toLowerCase();
  if (!name) return null;
  const rows = await getDb().all('SELECT * FROM app_users WHERE username = ?', name);
  return rows?.[0] || null;
}

export async function findById(id) {
  if (!isDbReady()) return null;
  const rows = await getDb().all('SELECT * FROM app_users WHERE id = ?', String(id || ''));
  return rows?.[0] || null;
}

export async function listUsers() {
  if (!isDbReady()) return [];
  const rows = await getDb().all('SELECT * FROM app_users ORDER BY created_at ASC');
  return (rows || []).map(publicUser);
}

export async function createUser({ username, password, role = 'viewer', displayName = '', orgId = null, type = 'human' }) {
  const name = normalizeUsername(username);
  const level = normalizeRole(role);
  // root 只能有一个：多 root 等于谁都能给自己提权，审计也没意义
  if (level === 'root' && (await countRoots()) > 0) {
    throw new UserError(409, 'root 账号已存在，系统中只能有一个 root', 'ROOT_EXISTS');
  }
  const hash = hashPassword(password);
  if (await findByUsername(name)) {
    throw new UserError(409, '用户名已存在', 'DUPLICATE_USERNAME');
  }
  if (orgId) {
    const org = await getDb().all('SELECT id FROM app_orgs WHERE id = ?', String(orgId));
    if (!org?.length) throw new UserError(400, '指定的组织不存在', 'ORG_NOT_FOUND');
  }
  const id = crypto.randomUUID();
  await getDb().run(
    'INSERT INTO app_users (id, username, display_name, password_hash, role, org_id, type, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, 1)',
    id, name, String(displayName || name).slice(0, 64), hash, level,
    orgId ? String(orgId) : null, type === 'service' ? 'service' : 'human',
  );
  return publicUser(await findById(id));
}

/** 现有 root 数量（用于「只能有一个 root」与最后权限保护） */
export async function countRoots(excludeId) {
  if (!isDbReady()) return 0;
  const rows = await getDb().all("SELECT COUNT(*) AS n FROM app_users WHERE role = 'root' AND id <> ?", String(excludeId || ''));
  return Number(rows?.[0]?.n) || 0;
}

/**
 * 改用户。
 *
 * 最后一名可用管理员不能被降级或禁用 —— 否则谁也进不去，只能改数据库。
 * 这条必须在服务端强制，不能只靠界面藏按钮。
 */
export async function updateUser(id, patch = {}) {
  const current = await findById(id);
  if (!current) throw new UserError(404, '用户不存在', 'NOT_FOUND');

  const sets = [];
  const params = [];
  let nextRole = current.role;
  let nextEnabled = Number(current.enabled) !== 0;

  if (patch.displayName !== undefined) {
    sets.push('display_name = ?');
    params.push(String(patch.displayName || '').slice(0, 64));
  }
  if (patch.role !== undefined) {
    nextRole = normalizeRole(patch.role);
    sets.push('role = ?');
    params.push(nextRole);
  }
  if (patch.enabled !== undefined) {
    nextEnabled = patch.enabled !== false;
    sets.push('enabled = ?');
    params.push(nextEnabled ? 1 : 0);
  }
  if (patch.orgId !== undefined) {
    if (patch.orgId) {
      const org = await getDb().all('SELECT id FROM app_orgs WHERE id = ?', String(patch.orgId));
      if (!org?.length) throw new UserError(400, '指定的组织不存在', 'ORG_NOT_FOUND');
    }
    sets.push('org_id = ?');
    params.push(patch.orgId ? String(patch.orgId) : null);
  }
  if (patch.password !== undefined) {
    sets.push('password_hash = ?');
    params.push(hashPassword(patch.password));
  }
  if (sets.length === 0) return publicUser(current);

  /**
   * root 保护：root 是唯一的「能再造管理员的人」，不能被降级或禁用。
   * 换 root 只能由 root 自己先把另一个人提升为 root？不行 —— 系统只允许一个 root。
   * 所以 root 只能由 root 在「组织与权限」页显式转移（先降自己再升别人 是危险的中间态，
   * 因此这里直接禁止降级自己，转移请用专门接口）。
   */
  if (current.role === 'root' && (nextRole !== 'root' || !nextEnabled)) {
    throw new UserError(409, '不能降级或禁用 root 账号。如需转移，请使用「转移 root」功能', 'ROOT_PROTECTED');
  }
  if (nextRole === 'root' && current.role !== 'root' && (await countRoots()) > 0) {
    throw new UserError(409, 'root 账号已存在，系统中只能有一个 root', 'ROOT_EXISTS');
  }

  const wasAdmin = current.role === 'admin' && Number(current.enabled) !== 0;
  const stillAdmin = nextRole === 'admin' && nextEnabled;
  if (wasAdmin && !stillAdmin && (await countEnabledAdmins(id)) === 0) {
    throw new UserError(409, '不能撤销最后一名可用管理员，否则没人能再进入系统', 'LAST_ADMIN');
  }

  sets.push('updated_at = ' + epochNow());
  params.push(String(id));
  await getDb().run(`UPDATE app_users SET ${sets.join(', ')} WHERE id = ?`, ...params);
  return publicUser(await findById(id));
}

export async function deleteUser(id) {
  const current = await findById(id);
  if (!current) throw new UserError(404, '用户不存在', 'NOT_FOUND');
  if (current.role === 'root') {
    throw new UserError(409, '不能删除 root 账号', 'ROOT_PROTECTED');
  }
  if (current.role === 'admin' && Number(current.enabled) !== 0 && (await countEnabledAdmins(id)) === 0) {
    throw new UserError(409, '不能删除最后一名可用管理员', 'LAST_ADMIN');
  }
  await getDb().run('DELETE FROM app_users WHERE id = ?', String(id));
  return true;
}

/** 还有几个「启用中的管理员」，可以排除某个 id（正在被改的那个） */
export async function countEnabledAdmins(excludeId) {
  if (!isDbReady()) return 0;
  const rows = await getDb().all(
    "SELECT COUNT(*) AS n FROM app_users WHERE role = 'admin' AND enabled <> 0 AND id <> ?",
    String(excludeId || ''),
  );
  return Number(rows?.[0]?.n) || 0;
}

export async function touchLastLogin(id) {
  if (!isDbReady()) return;
  await getDb().run('UPDATE app_users SET last_login_at = ' + epochNow() + ' WHERE id = ?', String(id));
}

function epochNow() {
  return Math.floor(Date.now() / 1000);
}

/**
 * 首次启动时如果库里一个用户都没有，建一个 admin 并把随机密码写到本机文件。
 *
 * 为什么不用固定默认密码：那等于给所有部署开同一个后门。
 * 密码只写到 `data/.initial_admin_password`（0600），并提示登录后立刻改掉。
 */
export async function bootstrapFirstAdmin({ dataDir, logger = console } = {}) {
  /**
   * 已有用户但没有 root（老部署从「共享令牌 + admin」升级上来）：
   * 把最早创建的那个 admin 提升为 root。
   *
   * 不做这一步的后果：共享令牌移除后，没有任何账号能创建用户 / 配组织 / 配角色，
   * 整个权限系统变成只读 —— 那是比原来更糟的状态。
   */
  if (await countUsers() > 0) {
    if ((await countRoots()) === 0) {
      try {
        const rows = await getDb().all('SELECT * FROM app_users ORDER BY created_at ASC LIMIT 1');
        const first = rows?.[0];
        if (first) {
          await getDb().run("UPDATE app_users SET role = 'root' WHERE id = ?", first.id);
          logger.warn?.(`[Auth] 已把最早的账号 ${first.username} 提升为 root（系统中原本没有 root）`);
          return publicUser(await findById(first.id));
        }
      } catch (err) {
        logger.warn?.('[Auth] 提升 root 失败:', err?.message || err);
      }
    }
    return null;
  }
  const fs = await import('node:fs');
  const path = await import('node:path');
  /**
   * 初始密码来源：
   *   · OPENLOG_INITIAL_ADMIN_PASSWORD 有值 → 用它（部署初始化与自动化测试需要确定值）
   *   · 否则随机生成并写文件（默认，避免所有部署共用一个弱口令）
   * 两种情况都只在「库里一个用户都没有」时生效。
   */
  const configured = String(process.env.OPENLOG_INITIAL_ADMIN_PASSWORD || '').trim();
  const password = configured || crypto.randomBytes(18).toString('base64url');
  const user = await createUser({ username: 'admin', password, role: 'root', displayName: '超级管理员' });
  const file = path.join(String(dataDir || 'data'), '.initial_admin_password');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (configured) {
      // 密码来自环境变量时不再写文件：环境本身已经是凭据来源，落盘只会多一处泄露面
      logger.warn?.('[Auth] 已用 OPENLOG_INITIAL_ADMIN_PASSWORD 创建初始 root 账号 admin。登录后请立即修改密码。');
      return user;
    }
    fs.writeFileSync(file, `username: admin\npassword: ${password}\n`, { mode: 0o600 });
    logger.warn?.(`[Auth] 已创建初始 root 账号 admin，密码写入 ${file}（0600）。登录后请立即修改并删除该文件。`);
  } catch {
    // 写文件失败也必须把密码告知一次，否则这个部署就进不去了
    logger.warn?.(`[Auth] 已创建初始 root 账号 admin，一次性密码：${password}（未能写入文件，请立即记录并修改）`);
  }
  return user;
}
