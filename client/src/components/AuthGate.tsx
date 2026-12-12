import { useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { getToken, onAuthError, setToken } from '../api/auth';

/**
 * 访问入口（登录门）。
 *
 * 两种进入方式，按优先级：
 *   1. **用户名 + 密码** → 服务端签发会话 token（带真实角色，能审计到人）
 *   2. **访问令牌** → 原来的共享 token（服务账号/内网应急/脚本调试）
 *
 * 为什么保留第 2 种：生产环境从非回环地址访问时拿不到自动令牌，
 * 而共享 token 是既有部署已经分发的凭据。直接砍掉会让现网所有人都进不来。
 * 它被明确标注为「服务账号」，不再当作日常登录方式。
 *
 * 登录失败信息由服务端统一为「用户名或密码错误」，这里不做细化 ——
 * 细化会变成账号枚举工具。
 */

export default function AuthGate({ children }: { children: ReactNode }) {
  // 启动时没有 token → 直接要求登录/输入
  const [required, setRequired] = useState<boolean>(() => getToken() === null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** 'login' = 账号密码；'token' = 共享令牌（折叠入口） */
  const [mode, setMode] = useState<'login' | 'token'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [value, setValue] = useState('');

  useEffect(() => onAuthError(() => {
    // 已存在的凭据失效（服务端密钥变更/账号被禁用/容器重建等）
    setRequired(true);
    setError('登录状态已失效，请重新登录');
  }), []);

  if (!required) return <>{children}</>;

  const submitLogin = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!username.trim() || !password) {
      setError('请输入用户名和密码');
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: username.trim(), password }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body?.token) {
        setError(body?.error || `登录失败（HTTP ${res.status}）`);
        return;
      }
      setToken(body.token);
      // 重新加载：让已失败的请求和 WebSocket 用新凭据重建
      window.location.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submitToken = (event: FormEvent) => {
    event.preventDefault();
    const token = value.trim();
    if (!token) { setError('请输入访问令牌'); return; }
    setToken(token);
    window.location.reload();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-dark-950 px-4">
      <div className="w-full max-w-md rounded-2xl border border-dark-800 bg-dark-900 p-6 shadow-xl">
        <h1 className="text-lg font-semibold text-dark-100">
          {mode === 'login' ? '登录 OpenLog' : '使用访问令牌'}
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-dark-400">
          {mode === 'login'
            ? '用管理员为你创建的账号登录。不同角色能看到和操作的范围不同。'
            : '服务账号令牌，用于内网应急访问或脚本调试。它以管理员权限运行，请勿多人共用。'}
        </p>

        {mode === 'login' ? (
          <form onSubmit={submitLogin} className="mt-4 space-y-3">
            <input
              value={username}
              onChange={(e) => { setUsername(e.target.value); setError(null); }}
              placeholder="用户名"
              autoFocus
              autoComplete="username"
              className="w-full rounded-lg border border-dark-700 bg-dark-800/60 px-3 py-2 text-sm text-dark-100 placeholder-dark-600 outline-none focus:border-emerald-500/60"
            />
            <input
              type="password"
              value={password}
              onChange={(e) => { setPassword(e.target.value); setError(null); }}
              placeholder="密码"
              autoComplete="current-password"
              className="w-full rounded-lg border border-dark-700 bg-dark-800/60 px-3 py-2 text-sm text-dark-100 placeholder-dark-600 outline-none focus:border-emerald-500/60"
            />
            {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-lg bg-emerald-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
            >
              {busy ? '登录中…' : '登录'}
            </button>
            <button
              type="button"
              onClick={() => { setMode('token'); setError(null); }}
              className="w-full text-center text-xs text-dark-500 hover:text-dark-300"
            >
              改用访问令牌（服务账号）
            </button>
          </form>
        ) : (
          <form onSubmit={submitToken} className="mt-4 space-y-3">
            <input
              type="password"
              value={value}
              onChange={(e) => { setValue(e.target.value); setError(null); }}
              placeholder="粘贴访问令牌"
              autoFocus
              autoComplete="off"
              className="w-full rounded-lg border border-dark-700 bg-dark-800/60 px-3 py-2 text-sm text-dark-100 placeholder-dark-600 outline-none focus:border-emerald-500/60"
            />
            <p className="text-xs leading-relaxed text-dark-600">
              令牌位置：服务端 <code className="text-dark-400">data/.auth_token</code>，或
              部署时设置的 <code className="text-dark-400">OPENLOG_TOKEN</code> 环境变量。
            </p>
            {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
            <button
              type="submit"
              className="w-full rounded-lg bg-emerald-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-500"
            >
              进入 OpenLog
            </button>
            <button
              type="button"
              onClick={() => { setMode('login'); setError(null); }}
              className="w-full text-center text-xs text-dark-500 hover:text-dark-300"
            >
              返回账号登录
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
