/**
 * 云监控采集器（namespace `acs_pai_quota`）。
 *
 * 这是 PAI 算力观测的**唯一官方数据源**：配额/节点/实例的「分配量」可以从
 * PAI OpenAPI 拿，但「实际在不在算」只有云监控有。
 *
 * 与 PAI OpenAPI 的关键差异（实测确认，踩过才知道）：
 *   · pai-dsw   → V3 签名（ACS3-HMAC-SHA256）+ ROA 风格（/api/v2/instances）
 *   · cms       → 老 RPC 签名（query 带 Signature）+ RPC 风格（?Action=DescribeMetricList）
 * 同一个账号下两种产品用两种协议，签名实现不能混用。
 *
 * 用到的四个接口（都走同一个 `callCms`）：
 *   DescribeMetricList      整段时间序列，点多但慢（要扫全窗口）
 *   DescribeMetricLast      每个维度组合的**最新一点**，只回一条，比 List 快
 *   DescribeMetricTop       TOP N（按 Average/Maximum 排序），回答「哪台最差」
 *   DescribeMetricMetaList  指标字典（88 条），**元数据不变，进程内缓存 1 小时**
 *
 * 指标名不要凭记忆写 —— 全部从 `metric-catalog.js` 的常量取，那里有官方 Description
 * 和 Dimensions，也有官方把 DUTY 拼成 DUTTY 这种坑的记录。
 *
 * 四个核心指标（dimensions 见下）：
 *   QUOTA_GPU_ACCELERATOR_REQUEST      配额已分配卡数     {quotaId}
 *   QUOTA_GPU_ACCELERATOR_DUTTY_UTIL   配额 GPU 利用率%   {quotaId}
 *   NODE_GPU_ACCELERATOR_REQUEST       节点已分配卡数     {quotaId} 返回所有节点
 *   CARD_GPU_DUTY_CYCLE                单卡利用率%        {quotaId,nodeId} 返回该节点所有卡
 *
 * ── 实测记录（2026-12-03 / cn-wulanchabu / 窗口 2h / Period 300，各跑 5 次取中位数）──
 *   QUOTA_GPU_ACCELERATOR_REQUEST      Last 153ms  1 点     List 306ms   26 点
 *   QUOTA_GPU_ACCELERATOR_DUTTY_UTIL   Last 135ms  1 点     List 287ms   26 点
 *   NODE_GPU_ACCELERATOR_REQUEST       Last 182ms  6 点     List 356ms  156 点
 *   CARD_GPU_DUTY_CYCLE                Last 182ms 12 点     List 418ms  312 点
 *   → Last 快 49%~57%，解析出来的数据量少 26 倍；整份 snapshot（10 个请求）943ms vs 1041ms。
 *   → `DescribeMetricMetaList` 冷 225ms / 命中缓存 0ms，TotalCount=88 与字典逐字段一致。
 *   → ⚠️ 当前 AK **没有** `cms:DescribeMetricTop` 权限：HTTP 200 +
 *      `{Code:403, Message:"ExplicitDeny"}`。接口已实现并有单测覆盖，开通 RAM 权限后即可用。
 */
import { signRpcRequest, commonParams } from './sign.js';
import { CMS_NAMESPACE, QUOTA_METRICS, NODE_METRICS, CARD_METRICS } from './metric-catalog.js';

const CMS_HOST = (regionId) => `metrics.${regionId}.aliyuncs.com`;
const CMS_VERSION = '2019-01-01';

/**
 * 网络层重试次数。
 *
 * 这条链路上偶发 `ECONNRESET`（TLS 握手期被中间设备掐断），重试一次就好；
 * HTTP 层的错误（403/400/Throttling）**不重试** —— 那是权限或参数问题，重试只是
 * 把限流打得更狠。
 */
const NETWORK_RETRIES = Number(process.env.CMS_NETWORK_RETRIES || 2);

/** 指标字典的缓存时长：元数据基本不会变，1 小时足够 */
const META_TTL_MS = 60 * 60 * 1000;

/** regionId|namespace → { at, metrics } */
const metaCache = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 阿里云返回的时间戳是毫秒，转成 ISO 便于阅读 */
const toIso = (ms) => new Date(Number(ms)).toISOString();

/**
 * 调一个云监控接口（RPC 风格）。
 *
 * @param {object} opts
 * @param {string} opts.action
 * @param {Record<string, any>} opts.params
 * @param {{accessKeyId:string, accessKeySecret:string, securityToken?:string}} opts.credentials
 * @param {string} opts.regionId
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.retries] 网络错误重试次数（不含首次）
 */
/**
 * 云监控 API 的时间参数格式。
 *
 * ## 为什么必须是**带时区**的 ISO
 *
 * 原来两处（`attribution-live.js` 的 fmtTime、本文件 `collectQuotaSnapshot` 的 fmt）
 * 都写成 `d.toISOString().replace('T',' ').replace(/\.\d{3}Z$/,'')` ——
 * 产出 `2026-12-14 10:30:00`，**一个没有时区的字符串**。
 * 云监控把这种串当**北京时间**解析，于是「最近一小时」实际查的是 8 小时前那一小时。
 *
 * 2026-12-14 实测（cn-wulanchabu / CARD_GPU_DUTY_CYCLE / period 300）：
 * ```
 * 无时区 "2026-12-14 09:32:24"  → 最新点 02:30Z（距今 482 分钟 = 8 小时）
 * ISO 带 Z "…T09:32:24.000Z"    → 最新点 10:30Z（距今 2 分钟）   ← 正确
 * 带 +08:00 偏移                 → parse param time error（接口不接受）
 * ```
 * 所以正确写法就是 `toISOString()` 原样。
 */
export function formatCmsTime(v) {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'number') return new Date(v).toISOString();
  return String(v);
}

export async function callCms({
  action, params = {}, credentials, regionId, timeoutMs = 10000, retries = NETWORK_RETRIES,
}) {
  if (!credentials?.accessKeyId || !credentials?.accessKeySecret) {
    throw new Error('缺少 AccessKeyId / AccessKeySecret');
  }
  const all = commonParams({
    action, version: CMS_VERSION,
    accessKeyId: credentials.accessKeyId,
    regionId,
    securityToken: credentials.securityToken,
    extra: params,
  });
  for (const k of Object.keys(all)) {
    if (all[k] === undefined || all[k] === null || all[k] === '') delete all[k];
  }
  const qs = signRpcRequest(all, { method: 'GET', accessKeySecret: credentials.accessKeySecret });

  let res;
  let netErr;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    netErr = null;
    try {
      res = await fetch(`https://${CMS_HOST(regionId)}/?${qs}`, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json' },
      });
      break;
    } catch (err) {
      netErr = err;
      const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      if (timeout || attempt === retries) break;
      await sleep(150 * 2 ** attempt);
    }
  }
  if (!res) {
    const timeout = netErr?.name === 'TimeoutError' || netErr?.name === 'AbortError';
    return {
      ok: false,
      error: timeout ? `请求超时（${timeoutMs}ms）` : `网络错误：${netErr?.message || netErr}`,
    };
  }

  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      code: body?.Code,
      error: body?.Message || `HTTP ${res.status}`,
      requestId: body?.RequestId,
    };
  }

  // HTTP 200 也可能是失败：云监控/RAM 的部分拒绝（实测 DescribeMetricTop 未授权时）
  // 会以 200 + `{Code:403, Message:"ExplicitDeny"}` 的形式回来。
  // 只认 `Code` 为 200/'200'/'Success' 或缺省，其余一律当错误 —— 不然会得到
  // 「接口成功、数据为空」这种最误导的结果。
  const codeRaw = body?.Code;
  const codeStr = codeRaw === undefined || codeRaw === null ? '' : String(codeRaw);
  const failed = body?.Success === false
    || (codeStr !== '' && codeStr !== '200' && codeStr.toLowerCase() !== 'success');
  if (failed) {
    return {
      ok: false,
      status: res.status,
      code: codeRaw,
      error: body?.Message || `接口返回错误码 ${codeStr}`,
      requestId: body?.RequestId,
    };
  }

  return { ok: true, status: res.status, body };
}

/**
 * 把 `Datapoints` 解析成数组。
 *
 * 云监控返回的 `Datapoints` 是**字符串**（里面是 JSON 数组），但不同接口/版本偶尔
 * 直接给数组，两种都要吃。
 */
function parseDatapoints(raw) {
  if (typeof raw === 'string') {
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }
  return Array.isArray(raw) ? raw : [];
}

/** 统一成 {ts, iso, value, dims}，按时间升序，丢掉没有时间戳的脏点 */
function normalizePoints(arr, valueOf = (p) => Number(p.Value ?? p.value ?? 0)) {
  return arr
    .map((p) => ({
      ts: Number(p.timestamp) || 0,
      iso: toIso(p.timestamp),
      value: valueOf(p),
      dims: {
        quotaId: p.quotaId, nodeId: p.nodeId, gpu: p.gpu, userId: p.userId,
      },
    }))
    .filter((p) => p.ts > 0)
    .sort((a, b) => a.ts - b.ts);
}

/**
 * 拉一段时间内的指标点。
 *
 * @returns {{ok: boolean, points: Array<{ts:number, iso:string, value:number, dims:object}>, error?: string}}
 */
export async function queryMetric({
  credentials, regionId, namespace = CMS_NAMESPACE, metricName, dimensions, startTime, endTime, period = 300,
}) {
  const r = await callCms({
    action: 'DescribeMetricList',
    params: {
      Namespace: namespace,
      MetricName: metricName,
      Dimensions: JSON.stringify(dimensions || {}),
      StartTime: startTime,
      EndTime: endTime,
      Period: period,
    },
    credentials, regionId,
  });
  if (!r.ok) return { ok: false, points: [], error: r.error, code: r.code };

  return { ok: true, points: normalizePoints(parseDatapoints(r.body?.Datapoints)) };
}

/**
 * 分页拉取一段窗口的全部指标点（`Length=1440` + `NextToken` 循环）。
 *
 * ## 为什么单独一个函数而不改 `queryMetric`
 *
 * - 实时快照/归因走的是 `queryMetric`（60 分钟窗口，点数远小于 1440 一页）——
 *   给它加分页只会给现有链路添风险。
 * - 回填要拉「一天 / 多天」的窗口，实测单节点 1 天 3800 点（3 页）→ **不分页会截断**。
 *
 * ## 实测（2026-12-15，acs_pai_quota / CARD_GPU_DUTY_CYCLE / period 300）
 *
 * ```
 * 1 天单节点：Length=1440 + NextToken → 3 页 / 3800 点 / 唯一 (ts,gpu) 3800
 *             时间点 262（< 288）—— 历史本来就有缺档，**不是分页丢的**
 * 调用量：6 节点 x 30 天 x 3 页 ≈ 540 次；DSW 1 天 1152 点一页拿全
 * ```
 *
 * ⚠ **Namespace 必须用 `CMS_NAMESPACE`（acs_pai_quota），不要手写字面量** ——
 * 探针里手写 `acs_pai_dsw` 时同一个 (ts,gpu) 会挂多个 jobId/pod，看起来像「翻页重复」。
 *
 * @param {object} opts
 * @param {number} [opts.maxPages=200] 安全阀：防止 NextToken 死循环
 * @param {(p:{page:number,count:number,total:number})=>void} [opts.onPage]
 */
export async function queryMetricPaged({
  credentials, regionId, namespace = CMS_NAMESPACE, metricName, dimensions,
  startTime, endTime, period = 300, maxPages = 200, pageSize = 1440, onPage,
} = {}) {
  const points = [];
  const seenTokens = new Set();
  let token;
  let pages = 0;
  for (let i = 0; i < maxPages; i += 1) {
    const params = {
      Namespace: namespace,
      MetricName: metricName,
      Dimensions: JSON.stringify(dimensions || {}),
      StartTime: startTime,
      EndTime: endTime,
      Period: period,
      Length: pageSize,
    };
    if (token) params.NextToken = token;
    const r = await callCms({ action: 'DescribeMetricList', params, credentials, regionId });
    if (!r.ok) {
      // status 回传给调用方（回填脚本按 429/5xx 决定要不要再重试；callCms 只重试网络错误）
      return { ok: false, points: [], pages, error: r.error, code: r.code, status: r.status };
    }
    pages += 1;
    const arr = parseDatapoints(r.body?.Datapoints);
    points.push(...normalizePoints(arr));
    if (typeof onPage === 'function') onPage({ page: pages, count: arr.length, total: points.length });
    const next = r.body?.NextToken;
    if (!next) { token = undefined; break; }
    if (seenTokens.has(next)) {
      // NextToken 自环 = 服务端问题；停下并如实报告，不能无限转
      return { ok: false, points, pages, error: 'NextToken 重复（分页自环）', code: 'PAGINATION_LOOP' };
    }
    seenTokens.add(next);
    token = next;
  }
  const truncated = Boolean(token);
  return { ok: true, points, pages, truncated };
}


/**
 * 取每个维度组合的**最新一点**。
 *
 * 比 DescribeMetricList 省：List 要把整个窗口的点全扫出来再自己取最新，Last 只回一条
 * （每个维度组合一条）。做「现在水位是多少」这类面板用这个，历史曲线才用 List。
 *
 * @param {object} opts
 * @param {string} [opts.startTime] 给了就限定窗口（默认接口自己取最近 1 小时）
 * @param {number} [opts.length] 每个维度组合最多回几个点（默认 1）
 * @returns {{ok: boolean, points: Array<{ts:number, iso:string, value:number, dims:object}>, error?: string}}
 */
export async function describeMetricLast({
  credentials, regionId, namespace = CMS_NAMESPACE, metricName, dimensions,
  startTime, endTime, period, length, timeoutMs,
}) {
  const params = {
    Namespace: namespace,
    MetricName: metricName,
    Dimensions: JSON.stringify(dimensions || {}),
  };
  if (period) params.Period = period;
  if (startTime) params.StartTime = startTime;
  if (endTime) params.EndTime = endTime;
  if (length) params.Length = length;

  const r = await callCms({ action: 'DescribeMetricLast', params, credentials, regionId, timeoutMs });
  if (!r.ok) return { ok: false, points: [], error: r.error, code: r.code };

  return { ok: true, points: normalizePoints(parseDatapoints(r.body?.Datapoints)) };
}

/** DescribeMetricTop 支持的排序字段 */
const TOP_ORDERBY = ['Average', 'Maximum', 'Minimum', 'Sum', 'Value'];

/**
 * TOP N —— 回答「哪台节点 / 哪张卡最差」。
 *
 * 与 List 的差别是**服务端排序**：List 回来的是全量点，排序得自己写；
 * Top 直接按聚合值降序返回 N 条，维度还带着（nodeId/gpu），拿来就能用。
 *
 * ⚠️ 实测当前 AK 没有 `cms:DescribeMetricTop`：接口回 HTTP 200 +
 * `{Code:403, Message:"ExplicitDeny"}`，`callCms` 会把它当失败（见那里的注释）。
 * 开通 RAM 权限后无需改代码即可用 —— 所以这里不吞错，原样把 code/error 交给调用方。
 *
 * @param {string} [opts.orderby='Average'] 排序字段：Average | Maximum | Minimum | Sum | Value
 * @param {number} [opts.limit=10] 返回条数
 * @param {number} [opts.period=300] 聚合粒度（秒）
 */
export async function describeMetricTop({
  credentials, regionId, namespace = CMS_NAMESPACE, metricName, dimensions,
  orderby = 'Average', limit = 10, startTime, endTime, period = 300, timeoutMs,
}) {
  const field = TOP_ORDERBY.find((f) => f.toLowerCase() === String(orderby).toLowerCase());
  if (!field) throw new Error(`orderby 只能是 ${TOP_ORDERBY.join(' / ')}，收到 ${orderby}`);

  const params = {
    Namespace: namespace,
    MetricName: metricName,
    Dimensions: JSON.stringify(dimensions || {}),
    Orderby: field,
    Length: limit,
    Period: period,
  };
  if (startTime) params.StartTime = startTime;
  if (endTime) params.EndTime = endTime;

  const r = await callCms({ action: 'DescribeMetricTop', params, credentials, regionId, timeoutMs });
  if (!r.ok) return { ok: false, points: [], orderby: field, error: r.error, code: r.code };

  // Top 的每个点带的是统计字段（Average/Maximum/...），不是 Value
  const points = normalizePoints(
    parseDatapoints(r.body?.Datapoints),
    (p) => Number(p[field] ?? p.Value ?? p.Average ?? 0),
  );
  return { ok: true, points, orderby: field };
}

/** 把 DescribeMetricMetaList 的一条转成与 metric-catalog.js 同构的条目 */
function normalizeMeta(res) {
  let labels = [];
  try {
    const raw = typeof res.Labels === 'string' ? JSON.parse(res.Labels) : res.Labels;
    labels = Array.isArray(raw) ? raw : [];
  } catch { labels = []; }
  const labelOf = (k) => labels.find((l) => l?.name === k)?.value;
  let label = '';
  try { label = JSON.parse(labelOf('displayName') || '{}').zh || ''; } catch { label = ''; }

  const desc = res.Description || '';
  const name = res.MetricName;
  return {
    name,
    scope: name.startsWith('HYPER_NODE_') ? 'hypernode'
      : name.startsWith('QUOTA_') ? 'quota'
        : name.startsWith('NODE_') ? 'node'
          : name.startsWith('CARD_') ? 'card' : 'other',
    use: labelOf('metricCategory') || '',
    unit: res.Unit || '',
    desc,
    label,
    dimensions: String(res.Dimensions || '').split(',').map((s) => s.trim()).filter(Boolean),
    periods: String(res.Periods || '').split(',').map((s) => Number(s.trim())).filter((n) => n > 0),
    // 「废弃」有时只标在 displayName 上（实测 *_DISK_*_IO_TOTAL 就是），两处都要看
    deprecated: `${desc} ${label}`.includes('废弃'),
  };
}

/**
 * 指标字典（namespace 下所有指标 + Description + Dimensions）。
 *
 * **带缓存**：元数据不会变，进程内缓存 1 小时。调用方每次刷新都能安全地调，
 * 不会为此多打请求（限流是 50 次/秒，一个页面刷新就是 8 次，省下来都是余量）。
 *
 * @param {object} opts
 * @param {boolean} [opts.force=false] 跳过缓存
 * @param {number} [opts.ttlMs] 自定义缓存时长
 * @param {number} [opts.pageSize=100] 每页条数（88 条也要翻页，别信默认值）
 * @returns {{ok:boolean, cached:boolean, metrics:Array, total:number, error?:string}}
 */
export async function describeMetricMetaList({
  credentials, regionId, namespace = CMS_NAMESPACE, ttlMs = META_TTL_MS,
  force = false, pageSize = 100, timeoutMs,
} = {}) {
  const key = `${regionId}|${namespace}`;
  const hit = metaCache.get(key);
  if (!force && hit && Date.now() - hit.at < ttlMs) {
    return { ok: true, cached: true, metrics: hit.metrics, total: hit.metrics.length };
  }

  const metrics = [];
  let total = Infinity;
  let page = 1;
  while (metrics.length < total && page <= 50) {
    const r = await callCms({
      action: 'DescribeMetricMetaList',
      params: { Namespace: namespace, PageNumber: page, PageSize: pageSize },
      credentials, regionId, timeoutMs,
    });
    if (!r.ok) {
      return { ok: false, cached: false, metrics: [], total: 0, error: r.error, code: r.code };
    }
    // 阿里云的列表字段是 { Resources: { Resource: [...] } }，不是裸数组
    const res = r.body?.Resources;
    const list = Array.isArray(res) ? res : (res?.Resource ?? []);
    total = Number(r.body?.TotalCount ?? list.length);
    metrics.push(...list.map(normalizeMeta));
    if (list.length === 0) break;
    page += 1;
  }

  metaCache.set(key, { at: Date.now(), metrics });
  return { ok: true, cached: false, metrics, total: metrics.length };
}

/** 清缓存（测试与「换账号」场景用） */
export function clearMetricMetaCache() {
  metaCache.clear();
}

/** 把点序列按维度聚成「最新值」表 */
export function latestByDim(points, key) {
  const out = new Map();
  for (const p of points) {
    const k = String(p.dims?.[key] ?? '');
    if (!k) continue;
    const prev = out.get(k);
    if (!prev || p.ts >= prev.ts) out.set(k, p);
  }
  return out;
}

/**
 * 取一批点：**Last 优先，List 兜底**。
 *
 * 为什么不是无脑 Last：窗口跨度大、或该维度组合在窗口内没有点时，Last 会回空数组；
 * 那种情况下 List 通常也拿不到东西，但「Last 成功但空」和「Last 失败」必须分开处理 ——
 * 前者不该记 error（没数据是正常状态），后者才记。
 *
 * @returns {{ok:boolean, points:Array, mode:'last'|'list', error?:string, code?:string}}
 */
async function fetchPoints({
  credentials, regionId, metricName, dimensions, startTime, endTime, period, prefer = 'last', timings,
}) {
  if (prefer === 'last') {
    const t0 = performance.now();
    const last = await describeMetricLast({
      credentials, regionId, metricName, dimensions, startTime, endTime, period,
    });
    timings?.push({ metric: metricName, mode: 'last', ms: Math.round(performance.now() - t0), ok: last.ok, points: last.points.length });
    if (last.ok && last.points.length > 0) return { ...last, mode: 'last' };
    // Last 失败或回空 → 走 List 兜底；错误只报 List 那一次，免得同一个原因在 errors 里出现两遍
  }

  const t0 = performance.now();
  const list = await queryMetric({
    credentials, regionId, metricName, dimensions, startTime, endTime, period,
  });
  timings?.push({ metric: metricName, mode: 'list', ms: Math.round(performance.now() - t0), ok: list.ok, points: list.points.length });
  return { ...list, mode: 'list' };
}

/**
 * 一次采集：配额水位 + 利用率 + 每节点分配 + 每卡利用率。
 *
 * 返回结构对前端是契约，**只加字段不改字段名**。新增：
 *   · `source`     本次各指标实际走的接口（'last' | 'list' | 'mixed'）
 *   · `sampledAt`  配额指标里最新那个点的 ISO 时间（判断数据新不新鲜）
 *   · `timings`    每个指标耗时（ms），排查「为什么这次慢」用
 *
 * @param {object} opts
 * @param {string} opts.quotaId
 * @param {string} opts.regionId
 * @param {object} opts.credentials
 * @param {Date|string} opts.startTime
 * @param {Date|string} opts.endTime
 * @param {number} [opts.period]
 * @param {number} [opts.concurrency] 单卡查询按节点并发
 * @param {'last'|'list'} [opts.prefer='last'] 优先走哪个接口（'list' 用于强制对账）
 */
export async function collectQuotaSnapshot({
  quotaId, regionId, credentials, startTime, endTime, period = 300, concurrency = 4, prefer = 'last',
}) {
  // 带时区的 ISO（见 formatCmsTime 的实测记录）—— 无时区会被当成北京时间，数据会旧 8 小时
  const fmt = formatCmsTime;
  const st = fmt(startTime);
  const en = fmt(endTime);
  const dims = { quotaId };
  const timings = [];
  const modes = new Set();

  const [req, total, util, nodeReq] = await Promise.all([
    fetchPoints({ credentials, regionId, metricName: QUOTA_METRICS.GPU_ALLOCATED, dimensions: dims, startTime: st, endTime: en, period, prefer, timings }),
    fetchPoints({ credentials, regionId, metricName: QUOTA_METRICS.GPU_TOTAL, dimensions: dims, startTime: st, endTime: en, period, prefer, timings }),
    fetchPoints({ credentials, regionId, metricName: QUOTA_METRICS.GPU_UTIL, dimensions: dims, startTime: st, endTime: en, period, prefer, timings }),
    fetchPoints({ credentials, regionId, metricName: NODE_METRICS.GPU_ALLOCATED, dimensions: dims, startTime: st, endTime: en, period, prefer, timings }),
  ]);

  const errors = [];
  for (const [name, r] of [['配额调度量', req], ['配额总量', total], ['配额利用率', util], ['节点调度量', nodeReq]]) {
    if (!r.ok) errors.push(`${name}: ${r.error}${r.code ? ` (${r.code})` : ''}`);
    else modes.add(r.mode);
  }

  const allocLatest = latestByDim(req.points, 'quotaId');
  const totalLatest = latestByDim(total.points, 'quotaId');
  const utilLatest = latestByDim(util.points, 'quotaId');
  const nodes = [...latestByDim(nodeReq.points, 'nodeId').entries()]
    .map(([nodeId, p]) => ({ nodeId, allocatedCards: p.value, at: p.iso }))
    .sort((a, b) => a.nodeId.localeCompare(b.nodeId));

  // 逐节点拉单卡利用率（并发受限，避免触发 50 次/秒限流）
  const cardResults = [];
  for (let i = 0; i < nodes.length; i += concurrency) {
    const batch = nodes.slice(i, i + concurrency);
    const rs = await Promise.all(batch.map(async (n) => {
      const r = await fetchPoints({
        credentials, regionId, metricName: CARD_METRICS.GPU_UTIL,
        dimensions: { quotaId, nodeId: n.nodeId },
        startTime: st, endTime: en, period, prefer, timings,
      });
      if (!r.ok) {
        errors.push(`单卡利用率 ${n.nodeId}: ${r.error}${r.code ? ` (${r.code})` : ''}`);
        return [];
      }
      modes.add(r.mode);
      return [...latestByDim(r.points, 'gpu').entries()].map(([gpu, p]) => ({
        nodeId: n.nodeId, gpu, utilization: p.value, at: p.iso,
      }));
    }));
    cardResults.push(...rs.flat());
  }

  const cards = cardResults.sort((a, b) => (a.nodeId + a.gpu).localeCompare(b.nodeId + b.gpu));
  const idleCards = cards.filter((c) => c.utilization <= 0);
  const allocated = allocLatest.size ? [...allocLatest.values()][0].value : null;
  const totalCards = totalLatest.size ? [...totalLatest.values()][0].value : null;
  const utilization = utilLatest.size ? [...utilLatest.values()][0].value : null;

  const sampleTimes = [req, total, util, nodeReq]
    .flatMap((r) => r.points.map((p) => p.ts))
    .filter((ts) => ts > 0);
  const sampledAt = sampleTimes.length ? toIso(Math.max(...sampleTimes)) : null;

  return {
    quotaId,
    regionId,
    window: { startTime: st, endTime: en, period },
    allocatedCards: allocated,
    totalCards,
    utilizationPercent: utilization,
    nodes,
    cards,
    summary: {
      nodeCount: nodes.length,
      allocatedCardsSum: nodes.reduce((s, n) => s + n.allocatedCards, 0),
      sampledCards: cards.length,
      zeroUtilCards: idleCards.length,
      zeroUtilRatio: cards.length > 0 ? Math.round((idleCards.length / cards.length) * 1000) / 10 : null,
    },
    // —— 以下为新增字段（只加不改）——
    source: modes.size > 1 ? 'mixed' : ([...modes][0] ?? null),
    sampledAt,
    timings,
    errors,
  };
}

/**
 * 数据新鲜度自检。
 *
 * ## 为什么需要它
 *
 * 2026-12-14 线上出现过「窗口在走、采样点不动」：请求 endTime 是 10:30Z，
 * 返回采样点却是 02:30Z（差 8 小时）——根因是时间串没带时区、云监控按北京时间解析。
 *
 * **修好格式不等于以后不会再错**：只要有人把格式改回去、或换了个接口，症状又会是
 * 「页面显示旧数」。而旧数本身是**自洽的**（所有指标都来自同一份快照），从数字上看不出异常 ——
 * 这正是它危险的地方（等式自洽 ≠ 数据新鲜）。
 *
 * 所以显式算「最新采样点离窗口末尾多远」：超过一个 period 就标 stale，
 * 让页面能说「数据是 8 小时前的」，而不是默默展示。
 */
export function computeFreshness({ latestSampleTs, endTimeMs, periodMs = 300_000 }) {
  if (!Number.isFinite(latestSampleTs) || latestSampleTs <= 0 || !Number.isFinite(endTimeMs)) {
    return { stale: false, dataAgeMinutes: null, thresholdMinutes: Math.round((periodMs * 2) / 60_000), latestSampleAt: null };
  }
  // 采样点比窗口末尾还晚（时钟偏差）时按 0 算，不产生负的 age
  const ageMs = Math.max(0, endTimeMs - latestSampleTs);
  /**
   * 阈值 = **两个 period**，不是 1 个。
   *
   * 云监控 5 分钟一个点，采样点必然落在上一档（如 10:35），
   * 离"当前时刻"天然就是「5 分钟 + 采集延迟」—— 用 `ageMs > periodMs` 判的话，
   * **每一个正常时刻都会报「数据陈旧」**。而一旦人习惯了"它总在报"，真出现 8 小时偏差
   * （2026-12-14 那次）时就没人看了。
   *
   * 一个 period 是采样间隔，再给一个 period 是等上一个点到达的合理窗口。
   */
  const thresholdMs = periodMs * 2;
  return {
    stale: ageMs > thresholdMs,
    dataAgeMinutes: Math.round(ageMs / 60_000),
    thresholdMinutes: Math.round(thresholdMs / 60_000),
    latestSampleAt: new Date(latestSampleTs).toISOString(),
  };
}
