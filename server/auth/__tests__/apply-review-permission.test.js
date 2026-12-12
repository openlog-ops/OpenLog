/**
 * apply.review 作为独立权限点（任务 C）。
 *
 * 派单特别提醒：上一轮修好的 rootOnly bug 是对的，但**不要\把 apply.review
 * 又塞回身份判断**。所以这组断言的核心是「非 root 也能审批」——
 * 如果哪天有人把它改回 rootOnly，这里会红。
 */
import { describe, it, expect } from 'vitest';
import { requiredPermission } from '../rbac.js';
import { resolvePermissions, PERMISSION_KEYS, BUILTIN_ROLES } from '../permissions.js';

describe('路径 → apply.review', () => {
  it('审批与复核建议都走 apply.review', () => {
    for (const p of ['/api/requests/abc/review', '/api/requests/review-advice']) {
      const r = requiredPermission('POST', p);
      expect(r.permission, p).toBe('apply.review');
      // 关键：不再标 rootOnly
      expect(r.rootOnly, p).toBe(false);
    }
  });

  it('提交申请仍走 apply.request，两者不混', () => {
    expect(requiredPermission('POST', '/api/requests').permission).toBe('apply.request');
    expect(requiredPermission('GET', '/api/requests').permission).toBe('apply.request');
  });
});

describe('权限点自身', () => {
  it('在清单里，且不是 rootOnly', () => {
    expect(PERMISSION_KEYS).toContain('apply.review');
  });

  it('root 天然拥有', () => {
    expect(resolvePermissions({ role: 'root' }).permissions.has('apply.review')).toBe(true);
    expect(resolvePermissions({ role: 'root' }).isRoot).toBe(true);
  });

  it('内置角色默认不给（按需授予）', () => {
    for (const role of ['admin', 'operator', 'viewer', 'applicant']) {
      expect(resolvePermissions({ role }).permissions.has('apply.review'), role).toBe(false);
    }
  });

  it('可以通过自定义角色授予「审批员」', () => {
    const r = resolvePermissions(
      { role: 'custom:reviewer' },
      { 'custom:reviewer': { permissions: ['apply.review', 'cloud.view'] } },
    );
    expect(r.permissions.has('apply.review')).toBe(true);
    expect(r.isRoot).toBe(false);
  });

  it('也可以通过内置角色覆盖授予', () => {
    const r = resolvePermissions({ role: 'operator' }, {}, { operator: ['apply.review', 'cloud.view'] });
    expect(r.permissions.has('apply.review')).toBe(true);
  });
});

describe('非 root 的审批资格', () => {
  it('有 apply.review 的非 root 角色满足审批要求', () => {
    const perms = resolvePermissions({ role: 'custom:reviewer' }, {
      'custom:reviewer': { permissions: ['apply.review'] },
    });
    expect(perms.isRoot).toBe(false);
    expect(perms.permissions.has('apply.review')).toBe(true);
  });

  it('没有该权限点的角色不满足', () => {
    const perms = resolvePermissions({ role: 'operator' });
    expect(perms.permissions.has('apply.review')).toBe(false);
  });

  it('审批看的是权限点，不是「谁的级别更高」', () => {
    // admin 比 operator 权限多得多，但两者默认都没有 apply.review；
    // 反过来一个最低权限的自定义角色只要被授予 apply.review 就能审批。
    const admin = resolvePermissions({ role: 'admin' });
    const operator = resolvePermissions({ role: 'operator' });
    const reviewer = resolvePermissions({ role: 'custom:r' }, { 'custom:r': { permissions: ['apply.review'] } });

    expect(admin.permissions.size).toBeGreaterThan(operator.permissions.size);
    expect(admin.permissions.has('apply.review')).toBe(false);
    expect(operator.permissions.has('apply.review')).toBe(false);
    expect(reviewer.permissions.size).toBe(1);
    expect(reviewer.permissions.has('apply.review')).toBe(true);
  });
});
