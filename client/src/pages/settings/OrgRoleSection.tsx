import { useCallback, useEffect, useState } from 'react';
import { Building2, Loader2, Plus, ShieldCheck, Trash2, Users } from 'lucide-react';
import { apiFetch, apiJson } from '../../api/client';

/**
 * 组织与权限配置（仅 root 可见）。
 *
 * 三块内容：
 *   组织    把人和资源归属挂上去，便于分组授权与审计
 *   角色    权限点的命名集合，可自定义
 *   权限点  勾选式配置，直接决定「哪些按钮能点」
 *
 * 界面上的勾选与后端 `resolvePermissions` 用同一份权限点定义，
 * 所以不会出现「勾了但没生效」——生效与否由 /api/auth/me 的 permissions 决定。
 */

interface Perm { key: string; label: string; group: string; desc: string; rootOnly?: boolean }
interface Role { id: string; name: string; description: string; permissions: string[]; userCount?: number }
interface Org { id: string; name: string; description: string; memberCount?: number }
interface BuiltinRole { label: string; desc: string; permissions: string[] }
interface BuiltinEffective { permissions: string[]; overridden: boolean }

const input = 'w-full rounded border border-dark-700 bg-dark-950 px-2 py-1.5 text-xs text-dark-100';
const button = 'rounded border border-dark-700 px-2.5 py-1 text-xs text-dark-300 hover:bg-dark-800 disabled:opacity-40';

export default function OrgRoleSection() {
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [perms, setPerms] = useState<Perm[]>([]);
  const [groups, setGroups] = useState<Record<string, Perm[]>>({});
  const [isRoot, setIsRoot] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [err, setErr] = useState('');
  const [orgForm, setOrgForm] = useState({ name: '', description: '' });
  const [roleForm, setRoleForm] = useState({ name: '', description: '', permissions: [] as string[] });
  const [editingRole, setEditingRole] = useState('');
  const [builtin, setBuiltin] = useState<Record<string, BuiltinRole>>({});
  const [builtinEff, setBuiltinEff] = useState<Record<string, BuiltinEffective>>({});

  const load = useCallback(async () => {
    setErr('');
    try {
      const me = await apiFetch<{ isRoot?: boolean }>('/api/auth/me');
      setIsRoot(Boolean(me.isRoot));
      if (!me.isRoot) return;
      const [o, r] = await Promise.all([
        apiFetch<{ orgs: Org[] }>('/api/auth/orgs'),
        apiFetch<{ roles: Role[]; permissions: Perm[]; groups: Record<string, Perm[]>;
          builtin: Record<string, BuiltinRole>; builtinEffective: Record<string, BuiltinEffective> }>('/api/auth/roles'),
      ]);
      setOrgs(o.orgs || []);
      setRoles(r.roles || []);
      setPerms(r.permissions || []);
      setGroups(r.groups || {});
      setBuiltin(r.builtin || {});
      setBuiltinEff(r.builtinEffective || {});
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const act = async (fn: () => Promise<void>, okText: string) => {
    setBusy(true); setMsg(null);
    try { await fn(); setMsg({ ok: true, text: okText }); await load(); }
    catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }); }
    finally { setBusy(false); }
  };

  if (isRoot === false) {
    return (
      <section className="glass rounded-xl p-5" aria-label="组织与权限">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-dark-200">
          <ShieldCheck className="h-4 w-4" />组织与权限
        </h2>
        <p className="mt-1 text-xs text-dark-500">只有 root 可以配置组织与权限。如需调整，请联系 root。</p>
      </section>
    );
  }

  const toggle = (key: string) => setRoleForm((f) => ({
    ...f,
    permissions: f.permissions.includes(key) ? f.permissions.filter((k) => k !== key) : [...f.permissions, key],
  }));

  return (
    <section className="glass space-y-5 rounded-xl p-5" aria-label="组织与权限">
      <header>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-dark-200">
          <ShieldCheck className="h-4 w-4" />组织与权限
        </h2>
        <p className="mt-1 text-xs text-dark-500">
          角色决定「能点哪些按钮」。这里的勾选与后端判定用同一份权限点定义，
          所以勾了就会生效、没勾的接口会返回 403。
        </p>
      </header>

      {err && <p role="alert" className="text-xs text-amber-300">{err}</p>}
      {msg && <p role="status" className={`text-xs ${msg.ok ? 'text-emerald-300' : 'text-amber-300'}`}>{msg.text}</p>}
      {isRoot === null && <p className="flex items-center gap-2 text-xs text-dark-500"><Loader2 className="h-3.5 w-3.5 animate-spin" />读取中…</p>}

      {isRoot && (
        <>
          {/* ── 组织 ── */}
          <div className="space-y-2">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-dark-200">
              <Building2 className="h-3.5 w-3.5" />组织（{orgs.length}）
            </h3>
            {orgs.length === 0 && <p className="text-xs text-dark-500">还没有组织。建议先按团队建组织，再把人放进去。</p>}
            {orgs.map((o) => (
              <div key={o.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-dark-700/60 px-2 py-1.5 text-xs">
                <span className="text-dark-200">
                  {o.name}
                  <span className="ml-2 text-[10px] text-dark-500">{o.memberCount ?? 0} 名成员</span>
                  {o.description && <span className="ml-2 text-[10px] text-dark-600">{o.description}</span>}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  title={o.memberCount ? '有成员的组织不能删，请先移走成员' : '删除组织'}
                  onClick={() => {
                    if (!window.confirm(`删除组织「${o.name}」？`)) return;
                    void act(() => apiJson(`/api/auth/orgs/${o.id}`, 'DELETE').then(() => undefined), '组织已删除');
                  }}
                  className={`${button} text-red-300`}
                ><Trash2 className="h-3 w-3" /></button>
              </div>
            ))}
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  await apiJson('/api/auth/orgs', 'POST', orgForm);
                  setOrgForm({ name: '', description: '' });
                }, `已创建组织 ${orgForm.name}`);
              }}
            >
              <label className="text-[11px] text-dark-400">组织名
                <input required aria-label="新组织名称" className={input} value={orgForm.name} onChange={(e) => setOrgForm({ ...orgForm, name: e.target.value })} />
              </label>
              <label className="flex-1 text-[11px] text-dark-400">说明
                <input aria-label="新组织说明" className={input} value={orgForm.description} onChange={(e) => setOrgForm({ ...orgForm, description: e.target.value })} />
              </label>
              <button type="submit" className={button} disabled={busy}><Plus className="mr-1 inline h-3 w-3" />建组织</button>
            </form>
          </div>

          {/* ── 内置角色（可覆盖） ── */}
          <div className="space-y-2 border-t border-dark-800 pt-3">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-dark-200">
              <ShieldCheck className="h-3.5 w-3.5" />内置角色（{Object.keys(builtin).length}）
            </h3>
            <p className="text-[11px] text-dark-500">
              内置角色的默认权限写在代码里，这里可以按实际需要覆盖。
              例：默认「管理员」不能提交算力申请（它是资源管理者，不是申请者）；
              若某个管理员确实需要，在这里给他加上「提交算力申请」即可。
              <span className="text-dark-600"> root 自身的权限不受覆盖。</span>
            </p>
            {Object.entries(builtin).map(([key, def]) => {
              const eff = builtinEff[key];
              const perms = eff?.permissions || def.permissions;
              const editing = roleForm.name === `__builtin__${key}`;
              return (
                <details key={key} className="rounded border border-dark-700/60 px-2 py-1.5 text-xs">
                  <summary className="cursor-pointer text-dark-200">
                    {def.label}
                    <span className="ml-2 font-mono text-[10px] text-dark-600">{key}</span>
                    <span className="ml-2 text-[10px] text-dark-500">{perms.length} 项权限</span>
                    {eff?.overridden && <span className="ml-2 text-[10px] text-amber-300">已覆盖</span>}
                  </summary>
                  <div className="mt-2 space-y-2">
                    <p className="text-[10px] text-dark-500">{def.desc}</p>
                    <p className="break-words text-[10px] text-dark-500">{perms.join('、') || '（无权限）'}</p>
                    <div className="flex gap-2">
                      <button type="button" className={button} disabled={busy}
                        onClick={() => { setEditingRole(''); setRoleForm({ name: `__builtin__${key}`, description: '', permissions: [...perms] }); }}
                        title="在下方权限网格里调整后保存"
                      >调整权限</button>
                      {eff?.overridden && (
                        <button type="button" className={`${button} text-amber-300`} disabled={busy}
                          onClick={() => void act(() => apiFetch(`/api/auth/roles/builtin/${key}`, { method: 'DELETE' }).then(() => undefined), `已恢复 ${def.label} 的默认权限`)}
                        >恢复默认</button>
                      )}
                    </div>
                  </div>
                </details>
              );
            })}
            {roleForm.name.startsWith('__builtin__') && (
              <p className="text-[11px] text-sky-300">
                正在调整内置角色「{builtin[roleForm.name.replace('__builtin__', '')]?.label}」——
                在下方权限网格勾选后点「保存内置角色」。
              </p>
            )}
          </div>

          {/* ── 自定义角色 ── */}
          <div className="space-y-2 border-t border-dark-800 pt-3">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-dark-200">
              <Users className="h-3.5 w-3.5" />自定义角色（{roles.length}）
            </h3>
            <p className="text-[11px] text-dark-500">
              内置角色：root（唯一，不可复制）、管理员、运维、只读。下面是可按团队定制的角色。
            </p>
            {roles.map((r) => (
              <details key={r.id} className="rounded border border-dark-700/60 px-2 py-1.5 text-xs">
                <summary className="cursor-pointer text-dark-200">
                  {r.name}
                  <span className="ml-2 text-[10px] text-dark-500">{r.permissions.length} 项权限 · {r.userCount ?? 0} 人使用</span>
                </summary>
                <div className="mt-2 space-y-2">
                  <p className="text-[10px] text-dark-500">{r.permissions.join('、') || '（无权限）'}</p>
                  <div className="flex gap-2">
                    <button type="button" className={button} disabled={busy}
                      onClick={() => {
                        setEditingRole(r.id);
                        setRoleForm({ name: r.name, description: r.description, permissions: [...r.permissions] });
                      }}>编辑权限</button>
                    <button type="button" className={`${button} text-red-300`} disabled={busy}
                      onClick={() => {
                        if (!window.confirm(`删除角色「${r.name}」？`)) return;
                        void act(() => apiJson(`/api/auth/roles/${r.id}`, 'DELETE').then(() => undefined), '角色已删除');
                      }}>删除</button>
                  </div>
                </div>
              </details>
            ))}

            <form
              className="space-y-2 rounded border border-dark-700/60 p-2"
              onSubmit={(e) => {
                e.preventDefault();
                const builtinKey = roleForm.name.startsWith('__builtin__')
                  ? roleForm.name.replace('__builtin__', '') : '';
                const editing = Boolean(editingRole);
                void act(async () => {
                  if (builtinKey) {
                    // 内置角色：只覆盖权限集合，名字与说明不可改（它们写在代码里）
                    await apiJson(`/api/auth/roles/builtin/${builtinKey}`, 'PUT', { permissions: roleForm.permissions });
                  } else if (editing) {
                    await apiJson(`/api/auth/roles/${editingRole}`, 'PUT', roleForm);
                  } else {
                    await apiJson('/api/auth/roles', 'POST', roleForm);
                  }
                  setRoleForm({ name: '', description: '', permissions: [] });
                  setEditingRole('');
                }, builtinKey ? `已更新内置角色「${builtin[builtinKey]?.label}」的权限`
                  : editing ? '角色权限已更新' : `已创建角色 ${roleForm.name}`);
              }}
            >
              <div className="flex flex-wrap items-end gap-2">
                {roleForm.name.startsWith('__builtin__') ? (
                  <span className="text-[11px] text-sky-300">
                    内置角色「{builtin[roleForm.name.replace('__builtin__', '')]?.label}」只调整权限，名称与说明不可改
                  </span>
                ) : (<>
                <label className="text-[11px] text-dark-400">角色名
                  <input required aria-label="角色名称" className={input} value={roleForm.name} onChange={(e) => setRoleForm({ ...roleForm, name: e.target.value })} />
                </label>
                <label className="flex-1 text-[11px] text-dark-400">说明
                  <input aria-label="角色说明" className={input} value={roleForm.description} onChange={(e) => setRoleForm({ ...roleForm, description: e.target.value })} />
                </label>
                </>)}
                <button type="submit" className={button} disabled={busy}>
                  {roleForm.name.startsWith('__builtin__') ? '保存内置角色'
                    : editingRole ? '保存修改' : <><Plus className="mr-1 inline h-3 w-3" />建角色</>}
                </button>
                {editingRole && (
                  <button type="button" className={button} onClick={() => { setEditingRole(''); setRoleForm({ name: '', description: '', permissions: [] }); }}>取消</button>
                )}
              </div>

              <div className="space-y-2">
                {Object.entries(groups).map(([group, list]) => (
                  <fieldset key={group} className="rounded border border-dark-800 p-2">
                    <legend className="px-1 text-[11px] text-dark-400">{group}</legend>
                    <div className="grid gap-1 sm:grid-cols-2">
                      {list.map((p) => (
                        <label key={p.key} className={`flex items-start gap-1.5 text-[11px] ${p.rootOnly ? 'opacity-40' : 'text-dark-300'}`}>
                          <input
                            type="checkbox"
                            aria-label={`权限：${p.label}（${p.key}）`}
                            className="mt-0.5"
                            checked={roleForm.permissions.includes(p.key)}
                            disabled={p.rootOnly || busy}
                            onChange={() => toggle(p.key)}
                          />
                          <span>
                            {p.label}
                            <span className="block text-[10px] text-dark-600">{p.key}{p.rootOnly ? ' · 仅 root' : ''}</span>
                          </span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                ))}
              </div>
              <p className="text-[10px] text-dark-600">
                共 {perms.length} 项权限点；已选 {roleForm.permissions.length} 项。
                root 专属的三项（用户/组织/角色管理）不能授予自定义角色 —— 那是身份而不是权限。
              </p>
            </form>
          </div>
        </>
      )}
    </section>
  );
}
