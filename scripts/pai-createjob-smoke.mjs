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
import { listQuotaWorkloads, getQuota, listNodePods, listNodes } from '../server/pai/quota.js';
import { credentialsFromEnv } from '../server/pai/live.js';

const args = process.argv.slice(2);
const confirm = args.includes('--confirm');
const badImage = args.includes('--bad-image');
/**
 * 显式指定落点节点（P2.2 第 1 项）。
 *
 * 为什么需要它：走 `SchedulingStrategy: Auto` 时 PAI 自己挑节点，任务详情里
 * **不回写实际落点**，事后无法回答「它当时跑在哪台」。指定节点后落点是确定的，
 * 审计和排障都能对上。代价是那个节点必须真的有空闲卡。
 *
 * 用法：--node <节点名>  或  环境变量 OPENLOG_PAI_SMOKE_NODE
 */
const nodeArgIdx = args.indexOf('--node');
const smokeNode = (nodeArgIdx >= 0 ? args[nodeArgIdx + 1] : '') || process.env.OPENLOG_PAI_SMOKE_NODE || '';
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
  // 指定落点（留空则走 Auto，届时落点不可回显）
  nodeNames: smokeNode || null,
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
log(`  落点        ${smokeNode ? `指定节点 ${smokeNode}` : 'Auto（不指定，事后无法回显实际节点）'}`);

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
  /**
   * 真实创建时也把**实际发送的请求体**打出来。
   *
   * 为什么不能只靠 dry-run：dry-run 的 body 是我在本地拼的，
   * 而真实链路会经过 createJob → buildCreateJobBody 可能再加工。
   * 审计时要看的是「真正发出去的那份」，不是「我以为要发的那份」。
   */
  const sentBody = buildCreateJobBody({ ...spec, workspaceId: scope.workspaceId });
  if (sentBody.ok) {
    const js = sentBody.body.JobSpecs?.[0] || {};
    log(`  AssignNodeSpec 入参：${js.AssignNodeSpec ? JSON.stringify(js.AssignNodeSpec) : '(未指定)'}`);
    log(`  ResourceConfig 入参：${JSON.stringify(js.ResourceConfig)}`);
    log(`  EcsSpec 入参：${JSON.stringify(js.EcsSpec)} ResourceId：${sentBody.body.ResourceId}`);
  }
  const created = await createJob({ ...scope, spec, allowCreate: true });
  if (!created.ok) {
    fail(`创建失败：${created.error || created.code || '未知原因'}\n  requestId: ${created.requestId || '-'}`);
    throw new Error('create failed');
  }
  createdId = created.body?.JobId || created.body?.jobId;
  log(`  ✓ 已创建，JobId = ${createdId}`);

  // 回显落点：优先读 GetJob 的 AssignNodeSpec，没有再列出候选节点上的 Pod
  try {
    const d = await getJob({ ...scope, jobId: createdId });
    const assigned = d?.body?.JobSpecs?.[0]?.AssignNodeSpec;
    if (assigned?.NodeNames) {
      log(`  落点（请求值）：${assigned.NodeNames}`);
    } else {
      log('  落点（请求值）：未指定（Auto 调度）');
    }
  } catch { /* 回显失败不影响短测本身 */ }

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

  /**
   * 核实**实际落点**（P2.2 第 1 项的核心）。
   *
   * 关键事实：`GetJob` 只会原样回写 `AssignNodeSpec.NodeNames`（请求值），
   * 顶层的 `NodeNames` 是 null —— **PAI 不会回写「调度器实际选了哪台」**。
   * 所以「实际落点」只能靠在 Running 期间查节点上的 Pod 来确认。
   *
   * 如果不做这一步，"落点回显"就只是把我自己填的请求值念一遍，
   * 证明不了任务真的跑在那台节点上。
   */
  if (smokeNode) {
    log('\n=== 核实实际落点 ===');
    try {
      const nodeId = smokeNode;
      const ns = await listNodes({ ...scope, verbose: false, pageSize: 100 });
      const target = (ns?.body?.Nodes || []).find((n) => String(n.NodeName) === String(nodeId));
      const rg = target?.ResourceGroupId;
      if (!rg) {
        log(`  ! 节点 ${nodeId} 在 ListNodes 里找不到，无法核实 Pod（可能已下线或权限不足）`);
      } else {
        const pods = await listNodePods({ ...scope, nodeId, resourceGroupId: rg, pageSize: 100, pageNumber: 1 });
        const infos = pods?.body?.NodePodInfos || [];
        const hit = infos.filter((pd) => String(pd.WorkloadId || '') === String(createdId));
        if (hit.length) {
          log(`  ✓ 实际落点已确认：任务 ${createdId} 的 Pod 在 ${nodeId} 上（${hit.length} 个）`);
        } else {
          log(`  ! 在 ${nodeId} 上没找到该任务的 Pod（可能是查询时机/Pod 尚未上场），请人工复核`);
          log(`    该节点当前 Pod 数：${infos.length}`);
        }
      }
    } catch (err) {
      log(`  ! 落点核实失败：${String(err?.message || err).slice(0, 120)}`);
    }
  } else {
    log('\n=== 实际落点 ===');
    log('  未指定 --node，走 Auto 调度；PAI 不回写实际节点，本项无法核实');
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
