/** 云服务页顶部「当前配额 / 数据接入 / 规则」文案（纯函数，便于按四类场景测试）。 */
export interface QuotaScopeOptionLike {
  name?: string | null;
  gpuType?: string | null;
  gpuSpec?: string | null;
  resourceType?: string | null;
}

const GPU_CODE_LABELS: Record<string, string> = { GU7E: 'A100-80G', GU8IS: 'L20' };

export function quotaModelLabel(option?: QuotaScopeOptionLike | null): string {
  if (!option) return '机型未知';
  const type = String(option.gpuType || '').trim();
  const spec = String(option.gpuSpec || '').trim();
  const raw = spec && spec !== type ? spec : (GPU_CODE_LABELS[type.toUpperCase()] || spec || type);
  const model = raw || '机型未知';
  const isEcs = String(option.resourceType || '').toUpperCase() === 'ECS';
  return isEcs ? `${model} · ECS` : model;
}

export function buildQuotaScopeCopy(input: {
  quotaId?: string;
  option?: QuotaScopeOptionLike | null;
  quotaError?: string;
}): { nameLine: string; dataLine: string; ruleLine: string } {
  const option = input.option || null;
  const name = String(option?.name || input.quotaId || '未选择').trim() || '未选择';
  const nameLine = `当前配额：${name}（${quotaModelLabel(option)}）`;
  const quotaError = String(input.quotaError || '').trim();
  // 数据接入按真实状态：quota 不可用/不在白名单 → 未接入；配额可用时四类数据都按 quotaId 分别加载，
  // 不写“均跟随/均已接入”的绝对承诺（空/失败在各自卡片提示）。
  const dataLine = quotaError
    ? '数据接入：未接入（当前配额不可用）'
    : '数据接入：实时利用率、归因、每日趋势、日报（按所选配额；空/失败在卡片内提示）';
  const isEcs = String(option?.resourceType || '').toUpperCase() === 'ECS';
  const isGp7v = String(option?.gpuType || '').trim().toUpperCase() === 'GP7V';
  const ruleLine = isEcs
    ? '规则：v0.4 仅适用于 GP7V，当前 ECS 配额不适用'
    : isGp7v
      ? '规则：v0.4 仅适用于 GP7V'
      : option
        ? '规则：v0.4 仅适用于 GP7V，当前配额不适用'
        : '规则：v0.4 仅适用于 GP7V，适用性待确认';
  return { nameLine, dataLine, ruleLine };
}
