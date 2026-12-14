#!/usr/bin/env node
/**
 * 给隔离实例铺一条 **真实 NAS** 挂载记录。
 *
 * ## 为什么从 PAI 反查而不是手抄
 *
 * NAS 的 `uri` 要一字不差才能挂上。手抄有两个风险：抄错一个字符很难查，
 * 而且真实资源标识会出现在命令历史与聊天记录里。
 *
 * 所以这里**从 PAI 真实任务的顶层 `DataSources` 反查**：
 * 找一个 kind=nas 的条目，取它的 `Uri` 与 `MountPath`，直接写进隔离库。
 * 输出只打印掩码，原始值不落到终端。
 *
 * ## 用法
 *
 *   node scripts/seed-e2e-mount.mjs --data-dir /tmp/openlog-e2e-xxx
 *   node scripts/seed-e2e-mount.mjs --data-dir /tmp/... --container-path /mnt/nas
 *
 * 退出码：0 成功；2 找不到 NAS 挂载；3 写入失败。
 */
import 'dotenv/config';
import path from 'node:path';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  return process.argv[i + 1] ?? true;
}

const dataDir = arg('data-dir');
if (!dataDir) {
  console.error('缺少 --data-dir'); process.exit(1);
}
process.env.OPENLOG_DATA_DIR = path.resolve(dataDir);

const { getJob } = await import('../server/pai/dlc.js');
const { listQuotaWorkloads } = await import('../server/pai/quota.js');
const { credentialsFromEnv } = await import('../server/pai/live.js');

const cred = credentialsFromEnv();
if (!cred) { console.error('[seed] 没有 PAI 凭据'); process.exit(1); }

const scope = {
  credentials: cred,
  regionId: process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu',
  workspaceId: process.env.OPENLOG_PAI_JOB_WORKSPACE || process.env.OPENLOG_PAI_WORKSPACE || '',
  timeoutMs: 20000,
};

// ① 从真实任务的顶层 DataSources 里找一个 NAS 条目
const list = await listQuotaWorkloads({
  ...scope, quotaId: process.env.OPENLOG_PAI_QUOTA || '', pageSize: 30, timeoutMs: 20000,
});
const ids = (list?.workloads || []).map((w) => w.id).filter((x) => /^dlc/i.test(x));

let found = null;
for (const id of ids) {
  const d = await getJob({ ...scope, jobId: id }).catch(() => null);
  for (const ds of (d?.body?.DataSources || [])) {
    if (String(ds.DataSourceType) === 'nas' && ds.Uri) { found = ds; break; }
  }
  if (found) break;
}
if (!found) {
  console.error('[seed] 在真实任务里找不到 NAS 类型的 DataSources，无法确定挂载目标');
  process.exit(2);
}

const uri = String(found.Uri);
/** 掩码：只显示 scheme 与主机前 6 位 */
const masked = uri.replace(/^([a-z]+:\/\/)([^/.]{0,6})[^/]*/, (m, sch, h) => `${sch}${h}…`);
const containerPath = String(arg('container-path', found.MountPath || '/mnt/nas')).replace(/\/+$/, '') || '/mnt/nas';
const mountId = String(arg('id', 'mount-e2e-nas'));

const dbm = await import('../server/db/index.js');
await dbm.initDb({});
const M = await import('../server/auth/mounts.js');

await M.upsertMount({
  id: mountId,
  name: 'E2E 测试 NAS（隔离实例专用）',
  kind: 'nas',
  uri,
  containerPath,
  scopeType: 'global',
  writable: true,
  enabled: true,
  // 按 d24 的授权：留空，走挂载点直挂
  credentialRef: '',
});

const rows = await dbm.getDb().all('SELECT id, name, kind, container_path, writable, enabled FROM app_mounts');
console.log('[seed] 挂载已写入：');
for (const r of rows) {
  console.log(`  ${r.id} | ${r.kind} | mountPath=${r.container_path} | writable=${r.writable} | enabled=${r.enabled}`);
}
console.log(`[seed] uri=${masked}（原始值未打印）`);
