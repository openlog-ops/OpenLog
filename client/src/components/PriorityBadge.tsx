import type { PriorityRules } from '../utils/priority';
import { levelLabel } from '../utils/priority';

/**
 * 档位徽章（我的申请 / Review 列表与详情 / 审批记录统一使用）。
 * 文案来自 levelLabel（P0 紧急 / P1 常规 / 常规池（P2 旧档）/ 常规池（旧单默认）），
 * 不裸显示 P0/P1/P2；颜色仅辅助，title 带完整规则说明（来自后端 capability 的 description）。
 */
export default function PriorityBadge({
  level, rules, className = '',
}: { level?: string | null; rules?: PriorityRules | null; className?: string }) {
  const key = String(level || '').toUpperCase();
  const cls = key === 'P0'
    ? 'border-amber-500/40 text-amber-300'
    : key === 'P1'
      ? 'border-sky-500/40 text-sky-300'
      : 'border-dark-600 text-dark-400';
  const def = rules?.levels?.find((l) => l.key === key);
  return (
    <span
      data-testid="priority-badge"
      title={def?.description || levelLabel(level, rules)}
      className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] ${cls} ${className}`}
    >
      {levelLabel(level, rules)}
    </span>
  );
}
