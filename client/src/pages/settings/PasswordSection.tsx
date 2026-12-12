import { useEffect, useState } from 'react';
import { KeyRound } from 'lucide-react';
import { apiFetch } from '../../api/client';

/**
 * 改自己的密码。
 *
 * 要求输入当前密码是**有意的**：会话 token 是一枚 12 小时有效的凭据，
 * 万一被窃取，攻击者不应该能直接把密码改掉把本人锁在门外。
 *
 * 服务账号（共享令牌）看不到这个表单 —— 它没有「自己的密码」这个概念。
 */

const input = 'w-full rounded border border-dark-700 bg-dark-950 px-2 py-1.5 text-xs text-dark-100';
const button = 'rounded border border-dark-700 px-2.5 py-1 text-xs text-dark-300 hover:bg-dark-800 disabled:opacity-40';

interface Me { kind?: string; user?: { username: string; role: string } }

export default function PasswordSection() {
  const [me, setMe] = useState<Me | null>(null);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    apiFetch<Me>('/api/auth/me').then(setMe).catch(() => setMe(null));
  }, []);

  // 共享令牌 / 本机旁路没有个人密码可改
  if (!me || me.kind !== 'session') {
    return (
      <section className="glass rounded-xl p-5" aria-label="修改密码">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-dark-200">
          <KeyRound className="h-4 w-4" />修改密码
        </h2>
        <p className="mt-1 text-xs text-dark-500">
          当前以共享访问令牌或本机旁路进入，没有个人密码可改。
          要用个人账号，请让管理员创建后在登录页用账号密码登录。
        </p>
      </section>
    );
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    if (next !== confirm) { setMsg({ ok: false, text: '两次输入的新密码不一致' }); return; }
    if (next.length < 10) { setMsg({ ok: false, text: '新密码至少 10 个字符' }); return; }
    setBusy(true);
    try {
      await apiFetch('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: current, newPassword: next }),
      });
      setCurrent(''); setNext(''); setConfirm('');
      setMsg({ ok: true, text: '密码已更新。其它设备上的会话会在到期后失效。' });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="glass rounded-xl p-5" aria-label="修改密码">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-dark-200">
        <KeyRound className="h-4 w-4" />修改密码
      </h2>
      <p className="mt-1 text-xs text-dark-500">
        账号 <span className="font-mono text-dark-300">{me.user?.username}</span>。
        改密码需要验证当前密码 —— 防止会话凭据被盗后被用来把本人锁在门外。
      </p>
      <form onSubmit={submit} className="mt-3 grid gap-2 sm:grid-cols-3">
        <label className="text-[11px] text-dark-400">当前密码
          <input required type="password" autoComplete="current-password" aria-label="当前密码" className={input} value={current} onChange={(e) => setCurrent(e.target.value)} />
        </label>
        <label className="text-[11px] text-dark-400">新密码（至少 10 位）
          <input required type="password" minLength={10} autoComplete="new-password" aria-label="新密码" className={input} value={next} onChange={(e) => setNext(e.target.value)} />
        </label>
        <label className="text-[11px] text-dark-400">再输一次新密码
          <input required type="password" minLength={10} autoComplete="new-password" aria-label="确认新密码" className={input} value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </label>
        <div className="sm:col-span-3">
          <button type="submit" className={button} disabled={busy}>{busy ? '提交中…' : '修改密码'}</button>
        </div>
      </form>
      {msg && <p role="status" className={`mt-2 text-xs ${msg.ok ? 'text-emerald-300' : 'text-amber-300'}`}>{msg.text}</p>}
    </section>
  );
}
