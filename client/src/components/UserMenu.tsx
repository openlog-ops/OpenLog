import { useEffect, useRef, useState } from 'react';
import { LogOut, ShieldCheck, User } from 'lucide-react';
import { apiFetch } from '../api/client';
import { setToken } from '../api/auth';

/**
 * 当前登录身份 + 登出。
 *
 * 为什么放在右上角（主题切换旁边）：它是会话级状态，不属于任何业务模块。
 *
 * 登出的实现说明：会话 token 是 HMAC 签名的自包含 token，服务端没有会话表可撤销，
 * 所以「登出」在客户端删掉凭据即可（服务端的 /api/auth/logout 只为语义完整）。
 * 这也意味着**登出不能阻止已泄露的 token 继续用到过期**——真正的止血是禁用账号或改密码。
 */

/**
 * 角色标签。
 *
 * 之前只写了 admin/operator/viewer，而系统里还有 root、applicant 和自定义角色 ——
 * 那些账号的表情徽章会渲染成**空边框**（一个孤立的小圈），看起来像界面坏了。
 * 现在用「查不到就按形状归类」的兜底，任何 role 都有可读的标签。
 */
const ROLE_LABEL: Record<string, string> = {
  root: 'root',
  admin: '管理员',
  operator: '运维',
  viewer: '只读',
  applicant: '申请者',
};

const ROLE_COLOR: Record<string, string> = {
  root: 'text-red-300 border-red-500/40',
  admin: 'text-amber-300 border-amber-500/40',
  operator: 'text-sky-300 border-sky-500/40',
  viewer: 'text-dark-400 border-dark-700',
  applicant: 'text-violet-300 border-violet-500/40',
};

/** 角色 → 展示名。自定义角色（custom:xxx）统一叫「自定义」 */
const roleLabel = (role: string) => ROLE_LABEL[role] || (role.startsWith('custom:') ? '自定义' : role);
const roleColor = (role: string) => ROLE_COLOR[role] || 'text-dark-400 border-dark-700';

/** 徽章的淡背景版本（无描边，视觉更安静） */
const ROLE_BG: Record<string, string> = {
  root: 'bg-red-500/15 text-red-300',
  admin: 'bg-amber-500/15 text-amber-300',
  operator: 'bg-sky-500/15 text-sky-300',
  viewer: 'bg-dark-700/60 text-dark-300',
  applicant: 'bg-violet-500/15 text-violet-300',
};
const roleBg = (role: string) => ROLE_BG[role] || 'bg-dark-700/60 text-dark-300';

interface Me {
  /** role 是字符串而不是联合类型：系统有内置角色 + 自定义角色（custom:xxx） */
  user: { id: string; username: string; displayName: string; role: string };
  kind: string;
}

export default function UserMenu() {
  const [me, setMe] = useState<Me | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    apiFetch<Me>('/api/auth/me')
      // 接口形状异常（缺 user 字段）也当成「读不到身份」，不要让组件崩掉整页
      .then((d) => setMe(d?.user ? d : null))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  // 点外面关掉
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const logout = () => {
    // 先告诉服务端（保持语义），失败也要清掉本地凭据
    void apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => undefined).finally(() => {
      setToken('');
      window.location.reload();
    });
  };

  if (error || !me?.user) {
    // 读不到身份时不显示假信息；也不阻塞页面（其它功能照常可用）
    return null;
  }

  const { user, kind } = me;
  const isService = kind === 'service';

  return (
    <div className="relative" ref={box}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="账号与登出"
        aria-expanded={open}
        title={`${user.displayName || user.username} · ${roleLabel(user.role)}`}
        className="flex h-8 items-center gap-1.5 rounded-lg px-2 text-[11px] text-dark-300 transition-colors hover:bg-dark-800"
      >
        {isService ? <ShieldCheck className="h-3.5 w-3.5" /> : <User className="h-3.5 w-3.5" />}
        {/* 徽章用淡背景而不是描边：描边在深色顶栏上会形成一条条白线，显得很吵 */}
        <span className={`rounded px-1.5 py-0.5 text-[10px] leading-none ${roleBg(user.role)}`}>
          {roleLabel(user.role)}
        </span>
        <span className="hidden max-w-[7rem] truncate sm:inline">{user.displayName || user.username}</span>
      </button>

      {open && (
        <div className="absolute right-0 z-50 mt-1 w-56 rounded-lg border border-dark-700 bg-dark-900 p-2 text-xs shadow-xl">
          <p className="truncate px-1 text-dark-200">{user.displayName || user.username}</p>
          <p className="px-1 font-mono text-[10px] text-dark-600">{user.username}</p>
          <p className="mt-1 px-1 text-[10px] text-dark-500">
            角色：{roleLabel(user.role)}
            {isService && '（共享令牌以服务账号身份运行）'}
          </p>
          {isService && (
            <p className="mt-1 rounded border border-amber-500/30 bg-amber-500/10 px-1 py-1 text-[10px] text-amber-300">
              当前用的是共享访问令牌：无法审计到具体的人。建议改用个人账号登录。
            </p>
          )}
          <button
            type="button"
            onClick={logout}
            className="mt-2 flex w-full items-center gap-1.5 rounded border border-dark-700 px-2 py-1 text-left text-red-300 hover:bg-red-500/10"
          >
            <LogOut className="h-3 w-3" />登出
          </button>
          <p className="mt-1 px-1 text-[10px] text-dark-600">
            登出只清除本机凭据；要立即断开其它设备，请让管理员禁用账号或改密码。
          </p>
        </div>
      )}
    </div>
  );
}
