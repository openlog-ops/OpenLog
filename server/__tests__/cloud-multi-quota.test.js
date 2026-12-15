/**
 * 云服务路由 · 多配额（第 1 步）：
 *   - GET /api/cloud/aliyun/quotas：白名单 ∩ GPU>0、isDefault 恰好一个、ListQuotas 失败 502、空白名单空列表
 *   - live / attribution：?quotaId= 生效（不再被 env 吞掉）；不在白名单 400 QUOTA_NOT_ALLOWED
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import http from 'node:http';

vi.mock('../pai/quota.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, listQuotas: vi.fn(), listQuotaWorkloads: vi.fn() };
});
vi.mock('../pai/live.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getLiveSnapshot: vi.fn(),
    credentialsFromEnv: vi.fn(() => ({ accessKeyId: 'ak', accessKeySecret: 'sk' })),
  };
});
vi.mock('../pai/attribution-live.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, getAttribution: vi.fn() };
});

const cloud = await import('../routes/cloud.js');
const quota = await import('../pai/quota.js');
const live = await import('../pai/live.js');
const attrMod = await import('../pai/attribution-live.js');
const createCloudRouter = cloud.default;

async function start() {
  const app = express();
  app.use(express.json());
  const fakeStore = { queryRange: vi.fn(async () => ({ series: [] })) };
  app.use(createCloudRouter({
    ensureSettings: () => ({ cloudAccounts: [] }), saveSettings: () => {},
    getTsdbStore: () => fakeStore,
  }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

const QUOTAS = [
  { quotaId: 'q-a', name: 'ai_pai_quota', gpuType: 'GP7V', gpuSpec: 'GP7V', gpuMemory: 96, allocatableGpu: 96, resourceGroupIds: ['lingj1yz91qieqpm'], resourceType: 'Lingjun' },
  { quotaId: 'q-b', name: 'Experiment', gpuType: 'GU7E', gpuSpec: 'A100-80G', gpuMemory: 80, allocatableGpu: 8, resourceGroupIds: ['lingjnh2q6hk87aj'], resourceType: 'Lingjun' },
  { quotaId: 'q-c', name: 'not-in-list', gpuType: 'X', gpuMemory: null, allocatableGpu: 8 },
  { quotaId: 'q-cpu', name: 'CPU', gpuType: '', gpuMemory: null, allocatableGpu: 0 },
];

const savedEnv = {};
beforeEach(() => {
  for (const k of ['OPENLOG_PAI_QUOTA', 'OPENLOG_PAI_QUOTA_IDS', 'OPENLOG_PAI_REGION', 'OPENLOG_DEMO']) savedEnv[k] = process.env[k];
  delete process.env.OPENLOG_DEMO;
  process.env.OPENLOG_PAI_QUOTA = 'q-a';
  process.env.OPENLOG_PAI_QUOTA_IDS = 'q-a,q-b';
  quota.listQuotas.mockResolvedValue({ ok: true, quotas: QUOTAS, total: QUOTAS.length });
  live.getLiveSnapshot.mockResolvedValue({ ok: true, nodes: [], cards: [], summary: {} });
  attrMod.getAttribution.mockResolvedValue({ ok: true, summary: {}, byWorkload: [], byUser: [] });
  live.credentialsFromEnv.mockReturnValue({ accessKeyId: 'ak', accessKeySecret: 'sk' });
  quota.listQuotaWorkloads.mockResolvedValue({ ok: true, workloads: [], total: 0 });
});
afterEach(() => {
  for (const k of Object.keys(savedEnv)) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  vi.clearAllMocks();
});

describe('GET /api/cloud/aliyun/quotas', () => {
  it('只返回白名单 ∩ GPU>0；字段齐全；isDefault 恰好一个', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/quotas`);
    const body = await res.json();
    await h.close();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.quotas.map((q) => q.id)).toEqual(['q-a', 'q-b']);
    expect(body.quotas[0]).toMatchObject({ id: 'q-a', name: 'ai_pai_quota', gpuType: 'GP7V', gpuMemory: 96, cards: 96, isDefault: true });
    expect(body.quotas[1]).toMatchObject({ id: 'q-b', name: 'Experiment', gpuType: 'GU7E', gpuSpec: 'A100-80G', gpuMemory: 80, cards: 8, isDefault: false, resourceGroupIds: ['lingjnh2q6hk87aj'], resourceType: 'Lingjun' });
    expect(body.quotas[0].resourceGroupIds).toEqual(['lingj1yz91qieqpm']);
    expect(body.quotas.filter((q) => q.isDefault)).toHaveLength(1);
  });

  it('只有 OPENLOG_PAI_QUOTA（无 IDS）→ 列表只含它（3011 兼容）', async () => {
    delete process.env.OPENLOG_PAI_QUOTA_IDS;
    const h = await start();
    const body = await (await fetch(`${h.base}/api/cloud/aliyun/quotas`)).json();
    await h.close();
    expect(body.quotas.map((q) => q.id)).toEqual(['q-a']);
    expect(body.quotas[0].isDefault).toBe(true);
  });

  it('ListQuotas 失败 → 502 JSON（不是 500 崩）', async () => {
    quota.listQuotas.mockResolvedValue({ ok: false, error: 'boom', code: 'Throttling' });
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/quotas`);
    const body = await res.json();
    await h.close();
    expect(res.status).toBe(502);
    expect(body).toMatchObject({ ok: false, code: 'Throttling' });
    expect(body.error).toContain('boom');
  });

  it('无云凭证 → 409 NO_CREDENTIALS', async () => {
    live.credentialsFromEnv.mockReturnValue(null);
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/quotas`);
    const body = await res.json();
    await h.close();
    expect(res.status).toBe(409);
    expect(body.code).toBe('NO_CREDENTIALS');
  });

  it('空白名单 → 200 + 空数组（不报错）', async () => {
    delete process.env.OPENLOG_PAI_QUOTA; delete process.env.OPENLOG_PAI_QUOTA_IDS;
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/quotas`);
    const body = await res.json();
    await h.close();
    expect(res.status).toBe(200);
    expect(body.quotas).toEqual([]);
  });
});

describe('live / attribution 的 ?quotaId=', () => {
  it('★ live：传 q-b → getLiveSnapshot 收到 q-b（不是 env 的 q-a）', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/live?quotaId=q-b`);
    await res.json();
    await h.close();
    expect(res.status).toBe(200);
    expect(live.getLiveSnapshot).toHaveBeenCalledWith(expect.objectContaining({ quotaId: 'q-b' }));
  });

  it('★ attribution：传 q-b → getAttribution 收到 q-b', async () => {
    const h = await start();
    await fetch(`${h.base}/api/cloud/aliyun/attribution?quotaId=q-b`);
    await h.close();
    expect(attrMod.getAttribution).toHaveBeenCalledWith(expect.objectContaining({ quotaId: 'q-b' }));
  });

  it('没传 quotaId → 默认配额（env 单值 q-a）', async () => {
    const h = await start();
    await fetch(`${h.base}/api/cloud/aliyun/live`);
    await h.close();
    expect(live.getLiveSnapshot).toHaveBeenCalledWith(expect.objectContaining({ quotaId: 'q-a' }));
  });

  it('★ 不在白名单 → 400 QUOTA_NOT_ALLOWED（ok:false / code / error），且不调上游', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/live?quotaId=q-c`);
    const body = await res.json();
    await h.close();
    expect(res.status).toBe(400);
    expect(body).toMatchObject({ ok: false, code: 'QUOTA_NOT_ALLOWED' });
    expect(body.error).toContain('q-c');
    expect(live.getLiveSnapshot).not.toHaveBeenCalled();
  });

  it('★ attribution 同样：不在白名单 → 400，不调上游', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/attribution?quotaId=q-c`);
    const body = await res.json();
    await h.close();
    expect(res.status).toBe(400);
    expect(body.code).toBe('QUOTA_NOT_ALLOWED');
    expect(attrMod.getAttribution).not.toHaveBeenCalled();
  });

  it('★ 重复 quotaId（数组）→ 400', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/live?quotaId=q-a&quotaId=q-b`);
    const body = await res.json();
    await h.close();
    expect(res.status).toBe(400);
    expect(body.code).toBe('QUOTA_NOT_ALLOWED');
  });
});

describe('源码守卫：live / attribution 不得再走 env-first', () => {
  it('这两个路由块里不再出现 OPENLOG_PAI_QUOTA || req.query.quotaId', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../routes/cloud.js', import.meta.url), 'utf8');
    const block = (startText) => {
      const i = src.indexOf(startText);
      const j = src.indexOf('\n  });', i);
      return src.slice(i, j);
    };
    for (const route of ["'/api/cloud/aliyun/live'", "'/api/cloud/aliyun/attribution'"]) {
      const b = block(route);
      expect(b, `${route} 不应再有 env-first`).not.toMatch(/process\.env\.OPENLOG_PAI_QUOTA\s*\|\|\s*req\.query\.quotaId/);
      expect(b).toContain('resolveQuota');
    }
  });
});

describe('usage-daily 的 quotaId（第 2 步）', () => {
  it('带 quotaId=q-b → 200 且响应带 quotaId', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/usage-daily?days=1&quotaId=q-b`);
    const body = await res.json();
    await h.close();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.quotaId).toBe('q-b');
  });

  it('★ 不在白名单的 quotaId → 400 QUOTA_NOT_ALLOWED', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/usage-daily?quotaId=q-c`);
    const body = await res.json();
    await h.close();
    expect(res.status).toBe(400);
    expect(body).toMatchObject({ ok: false, code: 'QUOTA_NOT_ALLOWED' });
  });
});

describe('第 3 步：其余 5 个路由吃 ?quotaId=（resolveQuota）', () => {
  const routes = [
    ['GET', '/api/cloud/aliyun/digest'],
    ['POST', '/api/cloud/aliyun/schedule/plan'],
    ['GET', '/api/cloud/aliyun/culler-status'],
    ['POST', '/api/cloud/aliyun/batch-culler'],
    ['GET', '/api/cloud/aliyun/forecast'],
  ];
  for (const [method, path] of routes) {
    it(`${path} 白名单外 quotaId → 400 QUOTA_NOT_ALLOWED`, async () => {
      const h = await start();
      const res = await fetch(`${h.base}${path}?quotaId=q-c`, { method, ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}) });
      const body = await res.json();
      await h.close();
      expect(res.status).toBe(400);
      expect(body).toMatchObject({ ok: false, code: 'QUOTA_NOT_ALLOWED' });
    });
  }

  it('digest：?quotaId=q-b → getAttribution 收到 q-b', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/digest?quotaId=q-b`);
    await res.json();
    await h.close();
    expect(attrMod.getAttribution).toHaveBeenCalledWith(expect.objectContaining({ quotaId: 'q-b' }));
  });

  it('culler-status：?quotaId=q-b → listQuotaWorkloads 收到 q-b', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/culler-status?quotaId=q-b`);
    await res.json();
    await h.close();
    expect(res.status).toBe(200);
    expect(quota.listQuotaWorkloads).toHaveBeenCalledWith(expect.objectContaining({ quotaId: 'q-b' }));
  });

  it('forecast：?quotaId=q-b → getAttribution 收到 q-b', async () => {
    live.getLiveSnapshot.mockResolvedValue({ ok: true, totalCards: 8, allocatedCards: 8, nodes: [], cards: [], summary: {} });
    const h = await start();
    await fetch(`${h.base}/api/cloud/aliyun/forecast?quotaId=q-b`);
    await h.close();
    expect(attrMod.getAttribution).toHaveBeenCalledWith(expect.objectContaining({ quotaId: 'q-b' }));
  });

  it('源码守卫：cloud.js 不再有 env-first 的 quotaId 写法（7 处全改完）', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../routes/cloud.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/process\.env\.OPENLOG_PAI_QUOTA\s*\|\|\s*req\.query\.quotaId/);
  });
});

describe('第 3 步：日报按配额（/reports 按 quotaId 过滤）', () => {
  it('/reports 白名单外 → 400', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/api/cloud/aliyun/reports?quotaId=q-c`);
    const body = await res.json();
    await h.close();
    expect(res.status).toBe(400);
    expect(body.code).toBe('QUOTA_NOT_ALLOWED');
  });
});
