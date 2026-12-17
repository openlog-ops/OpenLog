// @vitest-environment jsdom
/**
 * 模型连接测试错误分级：
 *  - 保存失败：保存配置失败：<真实错误>（不再笼统“无法测试”）
 *  - 保存成功但 analyze 失败：配置已保存，但测试失败：<真实错误 + body.detail 上游原文>
 *  - 404 模型未配置：明确提示 + 建议可用模型 + 不自动改用户选定 model
 *  - 401 / 403 / 网络不可达给可行动文案
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const mocks = vi.hoisted(() => ({ apiJson: vi.fn() }));
vi.mock('../../../api/client', () => ({ apiJson: mocks.apiJson }));

import ModelConnectionTest from '../ModelConnectionTest';
import { describeModelConnectionError } from '../modelConnectionError';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); host?.remove(); root = null; host = null; });

function Harness({ model = 'qwen3.5:9b' }: { model?: string }) {
  const [res, setRes] = useState<{ success: boolean; message: string } | null>(null);
  return createElement(ModelConnectionTest, {
    apiKey: 'sk-test', baseUrl: 'https://8-218-191-216.sslip.io:18822/v1', model,
    isLocal: false, testResult: res, onTestResult: setRes,
  });
}
async function render(ui = createElement(Harness)) {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root!.render(ui); });
}
async function clickTest() {
  const btn = [...host!.querySelectorAll('button')].find((b) => (b.textContent || '').includes('测试连接')) as HTMLButtonElement;
  await act(async () => { btn.dispatchEvent(new MouseEvent('click', { bubbles: true })); await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}
const apiErr = (message: string, status: number, body: unknown) => Object.assign(new Error(message), { status, body });

beforeEach(() => { mocks.apiJson.mockReset(); });

describe('describeModelConnectionError（纯函数）', () => {
  it('保存失败前缀 vs 保存成功但测试失败前缀；展示真实 detail/错误状态', () => {
    const err = apiErr('保存失败', 500, { error: '保存配置失败', detail: '磁盘只读' });
    expect(describeModelConnectionError(err, 'm', 'save')).toContain('保存配置失败：');
    expect(describeModelConnectionError(err, 'm', 'save')).toContain('磁盘只读');
    expect(describeModelConnectionError(err, 'm', 'test')).toContain('配置已保存，但测试失败：');
    expect(describeModelConnectionError(apiErr('x', 500, { error: '上游挂了' }), 'm', 'save')).toContain('HTTP 500');
  });
  it('401/403/网络不可达分别有可行动文案', () => {
    const e401 = describeModelConnectionError(apiErr('500', 500, { error: 'API Key 无效或已过期。请检查配置。', detail: '401 Unauthorized' }), 'm', 'test');
    expect(e401).toContain('鉴权失败（401）');
    expect(e401).toContain('API Key');
    const e403 = describeModelConnectionError(apiErr('500', 500, { error: '模型服务返回错误', detail: '403 Forbidden' }), 'm', 'test');
    expect(e403).toContain('无权访问（403）');
    const net = describeModelConnectionError(new TypeError('Failed to fetch'), 'm', 'save');
    expect(net).toContain('保存配置失败：');
    expect(net).toContain('网络不可达');
  });
});

describe('ModelConnectionTest（jsdom）', () => {
  it('保存失败：显示「保存配置失败：<真实错误>」，不显示“无法测试”，且不再调用 analyze', async () => {
    mocks.apiJson.mockImplementation(async (url: string, method?: string) => {
      if (url === '/api/settings' && method === 'PUT') throw apiErr('保存失败', 500, { error: '保存配置失败', detail: '磁盘只读' });
      return { analysis: 'unexpected' };
    });
    await render();
    await clickTest();
    const text = host!.textContent || '';
    expect(text).toContain('保存配置失败：');
    expect(text).toContain('磁盘只读');
    expect(text).not.toContain('无法测试');
    expect(mocks.apiJson.mock.calls.some((c) => String(c[0]).includes('/api/logs/analyze'))).toBe(false);
  });

  it('404 模型未配置：保存成功但测试失败；展示 detail 原文与建议；保留用户 model 不自动改', async () => {
    const detail = '404 当前请求可用的分组中未配置模型 qwen3.5:9b';
    mocks.apiJson.mockImplementation(async (url: string, method?: string) => {
      if (url === '/api/settings' && method === 'PUT') return {};
      if (url === '/api/logs/analyze') {
        throw apiErr('API 端点不存在或模型不可用。请检查 Base URL 和模型名称。', 500, {
          error: 'API 端点不存在或模型不可用。请检查 Base URL 和模型名称。', code: 'LOGS_ANALYZE_FAILED', detail,
        });
      }
      return {};
    });
    await render();
    await clickTest();
    const text = host!.textContent || '';
    expect(text).toContain('配置已保存，但测试失败：');
    expect(text).toContain(detail);
    expect(text).toContain('模型未在当前 API 网关分组配置');
    expect(text).toContain('deepseek-v4-pro');
    expect(text).toContain('在中转站配置该模型');
    const putCall = mocks.apiJson.mock.calls.find((c) => c[0] === '/api/settings');
    expect((putCall?.[2] as { model?: string })?.model).toBe('qwen3.5:9b');
    // 没有任何请求把 model 改成别的
    expect(mocks.apiJson.mock.calls.filter((c) => String(c[0]).includes('/api/settings'))
      .every((c) => (c[2] as { model?: string })?.model === 'qwen3.5:9b')).toBe(true);
  });

  it('成功流程不回归（PUT 后 analyze 返回 analysis）', async () => {
    mocks.apiJson.mockImplementation(async (url: string, method?: string) => {
      if (url === '/api/settings' && method === 'PUT') return {};
      return { analysis: 'API test successful' };
    });
    await render();
    await clickTest();
    expect(host!.textContent).toContain('API 连接成功！');
  });
});

describe('ModelConnectionTest 401 组件展示', () => {
  it('保存成功但 analyze 401：结果行显示鉴权失败（401）与 API Key 提示', async () => {
    mocks.apiJson.mockImplementation(async (url: string, method?: string) => {
      if (url === '/api/settings' && method === 'PUT') return {};
      if (url === '/api/logs/analyze') {
        throw apiErr('API Key 无效或已过期。请检查配置。', 500, {
          error: 'API Key 无效或已过期。请检查配置。', detail: '401 Unauthorized',
        });
      }
      return {};
    });
    await render();
    await clickTest();
    const text = host!.textContent || '';
    expect(text).toContain('配置已保存，但测试失败：');
    expect(text).toContain('鉴权失败（401）');
    expect(text).toContain('API Key');
  });
});
