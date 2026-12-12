/**
 * 广播收件人筛选。
 *
 * 守的是一条安全边界：**告警只发 root**。
 *
 * 为什么值得单独测：过滤写错的两个方向都是事故 ——
 *   · 漏过滤 → 非 root 的浏览器里能通过 DevTools 看到全部告警细节
 *   · 过度过滤 → root 收不到告警，真出事没人知道
 * 而这两种错误在页面上都看不出来（前者看不见，后者就是不弹）。
 */
import { describe, it, expect } from 'vitest';
import { shouldDeliver, isRootOnlyMessage, ROOT_ONLY_MESSAGE_TYPES } from '../ws-broadcast.js';

const open = (role) => ({ readyState: 1, openlogRole: role });

describe('告警类消息只发 root', () => {
  it('识别告警类型', () => {
    for (const t of ['container_log_alert', 'ai_analysis', 'alert', 'capacity_alert']) {
      expect(isRootOnlyMessage(t), t).toBe(true);
    }
  });

  it('监控数据不是告警', () => {
    for (const t of ['monitor', 'log', 'container_patrol', 'job_update']) {
      expect(isRootOnlyMessage(t), t).toBe(false);
    }
  });

  it('root 收得到告警', () => {
    expect(shouldDeliver(open('root'), { type: 'container_log_alert' })).toBe(true);
  });

  it('非 root 收不到告警（admin 也不行）', () => {
    for (const role of ['admin', 'operator', 'viewer', 'applicant', 'custom:team-a']) {
      expect(shouldDeliver(open(role), { type: 'container_log_alert' }), role).toBe(false);
    }
  });

  it('角色未知时 fail closed：不发告警', () => {
    // 连接刚建立、角色还在异步解析时，告警不能先漏出去
    expect(shouldDeliver(open(null), { type: 'ai_analysis' })).toBe(false);
    expect(shouldDeliver({ readyState: 1 }, { type: 'alert' })).toBe(false);
  });
});

describe('监控数据广播给所有人', () => {
  it('任何角色都能收到 monitor/log', () => {
    for (const role of ['root', 'admin', 'operator', 'viewer', 'applicant', null]) {
      expect(shouldDeliver(open(role), { type: 'monitor' }), String(role)).toBe(true);
      expect(shouldDeliver(open(role), { type: 'log' }), String(role)).toBe(true);
    }
  });
});

describe('连接状态', () => {
  it('未就绪的连接不发', () => {
    expect(shouldDeliver({ readyState: 0, openlogRole: 'root' }, { type: 'monitor' })).toBe(false);
    expect(shouldDeliver({ readyState: 3, openlogRole: 'root' }, { type: 'monitor' })).toBe(false);
  });

  it('空值不抛错', () => {
    expect(shouldDeliver(null, { type: 'monitor' })).toBe(false);
    expect(shouldDeliver(open('root'), null)).toBe(true);
    expect(shouldDeliver(open('root'), {})).toBe(true);
  });
});

describe('清单本身', () => {
  it('至少覆盖已知的告警类型', () => {
    expect(ROOT_ONLY_MESSAGE_TYPES.size).toBeGreaterThanOrEqual(4);
  });
});
