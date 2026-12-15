/**
 * P1-2：开发机日报多配额 —— 逐配额 collectDswUsage / 落库带 quota / state 按 (date, quota)。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../quota.js', () => ({ listQuotaWorkloads: vi.fn(async () => ({ ok: true, workloads: [] })) }));
vi.mock('../dsw.js', () => ({ getIdleInstanceCuller: vi.fn(async () => ({ ok: true, body: { IdleTimeInMinutes: 5 } })) }));
vi.mock('../attribution-live.js', () => ({ getAttribution: vi.fn(async () => ({ ok: true, byWorkload: [] })) }));
vi.mock('../reports-store.js', () => ({ saveDailyReport: vi.fn(async () => ({ ok: true })) }));

const QUIET = { log: () => {}, warn: () => {}, info: () => {} };
const ymdNow = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const hourNow = () => new Date(Date.now() + 8 * 3600_000).getUTCHours();

let dir, quotaMod, store, mod;
const cfg = () => ({ credentials: { accessKeyId: 'a', accessKeySecret: 'b' }, regionId: 'r', quotaId: 'q1', workspaceId: 'ws', webhook: '' });
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pai-dsw-mq-'));
  process.env.OPENLOG_PAI_QUOTA_IDS = 'q1,q2,q3';
  process.env.OPENLOG_PAI_QUOTA = 'q1';
  process.env.OPENLOG_PAI_DSW_REPORT_HOUR = String(hourNow());
  process.env.OPENLOG_PAI_DSW_REPORT_ENABLED = '0'; // 不启动 timer
  vi.resetModules();
  quotaMod = await import('../quota.js');
  store = await import('../reports-store.js');
  mod = await import('../dsw-daily-report.js');
});
afterEach(() => {
  delete process.env.OPENLOG_PAI_QUOTA_IDS;
  delete process.env.OPENLOG_PAI_QUOTA;
  delete process.env.OPENLOG_PAI_DSW_REPORT_HOUR;
  delete process.env.OPENLOG_PAI_DSW_REPORT_ENABLED;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  vi.clearAllMocks();
});

describe('★ P1-2 dsw-daily-report 多配额', () => {
  it('3 配额都生成：listQuotaWorkloads 各一次；save 带 quota + defaultQuota', async () => {
    const r = mod.createDswDailyReporter({ dataDir: dir, logger: QUIET, getConfig: cfg });
    const out = await r.runOnce({ force: true });
    expect(out.ok).toBe(true);
    expect(out.results).toHaveLength(3);
    expect(quotaMod.listQuotaWorkloads.mock.calls.map((c) => c[0].quotaId).sort()).toEqual(['q1', 'q2', 'q3']);
    const saved = store.saveDailyReport.mock.calls.map((c) => c[0]);
    expect(saved).toHaveLength(3);
    expect(saved.map((x) => x.quota).sort()).toEqual(['q1', 'q2', 'q3']);
    for (const x of saved) expect(x.defaultQuota).toBe('q1');
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'pai-dsw-report-last-sent.json'), 'utf8'));
    expect(Object.keys(state.quotas).sort()).toEqual(['q1', 'q2', 'q3']);
  });

  it('同配额同天不重复：第二次 runOnce 直接跳过', async () => {
    const r = mod.createDswDailyReporter({ dataDir: dir, logger: QUIET, getConfig: cfg });
    await r.runOnce({ force: true });
    const n = quotaMod.listQuotaWorkloads.mock.calls.length;
    const out2 = await r.runOnce();
    expect(out2.skipped).toBe(true);
    expect(quotaMod.listQuotaWorkloads.mock.calls.length).toBe(n);
  });

  it('★ 旧 state（顶层 ymd、无 quotas）→ 默认配额视为已发过，其余配额仍生成', async () => {
    fs.writeFileSync(path.join(dir, 'pai-dsw-report-last-sent.json'), JSON.stringify({ ymd: ymdNow(), rows: 0, sent: false }));
    const r = mod.createDswDailyReporter({ dataDir: dir, logger: QUIET, getConfig: cfg });
    const out = await r.runOnce();
    expect(out.ok).toBe(true);
    expect(quotaMod.listQuotaWorkloads.mock.calls.map((c) => c[0].quotaId).sort()).toEqual(['q2', 'q3']);
  });

  it('单配额 env → 只生成 1 份，返回形状与旧版一致', async () => {
    delete process.env.OPENLOG_PAI_QUOTA_IDS;
    vi.resetModules();
    const quota2 = await import('../quota.js');
    const mod2 = await import('../dsw-daily-report.js');
    const r = mod2.createDswDailyReporter({ dataDir: dir, logger: QUIET, getConfig: () => ({ ...cfg(), quotaId: 'q1' }) });
    const out = await r.runOnce({ force: true });
    expect(out.ok).toBe(true);
    expect(out.ymd).toBe(ymdNow());
    expect(quota2.listQuotaWorkloads).toHaveBeenCalledTimes(1);
  });
});
