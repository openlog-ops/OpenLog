/**
 * 路由级权限（页面级）。
 *
 * 为什么必须有这一层：
 *   侧栏隐藏菜单只是**视觉控制**。用户直接在地址栏输入 `/settings`，
 *   React Router 照样渲染目标页面 —— 实测算法工程师能看到模型提供商列表、
 *   Docker 管理入口、远程服务器「添加」按钮。接口虽然会 403，
 *   但页面骨架已经把「这里有什么」暴露完了。
 *
 * 所以权限判定要在**路由层**再做一次，无权限时渲染一张说明页，
 * 而不是渲染目标页面等接口报错。
 *
 * 这份配置同时是**侧栏菜单的唯一来源**：菜单显示什么、页面能不能进，
 * 用同一份数据判断，不会出现「菜单里没有、URL 却进得去」。
 */

/**
 * 路径 → 所需权限点。
 *
 * `null` 表示登录即可（目前没有这样的页面：申请页也要 apply.request）。
 *
 * 原则：**默认拒绝**。没登记的路径按「需要最高权限」处理，
 * 新加页面时必须显式登记，不会因为忘记登记而裸奔。
 */
export const ROUTE_PERMISSIONS: Record<string, string> = {
  '/apply': 'apply.request',
  // 复核台：只有具备审批权限的角色能进（申请人看不到入口，也进不来）
  '/review': 'apply.review',

  // 观测类：只读角色也能看
  '/monitor': 'cloud.view',
  '/gpu': 'cloud.view',
  '/dashboard': 'cloud.view',
  '/logs': 'cloud.view',
  '/cloud': 'cloud.view',
  '/infra': 'cloud.view',

  // 运维类
  '/remote': 'remote.manage',
  '/docker': 'docker.manage',
  '/k8s': 'k8s.manage',

  // 助手类
  '/analytics': 'assistant.use',
  '/analysis-history': 'assistant.use',
  '/assistant': 'assistant.use',
  '/skills': 'assistant.use',

  // 平台配置：默认只有 root
  '/settings': 'settings.view',
};

/** 取某个路径所需的权限点；未登记返回 undefined（调用方按拒绝处理） */
export function permissionForPath(path: string): string | undefined {
  const clean = String(path || '').split('?')[0].replace(/\/+$/, '') || '/';
  return ROUTE_PERMISSIONS[clean];
}
