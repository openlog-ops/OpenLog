/**
 * pod 历史映射（批 3）：pai_instance_pods 表读写。
 *
 * 为什么这张表单独存在：TSDB 标签是序列级，把 pod 写进序列会把一个实例劈成 8 条；
 * 但「历史 pod 呢」要能回答 —— 所以另存每 pod 一行（min/max 时间戳）。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

let handle; let mod; let dbm;
beforeAll(async () => {
  handle = await initIsolatedDb();
  mod = await import('../pod-history.js');
  dbm = await import('../../db/index.js');
});
afterAll(() => handle?.cleanup());
beforeEach(async () => { await dbm.getDb().run('DELETE FROM pai_instance_pods'); });

describe('podsFromDswPoints', () => {
  it('按 pod 聚合 min/max 时间戳（点上有 pod 字段）', () => {
    const pts = [
      { timestamp: 100, pod: 'p1', gpu: '0', Value: 1 },
      { timestamp: 200, pod: 'p1', gpu: '0', Value: 2 },
      { timestamp: 300, pod: 'p2', gpu: '0', Value: 3 },
    ];
    const r = mod.podsFromDswPoints('dsw-a', pts);
    expect(r).toHaveLength(2);
    expect(r.find((x) => x.podName === 'p1')).toEqual({ instanceId: 'dsw-a', podName: 'p1', firstMs: 100, lastMs: 200 });
    expect(r.find((x) => x.podName === 'p2')).toEqual({ instanceId: 'dsw-a', podName: 'p2', firstMs: 300, lastMs: 300 });
  });

  it('没有 pod 字段的点被跳过；空输入返回 []', () => {
    expect(mod.podsFromDswPoints('dsw-a', [{ timestamp: 1, gpu: '0' }])).toEqual([]);
    expect(mod.podsFromDswPoints('dsw-a', null)).toEqual([]);
  });
});

describe('recordInstancePods / listInstancePods（真 sqlite）', () => {
  it('写入一个新 pod', async () => {
    const r = await mod.recordInstancePods([{ instanceId: 'dsw-a', podName: 'p1', firstMs: 100, lastMs: 200 }]);
    expect(r).toEqual({ ok: true, written: 1 });
    const l = await mod.listInstancePods('dsw-a');
    expect(l.pods).toEqual([{ pod: 'p1', firstSeenMs: 100, lastSeenMs: 200 }]);
  });

  it('★同一 (instance,pod) 再写 → 合并 min/max，不新增行', async () => {
    await mod.recordInstancePods([{ instanceId: 'dsw-a', podName: 'p1', firstMs: 100, lastMs: 200 }]);
    await mod.recordInstancePods([{ instanceId: 'dsw-a', podName: 'p1', firstMs: 50, lastMs: 300 }]);
    const rows = await dbm.getDb().all("SELECT * FROM pai_instance_pods WHERE instance_id='dsw-a'");
    expect(rows).toHaveLength(1);
    expect(rows[0].first_seen_ms).toBe(50);
    expect(rows[0].last_seen_ms).toBe(300);
  });

  it('合并时不会把范围缩回去（只增不减）', async () => {
    await mod.recordInstancePods([{ instanceId: 'dsw-a', podName: 'p1', firstMs: 50, lastMs: 300 }]);
    await mod.recordInstancePods([{ instanceId: 'dsw-a', podName: 'p1', firstMs: 100, lastMs: 200 }]);
    const l = await mod.listInstancePods('dsw-a');
    expect(l.pods[0]).toEqual({ pod: 'p1', firstSeenMs: 50, lastSeenMs: 300 });
  });

  it('列表按 first_seen 升序；不同实例互不串', async () => {
    await mod.recordInstancePods([
      { instanceId: 'dsw-a', podName: 'p2', firstMs: 200, lastMs: 300 },
      { instanceId: 'dsw-a', podName: 'p1', firstMs: 100, lastMs: 150 },
      { instanceId: 'dsw-b', podName: 'px', firstMs: 1, lastMs: 2 },
    ]);
    const l = await mod.listInstancePods('dsw-a');
    expect(l.pods.map((x) => x.pod)).toEqual(['p1', 'p2']);
    expect((await mod.listInstancePods('dsw-b')).pods.map((x) => x.pod)).toEqual(['px']);
  });

  it('一条 tsMs 也能写（实时采集器用）', async () => {
    await mod.recordInstancePods([{ instanceId: 'dsw-a', podName: 'p1', tsMs: 500 }]);
    const l = await mod.listInstancePods('dsw-a');
    expect(l.pods[0]).toEqual({ pod: 'p1', firstSeenMs: 500, lastSeenMs: 500 });
  });

  it('空 entries / 脏数据不写；不存在的实例返回空', async () => {
    expect(await mod.recordInstancePods([])).toEqual({ ok: true, written: 0 });
    expect(await mod.recordInstancePods([{ instanceId: 'x' }])).toEqual({ ok: true, written: 0 });
    expect((await mod.listInstancePods('nope')).pods).toEqual([]);
  });
});
