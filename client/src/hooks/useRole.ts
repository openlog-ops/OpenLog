import { useEffect, useState } from 'react';
import { apiFetch } from '../api/client';

/**
 * 当前用户的权限点（前端只用来决定「按钮显不显示」）。
 *
 * ⚠️ 这不是安全边界：真正的判定在服务端 `server/auth/rbac.js`。
 * 这里的作用只是别让没权限的人点了按钮才发现 403 —— 那既难用又让人以为系统坏了。
 *
 * 权限点清单与后端共用一份定义（/api/auth/me 返回 resolvePermissions 的结果），
 * 所以「界面藏了按钮、接口却放行」这种错位不会出现。
 */

export interface Authz {
  user: { id: string; username: string; displayName: string; role: string; orgId: string | null; type: string } | null;
  isRoot: boolean;
  permissions: Set<string>;
  kind: string | null;
  loading: boolean;
  /** 是否拥有某个权限点 */
  can: (permission: string) => boolean;
}

let cache: { at: number; data: Omit<Authz, 'loading' | 'can'> } | null = null;
/** 并发调用共享一次 /api/auth/me（多个 Provider 同时挂载时只发一次） */
let inflight: Promise<Omit<Authz, 'loading' | 'can'>> | null = null;
const TTL = 60_000;

export async function fetchAuthz(force = false) {
  if (!force && cache && Date.now() - cache.at < TTL) return cache.data;
  if (!force && inflight) return inflight;
  const request = (async () => {
    try {
      const me = await apiFetch<{ user?: Authz['user']; isRoot?: boolean; permissions?: string[]; kind?: string }>('/api/auth/me');
      const data = {
        user: me.user ?? null,
        isRoot: Boolean(me.isRoot),
        permissions: new Set(me.permissions ?? []),
        kind: me.kind ?? null,
      };
      cache = { at: Date.now(), data };
      return data;
    } catch {
      // 读不到身份 = 没有权限（fail closed）
      const data = { user: null, isRoot: false, permissions: new Set<string>(), kind: null };
      cache = { at: Date.now(), data };
      return data;
    }
  })();
  inflight = request.finally(() => { inflight = null; });
  return inflight;
}

export function forgetAuthz() { cache = null; inflight = null; }

export function useRole(): Authz {
  const [state, setState] = useState<Omit<Authz, 'loading' | 'can'>>(
    () => cache?.data ?? { user: null, isRoot: false, permissions: new Set<string>(), kind: null },
  );
  const [loading, setLoading] = useState(!cache);

  useEffect(() => {
    let alive = true;
    fetchAuthz().then((d) => { if (alive) { setState(d); setLoading(false); } });
    return () => { alive = false; };
  }, []);

  return {
    ...state,
    loading,
    can: (permission: string) => state.permissions.has(permission),
  };
}

/**
 * 轮询/后台请求的权限门控：`allowed` 只有在「权限已加载 且 有权限（或 root）」时为 true。
 * 加载中返回 false —— 宁可晚一轮，也不要在身份未知时先打一批 403。
 */
export function useCan(permission: string): { allowed: boolean; loading: boolean } {
  const { permissions, isRoot, loading } = useRole();
  return { allowed: !loading && (isRoot || permissions.has(permission)), loading };
}
