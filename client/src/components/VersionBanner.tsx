import { useEffect, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';

/**
 * 版本变更提示。
 *
 * 解决的是这个项目反复出现的老问题：**后端发版了，用户页面还是旧的**。
 * 表现是「你改的代码我看不到」「按钮点了没反应（chunk 404）」，
 * 每次都要人肉 `Cmd+Shift+R`，而且经常没人意识到要这么做。
 *
 * 两条判断路径：
 *   ① 页面 meta 里的构建标识 ≠ 服务端当前标识 → 这份 HTML 本身就是旧的
 *      （最常见：浏览器缓存了旧页面。之前只做 ②，所以这种情况永远不提示）
 *   ② 打开期间标识发生变化 → 服务端刚重新构建
 *
 * BFCache 恢复时额外强校验一次：浏览器「前进/后退」会冻结并原样恢复整个页面，
 * 期间的部署完全被绕过 —— 这是「刷新了还是旧的」的真凶之一。
 *
 * **不自动刷新** —— 用户可能正在填表单、正在看日志，突然刷新会丢状态。
 *
 * 为什么不自动 reload：自动刷新在长任务页面（日志分析、助手对话）上是灾难性的，
 * 而且多标签页会同时触发。宁可多一次点击，也不要丢用户正在做的事。
 */

const POLL_MS = 60_000;

/** 服务端首次返回的构建标识（会话内基线） */
const baseline = { current: null as string | null };

/** 读 index.html 里服务端注入的构建标识；模板块（开发模式）视为未知 */
function pageBuildId(): string | null {
  try {
    const meta = document.querySelector('meta[name="openlog-build-id"]');
    const id = meta?.getAttribute('content') || '';
    return id && !id.includes('__OPENLOG_BUILD_ID__') ? id : null;
  } catch {
    return null;
  }
}

export default function VersionBanner() {
  const [stale, setStale] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let alive = true;

    const check = async () => {
      try {
        const res = await fetch('/api/ready', { headers: { accept: 'application/json' } });
        if (!res.ok) return;
        const body = await res.json().catch(() => null);
        const server = body?.buildId;
        if (!alive || !server) return;

        /**
         * 两路判断：
         *   ① 页面自带 meta 里的构建标识 ≠ 服务端当前标识 → 这份 HTML 是旧的
         *   ② 页面打开时长期间标识变了 → 服务端已重新构建
         *
         * 之前只做了 ②，于是「打开一个缓存很久的旧页面」永远不提示 ——
         * 那恰好是最常见的情况。
         */
        const page = pageBuildId();
        if (page && page !== String(server)) { setStale(true); return; }
        if (baseline.current !== null && String(baseline.current) !== String(server)) { setStale(true); return; }
        baseline.current = server;
      } catch {
        // 网络抖动不算「有新版本」：宁可漏一次，也不要在断网时吓用户
      }
    };

    void check();
    const timer = setInterval(() => { void check(); }, POLL_MS);

    /**
     * BFCache 恢复。
     *
     * 浏览器「前进/后退」会把整个页面（含 JS 状态）冻结再原样恢复，
     * 期间的重新部署完全被绕过 —— 这是本项目中反复出现「刷新了还是旧的」的真凶之一。
     * 恢复时立刻校验一次，不一致就直接重载（此时用户刚回到页面，没有未保存状态）。
     */
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      void check().then(() => {
        const page = pageBuildId();
        if (page && baseline.current && page !== String(baseline.current)) {
          window.location.reload();
        }
      });
    };
    window.addEventListener('pageshow', onShow);

    return () => { alive = false; clearInterval(timer); window.removeEventListener('pageshow', onShow); };
  }, []);

  if (!stale || dismissed) return null;

  return (
    <div
      role="status"
      className="fixed inset-x-0 bottom-0 z-[70] flex items-center justify-center gap-3 border-t border-amber-500/40 bg-amber-500/15 px-4 py-2 text-xs text-amber-200 backdrop-blur"
    >
      <span>当前页面是旧版本（服务端已更新）。刷新后可用到新功能。</span>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="flex items-center gap-1 rounded border border-amber-500/50 px-2 py-0.5 hover:bg-amber-500/25"
      >
        <RefreshCw className="h-3 w-3" />刷新
      </button>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        aria-label="稍后提醒"
        className="rounded p-0.5 text-amber-300/70 hover:text-amber-200"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}
