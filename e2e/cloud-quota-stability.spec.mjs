/**
 * 云服务页 · 切换配额稳定性（可重复）
 *
 * d24 在 3111 实测：切换配额时 scrollY 被夹（500 → 759 → 454）、CLS 0.16~0.33、
 * 文档高度 2037 → 1752 → 1609。这个测试把当时的现象固化成断言：
 *   · 切换后 scrollY 不变（操作前 500）
 *   · 切换期间 layout-shift 累计 CLS 接近 0
 *   · 文档高度 / 关键容器高度不塌缩
 * 不依赖真实 PAI：所有 /api 用 route 拦截，配额数据/节点数按 3111 的真实形状造假数据。
 */
import { test, expect } from '@playwright/test';

const GP7V = 'quotahzg07e59er4';
const A100 = 'quota3s3zexuqgkf';
const L20 = 'quota1jhsveyadfh';

const QUOTAS = [
  { id: GP7V, name: 'ai_pai_quota', gpuType: 'GP7V', gpuSpec: 'GP7V', gpuMemory: 96, cards: 96, isDefault: true, resourceGroupIds: ['lingj1yz91qieqpm'], resourceType: 'Lingjun' },
  { id: A100, name: 'Experiment', gpuType: 'GU7E', gpuSpec: 'A100-80G', gpuMemory: 80, cards: 8, isDefault: false, resourceGroupIds: ['lingjnh2q6hk87aj'], resourceType: 'Lingjun' },
  { id: L20, name: 'Inference-L20', gpuType: 'GU8IS', gpuSpec: 'GU8IS', gpuMemory: 48, cards: 8, isDefault: false, resourceGroupIds: ['rg12uef4a93g864c'], resourceType: 'ECS' },
];

function liveFor(quotaId) {
  const spec = quotaId === GP7V
    ? { total: 96, alloc: 72, nodes: 6, perNode: 12, prefix: 'lingj1yz91qieqpm-mgr6w8wb' }
    : quotaId === A100
      ? { total: 8, alloc: 8, nodes: 1, perNode: 8, prefix: 'lingjnh2q6hk87aj-mg1kru7t5w0tgrf2' }
      : { total: 8, alloc: 8, nodes: 1, perNode: 8, prefix: 'i-0jl3aqsblqwtwa0scjin' };
  const nodes = Array.from({ length: spec.nodes }, (_, i) => ({
    nodeId: `${spec.prefix}${spec.nodes > 1 ? `-x${i}-0` : '-0'}`,
    allocatedCards: spec.perNode,
    sampledCards: spec.perNode,
    zeroUtilCards: i === 1 ? 1 : 0,
    avgUtilization: 50 + i * 5,
  }));
  const zero = nodes.reduce((a, n) => a + n.zeroUtilCards, 0);
  return {
    ok: true, source: 'cms', quotaId,
    credential: { accessKeyIdMasked: 'LTAI5t***', isSts: false },
    allocatedCards: spec.alloc, totalCards: spec.total, utilizationPercent: 70,
    stale: false, dataAgeMinutes: 2, thresholdMinutes: 10,
    window: { startTime: '2026-12-15T10:00:00.000Z', endTime: '2026-12-15T11:00:00.000Z', period: 300 },
    summary: { nodeCount: nodes.length, allocatedCardsSum: spec.alloc, sampledCards: spec.alloc, zeroUtilCards: zero, zeroUtilRatio: 3 },
    waste: { zeroUtilCards: zero, effectiveIdleCards: 3.2 },
    nodes, cards: [], cached: false,
  };
}

async function mockApi(page) {
  // 只拦真正的接口调用（**/api/** 会把 /src/api/client.ts 也拦成 JSON）
  await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    let body = { ok: true };
    if (p === '/api/auth/me') body = { user: { id: 'u1', username: 'admin', displayName: '管理员', role: 'root' }, isRoot: true, permissions: ['cloud.view', 'cloud.operate'], kind: 'user' };
    else if (p === '/api/cloud/aliyun/quotas') body = { ok: true, quotas: QUOTAS };
    else if (p === '/api/cloud/aliyun/state') body = { available: false };
    else if (p === '/api/cloud/aliyun/live') body = liveFor(u.searchParams.get('quotaId') || GP7V);
    else if (p === '/api/cloud/aliyun/usage-daily') body = { ok: true, days: 7, items: [] };
    else if (p === '/api/cloud/aliyun/reports') body = { ok: true, items: [], total: 0 };
    else if (p === '/api/cloud/aliyun/policy') body = { policy: null };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
}

async function measure(page) {
  return page.evaluate(() => {
    const ids = ['quota-partial-notice', 'live-slot', 'live-nodes-slot', 'daily-usage-trend', 'report-history', 'gov-auto-culler', 'gov-schedule'];
    const slots = {};
    for (const id of ids) {
      const el = document.querySelector(`[data-testid="${id}"]`);
      slots[id] = el ? Math.round(el.getBoundingClientRect().height) : null;
    }
    return {
      scrollY: Math.round(window.scrollY),
      docH: document.documentElement.scrollHeight,
      slots,
      cls: window.__cls ? Math.round(window.__cls * 1e4) / 1e4 : 0,
      shifts: window.__shifts || [],
    };
  });
}

async function resetCls(page) {
  await page.evaluate(() => {
    window.__cls = 0;
    window.__shifts = [];
    if (!window.__obs) {
      window.__obs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.hadRecentInput) continue;
          window.__cls += e.value;
          const src = (e.sources || []).map((x) => {
            const n = x.node;
            if (!n) return null;
            const t = n.getAttribute && (n.getAttribute('data-testid') || n.getAttribute('class'));
            return `${n.tagName}${t ? '[' + String(t).slice(0, 40) + ']' : ''}`;
          }).filter(Boolean).slice(0, 4);
          window.__shifts.push({ v: Math.round(e.value * 1e3) / 1e3, t: Math.round(e.startTime), src });
        }
      });
      window.__obs.observe({ type: 'layout-shift', buffered: false });
    }
  });
}

test('云服务：切换配额不跳滚动 / 无明显 layout shift / 高度不塌缩', async ({ page }) => {
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  // AuthGate：没有 openlog_token 会停在登录页 → 注入一个假 token（/api/auth/me 也被拦截成管理员）
  await page.addInitScript(() => { window.localStorage.setItem('openlog_token', 'e2e-token'); });
  await mockApi(page);
  await page.goto(`http://127.0.0.1:5179/cloud?quota=${GP7V}`);
  await page.waitForSelector('[data-testid="quota-selector"]');
  await page.waitForFunction(() => document.body.textContent?.includes('一次都没算的卡'), null, { timeout: 15000 });
  await page.waitForTimeout(600);

  await page.evaluate(() => window.scrollTo(0, 500));
  await page.waitForTimeout(150);
  const before = await measure(page);

  const steps = [];
  for (const q of [A100, L20, GP7V]) {
    await resetCls(page);
    await page.selectOption('[data-testid="quota-selector"]', q);
    await page.waitForTimeout(1200);
    const after = await measure(page);
    steps.push({ quota: q, after });
  }

  console.log('STABILITY', JSON.stringify({ before, steps, consoleErrors: consoleErrors.slice(0, 5) }));
  // scrollY 不被夹（回到操作前的位置）
  for (const s of steps) {
    expect(Math.abs(s.after.scrollY - before.scrollY), `switch→${s.quota} scrollY ${s.after.scrollY} vs ${before.scrollY}`).toBeLessThanOrEqual(2);
  }
  // CLS 接近 0
  for (const s of steps) {
    expect(s.after.cls, `switch→${s.quota} CLS ${s.after.cls}`).toBeLessThan(0.01);
  }
  // 文档高度不塌缩（允许小幅差异）
  for (const s of steps) {
    expect(Math.abs(s.after.docH - before.docH), `switch→${s.quota} docH ${s.after.docH} vs ${before.docH}`).toBeLessThanOrEqual(24);
  }
});
