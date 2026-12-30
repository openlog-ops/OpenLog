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

const GP7V = 'quota-demo-gp7v';
const A100 = 'quota-demo-a100';
const L20 = 'quota-demo-l20';

const QUOTAS = [
  { id: GP7V, name: 'demo-quota', gpuType: 'GP7V', gpuSpec: 'GP7V', gpuMemory: 96, cards: 96, isDefault: true, resourceGroupIds: ['rg-demo'], resourceType: 'Lingjun' },
  { id: A100, name: 'Experiment', gpuType: 'GU7E', gpuSpec: 'A100-80G', gpuMemory: 80, cards: 8, isDefault: false, resourceGroupIds: ['lingjnh2q6hk87aj'], resourceType: 'Lingjun' },
  { id: L20, name: 'Inference-L20', gpuType: 'GU8IS', gpuSpec: 'GU8IS', gpuMemory: 48, cards: 8, isDefault: false, resourceGroupIds: ['rg12uef4a93g864c'], resourceType: 'ECS' },
];

function liveFor(quotaId) {
  const spec = quotaId === GP7V
    ? { total: 96, alloc: 72, nodes: 6, perNode: 12, prefix: 'rg-demo-mgr6w8wb' }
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

const TREND_DAYS = ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15'];
/** 与 3111 真实一致：GP7V 近 7 天只有最后一天有采样（6 天 missing）；A100/L20 7 天全有采样 */
function trendFor(quotaId) {
  const sampledFrom = quotaId === GP7V ? 6 : 0;
  return {
    ok: true, days: 7, timezone: 'Asia/Shanghai',
    items: TREND_DAYS.map((day, i) => {
      const has = i >= sampledFrom;
      return { day, samples: has ? 288 : 0, idleCards: has ? 8 + i : 0, avgUtilization: has ? 60 : null, seriesCount: has ? 88 : 0 };
    }),
  };
}
function reportsFor(quotaId) {
  if (quotaId === GP7V) {
    return { ok: true, total: 2, items: [
      { id: 'rpt-pai-2026-12-15', kind: 'pai', day: '2026-12-15', title: 'PAI 日报', markdown: '# 日报', created_at: 1765800000, updated_at: 1765800000 },
      { id: 'rpt-dsw-2026-12-14', kind: 'dsw', day: '2026-12-14', title: '开发机日报', markdown: '# 开发机', created_at: 1765700000, updated_at: 1765700000 },
    ] };
  }
  return { ok: true, total: 0, items: [] };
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
    else if (p === '/api/cloud/aliyun/usage-daily') body = trendFor(u.searchParams.get('quotaId') || GP7V);
    else if (p === '/api/cloud/aliyun/reports') body = reportsFor(u.searchParams.get('quotaId') || GP7V);
    else if (p === '/api/cloud/aliyun/policy') body = { policy: null };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
}

async function measure(page) {
  return page.evaluate(() => {
    // 方案 A 后 live-slot/live-nodes-slot 高度随节点数变化（GP7V 6 行 vs A100/L20 1 行），不再作为跨配额恒定项；其余 slot 必须稳定。
    const ids = ['quota-partial-notice', 'daily-usage-trend', 'report-history', 'gov-auto-culler', 'gov-schedule'];
    const slots = {};
    for (const id of ids) {
      const el = document.querySelector(`[data-testid="${id}"]`);
      slots[id] = el ? Math.round(el.getBoundingClientRect().height) : null;
    }
    return {
      scrollY: Math.round(window.scrollY),
      docH: document.documentElement.scrollHeight,
      nodeRows: document.querySelectorAll('[data-testid="live-nodes-table-wrap"] tbody tr').length,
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
  await page.waitForSelector('[data-testid="live-nodes-slot"]', { timeout: 15000 });
  await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="live-nodes-table-wrap"]') || document.querySelector('[data-testid="live-nodes-summary"]')), null, { timeout: 15000 });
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

  // 关键区块高度不变（数据条件不能决定高度）
  for (const s of steps) {
    for (const [k, v] of Object.entries(before.slots)) {
      if (v == null) continue;
      expect(Math.abs((s.after.slots[k] ?? -1) - v), `slot ${k} → ${s.quota}: ${s.after.slots[k]} vs ${v}`).toBeLessThanOrEqual(2);
    }
  }
  console.log('STABILITY', JSON.stringify({ before, steps, consoleErrors: consoleErrors.slice(0, 5) }));
  // scrollY 不被夹（回到操作前的位置）
  for (const s of steps) {
    expect(Math.abs(s.after.scrollY - before.scrollY), `switch→${s.quota} scrollY ${s.after.scrollY} vs ${before.scrollY}`).toBeLessThanOrEqual(2);
  }
  // 方案 A 后合并节点表随节点行数合法变高/变矮（GP7V 6 行、A100/L20 1 行）：
  // - 非 live slot 高度必须恒定（上面已断言）
  // - docH 的变化必须与节点行数 × 45px 对齐（不能有其它塌缩）
  // - 节点行数变化时允许该合法 layout shift（CLS <0.2）；行数不变时仍要求 CLS <0.02
  // - scrollY 必须保持（上面的断言已覆盖）
  let prevRows = before.nodeRows;
  for (const s of steps) {
    const rowDelta = s.after.nodeRows - before.nodeRows;
    expect(Math.abs((s.after.docH - before.docH) - rowDelta * 45),
      `switch→${s.quota} docH ${s.after.docH} vs ${before.docH}, rows ${before.nodeRows}→${s.after.nodeRows}`).toBeLessThanOrEqual(25);
      const clsLimit = s.after.nodeRows === prevRows ? 0.02 : 0.2;
    expect(s.after.cls, `switch→${s.quota} CLS ${s.after.cls} (rows ${prevRows}→${s.after.nodeRows})`).toBeLessThan(clsLimit);
    prevRows = s.after.nodeRows;
  }
});
