/**
 * 审批事件时间线：筛选分组 / 分页 / 动作中文名 / 旧数据边界（纯函数，便于单测）。
 *
 * D：前端筛选 + 每页 20 条（单申请事件量级有限，接口契约不变）。
 * F：只有「申请创建早于事件功能启用日 2026-12-16 00:00（+08:00）且查询成功返回 0 条」
 *    才显示 P2-6 的历史数据文案；启用日之后的新申请 0 条显示「暂无事件流水」。
 */

export interface RequestEventLike {
  id: string;
  action: string;
  actorName?: string;
  at?: number;
  note?: string;
  fromStatus?: string;
  toStatus?: string;
  workloadId?: string | null;
  errorCode?: string;
  errorMessage?: string;
}

export type EventFilterKey = 'all' | 'submit' | 'review' | 'exec' | 'close';

export const EVENT_FILTERS: ReadonlyArray<{ key: EventFilterKey; label: string; actions: string[] }> = [
  { key: 'all', label: '全部', actions: [] },
  { key: 'submit', label: '提交', actions: ['submit'] },
  { key: 'review', label: '审批', actions: ['approve', 'reject'] },
  { key: 'exec', label: '执行', actions: ['create_ok', 'create_fail', 'rollback'] },
  { key: 'close', label: '撤回与过期', actions: ['withdraw', 'expire'] },
];

export const EVENT_PAGE_SIZE = 20;

/** 事件流水开始记录的时点（北京时间 2026-12-16 00:00） */
export const EVENT_LOG_START_MS = Date.parse('2026-12-16T00:00:00+08:00');

/** 动作中文名（未列出的回退为原始 action） */
export const EVENT_ACTION_LABELS: Record<string, string> = {
  submit: '提交申请',
  approve: '审批通过',
  reject: '审批驳回',
  expire: '审批过期',
  withdraw: '申请人撤回',
  create_ok: '创建成功',
  create_fail: '创建失败',
  rollback: '回滚待审',
};

export function eventActionLabel(action: string): string {
  return EVENT_ACTION_LABELS[action] || action;
}

export function filterEvents<T extends RequestEventLike>(events: T[], key: EventFilterKey): T[] {
  if (key === 'all') return events;
  const def = EVENT_FILTERS.find((f) => f.key === key);
  if (!def || def.actions.length === 0) return events;
  return events.filter((e) => def.actions.includes(e.action));
}

/** 分页结果：page 会被夹到 [1, pages]，保持正序 */
export function paginateEvents<T>(items: T[], page: number, pageSize = EVENT_PAGE_SIZE) {
  const size = Math.max(1, Math.floor(pageSize) || EVENT_PAGE_SIZE);
  const pages = Math.max(1, Math.ceil(items.length / size));
  const p = Math.min(Math.max(1, Math.floor(page) || 1), pages);
  return {
    items: items.slice((p - 1) * size, p * size),
    page: p,
    pages,
    total: items.length,
  };
}

/** 是否是「事件功能启用前创建」的旧申请（createdAt 单位：秒） */
export function isLegacyRequest(createdAt: number | null | undefined): boolean {
  if (createdAt == null) return false;
  return Number(createdAt) * 1000 < EVENT_LOG_START_MS;
}
