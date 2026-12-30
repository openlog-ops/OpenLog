/** 节点容量三数字（总卡/已申请/未申请）的纯计算与说明。 */
export interface NodeCapacityLike {
  nodeId?: string;
  allocatedCards?: number | null;
  totalCards?: number | null;
  allocatableCards?: number | null;
  remainingCards?: number | null;
}

export const NODE_CAPACITY_TITLE = '未申请 = 总卡 − 已申请；只表示尚未被申请的数量，不代表可立即调度（节点停调度、资源碎片、配额池规则、排队等都可能影响）。总卡来自 PAI 节点可分配 GPU 数（缺失时回退总 GPU）；已申请优先使用 PAI ListNodes.allocatedGpu 当前整数分配量，缺失时才回退云监控窗口均值；利用率为云监控 GPU duty cycle 采样平均，不是 MFU。';

const numOrNull = (v: unknown): number | null =>
  (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function capacityParts(n: NodeCapacityLike): {
  totalText: string; allocText: string; remainText: string; line: string; mismatch: boolean;
} {
  const total = numOrNull(n.totalCards);
  const allocated = numOrNull(n.allocatedCards);
  const mismatch = total != null && allocated != null && allocated > total;
  const remaining = total != null && allocated != null
    ? (mismatch ? null : (numOrNull(n.remainingCards) ?? (total - allocated)))
    : null;
  const totalText = total == null ? '—（待核实）' : String(total);
  const allocText = allocated == null ? '—（待核实）' : String(allocated);
  const remainText = mismatch ? '—（数据不一致）' : remaining == null ? '—（待核实）' : String(remaining);
  const line = mismatch
    ? `数据不一致（总卡 ${total} / 已申请 ${allocated} · 未申请 —）`
    : `总卡 ${totalText} · 已申请 ${allocText} · 未申请 ${remainText}`;
  return { totalText, allocText, remainText, line, mismatch };
}
