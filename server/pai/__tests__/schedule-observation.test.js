import { describe, expect, it } from 'vitest';
import { buildSchedulePlans, observeQueue } from '../orchestrator.js';
import { normalizeWorkload } from '../quota.js';

describe('PAI 调度观测', () => {
  it('保留明确排队的任务、位置和上游原因，排除已调度和终态任务', () => {
    const task = normalizeWorkload({ WorkloadId: 'example', Status: 'Enqueued', WorkloadType: 'DLC',
      Resource: { GPU: '8' }, QueueInfo: { Position: 2, Code: 'ExampleCode', Reason: '示例原因' } });
    const r = observeQueue([task, { id: 'running', phase: 'Running' }, { id: 'ended', status: 'Succeeded' },
      { id: 'scheduled', queueStatus: 'Enqueued', scheduledGpuCards: 2 }], true);
    expect(r).toMatchObject({ complete: true, tasks: [{ taskId: 'example', position: 2, needCards: 8, code: 'ExampleCode', reason: '示例原因' }] });
    expect(r.tasks).toHaveLength(1);
  });

  it('接口未读全或 Pending 原因未知时不宣称队列为空', () => {
    expect(observeQueue([], false)).toMatchObject({ complete: false, tasks: [] });
    expect(observeQueue([{ id: 'pending', status: 'Pending' }], true)).toMatchObject({ complete: false, unknown: 1 });
    expect(observeQueue([], true)).toMatchObject({ complete: true, tasks: [] });
  });

  it('窗口低利用率和部分空转不生成停机，DLC 空转仅作观测', () => {
    const r = buildSchedulePlans({ workloads: [
      { workloadId: 'dsw-example', workloadType: 'dsw', cards: 4, idleCards: 3, avgUtilization: 0, idleMinutes: null },
      { workloadId: 'dlc-example', workloadType: 'dlc', cards: 4, idleCards: 2, idleMinutes: 240 },
    ] });
    expect(r.plans).toEqual([]);
    expect(r.summary.unreleasableIdleCards).toBe(2);
  });
});
