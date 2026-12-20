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
