// @vitest-environment jsdom
/** 方案 A：实时利用率 live-only 节点合并表（单表/折叠摘要/权限/ECS/空值/长名/slot/state 保留）。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const apiFetchMock = vi.fn();
const roleState = vi.hoisted(() => ({ canOperate: true }));
vi.mock('../../../api/client', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, apiFetch: (...a: unknown[]) => apiFetchMock(...a) };
});
vi.mock('../../../hooks/useRole', () => ({ useRole: () => ({ can: (p: string) => p === 'cloud.operate' ? roleState.canOperate : true, user: { role: 'root' }, loading: false }) }));
vi.mock('../AllocationPlan', () => ({ default: () => null }));
vi.mock('../InstanceDrawer', () => ({ default: () => null }));
vi.mock('../JobDrawer', () => ({ default: () => null }));

const QUOTAS = [
  { id: 'q-a', name: 'demo-quota', gpuType: 'GP7V', gpuMemory: 96, cards: 96, isDefault: true, resourceGroupIds: ['rg-a'], resourceType: 'Lingjun' },
  { id: 'q-ecs', name: 'Inference-L20', gpuType: 'GU8IS', gpuSpec: 'L20', gpuMemory: 48, cards: 8, isDefault: false, resourceGroupIds: ['rg-ecs'], resourceType: 'ECS' },
];
const NODES = [
  { nodeId: 'node-demo-long-node-name-aaaa', avgUtilization: 58.6, sampledCards: 10, zeroUtilCards: 1, totalCards: 16, allocatedCards: 9, remainingCards: 7 },
  { nodeId: 'node-demo-node-b', avgUtilization: null, sampledCards: 0, zeroUtilCards: 0, totalCards: 16, allocatedCards: 16, remainingCards: 0 },
  { nodeId: 'node-demo-node-c', avgUtilization: 99.3, sampledCards: 16, zeroUtilCards: 0, totalCards: 16, allocatedCards: 16, remainingCards: 0 },
];
let liveNodes: typeof NODES = NODES;
let stateFixture: any = { available: false };
let root: Root | null = null;
let host: HTMLDivElement | null = null;

function mockApi() {
  apiFetchMock.mockImplementation(async (url: string) => {
    const u = String(url);
    if (u.startsWith('/api/cloud/aliyun/quotas')) return { ok: true, quotas: QUOTAS };
    if (u.startsWith('/api/cloud/aliyun/state')) return stateFixture;
    if (u.startsWith('/api/cloud/aliyun/live')) return {
      ok: true, nodes: liveNodes,
      summary: { sampledCards: liveNodes.reduce((s, n) => s + n.sampledCards, 0), zeroUtilCards: liveNodes.reduce((s, n) => s + n.zeroUtilCards, 0) },
      waste: { zeroUtilCards: liveNodes.reduce((s, n) => s + n.zeroUtilCards, 0), effectiveIdleCards: 21.1 },
      totalCards: liveNodes.reduce((s, n) => s + (n.totalCards || 0), 0),
      allocatedCards: liveNodes.reduce((s, n) => s + (n.allocatedCards || 0), 0),
    };
    if (u.startsWith('/api/cloud/aliyun/attribution')) return { ok: true, summary: {}, byWorkload: [], byUser: [] };
    if (u.startsWith('/api/cloud/aliyun/policy')) return { policy: null };
    if (u.startsWith('/api/cloud/aliyun/usage-daily')) return { ok: true, days: 7, items: [] };
    if (u.startsWith('/api/cloud/aliyun/reports')) return { ok: true, items: [], total: 0 };
    if (u.startsWith('/api/cloud/aliyun/schedule/plan')) return { ok: true, plans: [], recommended: null, summary: {}, warnings: [] };
    if (u.startsWith('/api/cloud/aliyun/culler-status')) return { ok: true, total: 0, configured: 0, unconfigured: 0, unconfiguredCards: 0, items: [] };
    if (u.startsWith('/api/cloud/aliyun/forecast')) return { ok: true, headroom: {}, users: [], tasks: [], explanation: {} };
    return {};
  });
}
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }); };
async function renderPage() {
  const { default: CloudPage } = await import('../../Cloud');
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root!.render(createElement(CloudPage)); }); await flush();
  return host;
}
const buttonsByText = (el: Element, text: string) => [...el.querySelectorAll('button')].filter((b) => (b.textContent || '').trim() === text);
const click = async (el: Element) => { await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); await flush(); };

beforeEach(() => {
  localStorage.clear(); window.history.replaceState({}, '', '/cloud'); window.innerWidth = 1200;
  roleState.canOperate = true; liveNodes = NODES; stateFixture = { available: false }; apiFetchMock.mockReset(); mockApi();
});
afterEach(() => { if (root) act(() => root!.unmount()); host?.remove(); root = null; host = null; vi.restoreAllMocks(); });

describe('实时利用率 · live-only 节点合并 A', () => {
  it('live-only：只有一张节点表；KPI/来源/node-op-note-live 保留；7 列/空值/阈值/长名 title/操作安全', async () => {
    const el = await renderPage();
    const liveSection = [...el.querySelectorAll('section')].find((s) => s.querySelector('h2')?.textContent?.trim() === '实时利用率')!;
    expect(liveSection).toBeTruthy();
    expect(el.querySelectorAll('[data-testid="live-nodes-slot"]')).toHaveLength(1);
    expect(liveSection.querySelector('[data-testid="live-nodes-slot"]')).toBeTruthy();
    expect(el.querySelectorAll('[data-testid="live-node-source"]')).toHaveLength(1);
    expect(el.textContent).toContain('未申请 ≠ 可调度空闲');
    const headers = [...liveSection.querySelectorAll('thead th')].map((th) => (th.textContent || '').trim());
    expect(headers.slice(0, 7)).toEqual(['节点', '总卡', '已申请', '未申请', 'GPU 设备使用率均值', '0% 利用率卡', '调度管控']);
    expect([...el.querySelectorAll('table')].filter((t) => t.textContent?.includes('GPU 设备使用率均值'))).toHaveLength(1);
    const rows = [...liveSection.querySelectorAll('tbody tr')];
    const row1 = rows.find((tr) => tr.textContent?.includes('long-node-name-aaaa'))!;
    const cells1 = [...row1.querySelectorAll('td')].map((td) => (td.textContent || '').trim());
    expect(cells1.slice(1, 7)).toEqual(['16', '9', '7', '58.6%', '1', '停调度恢复清空']);
    expect(row1.querySelector('td')?.getAttribute('title')).toBe('node-demo-long-node-name-aaaa');
    const row2 = rows.find((tr) => tr.textContent?.includes('node-b'))!;
    const cells2 = [...row2.querySelectorAll('td')].map((td) => (td.textContent || '').trim());
    expect(cells2[4]).toContain('—（暂无采样）');
    expect(cells2[5]).toBe('—');
    expect(cells2[4]).not.toContain('0.0%');
    const row3 = rows.find((tr) => tr.textContent?.includes('node-c'))!;
    expect(row3.textContent).toContain('99.3%');
    // 操作：清空危险色、按钮点击区 ≥28px、权限可操作
    const opButtons = [...liveSection.querySelectorAll('tbody button')];
    expect(opButtons.map((b) => b.textContent?.trim())).toEqual(['停调度', '恢复', '清空', '停调度', '恢复', '清空', '停调度', '恢复', '清空']);
    for (const b of opButtons) expect(b.className).toContain('min-h-[28px]');
    const drains = buttonsByText(liveSection, '清空');
    for (const b of drains) expect(b.className).toContain('text-red-300');
  });

  it('折叠/展开：桌面默认展开；收起保留摘要且不渲染表；再展开恢复；操作不在折叠按钮内', async () => {
    const el = await renderPage();
    expect(el.querySelector('[data-testid="live-nodes-table-wrap"]')).toBeTruthy();
    expect(el.querySelector('[data-testid="live-nodes-summary"]')).toBeNull();
    const toggle = el.querySelector('[data-testid="live-nodes-toggle"]')!;
    await click(toggle);
    expect(el.querySelector('[data-testid="live-nodes-table-wrap"]')).toBeNull();
    const summary = el.querySelector('[data-testid="live-nodes-summary"]')?.textContent || '';
    expect(summary).toContain('节点 3 台'); expect(summary).toContain('总卡 48'); expect(summary).toContain('已申请 41'); expect(summary).toContain('未申请 7'); expect(summary).toContain('0% 卡 1/26');
    expect(buttonsByText(el, '停调度')).toHaveLength(0);
    await click(toggle);
    expect(el.querySelector('[data-testid="live-nodes-table-wrap"]')).toBeTruthy();
    expect(buttonsByText(el, '停调度')).toHaveLength(3);
  });

  it('移动端（innerWidth<900）默认折叠；展开后表内滚动容器/首列 sticky 类存在', async () => {
    window.innerWidth = 390;
    const el = await renderPage();
    expect(el.querySelector('[data-testid="live-nodes-summary"]')).toBeTruthy();
    expect(el.querySelector('[data-testid="live-nodes-table-wrap"]')).toBeNull();
    await click(el.querySelector('[data-testid="live-nodes-toggle"]')!);
    const wrap = el.querySelector('[data-testid="live-nodes-table-wrap"]')!;
    expect(wrap.className).toContain('overflow-x-auto');
    expect(wrap.querySelector('table')?.className).toContain('min-w-[860px]');
    expect(wrap.querySelector('thead th')?.className).toContain('sticky');
  });

  it('权限：无 cloud.operate 显示需要运维权限且无操作按钮', async () => {
    roleState.canOperate = false;
    const el = await renderPage();
    expect(el.textContent).toContain('需要运维权限');
    expect(buttonsByText(el, '停调度')).toHaveLength(0);
    expect(buttonsByText(el, '清空')).toHaveLength(0);
  });

  it('ECS：显示该节点类型不支持 + node-op-blocked，不显示可点操作按钮', async () => {
    window.history.replaceState({}, '', '/cloud?quota=q-ecs');
    const el = await renderPage();
    expect(el.textContent).toContain('该节点类型不支持');
    expect(el.querySelector('[data-testid="node-op-blocked"]')).toBeTruthy();
    expect(buttonsByText(el, '停调度')).toHaveLength(0);
    expect(el.querySelector('[data-testid="node-op-note-live"]')?.textContent).toContain('当前配额为 ECS 资源');
  });

  it('空节点/加载兜底：live.nodes=[] 时仍保留 live-nodes-slot 占位与暂无节点数据，不重复表', async () => {
    liveNodes = [];
    const el = await renderPage();
    expect(el.querySelectorAll('[data-testid="live-nodes-slot"]')).toHaveLength(1);
    expect(el.querySelector('[data-testid="live-nodes-slot"]')?.textContent).toContain('暂无节点数据');
    expect(el.querySelector('[data-testid="live-nodes-table-wrap"]')).toBeNull();
  });

  it('导入 state：state 表原字段原样保留（卡型/GPU用量/空闲/CPU/内存/任务），不叠 live 合并表；live-node-source 仍保留', async () => {
    stateFixture = { available: true, at: '2026-12-23T10:00:00Z', quotas: [], nodes: [
      { node: 'node-demo-state-node', gpuType: 'GPU-TEST', gpuUsed: 9, gpuTotal: 16, gpuAvailable: 16, cpuUsed: 88, cpuTotal: 192, memUsedGiB: 700, memTotalGiB: 1024, tasks: 2 },
    ], instances: [] };
    const el = await renderPage();
    expect(el.querySelector('[data-testid="node-op-note-console"]')).toBeTruthy();
    expect(el.textContent).toContain('GPU-TEST');
    expect(el.textContent).toContain('88/192');
    expect(el.textContent).toContain('700 GiB/1.00 TiB');
    expect(el.querySelector('[data-testid="live-nodes-table-wrap"]')).toBeNull();
    expect(el.querySelector('[data-testid="live-node-source"]')).toBeTruthy();
    // state 模式恢复既有顶部 live 实时节点条：逐节点利用率/采样/0%卡/容量线可见，且不混入 state 表
    const bars = el.querySelector('[data-testid="live-state-node-bars"]');
    expect(bars).toBeTruthy();
    expect(bars!.textContent).toContain('GPU 利用率');
    expect(bars!.textContent).toContain('采样');
    expect(bars!.textContent).toContain('GPU 利用率为 0%');
    expect(bars!.querySelector('[data-testid="node-capacity-line"]')).toBeTruthy();
    // state 表保留在页下方；不应出现 live-only 合并表（live-nodes-slot）
    expect(el.querySelector('[data-testid="live-nodes-slot"]')).toBeNull();
    expect(el.querySelector('[data-testid="node-op-note-console"]')).toBeTruthy();
    // state 模式已加载 live 时不保留空的 320px min-height；按钮同样 ≥28px
    expect(el.querySelector('[data-testid="live-slot"]')?.className || '').not.toContain('min-h-[320px]');
    for (const b of [...el.querySelectorAll('button')].filter((x) => ['停调度', '恢复', '清空'].includes((x.textContent || '').trim()))) {
      expect(b.className).toContain('min-h-[28px]');
    }
  });

  it('折叠摘要：已申请>总卡时显示 —（数据不一致），不 clamp 成 0', async () => {
    liveNodes = [{ nodeId: 'node-demo-node-mismatch', avgUtilization: null, sampledCards: 0, zeroUtilCards: 0, totalCards: 8, allocatedCards: 10, remainingCards: 0 }];
    const el = await renderPage();
    const row = [...el.querySelectorAll('tbody tr')].find((tr) => tr.textContent?.includes('node-mismatch'))!;
    expect(row.textContent).toContain('—（数据不一致）');
    await click(el.querySelector('[data-testid="live-nodes-toggle"]')!);
    const summary = el.querySelector('[data-testid="live-nodes-summary"]')?.textContent || '';
    expect(summary).toContain('未申请 —（数据不一致）');
    expect(summary).not.toContain('未申请 0');
  });
});
