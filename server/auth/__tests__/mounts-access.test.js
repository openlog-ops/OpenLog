/**
 * ★/api/mounts 的端到端权限验证（缺陷修复）
 *
 * 上一层的 `rbac.test.js` 只验了「路径 → 权限点」的判定。
 * 这里验**中间件真的放行**：用真实的 `applicant` 权限集合跑一遍 rbacMiddleware，
 * 确认 `next()` 被调用（缺陷版本这里会 403）。
 */
import { describe, it, expect, vi } from 'vitest';
import { rbacMiddleware } from '../rbac.js';
import { resolvePermissions } from '../permissions.js';

/** 造一个最小 req/res，跑中间件，返回 { allowed, status, body } */
async function run(role, method, path) {
  const mw = rbacMiddleware();
  const req = { method, path, auth: { role, user: { id: 'u1', role } } };
  let status = 200; let body = null; let passed = false;
  const res = {
    status(s) { status = s; return this; },
    json(b) { body = b; return this; },
  };
  await mw(req, res, () => { passed = true; });
  return { allowed: passed, status, body, req };
}

describe('★applicant 能拿到挂载清单（缺陷：403 → 200）', () => {
  it('applicant 只有 apply.request，但 GET /api/mounts 必须放行', async () => {
    // 先确认这个角色的权限集合确实只有 apply.request（前提不成立则本用例无意义）
    const { permissions } = resolvePermissions({ role: 'applicant' });
    expect([...permissions]).toEqual(['apply.request']);

    const r = await run('applicant', 'GET', '/api/mounts');
    expect(r.allowed, 'applicant 必须能读挂载清单，否则提交不了申请').toBe(true);
    expect(r.status).toBe(200);
  });

  it('★平台侧（只有 cloud.view）同样能读 —— 两个角色走的是同一条 anyOf', async () => {
    const r = await run('admin', 'GET', '/api/mounts');
    expect(r.allowed).toBe(true);
  });

  it('★既没有 cloud.view 也没有 apply.request 的角色仍被拒', async () => {
    // 用一个被清空权限的角色：确认 anyOf 不是「放行一切」
    const custom = 'empty-role';
    const r = await run(custom, 'GET', '/api/mounts');
    expect(r.allowed).toBe(false);
    expect(r.status).toBe(403);
  });

  it('★applicant 不能写挂载（POST 仍需 cloud.operate）', async () => {
    const r = await run('applicant', 'POST', '/api/mounts');
    expect(r.allowed).toBe(false);
    expect(r.status).toBe(403);
  });

  it('★放行后 req.authz 挂上了权限集合（路由内可复用）', async () => {
    const r = await run('applicant', 'GET', '/api/mounts');
    expect(r.req.authz).toBeTruthy();
    expect(r.req.authz.permissions.has('apply.request')).toBe(true);
  });
});
