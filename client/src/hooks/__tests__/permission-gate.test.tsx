// @vitest-environment jsdom
/**
 * P1-1：申请者无权限时，全局 poller 不应发起请求（否则每页 8 个 403）。
 * 用真实 useRole / useCan / usePolling 路径 + 假 apiFetch，验证 permission gate。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

const apiFetchMock = vi.fn();
vi.mock('../../api/client', () => ({
  apiFetch: (...a: unknown[]) => apiFetchMock(...a),
  apiJson: vi.fn(async () => ({})),
}));

import { useCan, forgetAuthz } from '../useRole';
import { useDemoMode, __resetDemoModeForTests } from '../useDemoMode';

let role: 'applicant' | 'admin' = 'applicant';
function mockByRole() {
  apiFetchMock.mockImplementation(async (url: string) => {
    const u = String(url);
    if (u.includes('/api/auth/me')) {
      return role === 'admin'
        ? { user: { id: 'u1', username: 'admin', displayName: '管理员', role: 'root' }, isRoot: true, permissions: ['cloud.view', 'docker.manage'], kind: 'user' }
        : { user: { id: 'u2', username: 'applicant1', displayName: '申请人', role: 'applicant' }, isRoot: false, permissions: ['apply.request'], kind: 'user' };
    }
    if (u.includes('/api/demo')) return { demo: true };
    if (u.includes('/api/monitor/stats')) return { cpu: { load: 1 }, memory: { used: 1, total: 2 }, disk: [{ name: '/', used: 1, total: 2, usePercent: 50 }] };
    if (u.includes('/api/remote/servers')) return { servers: [] };
    if (u.includes('/api/assistant/memory')) return { files: [] };
    if (u.includes('/api/docker/containers')) return { sources: [] };
    if (u.includes('/api/docker/patrol/last')) return { results: [] };
    return { ok: true };
  });
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
async function mount(node: ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(node); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
function unmount() {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
}
const callsTo = (frag: string) => apiFetchMock.mock.calls.filter(([u]) => String(u).includes(frag));

beforeEach(() => {
  role = 'applicant';
  forgetAuthz();
  __resetDemoModeForTests();
  apiFetchMock.mockReset();
  mockByRole();
});
afterEach(() => { unmount(); vi.restoreAllMocks(); });

describe('★ useCan 权限门控（/api/auth/me 的 permissions）', () => {
  it('applicant：useCan(cloud.view) = false；admin = true', async () => {
    let seen = false;
    function Probe() { const { allowed, loading } = useCan('cloud.view'); seen = allowed; return createElement('span', null, `${loading ? 'L' : 'ok'}:${allowed ? 'Y' : 'N'}`); }
    await mount(createElement(Probe));
    expect(seen).toBe(false);
    expect(container?.textContent).toBe('ok:N');
    unmount(); forgetAuthz(); role = 'admin'; mockByRole();
    await mount(createElement(Probe));
    expect(seen).toBe(true);
    expect(container?.textContent).toBe('ok:Y');
  });
});

describe('★ useDemoMode 门控（/api/demo）', () => {
  function Probe() { const { demo, loaded } = useDemoMode(); return createElement('span', null, `${loaded}/${demo}`); }
  it('applicant：不请求 /api/demo', async () => {
    await mount(createElement(Probe));
    expect(callsTo('/api/demo')).toHaveLength(0);
  });
  it('admin：仍会请求 /api/demo（demo banner 正常）', async () => {
    role = 'admin';
    await mount(createElement(Probe));
    expect(callsTo('/api/demo')).toHaveLength(1);
  });
});

describe('★ GlobalStatusBar 门控（/api/monitor/stats + /api/remote/servers）', () => {
  it('applicant：不请求 monitor/stats 与 remote/servers；admin：请求 monitor/stats', async () => {
    const { default: GlobalStatusBar } = await import('../../components/GlobalStatusBar');
    const { DeviceProvider } = await import('../../contexts/DeviceContext');
    const { ToastProvider } = await import('../../contexts/ToastContext');
    await mount(createElement(MemoryRouter, null, createElement(ToastProvider, null, createElement(DeviceProvider, null, createElement(GlobalStatusBar)))));
    expect(callsTo('/api/monitor/stats')).toHaveLength(0);
    expect(callsTo('/api/remote/servers')).toHaveLength(0);
    unmount(); forgetAuthz(); role = 'admin'; mockByRole();
    await mount(createElement(MemoryRouter, null, createElement(ToastProvider, null, createElement(DeviceProvider, null, createElement(GlobalStatusBar)))));
    expect(callsTo('/api/monitor/stats').length).toBeGreaterThan(0);
  });
});

describe('★ 其它 poller 门控（applicant 不请求 / admin 仍请求）', () => {
  it('CapacityAlertModal：/api/monitor/stats', async () => {
    const { default: CapacityAlertModal } = await import('../../components/CapacityAlertModal');
    await mount(createElement(CapacityAlertModal));
    expect(callsTo('/api/monitor/stats')).toHaveLength(0);
    unmount(); forgetAuthz(); role = 'admin'; mockByRole();
    await mount(createElement(CapacityAlertModal));
    expect(callsTo('/api/monitor/stats').length).toBeGreaterThan(0);
  });

  it('AssistantProvider：/api/assistant/memory', async () => {
    const { AssistantProvider } = await import('../../contexts/AssistantContext');
    await mount(createElement(MemoryRouter, null, createElement(AssistantProvider, null, null)));
    expect(callsTo('/api/assistant/memory')).toHaveLength(0);
    unmount(); forgetAuthz(); role = 'admin'; mockByRole();
    await mount(createElement(MemoryRouter, null, createElement(AssistantProvider, null, null)));
    expect(callsTo('/api/assistant/memory').length).toBeGreaterThan(0);
  });

  it('RemoteProvider：/api/remote/servers 轮询', async () => {
    const { RemoteProvider } = await import('../../contexts/RemoteContext');
    const { DeviceProvider } = await import('../../contexts/DeviceContext');
    const { ToastProvider } = await import('../../contexts/ToastContext');
    await mount(createElement(MemoryRouter, null, createElement(ToastProvider, null, createElement(DeviceProvider, null, createElement(RemoteProvider, null, null)))));
    expect(callsTo('/api/remote/servers')).toHaveLength(0);
    unmount(); forgetAuthz(); role = 'admin'; mockByRole();
    await mount(createElement(MemoryRouter, null, createElement(ToastProvider, null, createElement(DeviceProvider, null, createElement(RemoteProvider, null, null)))));
    expect(callsTo('/api/remote/servers').length).toBeGreaterThan(0);
  });
});

describe('★ Layout docker 门控（/api/docker/containers + /api/docker/patrol/last）', () => {
  class FakeWS {
    static OPEN = 1;
    readyState = 0;
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    addEventListener() {}
    removeEventListener() {}
    close() { this.readyState = 3; }
    constructor() { setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0); }
  }
  async function renderLayout() {
    vi.stubGlobal('WebSocket', FakeWS as unknown as typeof WebSocket);
    const { default: Layout } = await import('../../components/Layout');
    const { ToastProvider } = await import('../../contexts/ToastContext');
    const { DeviceProvider } = await import('../../contexts/DeviceContext');
    await mount(createElement(MemoryRouter, null, createElement(ToastProvider, null, createElement(DeviceProvider, null, createElement(Layout)))));
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  }
  it('applicant：WS 打开也不请求 docker containers / patrol/last', async () => {
    await renderLayout();
    expect(callsTo('/api/docker/containers')).toHaveLength(0);
    expect(callsTo('/api/docker/patrol/last')).toHaveLength(0);
  });
  it('admin：WS 打开后会请求 docker containers / patrol/last', async () => {
    role = 'admin';
    await renderLayout();
    expect(callsTo('/api/docker/containers').length).toBeGreaterThan(0);
    expect(callsTo('/api/docker/patrol/last').length).toBeGreaterThan(0);
  });
});
