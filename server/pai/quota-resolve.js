/**
 * 配额白名单解析 + 请求里的 quotaId 校验（多配额接入，第 1 步）。
 *
 * ## 为什么需要
 *
 * 之前 7 个路由都写 `process.env.OPENLOG_PAI_QUOTA || req.query.quotaId` ——
 * `env` 一设，query 的 quotaId 永远被吃掉（页面/前端传了也白传），所以云服务页
 * 只能看到 `OPENLOG_PAI_QUOTA` 那一个配额（GP7V 96 卡），A100 / L20 看不到。
 * 本模块把配额解析收到一处：**白名单** + **默认配额** + **不在白名单就 400**。
 *
 * ## 规则（管理员已批准）
 *
 * 1. `OPENLOG_PAI_QUOTA_IDS`（逗号分隔，trim / 去重 / 去空）设了 → 用它当白名单
 * 2. 否则 → `[ OPENLOG_PAI_QUOTA ]`（若设了）；都没设 → 空列表（旧行为：没有配额）
 * 3. 默认配额 = `OPENLOG_PAI_QUOTA`（若在白名单里），否则 = 白名单第一项
 *    —— 只设 `OPENLOG_PAI_QUOTA` 时行为与改造前完全一致（3011 兼容）
 * 4. `req.query.quotaId`：
 *      · 不在白名单 → **400 QUOTA_NOT_ALLOWED**（不静默回退，否则「选了 A100 显示 GP7V 的数」）
 *      · 重复参数（Express 给数组）→ 400（避免隐式转字符串）
 *      · 空 / 没传 → 默认配额
 */

/** 读白名单与默认配额（env 不传默认 process.env，便于单测） */
export function readQuotaConfig(env = process.env) {
  const rawIds = String(env?.OPENLOG_PAI_QUOTA_IDS ?? '');
  const ids = [...new Set(rawIds.split(',').map((x) => x.trim()).filter(Boolean))];
  const single = String(env?.OPENLOG_PAI_QUOTA ?? '').trim();
  const list = ids.length > 0 ? ids : (single ? [single] : []);
  const defaultQuota = list.includes(single) ? single : (list[0] || '');
  return { list, defaultQuota };
}

/**
 * 校验请求里的 quotaId，返回最终 quotaId。
 *
 * @returns {{ok:true, quotaId:string, list:string[], defaultQuota:string}
 *          | {ok:false, code:'QUOTA_NOT_ALLOWED', error:string, list:string[]}}
 */
export function resolveQuota({ query, env = process.env } = {}) {
  const { list, defaultQuota } = readQuotaConfig(env);
  const raw = query?.quotaId;
  const available = list.join(', ') || '（空）';

  if (Array.isArray(raw)) {
    return {
      ok: false,
      code: 'QUOTA_NOT_ALLOWED',
      error: `quotaId 只能传一个（收到重复参数）—— 当前可选：${available}`,
      list,
    };
  }
  if (raw === undefined || raw === null) {
    return { ok: true, quotaId: defaultQuota, list, defaultQuota };
  }
  const id = String(raw).trim();
  if (!id) return { ok: true, quotaId: defaultQuota, list, defaultQuota };
  if (!list.includes(id)) {
    return {
      ok: false,
      code: 'QUOTA_NOT_ALLOWED',
      error: `配额 ${id} 不在白名单（OPENLOG_PAI_QUOTA_IDS）里 —— 当前可选：${available}`,
      list,
    };
  }
  return { ok: true, quotaId: id, list, defaultQuota };
}

/** 路由里常用的：解析失败直接返回 400 JSON（返回 true = 已发送响应，调用方 return） */
export function rejectQuota(res, resolved) {
  if (resolved.ok) return false;
  res.status(400).json({ ok: false, code: resolved.code, error: resolved.error });
  return true;
}
