// @vitest-environment jsdom
/**
 * 归因页「空转总览」。
 *
 * ## 这一层修的是什么（前一轮我做错了）
 *
 * 上一版合计行对 `idleCards > 0` 的**显示行**求和，于是分母天然全是空转卡 ——
 * 真机上出现「合计 15 张采样卡中 15 张空转（100.0%）」。
 * 而我当时用的测试数据**六行全部 idle > 0**，分母恰好等于空转数，
 * **100% 看起来是对的** —— 典型的「用能过测试的数据验证了错误的统计口径」。
 *
 * 所以本文件的每一组数据都**必须包含非空转行**，且专门留一条对照：
 * 把过滤后的行喂给同一函数，证明它会得出 100%。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import IdleSummaryLine from '../IdleSummaryLine';
import { buildIdleOverview } from '../../utils/idleSummary';

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function render(props: Parameters<typeof IdleSummaryLine>[0]) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root!.render(createElement(IdleSummaryLine, props)); });
  return host;
}

afterEach(() => {
  act(() => { root?.unmount(); });
  host?.remove(); root = null; host = null;
});

/** 复刻线上：10 行，其中 DSW 空转 7、DLC 空转 9、采样合计 60、全配额 76、未归因 8 */
const LIVE_ROWS = [
  { workloadType: 'dlc', sampledCards: 8, idleCards: 8 },   // 全空
  { workloadType: 'dlc', sampledCards: 8, idleCards: 1 },
  { workloadType: 'dlc', sampledCards: 8, idleCards: 0 },
  { workloadType: 'dlc', sampledCards: 6, idleCards: 0 },
  { workloadType: 'dlc', sampledCards: 6, idleCards: 0 },
  { workloadType: 'dsw', sampledCards: 4, idleCards: 4 },   // 全空
  { workloadType: 'dsw', sampledCards: 2, idleCards: 2 },   // 全空
  { workloadType: 'dsw', sampledCards: 1, idleCards: 1 },   // 全空
  { workloadType: 'dsw', sampledCards: 8, idleCards: 0 },
  { workloadType: 'dsw', sampledCards: 9, idleCards: 0 },
];
const LIVE_SUMMARY = { totalCards: 76, idleCards: 24, unattributedCards: 8 };

describe('★分母必须是「全量采样」，不是「显示行」', () => {
  it('★采样合计 = 60（全量），不是 23（只看空转行）', () => {
    const o = buildIdleOverview(LIVE_SUMMARY, LIVE_ROWS);
    expect(o.sampledCards).toBe(60);
    expect(o.attributedIdleCards).toBe(16);   // 8+1+4+2+1
  });

  it('★浪费率 = 26.7%（不是 100%）', () => {
    const el = render({ rows: LIVE_ROWS, summary: LIVE_SUMMARY });
    const text = el.querySelector('[data-testid="idle-overview"]')!.textContent || '';
    expect(text).toContain('60');
    expect(text).toContain('26.7%');
    expect(text).not.toContain('100.0%');   // 上一版真机上出现的假值
  });

  it('★对照一：只喂「有空转的行」→ 分母从 60 缩到 23（口径被扭曲）', () => {
    const filtered = LIVE_ROWS.filter((r) => r.idleCards > 0);
    const bad = buildIdleOverview(null, filtered);
    expect(bad.sampledCards).toBe(23);        // 8+8+4+2+1 —— 不是 60
    expect(bad.attributedIdleCards).toBe(16);
    expect(bad.sampledRatio).toBeCloseTo(16 / 23, 4);   // 69.6%，已明显偏高
    // 全量口径下同一个数据是 16/60
    expect(buildIdleOverview(LIVE_SUMMARY, LIVE_ROWS).sampledRatio).toBeCloseTo(16 / 60, 4);
  });

  it('★对照二：若「有空转的行恰好全是全空行」→ 100%（线上那句的来源）', () => {
    // 复刻真机那一刻：idle>0 的行都是 8/8、4/4、2/2、1/1，于是 15/15 = 100%
    const rows = [
      { workloadType: 'dlc', sampledCards: 8, idleCards: 8 },
      { workloadType: 'dsw', sampledCards: 4, idleCards: 4 },
      { workloadType: 'dsw', sampledCards: 2, idleCards: 2 },
      { workloadType: 'dsw', sampledCards: 1, idleCards: 1 },
      { workloadType: 'dlc', sampledCards: 8, idleCards: 0 },   // ← 非空转行，被上一版丢掉
    ];
    const filtered = rows.filter((r) => r.idleCards > 0);
    expect(buildIdleOverview(null, filtered).sampledRatio).toBe(1);        // 100% 假值
    // 传全量后：15/23
    expect(buildIdleOverview({ idleCards: 15 }, rows).sampledCards).toBe(23);
    expect(buildIdleOverview({ idleCards: 15 }, rows).sampledRatio).toBeCloseTo(15 / 23, 4);
  });
});

describe('★等式：空转 = DSW 可停 + DLC 不可自动停 + 未归因', () => {
  it('24 = 7 + 9 + 8，且自洽（gap = 0）', () => {
    const el = render({ rows: LIVE_ROWS, summary: LIVE_SUMMARY });
    expect(el.querySelector('[data-testid="idle-total"]')!.textContent).toBe('24');
    expect(el.querySelector('[data-testid="idle-dsw"]')!.textContent).toBe('7');
    expect(el.querySelector('[data-testid="idle-dlc"]')!.textContent).toBe('9');
    expect(el.querySelector('[data-testid="idle-unattributed"]')!.textContent).toBe('8');
    expect(buildIdleOverview(LIVE_SUMMARY, LIVE_ROWS).equationGap).toBe(0);
  });

  it('★数据不自洽时显式提示（不静默显示一个错的等式）', () => {
    const el = render({
      rows: LIVE_ROWS,
      summary: { totalCards: 76, idleCards: 30, unattributedCards: 8 },   // 30 ≠ 7+9+8
    });
    const text = el.querySelector('[data-testid="idle-overview"]')!.textContent || '';
    expect(text).toContain('等式差');
    expect(text).toContain('数据不自洽');
  });

  it('summary 缺 unattributedCards 时按「全配额空转 − 已归因」推算', () => {
    const o = buildIdleOverview({ totalCards: 76, idleCards: 24 }, LIVE_ROWS);
    expect(o.unattributedCards).toBe(8);   // 24 − 16
    expect(o.equationGap).toBe(0);
  });
});

describe('其它口径', () => {
  it('全配额口径同时显示（76 张卡里 24 张空转）', () => {
    const el = render({ rows: LIVE_ROWS, summary: LIVE_SUMMARY });
    const text = el.textContent || '';
    expect(text).toContain('全配额');
    expect(text).toContain('76');
    expect(text).toContain('31.6%');   // 24/76
  });

  it('全空转行计数：4 行（8/8、4/4、2/2、1/1）', () => {
    expect(buildIdleOverview(LIVE_SUMMARY, LIVE_ROWS).fullIdleRows).toBe(4);
  });

  it('完全没有空转时不渲染', () => {
    const el = render({ rows: [{ workloadType: 'dlc', sampledCards: 8, idleCards: 0 }] });
    expect(el.querySelector('[data-testid="idle-overview"]')).toBeNull();
  });

  it('采样为 0 时浪费率显示「—」而不是 0%（0 会被读成"没有浪费"）', () => {
    expect(buildIdleOverview(null, [{ workloadType: 'dlc', sampledCards: 0, idleCards: 0 }]).sampledRatio).toBeNull();
  });
});
