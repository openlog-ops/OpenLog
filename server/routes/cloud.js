import { saveDailyReport, todayBeijing, listDailyReports, getDailyReport } from '../pai/reports-store.js';
import { computeFreshness } from '../pai/cms.js';
import { collectDailyUsage, aggregateHistorySeries } from '../pai/usage-daily.js';
import { listInstancePods } from '../pai/pod-history.js';
import { registerSizing } from '../pai/sizing.js';
/**
 * 云服务路由 —— 公有云账号与算力观测（目前只有阿里云 PAI）。
 *
 * 为什么独立于 /api/k8s：
 *   K8s 的数据源是 kubeconfig（能 kubectl 的集群）；云服务是托管服务，
 *   没有 kubeconfig，只能走云厂商 OpenAPI + 监控指标。鉴权方式、失败模式、
 *   可执行动作都不同，混在一个路由里会让错误处理互相污染。
 *
 * 安全约束（这个路由碰的是云账号凭据，比其它路由更敏感）：
 *   1. 读接口永远不返回明文 AK/SK —— 只返回打码后的 AccessKeyId（前 6 位 + ***）
 *   2. 写接口（新增/删除账号）受 OPENLOG_CLOUD_WRITE 控制，默认关闭
 *   3. 所有出站调用都是**只读**（List* / Describe* / Get*），没有任何 Stop/Delete
 */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { listInstances, getIdleInstanceCuller } from '../pai/client.js';
import { normalizeCuller, summarizeProtection } from '../pai/audit.js';
import { parseConsoleText, parseQuotaCards, toSolverInput } from '../pai/parse-console.js';
import { solveQueue, summarizeWaste } from '../pai/solver.js';
import { isDemoMode, DEMO_DISABLED, demoJson } from '../demo/mode.js';
import { demoPaiState, demoLiveSnapshot } from '../demo/fixtures-pai.js';
import { getLiveSnapshot, credentialsFromEnv, describeCredentials } from '../pai/live.js';
import { getAttribution } from '../pai/attribution-live.js';
import { getQuota, listNodes, listNodePods, listQuotaWorkloads, listQuotas } from '../pai/quota.js';
import { resolveQuota, readQuotaConfig } from '../pai/quota-resolve.js';
import { allocationNode, allocationSpecs, estimateAllocation } from '../pai/allocation-plan.js';
import { randomUUID } from 'node:crypto';
import { EMPTY_RESERVE, reserveScope, readReservePolicy, saveReservePolicy, isReserveNode, sendReserveError } from '../pai/reserve-policy.js';
import { compareAllocations, modelFacts, explainAllocation } from '../pai/allocation-assistant.js';
import { getJob, getJobEvents, getJobMetrics, stopJob, getJobPagedLogs, getPodLogs, listJobs } from '../pai/dlc.js';
import { evaluateTrainingMfu, inferTrainingMode } from '../pai/training-mfu.js';
import { fetchMfuHistory } from '../pai/mfu-history.js';
import { recordMfuStatus, getMfuStatusInfo, loadMfuStatuses } from '../pai/mfu-status-cache.js';
import { createJobLogCache, DEFAULT_JOB_LOG_CACHE_TTL_MS, DEFAULT_JOB_LOG_RATE_LIMIT_BACKOFF_MS, DEFAULT_JOB_LOG_CACHE_MAX_ENTRIES } from '../pai/job-log-cache.js';
import { resolveQuotaGpuType } from '../pai/priority-rules.js';
import { operateNode, NODE_OPERATIONS, explainNodeOpError } from '../pai/node-ops.js';
import { buildSchedulePlans, expandPlanSteps, PLAN_RISK, observeQueue } from '../pai/orchestrator.js';
import { suggestCards, profileByUser, estimateHeadroom } from '../pai/forecast.js';
import { DEFAULT_POLICY, normalizePolicy, classifyWaste } from '../pai/policy.js';
import { buildDailyDigest, consoleUrlFor } from '../pai/digest.js';
import {
  stopInstance, startInstance, getInstance, deleteInstance,
  getInstanceEvents, getInstanceMetrics, listInstanceStatistics,
  createIdleInstanceCuller, deleteIdleInstanceCuller,
  createInstanceShutdownTimer, deleteInstanceShutdownTimer, getInstanceShutdownTimer,
  getMetrics,
  buildMetricsDimensions,
  metricsTimeWindow,
} from '../pai/dsw.js';

// 只读约束：本路由只用 listInstances / getIdleInstanceCuller 两个封装，
// 它们内部固定 Action=ListInstances / GetIdleInstanceCuller —— 没有 Stop/Delete 的入口。
// 「不出现写操作」由 server/__tests__/cloud-routes.test.js 的源码断言守住。

/** 打码：只保留前 6 位，够识别是哪个 AK，不够拿来用 */
function maskKey(value) {
  const s = String(value || '');
  if (s.length <= 8) return s ? '***' : '';
  return `${s.slice(0, 6)}***`;
}

/** 对外暴露的账号形状（永不包含 secret） */
function publicAccount(acc) {
  return {
    id: acc.id,
    provider: acc.provider || 'aliyun',
    name: acc.name || acc.regionId || acc.id,
    regionId: acc.regionId,
    accessKeyId: maskKey(acc.accessKeyId),
    enabled: acc.enabled !== false,
  };
}

/** DLC 可停止的活动状态白名单（终态、未知、GetJob 失败一律不可停）。 */
const STOPPABLE_JOB_STATUSES = new Set(['RUNNING', 'QUEUING', 'QUEUED', 'CREATING', 'ENVPREPARING', 'PENDING']);
export function isStoppableJobStatus(status) {
  return STOPPABLE_JOB_STATUSES.has(String(status || '').trim().toUpperCase());
}

/** PAI GetJob 的 GpuEfficiency 是可选平台值；只接受 0..100 的有限数值，0 合法。 */
export function normalizeGpuEfficiency(value) {
  const n = typeof value === 'number' ? value : Number.NaN;
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

export default function createCloudRouter({ ensureSettings, saveSettings, getTsdbStore = null }) {
  const router = express.Router();
  const envNonNegMs = (name, fallback) => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  // 仅 /mfu 的 getPodLogs 短 TTL 缓存（成功命中标 cached；限流退避；不影响 /jobs/:id/logs 日志查看器）
  const jobLogCache = createJobLogCache({
    ttlMs: envNonNegMs('OPENLOG_PAI_JOB_LOG_CACHE_TTL_MS', DEFAULT_JOB_LOG_CACHE_TTL_MS),
    rateLimitBackoffMs: envNonNegMs('OPENLOG_PAI_JOB_LOG_RATE_LIMIT_BACKOFF_MS', DEFAULT_JOB_LOG_RATE_LIMIT_BACKOFF_MS),
    maxEntries: envNonNegMs('OPENLOG_PAI_JOB_LOG_CACHE_MAX_ENTRIES', DEFAULT_JOB_LOG_CACHE_MAX_ENTRIES),
  });

  const writeEnabled = () => process.env.OPENLOG_CLOUD_WRITE === '1';

  /** 找到指定账号（用于出站调用，需要明文凭证） */
  function findAccount(id) {
    const list = ensureSettings()?.cloudAccounts || [];
    return list.find((a) => a.id === id) || null;
  }

  // ── 账号列表（打码）──
  router.get('/api/cloud/accounts', (req, res) => {
    const list = ensureSettings()?.cloudAccounts || [];
    res.json({ accounts: list.map(publicAccount), writeEnabled: writeEnabled() });
  });

  // ── 新增 / 更新账号 ──
  router.post('/api/cloud/accounts', (req, res) => {
    if (!writeEnabled()) {
      return res.status(403).json({
        error: '云账号写入未启用（需要 OPENLOG_CLOUD_WRITE=1）',
        code: 'CLOUD_WRITE_DISABLED',
      });
    }
    const body = req.body || {};
    const regionId = String(body.regionId || '').trim();
    const accessKeyId = String(body.accessKeyId || '').trim();
    const accessKeySecret = String(body.accessKeySecret || '').trim();
    if (!regionId || !accessKeyId || !accessKeySecret) {
      return res.status(400).json({
        error: 'regionId / accessKeyId / accessKeySecret 都是必填',
        code: 'INVALID_CLOUD_ACCOUNT',
      });
    }
    const settings = ensureSettings();
    const list = Array.isArray(settings.cloudAccounts) ? [...settings.cloudAccounts] : [];
    const id = String(body.id || `aliyun-${regionId}-${Date.now()}`);
    const next = {
      id,
      provider: 'aliyun',
      name: String(body.name || `阿里云 ${regionId}`),
      regionId,
      accessKeyId,
      accessKeySecret,
      enabled: body.enabled !== false,
    };
    const idx = list.findIndex((a) => a.id === id);
    if (idx >= 0) list[idx] = next; else list.push(next);
    saveSettings({ ...settings, cloudAccounts: list });
    res.json({ success: true, account: publicAccount(next) });
  });

  // ── 删除账号 ──
  router.delete('/api/cloud/accounts/:id', (req, res) => {
    if (!writeEnabled()) {
      return res.status(403).json({ error: '云账号写入未启用（需要 OPENLOG_CLOUD_WRITE=1）', code: 'CLOUD_WRITE_DISABLED' });
    }
    const settings = ensureSettings();
    const list = (settings.cloudAccounts || []).filter((a) => a.id !== req.params.id);
    saveSettings({ ...settings, cloudAccounts: list });
    res.json({ success: true });
  });

  // ── 连通性测试（只读：调一次 ListInstances）──
  router.post('/api/cloud/accounts/:id/test', async (req, res) => {
    const acc = findAccount(req.params.id);
    if (!acc) return res.status(404).json({ error: '云账号不存在', code: 'NOT_FOUND' });
    const result = await listInstances({
      credentials: { accessKeyId: acc.accessKeyId, accessKeySecret: acc.accessKeySecret, securityToken: acc.securityToken },
      regionId: acc.regionId,
      pageSize: 5,
    });
    if (result.ok) {
      const total = result.body?.TotalCount ?? 0;
      return res.json({ ok: true, message: `连通正常，可见 ${total} 个 DSW 实例` });
    }
    return res.status(400).json({
      ok: false,
      message: result.hint ? `${result.error}（${result.hint}）` : result.error,
      code: result.code || 'CLOUD_TEST_FAILED',
    });
  });

  /**
   * 配额水位。
   *
   * ⚠️ 目前返回 available:false —— 因为配额指标走的是**云监控**（acs_pai_quota），
   * 而不是 PAI OpenAPI；云监控采集器还没接。这里刻意返回明确的状态对象，
   * 而不是 404：前端能显示「需要接云监控」而不是一个莫名的错误。
   */
  router.get('/api/cloud/aliyun/quota', (req, res) => {
    const acc = findAccount(String(req.query.account || ''));
    if (!acc) return res.status(404).json({ error: '云账号不存在', code: 'NOT_FOUND' });
    res.json({
      available: false,
      reason: '配额指标走云监控（namespace acs_pai_quota），采集器尚未接入',
      account: publicAccount(acc),
      // 字段占位：接上采集器后直接填，前端不用改结构
      gpu: null,
      cpu: null,
      memory: null,
    });
  });

  // ══════════════════════════════════════════════════════════════
  // 手动导入 + 资源预检（P2）
  //
  // 为什么需要这一块：PAI 的配额/节点/实例数据走的是控制台内部服务
  // （pai-resource-service，需要会话 token），公开 OpenAPI 里没有。
  // 所以在拿到有权限的 AK 之前，「粘贴控制台文本」是唯一能拿到真实数据、
  // 又不依赖任何写权限的路径。
  //
  // 导入后就能回答 CI 最关心的那个问题：**现在提这个训练任务，会不会堵在队列里？**
  // ══════════════════════════════════════════════════════════════

  const dataDir = process.env.OPENLOG_DATA_DIR || path.join(process.cwd(), 'data');
  const stateFile = path.join(dataDir, 'pai-last-import.json');

  function readImportState() {
    // 演示模式：不读盘、不联网，直接给一份「刚采集到」的集群快照。
    // 形状与真实导入完全一致，所以求解器/预检走的是同一条代码路径。
    if (isDemoMode()) return demoPaiState();
    try {
      const raw = fs.readFileSync(stateFile, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && Array.isArray(parsed.nodes) ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeImportState(state) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
      return true;
    } catch (err) {
      console.warn(`[Cloud] 导入状态落盘失败（仅内存生效）：${err?.message || err}`);
      return false;
    }
  }

  /** 从导入数据里挑出「可释放候选」——只按卡数>0 筛，不臆断闲置 */
  function buildSolverInput(state) {
    return toSolverInput({ nodes: state.nodes || [], instances: state.instances || [] });
  }

  // ══════════════════════════════════════════════════════════════
  // 实时采集（云监控 acs_pai_quota）
  //
  // 与 /state 的分工：
  //   /state  → 控制台表格的投影（分配量），刷新一次拿一屏
  //   /live   → 云监控时序（利用率），能算出「多少张卡一次都没算」
  // 两者互为补充：只有分配量看不出浪费，只有利用率不知道基数。
  // ══════════════════════════════════════════════════════════════

  /** 当前可用的实时采集配置（给页面判断「能不能开实时模式」） */
  router.get('/api/cloud/aliyun/live/config', (req, res) => {
    if (isDemoMode()) {
      return res.json({ available: true, credential: { accessKeyIdMasked: 'DEMO***', isSts: false }, hint: null, demo: true });
    }
    const cred = credentialsFromEnv();
    res.json({
      available: Boolean(cred),
      credential: describeCredentials(cred),
      hint: cred
        ? null
        : '设置环境变量 ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET，或在设置页配置云账号',
    });
  });

  /**
   * 可选配额列表（多配额接入 · 第 1 步）。
   *
   * 只返回 **白名单 ∩ GPU>0** 的配额：`{ id, name, gpuType, gpuMemory, cards, isDefault }`。
   * 白名单 = `OPENLOG_PAI_QUOTA_IDS`（没有则回退 `OPENLOG_PAI_QUOTA`）；
   * `isDefault` 恰好一个（默认配额）；白名单为空 → 空数组（不报错）。
   * ListQuotas 失败 → 502 JSON（不是 500 崩）。
   */
  router.get('/api/cloud/aliyun/quotas', async (req, res) => {
    if (isDemoMode()) return res.json({ ok: true, quotas: [] });
    const credentials = credentialsFromEnv();
    if (!credentials) return res.status(409).json({ ok: false, code: 'NO_CREDENTIALS', error: '没有可用的云凭证' });
    const regionId = String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu');
    const { list, defaultQuota } = readQuotaConfig(process.env);
    if (!list.length) return res.json({ ok: true, quotas: [] });
    const r = await listQuotas({ credentials, regionId, pageSize: 100 });
    if (!r.ok) {
      return res.status(502).json({ ok: false, code: r.code || 'LIST_QUOTAS_FAILED', error: r.error || 'ListQuotas 失败' });
    }
    const quotas = (r.quotas || [])
      .filter((q) => list.includes(q.quotaId) && Number(q.allocatableGpu || 0) > 0)
      .map((q) => ({
        id: q.quotaId,
        name: q.name || q.quotaId,
        gpuType: q.gpuType || '',
        gpuSpec: q.gpuSpec || null,
        gpuMemory: q.gpuMemory ?? null,
        cards: q.allocatableGpu,
        isDefault: q.quotaId === defaultQuota,
        /** 节点级操作（OperateNode）要用的资源组：本次每个配额实测都是单值；多值前端不猜 */
        resourceGroupIds: Array.isArray(q.resourceGroupIds) ? q.resourceGroupIds : [],
        resourceType: q.resourceType || '',
      }));
    res.json({ ok: true, quotas });
  });

  /** 实时快照 */
  router.get('/api/cloud/aliyun/live', async (req, res) => {
    // 演示模式：给一份同形状的快照，让「实时利用率」这块也能展示
    if (isDemoMode()) return res.json(demoJson(demoLiveSnapshot()));

    const quotaResolved = resolveQuota({ query: req.query });
    if (!quotaResolved.ok) {
      return res.status(400).json({ ok: false, code: quotaResolved.code, error: quotaResolved.error });
    }
    const quotaId = quotaResolved.quotaId;
    const regionId = String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu');
    const windowMinutes = Math.min(1440, Math.max(5, Number(req.query.windowMinutes) || 60));
    const force = req.query.force === '1';

    // 允许显式指定账号（设置页里配的多账号场景）；不给则用环境变量
    const accountId = String(req.query.account || '');
    let credentials;
    if (accountId) {
      const acc = findAccount(accountId);
      if (!acc) return res.status(404).json({ error: '云账号不存在', code: 'NOT_FOUND' });
      credentials = {
        accessKeyId: acc.accessKeyId,
        accessKeySecret: acc.accessKeySecret,
        securityToken: acc.securityToken,
      };
    }

    const snap = await getLiveSnapshot({ quotaId, regionId, credentials, windowMinutes, force });
    if (!snap.ok) {
      const status = snap.code === 'NO_CREDENTIALS' ? 409 : 502;
      return res.status(status).json({ error: snap.error, code: snap.code, detail: snap.errors });
    }
    res.json(snap);
  });

  /**
   * 卡级归因：哪张 0% 卡被谁的哪个任务占着。
   *
   * 这是「发现浪费」和「能采取行动」之间的那一层：
   * 只知道「13 张卡 0%」没法处理，知道「某个用户的 DSW 占了 4 张一整天没算」才能找人。
   *
   * 成本：一次约 14 次上游调用（ListNodes + 逐节点 ListNodePods + 逐节点单卡指标 + 工作负载），
   * 串行约 4 秒。所以和 live 一样带 60 秒缓存。
   */
  router.get('/api/cloud/aliyun/attribution', async (req, res) => {
    if (isDemoMode()) {
      const state = demoPaiState();
      const live = () => import('../demo/fixtures-pai.js').then((m) => m.demoLiveSnapshot());
      const liveSnap = await live();
      // 演示：把 fixtures 里的实例当作「已归因」的结果直接给出来
      const idle = state.instances.filter((i) => (i.idleMinutes || 0) >= 1440 && i.cards > 0);
      const byWl = idle.map((i) => ({
        workloadId: i.instanceId, workloadName: i.name, userName: i.userName || '演示用户',
        workloadType: i.type.toLowerCase(), idleCards: i.cards, sampledCards: i.cards,
        avgUtilization: 0, nodes: [],
      }));
      const users = new Map();
      for (const w of byWl) {
        const u = w.userName;
        if (!users.has(u)) users.set(u, { userName: u, workloads: 0, idleCards: 0, sampledCards: 0 });
        const v = users.get(u);
        v.workloads += 1; v.idleCards += w.idleCards; v.sampledCards += w.sampledCards;
      }
      return res.json(demoJson({
        ok: true, source: 'demo', credential: { accessKeyIdMasked: 'DEMO***', isSts: false },
        quotaId: process.env.OPENLOG_PAI_QUOTA || 'quota-default',
        regionId: process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu',
        nodeCount: state.nodes.length, workloadCount: state.instances.length, podCount: state.instances.length,
        summary: liveSnap.summary, byWorkload: byWl, byUser: [...users.values()],
        unattributed: [], errors: [], cached: false,
      }));
    }

    const quotaResolved = resolveQuota({ query: req.query });
    if (!quotaResolved.ok) {
      return res.status(400).json({ ok: false, code: quotaResolved.code, error: quotaResolved.error });
    }
    const quotaId = quotaResolved.quotaId;
    const regionId = String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu');
    const windowMinutes = Math.min(1440, Math.max(5, Number(req.query.windowMinutes) || 60));
    const force = req.query.force === '1';
    const accountId = String(req.query.account || '');
    let credentials;
    if (accountId) {
      const acc = findAccount(accountId);
      if (!acc) return res.status(404).json({ error: '云账号不存在', code: 'NOT_FOUND' });
      credentials = { accessKeyId: acc.accessKeyId, accessKeySecret: acc.accessKeySecret, securityToken: acc.securityToken };
    }

    const result = await getAttribution({ quotaId, regionId, credentials, windowMinutes, force });
    if (!result.ok) {
      const status = result.code === 'NO_CREDENTIALS' ? 409 : 502;
      return res.status(status).json({ error: result.error, code: result.code, detail: result.detail || result.errors });
    }
    res.json(result);
  });

  // ══════════════════════════════════════════════════════════════
  // 实例操作（定位之后的「动作」）
  //
  // 三层设计，与权限边界对齐：
  //   ① 预览（dryRun）—— 不签名、不发请求，只拼出「将会发出的请求」。
  //      没有写权限也能用，用来确认「停的是不是我以为的那个」。
  //   ② 执行 —— 需要 pai-dsw:StopInstance / StartInstance。
  //      权限不足时上游返回 `NoPermissionError`，这里翻成可操作的提示。
  //   ③ 删除 —— 不可恢复，必须显式传 confirmInstanceId 且与实例 ID 完全一致。
  // ══════════════════════════════════════════════════════════════

  /** 找实例所属的工作空间（多数接口必须带 WorkspaceId） */
  function resolveWorkspace(req) {
    return String(req.query.workspaceId || req.body?.workspaceId || '200001');
  }

  function dswCredentials(accountId) {
    if (accountId) {
      const acc = findAccount(accountId);
      if (!acc) return { error: '云账号不存在', code: 'NOT_FOUND' };
      return { credentials: { accessKeyId: acc.accessKeyId, accessKeySecret: acc.accessKeySecret, securityToken: acc.securityToken } };
    }
    const cred = credentialsFromEnv();
    if (!cred) return { error: '没有可用的云凭证', code: 'NO_CREDENTIALS' };
    return { credentials: cred };
  }

  /** 把上游的 NoPermissionError 翻成「该申请什么」 */
  function explainPermission(err) {
    const msg = String(err || '');
    const m = msg.match(/No permission ([A-Za-z:]+) for resource: ([\w-]+)/);
    if (!m) return null;
    return {
      action: m[1],
      resource: m[2],
      hint: `需要 RAM 策略允许 ${m[1]}（资源 ${m[2]}）。` +
        '如果是试跑凭证，很可能只授了监控只读，未授实例级操作。',
    };
  }

  /** ① 预览：停掉这个实例会发生什么（不联网、不需要权限） */
  router.post('/api/cloud/aliyun/instances/:id/preview', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const instanceId = String(req.params.id || '');
    const action = String(req.body?.action || 'stop');   // stop | start | delete
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req), instanceId };

    let dry;
    if (action === 'start') dry = await startInstance(true, base);
    else if (action === 'delete') dry = await deleteInstance(true, base);
    else dry = await stopInstance(true, base);

    // 实例当前状态（读不到不算失败——很多试跑凭证没有实例级读权限）
    const cur = await getInstance({ ...base, instanceId });
    const culler = await getIdleInstanceCuller({ ...base, instanceId });

    res.json({
      ok: true,
      action,
      instanceId,
      plan: dry.request || null,
      current: cur.ok ? {
        status: cur.body?.Status,
        gpuType: cur.body?.GpuType,
        gpuCount: cur.body?.GpuCount,
        cpuCount: cur.body?.CpuCount,
        createTime: cur.body?.CreateTime,
      } : null,
      currentError: cur.ok ? null : { code: cur.code, error: cur.error, permission: explainPermission(cur.error) },
      idleProtection: culler.ok ? culler.body : null,
      idleProtectionError: culler.ok ? null : { code: culler.code, error: culler.error, permission: explainPermission(culler.error) },
      warning: action === 'delete'
        ? '删除不可恢复：实例内未挂载持久化存储的数据会永久丢失。'
        : '停止可恢复（StartInstance），但实例内的运行状态会丢失。',
    });
  });

  /** ② 执行（需要写权限） */
  router.post('/api/cloud/aliyun/instances/:id/action', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });

    const instanceId = String(req.params.id || '');
    const action = String(req.body?.action || '');
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req), instanceId };

    if (action === 'delete') {
      // 不可逆：要求把实例 ID 原样再输一遍
      if (String(req.body?.confirmInstanceId || '') !== instanceId) {
        return res.status(400).json({
          error: '删除需要二次确认：请在 confirmInstanceId 里原样填入实例 ID',
          code: 'CONFIRM_REQUIRED',
        });
      }
      const r = await deleteInstance(false, base);
      return res.status(r.ok ? 200 : 502).json({ ok: r.ok, action, instanceId, status: r.status, code: r.code, error: r.error, permission: explainPermission(r.error) });
    }

    const fn = action === 'start' ? startInstance : action === 'stop' ? stopInstance : null;
    if (!fn) return res.status(400).json({ error: 'action 只能是 stop / start / delete', code: 'INVALID_ACTION' });

    const r = await fn(false, base);
    res.status(r.ok ? 200 : 502).json({
      ok: r.ok, action, instanceId,
      status: r.status, code: r.code, error: r.error,
      permission: explainPermission(r.error),
    });
  });

  // ══════════════════════════════════════════════════════════════
  // 闲置策略 + 日报（无写权限时的管控）
  //
  // 自动停止需要写权限，而试跑凭证只有监控只读。但闲置 DSW 的成因绝大多数是
  // 「忘了关」—— 一份每天准时出现的清单，本身就是有效管控：不做事，只说话。
  // ══════════════════════════════════════════════════════════════

  const policyFile = path.join(dataDir, 'pai-policy.json');

  function readPolicy() {
    try {
      return normalizePolicy(JSON.parse(fs.readFileSync(policyFile, 'utf8')));
    } catch {
      return normalizePolicy(DEFAULT_POLICY);
    }
  }

  function writePolicy(next) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(policyFile, JSON.stringify(next, null, 2), 'utf8');
      return true;
    } catch (err) {
      console.warn(`[Cloud] 策略落盘失败：${err?.message || err}`);
      return false;
    }
  }

  router.get('/api/cloud/aliyun/policy', (req, res) => {
    res.json({ policy: readPolicy(), defaults: DEFAULT_POLICY });
  });

  router.put('/api/cloud/aliyun/policy', (req, res) => {
    const next = normalizePolicy(req.body || {});
    const persisted = writePolicy(next);
    res.json({ success: true, persisted, policy: next });
  });

  /** 生成日报（只生成不发送，页面用来预览） */
  router.get('/api/cloud/aliyun/digest', async (req, res) => {
    // 配额 ID 属于服务端配置：环境变量优先，其次 query（前端只应传空，不该硬编码）
    const quotaResolved = resolveQuota({ query: req.query });
    if (!quotaResolved.ok) return res.status(400).json({ ok: false, code: quotaResolved.code, error: quotaResolved.error });
    const quotaId = quotaResolved.quotaId;
    const regionId = String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu');
    const policy = readPolicy();

    const attr = await getAttribution({ quotaId, regionId, windowMinutes: 60 });
    if (!attr.ok) {
      return res.status(502).json({ error: `归因失败：${attr.error}`, code: attr.code });
    }
    const classification = classifyWaste(attr, policy);
    const digest = buildDailyDigest({
      classification,
      quotaId,
      regionId,
      consoleUrl: consoleUrlFor({ regionId, workspaceId: process.env.OPENLOG_PAI_WORKSPACE || '200001', quotaId }),
    });
    // 手动生成日报也落库（同日同 kind 覆盖）—— 与 9:00 定时共用一条历史
    let saved = null;
    try {
      saved = await saveDailyReport({ kind: 'pai', day: todayBeijing(), title: digest.title, markdown: digest.markdown, quota: quotaId, defaultQuota: quotaResolved.defaultQuota });
    } catch { /* 落库失败不影响返回日报 */ }
    res.json({
      ok: true,
      ...digest,
      saved,
      classification,
      dataAge: attr.window?.endTime || null,
      cached: attr.cached || false,
    });
  });

  /** 把日报推到一个 webhook（飞书/钉钉/企业微信都吃 markdown） */
  router.post('/api/cloud/aliyun/digest/send', async (req, res) => {
    const url = String(req.body?.webhookUrl || process.env.OPENLOG_PAI_DIGEST_WEBHOOK || '');
    if (!url) {
      return res.status(400).json({
        error: '缺少 webhookUrl（也可以在环境变量 OPENLOG_PAI_DIGEST_WEBHOOK 里配一个默认值）',
        code: 'NO_WEBHOOK',
      });
    }
    const digest = String(req.body?.markdown || '');
    if (!digest) return res.status(400).json({ error: 'markdown 为空', code: 'EMPTY_DIGEST' });

    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // 飞书要 {msg_type, content:{text}}；钉钉/企微要 {msgtype, markdown:{content}}。
        // 同时带两套字段，多数 webhook 会忽略不认识的那些。
        body: JSON.stringify({
          msg_type: 'text',
          content: { text: digest },
          msgtype: 'markdown',
          markdown: { title: 'PAI 算力日报', text: digest },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      return res.json({ ok: r.ok, status: r.status });
    } catch (err) {
      return res.status(502).json({ error: `推送失败：${err?.message || err}`, code: 'SEND_FAILED' });
    }
  });

  /**
   * 日报历史：列表（按 day 倒序，可按 kind 过滤，分页）
   *
   * kind = pai | dsw；不传 = 全部。分页 limit 默认 20（最多 100）。
   */
  router.get('/api/cloud/aliyun/reports', async (req, res) => {
    const rq = resolveQuota({ query: req.query });
    if (!rq.ok) return res.status(400).json({ ok: false, code: rq.code, error: rq.error });
    const sort = req.query.sort == null ? 'day' : String(req.query.sort);
    if (sort !== 'day') return res.status(400).json({ ok: false, code: 'INVALID_SORT', error: 'sort 只能是 day' });
    const order = req.query.order == null ? 'desc' : String(req.query.order).toLowerCase();
    if (order !== 'asc' && order !== 'desc') return res.status(400).json({ ok: false, code: 'INVALID_ORDER', error: 'order 只能是 asc/desc' });
    const q = String(req.query.q || '').trim().slice(0, 200);
    const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit) || 10)));
    const offset = Math.max(0, Math.floor(Number(req.query.offset) || 0));
    const r = await listDailyReports({
      kind: req.query.kind ? String(req.query.kind) : undefined,
      limit, offset, quota: rq.quotaId, defaultQuota: rq.defaultQuota, q, sort, order,
    });
    if (!r.ok) return res.status(400).json(r);
    res.json({ ...r, matched: Number(r.total) || 0, limit, offset, sort, order, q });
  });

  /** 日报单篇：按 id 取（也可 /reports/<kind>/<day>？—— 用 query 传 kind+day 更简单） */
  router.get('/api/cloud/aliyun/reports/:id', async (req, res) => {
    const r = await getDailyReport({ id: String(req.params.id || '') });
    if (!r.ok) return res.status(r.code === 'NOT_FOUND' ? 404 : 400).json(r);
    res.json(r);
  });

  /** 日报单篇按 (kind, day) 取：/reports/by-day?kind=pai&day=2026-12-14 */
  router.get('/api/cloud/aliyun/reports-by-day', async (req, res) => {
    const rq = resolveQuota({ query: req.query });
    if (!rq.ok) return res.status(400).json({ ok: false, code: rq.code, error: rq.error });
    const r = await getDailyReport({ kind: String(req.query.kind || ''), day: String(req.query.day || ''), quota: rq.quotaId, defaultQuota: rq.defaultQuota });
    if (!r.ok) return res.status(r.code === 'NOT_FOUND' ? 404 : 400).json(r);
    res.json(r);
  });

  // ══════════════════════════════════════════════════════════════
  // 实例详情与管控（功能齐备；权限不足时如实返回缺口，不隐藏入口）
  //
  // 设计原则：**入口一律存在**。没权限就让用户看到「需要哪个 RAM action」，
  // 而不是把按钮藏起来 —— 藏起来的话，用户根本不知道该去申请什么。
  // ══════════════════════════════════════════════════════════════

  /** 统一的 DSW 调用包装：把 NoPermissionError 翻成可操作的缺口说明 */
  async function wrapDsw(res, fn, { action, detail } = {}) {
    try {
      const r = await fn();
      if (r.dryRun) return res.json({ ok: true, dryRun: true, request: r.request });
      if (r.ok) return res.json({ ok: true, status: r.status, body: r.body });
      return res.status(502).json({
        ok: false, status: r.status, code: r.code, error: r.error,
        permission: explainPermission(r.error),
        action, detail,
      });
    } catch (err) {
      return res.status(502).json({ ok: false, error: err?.message || String(err), action, detail });
    }
  }

  /** 实例完整详情：配置 + 事件 + 指标 + 闲置保护 + 定时关机 */
  router.get('/api/cloud/aliyun/instances/:id', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const instanceId = String(req.params.id || '');
    const base = {
      credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'),
      workspaceId: resolveWorkspace(req), instanceId,
    };

    const [inst, culler, timer, events, metrics] = await Promise.all([
      getInstance(base),
      getIdleInstanceCuller(base),
      getInstanceShutdownTimer(base),
      getInstanceEvents({ ...base, pageSize: 50 }),
      getInstanceMetrics({ ...base, metricType: req.query.metricType || 'GpuCoreUsage' }),
    ]);

    // 权限缺口汇总：哪几项读不到、各自需要什么
    const gaps = [];
    for (const [name, r, hint] of [
      ['GetInstance', inst, '读实例配置'],
      ['GetIdleInstanceCuller', culler, '读闲置自动停止配置'],
      ['GetInstanceShutdownTimer', timer, '读定时关机'],
      ['GetInstanceEvents', events, '读实例事件'],
      ['GetInstanceMetrics', metrics, '读实例指标'],
    ]) {
      if (!r.ok) {
        const perm = explainPermission(r.error);
        gaps.push({ api: name, for: hint, code: r.code, error: r.error, permission: perm });
      }
    }

    res.json({
      ok: true,
      instanceId,
      instance: inst.ok ? inst.body : null,
      idleProtection: culler.ok ? culler.body : null,
      shutdownTimer: timer.ok ? timer.body : null,
      events: events.ok ? (events.body?.Events || events.body?.events || []) : null,
      /**
       * 指标：PodMetrics 可能为 null（任务刚启动、或该 MetricType 本就无数据）。
       * 返回 hasData 让前端决定「画图」还是「说明暂无」，而不是画一个空坐标系。
       */
      metrics: metrics.ok
        ? { ...metrics.body, hasData: Array.isArray(metrics.body?.PodMetrics) && metrics.body.PodMetrics.length > 0 }
        : null,
      /** 读不到的项与原因 —— 前端据此显示「缺什么权限」，而不是当页面坏了 */
      pods: (await listInstancePods(instanceId)).pods || [],
      gaps,
    });
  });

  /** 闲置自动停止（culler）—— 读 / 写 / 删 */
  router.get('/api/cloud/aliyun/instances/:id/culler', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req), instanceId: String(req.params.id || '') };
    return wrapDsw(res, () => getIdleInstanceCuller(base), { action: 'PaiDSW:GetIdleInstanceCuller' });
  });

  router.put('/api/cloud/aliyun/instances/:id/culler', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req), instanceId: String(req.params.id || '') };

    /** 百分比阈值：缺省回落策略默认值，非法/越界夹到 0..100（0 = 关闭该维度） */
    const pct = (v, fallback) => {
      if (v === undefined || v === null || v === '') return fallback;
      const n = Number(v);
      if (!Number.isFinite(n)) return fallback;
      return Math.min(100, Math.max(0, Math.floor(n)));
    };
    /** 分钟数：只夹下界 1，上界不设（1440 = 24 小时是合法配置） */
    const minutes = (v, fallback) => {
      if (v === undefined || v === null || v === '') return fallback;
      const n = Number(v);
      if (!Number.isFinite(n)) return fallback;
      return Math.max(1, Math.floor(n));
    };
    const body = {
      // 默认关掉 CPU、只认 GPU —— 见 culler-scheduler.js 里 DEFAULT_POLICY 的说明：
      // PAI 是「任一维度低于阈值」即算闲置，CPU<20% 会把 GPU 满载的训练任务判死。
      cpuPercentThreshold: pct(req.body?.cpuPercentThreshold, 0),
      gpuPercentThreshold: pct(req.body?.gpuPercentThreshold, 10),
      maxIdleTimeInMinutes: minutes(req.body?.maxIdleTimeInMinutes, 120),
    };
    if (body.cpuPercentThreshold === 0 && body.gpuPercentThreshold === 0) {
      return res.status(400).json({
        error: 'CPU 与 GPU 阈值不能同时为 0：任一维度为 0 即该维度关闭，两个都关等于策略永不生效',
        code: 'CULLER_NO_THRESHOLD',
      });
    }
    const dryRun = req.query.dryRun === '1';
    return wrapDsw(res, () => createIdleInstanceCuller(dryRun, { ...base, ...body }), {
      action: 'PaiDSW:CreateIdleInstanceCuller',
      // 注意是「或」不是「且」：实测 PAI 任一维度低于阈值即累计闲置时长。
      detail: `闲置策略：CPU<${body.cpuPercentThreshold}% 或 GPU<${body.gpuPercentThreshold}% 持续 ${body.maxIdleTimeInMinutes} 分钟自动停止`,
    });
  });

  router.delete('/api/cloud/aliyun/instances/:id/culler', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req), instanceId: String(req.params.id || '') };
    const dryRun = req.query.dryRun === '1';
    return wrapDsw(res, () => deleteIdleInstanceCuller(dryRun, base), { action: 'PaiDSW:DeleteIdleInstanceCuller' });
  });

  /** 定时关机 */
  router.put('/api/cloud/aliyun/instances/:id/shutdown-timer', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req), instanceId: String(req.params.id || '') };
    const dueTime = String(req.body?.dueTime || '');
    if (!dueTime) return res.status(400).json({ error: 'dueTime 必填（ISO8601，如 2026-12-04T20:00:00Z）', code: 'INVALID_REQUEST' });
    return wrapDsw(res, () => createInstanceShutdownTimer(false, { ...base, dueTime }), { action: 'PaiDSW:CreateInstanceShutdownTimer', detail: `到 ${dueTime} 自动关机` });
  });

  router.delete('/api/cloud/aliyun/instances/:id/shutdown-timer', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req), instanceId: String(req.params.id || '') };
    return wrapDsw(res, () => deleteInstanceShutdownTimer(false, base), { action: 'PaiDSW:DeleteInstanceShutdownTimer' });
  });

  /** 批量操作：串行执行，逐个汇报（不因一个失败就中断，也不假装全部成功） */
  router.post('/api/cloud/aliyun/instances/batch', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });

    const action = String(req.body?.action || '');
    const ids = Array.isArray(req.body?.instanceIds) ? req.body.instanceIds.map(String).filter(Boolean) : [];
    if (!['stop', 'start'].includes(action)) {
      return res.status(400).json({ error: 'action 只能是 stop / start', code: 'INVALID_ACTION' });
    }
    if (ids.length === 0) return res.status(400).json({ error: 'instanceIds 不能为空', code: 'INVALID_REQUEST' });
    if (ids.length > 50) return res.status(400).json({ error: '一次最多 50 个实例', code: 'TOO_MANY' });

    const regionId = String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu');
    const workspaceId = resolveWorkspace(req);
    const fn = action === 'stop' ? stopInstance : startInstance;

    const results = [];
    for (const instanceId of ids) {
      try {
        const r = await fn(false, { credentials, regionId, workspaceId, instanceId });
        results.push({
          instanceId, ok: r.ok, status: r.status, code: r.code,
          error: r.ok ? undefined : r.error,
          permission: r.ok ? undefined : explainPermission(r.error),
        });
      } catch (err) {
        results.push({ instanceId, ok: false, error: err?.message || String(err) });
      }
    }

    const okCount = results.filter((r) => r.ok).length;
    res.json({
      ok: okCount === results.length,
      action,
      total: results.length,
      succeeded: okCount,
      failed: results.length - okCount,
      results,
    });
  });

  /** 实例统计（读接口，用于列表头部） */
  router.get('/api/cloud/aliyun/instances-statistics', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const base = { credentials, regionId: String(req.query.regionId || 'cn-wulanchabu'), workspaceId: resolveWorkspace(req) };
    return wrapDsw(res, () => listInstanceStatistics(base), { action: 'PaiDSW:ListInstanceStatistics' });
  });

  // ══════════════════════════════════════════════════════════════
  // 节点管控（PaiStudio OperateNode）
  //
  // 这块之前被判为「OpenAPI 里不存在」—— 因为只扫了 eflo / eflo-controller。
  // 实际它在 PaiStudio：
  //   POST /api/v1/nodes/{NodeId}  { Operation: Cordon | Uncordon | Drain }
  //   Cordon   停调度（不再派新任务，已在跑的继续）
  //   Uncordon 恢复调度
  //   Drain    清空节点（驱逐 Pod，会中断正在跑的任务）
  //
  // 风险分层：Cordon/Uncordon 可逆，一次点击即可；Drain 必须手输节点名确认。
  // ══════════════════════════════════════════════════════════════

  router.get('/api/cloud/aliyun/node-operations', (req, res) => {
    res.json({ operations: NODE_OPERATIONS });
  });

  /** 预览：不签不发，只返回将要发出的请求 */
  router.post('/api/cloud/aliyun/nodes/:id/action', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });

    const nodeId = String(req.params.id || '');
    const operation = String(req.body?.operation || '');
    const resourceGroupId = String(req.body?.resourceGroupId || req.query.resourceGroupId || '');
    const dryRun = req.query.dryRun === '1';

    if (!NODE_OPERATIONS[operation]) {
      return res.status(400).json({
        error: `operation 只能是 ${Object.keys(NODE_OPERATIONS).join(' / ')}`,
        code: 'INVALID_OPERATION',
        available: NODE_OPERATIONS,
      });
    }

    // Drain 会驱逐节点上正在跑的任务：要求把节点名原样再输一遍
    if (!dryRun && operation === 'Drain') {
      if (String(req.body?.confirmNodeId || '') !== nodeId) {
        return res.status(400).json({
          error: '清空节点会驱逐该节点上正在跑的任务。请在 confirmNodeId 里原样填入节点名再执行。',
          code: 'CONFIRM_REQUIRED',
          danger: NODE_OPERATIONS.Drain,
          suggest: '建议先 Cordon（停调度）观察一段时间，确认没有新任务进来后再 Drain',
        });
      }
      if (req.body?.force !== true) {
        return res.status(400).json({
          error: 'Drain 需要显式传 force: true',
          code: 'FORCE_REQUIRED',
        });
      }
    }

    const r = await operateNode(dryRun, {
      nodeId, operation, resourceGroupId, credentials,
      regionId: String(req.query.regionId || 'cn-wulanchabu'),
      drainParameters: req.body?.drainParameters,
    });

    if (r.dryRun) return res.json({ ok: true, dryRun: true, request: r.request, warning: r.warning });
    if (r.ok) return res.json({ ok: true, operation, nodeId, status: r.status, requestId: r.requestId });
    return res.status(502).json({
      ok: false, operation, nodeId, status: r.status, code: r.code, error: r.error,
      hint: r.hint || explainNodeOpError(r.code, r.error),
      requestId: r.requestId || null,
    });
  });

  /**
   * 实例资源曲线。
   *
   * 用 `GetMetrics`（DSW 的 cms 代理）而不是 `GetInstanceMetrics` —— 后者当前 AK 无权限，
   * 前者实测 200 可用。两者都查实例指标，但走的是不同鉴权路径。
   *
   * 可选指标（cms namespace acs_pai_quota）：见 METRIC_OPTIONS。
   */
  const METRIC_OPTIONS = [
    { key: 'CARD_GPU_DUTY_CYCLE', label: 'GPU 利用率' },
    { key: 'QUOTA_GPU_ACCELERATOR_DUTTY_UTIL', label: '配额 GPU 利用率' },
    { key: 'NODE_GPU_ACCELERATOR_DUTTY_UTIL', label: '节点 GPU 利用率' },
  ];

  router.get('/api/cloud/aliyun/metric-options', (req, res) => {
    res.json({ metrics: METRIC_OPTIONS });
  });

  router.get('/api/cloud/aliyun/instances/:id/metrics', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });

    const metricName = String(req.query.metric || 'CARD_GPU_DUTY_CYCLE');
    const length = String(Math.min(120, Math.max(1, Number(req.query.length) || 30)));

    const instanceId = String(req.params.id || '');
    const regionId = String(req.query.regionId || 'cn-wulanchabu');
    const workspaceId = resolveWorkspace(req);

    /**
     * GetMetrics 必须带 `Dimensions`（2026-12-14 实测，见 dsw.js 的 buildMetricsDimensions）。
     * 需要的四项里有两项只能从 GetInstance 取：`TenantId`（当 userId）与 `PodName`（当 pod）。
     */
    const inst = await getInstance({ credentials, regionId, workspaceId, instanceId });
    if (!inst.ok) {
      return res.status(502).json({
        ok: false, code: inst.code, error: inst.error,
        permission: explainPermission(inst.error),
        metric: metricName,
      });
    }
    const dimensions = buildMetricsDimensions({ instance: inst.body, regionId, instanceId });
    if (!dimensions) {
      // 没有 PodName（实例未运行/刚创建）：这是「暂无指标」，不是参数错误 —— 分开报
      return res.json({
        ok: true, metric: metricName, count: 0, latest: null, points: [],
        empty: true,
        reason: '该实例暂无指标：实例未运行或刚创建（没有 PodName，云监控还没有它的维度）',
      });
    }

    /**
     * **必须显式给时间窗**：不传 StartTime/EndTime 时接口返回的是一段**很旧**的数据。
     * 2026-12-14 实测（同一实例、同一时刻）：
     * ```
     * 不传时间 length=60   → 10:49–11:03Z（最新点距今 46 分钟）
     * 不传时间 length=200  → 08:29–09:18Z（距今 151 分钟）
     * 显式 now-1h..now     → 10:49–11:48Z（距今 1 分钟）   ← 正确
     * ```
     * 所以「最新点落后 46 分钟」不是平台延迟，是**没传时间窗**造成的；
     * 而且不传时间时 Length 还会改变返回哪一段（60 与 200 起点不同），不可依赖。
     */
    const wantPoints = Math.max(1, Number(length) || 30);
    const { startTime, endTime, periodSec } = metricsTimeWindow({ wantPoints, periodSec: Number(req.query.period) || 60 });
    const endMs = Date.parse(endTime);
    const r = await getMetrics({
      credentials, regionId, workspaceId, instanceId, metricName, dimensions,
      startTime, endTime, period: periodSec,
      length: 1440,                // 单页上限，覆盖整个窗口，避免分页截断
    });

    if (!r.ok) {
      return res.status(502).json({
        ok: false, code: r.code, error: r.error,
        permission: explainPermission(r.error),
        metric: metricName,
      });
    }

    // Datapoints 是 JSON 字符串，字段名是 PascalCase（Value）
    const raw = r.body?.Datapoints;
    let arr = [];
    if (typeof raw === 'string') { try { arr = JSON.parse(raw); } catch { arr = []; } }
    else if (Array.isArray(raw)) arr = raw;

    const points = arr
      .map((x) => ({
        ts: Number(x.timestamp) || 0,
        value: Number(x.Value ?? x.value ?? 0),
        gpu: x.gpu ?? null,
        pod: x.pod ?? null,
      }))
      .filter((x) => x.ts > 0)
      .sort((a, b) => a.ts - b.ts);

    /** 只要最近的 wantPoints 个点（UI 的 length 语义） */
    const recent = points.slice(-wantPoints);
    const latestTs = points.length ? points[points.length - 1].ts : 0;
    const freshness = computeFreshness({
      latestSampleTs: latestTs, endTimeMs: endMs, periodMs: periodSec * 1000,
    });

    res.json({
      ok: true,
      metric: metricName,
      label: (METRIC_OPTIONS.find((m) => m.key === metricName) || {}).label || metricName,
      count: recent.length,
      latest: recent.length ? recent[recent.length - 1] : null,
      points: recent,
      // 与 live / attribution 同一套新鲜度口径（阈值 2 period）
      ...freshness,
      window: { startTime, endTime, period: periodSec },
    });
  });

  /**
   * 单实例指标的**历史**（来自 TSDB，不是实时快照）。
   *
   * 实时接口只给最近 60 个点（~1 小时），跨天看不了；
   * 历史走 `pai_dsw_gpu_utilization{instanceId,instanceName,gpu}` —— 由采集器每 5 分钟写入。
   *
   * 范围：1h / 24h / 7d / 30d（30d = TSDB 保留期上限）。
   * 返回每个时间点**各卡的平均值**（`points`），以及按卡拆开的 `series`。
   */
  router.get('/api/cloud/aliyun/instances/:id/metrics/history', async (req, res) => {
    const store = typeof getTsdbStore === 'function' ? getTsdbStore() : null;
    if (!store) return res.status(503).json({ ok: false, error: 'TSDB 未启用', code: 'TSDB_DISABLED' });
    const instanceId = String(req.params.id || '');
    const RANGE_MS = { '1h': 3600e3, '24h': 86400e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3 };
    const range = String(req.query.range || '7d');
    const span = RANGE_MS[range];
    if (!span) return res.status(400).json({ ok: false, error: 'range 只支持 1h / 24h / 7d / 30d', code: 'BAD_RANGE' });
    /**
     * TSDB 里只采了 `pai_dsw_gpu_utilization`（对应 CARD_GPU_DUTY_CYCLE）。
     * 其它指标（配额/节点级）没有采集 → 明确报「历史仅支持 GPU 利用率」，
     * 而不是拿 GPU 的序列冒充别的指标。
     */
    const metric = String(req.query.metric || 'CARD_GPU_DUTY_CYCLE');
    if (metric !== 'CARD_GPU_DUTY_CYCLE') {
      return res.status(400).json({
        ok: false, code: 'HISTORY_METRIC_UNSUPPORTED',
        error: `历史数据仅采集了 GPU 利用率（CARD_GPU_DUTY_CYCLE），不支持 ${metric}`,
      });
    }
    const end = Number.isFinite(Number(req.query.end)) ? Number(req.query.end) : Date.now();
    const start = end - span;
    const r = await store.queryRange({
      metricName: 'pai_dsw_gpu_utilization',
      matchers: [{ name: 'instanceId', value: instanceId }],
      start, end, limit: 200_000,
    });
    if (r?.error) return res.status(500).json({ ok: false, error: r.error });
    const { points, series } = aggregateHistorySeries(r?.series);
    res.json({
      ok: true, instanceId, range, start, end,
      count: points.length,
      truncated: Boolean(r?.truncated),
      points,
      series,
    });
  });

  /**
   * 实例的历史 pod（批 3）：`pai_instance_pods` 里的映射（每个 pod 一行，min/max 时间戳）。
   * 数据由回填脚本（点上的 pod 字段）与实时采集器（GetInstance.PodName）写入。
   */
  router.get('/api/cloud/aliyun/instances/:id/pods', async (req, res) => {
    const r = await listInstancePods(String(req.params.id || ''));
    res.json({ ok: r.ok, pods: r.pods || [], ...(r.error ? { error: r.error } : {}) });
  });


  /**
   * 「每日使用趋势」：近 N 天的日聚合（两条集群级曲线：空转卡数 / 平均利用率）。
   *
   * 口径见 `pai/usage-daily.js`：**天按北京时间切**；空转 = utilization <= 0；
   * 只用节点卡序列，避免与 DSW 序列重复计数。
   */
  router.get('/api/cloud/aliyun/usage-daily', async (req, res) => {
    const store = typeof getTsdbStore === 'function' ? getTsdbStore() : null;
    if (!store) return res.status(503).json({ ok: false, error: 'TSDB 未启用', code: 'TSDB_DISABLED' });
    const days = Math.max(1, Math.min(30, Number(req.query.days) || 7));
    // 多配额（第 2 步）：quotaId 走 resolveQuota —— 不在白名单 → 400 QUOTA_NOT_ALLOWED
    const rq = resolveQuota({ query: req.query });
    if (!rq.ok) return res.status(400).json({ ok: false, code: rq.code, error: rq.error });
    const data = await collectDailyUsage({
      store, days, quotaId: rq.quotaId, defaultQuota: rq.defaultQuota,
    });
    res.json({ ...data, quotaId: rq.quotaId });
  });


  // ══════════════════════════════════════════════════════════════
  // 智能调度方案
  //
  // 思路：OpenLog 不替代 PAI 的调度器（它是黑盒），而是调整它的**调度边界** ——
  // 用 StopInstance 释放闲置实例，或用 Cordon+Drain 清空一台节点，
  // 让 PAI 自己把队列任务排上去。
  //
  // 生成 → 干跑 → 确认 → 分步执行（任一步失败即停，不"改一半"）
  // ══════════════════════════════════════════════════════════════

  router.get('/api/cloud/aliyun/schedule/risk-levels', (req, res) => {
    res.json({ risks: PLAN_RISK });
  });

  /** 生成方案：采集现状 → 纯函数求解 → 返回多个候选 */
  router.post('/api/cloud/aliyun/schedule/plan', async (req, res) => {
    if (isDemoMode()) {
      const state = demoPaiState();
      const liveSnap = demoLiveSnapshot();
      // 演示：用 fixtures 拼一份「有队列、有碎片」的场景
      const nodes = (state.nodes || []).map((n) => ({
        node: n.node,
        freeCards: Math.max(0, (n.gpuAvailable ?? n.gpuTotal ?? 0) - (n.gpuUsed ?? 0)),
        freeCpu: Math.max(0, (n.cpuTotal ?? 0) - (n.cpuUsed ?? 0)),
        freeMemGiB: Math.max(0, (n.memTotalGiB ?? 0) - (n.memUsedGiB ?? 0)),
        totalCards: n.gpuTotal ?? 0,
      }));
      const workloads = (state.instances || []).map((i) => ({
        workloadId: i.instanceId, workloadName: i.name, userName: i.userName || '演示用户',
        workloadType: String(i.type || '').toLowerCase(), cards: i.cards,
        idleMinutes: i.idleMinutes || 0, node: i.node || '',
      }));
      const queue = [
        { taskId: 'dlc-demo-8gpu', needCards: 8, needCpu: 80, needMemGiB: 800 },
        { taskId: 'dlc-demo-16gpu', needCards: 16, needCpu: 100, needMemGiB: 1000 },
      ];
      const r = buildSchedulePlans({ nodes, workloads, queue });
      return res.json(demoJson({ ok: true, quote: liveSnap.quotaId, ...r }));
    }

    const scope = scheduleScope(req);
    if (scope.quotaError) return res.status(400).json({ ok: false, code: scope.quotaError.code, error: scope.quotaError.error });
    if (!scope.credentials || !scope.quotaId) return res.status(409).json({ error: '请配置云凭证和配额', code: 'SCOPE_REQUIRED' });
    const [attr, listing, queuedListing, nodeRes, quotaRes] = await Promise.allSettled([
      getAttribution({ quotaId: scope.quotaId, regionId: scope.regionId, windowMinutes: 60 }),
      readScheduleWorkloads(scope, 'Dequeued'),
      readScheduleWorkloads(scope, 'Enqueued'),
      listNodes({ ...scope, verbose: true }),
      getQuota(scope),
    ]).then((results) => results.map((r) => r.status === 'fulfilled' ? r.value : null));
    const warnings = [];
    // Enqueued 在公开接口文档中是排队状态；旧环境可能不接受该过滤。
    // 退回无过滤查询展示能识别的任务，但不据此宣布队列为空。
    const queueSupported = queuedListing?.complete === true;
    const queueFallback = queueSupported ? null : await readScheduleWorkloads(scope).catch(() => null);
    const observed = observeQueue(queuedListing?.workloads?.length ? queuedListing.workloads : (queueFallback?.workloads || []), queueSupported);
    if (!observed.complete) warnings.push('队列覆盖不完整：列表读取失败、未读全或含无法分类的状态；已列出可识别的排队任务。');
    if (!attr?.ok) warnings.push('GPU 归因读取失败，空转观测暂不可用。');
    const nodes = nodeRes?.nodes || [];
    if (!nodeRes?.ok) warnings.push('节点列表读取失败。');
    if (nodes.length && nodes.every((n) => !n.allocatedGpu)) warnings.push('节点的 GPU 申请量未得到有效验证；不据此推算单节点可用卡数。');
    const quota = quotaRes?.quota;
    const config = quotaRes?.body?.QuotaConfig;
    const allocation = { queueStrategy: quotaRes?.body?.QueueStrategy ?? null, allocationStrategy: quotaRes?.body?.AllocateStrategy ?? null,
      workloadTypes: quota?.workloadTypes ?? [], gpuShare: config?.EnableGPUShare ?? null,
      idleBorrowing: typeof config?.OversoldUsageConfig?.Disabled === 'boolean' ? !config.OversoldUsageConfig.Disabled : null,
      selfPreemption: config?.EnableSelfQuotaPreemption ?? null, subQuotaPreemption: config?.EnableSubQuotaPreemption ?? null };
    const free = quota?.allocatableGpu > 0 && quota?.usedGpu != null
      ? Math.max(0, quota.allocatableGpu - quota.usedGpu) : null;
    const observations = (attr?.byWorkload || []).map((w) => ({ ...w, idleMinutes: null }));
    const r = buildSchedulePlans({ workloads: observations, queue: observed.tasks });
    // 节点拓扑、可调度状态及驻留负载尚未交叉验证；这一轮只生成已复核的 DSW 停止候选。
    const scopeWorkloads = listing?.workloads || [];
    const candidates = scope.workspaceId ? scopeWorkloads.filter((w) => w.id && w.type === 'dsw' && w.workspaceId === scope.workspaceId
      && w.scheduledGpuCards > 0 && /^running$/i.test(w.phase || w.status || '')) : [];
    const verified = [];
    let idleReadFailures = 0;
    for (const w of candidates.slice(0, 32)) {
      const idle = await readScheduleIdle(scope, w.id).catch(() => null);
      if (!idle) idleReadFailures++;
      if (idle?.eligible) verified.push({ workloadId: w.id, workloadName: w.name, userName: w.user,
        workloadType: 'dsw', cards: w.scheduledGpuCards, idleMinutes: idle.minutes });
    }
    if (!listing?.complete || idleReadFailures || candidates.length > 32 || !scope.workspaceId) warnings.push('DSW 闲置计时覆盖有限；仅读取成功且达到阈值的实例可生成释放方案。');
    const release = buildSchedulePlans({ workloads: verified });
    res.json({ ok: true, quotaId: scope.quotaId, regionId: scope.regionId, warnings,
      queue: observed.tasks, queueComplete: observed.complete, allocation, plans: release.plans, recommended: release.recommended,
      summary: { ...r.summary, nodeCount: nodeRes?.ok ? nodes.length : null, freeCardsNow: free,
        idleWorkloads: release.summary.idleWorkloads, idleCards: release.summary.idleCards,
        blockedByFragmentation: null, queueLength: observed.complete ? observed.tasks.length : null } });
  });

  function scheduleScope(req) {
    const rq = resolveQuota({ query: req?.query });
    if (!rq.ok) return { quotaError: rq };
    return { credentials: credentialsFromEnv(), quotaId: rq.quotaId,
      regionId: String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu'),
      workspaceId: String(process.env.OPENLOG_PAI_WORKSPACE || '') };
  }

  async function readScheduleWorkloads(scope, status) {
    const seen = new Map();
    for (let pageNumber = 1; pageNumber <= 10; pageNumber++) {
      const r = await listQuotaWorkloads({ ...scope, status, pageNumber, pageSize: 100 });
      if (!r.ok || !Array.isArray(r.body?.Workloads)) break;
      for (const w of r.workloads) if (w.id) seen.set(w.id, w);
      const total = r.body.TotalCount;
      if (total != null && total !== '' && Number.isSafeInteger(Number(total)) && seen.size === Number(total)) {
        return { workloads: [...seen.values()], complete: true };
      }
      if (r.workloads.length < 100) break;
    }
    return { workloads: [...seen.values()], complete: false };
  }

  registerSizing(router, ensureSettings);
  const planningSnapshots = new Map();
  const snapshotTTL = 5 * 60_000;
  let lastSnapshot = null;
  let observationSequence = 0;
  const allocationScope = () => ({ regionId: process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu',
    quotaId: process.env.OPENLOG_PAI_QUOTA || '', workspaceId: process.env.OPENLOG_PAI_WORKSPACE || '' });
  const currentScope = () => { const { regionId, quotaId } = allocationScope(); return reserveScope(regionId, quotaId); };
  const fresh = entry => entry && Date.now() >= entry.time && Date.now() - entry.time <= snapshotTTL
    && entry.demo === isDemoMode() && (entry.demo || entry.scope === currentScope());

  router.post('/api/cloud/aliyun/allocation-reserve', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
    const entry = planningSnapshots.get(req.body?.snapshotId);
    if (!fresh(entry) || lastSnapshot !== entry) {
      return res.status(409).json({ error: '规划快照已过期或配额范围已变化，请重新采集。' });
    }
    try { return res.json({ reservePolicy: saveReservePolicy(dataDir, entry.scope, entry.data, req.body) }); }
    catch (err) { return sendReserveError(res, err); }
  });

  router.post('/api/cloud/aliyun/allocation-assistant', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const entry = planningSnapshots.get(req.body?.snapshotId);
    if (!fresh(entry)) {
      return res.status(409).json({ error: '规划快照已过期，请关闭助手并刷新。' });
    }
    let comparison;
    try { comparison = compareAllocations(entry.data, { ...req.body, priorityJobId:entry.priorityJobId }); }
    catch (err) { return res.status(400).json({ error: err.message }); }
    if (req.body?.explain !== true) return res.json(comparison);
    if (entry.demo) return res.json({ ...comparison, explanation:'演示模式仅展示本地规则结果，未请求模型。' });
    try { return res.json({ ...comparison, explanation:await explainAllocation(ensureSettings(), modelFacts(entry.data,comparison)) }); }
    catch (err) {
      if (err?.code === 'MODEL_NOT_CONFIGURED') return res.status(400).json({ ok: false, code: err.code, error: `${err.message} 本地规则方案仍然可用。` });
      return res.status(502).json({ error: '模型未配置、超时或未返回解读。本地规则方案仍然可用。' });
    }
  });

  router.post('/api/cloud/aliyun/allocation-plan', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const time = Date.now();
    const sequence = ++observationSequence;
    const demo = isDemoMode();
    const base = allocationScope();
    const scopeKey = reserveScope(base.regionId, base.quotaId);
    const followId = typeof req.body?.followId === 'string' ? req.body.followId.trim() : '';
    const draft = req.body?.draft;
    const draftSpecs = draft ? allocationSpecs([{ Type: 'Worker', PodCount: draft.replicas,
      ResourceConfig: { GPU: draft.gpu, CPU: draft.cpu, Memory: `${draft.memory}Gi` } }]) : null;
    if (draft && !draftSpecs) return res.status(400).json({ error: '请填写有效的 Worker 数、GPU、CPU 和 GiB 内存。' });
    const summarize = (data) => {
      const { nodes, free, queue, active, complete } = data;
      if (demo !== isDemoMode() || (!demo && scopeKey !== currentScope())) {
        return res.status(409).json({ error: '采集期间配额范围已变化，请刷新。' });
      }
      let reservePolicy;
      try { reservePolicy = demo ? EMPTY_RESERVE : readReservePolicy(dataDir, scopeKey); }
      catch (err) { return sendReserveError(res, err); }
      const requested = complete.nodes && isReserveNode(nodes, reservePolicy.nodeId) ? reservePolicy.nodeId : '';
      const planned = (specs, priority = false) => complete.nodes ? estimateAllocation(nodes, specs, requested, free, priority)
        : { status: 'unknown', reason: '节点清单未核全。', placements: [] };
      const snapshotId = randomUUID();
      const sampledAt = new Date(time).toISOString();
      for (const [id, entry] of planningSnapshots) if (!fresh(entry)) planningSnapshots.delete(id);
      if (planningSnapshots.size >= 32) planningSnapshots.delete(planningSnapshots.keys().next().value);
      const entry = { time, sequence, demo, scope: scopeKey, priorityJobId: req.body?.priorityJobId,
        data: { ...data, sampledAt, reservePolicy } };
      planningSnapshots.set(snapshotId, entry);
      if (!lastSnapshot || sequence > lastSnapshot.sequence) lastSnapshot = entry;
      const response = { ...data, snapshotId, sampledAt, protectedId: requested, reservePolicy,
        queue: queue.map(t => ({ ...t, plan: planned(t.specs, req.body?.priorityJobId === t.id) })),
        draft: draftSpecs ? { specs: draftSpecs, plan: planned(draftSpecs, req.body?.draftLane === 'priority') } : null,
        follow: followId ? [...queue, ...active].find(t => t.id === followId) || null : null };
      return res.json(demo ? demoJson(response) : response);
    };
    if (isDemoMode()) {
      const nodes = [16, 13, 16, 10, 16, 16].map((usedGpu, i) => ({ id: `demo-node-${i + 1}`, status: 'Ready', gpuType: '演示卡型',
        cap: { gpu: 16, cpu: 184, memory: 1800 }, usedGpu, workloads: [`demo-running-${i + 1}`],
        free: { gpu: 16 - usedGpu, cpu: 184 - usedGpu * 9, memory: 1800 - usedGpu * 90 } }));
      const specs = (replicas, targets = []) => [{ role: 'Worker', replicas, gpu: 16, cpu: 120, memory: 1200, targets, excluded: [] }];
      return summarize({ scope: 'demo', capacity: 96, used: 87, free: 9, nodes,
        queue: [{ id: 'demo-queue-1', name: '16 卡指定节点示例', position: 1, status: 'Queuing', specs: specs(1, ['demo-node-5']), reason: '演示排队原因' },
          { id: 'demo-queue-2', name: '32 卡多 Worker 示例', position: 2, status: 'Queuing', specs: specs(2), reason: '演示排队原因' }],
        active: nodes.map((n,i) => ({ id: n.workloads[0], name: `运行示例 ${i + 1}`, type: 'dlc', status: 'Running', gpu: n.usedGpu, nodes: [n.id] })),
        complete: { nodes: true, queue: true, active: true } });
    }
    const credentials = credentialsFromEnv();
    if (!credentials || !base.quotaId) return res.status(409).json({ error: '请先配置本机 PAI 云凭证和配额。' });
    const scope = { ...base, credentials, timeoutMs: 8000 };
    const settled = promise => promise.catch(() => null);
    const [ns, qr, queued, running] = await Promise.all([
      settled(listNodes({ ...scope, verbose: true, pageSize: 100 })), settled(getQuota(scope)),
      settled(readScheduleWorkloads(scope, 'Enqueued')), settled(readScheduleWorkloads(scope, 'Dequeued')),
    ]);
    const rawNodes = Array.isArray(ns?.body?.Nodes) ? ns.body.Nodes : [];
    const readyNodes = rawNodes.filter(n => n.NodeName).slice(0, 24);
    async function batches(items, fn) {
      const result = [];
      for (let i = 0; i < items.length; i += 6) result.push(...await Promise.all(items.slice(i, i + 6).map(fn)));
      return result;
    }
    const observed = observeQueue(queued?.workloads || [], queued?.complete === true);
    const [nodes, queue] = await Promise.all([
      batches(readyNodes, async n => allocationNode(n, n.ResourceGroupId ? await settled(listNodePods({ ...scope,
        nodeId: n.NodeName, resourceGroupId: n.ResourceGroupId, pageSize: 100, pageNumber: 1 })) : null)),
      batches(observed.tasks.slice(0, 24), async t => {
        const w = queued.workloads.find(row => row.id === t.taskId);
        const j = t.type === 'dlc' ? await settled(getJob({ ...scope, workspaceId: w?.workspaceId || scope.workspaceId, jobId: t.taskId })) : null;
        return { id: t.taskId, type: t.type, name: t.name, position: t.position, reason: t.reason || t.codeType || t.code,
          status: j?.ok ? j.body?.Status : w?.queueStatus, gpu: t.needCards,
          specs: j?.ok ? allocationSpecs(j.body?.JobSpecs) : null };
      }),
    ]);
    queue.sort((a,b) => (a.position ?? Infinity) - (b.position ?? Infinity));
    const quota = qr?.quota;
    const capacity = quota?.allocatableGpu ?? null;
    const used = quota?.usedGpu ?? null;
    const free = capacity != null && used != null && used <= capacity ? capacity - used : null;
    const active = (running?.workloads || []).map(w => ({ id: w.id, name: w.name, owner: w.user || '', type: w.type, status: w.status || w.phase,
      gpu: w.scheduledGpuCards, nodes: nodes.filter(n => n.workloads.includes(w.id)).map(n => n.id) }));
    return summarize({ scope: `${scope.regionId}:${scope.quotaId}`, capacity, used, free, nodes, queue, active,
      complete: { nodes: !!ns?.ok && Array.isArray(ns?.body?.Nodes) && ns.body.TotalCount != null && ns.body.TotalCount !== ''
        && nodes.length === rawNodes.length && nodes.length === Number(ns.body.TotalCount)
        && new Set(nodes.map(n => n.id)).size === nodes.length,
        queue: observed.complete && observed.tasks.length === queue.length, active: running?.complete === true } });
  });

  async function readScheduleIdle(scope, instanceId) {
    const r = await getInstance({ ...scope, instanceId });
    if (!r.ok || String(r.body?.WorkspaceId || '') !== scope.workspaceId || r.body?.InstanceId !== instanceId) return null;
    const timer = normalizeCuller(r.body.IdleInstanceCuller);
    const minutes = timer?.idleMinutes ?? 0;
    return { eligible: r.body.Status === 'Running' && Number.isFinite(minutes) && minutes >= Math.max(120, timer?.maxIdleMinutes ?? Infinity), minutes };
  }

  const activeScheduleStops = new Set();
  router.post('/api/cloud/aliyun/schedule/execute', async (req, res) => {
    if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
    const scope = scheduleScope(req);
    if (scope.quotaError) return res.status(400).json({ ok: false, code: scope.quotaError.code, error: scope.quotaError.error });
    if (!scope.credentials || !scope.quotaId || !scope.workspaceId) return res.status(409).json({ error: '请配置云凭证、配额和工作空间', code: 'SCOPE_REQUIRED' });
    const planId = req.body?.planId;
    const match = typeof planId === 'string' && /^release:(dsw-[a-z0-9]+)$/i.exec(planId);
    if (!match) return res.status(400).json({ error: '调度执行仅支持经复核的 DSW 释放；节点驱逐请走独立节点入口。', code: 'INVALID_PLAN' });
    const instanceId = match[1];
    const dryRun = req.query.dryRun === '1';
    if (!dryRun && req.body?.confirmInstanceId !== instanceId) return res.status(400).json({ error: '请输入实例 ID 确认停止。', code: 'CONFIRM_REQUIRED' });
    const key = JSON.stringify([scope.regionId, scope.workspaceId, instanceId]);
    if (activeScheduleStops.has(key)) return res.status(409).json({ error: '该实例已有调度请求处理中。', code: 'IN_PROGRESS' });
    activeScheduleStops.add(key);
    try {
      const listing = await readScheduleWorkloads(scope, 'Dequeued');
      const belongs = listing.workloads.some((w) => w.id === instanceId && w.type === 'dsw'
        && w.workspaceId === scope.workspaceId && w.scheduledGpuCards > 0 && /^running$/i.test(w.phase || w.status || ''));
      if (!belongs || !(await readScheduleIdle(scope, instanceId))?.eligible) {
        return res.status(409).json({ error: '目标范围、运行状态或闲置计时已变化，请重新生成方案。', code: 'PLAN_STALE' });
      }
      const steps = expandPlanSteps({ steps: [{ action: 'stopInstance', target: instanceId, desc: '停止 DSW 实例' }] });
      if (dryRun) return res.json({ ok: true, dryRun: true, steps });
      const r = await stopInstance(false, { ...scope, instanceId });
      if (!r.ok) return res.status(502).json({ ok: false, code: r.code, error: r.error, permission: explainPermission(r.error) });
      return res.json({ ok: true, planId, total: 1, succeeded: 1, accepted: true });
    } finally {
      activeScheduleStops.delete(key);
    }
  });

  // ══════════════════════════════════════════════════════════════
  // 闲置自动停止的盘点与批量配置
  //
  // 现状：日报能告诉你哪几张卡在空转，但**没有一个实例配了自动停止** ——
  // 于是每天都要人工看、人工停。这里把它变成一次配置、长期生效。
  //
  // 为什么用阿里云的 culler 而不是自己写个定时任务去停：
  //   · culler 由阿里云执行，我们不需要常驻进程、不怕服务挂掉
  //   · 判定基于云监控的实际利用率，不受我们的采样窗口影响
  //   · 配错的成本只是"多停了"，删掉即可；自己写定时任务则是"可能误停"
  // ══════════════════════════════════════════════════════════════

  /** 盘点所有 DSW 的闲置策略状态 */
  router.get('/api/cloud/aliyun/culler-status', async (req, res) => {
    if (isDemoMode()) {
      return res.json(demoJson({
        ok: true, total: 6, configured: 0, unconfigured: 6,
        items: [
          { instanceId: 'dsw-a03r7vzg0t0yof6vr4', name: 'AICAD-img2cad-train-1', gpuCards: 0, userName: '奚兆阳', configured: false },
          { instanceId: 'dsw-q8gsoyhqvaceqjlgsc', name: 'draft2cad_jzy', gpuCards: 2, userName: 'SSO', configured: false },
        ],
      }));
    }

    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });

    const regionId = String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu');
    const quotaResolved = resolveQuota({ query: req.query });
    if (!quotaResolved.ok) return res.status(400).json({ ok: false, code: quotaResolved.code, error: quotaResolved.error });
    const quotaId = quotaResolved.quotaId;
    const workspaceId = resolveWorkspace(req);

    const wl = await import('../pai/quota.js').then((m) => m.listQuotaWorkloads({
      credentials, regionId, quotaId, pageSize: 100,
    }));
    const dsws = (wl.workloads || []).filter((w) => String(w.type || '').toLowerCase() === 'dsw');

    const items = [];
    for (const w of dsws) {
      const r = await getInstance({ credentials, regionId, workspaceId, instanceId: w.id });
      const culler = r.ok ? r.body?.IdleInstanceCuller : null;
      items.push({
        instanceId: w.id,
        name: r.ok ? (r.body?.InstanceName || w.name) : (w.name || w.id),
        gpuCards: Number(r.ok ? (r.body?.RequestedResource?.GPU ?? 0) : (w.gpuCards || 0)) || 0,
        userName: r.ok ? (r.body?.UserName || w.user || '') : (w.user || ''),
        status: r.ok ? (r.body?.Status || '') : '',
        configured: !!(culler && culler.MaxIdleTimeInMinutes > 0),
        culler: culler || null,
        /** 读不到配置时的原因（权限缺口），不影响其它实例 */
        readError: r.ok ? undefined : (r.code || r.error),
      });
    }

    const unconfigured = items.filter((i) => !i.configured);
    res.json({
      ok: true,
      total: items.length,
      configured: items.length - unconfigured.length,
      unconfigured: unconfigured.length,
      /** 未配闲置策略占着的卡数 —— 这是最该被治理的规模 */
      unconfiguredCards: unconfigured.reduce((s, i) => s + i.gpuCards, 0),
      items,
    });
  });

  /**
   * 批量配置闲置自动停止。
   *
   * 默认对**所有未配置**的 DSW 生效；可以传 instanceIds 只处理指定的几个。
   * 干跑只返回将要配置的清单与请求形态，不落任何改动。
   */
  router.post('/api/cloud/aliyun/batch-culler', async (req, res) => {
    if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);

    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const quotaResolved = resolveQuota({ query: req.query });
    if (!quotaResolved.ok) return res.status(400).json({ ok: false, code: quotaResolved.code, error: quotaResolved.error });
    const quotaId = quotaResolved.quotaId;

    const regionId = String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu');
    const workspaceId = resolveWorkspace(req);
    const dryRun = req.query.dryRun === '1' || req.body?.dryRun === true;

    const cpuPercentThreshold = Number(req.body?.cpuPercentThreshold ?? 20);
    const gpuPercentThreshold = Number(req.body?.gpuPercentThreshold ?? 10);
    const maxIdleTimeInMinutes = Number(req.body?.maxIdleTimeInMinutes ?? 120);

    if (!(maxIdleTimeInMinutes > 0)) {
      return res.status(400).json({ error: 'maxIdleTimeInMinutes 必须大于 0', code: 'INVALID_REQUEST' });
    }

    const explicit = Array.isArray(req.body?.instanceIds) ? req.body.instanceIds.map(String).filter(Boolean) : null;

    // 确定目标：显式指定优先，否则盘查所有未配置的 DSW
    let targets = explicit;
    if (!targets) {
      const wl = await import('../pai/quota.js').then((m) => m.listQuotaWorkloads({ credentials, regionId, quotaId, pageSize: 100 }));
      const dsws = (wl.workloads || []).filter((w) => String(w.type || '').toLowerCase() === 'dsw');
      targets = [];
      for (const w of dsws) {
        const r = await getInstance({ credentials, regionId, workspaceId, instanceId: w.id });
        const c = r.ok ? r.body?.IdleInstanceCuller : null;
        if (!(c && c.MaxIdleTimeInMinutes > 0)) targets.push(w.id);
      }
    }

    if (targets.length === 0) {
      return res.json({ ok: true, total: 0, message: '所有 DSW 都已配置闲置自动停止，无需处理', results: [] });
    }

    const results = [];
    for (const instanceId of targets) {
      const r = await createIdleInstanceCuller(dryRun, {
        credentials, regionId, workspaceId, instanceId,
        cpuPercentThreshold, gpuPercentThreshold, maxIdleTimeInMinutes,
      });
      results.push({
        instanceId,
        ok: dryRun ? true : r.ok,
        dryRun: !!r.dryRun,
        request: r.request || undefined,
        status: r.status,
        code: r.code,
        error: r.ok ? undefined : r.error,
        permission: r.ok ? undefined : explainPermission(r.error),
      });
      if (!dryRun && !r.ok) break;   // 失败即停，避免把同一类错误重复打十遍
    }

    const okCount = results.filter((x) => x.ok).length;
    res.json({
      ok: okCount === results.length,
      dryRun,
      policy: { cpuPercentThreshold, gpuPercentThreshold, maxIdleTimeInMinutes },
      total: results.length,
      succeeded: okCount,
      failed: results.length - okCount,
      results,
    });
  });

  // ══════════════════════════════════════════════════════════════
  // DLC 训练任务详情
  //
  // 一个反直觉的实测结论：`GetJob`（按 ID 查）有权限，`ListJobs`（列全部）返回 0 条。
  // 所以列表不能用 ListJobs 拿，要用已有的 ListQuotaWorkloads（它本来就能列出
  // 所有 dsw/dlc 及其卡数）—— 再用这里按 ID 补详情。
  //
  // StopJob 仍然 403（OperationForbidden）：这是有意的边界 ——
  // 训练任务停了会丢 checkpoint 之后的进度，不是"可回滚"的操作。
  // ══════════════════════════════════════════════════════════════

  const stopDisabled = () => process.env.OPENLOG_DLC_ALLOW_STOP === '0';

  router.get('/api/cloud/aliyun/jobs/:id', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });

    const jobId = String(req.params.id || '');
    const base = {
      credentials,
      regionId: String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu'),
      workspaceId: resolveWorkspace(req),
      jobId,
    };
    const wantMetrics = String(req.query.metrics || '') === '1';

    // 详情与事件是默认只读；GetJobMetrics 只有显式 ?metrics=1 才调用，
    // 避免详情页刷新把外部指标 API 当成无条件依赖。
    const [detail, events] = await Promise.all([
      getJob(base),
      getJobEvents({ ...base, pageSize: 50 }),
    ]);
    const metrics = wantMetrics
      ? await getJobMetrics({ ...base, metricType: String(req.query.metricType || 'GpuCoreUsage') })
      : null;

    const gaps = [];
    if (!detail.ok) gaps.push({ api: 'GetJob', code: detail.code, error: detail.error, permission: explainPermission(detail.error) });
    if (!events.ok && events.code !== 'SKIPPED') gaps.push({ api: 'GetJobEvents', code: events.code, error: events.error });
    if (metrics && !metrics.ok && metrics.code !== 'SKIPPED') gaps.push({ api: 'GetJobMetrics', code: metrics.code, error: metrics.error });

    const status = detail.ok ? String(detail.body?.Status || '') : '';
    const canStop = Boolean(
      detail.ok
      && !stopDisabled()
      && isStoppableJobStatus(status),
    );
    const stopReason = stopDisabled()
      ? '当前部署显式关闭了训练任务停止（OPENLOG_DLC_ALLOW_STOP=0）'
      : !detail.ok
        ? '无法读取任务状态，本次不提供停止能力'
        : !isStoppableJobStatus(status)
          ? `任务状态 ${status || '未知'} 不允许停止（终态或未知状态不调用 StopJob）`
          : '训练任务停止会丢 checkpoint 之后的进度，不可回滚。执行需完成三道确认。';

    res.json({
      ok: detail.ok,
      jobId,
      job: detail.ok ? detail.body : null,
      events: events.ok ? (events.body?.Events || events.body?.events || []) : null,
      metrics: metrics?.ok ? metrics.body : null,
      gpuEfficiency: detail.ok ? normalizeGpuEfficiency(detail.body?.GpuEfficiency) : null,
      gpuEfficiencySource: 'pai-dlc:GetJob',
      gaps,
      /**
       * 能力声明（前端据此决定是否显示「停止」）。
       *
       * canStop 只对活动状态且部署允许时返回 true；任务结束/失败/未知
       * 一律 false。真正的终止守卫仍在 POST stop 路由里。
       *
       * 为什么不做运行期探测：StopJob 是写操作，探测就是真停一个任务。
       * 宁可让管理员在部署时显式声明，也不拿生产任务当探针。
       */
      capabilities: {
        canRead: detail.ok,
        canStop,
        stopReason,
      },
    });
  });

  /**
   * 停止训练任务 —— 三道确认。
   *
   * 权限该给就给（能力要完整），风险靠确认挡。三次确认的分工：
   *
   *   ① 前端第一屏：讲清后果 + 显示「已运行多久」（让人意识到代价）
   *   ② 前端第二屏：**原样输入任务 ID**（防手滑点错行）
   *   ③ 后端：`confirmPhrase` 必须等于 STOP + `confirmJobId` 必须匹配 ——
   *      即使有人绕过前端直接打接口，也过不去
   *
   * 为什么后端也要校验：前端的确认只是交互，真正的守门人必须是接口本身。
   * 否则一个 curl 就能停掉别人跑了一周的训练。
   */
  router.post('/api/cloud/aliyun/jobs/:id/stop', async (req, res) => {
    if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
    if (stopDisabled()) {
      return res.status(403).json({
        ok: false,
        code: 'STOP_DISABLED',
        error: '当前部署显式关闭了训练任务停止（OPENLOG_DLC_ALLOW_STOP=0）',
      });
    }

    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });

    const jobId = String(req.params.id || '');
    const confirmJobId = String(req.body?.confirmJobId || '');
    const confirmPhrase = String(req.body?.confirmPhrase || '');

    // ② 任务 ID 必须原样输入
    if (confirmJobId !== jobId) {
      return res.status(400).json({
        error: '停止训练任务需要在 confirmJobId 里原样填入任务 ID',
        code: 'CONFIRM_JOBID_REQUIRED',
        expect: jobId,
      });
    }
    // ③ 确认短语
    if (confirmPhrase !== 'STOP') {
      return res.status(400).json({
        error: '需要在 confirmPhrase 里填入 STOP',
        code: 'CONFIRM_PHRASE_REQUIRED',
      });
    }

    const regionId = String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu');
    const workspaceId = resolveWorkspace(req);

    // 停之前先读一次：把「停的是什么」记进审计，出事能回溯
    const before = await getJob({ credentials, regionId, workspaceId, jobId });
    const snapshot = before.ok ? {
      displayName: before.body?.DisplayName,
      status: before.body?.Status,
      startedAt: before.body?.GmtRunningTime || before.body?.GmtCreateTime,
      userId: before.body?.UserId,
    } : null;

    // 停止是对不可回滚动作：读不到状态或已进入终态时绝不调用上游 StopJob。
    if (!before.ok) {
      return res.status(502).json({
        ok: false, jobId, code: 'JOB_STATE_UNAVAILABLE',
        error: '停止前无法确认任务状态，本次未执行停止',
        before: snapshot,
      });
    }
    const beforeStatus = String(before.body?.Status || '');
    if (!isStoppableJobStatus(beforeStatus)) {
      return res.status(409).json({
        ok: false, jobId, code: 'JOB_NOT_STOPPABLE',
        error: `任务状态 ${beforeStatus || '未知'} 不允许停止，本次未执行StopJob`,
        before: snapshot,
      });
    }

    const r = await stopJob({ credentials, regionId, workspaceId, jobId });

    if (r.ok) {
      console.log(`[DLC] 停止训练任务 ${jobId}（${snapshot?.displayName || '未知任务'}）由用户确认后执行`);
      return res.json({ ok: true, jobId, stopped: true, before: snapshot, status: r.status });
    }
    return res.status(502).json({
      ok: false, jobId, code: r.code, error: r.error,
      permission: explainPermission(r.error),
      before: snapshot,
    });
  });

  // ══════════════════════════════════════════════════════════════
  // 资源需求预估
  //
  // 用历史数据回答两个问题：
  //   ① 如果他现在要提交一个 N 卡任务，基于历史该建议几卡？
  //   ② 扣掉真实需求后，配额里还有多少能给别人？
  //
  // 口径说明（重要）：用**稳态利用率**而不是全程平均。
  // 训练任务前若干分钟在加载数据/编译，利用率极低；把冷启动段算进去
  // 会把需求估低，导致任务跑到一半变慢或 OOM。
  // ══════════════════════════════════════════════════════════════

  router.get('/api/cloud/aliyun/forecast', async (req, res) => {
    if (isDemoMode()) {
      return res.json(demoJson({
        ok: true,
        headroom: { totalCards: 96, allocatedCards: 90, requestedCards: 78, effectiveCards: 66, nominalIdle: 24, freeCards: 6, reclaimableIfRightSized: 12, dataCoverage: 0.9 },
        users: [
          { user: '奚兆阳', tasks: 3, requestedCards: 26, effectiveCards: 17, overRequestRatio: 1.5, reclaimableCards: 9, dataCoverage: 1 },
          { user: 'demo-user', tasks: 2, requestedCards: 8, effectiveCards: 5, overRequestRatio: 1.6, reclaimableCards: 3, dataCoverage: 1 },
        ],
      }));
    }

    const quotaResolved = resolveQuota({ query: req.query });
    if (!quotaResolved.ok) return res.status(400).json({ ok: false, code: quotaResolved.code, error: quotaResolved.error });
    const quotaId = quotaResolved.quotaId;
    const regionId = String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu');
    const cred = credentialsFromEnv();
    if (!cred) return res.status(409).json({ error: '没有可用的云凭证', code: 'NO_CREDENTIALS' });

    const [attr, wl, live] = await Promise.all([
      getAttribution({ quotaId, regionId, windowMinutes: 60 }),
      import('../pai/quota.js').then((m) => m.listQuotaWorkloads({ credentials: cred, regionId, quotaId, pageSize: 100 })),
      getLiveSnapshot({ quotaId, regionId, windowMinutes: 60 }),
    ]);
    if (!attr.ok) return res.status(502).json({ error: `归因失败：${attr.error}`, code: attr.code });

    const wlById = new Map((wl.workloads || []).map((w) => [w.id, w]));
    const records = (attr.byWorkload || []).map((w) => {
      const raw = wlById.get(w.workloadId) || {};
      return {
        workloadId: w.workloadId,
        name: w.workloadName,
        user: w.userName || raw.user || '',
        type: w.workloadType,
        gpuCards: Number(raw.gpuCards || w.sampledCards || 0),
        steadyUtilization: Number.isFinite(w.avgUtilization) ? w.avgUtilization : null,
      };
    });

    /**
     * 配额总量与已分配从 live 快照取 —— 归因结果里的 summary.totalCards 是
     * 「采样到的卡数」（77），不是配额总量（96）；用错会让空闲率算得很离谱。
     */
    if (!wl.ok || !live.ok || !Number.isFinite(live.totalCards) || !Number.isFinite(live.allocatedCards)) {
      return res.status(502).json({ error: '配额或负载数据不完整，暂不生成预估', code: 'FORECAST_INPUT_INCOMPLETE' });
    }
    const { totalCards, allocatedCards } = live;

    res.json({
      ok: true,
      headroom: estimateHeadroom({ totalCards, allocatedCards, workloads: records }),
      users: profileByUser(records),
      /** 逐个任务的可优化空间（只列真有数据、且浪费 ≥1 卡的） */
      tasks: records
        .filter((r) => Number.isFinite(r.steadyUtilization) && Number(r.steadyUtilization) > 0 && r.gpuCards > 0)
        .map((r) => ({
          ...r,
          ...suggestCards(r.gpuCards, r.steadyUtilization),
        }))
        .filter((r) => r.wasteCards > 0)
        .sort((a, b) => b.wasteCards - a.wasteCards),
      explanation: {
        method: '最近 60 分钟归因样本的平均 GPU 利用率，未区分冷启动或训练阶段',
        target: '假设目标利用率 75%',
        limitation: '这是线性假设下的实验估计，不代表真实卡数需求或可用余量；须以显存、并行拓扑及吞吐测试验证，不用于自动执行。',
      },
    });
  });

  /**
   * DLC 任务日志。
   *
   * 两种粒度：
   *   · 任务级（默认）：`GetJobPagedLogs`，不需要先知道 PodId
   *   · Pod 级（?podId=xxx）：`GetPodLogs`，PodId 必须来自 GetJob 的 Pods[]
   *
   * 安全口径：日志可能含训练代码打印的 token、数据路径，
   * 所以不写进任何共享缓存、不返回给未授权请求；响应也标注了这一点。
   */
  router.get('/api/cloud/aliyun/jobs/:id/logs', async (req, res) => {
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });

    const jobId = String(req.params.id || '');
    const podId = String(req.query.podId || '');
    const regionId = String(process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu');
    const workspaceId = resolveWorkspace(req);
    const pageSize = Math.min(500, Math.max(1, Number(req.query.pageSize) || 200));
    const pageNumber = Math.max(1, Number(req.query.pageNumber) || 1);

    const r = podId
      ? await getPodLogs({ credentials, regionId, workspaceId, jobId, podId, line: pageSize, offset: (pageNumber - 1) * pageSize })
      : await getJobPagedLogs({ credentials, regionId, workspaceId, jobId, pageNumber, pageSize });

    if (!r.ok) {
      return res.status(502).json({
        ok: false, jobId, podId: podId || null,
        code: r.code, error: r.error,
        permission: explainPermission(r.error),
      });
    }

    // 两种接口的日志行字段名不同，且**每行是对象**（实测 {Content, Id}）而不是字符串。
    // 这里统一成纯文本行，避免前端拿到 [object Object]。
    const raw = r.body || {};
    const src = raw.Logs || raw.LogLines || raw.LogsContent || raw.Content || [];
    const asText = (x) => (typeof x === 'string' ? x : String(x?.Content ?? x?.content ?? x?.Message ?? ''));
    const lines = (Array.isArray(src) ? src : [src]).map(asText).filter((x) => x !== '');
    res.json({
      ok: true,
      jobId,
      podId: podId || null,
      scope: podId ? 'pod' : 'job',
      lineCount: lines.length,
      lines,
      total: raw.TotalCount ?? null,
      pageNumber, pageSize,
      warning: '训练日志可能包含数据路径与凭证，请勿外传。',
    });
  });

  /**
   * DLC 训练任务作业级 MFU / tokens/s（第 1 批，2026-12-16）。
   *
   * 只读：getJob（拿 PodId / RequestGPU / ResourceId）→ getPodLogs（最近 2000 行）→
   * training-mfu 通用解析 `<PREFIX> {json}`（兼容 QWEN4_PERF）→
   * MFU = 6×P_active(B)×1e9×tok/s ÷(cards×peak_TFLOPS×1e12)×100%。
   * 缺卡数/缺 P/缺峰值 → available:false + reason（tokens/s 仍给，mfu 为 null，不写 0）。
   */
  router.get('/api/cloud/aliyun/jobs/:id/mfu', async (req, res) => {
    if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const jobId = String(req.params.id || '');
    const regionId = String(process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu');
    const workspaceId = resolveWorkspace(req);
    const g = await getJob({ credentials, regionId, workspaceId, jobId });
    if (!g.ok) {
      return res.status(502).json({
        ok: false, jobId, code: g.code, error: g.error,
        permission: explainPermission(g.error),
      });
    }
    const body = g.body || {};
    const podId = body.Pods?.[0]?.PodId || '';
    const base = { ok: true, jobId, fetchedAt: new Date().toISOString() };
    const inferredNoLogs = inferTrainingMode({
      displayName: String(body.DisplayName || ''),
      userCommand: String(body.UserCommand || ''),
      image: String(body.Image || ''),
    });
    if (!podId) {
      recordMfuStatus(jobId, { available: false, code: 'NO_POD' });
      return res.json({
        ...base, available: false, code: 'NO_POD', emptyKind: 'NO_LOGS', inferred: inferredNoLogs,
        reason: '任务还没有 Pod（排队/启动中），读不到日志', tokensPerSec: null, mfu: null, samples: 0,
      });
    }
    const logKey = `${jobId}|${podId}|2000`;
    const pl = await jobLogCache.fetch(logKey, () => getPodLogs({ credentials, regionId, workspaceId, jobId, podId, line: 2000 }));
    if (!pl.ok) {
      return res.status(502).json({
        ok: false, jobId, podId, code: pl.code, error: pl.error,
        permission: explainPermission(pl.error),
        logCached: Boolean(pl.cached), logCoalesced: Boolean(pl.coalesced),
        logBackoff: Boolean(pl.backoff), logRetryAfterMs: pl.retryAfterMs ?? null,
        logFetchedAt: pl.fetchedAt || null,
      });
    }
    const raw = pl.body || {};
    const src = raw.Logs || raw.LogLines || raw.LogsContent || raw.Content || [];
    const list = Array.isArray(src) ? src : [src];
    const text = list.map((x) => (typeof x === 'string' ? x : String(x?.Content ?? x?.content ?? x?.Message ?? ''))).join('\n');
    const quotaId = String(body.ResourceId || req.query.quotaId || process.env.OPENLOG_PAI_QUOTA || '');
    let gpuName = '';
    try { gpuName = await resolveQuotaGpuType({ quotaId }); } catch { gpuName = ''; }
    const ev = evaluateTrainingMfu({
      text,
      cardsFallback: Number(body.RequestGPU) || null,
      modelFallback: String(body.DisplayName || ''),
      displayName: String(body.DisplayName || ''),
      gpuName,
    });
    const inferred = inferTrainingMode({
      displayName: String(body.DisplayName || ''),
      userCommand: String(body.UserCommand || ''),
      image: String(body.Image || ''),
      text,
    });
    const jobStatus = String(body.Status || '');
    const classifyEmpty = (e) => {
      if (!e || e.available) return null;
      if (e.code === 'NO_PERF_LINES' || e.code === 'NO_VALID_SAMPLES') {
        if (/^(?:Creating|EnvPreparing|Queuing|Pending|Starting)$/i.test(jobStatus)) return 'NO_LOGS';
        if (/^Running$/i.test(jobStatus)) return 'RUNNING_NO_PERF';
        return 'HISTORICAL_NO_STRUCTURED';
      }
      return 'PERF_MISSING_FIELDS';
    };
    ev.emptyKind = classifyEmpty(ev);
    if (Array.isArray(ev.stages)) {
      ev.stages = ev.stages.map((st) => ({ ...st, emptyKind: classifyEmpty(st) }));
    }
    recordMfuStatus(jobId, ev);
    res.json({
      ...base, podId, quotaId, gpuName, inferred, ...ev,
      logCached: Boolean(pl.cached), logCachedAt: pl.cachedAt || null, logCacheAgeMs: pl.cacheAgeMs ?? 0,
      logCoalesced: Boolean(pl.coalesced), logBackoff: false,
    });
  });

  /**
   * 全部工作负载（Running + 排队，**不按空转卡过滤**）—— 给 DLC 的 JobDrawer 一个稳定入口。
   *
   * 为什么需要：归因表只列「有空转卡」的 workload，正常跑（空转卡=0）的 DLC 进不去，
   * 用户就看不到训练任务的详情/日志/训练 MFU。这里直接读 ListQuotaWorkloads（多页合并）。
   * 只读，不动任何任务。
   */
  router.get('/api/cloud/aliyun/workloads', async (req, res) => {
    if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
    const rq = resolveQuota({ query: req.query });
    if (!rq.ok) return res.status(400).json({ ok: false, code: rq.code, error: rq.error });
    const cred = credentialsFromEnv();
    if (!cred) return res.status(409).json({ ok: false, code: 'NO_CREDENTIALS', error: '没有可用的云凭证' });
    const scope = {
      credentials: cred,
      quotaId: rq.quotaId,
      regionId: String(process.env.OPENLOG_PAI_REGION || req.query.regionId || 'cn-wulanchabu'),
    };
    const r = await readScheduleWorkloads(scope);
    // 多实例/重启：读取前从持久层刷新状态（5s TTL；失败不阻断列表，无缓存仍 null→看详情）
    await loadMfuStatuses();
    const workloads = (r.workloads || [])
      .filter((w) => w && w.id)
      .map((w) => ({
        id: String(w.id),
        name: String(w.name || ''),
        type: String(w.type || '').toLowerCase(),
        status: String(w.status || ''),
        gpuCards: Number(w.gpuCards) || 0,
        queuePosition: w.queuePosition ?? null,
        user: w.user || '',
        quotaId: rq.quotaId,
        synthetic: /(?:probe-mlp|mfu-probe)/i.test(`${w.id || ''} ${w.name || ''}`),
        inferred: inferTrainingMode({ displayName: String(w.name || '') }),
        mfuStatus: getMfuStatusInfo(String(w.id || ''))?.status ?? null,
        mfuRef: getMfuStatusInfo(String(w.id || ''))?.mfuRef ?? null,
      }))
      .sort((a, b) => (a.type === 'dlc' ? 0 : 1) - (b.type === 'dlc' ? 0 : 1) || a.id.localeCompare(b.id));
    const complete = Boolean(r.complete);
    res.json({
      ok: true, quotaId: rq.quotaId, workloads, complete,
      limit: 1000, fetchedCount: workloads.length,
      totalCount: complete ? workloads.length : null,
      fetchedAt: new Date().toISOString(),
    });
  });

  /**
   * 最近作业（含已结束）—— 当前工作空间的 DLC ListJobs。
   *
   * 服务端分页契约（#419/#420）：先在有界快照上做 status/q 过滤与
   * sort/order 排序，再按 pageNumber/pageSize 切片；短缓存 + single-flight
   * 防止翻页/排序重复打上游。快照上限 2000（20×100），未读全时 complete=false，
   * 不把已加载条目伪装成全局。
   */
  const RECENT_STATUS_ALIASES = new Map([
    ['running', 'Running'], ['queuing', 'Queuing'], ['queued', 'Queued'], ['creating', 'Creating'],
    ['envpreparing', 'EnvPreparing'], ['pending', 'Pending'], ['succeeded', 'Succeeded'], ['failed', 'Failed'],
    ['stopped', 'Stopped'], ['canceled', 'Canceled'], ['cancelled', 'Canceled'],
  ]);
  const RECENT_STATUS_RANK = { Succeeded:0, Failed:1, Stopped:2, Canceled:3, Running:4, Queuing:5, Queued:5, Creating:6, EnvPreparing:6, Pending:6 };
  const RECENT_SORTS = new Set(['time', 'name', 'cards', 'status']);
  // PAI ListJobs 的 PageSize 上限为 100（200 会返回 InvalidPageSize）；
  // 为保持 2000 条有界快照上限，改为 100 × 20。
  const RECENT_FETCH_PAGE_SIZE = 100;
  const RECENT_MAX_PAGES = 20;
  const RECENT_CACHE_MS = Math.max(1000, Number(process.env.OPENLOG_RECENT_JOBS_CACHE_MS) || 30000);
  const recentJobsSnapshotCache = new Map();
  const recentJobsSnapshotInflight = new Map();
  function canonicalRecentStatus(raw) { return RECENT_STATUS_ALIASES.get(String(raw || '').trim().toLowerCase()) || ''; }
  function recentId(j) { return String(j.JobId || j.id || ''); }
  async function getRecentJobsSnapshot({ credentials, regionId, workspaceId }) {
    const key = `${regionId}|${workspaceId}|${credentials.accessKeyId || ''}`;
    const now = Date.now();
    const cached = recentJobsSnapshotCache.get(key);
    if (cached && now - cached.at < RECENT_CACHE_MS) return { ...cached, cached: true, stale: false };
    if (recentJobsSnapshotInflight.has(key)) return recentJobsSnapshotInflight.get(key);
    const pending = (async () => {
      const all = []; let upstreamTotal = null; let complete = true; let pagesFetched = 0;
      for (let page = 1; page <= RECENT_MAX_PAGES; page++) {
        // #432：workspace 历史/最近作业必须显式 ShowOwn=false（工作空间可见范围）；
        // 不传时新 AK 等身份只看到当前用户提交的任务（实测返回 0），不是没有历史作业。
        const r = await listJobs({ credentials, regionId, workspaceId, showOwn: false, pageNumber: page, pageSize: RECENT_FETCH_PAGE_SIZE, timeoutMs: 20000 });
        if (!r.ok) {
          if (cached) return { ...cached, cached: true, stale: true };
          return { ok: false, code: r.code, error: r.error, hint: r.hint || null, permission: explainPermission(r.error) };
        }
        const got = (r.jobs || []).filter((j) => j && recentId(j));
        all.push(...got); pagesFetched++;
        const tc = Number(r.totalCount);
        if (Number.isFinite(tc)) upstreamTotal = tc;
        if (got.length < RECENT_FETCH_PAGE_SIZE) break;
        if (upstreamTotal != null && all.length >= upstreamTotal) break;
        if (page === RECENT_MAX_PAGES) complete = false;
      }
      const map = new Map(); for (const j of all) map.set(recentId(j), j);
      const deduped = [...map.values()];
      if (upstreamTotal != null && deduped.length < upstreamTotal) complete = false;
      const snap = {
        ok: true, jobs: deduped, fetchedCount: deduped.length, complete,
        upstreamTotal: Number.isFinite(upstreamTotal) ? upstreamTotal : null,
        pagesFetched, fetchedAt: new Date().toISOString(), at: Date.now(),
      };
      recentJobsSnapshotCache.set(key, snap);
      return { ...snap, cached: false, stale: false };
    })();
    recentJobsSnapshotInflight.set(key, pending);
    try { return await pending; } finally { recentJobsSnapshotInflight.delete(key); }
  }
  function mapRecentJob(j) {
    return {
      id: recentId(j), name: String(j.DisplayName || ''), status: String(j.Status || ''),
      gpuCards: Number(j.RequestGPU) || 0,
      createdAt: j.GmtCreateTime || null, startedAt: j.GmtRunningTime || null, finishedAt: j.GmtFinishTime || null,
      effectiveAt: j.GmtFinishTime || j.GmtRunningTime || j.GmtCreateTime || null,
      synthetic: /(?:probe-mlp|mfu-probe)/i.test(`${recentId(j)} ${j.DisplayName || ''}`),
      inferred: inferTrainingMode({ displayName: String(j.DisplayName || '') }),
      mfuStatus: getMfuStatusInfo(recentId(j))?.status ?? null,
      mfuRef: getMfuStatusInfo(recentId(j))?.mfuRef ?? null,
    };
  }
  function recentCompare(a, b, sort, order) {
    const get = (j) => sort === 'time' ? j.effectiveAt : sort === 'name' ? j.name : sort === 'cards' ? j.gpuCards : RECENT_STATUS_RANK[canonicalRecentStatus(j.status)] ?? 99;
    const av = get(a), bv = get(b);
    const an = av == null || av === '', bn = bv == null || bv === '';
    if (an || bn) return an && bn ? 0 : an ? 1 : -1;
    let c;
    if (sort === 'cards') c = Number(av) - Number(bv);
    else if (sort === 'status') c = Number(av) - Number(bv);
    else if (sort === 'time') c = Date.parse(String(av)) - Date.parse(String(bv));
    else c = String(av).localeCompare(String(bv), 'zh-Hans-CN', { numeric: true });
    if (order === 'desc') c = -c;
    return c || a.id.localeCompare(b.id);
  }
  router.get('/api/cloud/aliyun/recent-jobs', async (req, res) => {
    if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
    const { credentials, error, code } = dswCredentials(String(req.query.account || ''));
    if (error) return res.status(409).json({ error, code });
    const workspaceId = String(process.env.OPENLOG_PAI_JOB_WORKSPACE || process.env.OPENLOG_PAI_WORKSPACE || '').trim();
    if (!workspaceId) return res.status(409).json({ ok: false, code: 'NO_JOB_WORKSPACE', error: '未配置当前工作空间（需要 OPENLOG_PAI_JOB_WORKSPACE）' });
    const regionId = String(process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu');
    const sortReq = req.query.sort == null ? 'time' : String(req.query.sort);
    if (!RECENT_SORTS.has(sortReq)) return res.status(400).json({ ok: false, code: 'INVALID_SORT', error: 'sort 只能是 time/name/cards/status' });
    const order = req.query.order == null ? 'desc' : String(req.query.order).toLowerCase();
    if (order !== 'asc' && order !== 'desc') return res.status(400).json({ ok: false, code: 'INVALID_ORDER', error: 'order 只能是 asc/desc' });
    const statusRaw = String(req.query.status || '').trim();
    const statusFilter = statusRaw ? canonicalRecentStatus(statusRaw) : '';
    if (statusRaw && !statusFilter) return res.status(400).json({ ok: false, code: 'INVALID_STATUS', error: '不支持的 status 筛选' });
    const q = String(req.query.q || '').trim().slice(0, 200).toLowerCase();
    const rawPage = Math.max(1, Math.floor(Number(req.query.pageNumber) || 1));
    const pageSize = Math.min(50, Math.max(1, Math.floor(Number(req.query.pageSize) || 10)));
    const snap = await getRecentJobsSnapshot({ credentials, regionId, workspaceId });
    if (!snap.ok) return res.status(502).json({ ok: false, code: snap.code, error: snap.error, hint: snap.hint || null, permission: snap.permission || null });
    await loadMfuStatuses();
    let jobs = snap.jobs.map(mapRecentJob);
    if (statusFilter) jobs = jobs.filter((j) => canonicalRecentStatus(j.status) === statusFilter);
    if (q) jobs = jobs.filter((j) => String(j.name).toLowerCase().includes(q) || String(j.id).toLowerCase().includes(q));
    jobs.sort((a, b) => recentCompare(a, b, sortReq, order));
    const matchedCount = jobs.length;
    const totalPages = Math.max(1, Math.ceil(matchedCount / pageSize));
    const pageNumber = Math.min(Math.max(1, rawPage), totalPages);
    const start = (pageNumber - 1) * pageSize;
    const pageJobs = jobs.slice(start, start + pageSize);
    res.json({
      ok: true, workspaceId, scope: 'workspace-visible', showOwn: false, pageNumber, pageSize,
      totalCount: snap.complete ? snap.fetchedCount : null,
      matchedCount, hasMore: pageNumber * pageSize < matchedCount, jobs: pageJobs,
      complete: snap.complete, limit: RECENT_FETCH_PAGE_SIZE * RECENT_MAX_PAGES,
      fetchedCount: snap.fetchedCount, fetchedAt: snap.fetchedAt,
      sort: sortReq, order, status: statusFilter || null, q,
      cached: !!snap.cached, stale: !!snap.stale,
    });
  });

  /**
   * 训练 MFU 历史（只读 TSDB）：GET /api/cloud/aliyun/jobs/:id/mfu/history?range=&stage=
   * 数据来自既有 pai_dlc_mfu / pai_dlc_tokens_per_second 序列（采集器每 5 分钟写入）。
   * 旧单阶段无 stage 标签的序列按 train 兼容；不给插值/补 0；TSDB 无数据返回 ok:true + series:[]（UI 显示空态）。
   */
  router.get('/api/cloud/aliyun/jobs/:id/mfu/history', async (req, res) => {
    const store = typeof getTsdbStore === 'function' ? getTsdbStore() : null;
    if (!store) return res.status(503).json({ ok: false, error: 'TSDB 未启用', code: 'TSDB_DISABLED' });
    try {
      const out = await fetchMfuHistory({
        store,
        jobId: String(req.params.id || ''),
        range: String(req.query.range || '24h'),
        stage: String(req.query.stage || ''),
        ...(Number.isFinite(Number(req.query.end)) ? { end: Number(req.query.end) } : {}),
      });
      res.json(out);
    } catch (e) {
      if (e?.code === 'BAD_RANGE' || e?.code === 'BAD_JOB_ID') {
        return res.status(400).json({ ok: false, code: e.code, error: e.message });
      }
      res.status(500).json({ ok: false, code: 'MFU_HISTORY_FAILED', error: '读取 MFU 历史失败：' + String(e?.message || e) });
    }
  });

  // ── 导入控制台文本 ──
  router.post('/api/cloud/aliyun/import', (req, res) => {
    if (isDemoMode()) return res.status(409).json(DEMO_DISABLED);
    const text = String(req.body?.text || '');
    if (text.trim() === '') {
      return res.status(400).json({
        error: '请把 PAI 控制台的节点/实例表格复制进 text 字段',
        code: 'EMPTY_TEXT',
      });
    }
    // 一次导入同时解两种结构：配额卡片（配额级）和表格（节点/实例级）
    const parsed = parseConsoleText(text);
    const quotas = parseQuotaCards(text);
    if (parsed.nodes.length === 0 && parsed.instances.length === 0 && quotas.length === 0) {
      return res.status(422).json({
        error: '没有解析出任何配额、节点或实例',
        code: 'PARSE_FAILED',
        detail: parsed.warnings.join('；'),
        skippedLines: parsed.skippedLines,
      });
    }
    const state = {
      at: new Date().toISOString(),
      quotas,
      nodes: parsed.nodes,
      instances: parsed.instances,
      warnings: parsed.warnings,
      skippedLines: parsed.skippedLines,
    };
    const persisted = writeImportState(state);
    res.json({
      success: true,
      persisted,
      quotas: quotas.length,
      nodes: parsed.nodes.length,
      instances: parsed.instances.length,
      skippedLines: parsed.skippedLines,
      warnings: parsed.warnings,
      quotaSummary: quotas.map((q) => ({
        name: q.quotaName,
        freeCards: Math.max(0, q.gpuTotal - q.gpuUsed),
        used: q.gpuUsed,
        total: q.gpuTotal,
      })),
      summary: state.nodes.map((n) => ({
        node: n.node,
        gpuType: n.gpuType,
        freeCards: Math.max(0, (n.gpuAvailable ?? n.gpuTotal ?? 0) - (n.gpuUsed ?? 0)),
      })),
    });
  });

  // ── 读最近一次导入（页面刷新后不丢）──
  router.get('/api/cloud/aliyun/state', (req, res) => {
    const state = readImportState();
    if (!state) return res.json({ available: false, reason: '还没有导入过控制台数据' });
    const body = { available: true, ...state };
    res.json(isDemoMode() ? demoJson(body) : body);
  });

  // ── 资源预检：CI 提交前问一句「现在能提吗」──
  router.post('/api/cloud/aliyun/reserve', (req, res) => {
    // Imported tables may be stale or refer to another resource pool. Never use
    // them to issue placement advice that contradicts an active shared reserve.
    try {
      if (!isDemoMode() && readReservePolicy(dataDir, currentScope()).nodeId) {
        return res.status(409).json({ code: 'LIVE_ALLOCATION_REQUIRED', error: '已启用高速通道保留规则，请使用「治理 → 分配计划」按实时节点白名单预检。' });
      }
    } catch (err) { return sendReserveError(res, err); }
    const state = readImportState();
    if (!state) {
      return res.status(409).json({
        error: '还没有集群数据。请先在「云服务」页导入 PAI 控制台的节点/实例表格',
        code: 'NO_CLUSTER_STATE',
      });
    }
    const needCards = Number(req.body?.needCards);
    if (!Number.isFinite(needCards) || needCards <= 0) {
      return res.status(400).json({ error: 'needCards 必须是正数', code: 'INVALID_REQUEST' });
    }
    const task = {
      taskId: String(req.body?.taskId || 'preflight'),
      needCards,
      needCpu: Number(req.body?.needCpu) || 0,
      needMemGiB: Number(req.body?.needMemGiB) || 0,
    };
    const input = buildSolverInput(state);

    // 只有配额卡片（没有节点明细）时：能回答「总余量够不够」，但答不了「哪台节点」
    if (input.nodes.length === 0 && Array.isArray(state.quotas) && state.quotas.length > 0) {
      const totalFree = state.quotas.reduce((s, q) => s + Math.max(0, (q.gpuTotal || 0) - (q.gpuUsed || 0)), 0);
      const ok = totalFree >= task.needCards;
      return res.json({
        ok,
        precision: 'quota-only',
        task,
        dataAge: state.at,
        note: '只导入了配额卡片（配额级聚合）。能判断「总余量够不够」，但答不了「哪台节点能满足」——'
          + '要精确到节点，请再复制一次「资源观测 → 节点」表格。',
        totalFreeCards: totalFree,
        ...(ok ? {} : { shortfall: `总余量只有 ${totalFree} 张，差 ${task.needCards - totalFree} 张` }),
      });
    }

    const [verdict] = solveQueue({ queue: [task], nodes: input.nodes, releasable: input.releasable });

    // 队列位置：用同样形状算一遍现有排队任务，看这个新任务会排第几
    const waiting = Array.isArray(req.body?.waiting) ? req.body.waiting : [];
    const queuePosition = verdict?.canRun ? 0 : waiting.length + 1;

    const payload = {
      ok: Boolean(verdict?.canRun),
      task,
      dataAge: state.at,
      ...(verdict?.canRun
        ? { node: verdict.node, release: verdict.release, releasedCards: verdict.releasedCards, reasons: verdict.reasons }
        : { queuePosition, shortfall: verdict?.shortfall, reasons: verdict?.reasons }),
    };
    res.json(isDemoMode() ? demoJson(payload) : payload);
  });

  // ── 浪费估算：闲置卡数 × 单价 ──
  router.get('/api/cloud/aliyun/waste', (req, res) => {
    const state = readImportState();
    if (!state) return res.status(409).json({ error: '还没有集群数据', code: 'NO_CLUSTER_STATE' });
    const price = Number(req.query.pricePerCardHour) || 0;
    // 没有利用率数据时，只能按「实例占用」粗算（不能凭空断定闲置）
    const occupied = (state.instances || [])
      .filter((i) => Number(i.cards) > 0)
      .map((i) => ({ instanceId: i.instanceId, cards: Number(i.cards), idleMinutes: 0 }));
    res.json({
      note: price > 0
        ? '未接入利用率数据，idleMinutes 全为 0 —— 这里的金额只反映「已分配卡数」，不是浪费额'
        : '未接入利用率数据；请先通过 AK 接入云监控描述指标',
      occupiedCards: occupied.reduce((s, i) => s + i.cards, 0),
      waste: summarizeWaste(occupied, { pricePerCardHour: price }),
    });
  });

  // ── 实例清单 + 闲置保护审计 ──
  router.get('/api/cloud/aliyun/instances', async (req, res) => {
    const acc = findAccount(String(req.query.account || ''));
    if (!acc) return res.status(404).json({ error: '云账号不存在', code: 'NOT_FOUND' });

    const credentials = {
      accessKeyId: acc.accessKeyId,
      accessKeySecret: acc.accessKeySecret,
      securityToken: acc.securityToken,
    };
    const list = await listInstances({ credentials, regionId: acc.regionId, pageSize: 100 });
    if (!list.ok) {
      return res.status(502).json({
        error: `读取实例清单失败：${list.error}`,
        code: list.code || 'CLOUD_LIST_FAILED',
        detail: list.hint || undefined,
      });
    }

    const raw = list.body?.Instances || list.body?.instances || [];
    const instances = raw.map((it) => ({
      instanceId: it.InstanceId || it.instanceId || '',
      status: it.Status || it.status || '',
      gpuType: it.GpuType || it.gpuType || '',
      // 卡数字段在不同版本里叫法不同，两个都试
      gpuCount: it.GpuCount ?? it.gpuCount ?? null,
      cpuCores: it.CpuCount ?? it.cpuCount ?? null,
      memoryGiB: it.Memory ?? it.memory ?? null,
      createTime: it.CreateTime || it.createTime || it.GmtCreateTime || '',
    }));

    // 逐个读闲置保护配置（实例多时是串行，但每个实例一次调用，量可控）
    const audited = [];
    for (const inst of instances.slice(0, 50)) {
      const culler = await getIdleInstanceCuller({ credentials, regionId: acc.regionId, instanceId: inst.instanceId });
      audited.push({ ...inst, culler: culler.ok ? culler.body : null });
    }

    const summary = summarizeProtection(audited);
    res.json({ total: list.body?.TotalCount ?? instances.length, instances: audited, protection: summary });
  });

  return router;
}
