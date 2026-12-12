import { useCallback, useEffect, useState } from 'react';
import { KeyRound, Loader2, ShieldCheck, Trash2, UserPlus } from 'lucide-react';
import { apiFetch, apiJson } from '../../api/client';
import { useRole } from '../../hooks/useRole';

/**
 * 用户与角色管理。
 *
 * 三条规则在这里体现成界面约束，但**真正的守门人在服务端**：
 *   · 不能删/降级最后一名可用管理员（服务端返回 LAST_ADMIN）
 *   · 角色只有三级，能力差异见 server/auth/rbac.js
 *   · 密码只在创建/重置时输入一次，任何接口都不回传哈希
 *
 * 界面上的禁用态只是提前避免无意义操作，不承担安全职责。
 */

/**
 * 角色标识。
 *
 * `root` 与 `custom:xxx` 也是合法取值 —— 之前类型只写了三个内置角色，
 * 导致 root 和自定义角色在下拉里没有对应选项，浏览器把所有行都显示成第一项
 * 「管理员」。那会让人误判「这个人权限很高」，是很危险的显示错误。
 */
type Role = string;

/** 内置角色的展示名；root 与自定义角色另行解析 */
const BUILTIN_LABELS: Record<string, string> = {
  root: 'root（超级管理员）',
  admin: '管理员',
  operator: '运维',
  viewer: '只读',
};

interface UserRow {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  enabled: boolean;
  createdAt: number | null;
  lastLoginAt: number | null;
}

const ROLE_HINT: Record<Role, string> = {
  admin: '全部能力：用户、设置、云账号凭证、删除类操作',
  operator: '可执行运维动作：停/启实例、节点调度、配闲置策略',
  viewer: '只读：仪表盘、日志、监控、云服务观测',
};

const input = 'w-full rounded border border-dark-700 bg-dark-950 px-2 py-1.5 text-xs text-dark-100';
const button = 'rounded border border-dark-700 px-2.5 py-1 text-xs text-dark-300 hover:bg-dark-800 disabled:opacity-40';

const fmtTime = (epoch: number | null) => (epoch ? new Date(epoch * 1000).toLocaleString() : '—');

export default function UserSection() {
  const [users, setUsers] = useState<UserRow[]>([]);
  const [me, setMe] = useState<{ id: string; role: Role } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [readError, setReadError] = useState('');
  const [form, setForm] = useState({ username: '', displayName: '', password: '', role: 'viewer' as Role });
  const [resetFor, setResetFor] = useState('');
  const [newPassword, setNewPassword] = useState('');
  /** 自定义角色：id → 名称。用于下拉展示与创建用户时的选项 */
  const [customRoles, setCustomRoles] = useState<Record<string, string>>({});

  const { can, isRoot, loading: roleLoading } = useRole();
  /** 用户管理是 root 专属能力：不是「权限点」而是身份（避免拿权限的人再造 root） */
  const canManage = isRoot && can('user.manage');

  const load = useCallback(async () => {
    setLoading(true);
    setReadError('');
    try {
      const [list, who] = await Promise.all([
        apiFetch<{ users: UserRow[] }>('/api/auth/users'),
        apiFetch<{ user: { id: string; role: Role } }>('/api/auth/me'),
      ]);
      setUsers(list.users || []);
      setMe(who.user ? { id: who.user.id, role: who.user.role } : null);
      // 自定义角色单独取一次：只读请求，失败不影响用户表格（最差显示原始 id）
      try {
        const r = await apiFetch<{ roles: Array<{ id: string; name: string }> }>('/api/auth/roles');
        setCustomRoles(Object.fromEntries((r.roles || []).map((x) => [x.id, x.name])));
      } catch { /* 非 root 时取不到，忽略 */ }
    } catch (err) {
      setReadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // 非管理员不请求注定 403 的接口：把「你没权限」说清楚，比抛一个红色报错有用
    if (roleLoading) return;
    if (!canManage) { setLoading(false); return; }
    void load();
  }, [load, roleLoading, canManage]);

  const act = async (fn: () => Promise<void>, okText: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      setMsg({ ok: true, text: okText });
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  /** 角色 id → 展示名（内置 / root / 自定义 / 未知） */
  const roleName = (r: string) => BUILTIN_LABELS[r] || customRoles[r] || r;

  /** 库里还剩几个可用管理员 —— 用来提前禁用「降级/删除」按钮，避免点了才报错 */
  const enabledAdmins = users.filter((u) => u.role === 'admin' && u.enabled).length;

  return (
    <section className="glass space-y-4 rounded-xl p-5" aria-label="用户与角色">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-dark-200">
            <ShieldCheck className="h-4 w-4" />用户与角色
          </h2>
          <p className="mt-1 text-xs text-dark-500">
            所有操作都会记录到具体账号。角色决定能看什么、能做什么，真正的判定在服务端。
          </p>
        </div>
        <span className="text-xs text-dark-500">
          当前登录：{me ? (BUILTIN_LABELS[me.role] || me.role) : '未知'}
          {me?.id === 'service' && '（服务账号令牌）'}
        </span>
      </header>

      {!roleLoading && !canManage && (
        <p className="text-xs text-dark-500">
          用户与角色管理需要管理员权限。如需新增账号或调整权限，请联系管理员。
          <br />
          你能做的是：查看仪表盘、日志、监控与云服务观测（只读），以及修改自己的密码（见下方）。
        </p>
      )}

      {loading && canManage && (
        <p className="flex items-center gap-2 text-xs text-dark-500">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />读取中…
        </p>
      )}

      {canManage && readError && (
        <p role="alert" className="text-xs text-amber-300">
          读不到用户列表：{readError}
        </p>
      )}

      {canManage && msg && (
        <p role="status" className={`text-xs ${msg.ok ? 'text-emerald-300' : 'text-amber-300'}`}>{msg.text}</p>
      )}

      {canManage && !loading && !readError && (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-dark-700/60 text-dark-500">
                  <th className="py-1.5 pr-3 font-normal">用户</th>
                  <th className="py-1.5 pr-3 font-normal">角色</th>
                  <th className="py-1.5 pr-3 font-normal">状态</th>
                  <th className="py-1.5 pr-3 font-normal">最近登录</th>
                  <th className="py-1.5 text-right font-normal">操作</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => {
                  const isLastAdmin = u.role === 'admin' && u.enabled && enabledAdmins <= 1;
                  const isMe = me?.id === u.id;
                  return (
                    <tr key={u.id} className="border-b border-dark-800/60 last:border-0">
                      <td className="py-1.5 pr-3">
                        <span className="text-dark-200">{u.displayName || u.username}</span>
                        <span className="ml-1.5 font-mono text-[10px] text-dark-600">{u.username}</span>
                        {isMe && <span className="ml-1.5 text-[10px] text-sky-400">(你)</span>}
                      </td>
                      <td className="py-1.5 pr-3">
                        <select
                          value={u.role}
                          disabled={busy || isLastAdmin}
                          aria-label={`${u.username} 的角色`}
                          title={isLastAdmin ? '最后一个可用管理员不能降级' : ROLE_HINT[u.role]}
                          onChange={(e) => void act(
                            () => apiJson(`/api/auth/users/${u.id}`, 'PUT', { role: e.target.value }).then(() => undefined),
                            `已把 ${u.username} 改为${roleName(e.target.value)}`,
                          )}
                          className="rounded border border-dark-700 bg-dark-950 px-1.5 py-0.5 text-[11px] text-dark-200 disabled:opacity-50"
                        >
                          {/*
                            选项必须包含「当前值」：否则下拉框会回落到第一项，
                            让 root / 自定义角色的用户在全表里都显示成「管理员」。
                            （注释里不要写尖括号标签字面量：无障碍静态扫描会把它当成真控件）
                            root 不可通过这里改变（后端也会拒绝降级 root），仍然列出以正确显示。
                          */}
                          {[...new Set([u.role, 'admin', 'operator', 'viewer', ...Object.keys(customRoles)])].map((r) => (
                            <option key={r} value={r} disabled={r === 'root'}>{roleName(r)}</option>
                          ))}
                        </select>
                      </td>
                      <td className="py-1.5 pr-3">
                        <button
                          disabled={busy || isLastAdmin}
                          title={isLastAdmin ? '最后一个可用管理员不能禁用' : ''}
                          onClick={() => void act(
                            () => apiJson(`/api/auth/users/${u.id}`, 'PUT', { enabled: !u.enabled }).then(() => undefined),
                            `已${u.enabled ? '禁用' : '启用'} ${u.username}`,
                          )}
                          className={`rounded px-1.5 py-0.5 text-[10px] ${u.enabled ? 'border border-emerald-500/40 text-emerald-300' : 'border border-dark-700 text-dark-500'} disabled:opacity-40`}
                        >{u.enabled ? '启用中' : '已禁用'}</button>
                      </td>
                      <td className="py-1.5 pr-3 font-mono text-[10px] text-dark-500">{fmtTime(u.lastLoginAt)}</td>
                      <td className="py-1.5 text-right whitespace-nowrap">
                        <button
                          disabled={busy}
                          onClick={() => { setResetFor(resetFor === u.id ? '' : u.id); setNewPassword(''); }}
                          className={`${button} mr-1`}
                        ><KeyRound className="mr-1 inline h-3 w-3" />改密</button>
                        <button
                          disabled={busy || isLastAdmin}
                          title={isLastAdmin ? '最后一个可用管理员不能删除' : ''}
                          onClick={() => {
                            if (!window.confirm(`删除用户 ${u.username}？该账号将立即无法登录。`)) return;
                            void act(
                              () => apiJson(`/api/auth/users/${u.id}`, 'DELETE').then(() => undefined),
                              `已删除 ${u.username}`,
                            );
                          }}
                          className={`${button} text-red-300 hover:bg-red-500/10`}
                        ><Trash2 className="h-3 w-3" /></button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {resetFor && (
            <form
              className="flex flex-wrap items-end gap-2 rounded-lg border border-dark-700/60 p-2"
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  await apiJson(`/api/auth/users/${resetFor}`, 'PUT', { password: newPassword });
                  setResetFor('');
                  setNewPassword('');
                }, '密码已重置，对方下次登录用新密码');
              }}
            >
              <label className="flex-1 text-[11px] text-dark-400">
                新密码（至少 10 位）
                <input required type="password" minLength={10} autoComplete="new-password" aria-label="新密码" className={input} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
              </label>
              <button type="submit" className={button} disabled={busy}>确认重置</button>
              <button type="button" className={button} onClick={() => { setResetFor(''); setNewPassword(''); }}>取消</button>
            </form>
          )}

          <form
            className="grid gap-2 border-t border-dark-800 pt-3 sm:grid-cols-2 xl:grid-cols-5"
            onSubmit={(e) => {
              e.preventDefault();
              void act(async () => {
                await apiJson('/api/auth/users', 'POST', form);
                setForm({ username: '', displayName: '', password: '', role: 'viewer' });
              }, `已创建 ${form.username}`);
            }}
          >
            <label className="text-[11px] text-dark-400">用户名
              <input required aria-label="新用户的用户名" className={input} value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} placeholder="小写字母数字" />
            </label>
            <label className="text-[11px] text-dark-400">显示名
              <input aria-label="新用户的显示名" className={input} value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} placeholder="可选" />
            </label>
            <label className="text-[11px] text-dark-400">初始密码
              <input required type="password" minLength={10} autoComplete="new-password" aria-label="新用户的初始密码" className={input} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} placeholder="至少 10 位" />
            </label>
            <label className="text-[11px] text-dark-400">角色
              <select aria-label="新用户的角色" className={input} value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
                {['admin', 'operator', 'viewer', ...Object.keys(customRoles)].map((r) => (
                  <option key={r} value={r}>{roleName(r)}</option>
                ))}
              </select>
            </label>
            <div className="flex items-end">
              <button type="submit" className={`${button} w-full`} disabled={busy}>
                <UserPlus className="mr-1 inline h-3 w-3" />创建用户
              </button>
            </div>
          </form>

          <details className="text-[11px] text-dark-500">
            <summary className="cursor-pointer">三种角色分别能做什么</summary>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              {(['admin', 'operator', 'viewer'] as const).map((r) => (
                <li key={r}><span className="text-dark-300">{BUILTIN_LABELS[r]}</span>：{ROLE_HINT[r]}</li>
              ))}
              {Object.entries(customRoles).map(([id, name]) => (
                <li key={id}><span className="text-dark-300">{name}</span>：自定义角色，权限见「组织与权限」</li>
              ))}
            </ul>
            <p className="mt-1 text-dark-600">
              共享访问令牌被当作服务账号（管理员权限），只适合内网应急与脚本，不要发给多人共用。
            </p>
          </details>
        </>
      )}
    </section>
  );
}
