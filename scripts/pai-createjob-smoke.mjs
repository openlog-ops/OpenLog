#!/usr/bin/env node
/**
 * CreateJob 短测脚本（派单任务 A1）。
 *
 * 目的：在**把创建能力接到审批按钮之前**，先证明四件事：
 *   ① 请求体正确（PAI 能接受）
 *   ② 任务能真的进入 Running
 *   ③ 主动停止生效
 *   ④ **卡能还回来**（配额账面不残留）
 *
 * 默认只 dry-run。真实创建需要两个开关同时打开：
 *   OPENLOG_PAI_CREATEJOB=1   +   --confirm
 *
 * 安全设计：
 *   · 强制 1 卡、单副本、10 分钟上限、`sleep 60` 这类无副作用命令
 *   · 任务名带 `openlog-smoke-` 前缀与时间戳，一眼能在控制台认出来
 *   · 任一步失败都会尝试停止刚创建的任务（不留残卡）
 *   · 全程打印配额前后对比
 *
 * 用法：
 *   node scripts/pai-createjob-smoke.mjs                 # dry-run，只打印请求体
 *   node scripts/pai-createjob-smoke.mjs --confirm       # 真实创建（需 OPENLOG_PAI_CREATEJOB=1）
 *   node scripts/pai-createjob-smoke.mjs --confirm --bad-image   # 失败注入：故意给错镜像
 */

// .env 必须最先加载：credentialsFromEnv() 在模块求值时就可能读 process.env
import 'dotenv/config';
import { createJob, getJob, stopJob, buildCreateJobBody } from '../server/pai/dlc.js';
import { listQuotaWorkloads, getQuota } from '../server/pai/quota.js';
import { credentialsFromEnv } from '../server/pai/live.js';

const args = process.argv.slice(2);
const confirm = args.includes('--confirm');
const badImage = args.includes('--bad-image');
const timeoutMin = 12;

const regionId = process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu';
const quotaId = process.env.OPENLOG_PAI_QUOTA || '';
// 任务用的 workspace（与 DSW 的 workspace 不是同一个）
const workspaceId = process.env.OPENLOG_PAI_JOB_WORKSPACE || process.env.OPENLOG_PAI_WORKSPACE || '206821';

function log(msg) { console.log(msg); }
function fail(msg) { console.error(`\n✗ ${msg}`); process.exitCode = 1; }

const credentials = credentialsFromEnv();
if (!credentials) fail('缺少 PAI 凭据（应来自 OPENLOG_PAI_AK/SK 或 .env）。dry-run 之外都无法进行。');

const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
const spec = {
  displayName: `openlog-smoke-${stamp}`,
  image: badImage
    ? 'registry.invalid.example.com/definitely-not-exist:0'
    // 节点已缓存该镜像（抄自在跑的真实任务），启动快、不会卡在拉镜像
    : (process.env.OPENLOG_PAI_SMOKE_IMAGE
      || 'ai-bit-acr-registry-vpc.cn-wulanchabu.cr.aliyuncs.com/ai-repo/train_mirror:ppu-train-261130'),
  command: 'sleep 60',
  gpuPerWorker: 1,
  workers: 1,
  cpuPerWorker: 8,
  memoryPerWorker: '64Gi',
  maxRunningMinutes: 10,
  // 灵骏的 WorkspaceId 是 206821（DSW 用的是 200001，别混）
  workspaceId: process.env.OPENLOG_PAI_JOB_WORKSPACE || process.env.OPENLOG_PAI_WORKSPACE || '206821',
};

// ── ① dry-run：只打印请求体 ────────────────────────────────
const built = buildCreateJobBody(spec);
log('=== CreateJob 请求体 ===');
if (!built.ok) {
  fail(`请求体校验未通过：\n  - ${built.problems.join('\n  - ')}`);
} else {
  log(JSON.stringify(built.body, null, 2));
}

log('\n=== 本次短测的约束 ===');
log(`  卡数        1（强制）`);
log(`  副本        1（强制）`);
log(`  时长上限    ${spec.maxRunningMinutes} 分钟`);
log(`  命令        ${spec.command}`);
log(`  镜像        ${spec.image}`);
log(`  任务名      ${spec.displayName}`);

if (!confirm) {
  log('\n（dry-run）没有发送任何请求。要真实创建请加 --confirm，并确保 OPENLOG_PAI_CREATEJOB=1。');
  process.exit(process.exitCode || 0);
}
if (!built.ok) process.exit(1);

if (process.env.OPENLOG_PAI_CREATEJOB !== '1') {
  fail('拒绝执行：真实创建需要 OPENLOG_PAI_CREATEJOB=1。'
    + '\n这是会真实占用算力的写操作，必须显式打开。');
  process.exit(1);
}

const scope = { credentials, regionId, quotaId, workspaceId, timeoutMs: 20000 };

/** 读配额账面卡数；读不到时返回 null（不猜测） */
async function readQuotaCards() {
  try {
    const q = await getQuota(scope);
    if (!q?.ok) return null;
    const quota = q.quota || q.body || {};
    const total = Number(quota.allocatableGpu ?? quota.AllocatableGPU ?? quota.gpuTotal);
    const used = Number(quota.usedGpu ?? quota.UsedGPU ?? quota.gpuUsed);
    if (!Number.isFinite(total) || !Number.isFinite(used)) return null;
    return { total, used, free: total - used };
  } catch { return null; }
}

/** 该任务是否还出现在配额工作负载里 */
async function stillPresent(jobId) {
  try {
    const r = await listQuotaWorkloads({ ...scope, pageSize: 100 });
    if (!r?.ok) return null;
    const list = Array.isArray(r.workloads) ? r.workloads : [];
    return list.some((w) => String(w.id) === String(jobId));
  } catch { return null; }
}

let createdId = null;
let phase = 'init';

try {
  // ── ② 创建前基线 ──────────────────────────────────────
  phase = 'baseline';
  const before = await readQuotaCards();
  log(`\n=== 创建前配额 ===`);
  log(before ? `  已用 ${before.used} / ${before.total}，空闲 ${before.free}` : '  读不到（继续，但无法校验卡是否还回来）');

  // ── ③ 创建 ────────────────────────────────────────────
  phase = 'create';
  log('\n=== 创建任务 ===');
  const created = await createJob({ ...scope, spec, allowCreate: true });
  if (!created.ok) {
    fail(`创建失败：${created.error || created.code || '未知原因'}\n  requestId: ${created.requestId || '-'}`);
    throw new Error('create failed');
  }
  createdId = created.body?.JobId || created.body?.jobId;
  log(`  ✓ 已创建，JobId = ${createdId}`);

  // ── ④ 轮询到 Running ──────────────────────────────────
  phase = 'wait-running';
  log('\n=== 等待进入 Running ===');
  const deadline = Date.now() + timeoutMin * 60_000;
  let status = '';
  while (Date.now() < deadline) {
    const d = await getJob({ ...scope, jobId: createdId });
    status = d?.ok ? String(d.body?.Status || '') : '';
    if (status === 'Running') { log('  ✓ 已进入 Running'); break; }
    if (/Failed|Stopped|Succeeded/i.test(status)) {
      fail(`任务未进入 Running 就进入终态：${status}`);
      throw new Error('terminal before running');
    }
    process.stdout.write(`  当前状态 ${status || '未知'}，5 秒后再查…\r`);
    await new Promise((r) => setTimeout(r, 5000));
  }
  if (status !== 'Running') {
    fail(`超时：${timeoutMin} 分钟内没有进入 Running（最后状态 ${status || '未知'}）`);
    throw new Error('timeout waiting running');
  }

  // ── ⑤ 停止 ────────────────────────────────────────────
  phase = 'stop';
  log('\n=== 主动停止 ===');
  const stopped = await stopJob({ ...scope, jobId: createdId });
  if (!stopped.ok) {
    fail(`停止失败：${stopped.error || stopped.code || '未知原因'}`);
    throw new Error('stop failed');
  }
  log('  ✓ 停止请求已受理');

  // ── ⑥ 确认终态 ────────────────────────────────────────
  phase = 'verify-terminal';
  log('\n=== 确认进入终态 ===');
  const t2 = Date.now() + 5 * 60_000;
  let finalStatus = '';
  while (Date.now() < t2) {
    const d = await getJob({ ...scope, jobId: createdId });
    finalStatus = d?.ok ? String(d.body?.Status || '') : '';
    if (/Stopped|Failed|Succeeded/i.test(finalStatus)) { log(`  ✓ 终态：${finalStatus}`); break; }
    await new Promise((r) => setTimeout(r, 5000));
  }
  if (!/Stopped|Failed|Succeeded/i.test(finalStatus)) {
    fail(`停止后 5 分钟内未进入终态（当前 ${finalStatus || '未知'}）`);
  }

  // ── ⑦ 卡是否还回来 ────────────────────────────────────
  phase = 'verify-quota';
  log('\n=== 配额核对 ===');
  await new Promise((r) => setTimeout(r, 5000));
  const after = await readQuotaCards();
  if (before && after) {
    log(`  创建前空闲 ${before.free} → 现在空闲 ${after.free}`);
    if (after.free < before.free) {
      fail(`卡未完全归还：少了 ${before.free - after.free} 卡`);
    } else {
      log('  ✓ 卡已归还');
    }
  } else {
    log('  ! 读不到配额，无法自动核对。请到控制台确认该任务已释放卡。');
  }

  const present = await stillPresent(createdId);
  if (present === true) log('  ! 该任务仍出现在配额工作负载列表里（可能还在清理中）');
  if (present === false) log('  ✓ 该任务已从配额工作负载列表消失');

  log('\n=== 短测通过 ===');
} catch (err) {
  // ── 失败清理：不留残卡 ────────────────────────────────
  if (createdId) {
    log(`\n=== 失败清理（阶段：${phase}）===`);
    const c = await stopJob({ ...scope, jobId: createdId }).catch((e) => ({ ok: false, error: String(e?.message || e) }));
    log(c?.ok ? `  ✓ 已尝试停止 ${createdId}` : `  ✗ 清理失败：${c?.error || '未知'}，请到控制台手动处理 ${createdId}`);
  }
  fail(`短测未通过（阶段 ${phase}）：${err?.message || err}`);
} finally {
  if (createdId) log(`\n本次创建的任务 ID：${createdId}（请确认它已停止）`);
}
