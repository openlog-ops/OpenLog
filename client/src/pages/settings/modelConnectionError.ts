type ErrorBodyShape = { error?: unknown; detail?: unknown; message?: unknown; code?: unknown };

/** 提取 ApiError / 网络错误里的真实信息（优先 body.detail 的上游原文，再 body.error，再 message） */
function readConnectionError(err: unknown): {
  status: number | null; bodyError: string; detail: string; message: string; raw: string; code: string | null; network: boolean;
} {
  const e = (err && typeof err === 'object')
    ? (err as { status?: unknown; message?: unknown; body?: unknown; code?: unknown })
    : null;
  const status = typeof e?.status === 'number' ? e.status : null;
  const body = e?.body;
  let bodyError = '';
  let detail = '';
  let code = typeof e?.code === 'string' ? e.code : null;
  if (body && typeof body === 'object') {
    const b = body as ErrorBodyShape;
    if (typeof b.error === 'string') bodyError = b.error.trim();
    if (typeof b.detail === 'string') detail = b.detail.trim();
    if (!bodyError && typeof b.message === 'string') bodyError = b.message.trim();
    if (!code && typeof b.code === 'string') code = b.code;
  } else if (typeof body === 'string' && body.trim()) {
    detail = body.trim().slice(0, 500);
  }
  const message = typeof e?.message === 'string' ? e.message.trim() : (typeof err === 'string' ? err : '');
  const raw = [bodyError, detail, message].filter(Boolean).join(' | ');
  const network = (err instanceof TypeError && status == null)
    || /Failed to fetch|NetworkError|fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|无法连接到 API 服务器|网络不可达/i.test(raw);
  return { status, bodyError, detail, message, raw, code, network };
}

/**
 * 模型连接测试/保存的错误文案（导出供单测）：
 *  - 保存失败：`保存配置失败：...`
 *  - 保存成功但测试失败：`配置已保存，但测试失败：...`
 *  - 401/403/网络/404 模型未配置分别给可行动文案，并展示服务端 body.detail 的上游原文
 */
export function describeModelConnectionError(err: unknown, model: string, phase: 'save' | 'test'): string {
  const e = readConnectionError(err);
  const prefix = phase === 'save' ? '保存配置失败：' : '配置已保存，但测试失败：';
  if (e.network) {
    return prefix + '网络不可达：无法连接到服务，请检查 Base URL、网络或服务是否已启动。';
  }
  const is401 = e.status === 401 || /\b401\b/.test(e.raw) || /API Key 无效|api key.*(invalid|missing|expired)/i.test(e.raw);
  if (is401) {
    return prefix + `鉴权失败（401）：API Key 无效、缺失或已过期，请检查 API Key 配置。${e.detail ? `（上游详情：${e.detail}）` : ''}`;
  }
  const is403 = e.status === 403 || /\b403\b/.test(e.raw) || /forbidden|权限不足|无权限|not authorized/i.test(e.raw);
  if (is403) {
    return prefix + `无权访问（403）：当前 API Key 没有该模型的访问权限，请检查网关/中转站分组授权。${e.detail ? `（上游详情：${e.detail}）` : ''}`;
  }
  const isModelMissing = e.status === 404 || /\b404\b/.test(e.raw)
    || /分组中未配置模型|模型未配置|model.*not.*(found|configured)|API 端点不存在或模型不可用/i.test(e.raw);
  if (isModelMissing) {
    const detail = e.detail || e.bodyError || e.message || '上游未提供详情';
    return prefix + `模型未在当前 API 网关分组配置（上游 404）：${detail}。请选择可用模型（如 deepseek-v4-pro）或在中转站配置该模型；已保留你选择的模型 ${model || '（未填写）'}，不会自动更改。`;
  }
  const detail = e.detail || e.bodyError || e.message || '未知错误';
  const summary = e.detail && e.bodyError && e.detail !== e.bodyError
    ? `${e.bodyError}（上游详情：${e.detail}）`
    : detail;
  const statusNote = e.status != null && !summary.includes(String(e.status)) ? `（HTTP ${e.status}）` : '';
  return prefix + `${summary}${statusNote}`;
}
