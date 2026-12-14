/**
 * 权限判定（权限点驱动）。
 *
 * 三层要分开测，因为它们的失效方式不同：
 *   1. 路径 → 权限点：漏登记会让新路由裸奔
 *   2. 角色 → 权限点：自定义角色不能夹带 root-only
 *   3. root 身份：只有 root 能管用户/组织/角色，这条不看权限点
 */
import { describe, it, expect } from 'vitest';
import { requiredPermission, deny } from '../rbac.js';
import {
  resolvePermissions, PERMISSION_KEYS, BUILTIN_ROLES, isValidPermission,
} from '../permissions.js';

const perm = (m, p) => requiredPermission(m, p).permission;

describe('路径 → 权限点', () => {
  it('本人操作不需要额外权限点', () => {
    expect(perm('GET', '/api/auth/me')).toBeNull();
    expect(perm('POST', '/api/auth/password')).toBeNull();
    expect(perm('POST', '/api/auth/logout')).toBeNull();
  });

  it('用户/组织/角色管理是 root-only', () => {
    for (const p of ['/api/auth/users', '/api/auth/orgs', '/api/auth/roles', '/api/auth/root-transfer']) {
      const r = requiredPermission('GET', p);
      expect(r.rootOnly, p).toBe(true);
    }
  });

  it('各类运维动作映射到各自权限点（不共用一个 cloud.operate）', () => {
    expect(perm('POST', '/api/cloud/aliyun/jobs/j-1/stop')).toBe('cloud.stop_job');
    expect(perm('POST', '/api/cloud/aliyun/instances/dsw-x/action')).toBe('cloud.operate');
    expect(perm('POST', '/api/cloud/aliyun/nodes/n-1/action')).toBe('cloud.operate');
    expect(perm('POST', '/api/cloud/aliyun/batch-culler')).toBe('cloud.cgroup');
    expect(perm('POST', '/api/cloud/aliyun/allocation-reserve')).toBe('cloud.reserve');
  });

  it('观测类只要 cloud.view', () => {
    expect(perm('GET', '/api/cloud/aliyun/live')).toBe('cloud.view');
    expect(perm('POST', '/api/cloud/aliyun/allocation-plan')).toBe('cloud.view');
    expect(perm('GET', '/api/cloud/aliyun/policy')).toBe('cloud.view');
  });

  it('未登记路由：读走 cloud.view、写走 cloud.operate（不裸奔）', () => {
    expect(perm('GET', '/api/some/new/thing')).toBe('cloud.view');
    expect(perm('POST', '/api/some/new/thing')).toBe('cloud.operate');
    expect(perm('DELETE', '/api/some/new/thing')).toBe('cloud.operate');
  });

  it('带 drain 语义的未登记路径默认提级', () => {
    expect(perm('POST', '/api/something/drain')).toBe('cloud.drain_node');
  });
});

describe('角色 → 权限点', () => {
  it('root 拥有全部权限点（且 isRoot 为真）', () => {
    const r = resolvePermissions({ role: 'root' });
    expect(r.isRoot).toBe(true);
    expect(r.permissions.size).toBe(PERMISSION_KEYS.length);
  });

  it('内置角色拿到了预设集合', () => {
    const admin = resolvePermissions({ role: 'admin' });
    expect(admin.isRoot).toBe(false);
    expect(admin.permissions.has('cloud.operate')).toBe(true);
    // admin 不含 root-only
    expect(admin.permissions.has('user.manage')).toBe(false);

    const viewer = resolvePermissions({ role: 'viewer' });
    expect(viewer.permissions.has('cloud.view')).toBe(true);
    expect(viewer.permissions.has('cloud.operate')).toBe(false);
    expect(viewer.permissions.has('cloud.stop_job')).toBe(false);
  });

  it('运维能停训练、但不能改设置', () => {
    const op = resolvePermissions({ role: 'operator' });
    expect(op.permissions.has('cloud.stop_job')).toBe(true);
    expect(op.permissions.has('settings.manage')).toBe(false);
  });

  it('自定义角色只取合法的、非 root-only 的权限点', () => {
    const r = resolvePermissions(
      { role: 'custom:team-a' },
      { 'custom:team-a': { permissions: ['cloud.view', 'cloud.stop_job', 'user.manage', '不存在的点'] } },
    );
    expect(r.permissions.has('cloud.view')).toBe(true);
    expect(r.permissions.has('cloud.stop_job')).toBe(true);
    // root-only 与未知点都被剔除
    expect(r.permissions.has('user.manage')).toBe(false);
    expect(r.permissions.size).toBe(2);
  });

  it('已删除/拼错的自定义角色 → 零权限（fail closed）', () => {
    // 角色表里查不到 = 权限点为空，不会退化成某个内置角色
    expect(resolvePermissions({ role: 'custom:gone' }).permissions.size).toBe(0);
  });

  it('缺 role 字段的旧数据按只读处理，而不是直接锁死', () => {
    // 老库升级上来可能有 role 为空的账号；按 viewer 处理让本人能进来看，
    // 而不是既不能登录也不能自助修复。这是有意的宽松，不是 fail-open：
    // viewer 只有只读权限，写操作照样 403。
    const r = resolvePermissions({});
    expect(r.permissions.has('cloud.view')).toBe(true);
    expect(r.permissions.has('cloud.operate')).toBe(false);
  });
});

describe('权限点定义自身', () => {
  it('每项都有 key/label/group，key 唯一', () => {
    const keys = PERMISSION_KEYS;
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.every(isValidPermission)).toBe(true);
  });

  it('内置角色的权限点都真实存在', () => {
    for (const [name, role] of Object.entries(BUILTIN_ROLES)) {
      for (const p of role.permissions) {
        expect(isValidPermission(p), `${name} 引用了未知权限点 ${p}`).toBe(true);
      }
    }
  });
});

describe('deny', () => {
  it('403 带出所需权限点与当前角色，便于排查', () => {
    const res = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    deny(res, { permission: 'cloud.stop_job', role: 'viewer' });
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: 'FORBIDDEN', requiredPermission: 'cloud.stop_job', currentRole: 'viewer' });
  });
});

/**
 * ★挂载清单的权限（缺陷修复，2026-12-14）
 *
 * 缺陷：`applicant` 角色的权限只有 `apply.request`，而 `/api/mounts`
 * 没被登记 → 落到默认规则「读要 cloud.view」→ 申请页拿不到挂载清单 →
 * 而 v3/v0.4 都要求「必须选至少一个授权挂载」→ **申请根本提交不了**。
 *
 * 三处各自都"对"，合起来就是：唯一被设计为「提交申请」的角色，进不去提交前置。
 */
describe('★/api/mounts：申请者与平台侧都能读（anyOf）', () => {
  it('GET /api/mounts 返回 anyOf，含 cloud.view 与 apply.request', () => {
    const r = requiredPermission('GET', '/api/mounts');
    expect(r.anyOf).toEqual(['cloud.view', 'apply.request']);
  });

  it('子路径同样适用', () => {
    expect(requiredPermission('GET', '/api/mounts/abc').anyOf)
      .toEqual(['cloud.view', 'apply.request']);
  });

  it('★写操作不走 anyOf —— POST 仍要 cloud.operate', () => {
    const r = requiredPermission('POST', '/api/mounts');
    expect(r.anyOf).toBeUndefined();
    expect(r.permission).toBe('cloud.operate');
  });

  it('云服务路由不受影响（仍要 cloud.view，没被 anyOf 放宽）', () => {
    const r = requiredPermission('GET', '/api/cloud/aliyun/jobs');
    expect(r.anyOf).toBeUndefined();
    expect(r.permission).toBe('cloud.view');
  });
});
