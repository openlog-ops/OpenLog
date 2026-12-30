import { describe, it, expect } from 'vitest';
import { attachNodeCapacity } from '../pai/live.js';

describe('attachNodeCapacity 冻结/无采样节点', () => {
  it('把 PAI 有但云监控无采样的节点补回节点表', () => {
    const cmsNodes = [{ nodeId: 'idle-node', allocatedCards: 16, sampledCards: 16, zeroUtilCards: 0, avgUtilization: 50 }];
    const paiNodes = [
      { nodeId: 'idle-node', resourceGroupId: 'rg', allocatableGpu: 16, allocatedGpu: 16, status: 'Ready', podNum: 1, workloadNum: 1 },
      { nodeId: 'frozen-empty-node', resourceGroupId: 'rg', allocatableGpu: 16, allocatedGpu: 0, status: 'SchedulingDisabled', podNum: 0, workloadNum: 0 },
    ];
    const out = attachNodeCapacity(cmsNodes, paiNodes, '2026-12-29T10:00:00.000Z');
    expect(out).toHaveLength(2);
    const frozen = out.find((n) => n.nodeId === 'frozen-empty-node');
    expect(frozen).toMatchObject({
      totalCards: 16, allocatedCards: 0, remainingCards: 16, sampledCards: 0,
      avgUtilization: null, zeroUtilCards: 0, status: 'SchedulingDisabled',
      capacitySource: 'pai-list-nodes', allocatedCardsSource: 'pai-list-nodes',
    });
    expect(out.find((n) => n.nodeId === 'idle-node')).toMatchObject({ allocatedCards: 16, status: 'Ready', allocatedCardsSource: 'cms-window-average' });
  });

  it('节点当前分配量优先使用 ListNodePods 的整数 GPU 汇总，避免云监控 14.4 显示为当前卡数', () => {
    const cmsNodes = [{ nodeId: 'n1', allocatedCards: 14.4, sampledCards: 16, zeroUtilCards: 1, avgUtilization: 80 }];
    const paiNodes = [{ nodeId: 'n1', allocatableGpu: 16, allocatedGpu: 0, status: 'Ready', podNum: 2, workloadNum: 2 }];
    const out = attachNodeCapacity(cmsNodes, paiNodes, null, new Map([['n1', 16]]));
    expect(out[0]).toMatchObject({ totalCards: 16, allocatedCards: 16, remainingCards: 0, allocatedCardsSource: 'pai-list-node-pods', avgUtilization: 80 });
  });

  it('ListNodePods 失败时保留云监控均值但标记来源并避免浮点尾巴', () => {
    const cmsNodes = [{ nodeId: 'n2', allocatedCards: 14.4, sampledCards: 16, zeroUtilCards: 1, avgUtilization: 80 }];
    const paiNodes = [{ nodeId: 'n2', allocatableGpu: 16, allocatedGpu: 0, status: 'Ready', podNum: 2, workloadNum: 2 }];
    const out = attachNodeCapacity(cmsNodes, paiNodes);
    expect(out[0]).toMatchObject({ totalCards: 16, allocatedCards: 14.4, remainingCards: 1.6, allocatedCardsSource: 'cms-window-average' });
  });
});
