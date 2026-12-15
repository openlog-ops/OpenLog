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
  hasSample, latestSampledDay, missingSampleDays, buildTrendSegments, niceMax, type DailyUsageItem,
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

/**
 * recharts 在 jsdom 里 0 尺寸（ResponsiveContainer 拿不到宽高）。
 * 按 dashboard-*-test.tsx 的既有做法用桩：桩把**关键 props** 写到 data-* 上，
 * 供断言 —— 例如 LineChart 的 data（无采样日 value=null）、Line 的 connectNulls。
 */
vi.mock('recharts', async () => {
  const React = await import('react');
  return {
    ResponsiveContainer: ({ children }: any) => React.createElement('div', { 'data-testid': 'rc-container' }, children),
    LineChart: ({ data, children }: any) => React.createElement(
      'div',
      { 'data-testid': 'rc-linechart', 'data-rows': JSON.stringify((data || []).map((r: any) => [r.day, r.value])) },
      children,
    ),
    Line: (props: any) => React.createElement('div', {
      'data-testid': 'rc-line',
      'data-connect-nulls': String(props.connectNulls),
      'data-stroke-width': String(props.strokeWidth),
    }),
    XAxis: (props: any) => React.createElement('div', { 'data-testid': 'rc-xaxis', 'data-key': String(props.dataKey) }),
    YAxis: (props: any) => React.createElement('div', {
      'data-testid': 'rc-yaxis',
      'data-domain': JSON.stringify(props.domain ?? null),
      'data-font-size': String(props.tick?.fontSize ?? ''),
    }),
    Tooltip: (props: any) => React.createElement(
      'div', { 'data-testid': 'rc-tooltip' },
      typeof props.content === 'function'
        ? props.content({ active: true, payload: [{ payload: { day: '2026-12-14', value: 13.8, samples: 88 } }], label: '2026-12-14' })
        : null,
    ),
  };
});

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
      const rows = JSON.parse(el.querySelector('[data-testid="daily-usage-idle"] [data-testid="rc-linechart"]')!.getAttribute('data-rows')!);
      expect(rows.filter(([, v]: any) => v != null)).toHaveLength(1);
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
      expect(el.querySelector('[data-testid="daily-usage-idle"]')).toBeNull();
  });
});

// ── 折线：分段（无采样日断线）────────────────────────────
describe('buildTrendSegments：无采样日断线', () => {
  it('中间断一天 → 分成两段（不是一条斜线连过去）', () => {
    const items = [row('d1', 5, 1, 10), row('d2', 0), row('d3', 5, 2, 20)];
    const segs = buildTrendSegments(items, (d) => d.avgUtilization);
    expect(segs).toHaveLength(2);
    expect(segs[0].map((p) => p.day)).toEqual(['d1']);
    expect(segs[1].map((p) => p.day)).toEqual(['d3']);
    expect(segs[0][0].index).toBe(0);
    expect(segs[1][0].index).toBe(2);   // 仍占原下标 → x 位置不压缩
  });

  it('连续有采样 → 一段；全部无采样 → 0 段', () => {
    const items = [row('d1', 5, 1, 10), row('d2', 5, 2, 20)];
    expect(buildTrendSegments(items, (d) => d.avgUtilization)).toHaveLength(1);
    expect(buildTrendSegments([row('d1', 0), row('d2', 0)], (d) => d.avgUtilization)).toHaveLength(0);
  });

  it('值为 null（有采样但 avgUtilization=null）也断开', () => {
    const items = [row('d1', 5, 1, null), row('d2', 5, 1, 10)];
    const segs = buildTrendSegments(items, (d) => d.avgUtilization);
    expect(segs).toHaveLength(1);
    expect(segs[0][0].day).toBe('d2');
  });
});

describe('niceMax', () => {
  it('向上取到 5 的倍数；0 → 1', () => {
    expect(niceMax([3.2])).toBe(5);
    expect(niceMax([0])).toBe(1);
    expect(niceMax([55])).toBe(60);
  });
});

describe('★DOM：折线图（recharts 桩 / y 轴 / hover / 断线）', () => {
  const GAP_DAYS = [
    row('2026-12-10', 5, 1, 10),
    row('2026-12-11', 5, 2, 20),
    row('2026-12-12', 0),                 // 断点
    row('2026-12-13', 5, 3, 30),
    row('2026-12-14', 5, 4, 40),
  ];

  it('★ 无采样日断线：Line 的 data 里该日是 null + connectNulls=false', async () => {
    apiFetch.mockResolvedValue({ ok: true, items: GAP_DAYS, days: 5 });
    const el = await renderComponent();
    const chart = el.querySelector('[data-testid="daily-usage-idle"]')!;
    const rows = JSON.parse(chart.querySelector('[data-testid="rc-linechart"]')!.getAttribute('data-rows')!);
    expect(rows.find(([d]: any) => d === '2026-12-12')[1]).toBeNull();
    expect(rows.find(([d]: any) => d === '2026-12-11')[1]).toBe(2);
    expect(chart.querySelector('[data-testid="rc-line"]')!.getAttribute('data-connect-nulls')).toBe('false');
  });

  it('★ y 轴：字号 12；利用率 domain [0,100]', async () => {
    const el = await renderComponent();
    const idleY = el.querySelector('[data-testid="daily-usage-idle"] [data-testid="rc-yaxis"]')!;
    expect(idleY.getAttribute('data-font-size')).toBe('12');
    const utilY = el.querySelector('[data-testid="daily-usage-util"] [data-testid="rc-yaxis"]')!;
    expect(utilY.getAttribute('data-domain')).toBe('[0,100]');
    expect(utilY.getAttribute('data-font-size')).toBe('12');
  });

  it('★ hover：Tooltip 渲染日期 · 值 · 样本', async () => {
    const el = await renderComponent();
    const tt = el.querySelector('[data-testid="daily-usage-idle"] [data-testid="rc-tooltip"]')!;
    expect(tt.textContent).toContain('2026-12-14');
    expect(tt.textContent).toContain('13.8');
    expect(tt.textContent).toContain('88');
  });

  it('无采样日的 title 写「该日无采样」', async () => {
    const el = await renderComponent();
    const span = el.querySelector('[data-testid="daily-usage-nosample"]')!;
    expect(span.getAttribute('title')).toContain('无采样');
  });

  it('容器 testid 仍在（daily-usage-idle / daily-usage-util）', async () => {
    const el = await renderComponent();
    expect(el.querySelector('[data-testid="daily-usage-idle"]')).toBeTruthy();
    expect(el.querySelector('[data-testid="daily-usage-util"]')).toBeTruthy();
  });
});

describe('P2-3 残留文案：GPU 设备使用率（非 MFU）', () => {
  it('折线标题与最近一天说明写「GPU 设备使用率 / 设备使用率」，不再写「平均利用率」', async () => {
    const el = await renderComponent();
    const text = el.textContent || '';
    expect(text).toContain('GPU 设备使用率（%）');
    expect(text).toContain('设备使用率');
    expect(text).not.toContain('平均利用率');
    // 说明 duty cycle 不是 MFU
    const titles = [...el.querySelectorAll('[title]')].map((n) => n.getAttribute('title') || '').join('\n');
    expect(titles).toContain('duty cycle');
    expect(titles).toContain('不是 MFU');
  });
});
