import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  collect: vi.fn(),
  listNodes: vi.fn(),
  fresh: vi.fn(() => ({ stale: false, dataAgeMinutes: 0, thresholdMinutes: 15 })),
}));
vi.mock('../cms.js', () => ({
  collectQuotaSnapshot: mocks.collect,
  computeFreshness: mocks.fresh,
}));
vi.mock('../quota.js', () => ({ listNodes: mocks.listNodes }));

import { attachNodeCapacity, getLiveSnapshot } from '../live.js';

const cred = { accessKeyId: 'a', accessKeySecret: 'b' };
const snap = {
  allocatedCards: 12, totalCards: 16, utilizationPercent: 50,
  summary: { nodeCount: 1, sampledCards: 8, zeroUtilCards: 1 },
  nodes: [{ nodeId: 'n1', allocatedCards: 12 }],
  cards: [{ nodeId: 'n1', gpu: '0', utilization: 10 }],
  window: { startTime: '2026-12-17T11:00:00Z', endTime: '2026-12-17T12:00:00Z', period: 300 },
  sampledAt: '2026-12-17T12:00:00Z', errors: [],
};

beforeEach(() => {
  mocks.collect.mockReset();
  mocks.listNodes.mockReset();
  mocks.collect.mockResolvedValue(snap);
});

describe('T2 attachNodeCapacity（总卡/已申请/未申请）', () => {
  it('按 nodeId join：allocatable 优先、缺失回退 totalGpu；未匹配 null；已申请用云监控 allocatedCards', () => {
    const nodes = [
      { nodeId: 'n1', allocatedCards: 12, sampledCards: 8, zeroUtilCards: 1, avgUtilization: 50 },
      { nodeId: 'n2', allocatedCards: 4, sampledCards: 0, zeroUtilCards: 0, avgUtilization: null },
      { nodeId: 'n3', allocatedCards: 2, sampledCards: 0, zeroUtilCards: 0, avgUtilization: null },
    ];
    const out = attachNodeCapacity(nodes, [
      { nodeId: 'n1', allocatableGpu: 16, totalGpu: 20, nodeType: 't1', gpuType: 'GP7V' },
      { nodeId: 'n2', allocatableGpu: null, totalGpu: 8, nodeType: 't2', gpuType: 'A100' },
    ], '2026-12-17T12:00:00Z');
    expect(out[0]).toMatchObject({ totalCards: 16, allocatableCards: 16, remainingCards: 4, capacitySource: 'pai-list-nodes', nodeType: 't1', gpuType: 'GP7V', capacityAt: '2026-12-17T12:00:00Z' });
    expect(out[1]).toMatchObject({ totalCards: 8, allocatableCards: null, remainingCards: 4 });
    expect(out[2]).toMatchObject({ totalCards: null, allocatableCards: null, remainingCards: null, capacitySource: null });
  });
  it('allocated 缺失 → remaining null；已申请>总卡返回负数由 UI 显示数据不一致', () => {
    const out = attachNodeCapacity([
      { nodeId: 'a', allocatedCards: null },
      { nodeId: 'b', allocatedCards: 10 },
    ], [{ nodeId: 'a', allocatableGpu: 8 }, { nodeId: 'b', allocatableGpu: 8 }]);
    expect(out[0]).toMatchObject({ totalCards: 8, remainingCards: null });
    expect(out[1]).toMatchObject({ remainingCards: -2 });
    // 无 PAI 节点 → 全部容量 null，不猜
    const none = attachNodeCapacity([{ nodeId: 'x', allocatedCards: 3 }], null);
    expect(none[0]).toMatchObject({ totalCards: null, allocatableCards: null, remainingCards: null, capacitySource: null });
  });
});

describe('T2 /live 集成：PAI ListNodes 成功/失败降级', () => {
  it('PAI 失败只让容量字段 null，live 仍 ok + 云监控数据正常', async () => {
    mocks.listNodes.mockRejectedValue(new Error('pai down'));
    const r = await getLiveSnapshot({ quotaId: 'q-t2-fail', regionId: 'cn-wulanchabu', credentials: cred, force: true });
    expect(r.ok).toBe(true);
    expect(r.nodes.length).toBe(1);
    expect(r.nodes[0]).toMatchObject({ sampledCards: 1, avgUtilization: 10, totalCards: null, allocatableCards: null, remainingCards: null });
    expect(r.nodeCapacityAt).toBeNull();
  });
  it('PAI 成功：节点带容量字段，nodeCapacityAt 有值（未匹配节点仍 null）', async () => {
    mocks.listNodes.mockResolvedValue({ ok: true, nodes: [{ nodeId: 'n1', allocatableGpu: 16, totalGpu: 16, nodeType: 't', gpuType: 'GP7V' }] });
    const r = await getLiveSnapshot({ quotaId: 'q-t2-ok', regionId: 'cn-wulanchabu', credentials: cred, force: true });
    expect(r.ok).toBe(true);
    expect(r.nodes[0]).toMatchObject({ totalCards: 16, allocatableCards: 16, remainingCards: 4, capacitySource: 'pai-list-nodes' });
    expect(r.nodeCapacityAt).toBeTruthy();
  });
});

describe('T1/T2 补强：部分节点 PAI 未匹配（部分降级）与 API 字段', () => {
  it('两个云监控节点只有其一心跳 PAI 节点：匹配的填容量、未匹配的保持 null（不拖垮整块）', () => {
    const out = attachNodeCapacity([
      { nodeId: 'n-a', allocatedCards: 8 },
      { nodeId: 'n-b', allocatedCards: 4 },
    ], [{ nodeId: 'n-a', allocatableGpu: 16, totalGpu: 16 }], '2026-12-18T00:00:00Z');
    expect(out[0]).toMatchObject({ totalCards: 16, allocatedCards: 8, remainingCards: 8, capacitySource: 'pai-list-nodes' });
    expect(out[1]).toMatchObject({ totalCards: null, allocatableCards: null, remainingCards: null, capacitySource: null });
  });
  it('getLiveSnapshot 成功路径带全部 API 字段（totalCards/allocatableCards/remainingCards/capacitySource/capacityAt/nodeCapacityAt）', async () => {
    mocks.listNodes.mockResolvedValue({ ok: true, nodes: [{ nodeId: 'n1', allocatableGpu: 16, totalGpu: 16, nodeType: 't1', gpuType: 'GP7V' }] });
    const r = await getLiveSnapshot({ quotaId: 'q-t2-fields', regionId: 'cn-wulanchabu', credentials: cred, force: true });
    expect(r.ok).toBe(true);
    expect(r.nodeCapacityAt).toBeTruthy();
    expect(r.nodes[0]).toMatchObject({
      totalCards: 16, allocatableCards: 16, remainingCards: 4, capacitySource: 'pai-list-nodes',
      nodeType: 't1', gpuType: 'GP7V', capacityAt: r.nodeCapacityAt,
    });
  });
});
