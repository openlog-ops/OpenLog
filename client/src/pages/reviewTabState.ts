/**
 * 审批页「待审批 / 审批记录」tab 状态辅助（纯函数，便于单测）。
 *
 * 自动落点规则：
 *   - 仅「首次进入、用户未手动切过 tab」时，待审批为 0 且有待审批记录才自动切到「审批记录」；
 *   - 带搜索词 q 不自动切（搜索 pending 无匹配 ≠ 没有待审批）；
 *   - 以 counts 为准（不是当前筛选后的 list.length），避免搜索过滤误判；
 *   - 自动落点只执行一次（autoFallbackDone），之后不再自动改 filter。
 */
export type ReviewFilter = 'pending' | 'handled';

export function shouldAutoFallback(input: {
  filter: ReviewFilter;
  q: string;
  pending: number;
  handled: number;
  tabTouched: boolean;
  autoFallbackDone: boolean;
}): boolean {
  return input.filter === 'pending'
    && !input.q.trim()
    && !input.tabTouched
    && !input.autoFallbackDone
    && input.pending === 0
    && input.handled > 0;
}

export const REVIEW_FILTER_STORAGE_KEY = 'openlog.review.filter';

/** 读取手动选择过的 tab（浏览器刷新/重新挂载后仍停在用户选择）；没有/非法值 → pending + stored=false */
export function readStoredReviewFilter(): { filter: ReviewFilter; stored: boolean } {
  try {
    if (typeof window !== 'undefined') {
      const v = window.sessionStorage.getItem(REVIEW_FILTER_STORAGE_KEY);
      if (v === 'pending' || v === 'handled') return { filter: v, stored: true };
    }
  } catch { /* storage 不可用时退回默认 */ }
  return { filter: 'pending', stored: false };
}
