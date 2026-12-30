/** #419/#420 表格查询契约：recent-jobs/reports/workloads 服务端分页、排序、筛选、缓存与越界。 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import http from 'node:http';

const mocks = vi.hoisted(() => ({
  getJob: vi.fn(), getPodLogs: vi.fn(), getJobPagedLogs: vi.fn(), getJobEvents: vi.fn(), getJobMetrics: vi.fn(), stopJob: vi.fn(),
  listJobs: vi.fn(), listQuotaWorkloads: vi.fn(), getQuota: vi.fn(), listNodes: vi.fn(), listNodePods: vi.fn(), listQuotas: vi.fn(),
  resolveQuotaGpuType: vi.fn(), listDailyReports: vi.fn(), saveDailyReport: vi.fn(), getDailyReport: vi.fn(),
}));
vi.mock('../pai/dlc.js', () => ({ getJob: mocks.getJob, getJobEvents: mocks.getJobEvents, getJobMetrics: mocks.getJobMetrics, stopJob: mocks.stopJob, getJobPagedLogs: mocks.getJobPagedLogs, getPodLogs: mocks.getPodLogs, listJobs: mocks.listJobs }));
vi.mock('../pai/quota.js', () => ({ getQuota: mocks.getQuota, listNodes: mocks.listNodes, listNodePods: mocks.listNodePods, listQuotaWorkloads: mocks.listQuotaWorkloads, listQuotas: mocks.listQuotas }));
vi.mock('../pai/priority-rules.js', () => ({ resolveQuotaGpuType: mocks.resolveQuotaGpuType }));
vi.mock('../pai/reports-store.js', () => ({ saveDailyReport: mocks.saveDailyReport, todayBeijing: () => '2026-12-24', listDailyReports: mocks.listDailyReports, getDailyReport: mocks.getDailyReport }));
import createCloudRouter from '../routes/cloud.js';

async function start() {
  const app = express(); app.use(express.json());
  app.use(createCloudRouter({ ensureSettings: () => ({ cloudAccounts: [] }), saveSettings: () => {} }));
  const server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}
const mkJobs = (n = 25) => Array.from({ length: n }, (_, i) => ({
  JobId: `dlc-${String(i).padStart(2, '0')}`, DisplayName: i % 5 === 0 ? `alpha-${String(i).padStart(2, '0')}` : `job-${String(i).padStart(2, '0')}`,
  Status: i % 3 === 0 ? 'Failed' : 'Succeeded', RequestGPU: (i % 4) + 1,
  GmtCreateTime: `2026-12-${String((i % 20) + 1).padStart(2, '0')}T00:00:00Z`,
  GmtFinishTime: i % 2 === 0 ? `2026-12-${String((i % 20) + 1).padStart(2, '0')}T00:10:00Z` : null,
}));
beforeEach(() => {
  process.env.ALIBABA_CLOUD_ACCESS_KEY_ID = 'test-ak'; process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET = 'test-sk';
  process.env.OPENLOG_PAI_QUOTA = 'q-gp7v'; process.env.OPENLOG_PAI_REGION = 'cn-wulanchabu'; process.env.OPENLOG_PAI_JOB_WORKSPACE = 'ws-test';
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.listDailyReports.mockResolvedValue({ ok: true, items: [], total: 0, matched: 0 });
});

describe('recent-jobs 服务端查询契约', () => {
  it('跨快照过滤/排序后再分页：Failed + name asc + totalCount/matchedCount/hasMore/details', async () => {
    mocks.listJobs.mockResolvedValue({ ok: true, totalCount: 25, jobs: mkJobs(25) });
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/recent-jobs?pageSize=10&pageNumber=1&sort=name&order=asc&status=Failed`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(b.ok).toBe(true);
      expect(b.totalCount).toBe(25);
      expect(b.complete).toBe(true);
      expect(b.sort).toBe('name'); expect(b.order).toBe('asc'); expect(b.status).toBe('Failed');
      expect(b.matchedCount).toBe(9);
      expect(b.hasMore).toBe(false);
      expect(b.jobs).toHaveLength(9);
      expect(b.jobs.every((j) => j.status === 'Failed')).toBe(true);
      expect(b.jobs.map((j) => j.name)).toEqual([...b.jobs.map((j) => j.name)].sort((x, y) => x.localeCompare(y, 'zh-Hans-CN', { numeric: true })));
      expect(mocks.listJobs).toHaveBeenCalledTimes(1);
      expect(mocks.listJobs).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws-test', showOwn: false, pageNumber: 1 }));
      // 第 2 页（每页 5）返回后续 4 条，hasMore=false；超过末页回夹到最后页
      const p2 = await (await fetch(`${h.base}/api/cloud/aliyun/recent-jobs?pageSize=5&pageNumber=2&sort=name&order=asc&status=Failed`)).json();
      expect(p2.pageNumber).toBe(2); expect(p2.jobs).toHaveLength(4); expect(p2.hasMore).toBe(false);
      const clamped = await (await fetch(`${h.base}/api/cloud/aliyun/recent-jobs?pageSize=5&pageNumber=99&sort=name&order=asc&status=Failed`)).json();
      expect(clamped.pageNumber).toBe(2); expect(clamped.jobs).toHaveLength(4);
    } finally { await h.close(); }
  });

  it('字段搜索 q 仅匹配名称/ID；状态别名 Cancelled→Canceled；未知 sort/status/order 返回 400', async () => {
    mocks.listJobs.mockResolvedValue({ ok: true, totalCount: 4, jobs: [
      { JobId: 'dlc-a', DisplayName: 'alpha run', Status: 'Succeeded', RequestGPU: 1, GmtCreateTime: '2026-12-01T00:00:00Z' },
      { JobId: 'dlc-b', DisplayName: 'beta run', Status: 'Cancelled', RequestGPU: 2, GmtCreateTime: '2026-12-02T00:00:00Z' },
      { JobId: 'dlc-c', DisplayName: 'gamma', Status: 'Failed', RequestGPU: 3, GmtCreateTime: '2026-12-03T00:00:00Z' },
      { JobId: 'dlc-d', DisplayName: 'delta', Status: 'Succeeded', RequestGPU: 4, GmtCreateTime: '2026-12-04T00:00:00Z' },
    ] });
    const h = await start();
    try {
      const q = await (await fetch(`${h.base}/api/cloud/aliyun/recent-jobs?q=BETA`)).json();
      expect(q.jobs.map((j) => j.id)).toEqual(['dlc-b']); expect(q.matchedCount).toBe(1);
      const c = await (await fetch(`${h.base}/api/cloud/aliyun/recent-jobs?status=Cancelled`)).json();
      expect(c.jobs.map((j) => j.id)).toEqual(['dlc-b']); expect(c.status).toBe('Canceled');
      expect((await fetch(`${h.base}/api/cloud/aliyun/recent-jobs?sort=nope`)).status).toBe(400);
      expect((await fetch(`${h.base}/api/cloud/aliyun/recent-jobs?status=nope`)).status).toBe(400);
      expect((await fetch(`${h.base}/api/cloud/aliyun/recent-jobs?order=sideways`)).status).toBe(400);
    } finally { await h.close(); }
  });

  it('短缓存 + 翻页不重复打上游；请求参数变化共享同一次快照读取（cached 标记）', async () => {
    mocks.listJobs.mockResolvedValue({ ok: true, totalCount: 3, jobs: mkJobs(3) });
    const h = await start();
    try {
      const a = await (await fetch(`${h.base}/api/cloud/aliyun/recent-jobs?pageSize=2&sort=time&order=desc`)).json();
      const b = await (await fetch(`${h.base}/api/cloud/aliyun/recent-jobs?pageSize=2&pageNumber=2&sort=time&order=desc`)).json();
      expect(mocks.listJobs).toHaveBeenCalledTimes(1);
      expect(a.cached).toBe(false); expect(b.cached).toBe(true);
      expect(a.pageNumber).toBe(1); expect(a.jobs).toHaveLength(2); expect(a.hasMore).toBe(true);
      expect(b.pageNumber).toBe(2); expect(b.jobs).toHaveLength(1); expect(b.hasMore).toBe(false);
    } finally { await h.close(); }
  });

  it('快照未读全 complete=false、totalCount=null（不冒充全局）', async () => {
    mocks.listJobs.mockResolvedValue({ ok: true, totalCount: 500, jobs: mkJobs(3) });
    const h = await start();
    try {
      const b = await (await fetch(`${h.base}/api/cloud/aliyun/recent-jobs`)).json();
      expect(b.complete).toBe(false); expect(b.totalCount).toBeNull(); expect(b.fetchedCount).toBe(3); expect(b.matchedCount).toBe(3);
    } finally { await h.close(); }
  });
});

describe('reports 服务端查询契约', () => {
  it('透传 q/kind/sort/order/limit/offset 并返回 matched/分页元数据', async () => {
    mocks.listDailyReports.mockResolvedValue({ ok: true, items: [{ id: 'r1', kind: 'pai' }], total: 42, matched: 42 });
    const h = await start();
    try {
      const r = await fetch(`${h.base}/api/cloud/aliyun/reports?kind=pai&q=alpha&sort=day&order=asc&limit=20&offset=40`);
      const b = await r.json();
      expect(r.status).toBe(200);
      expect(mocks.listDailyReports).toHaveBeenCalledWith(expect.objectContaining({ kind: 'pai', q: 'alpha', sort: 'day', order: 'asc', limit: 20, offset: 40 }));
      expect(b).toMatchObject({ ok: true, matched: 42, limit: 20, offset: 40, sort: 'day', order: 'asc', q: 'alpha' });
      expect(b.items).toHaveLength(1);
      expect((await fetch(`${h.base}/api/cloud/aliyun/reports?sort=name`)).status).toBe(400);
      expect((await fetch(`${h.base}/api/cloud/aliyun/reports?order=up`)).status).toBe(400);
    } finally { await h.close(); }
  });
});

describe('workloads 有界快照契约', () => {
  const bodyWl = [{ id: 'dlc-1', name: 'dlc one', type: 'dlc', status: 'Running', gpuCards: 16, queuePosition: null, user: 'u1' }];
  it('complete=true 返回 limit=1000/fetchedCount/totalCount', async () => {
    mocks.listQuotaWorkloads.mockResolvedValue({ ok: true, workloads: bodyWl, body: { Workloads: bodyWl, TotalCount: 1 } });
    const h = await start();
    try {
      const b = await (await fetch(`${h.base}/api/cloud/aliyun/workloads`)).json();
      expect(b).toMatchObject({ ok: true, complete: true, limit: 1000, fetchedCount: 1, totalCount: 1 });
      expect(b.workloads).toHaveLength(1);
    } finally { await h.close(); }
  });
  it('complete=false 时 totalCount=null、fetchedCount 为已加载数', async () => {
    mocks.listQuotaWorkloads.mockResolvedValue({ ok: true, workloads: bodyWl, body: { Workloads: bodyWl, TotalCount: 5 } });
    const h = await start();
    try {
      const b = await (await fetch(`${h.base}/api/cloud/aliyun/workloads`)).json();
      expect(b.complete).toBe(false); expect(b.totalCount).toBeNull(); expect(b.fetchedCount).toBe(1); expect(b.limit).toBe(1000);
    } finally { await h.close(); }
  });
});
