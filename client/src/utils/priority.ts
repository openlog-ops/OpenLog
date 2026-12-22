/**
 * 档位（P0 紧急 / P1 常规）展示工具 —— 文案/上限来自后端能力接口，前端不写死数字。
 * 旧值兼容：P2 显示「常规池（P2 旧档）」；旧单缺失显示「常规池（旧单默认）」。
 */
import { apiFetch } from '../api/client';

export interface PriorityLevelDef {
  key: string;
  label: string;
  title: string;
  zone: string;
  singleCap: number;
  poolCap: number;
  description: string;
}

export interface PriorityRules {
  policyVersion: string;
  quotaId: string;
  gpuType: string;
  applicable: boolean;
  p0Available: boolean;
  levels: PriorityLevelDef[];
  zone: { quotaTotal: number; dswCards: number; p0Cards: number; normalPoolCards: number } | null;
  singleCap: Record<string, number>;
  poolCap: Record<string, number>;
  defaultLevel: string;
  message: string | null;
  notes: string[];
}

export function fetchPriorityRules(quotaId?: string): Promise<PriorityRules> {
  const q = String(quotaId || '').trim();
  return apiFetch<PriorityRules>(`/api/requests/priority-rules${q ? `?quotaId=${encodeURIComponent(q)}` : ''}`);
}

/** 审批预检：按当前 draft（审批人改配后的规格）计算总卡数；无 draft 时回退原申请。 */
export function computeDraftTotalCards(
  draft?: { replicas?: string | number; gpu?: string | number } | null,
  fallback?: { replicas?: number; gpu?: number } | null,
): number {
  // draft 存在时以 draft 为准（清空字段按 0，不能回落旧申请值）；仅 draft 缺失时才回退原申请。
  const src = draft ?? fallback;
  const r = Number((src as { replicas?: string | number } | null | undefined)?.replicas ?? 0);
  const g = Number((src as { gpu?: string | number } | null | undefined)?.gpu ?? 0);
  return Number.isFinite(r) && Number.isFinite(g) ? Math.max(0, r) * Math.max(0, g) : 0;
}

/** 审批预检：按申请档位与拟批准总卡数给出 effective level / 上限 / 是否超限。 */
export function evaluatePriorityDraft(
  rules: PriorityRules | null | undefined,
  level: string | null | undefined,
  totalCards: number,
): { effectiveLevel: string; cap: number | null; over: boolean } {
  const effectiveLevel = String(level || rules?.defaultLevel || 'P1').toUpperCase();
  const cap = rules?.applicable ? (rules.singleCap?.[effectiveLevel] ?? null) : null;
  const n = Number(totalCards);
  return { effectiveLevel, cap, over: Boolean(cap != null && Number.isFinite(n) && n > cap) };
}

/** 档位展示文案（chips）：P0 紧急 / P1 常规 / 旧 P2 / 旧单默认 */
export function levelLabel(level?: string | null, rules?: PriorityRules | null): string {
  const key = String(level || '').toUpperCase();
  if (key === 'P2') return '常规池（P2 旧档）';
  if (!key) return '常规池（旧单默认）';
  const hit = rules?.levels?.find((l) => l.key === key);
  if (hit) return hit.label;
  if (key === 'P0') return 'P0 紧急';
  if (key === 'P1') return 'P1 常规';
  return key;
}

/** 审批端「将占用」文案 */
export function levelZoneLabel(level?: string | null): string {
  return String(level || '').toUpperCase() === 'P0' ? 'P0 预留 + 常规池余量' : '常规池';
}
