// @vitest-environment jsdom
/**
 * 「每日使用趋势」：**无采样日不能画成 0 卡空转**。
 *
 * 缺陷（d24 实测）：`samples: 0` 的日子也被 `Math.max(2, …)` 画出了 2% 高的红/蓝柱，
 * 读者看到的是「前 6 天都是 0 卡空转」——而实际是那几天**还没有采集器**。
 * 同族：归因页的「100% 假值」、`unattributedCards` 当「未归因空转」。
 * **没有数据 ≠ 数据是 0。**
 */
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  hasSample, latestSampledDay, missingSampleDays, type DailyUsageItem,
} from '../../../utils/dailyUsage';

// ── 纯函数 ────────────────────────────────────────────────
const row = (day: string, samples: number, idleCards = 0, avgUtilization: number | null = null): DailyUsageItem =>
  ({ day, samples, idleCards, avgUtilization, seriesCount: samples > 0 ? 88 : 0 });

describe('显示口径的纯函数', () => {
  it('hasSample：samples > 0 才算有数据', () => {
    expect(hasSample(row('2026-12-14', 88))).toBe(true);
    expect(hasSample(row('2026-12-13', 0))).toBe(false);
    expect(hasSample(null)).toBe(false);
  });

  it('★latestSampledDay：跳过无采样日，取最后一个有采样的', () => {
    const items = [row('2026-12-12', 0), row('2026-12-13', 0), row('2026-12-14', 88, 13.8, 53.66)];
    expect(latestSampledDay(items)?.day).toBe('2026-12-14');
  });

  it('★全部无采样 → null（页面显示「尚无采集数据」）', () => {
    expect(latestSampledDay([row('2026-12-12', 0), row('2026-12-13', 0)])).toBeNull();
  });

  it('missingSampleDays：数出无采样的天数', () => {
    const items = [row('d1', 0), row('d2', 0), row('d3', 5), row('d4', 0)];
    expect(missingSampleDays(items)).toBe(3);
  });
});

// ── DOM ───────────────────────────────────────────────────
const SEVEN_DAYS = [
  row('2026-12-08', 0), row('2026-12-09', 0), row('2026-12-10', 0),
  row('2026-12-11', 0), row('2026-12-12', 0), row('2026-12-13', 0),
  row('2026-12-14', 88, 13.8, 53.66),
];

const apiFetch = vi.fn();
vi.mock('../../../api/client', () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function renderComponent() {
  const { default: DailyUsageTrend } = await import('../DailyUsageTrend');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(DailyUsageTrend)); });
  await act(async () => { await Promise.resolve(); });
  return host;
}

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockResolvedValue({ ok: true, items: SEVEN_DAYS, days: 7, timezone: 'Asia/Shanghai' });
});
afterEach(() => {
  act(() => { root?.unmount(); });
  host?.remove(); root = null; host = null;
});

describe('★DOM：无采样日不画成 0 卡空转', () => {
  it('6 个无采样日渲染为「无采样」标记，而不是红柱', async () => {
    const el = await renderComponent();
    expect(el.querySelectorAll('[data-testid="daily-usage-nosample"]')).toHaveLength(6);
    expect(el.querySelectorAll('[data-testid="daily-usage-bar-idle-sampled"]')).toHaveLength(1);
    // hover 文案说明原因
    const first = el.querySelector('[data-testid="daily-usage-nosample"]')!;
    expect(first.getAttribute('title')).toContain('无采样');
  });

  it('★「最近一天」指向有采样的那天（12-14），不是无采样的最后一条', async () => {
    const el = await renderComponent();
    const latest = el.querySelector('[data-testid="daily-usage-latest"]')!.textContent || '';
    expect(latest).toContain('2026-12-14');
    expect(latest).toContain('13.8');
    expect(latest).toContain('53.66');
  });

  it('★文案说明「近 7 天中有 6 天无采样」', async () => {
    const el = await renderComponent();
    const missing = el.querySelector('[data-testid="daily-usage-missing"]')!.textContent || '';
    expect(missing).toContain('近 7 天中有');
    expect(missing).toContain('6');
    expect(missing).toContain('无采样');
  });

  it('全部无采样 → 显示「尚无采集数据」，且不画任何柱', async () => {
    apiFetch.mockResolvedValue({ ok: true, items: [row('2026-12-13', 0), row('2026-12-14', 0)], days: 2 });
    const el = await renderComponent();
    expect(el.textContent).toContain('尚无采集数据');
    expect(el.querySelectorAll('[data-testid="daily-usage-bar-idle-sampled"]')).toHaveLength(0);
  });
});
