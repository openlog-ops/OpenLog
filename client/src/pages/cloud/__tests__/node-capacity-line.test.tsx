// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import NodeCapacityLine from '../NodeCapacityLine';
import { capacityParts, NODE_CAPACITY_TITLE } from '../nodeCapacity';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | null = null; let root: Root | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); host?.remove(); root = null; host = null; });

describe('T2 NodeCapacityLine', () => {
  it('总卡/已申请/未申请；未申请 0 中性；缺失 —（待核实）；不一致不显示负数', () => {
    expect(capacityParts({ totalCards: 16, allocatedCards: 12, remainingCards: 4 }))
      .toMatchObject({ totalText: '16', allocText: '12', remainText: '4', mismatch: false, line: '总卡 16 · 已申请 12 · 未申请 4' });
    const zero = capacityParts({ totalCards: 16, allocatedCards: 16, remainingCards: 0 });
    expect(zero.line).toBe('总卡 16 · 已申请 16 · 未申请 0');
    const unknown = capacityParts({ totalCards: null, allocatedCards: 8, remainingCards: null });
    expect(unknown.line).toBe('总卡 —（待核实） · 已申请 8 · 未申请 —（待核实）');
    const mismatch = capacityParts({ totalCards: 16, allocatedCards: 18, remainingCards: -2 });
    expect(mismatch.mismatch).toBe(true);
    expect(mismatch.line).toContain('数据不一致');
    expect(mismatch.line).not.toContain('-2');
  });
  it('渲染带「不代表可立即调度」tooltip；未申请 0 不用绿/红字', async () => {
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
    await act(async () => { root!.render(createElement(NodeCapacityLine, { node: { totalCards: 16, allocatedCards: 16, remainingCards: 0 } })); });
    const el = host.querySelector('[data-testid="node-capacity-line"]') as HTMLElement;
    expect(el.textContent).toBe('总卡 16 · 已申请 16 · 未申请 0');
    expect(el.title).toBe(NODE_CAPACITY_TITLE);
    expect(el.title).toContain('不代表可立即调度');
    expect(el.className).toContain('text-dark-500');
    expect(el.className).not.toContain('text-emerald');
    expect(el.className).not.toContain('text-red');
  });
});
