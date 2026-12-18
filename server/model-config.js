/**
 * 模型服务配置校验（统一入口）：
 * - baseUrl 与 model 必须是显式配置；不再有 localhost / qwen 隐式默认
 * - 未配置/缺字段：零出站请求，返回 MODEL_NOT_CONFIGURED + 可读错误（引导到设置→模型服务）
 * - 不自动启动/拉取本地模型、不固定模型、不自动切换模型
 */
export const MODEL_NOT_CONFIGURED = 'MODEL_NOT_CONFIGURED';

export function isLocalModelBaseUrl(baseUrl) {
  const u = String(baseUrl || '').trim();
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i.test(u)
    || /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?$/i.test(u);
}

export function modelNotConfiguredError(missing = ['baseUrl', 'model']) {
  const fields = (Array.isArray(missing) && missing.length ? missing : ['baseUrl', 'model']).join('、');
  const err = new Error(`模型未配置（缺少 ${fields}）。请到「设置 → 模型服务」完成配置后重试；OpenLog 不会自动启动或拉取本地模型。`);
  err.code = MODEL_NOT_CONFIGURED;
  err.status = 400;
  err.missing = [...missing];
  return err;
}

export function resolveModelConfig(settings = {}, { requireApiKey = false, requireModel = true } = {}) {
  const baseUrl = String(settings?.openaiBaseUrl || '').trim();
  const model = String(settings?.model || '').trim();
  const apiKey = String(settings?.openaiApiKey || '').trim();
  const missing = [];
  if (!baseUrl) missing.push('baseUrl');
  if (requireModel && !model) missing.push('model');
  if (missing.length) {
    const err = modelNotConfiguredError(missing);
    return { ok: false, code: err.code, status: 400, missing, error: err.message };
  }
  const isLocalModel = isLocalModelBaseUrl(baseUrl);
  if (requireApiKey && !apiKey && !isLocalModel) {
    const err = modelNotConfiguredError(['apiKey']);
    return { ok: false, code: err.code, status: 400, missing: ['apiKey'], error: err.message };
  }
  return { ok: true, baseUrl, model, apiKey, isLocalModel };
}
