/**
 * 申请档位（priorityLevel）规则：后端唯一来源（2026-12 p0p1 定稿）。
 *
 * - P0/P1/P2 是 GP7V 的「申请准入等级」，不是 PAI 调度优先级。
 * - 仅 GP7V 配额适用 96 / 8 DSW / 16 P0 预留 / 72 常规这套口径；P0 单次上限 = 16 + 72 = 88（超 16 用常规余量）；非 GP7V（A100/L20 等）不适用，
 *   显式 P0/P2 在提交时被 400 拒绝，审批/创建旁路 GP7V 的 96/16/72 校验。
 * - P2 只作历史值兼容（与 P1 同池），新申请表单不展示 P2。
 * - 前端不写死数字：一律读 buildPriorityRules() 的返回（或 /api/requests/priority-rules）。
 * - 这里不做新表/不改业务数据；只产出规则、能力载荷与配额 gpuType 解析。
 */
import { QUOTA_TOTAL, DSW_CARDS, P0_CARDS, NORMAL_POOL_CARDS, P0_MAX_REQUEST_CARDS } from './admission.js';
import { readQuotaConfig } from './quota-resolve.js';
import { credentialsFromEnv } from './live.js';
import { listQuotas } from './quota.js';

export const PRIORITY_POLICY_VERSION = '2026-12-20.1';
export const GP7V_GPU_TYPE = 'GP7V';
export const PRIORITY_NOT_APPLICABLE_CODE = 'PRIORITY_NOT_APPLICABLE';

/** 是否 GP7V 机型（仅 GP7V 适用 v0.4 分区准入） */
export function isGp7vGpuType(gpuType) {
  return String(gpuType || '').trim().toUpperCase() === GP7V_GPU_TYPE;
}

/**
 * 仅按 gpuType 判定档位是否适用：GP7V → true；明确非 GP7V → false；未知 '' → true（旧兼容）。
 * 业务调用点请用 priorityApplicableForSnapshot（带 quotaId 的 fail-closed 语义）。
 */
export function priorityApplicable(gpuType) {
  const t = String(gpuType || '').trim();
  if (!t) return true;
  return isGp7vGpuType(t);
}

/**
 * 按「申请时作业配额快照」判定档位是否适用（业务调用点用这个）：
 * - gpuType 已知：只有 GP7V 适用；
 * - gpuType 未知（''）：
 *   · 未配置配额（quotaId 为空，旧部署/旧测试）→ 按旧行为 GP7V 兼容（true）
 *   · 已配置配额但解析不到机型 → **fail-closed（false）**：绝不能在「配额真实机型未知/可能非 GP7V」时
 *     把非 GP7V 当 GP7V 放行 P0。
 */
export function priorityApplicableForSnapshot({ quotaId = '', gpuType = '' } = {}) {
  const t = String(gpuType || '').trim();
  if (t) return isGp7vGpuType(t);
  return !String(quotaId || '').trim();
}

/** 能力接口载荷：levels / zone / singleCap / poolCap / applicable / p0Available / policyVersion */
export function buildPriorityRules({ quotaId = '', gpuType = '' } = {}) {
  const applicable = priorityApplicableForSnapshot({ quotaId, gpuType });
  const levels = applicable
    ? [
      {
        key: 'P0', label: 'P0 紧急', title: 'P0 紧急 · 16 卡预留 + 常规池余量可叠加（最高 88）', zone: 'p0',
        singleCap: P0_MAX_REQUEST_CARDS, poolCap: P0_MAX_REQUEST_CARDS,
        description: '用于有明确时限、需要优先获得 GP7V 资源的任务；先用 16 卡 P0 预留，超出部分占用常规池余量（常规池 72 卡，单次最高 88 卡）。额度不足时需等待释放，不会抢占其他任务。',
      },
      {
        key: 'P1', label: 'P1 常规', title: 'P1 常规 · 72 卡共享池（默认）', zone: 'normal',
        singleCap: NORMAL_POOL_CARDS, poolCap: NORMAL_POOL_CARDS,
        description: '用于常规训练、评测、推理任务；单次最多 72 卡，与常规任务共用资源池。实际以审批时可用余量为准。',
      },
    ]
    : [];
  return {
    policyVersion: PRIORITY_POLICY_VERSION,
    quotaId: String(quotaId || ''),
    gpuType: String(gpuType || ''),
    applicable,
    p0Available: applicable,
    levels,
    zone: applicable
      ? { quotaTotal: QUOTA_TOTAL, dswCards: DSW_CARDS, p0Cards: P0_CARDS, normalPoolCards: NORMAL_POOL_CARDS }
      : null,
    singleCap: applicable ? { P0: P0_MAX_REQUEST_CARDS, P1: NORMAL_POOL_CARDS } : {},
    poolCap: applicable ? { P0: P0_MAX_REQUEST_CARDS, P1: NORMAL_POOL_CARDS } : {},
    defaultLevel: 'P1',
    message: applicable ? null : (String(gpuType || '').trim()
      ? '优先级：不适用（仅 GP7V 配额支持 P0/P1/P2 分级）'
      : `无法确认当前配额机型（${quotaId || '默认配额'}），档位分级暂不可用（仅 P1 可提交）；请检查配额配置或稍后重试`),
    notes: applicable
      ? [
        'P0/P1 均需人工审批、不抢占；P0 为 16 卡准入预留，非物理隔离',
        'P0 先用 16 卡预留，超出部分可占用常规池余量（最高 88 卡）；P1/P2 仅用常规池（最高 72 卡），不借用 P0 预留',
      ]
      : [],
  };
}

// ── 配额 gpuType 解析（提交/审批快照的「申请时作业配额」判定） ────────────────

const GPU_TYPE_CACHE_TTL_MS = 60_000;
const gpuTypeCache = new Map(); // quotaId -> { gpuType, at }

export function _resetQuotaGpuTypeCacheForTests() {
  gpuTypeCache.clear();
}

/**
 * 解析某个配额的 gpuType。
 * 优先级：显式 env 覆盖（测试/运维）→ 映射 env → PAI ListQuotas 缓存 → ''（未知）。
 * 未知由 priorityApplicable 按旧行为 GP7V 兼容处理（不误伤旧部署）。
 */
// 配额 gpuType 代号 → 可读/峰值表可识别的规格名（不动 priorityApplicable：GU7E/GU8IS 仍非 GP7V）
const QUOTA_GPU_TYPE_ALIASES = { GU7E: 'A100-80G', GU8IS: 'L20' };
function normalizeQuotaGpuTypeName(raw) {
  const v = String(raw || '').trim();
  if (!v) return '';
  return QUOTA_GPU_TYPE_ALIASES[v.toUpperCase()] || v;
}

export async function resolveQuotaGpuType({ quotaId, env = process.env, timeoutMs = 5000 } = {}) {
  const id = String(quotaId || '').trim();
  const mapRaw = String(env?.OPENLOG_PAI_QUOTA_GPU_TYPE_MAP || '').trim();
  if (mapRaw) {
    try {
      const map = JSON.parse(mapRaw);
      if (id && map && typeof map === 'object' && map[id]) return normalizeQuotaGpuTypeName(map[id]);
    } catch { /* 非法 map 忽略 */ }
  }
  const explicit = String(env?.OPENLOG_PAI_QUOTA_GPU_TYPE || '').trim();
  if (explicit) return normalizeQuotaGpuTypeName(explicit);
  if (!id) return '';
  const cached = gpuTypeCache.get(id);
  if (cached && Date.now() - cached.at < GPU_TYPE_CACHE_TTL_MS) return cached.gpuType;
  const cred = credentialsFromEnv();
  if (!cred) return '';
  try {
    const r = await listQuotas({
      credentials: cred,
      regionId: env.OPENLOG_PAI_REGION || 'cn-wulanchabu',
      pageSize: 100,
      timeoutMs,
    });
    if (r?.ok && Array.isArray(r.quotas)) {
      const q = r.quotas.find((x) => x && x.quotaId === id);
      const rawCode = String(q?.gpuType || '').trim();
      const spec = String(q?.gpuSpec || '').trim();
      // 优先用明确规格（A100-80G）；只有代号时按已知别名（GU8IS→L20）兜底；GP7V 保持 GP7V。
      let gpuType = normalizeQuotaGpuTypeName(rawCode);
      if (spec && spec !== rawCode) gpuType = normalizeQuotaGpuTypeName(spec);
      else if (!gpuType && spec) gpuType = normalizeQuotaGpuTypeName(spec);
      gpuTypeCache.set(id, { gpuType, at: Date.now() });
      return gpuType;
    }
  } catch { /* 查询失败 → 未知 */ }
  return '';
}

/** 提交时解析「申请时实际作业配额」快照：默认配额 + 它的 gpuType。 */
export async function resolveRequestQuotaSnapshot(env = process.env) {
  const { defaultQuota } = readQuotaConfig(env);
  const gpuType = await resolveQuotaGpuType({ quotaId: defaultQuota, env });
  return { quotaId: defaultQuota, gpuType };
}
