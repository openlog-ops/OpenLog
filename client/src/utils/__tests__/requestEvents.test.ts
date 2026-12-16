/**
 * D/F：审批事件时间线工具（筛选分组 / 分页 / 动作中文名 / 旧数据边界）。
 */
import { describe, it, expect } from 'vitest';
import {
  EVENT_FILTERS, EVENT_PAGE_SIZE, eventActionLabel, filterEvents, paginateEvents, isLegacyRequest,
} from '../requestEvents';
import type { RequestEventLike } from '../requestEvents';

const ev = (id: number, action: string): RequestEventLike => ({ id: String(id), action });
const ALL = ['submit', 'approve', 'reject', 'expire', 'withdraw', 'create_ok', 'create_fail', 'rollback'];
const events = ALL.map((a, i) => ev(i + 1, a));

describe('★ D 事件筛选分组', () => {
  it('五组：全部 / 提交 / 审批 / 执行 / 撤回与过期', () => {
    expect(EVENT_FILTERS.map((f) => f.key)).toEqual(['all', 'submit', 'review', 'exec', 'close']);
    expect(filterEvents(events, 'all')).toHaveLength(8);
    expect(filterEvents(events, 'submit').map((e) => e.action)).toEqual(['submit']);
    expect(filterEvents(events, 'review').map((e) => e.action)).toEqual(['approve', 'reject']);
    expect(filterEvents(events, 'exec').map((e) => e.action)).toEqual(['create_ok', 'create_fail', 'rollback']);
    expect(filterEvents(events, 'close').map((e) => e.action)).toEqual(['expire', 'withdraw']);
  });
});

describe('★ D 分页', () => {
  it('默认 20/页：45 条 → 3 页，第 3 页 5 条，顺序不变', () => {
    expect(EVENT_PAGE_SIZE).toBe(20);
    const items = Array.from({ length: 45 }, (_, i) => i + 1);
    const p1 = paginateEvents(items, 1);
    expect(p1.pages).toBe(3);
    expect(p1.items).toHaveLength(20);
    expect(p1.items[0]).toBe(1);
    const p3 = paginateEvents(items, 3);
    expect(p3.page).toBe(3);
    expect(p3.items).toEqual([41, 42, 43, 44, 45]);
  });
  it('页码越界被夹到 [1, pages]；空数组 pages=1', () => {
    expect(paginateEvents([1, 2, 3], 99).page).toBe(1);
    expect(paginateEvents([1, 2, 3], 0).page).toBe(1);
    const empty = paginateEvents([], 5);
    expect(empty).toEqual({ items: [], page: 1, pages: 1, total: 0 });
  });
});

describe('★ 动作中文名', () => {
  it('8 种动作都有中文；未知回退原值', () => {
    expect(eventActionLabel('submit')).toBe('提交申请');
    expect(eventActionLabel('approve')).toBe('审批通过');
    expect(eventActionLabel('reject')).toBe('审批驳回');
    expect(eventActionLabel('expire')).toBe('审批过期');
    expect(eventActionLabel('withdraw')).toBe('申请人撤回');
    expect(eventActionLabel('create_ok')).toBe('创建成功');
    expect(eventActionLabel('create_fail')).toBe('创建失败');
    expect(eventActionLabel('rollback')).toBe('回滚待审');
    expect(eventActionLabel('unknown_x')).toBe('unknown_x');
  });
});

describe('★ F 旧数据边界（createdAt < 2026-12-16 00:00 +08:00）', () => {
  it('启用前 → 旧数据；启用后 → 新数据；null/undefined → false', () => {
    const startSec = Math.floor(Date.parse('2026-12-16T00:00:00+08:00') / 1000);
    expect(isLegacyRequest(startSec - 1)).toBe(true);
    expect(isLegacyRequest(startSec)).toBe(false);
    expect(isLegacyRequest(startSec + 86400)).toBe(false);
    expect(isLegacyRequest(null)).toBe(false);
    expect(isLegacyRequest(undefined)).toBe(false);
  });
});
