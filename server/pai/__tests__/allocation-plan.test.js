import { describe, expect, it } from 'vitest';
import { allocationNode, allocationSpecs, estimateAllocation, memoryGiB } from '../allocation-plan.js';

const raw = id => ({ NodeName: id, NodeStatus: 'Ready', AllocatableGPU: '16', AllocatableCPU: '184', AllocatableMemory: '1800Gi' });
const node = (id, pods = []) => allocationNode(raw(id), { ok: true, body: { NodePodInfos: pods, TotalCount: pods.length } });
const pod = (g,c,m) => ({ Phase: 'Running', ResourceSpec: { GPU: g, CPU: c, Memory: m } });
const specs = (replicas, gpu = '16', cpu = '120', memory = '1200Gi', assign) => allocationSpecs([{ Type: 'Worker', PodCount: replicas, ResourceConfig: { GPU: gpu, CPU: cpu, Memory: memory }, AssignNodeSpec: assign }]);
const reserve = node('priority');

describe('手工分配计划', () => {
  it('用 Pod 申请量计算余量，不把失败或遗漏字段视为空闲', () => {
    expect(node('n', [pod('16','120','1200Gi')]).free).toEqual({ gpu: 0, cpu: 64, memory: 600 });
    expect(node('n', [pod('0','2',undefined)]).free).toBeNull();
    expect(allocationNode(raw('n'), { ok: false }).free).toBeNull();
    expect(allocationNode(raw('n'), { ok: true, body: { NodePodInfos: [], TotalCount: 1 } }).free).toBeNull();
    expect(memoryGiB('1.5Ti')).toBe(1536);
    expect(memoryGiB('1200')).toBeNull();
  });
  it('保留整节点，不把跨节点碎片拼成多 Worker 任务', () => {
    const nodes = [reserve, node('first', [pod(8, 60, '700Gi')]), node('second', [pod(8, 60, '700Gi')])];
    expect(estimateAllocation(nodes, specs(1), 'priority', 32).status).toBe('wait');
    expect(estimateAllocation(nodes, specs(2, '8', '60', '700Gi'), 'priority', 32).placements).toEqual(['first','second']);
  });
  it('算 CPU、内存、指定节点与配额余量并保持保守', () => {
    const nodes = [reserve, node('full-memory', [pod(0, 1, '1700Gi')]), node('fits')];
    expect(estimateAllocation(nodes, specs(1), 'priority', 40).placements).toEqual(['fits']);
    expect(estimateAllocation(nodes, specs(1,'16','120','1200Gi',{ EnableAssignNode: true, NodeNames: 'full-memory' }), 'priority', 40).status).toBe('wait');
    expect(estimateAllocation(nodes, specs(1), 'priority', 30).status).toBe('wait');
    // 未设保留节点时不再直接判 unknown：预检是建单前唯一的核算手段，
    // 卡在这里等于功能不可用。改为按「全部节点可用」计算，并在结论里注明。
    const noReserve = estimateAllocation(nodes, specs(1), '', 48);
    expect(noReserve.status).toBe('candidate');
    expect(noReserve.reason).toContain('未设高速通道');
  });
});

it('高速优先使用选定整节点；32 卡需要第二台完整节点；不抢占', () => {
  const nodes = [reserve, node('ordinary')];
  expect(estimateAllocation(nodes, specs(1), 'priority', 32, true).placements).toEqual(['priority']);
  expect(estimateAllocation(nodes, specs(2), 'priority', 32, true).placements).toEqual(['priority','ordinary']);
  expect(estimateAllocation([node('priority',[pod(1,1,'1Gi')]),node('ordinary')], specs(1), 'priority', 31, true).status).toBe('wait');
  expect(estimateAllocation(nodes, specs(3), 'priority', 48, true).status).toBe('wait');
});

// ── 决策 2：抢占必须由管理员授权 ──────────────────────────────
import { planPreemption } from '../allocation-plan.js';

const node16 = (id, freeGpu = 16) => ({
  id, status: 'Ready', gpuType: 'GP7V', cap: { gpu: 16, cpu: 184, memory: 1800 },
  usedGpu: 16 - freeGpu, workloads: [], free: { gpu: freeGpu, cpu: 184, memory: 1800 },
});
const spec16 = () => [{ role: 'worker', replicas: 1, gpu: 16, cpu: 32, memory: 200, targets: [], excluded: [], unresolved: false }];

describe('planPreemption', () => {
  it('优先级低的先让，够数就停', () => {
    const p = planPreemption(16, 0, [
      { name: 'high', gpuCards: 16, priority: 9 },
      { name: 'low', gpuCards: 8, priority: 1 },
      { name: 'mid', gpuCards: 8, priority: 5 },
    ]);
    expect(p.enough).toBe(true);
    expect(p.victims.map(v => v.name)).toEqual(['low', 'mid']);
    expect(p.freed).toBe(16);
  });

  it('可抢占总量不足时 enough=false', () => {
    const p = planPreemption(32, 0, [{ name: 'low', gpuCards: 8, priority: 1 }]);
    expect(p.enough).toBe(false);
    expect(p.freed).toBe(8);
    expect(p.need).toBe(32);
  });
});

describe('estimateAllocation · 抢占授权', () => {
  it('未授权时维持「排队、不抢占」', () => {
    const r = estimateAllocation([node16('n1', 16)], spec16(), '', 0, false);
    expect(r.status).toBe('wait');
    expect(r.reason).toContain('不抢占');
  });

  it('授权后可给出抢占方案', () => {
    const r = estimateAllocation([node16('n1', 16)], spec16(), '', 0, false, {
      allowPreempt: true,
      preemptible: [{ name: 'low', gpuCards: 16, priority: 1 }],
    });
    expect(r.status).toBe('preempt');
    expect(r.victims[0].name).toBe('low');
    expect(r.freed).toBe(16);
  });
});
