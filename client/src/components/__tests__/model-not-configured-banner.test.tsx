// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('../../api/client', () => ({ apiFetch: mocks.apiFetch }));
import ModelNotConfiguredBanner from '../ModelNotConfiguredBanner';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); host?.remove(); root = null; host = null; });

async function render() {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root!.render(createElement(ModelNotConfiguredBanner)); });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

beforeEach(() => mocks.apiFetch.mockReset());

describe('A：ModelNotConfiguredBanner', () => {
  it('baseUrl/model 缺失时显示持久提示 + 前往设置链接 /settings；只读 provider 不发模型请求', async () => {
    mocks.apiFetch.mockResolvedValue({ baseUrl: 'https://relay.example/v1', model: '' });
    await render();
    const el = host!.querySelector('[data-testid="model-not-configured-banner"]') as HTMLElement;
    expect(el).toBeTruthy();
    expect(el.textContent).toContain('模型服务未配置');
    expect(el.textContent).toContain('模型名');
    expect(el.textContent).toContain('不会发起模型请求');
    expect(el.querySelector('a')?.getAttribute('href')).toBe('/settings');
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/chat/provider');
  });
  it('baseUrl + model 已配置时不显示提示', async () => {
    mocks.apiFetch.mockResolvedValue({ baseUrl: 'https://relay.example/v1', model: 'deepseek-v4-pro' });
    await render();
    expect(host!.querySelector('[data-testid="model-not-configured-banner"]')).toBeNull();
  });
});
