/**
 * PAI 指标回填（批 2，node 部分）。
 *
 * 要守住的：
 *   1. 只写 ≤ 昨天（今天由采集器实时写）；最多 30 天
 *   2. 按北京时间切窗口
 *   3. 分页函数拿到的点 → 样本（标签 {node,gpu}）
 *   4. 失败可重试（429/5xx/throttle）；失败块不写 done → --resume 会重来
 *   5. dry-run 不写库；resume 跳过已完成
 */
import { describe, it, expect, vi } from 'vitest';
import {
  parseBackfillArgs, backfillDayWindows, samplesFromNodePoints, samplesFromDswDatapoints, isRetryable, runBackfill,
} from '../backfill.js';

describe('parseBackfillArgs', () => {
  it('默认值：days=14 kind=node concurrency=3 period=300', () => {
    const a = parseBackfillArgs([]);
    expect(a).toMatchObject({ days: 14, kind: 'node', dryRun: false, resume: false, concurrency: 3, periodSec: 300 });
  });

  it('--days 30 / --kind / --dry-run / --resume / --concurrency', () => {
    expect(parseBackfillArgs(['--days', '30', '--dry-run', '--resume', '--concurrency', '5']))
      .toMatchObject({ days: 30, kind: 'node', dryRun: true, resume: true, concurrency: 5 });
    expect(parseBackfillArgs(['--days=7', '--kind=dsw'])).toMatchObject({ days: 7, kind: 'dsw' });
  });

  it('days 超过 30 被夹到 30；concurrency 超过 5 夹到 5', () => {
    expect(parseBackfillArgs(['--days', '90']).days).toBe(30);
    expect(parseBackfillArgs(['--concurrency', '99']).concurrency).toBe(5);
  });

  it('非法 kind / 非法 days 报错', () => {
    expect(parseBackfillArgs(['--kind', 'xx']).error).toContain('--kind');
    expect(parseBackfillArgs(['--days', 'abc']).error).toContain('--days');
  });
});

describe('backfillDayWindows：只到昨天', () => {
  it('days=3，now 为北京 12-15 11:00 → 12-12 / 12-13 / 12-14，不含 12-15', () => {
    const now = Date.parse('2026-12-15T03:00:00.000Z');   // 北京 11:00
    const w = backfillDayWindows({ days: 3, nowMs: now });
    expect(w.map((x) => x.day)).toEqual(['2026-12-12', '2026-12-13', '2026-12-14']);
    expect(w.every((x) => !x.day.endsWith('12-15'))).toBe(true);
    // 每个窗口正好 24h，带 Z 的 ISO
    for (const x of w) {
      expect(x.endMs - x.startMs).toBe(86400_000);
      expect(x.startTime).toMatch(/Z$/);
      expect(x.endTime).toMatch(/Z$/);
    }
  });

  it('北京时间 00:30（UTC 前一天 16:30）时，"昨天" 仍然正确', () => {
    const now = Date.parse('2026-12-14T16:30:00.000Z');   // 北京 12-15 00:30
    const w = backfillDayWindows({ days: 1, nowMs: now });
    expect(w[0].day).toBe('2026-12-14');
  });

  it('days 被夹到 30', () => {
    expect(backfillDayWindows({ days: 99, nowMs: Date.parse('2026-12-15T03:00:00.000Z') })).toHaveLength(30);
  });
});

describe('samplesFromNodePoints', () => {
  it('点 → 样本，标签 {node,gpu}，时间用点自带 ts', () => {
    const pts = [
      { ts: 1000, value: 50, dims: { gpu: '0', nodeId: 'n1' } },
      { ts: 1000, value: 0, dims: { gpu: '1' } },
    ];
    const s = samplesFromNodePoints('n1', pts);
    expect(s).toHaveLength(2);
    expect(s[0]).toMatchObject({ name: 'pai_node_gpu_utilization', labels: { node: 'n1', gpu: '0' }, value: 50, timestamp: 1000 });
  });

  it('缺字段的脏点被跳过', () => {
    expect(samplesFromNodePoints('n1', [{ ts: 0, value: 1, dims: { gpu: '0' } }, { ts: 5, value: 'x', dims: { gpu: '0' } }])).toHaveLength(0);
  });
});

describe('isRetryable', () => {
  it('429 / 5xx / Throttling / timeout 可重试；403 不可', () => {
    expect(isRetryable({ ok: false, status: 429 })).toBe(true);
    expect(isRetryable({ ok: false, status: 503 })).toBe(true);
    expect(isRetryable({ ok: false, error: 'Throttling.User' })).toBe(true);
    expect(isRetryable({ ok: false, error: 'Request timeout' })).toBe(true);
    expect(isRetryable({ ok: false, status: 403, error: 'ExplicitDeny' })).toBe(false);
    expect(isRetryable({ ok: true })).toBe(false);
  });
});

describe('runBackfill（DI）', () => {
  const mk = (over = {}) => ({
    days: 2, kind: 'node', concurrency: 2, periodSec: 300,
    listNodes: async () => ['n1', 'n2'],
    queryNode: vi.fn(async ({ node }) => ({
      ok: true,
      points: [{ ts: 1000, value: 10, dims: { gpu: '0', nodeId: node } }],
    })),
    writeSamples: vi.fn(async (s) => ({ written: s.length })),
    state: { done: {} }, persistState: vi.fn(),
    logger: { info() {}, warn() {} }, sleep: async () => {}, now: () => Date.parse('2026-12-15T03:00:00.000Z'),
    ...over,
  });

  it('2 天 × 2 节点 = 4 个单元；dry-run 不写库', async () => {
    const d = mk({ dryRun: true });
    const r = await runBackfill(d);
    expect(r.units).toBe(4);
    expect(r.done).toBe(4);
    expect(r.points).toBe(4);
    expect(d.writeSamples).not.toHaveBeenCalled();
  });

  it('真写：每个单元一次短写入；状态里记 4 个 key', async () => {
    const d = mk();
    const r = await runBackfill(d);
    expect(d.writeSamples).toHaveBeenCalledTimes(4);
    expect(Object.keys(d.state.done)).toHaveLength(4);
    expect(Object.keys(d.state.done)[0]).toMatch(/^node\|2026-12-1[34]\|n[12]$/);
    expect(r.errors).toHaveLength(0);
  });

  it('★ --resume 跳过已完成块（再次跑不再查询）', async () => {
    const d = mk();
    await runBackfill(d);
    const calls1 = d.queryNode.mock.calls.length;
    d.queryNode.mockClear();
    d.resume = true;          // 第二次带 --resume
    const r2 = await runBackfill(d);
    expect(r2.skipped).toBe(4);
    expect(r2.done).toBe(0);
    expect(d.queryNode).toHaveBeenCalledTimes(0);
    expect(calls1).toBe(4);
  });

  it('★ 可重试失败会重试；重试成功不记 error', async () => {
    let n = 0;
    const d = mk({
      days: 1,
      listNodes: async () => ['n1'],
      queryNode: vi.fn(async () => {
        n += 1;
        if (n === 1) return { ok: false, status: 429, error: 'Throttling' };
        return { ok: true, points: [{ ts: 1000, value: 1, dims: { gpu: '0' } }] };
      }),
    });
    const r = await runBackfill(d);
    expect(r.errors).toHaveLength(0);
    expect(d.queryNode).toHaveBeenCalledTimes(2);
  });

  it('★ 失败块不写 done → 下次 --resume 会重跑它', async () => {
    const d = mk({
      days: 1,
      listNodes: async () => ['n1'],
      queryNode: vi.fn(async () => ({ ok: false, status: 403, error: 'ExplicitDeny' })),
    });
    const r = await runBackfill(d);
    expect(r.errors).toHaveLength(1);
    expect(Object.keys(d.state.done)).toHaveLength(0);
    d.queryNode.mockClear();
    d.queryNode.mockResolvedValue({ ok: true, points: [{ ts: 1000, value: 1, dims: { gpu: '0' } }] });
    const r2 = await runBackfill(d);
    expect(r2.errors).toHaveLength(0);
    expect(d.queryNode).toHaveBeenCalledTimes(1);
  });

  it('--kind dsw 目前明确报未实现（批 3 加）', async () => {
    const r = await runBackfill(mk({ kind: 'dsw' }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain('dsw');
  });
});

describe('runBackfill（DSW 去 pod，批 3）', () => {
  const mkDsw = (over = {}) => ({
    days: 1, kind: 'dsw', now: () => Date.parse('2026-12-15T03:00:00.000Z'),
    listDsw: async () => [{ instanceId: 'dsw-a', instanceName: 'dev-a', tenantId: 't1' }],
    queryDsw: vi.fn(async () => ({ ok: true, datapoints: [
      { timestamp: 1000, gpu: '0', Value: 10, pod: 'p-old' },
      { timestamp: 2000, gpu: '0', Value: 20, pod: 'p-new' },
    ] })),
    recordPods: vi.fn(async () => ({ ok: true })),
    writeSamples: vi.fn(async (s) => ({ written: s.length })),
    logger: { info() {}, warn() {} }, sleep: async () => {},
    state: { done: {} }, persistState: vi.fn(),
    ...over,
  });

  it('★样本标签是 {instanceId,instanceName,gpu}，不含 pod', async () => {
    const d = mkDsw();
    await runBackfill(d);
    const sent = d.writeSamples.mock.calls[0][0];
    // 回填要**当天全部时间点**（不是每卡只取最新 —— 那是实时采集的 samplesFromDswEntry）
    expect(sent).toHaveLength(2);
    expect(sent[0].name).toBe('pai_dsw_gpu_utilization');
    expect(sent[0].labels).toEqual({ instanceId: 'dsw-a', instanceName: 'dev-a', gpu: '0' });
    expect(sent[0].labels.pod).toBeUndefined();
    expect(sent.map((x) => x.value)).toEqual([10, 20]);
  });

  it('★ recordPods 收到从点上聚合的 pod 历史（min/max）', async () => {
    const d = mkDsw();
    await runBackfill(d);
    expect(d.recordPods).toHaveBeenCalledTimes(1);
    expect(d.recordPods.mock.calls[0][0]).toEqual([
      { instanceId: 'dsw-a', podName: 'p-old', firstMs: 1000, lastMs: 1000 },
      { instanceId: 'dsw-a', podName: 'p-new', firstMs: 2000, lastMs: 2000 },
    ]);
  });

  it('dry-run 不写样本也不记 pod', async () => {
    const d = mkDsw({ dryRun: true });
    const r = await runBackfill(d);
    expect(r.points).toBe(2);
    expect(d.writeSamples).not.toHaveBeenCalled();
    expect(d.recordPods).not.toHaveBeenCalled();
  });

  it('state key 形如 dsw|day|instanceId；resume 能跳过', async () => {
    const d = mkDsw();
    await runBackfill(d);
    const keys = Object.keys(d.state.done);
    expect(keys).toEqual(['dsw|2026-12-14|dsw-a']);
    d.resume = true;
    d.queryDsw.mockClear();
    const r2 = await runBackfill(d);
    expect(r2.skipped).toBe(1);
    expect(d.queryDsw).not.toHaveBeenCalled();
  });

  it('kind=all：同时跑 node 与 dsw 两类单元', async () => {
    const d = mkDsw({
      kind: 'all',
      listNodes: async () => ['n1'],
      queryNode: vi.fn(async () => ({ ok: true, points: [{ ts: 1000, value: 5, dims: { gpu: '0' } }] })),
    });
    const r = await runBackfill(d);
    expect(r.units).toBe(2);
    expect(r.done).toBe(2);
    const names = d.writeSamples.mock.calls.flatMap((c) => c[0].map((x) => x.name));
    expect(names).toContain('pai_node_gpu_utilization');
    expect(names).toContain('pai_dsw_gpu_utilization');
  });

  it('DSW 查询失败 → 记 error，不写 done', async () => {
    const d = mkDsw({ queryDsw: vi.fn(async () => ({ ok: false, error: 'boom', status: 500 })) });
    const r = await runBackfill(d);
    expect(r.errors).toHaveLength(1);
    expect(Object.keys(d.state.done)).toHaveLength(0);
  });
});

describe('★第 2 步：回填的 quota 支持', () => {
  it('parseBackfillArgs 支持 --quota（含 = 形式）', () => {
    expect(parseBackfillArgs(['--quota', 'q-b']).quota).toBe('q-b');
    expect(parseBackfillArgs(['--quota=q-c']).quota).toBe('q-c');
    expect(parseBackfillArgs([]).quota).toBe('');
  });

  it('samplesFromNodePoints / samplesFromDswDatapoints 传 quotaId → 样本带 quota 标签', () => {
    const ns = samplesFromNodePoints('n1', [{ ts: 1000, value: 5, dims: { gpu: '0' } }], { quotaId: 'qb' });
    expect(ns[0].labels).toEqual({ node: 'n1', gpu: '0', quota: 'qb' });
    const ds = samplesFromDswDatapoints('dsw-a', 'dev', [{ timestamp: 1000, gpu: '0', Value: 7 }], { quotaId: 'qb' });
    expect(ds[0].labels).toEqual({ instanceId: 'dsw-a', instanceName: 'dev', gpu: '0', quota: 'qb' });
  });

  it('不传 quotaId → 无 quota 标签（旧行为）', () => {
    const ns = samplesFromNodePoints('n1', [{ ts: 1000, value: 5, dims: { gpu: '0' } }]);
    expect(ns[0].labels.quota).toBeUndefined();
  });
});
