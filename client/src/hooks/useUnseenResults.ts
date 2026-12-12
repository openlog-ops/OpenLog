import { useEffect, useState } from 'react';
import { apiFetch } from '../api/client';

/**
 * 「有审批结果但还没看过」的申请数量。
 *
 * 为什么要单独一个 hook：侧栏（Layout）和申请页（Apply）都要用它，
 * 而它们不在同一棵子树里。用模块级状态 + 订阅，避免各自发一次请求、
 * 也避免申请页点掉提示后侧栏红点不消失。
 */

type Row = { id: string; unseen?: boolean };

let count = 0;
let inflight: Promise<number> | null = null;
const listeners = new Set<(n: number) => void>();

function publish(n: number) {
  count = n;
  for (const fn of listeners) fn(n);
}

/** 拉一次（60 秒内复用结果，避免每个页面切换都打接口） */
let lastFetch = 0;
export function refreshUnseen(force = false): Promise<number> {
  if (!force && Date.now() - lastFetch < 60_000) return Promise.resolve(count);
  if (inflight) return inflight;
  inflight = apiFetch<{ requests: Row[] }>('/api/requests')
    .then((d) => {
      const n = (d.requests || []).filter((r) => r.unseen).length;
      lastFetch = Date.now();
      publish(n);
      return n;
    })
    .catch(() => count)
    .finally(() => { inflight = null; });
  return inflight;
}

/** 申请页点掉提示后调用：立即让侧栏红点归零，不必等下一次轮询 */
export function clearUnseen() {
  publish(0);
  lastFetch = Date.now();
}

export function useUnseenResults(): number {
  const [n, setN] = useState(count);
  useEffect(() => {
    listeners.add(setN);
    void refreshUnseen();
    return () => { listeners.delete(setN); };
  }, []);
  return n;
}
