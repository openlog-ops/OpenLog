// @vitest-environment jsdom
/**
 * 合计行：管理员决定「要不要关实例」时看的就是这几个数。
 *
 * 三条验收口径钉在这里：
 *   ① 表头能读出「这是卡数」—— 见页面里的「空转卡/采样卡」（本文件不重复断言表头）
 *   ② 合计给出「一共浪费几张卡」，且 **DLC 与 DSW 分开**（处置方式不同）
 *   ③ **合计 = 各行之和**（这条是数据可信的全部基础）
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import IdleSummaryLine from '../IdleSummaryLine';
import { summarizeIdle } from '../../utils/idleSummary';

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function render(rows: Parameters<typeof IdleSummaryLine>[0]['rows']) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root!.render(createElement(IdleSummaryLine, { rows })); });
  return host;
}

afterEach(() => {
  act(() => { root?.unmount(); });
  host?.remove(); root = null; host = null;
});

/** 管理员截图里那六行（采样卡/空转卡 / 类型） */
const ADMIN_ROWS = [
  { workloadType: 'dlc', sampledCards: 8, idleCards: 8, avgUtilization: 0 },
  { workloadType: 'dlc', sampledCards: 8, idleCards: 6, avgUtilization: 2.6 },
  { workloadType: 'dlc', sampledCards: 8, idleCards: 5, avgUtilization: 7.7 },
  { workloadType: 'dsw', sampledCards: 4, idleCards: 4, avgUtilization: 0 },
  { workloadType: 'dsw', sampledCards: 2, idleCards: 2, avgUtilization: 0 },
  { workloadType: 'dsw', sampledCards: 1, idleCards: 1, avgUtilization: 0 },
];

describe('★合计行：读出「一共浪费几张卡、哪些能停」', () => {
  it('★合计 = 各行之和（31 采样 / 26 空转 / 83.9%）', () => {
    const el = render(ADMIN_ROWS);
    const summary = el.querySelector('[data-testid="idle-summary"]')!;
    expect(summary).toBeTruthy();
    // 与逐行手算对齐：sampled 8+8+8+4+2+1 = 31；idle 8+6+5+4+2+1 = 26
    expect(el.querySelector('[data-testid="idle-total"]')!.textContent).toBe('26');
    expect(summary.textContent).toContain('31 张采样卡中');
    expect(summary.textContent).toContain('83.9%');
  });

  it('★DLC 与 DSW 分开：DSW 可停 7 张、DLC 19 张', () => {
    const el = render(ADMIN_ROWS);
    expect(el.querySelector('[data-testid="idle-dsw"]')!.textContent).toBe('7');   // 4+2+1
    expect(el.querySelector('[data-testid="idle-dlc"]')!.textContent).toBe('19');  // 8+6+5
    expect(el.textContent).toContain('不可自动停');
  });

  it('★全空转行有计数（六行里四行是全空：8/8、4/4、2/2、1/1）', () => {
    const el = render(ADMIN_ROWS);
    expect(el.querySelector('[data-testid="idle-full"]')!.textContent).toBe('4');
  });

  it('合计恒等于各行之和（随机用例，防手算特例）', () => {
    for (let t = 0; t < 20; t += 1) {
      const rows = Array.from({ length: 1 + (t % 5) }, (_, i) => ({
        workloadType: i % 2 ? 'dsw' : 'dlc',
        sampledCards: 1 + ((t + i) % 8),
        idleCards: (t + i) % 4,
      }));
      const s = summarizeIdle(rows);
      const sumSampled = rows.reduce((a, r) => a + r.sampledCards, 0);
      const sumIdle = rows.reduce((a, r) => a + r.idleCards, 0);
      const sumDsw = rows.filter((r) => r.workloadType === 'dsw').reduce((a, r) => a + r.idleCards, 0);
      const sumDlc = rows.filter((r) => r.workloadType !== 'dsw').reduce((a, r) => a + r.idleCards, 0);
      expect(s.sampledCards).toBe(sumSampled);
      expect(s.idleCards).toBe(sumIdle);
      expect(s.dswIdle).toBe(sumDsw);
      expect(s.dlcIdle).toBe(sumDlc);
      expect(s.dswIdle + s.dlcIdle).toBe(s.idleCards);
    }
  });

  it('没有空转时不渲染这一行（不占位、不显示 0）', () => {
    const el = render([{ workloadType: 'dlc', sampledCards: 8, idleCards: 0 }]);
    expect(el.querySelector('[data-testid="idle-summary"]')).toBeNull();
  });

  it('采样卡为 0 时浪费率显示「—」而不是 0%（0 会被读成"没有浪费"）', () => {
    const s = summarizeIdle([{ workloadType: 'dlc', sampledCards: 0, idleCards: 0 }]);
    expect(s.ratio).toBeNull();
  });
});
