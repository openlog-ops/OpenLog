/**
 * P1-2：digest-scheduler 多配额 —— 白名单逐配额生成 / 落库带 quota / state 按 (date, quota)。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../attribution-live.js', () => ({ getAttribution: vi.fn() }));
vi.mock('../reports-store.js', () => ({ saveDailyReport: vi.fn(async () => ({ ok: true })) }));

const QUIET = { log: () => {}, warn: () => {}, info: () => {} };
const ymdNow = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const hourNow = () => new Date(Date.now() + 8 * 3600_000).getUTCHours();

let dir, live, store, mod;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pai-digest-mq-'));
  process.env.OPENLOG_PAI_QUOTA_IDS = 'q1,q2,q3';
  process.env.OPENLOG_PAI_QUOTA = 'q1';
  process.env.OPENLOG_PAI_DIGEST_HOUR = String(hourNow());
  delete process.env.OPENLOG_PAI_DIGEST_WEBHOOK;
  vi.resetModules();
  live = await import('../attribution-live.js');
  store = await import('../reports-store.js');
  live.getAttribution.mockResolvedValue({ ok: true, window: {}, cached: false, allocatedCards: 8, totalCards: 8, utilizationPercent: 50, waste: { zeroUtilCards: 1 }, summary: { sampledCards: 8 } });
  mod = await import('../digest-scheduler.js');
});
afterEach(() => {
  delete process.env.OPENLOG_PAI_QUOTA_IDS;
  delete process.env.OPENLOG_PAI_QUOTA;
  delete process.env.OPENLOG_PAI_DIGEST_HOUR;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  vi.clearAllMocks();
});

describe('★ P1-2 digest-scheduler 多配额', () => {
  it('3 配额都生成：getAttribution 各一次；saveDailyReport 带各自 quota + defaultQuota', async () => {
    const s = mod.createDigestScheduler({ dataDir: dir, logger: QUIET });
    const r = await s.runOnce({ force: true });
    expect(r.ok).toBe(true);
    expect(r.results).toHaveLength(3);
    expect(live.getAttribution.mock.calls.map((c) => c[0].quotaId).sort()).toEqual(['q1', 'q2', 'q3']);
    const saved = store.saveDailyReport.mock.calls.map((c) => c[0]);
    expect(saved).toHaveLength(3);
    expect(saved.map((x) => x.quota).sort()).toEqual(['q1', 'q2', 'q3']);
    for (const x of saved) expect(x.defaultQuota).toBe('q1');
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'pai-digest-last-sent.json'), 'utf8'));
    expect(Object.keys(state.quotas).sort()).toEqual(['q1', 'q2', 'q3']);
    expect(state.quotas.q2.ymd).toBe(ymdNow());
  });

  it('同配额同天不重复：第二次 runOnce 直接跳过，不再调 getAttribution', async () => {
    const s = mod.createDigestScheduler({ dataDir: dir, logger: QUIET });
    await s.runOnce({ force: true });
    const n = live.getAttribution.mock.calls.length;
    const r2 = await s.runOnce();
    expect(r2.skipped).toBe(true);
    expect(live.getAttribution.mock.calls.length).toBe(n);
  });

  it('★ 旧 state（顶层 ymd、无 quotas）→ 视为默认配额已发过，其余配额仍生成', async () => {
    fs.writeFileSync(path.join(dir, 'pai-digest-last-sent.json'), JSON.stringify({ ymd: ymdNow(), at: 'old', sent: false }));
    const s = mod.createDigestScheduler({ dataDir: dir, logger: QUIET });
    const r = await s.runOnce();
    expect(r.ok).toBe(true);
    const called = live.getAttribution.mock.calls.map((c) => c[0].quotaId).sort();
    expect(called).toEqual(['q2', 'q3']);    // q1（默认）已发过被跳过
  });

  it('单配额 env（只有 OPENLOG_PAI_QUOTA）→ 只生成 1 份，行为不变', async () => {
    delete process.env.OPENLOG_PAI_QUOTA_IDS;
    vi.resetModules();
    const live2 = await import('../attribution-live.js');
    const mod2 = await import('../digest-scheduler.js');
    live2.getAttribution.mockResolvedValue({ ok: true, window: {}, cached: false, allocatedCards: 8, totalCards: 8, utilizationPercent: 50, waste: { zeroUtilCards: 1 }, summary: { sampledCards: 8 } });
    const s = mod2.createDigestScheduler({ dataDir: dir, logger: QUIET });
    const r = await s.runOnce({ force: true });
    expect(r.ok).toBe(true);
    expect(r.quotaId).toBe('q1');
    expect(live2.getAttribution).toHaveBeenCalledTimes(1);
  });
});
