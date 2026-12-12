import { Link } from 'react-router-dom';
import { Lock, Loader2 } from 'lucide-react';
import { useRole } from '../hooks/useRole';

/**
 * 页面级权限守卫。
 *
 * 用法：
 *   <RequirePermission need="settings.view"><Settings /></RequirePermission>
 *
 * 行为：
 *   · 角色还在加载 → 显示占位（避免闪一下「无权」再变成页面）
 *   · root → 直接放行（root 是身份，拥有一切）
 *   · 有该权限点 → 渲染页面
 *   · 没有 → 渲染说明页，**不渲染目标页面**
 *
 * 为什么「不渲染目标页面」很重要：目标页面一渲染就会发接口请求、显示布局、
 * 露出模块名与字段名。即使接口 403，用户也已经看到了「这里有什么」。
 * 权限不足的页面应该在路由层就停住。
 */

interface Props {
  need?: string;
  children: React.ReactNode;
}

export default function RequirePermission({ need, children }: Props) {
  const { can, isRoot, loading } = useRole();

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20 text-sm text-dark-500">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />正在确认访问权限…
      </div>
    );
  }

  // root 拥有一切；其它角色查权限点。need 未声明时按拒绝处理（默认拒绝）。
  const allowed = isRoot || (need ? can(need) : false);
  if (allowed) return <>{children}</>;

  return (
    <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 text-center">
      <Lock className="h-8 w-8 text-dark-600" />
      <h1 className="text-lg font-semibold text-dark-200">没有访问这个页面的权限</h1>
      <p className="max-w-md text-sm text-dark-400">
        当前账号的角色不具备进入此页面所需的权限
        {need ? <>（需要 <code className="text-dark-300">{need}</code>）</> : null}。
      </p>
      <p className="max-w-md text-xs text-dark-500">
        如果你确实需要，请联系 root 在「账号与权限 → 组织与权限」里为你的角色开启。
        菜单里看不到这个入口，也是同一个原因。
      </p>
      <Link
        to="/apply"
        className="mt-2 rounded-lg border border-dark-700 px-3 py-1.5 text-xs text-dark-300 transition-colors hover:bg-dark-800"
      >
        返回我的申请
      </Link>
    </div>
  );
}
