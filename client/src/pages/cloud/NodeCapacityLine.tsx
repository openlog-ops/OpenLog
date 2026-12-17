import { capacityParts, NODE_CAPACITY_TITLE } from './nodeCapacity';

/** 节点容量三数字展示（不把“未申请”叫空闲/可用/可调度）。 */
export default function NodeCapacityLine({ node }: {
  node: { nodeId?: string; allocatedCards?: number | null; totalCards?: number | null; remainingCards?: number | null };
}) {
  const p = capacityParts(node);
  return (
    <span
      data-testid="node-capacity-line"
      data-node-id={node.nodeId}
      data-mismatch={p.mismatch ? '1' : undefined}
      title={NODE_CAPACITY_TITLE}
      className={`text-[10px] ${p.mismatch ? 'text-amber-300/80' : 'text-dark-500'}`}
    >
      {p.line}
    </span>
  );
}
