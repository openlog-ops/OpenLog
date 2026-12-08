#!/usr/bin/env node
/**
 * PAI 权限自检 —— 一条命令看全部 action 的通断。
 *
 * 用法：
 *   node scripts/check-pai-perms.mjs
 *   node scripts/check-pai-perms.mjs --instance dsw-xxxx   # 指定实例
 *
 * 判定口径（很关键）：
 *   200 / 参数错误  → 鉴权已过，权限 OK
 *   NoPermission    → 真缺权限
 *   404 NotFound    → **路径错**，不能据此判断权限（服务端在鉴权前就返回 404）
 *   403 ExplicitDeny→ 被 SCP / 权限边界挡，不是身份策略问题
 *
 * 写操作一律不发真实请求（只做签名前的干跑），避免误停别人的实例。
 */
import 'dotenv/config';
import { signV3Request } from '../server/pai/sign-v3.js';
import { listQuotaWorkloads } from '../server/pai/quota.js';

const HOST = (region) => `pai-dsw.${region}.aliyuncs.com`;
const REGION = process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu';
const WORKSPACE = process.env.OPENLOG_PAI_WORKSPACE || '';
const QUOTA = process.env.OPENLOG_PAI_QUOTA || '';

const cred = {
  accessKeyId: process.env.ALIBABA_CLOUD_ACCESS_KEY_ID,
  accessKeySecret: process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET,
};

if (!cred.accessKeyId || !cred.accessKeySecret) {
  console.error('❌ 缺少 ALIBABA_CLOUD_ACCESS_KEY_ID / _SECRET（检查 .env）');
  process.exit(1);
}

/** 找一个真实实例（优先从工作负载列表里取 DSW） */
async function pickInstance() {
  const argIdx = process.argv.indexOf('--instance');
  if (argIdx > 0 && process.argv[argIdx + 1]) return process.argv[argIdx + 1];
  try {
    const r = await listQuotaWorkloads({ credentials: cred, regionId: REGION, quotaId: QUOTA, pageSize: 100 });
    const dsw = (r.workloads || []).find((w) => String(w.type || '').toLowerCase() === 'dsw');
    if (dsw?.id) return dsw.id;
  } catch { /* 取不到就留空，脚本会跳过实例级检查 */ }
  return '';
}

/** 发一次请求，归类结果 */
async function probe({ action, path, method = 'GET', body = null, version = '2022-01-01' }) {
  const params = WORKSPACE ? { WorkspaceId: WORKSPACE } : {};
  const req = signV3Request({
    action, version, params, credentials: cred, host: HOST(REGION),
    pathname: path, method, body: body || '',
    extraHeaders: body ? { 'content-type': 'application/json' } : {},
  });

  let res;
  try {
    res = await fetch(req.url, {
      method, headers: req.headers,
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    return { verdict: 'network', detail: String(err?.message || err).slice(0, 60) };
  }

  const text = await res.text();
  const code = (text.match(/"Code"\s*:\s*"([^"]+)"/) || [])[1] || '';

  /**
   * 判定顺序（踩过三次才定下来）：
   *
   * 1. **先读 PolicyType** —— 这是唯一能区分「身份策略没给」和「被 SCP/边界封」的字段。
   *    实测响应尾部：`"NoPermissionType":"ExplicitDeny","PolicyType":"AccountLevelIdentityBasedPolicy"`
   *    这种情况是身份策略里没有 Allow（默认拒绝），不是边界拦截。
   *    两者的处置方式完全不同：前者加 Allow 就行，后者要找资源目录管理员。
   *
   * 2. **再看 HTTP 状态**：200 = 通。
   *
   * 3. **再看错误码**：NoPermission/Forbidden = 缺权限；裸 AccessDenied = 边界。
   *
   * ⚠️ 不能拿 `text` 里有没有 "ExplicitDeny" 字样做判据 —— 它出现在
   *    `NoPermissionType` 字段里，正常缺权限的响应也带。
   * ⚠️ 也不能拿 "AccessDenied" 做判据 —— `accessDeniedDetail` 是普通拒绝的详情容器。
   */
  const policyType = (text.match(/"PolicyType"\s*:\s*"([^"]+)"/) || [])[1] || '';
  if (/ResourceDirectorySCP|PermissionBoundary/i.test(policyType)) {
    return { verdict: 'scp', detail: policyType };
  }

  if (res.ok) return { verdict: 'ok', detail: `HTTP ${res.status}` };

  if (policyType) {
    return { verdict: 'no-perm', detail: `${code || 'NoPermission'} (${policyType})` };
  }
  if (/NoPermissionError|NoPermission|Forbidden|not authorized|PERMISSION_DENIED/i.test(text)) {
    return { verdict: 'no-perm', detail: code || 'NoPermission' };
  }
  if (/"Code"\s*:\s*"AccessDenied"/.test(text)) return { verdict: 'scp', detail: 'AccessDenied' };
  if (res.status === 404 || /InvalidAction\.NotFound|InvalidApi\.NotFound/i.test(text)) {
    return { verdict: 'bad-path', detail: code || 'NotFound' };
  }
  // 400/500 的参数或服务端错误：说明已经过鉴权
  return { verdict: 'ok', detail: `HTTP ${res.status} ${code}`.trim() };
}

async function main() {
  const inst = await pickInstance();
  console.log('PAI 权限自检');
  console.log(`  地域 ${REGION} · 工作空间 ${WORKSPACE || '(未设)'} · 配额 ${QUOTA || '(未设)'}`);
  console.log(`  实例 ${inst || '(未取到，跳过实例级检查)'}`);
  console.log('');
  console.log('  ' + 'Action'.padEnd(32) + '结果');
  console.log('  ' + '─'.repeat(52));

  const cases = [
    // 读
    ['ListInstances', '/api/v2/instances', 'GET'],
    ['GetInstance', inst && `/api/v2/instances/${inst}`, 'GET'],
    ['GetInstanceEvents', inst && `/api/v2/instances/${inst}/events`, 'GET'],
    ['GetMetrics', inst && `/api/v2/instance/${inst}/cms/metrics?Namespace=acs_pai_quota&MetricName=CARD_GPU_DUTY_CYCLE&Length=1`, 'GET'],
    ['GetIdleInstanceCuller', inst && `/api/v2/instances/${inst}/idleinstanceculler`, 'GET'],
    ['GetInstanceShutdownTimer', inst && `/api/v2/instances/${inst}/shutdowntimer`, 'GET'],
    ['ListInstanceSnapshot', inst && `/api/v2/instances/${inst}/snapshots`, 'GET'],
    ['ListInstanceStatistics', '/api/v2/instancestatistics', 'GET'],
    // 写（不发真实请求，只验证签名前的构造）
    ['StopInstance', inst && `/api/v2/instances/${inst}/stop`, 'PUT', true],
    ['StartInstance', inst && `/api/v2/instances/${inst}/start`, 'PUT', true],
    ['DeleteInstance', inst && `/api/v2/instances/${inst}`, 'DELETE', true],
    ['CreateIdleInstanceCuller', inst && `/api/v2/instances/${inst}/idleinstanceculler`, 'PUT', true],
    ['DeleteIdleInstanceCuller', inst && `/api/v2/instances/${inst}/idleinstanceculler`, 'DELETE', true],
    ['CreateInstanceShutdownTimer', inst && `/api/v2/instances/${inst}/shutdowntimer`, 'PUT', true],
  ];

  const tally = { ok: 0, 'no-perm': 0, scp: 0, 'bad-path': 0, network: 0, dry: 0 };

  for (const [action, path, method, isWrite] of cases) {
    if (!path) {
      console.log('  ' + action.padEnd(32) + '⏭  跳过（无实例 ID）');
      continue;
    }
    if (isWrite) {
      // 写操作：只确认请求能构造出来，绝不发请求
      const params = WORKSPACE ? { WorkspaceId: WORKSPACE } : {};
      signV3Request({
        action, version: '2022-01-01', params, credentials: cred, host: HOST(REGION),
        pathname: path, method, body: method === 'DELETE' ? '' : '{}',
        extraHeaders: method === 'DELETE' ? {} : { 'content-type': 'application/json' },
      });
      console.log('  ' + action.padEnd(32) + '⏭  干跑通过（写操作不实发）');
      tally.dry += 1;
      continue;
    }
    const r = await probe({ action, path, method });
    const mark = { ok: '✅', 'no-perm': '❌ 无权限', scp: '⛔ 被 SCP/边界挡', 'bad-path': '⚠️  路径待修', network: '🌐 网络' }[r.verdict];
    console.log('  ' + action.padEnd(32) + `${mark}  ${r.detail}`);
    tally[r.verdict] += 1;
  }

  console.log('');
  console.log('  ─'.repeat(26));
  console.log(`  读接口：${tally.ok} 通 / ${tally['no-perm']} 缺权限 / ${tally.scp} 被边界挡 / ${tally['bad-path']} 路径待修`);
  console.log(`  写接口：${tally.dry} 个干跑通过（未实发）`);
  if (tally['no-perm'] > 0) {
    console.log('');
    console.log('  还缺权限。需要补的策略：');
    console.log('    { "Effect": "Allow", "Action": ["paidsw:*"], "Resource": "*" }');
  }
  if (tally.scp > 0) {
    console.log('');
    console.log('  有请求被 SCP / 权限边界挡（不是身份策略问题）—— 需要管理员在资源目录或权限边界里放行。');
  }
  if (tally['bad-path'] > 0) {
    console.log('');
    console.log('  有路径返回 404：说明该 action 的 URL 与我记录的版本不一致，需要按最新 OpenAPI 元数据修正。');
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
