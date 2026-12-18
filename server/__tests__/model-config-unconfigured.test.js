/**
 * A 项硬前置回归：模型服务必须显式配置（baseUrl+model），未配置时零出站请求 + MODEL_NOT_CONFIGURED 可读错误；
 * 自定义 baseUrl/model 原样传递、不自动替换模型、不自动启动/拉取本地模型。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

process.env.OPENLOG_ENABLE_REMOTE_EXEC = '1';

const mocks = vi.hoisted(() => ({
  openaiCtor: vi.fn(),
  openaiCreate: vi.fn(),
  listModels: vi.fn(),
  probeModelWindowCached: vi.fn(),
  probeVisionSupport: vi.fn(),
  probeVisionSupportCached: vi.fn(),
  getRemoteSystemStats: vi.fn(),
  getServers: vi.fn(),
}));

vi.mock('openai', () => ({
  default: class FakeOpenAI {
    constructor(cfg) {
      mocks.openaiCtor(cfg);
      this.chat = { completions: { create: mocks.openaiCreate } };
    }
  },
}));
vi.mock('../llm-provider.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, listModels: mocks.listModels, probeModelWindowCached: mocks.probeModelWindowCached };
});
vi.mock('../vision-probe.js', () => ({
  probeVisionSupport: mocks.probeVisionSupport,
  probeVisionSupportCached: mocks.probeVisionSupportCached,
  getCachedVisionSupport: vi.fn(() => null),
  setCachedVisionSupport: vi.fn(),
}));
vi.mock('../remote.js', () => ({
  getServers: mocks.getServers,
  getRemoteSystemStats: mocks.getRemoteSystemStats,
}));

const { resolveModelConfig } = await import('../model-config.js');

async function start(router) {
  const app = express();
  app.use(express.json());
  app.use(router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.getServers.mockReturnValue([{ id: 's1', host: '10.0.0.1', name: 'srv' }]);
  mocks.probeVisionSupportCached.mockResolvedValue({ supported: 'unknown' });
  mocks.probeVisionSupport.mockResolvedValue({ supported: 'unknown' });
  mocks.listModels.mockResolvedValue({ ok: true, models: ['custom-model'], engine: 'openai' });
});

describe('A：resolveModelConfig 统一校验', () => {
  it('缺 baseUrl/model 任一项 → MODEL_NOT_CONFIGURED；不再有 localhost/qwen 默认', () => {
    const r1 = resolveModelConfig({});
    expect(r1).toMatchObject({ ok: false, code: 'MODEL_NOT_CONFIGURED', missing: ['baseUrl', 'model'] });
    expect(r1.error).toContain('请到「设置 → 模型服务」');
    expect(resolveModelConfig({ openaiBaseUrl: 'https://relay.example/v1' })).toMatchObject({ ok: false, missing: ['model'] });
    expect(resolveModelConfig({ model: 'deepseek-v4-pro' })).toMatchObject({ ok: false, missing: ['baseUrl'] });
  });
  it('自定义 baseUrl/model 原样返回；显式本地地址可无 apiKey（只有显式配置才允许）', () => {
    const r = resolveModelConfig({ openaiBaseUrl: 'https://relay.example/v1', model: 'deepseek-v4-pro' }, { requireApiKey: true });
    expect(r).toMatchObject({ ok: false, missing: ['apiKey'] });
    const local = resolveModelConfig({ openaiBaseUrl: 'http://localhost:11434/v1', model: 'my-model' }, { requireApiKey: true });
    expect(local).toMatchObject({ ok: true, baseUrl: 'http://localhost:11434/v1', model: 'my-model', isLocalModel: true });
  });
});

describe('A：各 AI 入口未配置零出站 + 清晰错误', () => {
  it('logs analyze/fix：400 MODEL_NOT_CONFIGURED；未构造 OpenAI；自定义配置原样传参', async () => {
    const { default: createLogsRouter } = await import('../routes/logs.js');
    let settings = {};
    const h = await start(createLogsRouter({ logs: [], ensureSettings: () => settings, broadcast: () => {}, saveLogBatch: () => {} }));
    try {
      const r1 = await post(`${h.base}/api/logs/analyze`, { logs: [{ level: 'ERROR', message: 'x' }] });
      const b1 = await r1.json();
      expect(r1.status).toBe(400);
      expect(b1.code).toBe('MODEL_NOT_CONFIGURED');
      expect(b1.error).toContain('请到「设置 → 模型服务」');
      expect(mocks.openaiCtor).not.toHaveBeenCalled();

      const r2 = await post(`${h.base}/api/logs/fix`, { errorLog: 'err', codeContext: '' });
      expect(r2.status).toBe(400);
      expect((await r2.json()).code).toBe('MODEL_NOT_CONFIGURED');
      expect(mocks.openaiCtor).not.toHaveBeenCalled();

      settings = { openaiApiKey: 'sk-custom', openaiBaseUrl: 'https://relay.example/v1', model: 'deepseek-v4-pro' };
      mocks.openaiCreate.mockResolvedValue({ choices: [{ message: { content: 'ok' } }] });
      const r3 = await post(`${h.base}/api/logs/analyze`, { logs: [{ level: 'ERROR', message: 'x' }] });
      expect(r3.status).toBe(200);
      expect(mocks.openaiCtor).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'sk-custom', baseURL: 'https://relay.example/v1' }));
      expect(mocks.openaiCreate).toHaveBeenCalledWith(expect.objectContaining({ model: 'deepseek-v4-pro' }));
    } finally { await h.close(); }
  });

  it('chat：未配置返回 400 MODEL_NOT_CONFIGURED，不探测窗口、不构造 OpenAI', async () => {
    const { default: createChatRouter } = await import('../routes/chat.js');
    const h = await start(createChatRouter({ ensureSettings: () => ({}), buildAssistantContext: () => '', executeAssistantTool: async () => ({ ok: true }) }));
    try {
      const r = await post(`${h.base}/api/chat`, { messages: [{ role: 'user', content: 'hi' }] });
      const b = await r.json();
      expect(r.status).toBe(400);
      expect(b.code).toBe('MODEL_NOT_CONFIGURED');
      expect(b.error).toContain('请到「设置 → 模型服务」');
      expect(mocks.probeModelWindowCached).not.toHaveBeenCalled();
      expect(mocks.openaiCtor).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });

  it('models(/api/models, /ollama, /vision)：未配置返回 400 MODEL_NOT_CONFIGURED；不调用 provider/probe', async () => {
    const { createModelsRouter } = await import('../routes/models.js');
    const h = await start(createModelsRouter({ ensureSettings: () => ({}) }));
    try {
      for (const url of ['/api/models', '/api/models/ollama', '/api/models/vision?model=x']) {
        const r = await fetch(h.base + url);
        const b = await r.json();
        expect(r.status).toBe(400);
        expect(b.code).toBe('MODEL_NOT_CONFIGURED');
      }
      expect(mocks.listModels).not.toHaveBeenCalled();
      expect(mocks.probeVisionSupport).not.toHaveBeenCalled();
      expect(mocks.probeVisionSupportCached).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });

  it('models：自定义 query baseUrl/apiKey/model 原样传给 provider/probe（不被默认值覆盖）', async () => {
    const { createModelsRouter } = await import('../routes/models.js');
    const h = await start(createModelsRouter({ ensureSettings: () => ({ openaiBaseUrl: '', model: '', openaiApiKey: '' }) }));
    try {
      const r = await fetch(`${h.base}/api/models?baseUrl=${encodeURIComponent('https://relay.example/v1')}&apiKey=sk-q`);
      expect(r.status).toBe(200);
      expect(mocks.listModels).toHaveBeenCalledWith('https://relay.example/v1', 'sk-q');
      const v = await fetch(`${h.base}/api/models/vision?baseUrl=${encodeURIComponent('https://relay.example/v1')}&apiKey=sk-q&model=custom-model`);
      expect(v.status).toBe(200);
      expect(mocks.probeVisionSupportCached).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'https://relay.example/v1', apiKey: 'sk-q', model: 'custom-model' }));
    } finally { await h.close(); }
  });

  it('remote aishell：未配置返回 400 MODEL_NOT_CONFIGURED；不读取远程状态、不构造 OpenAI', async () => {
    const { default: createRemoteRouter } = await import('../routes/remote.js');
    const h = await start(createRemoteRouter({ ensureSettings: () => ({}), stripThinking: (s) => s, statsScheduler: {} }));
    try {
      const r = await post(`${h.base}/api/remote/s1/aishell`, { prompt: 'ls' });
      const b = await r.json();
      expect(r.status).toBe(400);
      expect(b.code).toBe('MODEL_NOT_CONFIGURED');
      expect(b.error).toContain('请到「设置 → 模型服务」');
      expect(mocks.getRemoteSystemStats).not.toHaveBeenCalled();
      expect(mocks.openaiCtor).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });

  it('docker patrol/analyze：未配置走规则诊断且明确标注未配置，不构造 OpenAI', async () => {
    const { default: createDockerRouter } = await import('../routes/docker.js');
    const results = [{ containerName: 'api', sourceName: 'local', uniqueCount: 1, matchCount: 2, lines: [{ level: 'ERROR', content: 'boom' }] }];
    const h = await start(createDockerRouter({
      ensureSettings: () => ({ dockerSources: [] }), broadcast: () => {}, addAnalysisRecord: () => {},
      buildHostExecMap: () => ({}), stripThinking: (s) => s,
      getLastPatrolResults: () => results, setLastPatrolResults: () => {},
    }));
    try {
      const r = await post(`${h.base}/api/docker/patrol/analyze`, {});
      const text = await r.text();
      expect(r.status).toBe(200);
      expect(text).toContain('规则诊断');
      expect(text).toContain('模型未配置');
      expect(text).toContain('请到「设置 → 模型服务」');
      expect(mocks.openaiCtor).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });

  it('docker.batchAnalyze 未配置：直接 reject MODEL_NOT_CONFIGURED，不构造 OpenAI', async () => {
    const { batchAnalyze } = await import('../docker.js');
    await expect(batchAnalyze([], '', '', '')).rejects.toMatchObject({ code: 'MODEL_NOT_CONFIGURED' });
    expect(mocks.openaiCtor).not.toHaveBeenCalled();
  });

  it('adviseWithModel / explainAllocation 未配置：reject MODEL_NOT_CONFIGURED，不发请求', async () => {
    const { adviseWithModel } = await import('../auth/advise.js');
    const { explainAllocation } = await import('../pai/allocation-assistant.js');
    await expect(adviseWithModel({}, {})).rejects.toMatchObject({ code: 'MODEL_NOT_CONFIGURED' });
    await expect(explainAllocation({}, {})).rejects.toMatchObject({ code: 'MODEL_NOT_CONFIGURED' });
    expect(mocks.openaiCtor).not.toHaveBeenCalled();
  });

  it('index.js 源码回归：无隐式 qwen/localhost 默认，defaultSettings 空、runAnalysis/callModel/AIShell 使用 resolveModelConfig', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'server/index.js'), 'utf8');
    expect(src).not.toContain("'qwen3.5:9b'");
    expect(src).not.toContain('http://localhost:11434/v1');
    expect(src).toContain("openaiBaseUrl: process.env.OPENAI_BASE_URL || ''");
    expect(src).toContain("model: process.env.MODEL || ''");
    expect((src.match(/resolveModelConfig\(/g) || []).length).toBeGreaterThanOrEqual(3);
  });
});
