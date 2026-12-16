import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { apiFetch } from '../../api/client';

/**
 * 算力审批入口（设置页 / 账号与权限面板里的 root-only 页签）。
 *
 * 审批操作的唯一入口是独立页面 `/review`：这里只展示待审批计数 + 前往按钮，
 * 不再提供批准 / 驳回 / AI 复核 —— 之前本组件是第二套审批台（带自己的页签、
 * 计数、空态与临时 AI 意见），和 /review 容易分叉（同一单两处处理、计数不一致，
 * 且不走 /review 的预检与创建流程）。
 *
 * 计数与 /review 用同一接口与同一口径（/api/requests 返回的 counts.pending）；
 * 加载失败显式显示「待审批数暂未加载」，不以 0 冒充。
 */
interface RequestsResponse {
  requests?: Array<{ status?: string }>;
  counts?: { pending?: number };
}

export default function ReviewSection({ onNavigate }: { onNavigate?: () => void } = {}) {
  const navigate = useNavigate();
  const [pending, setPending] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    try {
      const d = await apiFetch<RequestsResponse>('/api/requests?status=pending');
      const n = typeof d?.counts?.pending === 'number'
        ? d.counts.pending
        : (d?.requests || []).filter((r) => r.status === 'pending').length;
      setPending(n);
    } catch {
      setFailed(true);
      setPending(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-dark-200">算力申请审批</h3>
        <p className="mt-0.5 text-[11px] text-dark-500">
          批准 / 驳回、审批记录与 AI 辅助复核统一在「审批工作台」完成；
          本页只提供入口，不重复展示审批操作。
        </p>
      </div>

      <p data-testid="review-entry-count" role="status" className="text-xs text-dark-400">
        {loading ? '读取中…' : failed ? '待审批数暂未加载' : `待审批 ${pending ?? 0} 条`}
      </p>

      <button
        type="button"
        data-testid="review-entry-go"
        onClick={() => { navigate('/review'); onNavigate?.(); }}
        className="inline-flex items-center gap-1.5 rounded-lg bg-accent-500/20 px-3 py-1.5 text-xs font-medium text-accent-200 transition-colors hover:bg-accent-500/30"
      >
        前往审批工作台
      </button>

      {failed && (
        <p className="text-[11px] text-dark-500">
          加载失败，点此 <button type="button" className="underline hover:text-dark-300" onClick={() => void load()}>重试</button>
        </p>
      )}
    </div>
  );
}
