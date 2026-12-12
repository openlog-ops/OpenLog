/**
 * 组织与自定义角色（数据层）。
 *
 * 两张表：
 *   app_orgs   组织（扁平结构，不做无限层级 —— 运维平台的组织就是「哪个组的人」）
 *   app_roles  自定义角色（名字 + 权限点数组）
 *
 * 为什么组织不做树：树需要一个能说清「子组织继承什么」的规则，
 * 而这里组织的用途只是「把人和资源归属挂上去、便于分组授权与审计」。
 * 真需要层级时再加 parent_id，不预先复杂化。
 */
import crypto from 'node:crypto';
import { getDb, isDbReady } from '../db/index.js';
import { PERMISSION_KEYS, isValidPermission, PERMISSIONS } from './permissions.js';

export class OrgError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || 'INVALID';
  }
}

const NAME_RE = /^[\u4e00-\u9fa5A-Za-z0-9][\u4e00-\u9fa5A-Za-z0-9 _.-]{0,31}$/;

function cleanName(value, what) {
  const name = String(value ?? '').trim();
  if (!NAME_RE.test(name)) {
    throw new OrgError(400, `${what}需 1–32 位，可用中英文、数字、空格、点、下划线、短横线`, 'INVALID_NAME');
  }
  return name;
}

/** 自定义角色 id 前缀固定，避免和内置角色同名 */
export function customRoleId(name) {
  const slug = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);
  return `custom:${slug || 'role'}-${crypto.randomBytes(3).toString('hex')}`;
}

// ── 组织 ────────────────────────────────────────────────────

export function publicOrg(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    canApply: Number(row.can_apply) === 1,
    createdAt: Number(row.created_at) || null,
    /** 成员数由调用方补（避免这里做 N+1 查询） */
  };
}

export async function listOrgs() {
  if (!isDbReady()) return [];
  const rows = await getDb().all('SELECT * FROM app_orgs ORDER BY created_at ASC');
  return (rows || []).map(publicOrg);
}

export async function createOrg({ name, description = '', canApply = false }) {
  const clean = cleanName(name, '组织名');
  const dup = await getDb().all('SELECT id FROM app_orgs WHERE name = ?', clean);
  if (dup?.length) throw new OrgError(409, '同名组织已存在', 'DUPLICATE_ORG');
  const id = crypto.randomUUID();
  await getDb().run(
    'INSERT INTO app_orgs (id, name, description, can_apply) VALUES (?, ?, ?, ?)',
    id, clean, String(description || '').slice(0, 200), canApply ? 1 : 0,
  );
  const rows = await getDb().all('SELECT * FROM app_orgs WHERE id = ?', id);
  return publicOrg(rows?.[0]);
}

export async function updateOrg(id, patch = {}) {
  const rows = await getDb().all('SELECT * FROM app_orgs WHERE id = ?', String(id || ''));
  const current = rows?.[0];
  if (!current) throw new OrgError(404, '组织不存在', 'NOT_FOUND');
  const sets = [];
  const params = [];
  if (patch.name !== undefined) {
    const clean = cleanName(patch.name, '组织名');
    const dup = await getDb().all('SELECT id FROM app_orgs WHERE name = ? AND id <> ?', clean, String(id));
    if (dup?.length) throw new OrgError(409, '同名组织已存在', 'DUPLICATE_ORG');
    sets.push('name = ?'); params.push(clean);
  }
  if (patch.description !== undefined) {
    sets.push('description = ?'); params.push(String(patch.description || '').slice(0, 200));
  }
  if (patch.canApply !== undefined) {
    sets.push('can_apply = ?'); params.push(patch.canApply ? 1 : 0);
  }
  if (!sets.length) return publicOrg(current);
  params.push(String(id));
  await getDb().run(`UPDATE app_orgs SET ${sets.join(', ')} WHERE id = ?`, ...params);
  const after = await getDb().all('SELECT * FROM app_orgs WHERE id = ?', String(id));
  return publicOrg(after?.[0]);
}

/**
 * 删组织。
 *
 * 有成员时必须先移走 —— 直接把成员的组织置空会让人「静默失去归属」，
 * 之后按组织授权的规则就悄悄失效了。宁可报错让人显式处理。
 */
export async function deleteOrg(id, { countMembers } = {}) {
  const orgId = String(id || '');
  const rows = await getDb().all('SELECT * FROM app_orgs WHERE id = ?', orgId);
  if (!rows?.length) throw new OrgError(404, '组织不存在', 'NOT_FOUND');
  if (typeof countMembers === 'function') {
    const n = await countMembers(orgId);
    if (n > 0) throw new OrgError(409, `该组织还有 ${n} 名成员，请先把成员移到其它组织`, 'ORG_NOT_EMPTY');
  }
  await getDb().run('DELETE FROM app_orgs WHERE id = ?', orgId);
  return true;
}

// ── 内置角色的权限覆盖 ──────────────────────────────────────

/** 读全部内置角色覆盖：{ admin: ['cloud.view', ...], ... } */
export async function listBuiltinOverrides() {
  if (!isDbReady()) return {};
  const rows = await getDb().all('SELECT role, permissions FROM app_role_permissions');
  const out = {};
  for (const r of rows || []) {
    try {
      const list = JSON.parse(r.permissions || '[]');
      if (Array.isArray(list)) out[r.role] = list.filter(isValidPermission);
    } catch { /* 坏数据当作没有覆盖，退回代码默认 */ }
  }
  return out;
}

/**
 * 覆盖某个内置角色的权限。
 *
 * 限制：
 *   · 不能覆盖 root（它是身份不是权限集合）
 *   · 不能包含 root-only 权限点
 *   · 传空数组等于「这个角色什么都不能做」——是合法配置，但界面上会提示
 */
export async function setBuiltinOverride(role, permissions) {
  const name = String(role || '');
  if (!['admin', 'operator', 'viewer', 'applicant'].includes(name)) {
    throw new OrgError(400, '只能覆盖内置角色（admin / operator / viewer / applicant）', 'INVALID_ROLE');
  }
  const list = sanitizePermissions(permissions);
  await getDb().run(
    'INSERT INTO app_role_permissions (role, permissions) VALUES (?, ?) '
    + 'ON CONFLICT(role) DO UPDATE SET permissions = excluded.permissions',
    name, JSON.stringify(list),
  );
  return { role: name, permissions: list };
}

/** 清除覆盖，退回代码里的默认权限 */
export async function clearBuiltinOverride(role) {
  await getDb().run('DELETE FROM app_role_permissions WHERE role = ?', String(role || ''));
  return true;
}

// ── 自定义角色 ──────────────────────────────────────────────

export function publicRole(row) {
  if (!row) return null;
  let permissions = [];
  try { permissions = JSON.parse(row.permissions || '[]'); } catch { permissions = []; }
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    permissions: permissions.filter(isValidPermission),
    createdAt: Number(row.created_at) || null,
  };
}

export async function listCustomRoles() {
  if (!isDbReady()) return [];
  const rows = await getDb().all('SELECT * FROM app_roles ORDER BY created_at ASC');
  return (rows || []).map(publicRole);
}

/** 校验权限点数组：必须是已知 key，且不能夹带 root-only */
export function sanitizePermissions(list) {
  if (!Array.isArray(list)) throw new OrgError(400, '权限必须是数组', 'INVALID_PERMISSIONS');
  const rootOnly = new Set(PERMISSIONS.filter((p) => p.rootOnly).map((p) => p.key));
  const unknown = list.filter((k) => !PERMISSION_KEYS.includes(k));
  if (unknown.length) throw new OrgError(400, `未知权限点：${unknown.slice(0, 3).join(', ')}`, 'UNKNOWN_PERMISSION');
  const forbidden = list.filter((k) => rootOnly.has(k));
  if (forbidden.length) {
    throw new OrgError(400, `${forbidden.join(', ')} 只能由 root 拥有，不能授予自定义角色`, 'ROOT_ONLY');
  }
  // 去重并保持稳定顺序（权限点定义顺序），便于比对与展示
  return PERMISSION_KEYS.filter((k) => list.includes(k));
}

export async function createCustomRole({ name, description = '', permissions = [] }) {
  const clean = cleanName(name, '角色名');
  const dup = await getDb().all('SELECT id FROM app_roles WHERE name = ?', clean);
  if (dup?.length) throw new OrgError(409, '同名角色已存在', 'DUPLICATE_ROLE');
  const list = sanitizePermissions(permissions);
  const id = customRoleId(clean);
  await getDb().run(
    'INSERT INTO app_roles (id, name, description, permissions) VALUES (?, ?, ?, ?)',
    id, clean, String(description || '').slice(0, 200), JSON.stringify(list),
  );
  const rows = await getDb().all('SELECT * FROM app_roles WHERE id = ?', id);
  return publicRole(rows?.[0]);
}

export async function updateCustomRole(id, patch = {}) {
  const rows = await getDb().all('SELECT * FROM app_roles WHERE id = ?', String(id || ''));
  if (!rows?.length) throw new OrgError(404, '角色不存在', 'NOT_FOUND');
  const sets = [];
  const params = [];
  if (patch.name !== undefined) {
    const clean = cleanName(patch.name, '角色名');
    const dup = await getDb().all('SELECT id FROM app_roles WHERE name = ? AND id <> ?', clean, String(id));
    if (dup?.length) throw new OrgError(409, '同名角色已存在', 'DUPLICATE_ROLE');
    sets.push('name = ?'); params.push(clean);
  }
  if (patch.description !== undefined) {
    sets.push('description = ?'); params.push(String(patch.description || '').slice(0, 200));
  }
  if (patch.permissions !== undefined) {
    sets.push('permissions = ?'); params.push(JSON.stringify(sanitizePermissions(patch.permissions)));
  }
  if (!sets.length) return publicRole(rows[0]);
  params.push(String(id));
  await getDb().run(`UPDATE app_roles SET ${sets.join(', ')} WHERE id = ?`, ...params);
  const after = await getDb().all('SELECT * FROM app_roles WHERE id = ?', String(id));
  return publicRole(after?.[0]);
}

export async function deleteCustomRole(id, { countUsers } = {}) {
  const roleId = String(id || '');
  const rows = await getDb().all('SELECT * FROM app_roles WHERE id = ?', roleId);
  if (!rows?.length) throw new OrgError(404, '角色不存在', 'NOT_FOUND');
  // 还有人在用这个角色时不许删：删掉后那些人的权限会静默降为「零权限」
  if (typeof countUsers === 'function') {
    const n = await countUsers(roleId);
    if (n > 0) throw new OrgError(409, `还有 ${n} 个用户使用该角色，请先调整他们的角色`, 'ROLE_IN_USE');
  }
  await getDb().run('DELETE FROM app_roles WHERE id = ?', roleId);
  return true;
}
