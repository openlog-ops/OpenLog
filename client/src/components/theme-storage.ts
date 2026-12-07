/**
 * 主题的读写工具（与组件分开，否则 react-refresh 会报「非组件导出」警告）。
 */
export type Theme = 'dark' | 'light';
const STORAGE_KEY = 'openlog.theme';

/** 读当前主题：存过就用存的，否则跟系统 */
export function resolveInitialTheme(): Theme {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch { /* 隐私模式下 localStorage 可能抛错 */ }
  try {
    return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

/** 应用到 <html> 并持久化 */
export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem(STORAGE_KEY, theme); } catch { /* 忽略 */ }
}
