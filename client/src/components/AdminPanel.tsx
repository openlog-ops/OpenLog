import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Building2, ClipboardCheck, KeyRound, Settings2, Users, X } from 'lucide-react';
import { useRole } from '../hooks/useRole';
import OrgRoleSection from '../pages/settings/OrgRoleSection';
import ReviewSection from '../pages/settings/ReviewSection';
import UserSection from '../pages/settings/UserSection';
import PasswordSection from '../pages/settings/PasswordSection';

/**
 * 账号与权限面板（右上角齿轮打开）。
 *
 * 为什么从「设置页」挪到这里：
 *   用户的账号、角色、组织属于**身份与准入**，和「模型用哪个 / 日志采不采」
 *   不是一类东西。埋在设置页里要滚好几屏，实际使用中「用户管理在哪」成了最常见的问题。
 *
 * 视觉按要求做成「居中、磨砂、不遮挡全部页面」：
 *   · 遮罩不铺满不透明度，而是 backdrop-blur + 低透明度黑 —— 后面的页面仍然可辨
 *   · 面板自身也是半透明磨砂，避免变成一块死黑的实心板
 *
 * 内容按角色分流：
 *   所有人   → 我的账号（改密码）
 *   仅 root  → 用户管理、组织与权限
 */

type Tab = 'account' | 'users' | 'org' | 'review';

export default function AdminPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { isRoot, loading } = useRole();
  const [tab, setTab] = useState<Tab>('account');
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // 打开时聚焦关闭按钮；关闭时把焦点还给触发它的齿轮
  useEffect(() => {
    if (!open) return undefined;
    const origin = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => origin?.focus();
  }, [open]);

  // Esc 关闭（但不要抢走输入框里的 Esc）
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // 打开时锁滚动，避免背后页面跟着滚
  useEffect(() => {
    if (!open) return undefined;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, [open]);

  if (!open) return null;

  const tabs: Array<{ key: Tab; label: string; icon: typeof Users }> = [
    { key: 'account', label: '我的账号', icon: KeyRound },
    ...(isRoot ? [
      { key: 'review' as Tab, label: '算力审批', icon: ClipboardCheck },
      { key: 'users' as Tab, label: '用户管理', icon: Users },
      { key: 'org' as Tab, label: '组织与权限', icon: Building2 },
    ] : []),
  ];
  // 角色还没确认时不显示 root 页签，避免点进去 403
  const active: Tab = tabs.some((t) => t.key === tab) ? tab : 'account';

  return createPortal(
    /*
      用 Portal 渲染到 document.body —— 这不是洁癖，是必须的。

      这个面板挂在右上角状态栏里，而状态栏有 `backdrop-blur`。
      按 CSS 规范，祖先带 backdrop-filter 会给 fixed 子元素**重新指定包含块**，
      于是 `fixed inset-0` 不再相对视口，而是相对那条 56px 高的状态栏：
      实测外层高度只有 55px，面板被压成一条（前两版"看不到面板"的真因）。

      Portal 让面板成为 body 的直接子节点，彻底与状态栏的滤镜解耦。

      三层结构，每层解决一个具体问题：
        ① 最外层 fixed + overflow-y-auto：内容超出视口时能滚，顶部不会丢
        ② 中间层 min-h-full + items-center：矮内容视觉居中，高内容从顶部正常排
        ③ 面板自身 max-h + 内部滚动：标题与页签永远可见，只有内容区滚

      踩过的两个坑：
        · 单层 flex 直接居中面板 → 面板被**横向** flex 压扁，只剩一条
        · items-center 配超高内容 → 向上下两端同时溢出，上方部分滚不到（标题被裁）
      另外 z 必须高于容量告警（z-[100]）：用户主动打开的面板要压在系统主动弹的提示之上，
      否则点齿轮什么也看不见，用户会以为按钮坏了。
    */
    <div
      className="fixed inset-0 z-[200] overflow-y-auto"
      // 遮罩：磨砂 + 低透明度，后面的页面仍然可见（按要求不遮挡全部）
      // 遮罩与面板都用主题变量：浅色模式下铺黑会把整页压成脏灰
      style={{ background: 'var(--modal-backdrop)', backdropFilter: 'blur(10px)' }}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="flex min-h-full items-center justify-center p-4">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="false"
        aria-label="账号与权限"
        onMouseDown={(e) => e.stopPropagation()}
        // min-h 让面板在内容少时也不至于缩成一条；max-h 保证超出时内部滚动而不是撑破视口
        className="flex min-h-[62vh] max-h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-dark-700/70 shadow-2xl"
        style={{ background: 'var(--modal-surface)', backdropFilter: 'blur(18px) saturate(140%)' }}
      >
        <header className="flex items-center justify-between gap-3 border-b border-dark-700/60 px-5 py-3">
          <div className="flex items-center gap-2">
            <Settings2 className="h-4 w-4 text-accent-400" />
            <h2 className="text-sm font-semibold text-dark-100">账号与权限</h2>
            <span className="text-[11px] text-dark-500">
              角色与组织决定「能看什么、能做什么」，判定在服务端
            </span>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded p-1 text-dark-500 transition-colors hover:bg-dark-800 hover:text-dark-200"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <nav className="flex gap-1 border-b border-dark-700/60 px-4" aria-label="面板分区">
          {tabs.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setTab(t.key)}
              aria-current={active === t.key ? 'page' : undefined}
              className={`-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs transition-colors ${
                active === t.key
                  ? 'border-accent-500 text-accent-300'
                  : 'border-transparent text-dark-500 hover:text-dark-300'
              }`}
            >
              <t.icon className="h-3.5 w-3.5" />
              {t.label}
            </button>
          ))}
          {loading && <span className="px-2 py-2 text-[11px] text-dark-600">确认角色中…</span>}
        </nav>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {/* 三个组件自带 glass 卡片样式；这里去掉外层重复留白，避免套娃 */}
          {active === 'account' && <PasswordSection />}
          {active === 'users' && isRoot && <UserSection />}
          {active === 'org' && isRoot && <OrgRoleSection />}
          {active === 'review' && isRoot && <ReviewSection onNavigate={onClose} />}
        </div>
      </div>
      </div>
    </div>,
    document.body,
  );
}
