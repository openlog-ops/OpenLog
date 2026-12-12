/**
 * 主题切换（深色 / 浅色）。
 *
 * 为什么放在 Layout 右上角：它是全站级偏好，不属于任何业务模块 ——
 * 放侧栏会和导航混在一起，放页面里每页都得显示一份。
 *
 * 实现要点：
 *   · 只改 `<html data-theme>`，CSS 变量负责其余（见 index.css 的主题色板）
 *   · 首屏防闪烁：在 index.html 里有一段同步脚本，在 React 挂载前先把
 *     data-theme 设好，否则会「先白闪一下再变深」
 *   · 持久化到 localStorage，key 用 `openlog.theme`
 *   · 跟随系统：没有存过偏好时用 prefers-color-scheme
 */
import { useCallback, useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { applyTheme, resolveInitialTheme, type Theme } from './theme-storage';

export default function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(() => {
    if (typeof document === 'undefined') return 'dark';
    return (document.documentElement.dataset.theme as Theme) || resolveInitialTheme();
  });

  // 首次挂载时确保 DOM 与 state 一致（html 里那段脚本可能已设过）
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const toggle = useCallback(() => {
    setTheme((prev) => {
      const next: Theme = prev === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      return next;
    });
  }, []);

  const isDark = theme === 'dark';

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={isDark ? '切换到浅色模式' : '切换到深色模式'}
      title={isDark ? '浅色模式' : '深色模式'}
      /* 与齿轮按钮同款：无边框，只用 hover 背景。三个轻量图标控件外观必须一致，
         否则会像这一版一样「谁有边框谁突兀」。 */
      className="flex h-8 w-8 items-center justify-center rounded-lg text-dark-400 transition-colors hover:bg-dark-800 hover:text-dark-100"
    >
      {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
    </button>
  );
}
