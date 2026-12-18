import { useEffect, useState } from 'react';
import { apiFetch } from '../api/client';

/** 模型服务未配置时的持久空态 + 前往设置入口（不发任何模型请求，仅读本地 provider 配置）。 */
export default function ModelNotConfiguredBanner() {
  const [cfg, setCfg] = useState<{ baseUrl: string; model: string } | null>(null);
  useEffect(() => {
    let alive = true;
    apiFetch<{ baseUrl?: string; model?: string }>('/api/chat/provider')
      .then((r) => { if (alive) setCfg({ baseUrl: String(r?.baseUrl || '').trim(), model: String(r?.model || '').trim() }); })
      .catch(() => { /* 读不到配置时不显示错误条，避免打扰 */ });
    return () => { alive = false; };
  }, []);
  if (!cfg || (cfg.baseUrl && cfg.model)) return null;
  const missing = [!cfg.baseUrl ? 'Base URL' : '', !cfg.model ? '模型名' : ''].filter(Boolean).join('、');
  return (
    <div data-testid="model-not-configured-banner" role="status" className="mb-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
      模型服务未配置（缺少 {missing}）：AI 功能不会发起模型请求，也不会自动启动/拉取本地模型。
      <a href="/settings" className="ml-2 underline text-amber-300">前往设置</a>
    </div>
  );
}
