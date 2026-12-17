// @vitest-environment jsdom
/**
 * 云服务页 · 多配额（第 1 步）。
 *
 * 覆盖：
 *   1 选择器渲染 3 个选项（型号/显存/卡数）；默认 isDefault
 *   2 URL ?quota= / localStorage 恢复
 *   3 切换 → 发出带 quotaId 的 live + attribution 请求；清空旧数据；URL/localStorage 更新
 *   4 400 QUOTA_NOT_ALLOWED → amber 提示可见，选择器不回退
 *   5 非默认配额：不调 usage-daily、趋势/日报显示「尚未接入」空态、不画空图
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const apiFetchMock = vi.fn();
vi.mock('../../../api/client', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, apiFetch: (...a: unknown[]) => apiFetchMock(...a) };
});
vi.mock('../../../hooks/useRole', () => ({ useRole: () => ({ can: () => true }) }));
vi.mock('../AllocationPlan', () => ({ default: () => null }));
vi.mock('../InstanceDrawer', () => ({ default: () => null }));
vi.mock('../JobDrawer', () => ({ default: () => null }));

const QUOTAS = [
  { id: 'q-a', name: 'ai_pai_quota', gpuType: 'GP7V', gpuMemory: 96, cards: 96, isDefault: true, resourceGroupIds: ['lingj1yz91qieqpm'], resourceType: 'Lingjun' },
  { id: 'q-b', name: 'Experiment', gpuType: 'GU7E', gpuSpec: 'A100-80G', gpuMemory: 80, cards: 8, isDefault: false, resourceGroupIds: ['lingjnh2q6hk87aj'], resourceType: 'Lingjun' },
  { id: 'q-c', name: 'Inference-L20', gpuType: 'GU8IS', gpuMemory: 48, cards: 8, isDefault: false, resourceGroupIds: ['rg12uef4a93g864c'], resourceType: 'ECS' },
];

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function urls(): string[] { return apiFetchMock.mock.calls.map((c) => String(c[0])); }
function hasUrl(re: RegExp): boolean { return urls().some((u) => re.test(u)); }

async function renderPage() {
  const { default: CloudPage } = await import('../../Cloud');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(CloudPage)); });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
  return host;
}

function setSelect(el: HTMLDivElement, value: string) {
  const sel = el.querySelector('[data-testid="quota-selector"]') as HTMLSelectElement;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!;
  setter.call(sel, value);
  sel.dispatchEvent(new Event('change', { bubbles: true }));
}

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState({}, '', '/cloud');
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation(async (url: string) => {
    const u = String(url);
    if (u.startsWith('/api/cloud/aliyun/quotas')) return { ok: true, quotas: QUOTAS };
    if (u.startsWith('/api/cloud/aliyun/state')) return { available: false };
    if (u.startsWith('/api/cloud/aliyun/live')) {
      return { ok: true, nodes: [], cards: [], summary: {}, waste: { zeroUtilCards: 999, effectiveIdleCards: 0 }, window: {} };
    }
    if (u.startsWith('/api/cloud/aliyun/attribution')) return { ok: true, summary: {}, byWorkload: [], byUser: [] };
    if (u.startsWith('/api/cloud/aliyun/policy')) return { policy: null };
    if (u.startsWith('/api/cloud/aliyun/usage-daily')) return { ok: true, days: 7, items: [] };
    if (u.startsWith('/api/cloud/aliyun/reports')) return { ok: true, items: [], total: 0 };
    if (u.startsWith('/api/cloud/aliyun/schedule/plan')) return { ok: true, plans: [], recommended: [], summary: {}, warnings: [] };
    if (u.startsWith('/api/cloud/aliyun/culler-status')) return { ok: true, total: 0, configured: 0, unconfigured: 0, unconfiguredCards: 0, items: [] };
    if (u.startsWith('/api/cloud/aliyun/forecast')) return { ok: true, headroom: {}, users: [], tasks: [], explanation: {} };
    return {};
  });
});
afterEach(() => {
  act(() => { root?.unmount(); });
  host?.remove(); root = null; host = null;
});

describe('配额选择器', () => {
  it('渲染 3 个选项（含型号/显存/卡数）；默认选 isDefault', async () => {
    const el = await renderPage();
    const opts = [...el.querySelectorAll('[data-testid="quota-selector"] option')].map((o) => o.textContent || '');
    expect(opts).toHaveLength(3);
    expect(opts[0]).toContain('GP7V');
    expect(opts[0]).toContain('96G');
    expect(opts[0]).toContain('96卡');
    expect(opts[1]).toContain('A100-80G');   // gpuSpec 优先于代号 GU7E
    expect(opts[1]).not.toContain('GU7E');
    expect(opts[1]).toContain('80G');
    expect((el.querySelector('[data-testid="quota-selector"]') as HTMLSelectElement).value).toBe('q-a');
  });

  it('URL ?quota= 恢复', async () => {
    window.history.replaceState({}, '', '/cloud?quota=q-b');
    const el = await renderPage();
    expect((el.querySelector('[data-testid="quota-selector"]') as HTMLSelectElement).value).toBe('q-b');
    expect(hasUrl(/api\/cloud\/aliyun\/live\?.*quotaId=q-b/)).toBe(true);
  });

  it('localStorage 恢复（URL 无 quota）', async () => {
    localStorage.setItem('openlog.cloud.quota', 'q-c');
    const el = await renderPage();
    expect((el.querySelector('[data-testid="quota-selector"]') as HTMLSelectElement).value).toBe('q-c');
  });
});

describe('切换配额', () => {
  it('★ 切换 → live + attribution 都带 quotaId；清空旧 live（999 消失）；URL/localStorage 更新', async () => {
    const el = await renderPage();
    // 初始默认 q-a，live 的 999 显示出来了
    expect(el.textContent).toContain('999');
    // 打开归因 tab（配额切换时归因会跟着重新拉）
    const attribBtn = [...el.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '归因')!;
    await act(async () => { attribBtn.click(); });

    // 切到 q-b，让新的 live 挂起（看「清空旧数据」）
    let resolveLive: (v: unknown) => void = () => {};
    const pending = new Promise((r) => { resolveLive = r; });
    apiFetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.includes('quotaId=q-b') && u.startsWith('/api/cloud/aliyun/live')) return pending;
      if (u.startsWith('/api/cloud/aliyun/live')) return { ok: true, nodes: [], cards: [], summary: {}, waste: { zeroUtilCards: 999 }, window: {} };
      if (u.startsWith('/api/cloud/aliyun/attribution')) return { ok: true, summary: {}, byWorkload: [], byUser: [] };
      if (u.startsWith('/api/cloud/aliyun/quotas')) return { ok: true, quotas: QUOTAS };
      return {};
    });
    await act(async () => { setSelect(el, 'q-b'); });
    await act(async () => { await Promise.resolve(); });

    // 旧数据清掉了（切换瞬间不能再显示 GP7V 的 999）
    expect(el.textContent).not.toContain('999');
    // URL / localStorage 更新
    expect(window.location.search).toContain('quota=q-b');
    expect(localStorage.getItem('openlog.cloud.quota')).toBe('q-b');
    // live 带 quotaId=q-b
    expect(hasUrl(/api\/cloud\/aliyun\/live\?.*quotaId=q-b/)).toBe(true);
    // attribution 带 quotaId=q-b
    expect(hasUrl(/api\/cloud\/aliyun\/attribution\?.*quotaId=q-b/)).toBe(true);
    await act(async () => { resolveLive({ ok: true, nodes: [], cards: [], summary: {}, waste: {} }); });
  });
});

describe('400 QUOTA_NOT_ALLOWED', () => {
  it('★ 显示 amber 提示；选择器仍显示 X（不回退默认）', async () => {
    window.history.replaceState({}, '', '/cloud?quota=q-zzz');
    const { ApiError } = await import('../../../api/client');
    apiFetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.startsWith('/api/cloud/aliyun/quotas')) return { ok: true, quotas: QUOTAS };
      if (u.startsWith('/api/cloud/aliyun/live')) {
        throw new ApiError('配额 q-zzz 不在白名单（OPENLOG_PAI_QUOTA_IDS）里 —— 当前可选：q-a, q-b, q-c', 400, u, { code: 'QUOTA_NOT_ALLOWED' });
      }
      if (u.startsWith('/api/cloud/aliyun/state')) return { available: false };
      return {};
    });
    const el = await renderPage();
    const err = el.querySelector('[data-testid="quota-error"]');
    expect(err).toBeTruthy();
    expect(err!.textContent).toContain('q-zzz');
    expect(err!.textContent).toContain('白名单');
    // 选择器仍显示 q-zzz（有不回退的占位 option）
    expect((el.querySelector('[data-testid="quota-selector"]') as HTMLSelectElement).value).toBe('q-zzz');
    expect(el.textContent).toContain('不在白名单');
  });
});

describe('非默认配额（A100/L20）· 第 3 步', () => {
  it('★ 趋势与日报都按 quotaId 拉取；没有「尚未接入」占位', async () => {
    window.history.replaceState({}, '', '/cloud?quota=q-b');
    const el = await renderPage();
    expect(hasUrl(/usage-daily\?.*quotaId=q-b/)).toBe(true);
    expect(hasUrl(/\/api\/cloud\/aliyun\/reports\?.*quotaId=q-b/)).toBe(true);
    expect(el.querySelector('[data-testid="daily-usage-uncollected"]')).toBeNull();
    expect(el.querySelector('[data-testid="report-history-uncollected"]')).toBeNull();
  });

  it('★ 非 GP7V：显示「v0.4 规则仅适用于 GP7V」内联只读文案（区块常驻、内容 hidden，避免高度塌缩）', async () => {
    window.history.replaceState({}, '', '/cloud?quota=q-b');
    const el = await renderPage();
    const notice = el.querySelector('[data-testid="v04-inline-gov-auto-culler"]') as HTMLElement | null;
    expect(notice).toBeTruthy();
    expect(notice!.textContent).toContain('v0.4 规则仅适用于 GP7V');
    expect(el.querySelector('[data-testid="v04-inline-gov-schedule"]')).toBeTruthy();
    // 区块本身常驻（不再整块 hidden 导致页面高度塌缩），隐藏的是里面的 GP7V 内容
    expect((el.querySelector('[data-testid="gov-auto-culler"]') as HTMLElement).hidden).toBe(false);
    expect((el.querySelector('[data-testid="gov-schedule"]') as HTMLElement).hidden).toBe(false);
  });

  it('GP7V 默认配额：无 v0.4 空态，治理/调度区块可见', async () => {
    const el = await renderPage();
    expect(el.querySelector('[data-testid="v04-notice-govern"]')).toBeNull();
    expect((el.querySelector('[data-testid="gov-auto-culler"]') as HTMLElement).hidden).toBe(false);
    expect((el.querySelector('[data-testid="gov-schedule"]') as HTMLElement).hidden).toBe(false);
  });

  it('★ 切换配额：已加载过的调度方案用新配额重取（schedule/plan 带 quotaId=q-b）', async () => {
    const el = await renderPage();
    const btn = [...el.querySelectorAll('button')].find((b) => (b.textContent || '').includes('生成调度方案'))!;
    await act(async () => { btn.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(hasUrl(/schedule\/plan\?quotaId=q-a/)).toBe(true);
    await act(async () => { setSelect(el, 'q-b'); });
    await act(async () => { await Promise.resolve(); });
    expect(hasUrl(/schedule\/plan\?quotaId=q-b/)).toBe(true);
  });
});

describe('节点操作 · resourceGroupId 跟随选中配额', () => {
  const liveWithNodes = (nodeId: string) => ({
    ok: true, nodes: [{ nodeId, allocatedCards: 8, sampledCards: 8, zeroUtilCards: 0, avgUtilization: 10 }],
    cards: [], summary: {}, waste: {}, window: {},
  });
  function mockWithNodes() {
    apiFetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.startsWith('/api/cloud/aliyun/quotas')) return { ok: true, quotas: QUOTAS };
      if (u.startsWith('/api/cloud/aliyun/state')) return { available: false };
      if (u.startsWith('/api/cloud/aliyun/live')) return liveWithNodes('lingj1yz91qieqpm-mgr6w8wbycmc5iyn-0');
      if (u.includes('/nodes/') && u.endsWith('/action')) return { ok: true };
      if (u.startsWith('/api/cloud/aliyun/usage-daily')) return { ok: true, days: 7, items: [] };
      if (u.startsWith('/api/cloud/aliyun/reports')) return { ok: true, items: [], total: 0 };
      return { ok: true };
    });
  }
  async function clickCordon(el: HTMLDivElement) {
    const btn = [...el.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '停调度')!;
    expect(btn).toBeTruthy();
    await act(async () => { btn.click(); });
    await act(async () => { await Promise.resolve(); });
    const call = apiFetchMock.mock.calls.find((c) => String(c[0]).includes('/nodes/') && String(c[0]).endsWith('/action'));
    expect(call).toBeTruthy();
    expect(String(call![0])).toContain('/api/cloud/aliyun/nodes/lingj1yz91qieqpm-mgr6w8wbycmc5iyn-0/action');
    return JSON.parse(String((call![1] as { body?: string }).body));
  }

  it('★ GP7V（默认）：停调度 body.resourceGroupId = lingj1yz91qieqpm', async () => {
    mockWithNodes();
    const el = await renderPage();
    const body = await clickCordon(el);
    expect(body.resourceGroupId).toBe('lingj1yz91qieqpm');
  });

  it('★ A100（q-b）：停调度 body.resourceGroupId = lingjnh2q6hk87aj（按钮仍可用）', async () => {
    window.history.replaceState({}, '', '/cloud?quota=q-b');
    mockWithNodes();
    const el = await renderPage();
    const body = await clickCordon(el);
    expect(body.resourceGroupId).toBe('lingjnh2q6hk87aj');
  });

  it('★ L20（ECS q-c）：节点行显示「该节点类型不支持」，无停调度按钮', async () => {
    window.history.replaceState({}, '', '/cloud?quota=q-c');
    mockWithNodes();
    const el = await renderPage();
    expect(el.textContent).toContain('该节点类型不支持');
    expect([...el.querySelectorAll('button')].some((b) => (b.textContent || '').trim() === '停调度')).toBe(false);
  });

  it('源码守卫：Cloud.tsx 里不再出现 lingjdemo0000', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(path.resolve(process.cwd(), 'client/src/pages/Cloud.tsx'), 'utf8');
    expect(src).not.toContain('lingjdemo0000');
  });

  it('文案：不再说「治理/调度/预测对非 GP7V 只读」，说明节点操作是 PAI 节点级操作', async () => {
    window.history.replaceState({}, '', '/cloud?quota=q-b');
    mockWithNodes();
    const el = await renderPage();
    const txt = el.textContent || '';
    expect(txt).not.toContain('治理/调度/预测对非 GP7V 只读');
    expect(txt).toContain('停调度 / 恢复 / 清空仅作用于当前配额下的 PAI 节点，不影响其他配额。');
  });
});

describe('P2-3 节点表空值 / 口径', () => {
  it('avgUtilization=null → —（不画 0.0%）；0% 仍显示 0.0%；表头为 GPU 设备使用率均值 / 0% 利用率卡 / 占用卡数', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.startsWith('/api/cloud/aliyun/quotas')) return { ok: true, quotas: QUOTAS };
      if (u.startsWith('/api/cloud/aliyun/state')) return { available: false };
      if (u.startsWith('/api/cloud/aliyun/live')) {
        return {
          ok: true,
          nodes: [
            // 无采样节点：sampledCards=0, avgUtilization=null（不能显示成 0.0% / 0% 卡）
            { nodeId: 'lingj1yz91qieqpm-nullnode', allocatedCards: 8, sampledCards: 0, zeroUtilCards: 0, avgUtilization: null },
            // 有采样且确实 0%：avgUtilization=0, zeroUtilCards=2
            { nodeId: 'lingj1yz91qieqpm-zeronode', allocatedCards: 8, sampledCards: 8, zeroUtilCards: 2, avgUtilization: 0 },
          ],
          cards: [],
          summary: { sampledCards: 8, zeroUtilCards: 2 },
          waste: { zeroUtilCards: 2, effectiveIdleCards: 0 },
          window: {},
        };
      }
      if (u.startsWith('/api/cloud/aliyun/attribution')) return { ok: true, summary: {}, byWorkload: [], byUser: [] };
      if (u.startsWith('/api/cloud/aliyun/policy')) return { policy: null };
      if (u.startsWith('/api/cloud/aliyun/usage-daily')) return { ok: true, days: 7, items: [] };
      if (u.startsWith('/api/cloud/aliyun/reports')) return { ok: true, items: [], total: 0 };
      if (u.startsWith('/api/cloud/aliyun/schedule/plan')) return { ok: true, plans: [], recommended: [], summary: {}, warnings: [] };
      if (u.startsWith('/api/cloud/aliyun/culler-status')) return { ok: true, total: 0, configured: 0, unconfigured: 0, unconfiguredCards: 0, items: [] };
      if (u.startsWith('/api/cloud/aliyun/forecast')) return { ok: true, headroom: {}, users: [], tasks: [], explanation: {} };
      return {};
    });
    const el = await renderPage();
    const text = el.textContent || '';
    // 表头口径
    expect(text).toContain('GPU 设备使用率均值');
    expect(text).toContain('0% 利用率卡');
    expect(text).toContain('总卡');
    expect(text).toContain('已申请');
    expect(text).toContain('未申请');
    expect(text).not.toContain('平均利用率');
    // 行级：null 行不出现 0.0%
    const rowOf = (name: string) => [...el.querySelectorAll('tr')].find((tr) => (tr.textContent || '').includes(name));
    const nullRow = rowOf('nullnode');
    expect(nullRow).toBeTruthy();
    expect(nullRow!.textContent).toContain('—');
    expect(nullRow!.textContent).not.toContain('0.0%');
    const zeroRow = rowOf('zeronode');
    expect(zeroRow).toBeTruthy();
    expect(zeroRow!.textContent).toContain('0.0%');
  });
});

describe('归因 tab 修复（自动加载 + 布局顺序）', () => {
  const findBtn = (el: HTMLElement, text: string) =>
    [...el.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === text) as HTMLButtonElement;
  const attrUrls = () => urls().filter((u) => u.startsWith('/api/cloud/aliyun/attribution'));

  it('切到归因自动请求 attribution（带 quotaId）；切回治理不请求；同配额再切回不重复请求；手动重新归因仍可刷新', async () => {
    const el = await renderPage();
    expect(attrUrls().length).toBe(0); // 治理 tab 不自动请求

    const attribBtn = findBtn(el, '归因');
    await act(async () => { attribBtn.click(); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(attrUrls().length).toBe(1);
    expect(attrUrls()[0]).toContain('quotaId=q-a');

    const governBtn = findBtn(el, '治理');
    await act(async () => { governBtn.click(); await Promise.resolve(); });
    expect(attrUrls().length).toBe(1); // 切回治理不发请求

    await act(async () => { attribBtn.click(); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(attrUrls().length).toBe(1); // 同配额已有结果，不再重复自动请求

    const refreshBtn = [...el.querySelectorAll('button')].find((b) => /重新归因|开始归因/.test((b.textContent || '').trim())) as HTMLButtonElement;
    expect(refreshBtn).toBeTruthy();
    await act(async () => { refreshBtn.click(); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(attrUrls().length).toBe(2); // 手动刷新仍工作
  });

  it('布局：AllWorkloadsSection 在 tabs 上方；tabs 之后紧跟归因内容（AllWorkloads 不在 tabs 与归因内容之间）', async () => {
    const el = await renderPage();
    const allWl = el.querySelector('[data-testid="all-workloads"]');
    const attribBtn = findBtn(el, '归因');
    const attrContent = el.querySelector('[data-testid="gov-forecast"]');
    expect(allWl).toBeTruthy();
    expect(attribBtn).toBeTruthy();
    expect(attrContent).toBeTruthy();
    // all-workloads 在归因 tab 按钮之前（tabs 上方）
    expect(allWl!.compareDocumentPosition(attribBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 归因 tab 内容在 tab 之后
    expect(attribBtn.compareDocumentPosition(attrContent!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // AllWorkloads 不再夹在 tabs 与归因内容之间
    const between = (el.querySelector('[data-testid="recent-jobs"]') as HTMLElement);
    expect(between.compareDocumentPosition(attribBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('T1/T2 云服务页截图反馈（红框文案 + 绿框节点容量）', () => {
  const liveWithCapacity = () => ({
    ok: true,
    nodeCapacityAt: '2026-12-17T12:00:00Z',
    nodes: [
      { nodeId: 'lingj1yz91qieqpm-node1', allocatedCards: 12, totalCards: 16, allocatableCards: 16, remainingCards: 4, capacitySource: 'pai-list-nodes', sampledCards: 8, zeroUtilCards: 1, avgUtilization: 50 },
      { nodeId: 'lingj1yz91qieqpm-node2', allocatedCards: 8, totalCards: null, allocatableCards: null, remainingCards: null, capacitySource: null, sampledCards: 0, zeroUtilCards: 0, avgUtilization: null },
      { nodeId: 'lingj1yz91qieqpm-node3', allocatedCards: 10, totalCards: 8, allocatableCards: 8, remainingCards: -2, capacitySource: 'pai-list-nodes', sampledCards: 4, zeroUtilCards: 0, avgUtilization: 0 },
    ],
    cards: [], summary: {}, waste: {}, window: {},
  });

  it('红框：顶部当前配额/数据接入状态 + 独立规则提示；切换配额文案随真实 option 变化（GP7V→A100→ECS）', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.startsWith('/api/cloud/aliyun/quotas')) return { ok: true, quotas: QUOTAS };
      if (u.startsWith('/api/cloud/aliyun/state')) return { available: false };
      if (u.startsWith('/api/cloud/aliyun/live')) return liveWithCapacity();
      if (u.startsWith('/api/cloud/aliyun/attribution')) return { ok: true, summary: {}, byWorkload: [], byUser: [] };
      if (u.startsWith('/api/cloud/aliyun/policy')) return { policy: null };
      if (u.startsWith('/api/cloud/aliyun/usage-daily')) return { ok: true, days: 7, items: [] };
      if (u.startsWith('/api/cloud/aliyun/reports')) return { ok: true, items: [], total: 0 };
      if (u.startsWith('/api/cloud/aliyun/schedule/plan')) return { ok: true, plans: [], recommended: [], summary: {}, warnings: [] };
      if (u.startsWith('/api/cloud/aliyun/culler-status')) return { ok: true, total: 0, configured: 0, unconfigured: 0, unconfiguredCards: 0, items: [] };
      if (u.startsWith('/api/cloud/aliyun/forecast')) return { ok: true, headroom: {}, users: [], tasks: [], explanation: {} };
      return {};
    });
    const el = await renderPage();
    const scope = () => el.querySelector('[data-testid="quota-scope-line"]')?.textContent || '';
    const rule = () => el.querySelector('[data-testid="quota-rule-note"]')?.textContent || '';
    expect(scope()).toContain('当前配额：ai_pai_quota（GP7V）');
    expect(scope()).toContain('数据接入：');
    expect(scope()).toContain('按所选配额');
    expect(scope()).not.toContain('均跟随');
    expect(rule()).toBe('规则：v0.4 仅适用于 GP7V');
    expect(el.textContent).not.toContain('节点表的停调度/恢复/清空是 PAI 节点级操作');
    expect(el.querySelector('[data-testid="node-op-note-live"]')?.textContent).toContain('仅作用于当前配额下的 PAI 节点');

    await act(async () => { setSelect(el, 'q-b'); await Promise.resolve(); });
    expect(scope()).toContain('当前配额：Experiment（A100-80G）');
    expect(rule()).toBe('规则：v0.4 仅适用于 GP7V，当前配额不适用');

    await act(async () => { setSelect(el, 'q-c'); await Promise.resolve(); });
    expect(scope()).toContain('当前配额：Inference-L20（L20 · ECS）');
    expect(rule()).toBe('规则：v0.4 仅适用于 GP7V，当前 ECS 配额不适用');
    // ECS 场景节点操作说明明确不适用
    expect(el.querySelector('[data-testid="node-op-note-live"]')?.textContent).toContain('当前配额为 ECS 资源');
  });

  it('绿框：每节点容量三数字（正常/未知/不一致）+ 新采样文案 + 节点表总卡/已申请/未申请 + 来源时间；无「× 0%」', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.startsWith('/api/cloud/aliyun/quotas')) return { ok: true, quotas: QUOTAS };
      if (u.startsWith('/api/cloud/aliyun/state')) return { available: false };
      if (u.startsWith('/api/cloud/aliyun/live')) return liveWithCapacity();
      if (u.startsWith('/api/cloud/aliyun/attribution')) return { ok: true, summary: {}, byWorkload: [], byUser: [] };
      if (u.startsWith('/api/cloud/aliyun/policy')) return { policy: null };
      if (u.startsWith('/api/cloud/aliyun/usage-daily')) return { ok: true, days: 7, items: [] };
      if (u.startsWith('/api/cloud/aliyun/reports')) return { ok: true, items: [], total: 0 };
      return {};
    });
    const el = await renderPage();
    const text = el.textContent || '';
    expect(text).toContain('总卡 16 · 已申请 12 · 未申请 4');
    expect(text).toContain('采样 8 卡 · 1 卡 GPU 利用率为 0%');
    expect(text).toContain('总卡 —（待核实） · 已申请 8 · 未申请 —（待核实）');
    expect(text).toContain('数据不一致（总卡 8 / 已申请 10 · 未申请 —）');
    expect(text).toContain('GPU 利用率 —（暂无采样）');
    expect(text).not.toContain('× 0%');
    expect(text).toContain('总卡：PAI 节点列表');
    expect(text).toContain('已申请/利用率：云监控');
    // 绿框与节点表同源一致性：node1 绿框行 = 总卡16/已申请12/未申请4；节点表对应 tr 的三个容量单元格一致
    const lineNode1 = el.querySelector('[data-testid="node-capacity-line"][data-node-id="lingj1yz91qieqpm-node1"]');
    expect(lineNode1?.textContent).toBe('总卡 16 · 已申请 12 · 未申请 4');
    const tableRowNode1 = [...el.querySelectorAll('tr')].find((tr) => (tr.textContent || '').includes('node1'));
    expect(tableRowNode1).toBeTruthy();
    const cells = [...tableRowNode1!.querySelectorAll('td')].map((td) => (td.textContent || '').trim());
    expect(cells.slice(1, 4)).toEqual(['16', '12', '4']); // 节点/总卡/已申请/未申请
    // 无采样节点：绿框 GPU 利用率 —（暂无采样）、容量仍显示（与节点表一致）
    const lineNode2 = el.querySelector('[data-testid="node-capacity-line"][data-node-id="lingj1yz91qieqpm-node2"]');
    expect(lineNode2?.textContent).toContain('总卡 —（待核实） · 已申请 8 · 未申请 —（待核实）');

    // 节点表头同步
    expect(text).toContain('总卡');
    expect(text).toContain('已申请');
    expect(text).toContain('未申请');
  });
});

describe('归因 tab 补强：配额切换乱序响应与 loading 保持', () => {
  const findBtn = (el: HTMLElement, text: string) =>
    [...el.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === text) as HTMLButtonElement;
  it('旧配额归因响应晚到：不覆盖新配额数据，也不提前关闭新请求的 loading；新响应落地后显示新值', async () => {
    let resolveA: (v: unknown) => void = () => {};
    let resolveB: (v: unknown) => void = () => {};
    window.history.replaceState({}, '', '/cloud?quota=q-a');
    apiFetchMock.mockImplementation((url: string) => {
      const u = String(url);
      if (u.startsWith('/api/cloud/aliyun/quotas')) return Promise.resolve({ ok: true, quotas: QUOTAS });
      if (u.startsWith('/api/cloud/aliyun/state')) return Promise.resolve({ available: false });
      if (u.startsWith('/api/cloud/aliyun/live')) return Promise.resolve({ ok: true, nodes: [], cards: [], summary: {}, waste: {}, window: {} });
      if (u.startsWith('/api/cloud/aliyun/attribution')) {
        if (u.includes('quotaId=q-a')) return new Promise((r) => { resolveA = r; });
        if (u.includes('quotaId=q-b')) return new Promise((r) => { resolveB = r; });
        return Promise.resolve({ ok: true, summary: {}, byWorkload: [], byUser: [] });
      }
      if (u.startsWith('/api/cloud/aliyun/policy')) return Promise.resolve({ policy: null });
      if (u.startsWith('/api/cloud/aliyun/usage-daily')) return Promise.resolve({ ok: true, days: 7, items: [] });
      if (u.startsWith('/api/cloud/aliyun/reports')) return Promise.resolve({ ok: true, items: [], total: 0 });
      if (u.startsWith('/api/cloud/aliyun/schedule/plan')) return Promise.resolve({ ok: true, plans: [], recommended: [], summary: {}, warnings: [] });
      if (u.startsWith('/api/cloud/aliyun/culler-status')) return Promise.resolve({ ok: true, total: 0, configured: 0, unconfigured: 0, unconfiguredCards: 0, items: [] });
      if (u.startsWith('/api/cloud/aliyun/forecast')) return Promise.resolve({ ok: true, headroom: {}, users: [], tasks: [], explanation: {} });
      return Promise.resolve({});
    });
    const el = await renderPage();
    const attribBtn = findBtn(el, '归因');
    await act(async () => { attribBtn.click(); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { setSelect(el, 'q-b'); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      resolveA({ ok: true, summary: { idleCards: 9, attributedCards: 111, workloadsWithIdle: 1 }, byWorkload: [], byUser: [] });
      await Promise.resolve();
    });
    expect(el.textContent).not.toContain('111');
    expect(el.textContent).toContain('归因中');
    await act(async () => {
      resolveB({ ok: true, summary: { idleCards: 7, attributedCards: 222, workloadsWithIdle: 2 }, byWorkload: [], byUser: [] });
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });
    expect(el.textContent).toContain('222');
    expect(el.textContent).not.toContain('111');
    expect(el.textContent).not.toContain('归因中');
  });
});
