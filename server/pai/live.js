/**
 * 实时采集层：把云监控拿到的数据整理成页面要的形状。
 *
 * 与 `state`（粘贴导入）的区别：
 *   · state  → 刷新的那一刻人类看到的那一屏，字段是控制台表格的投影
 *   · live   → 云监控的时序数据，能算出「这一小时有多少张卡一次都没算」
 *
 * 为什么带缓存：云监控最细粒度是 60 秒，而我们一屏要发 8 次请求
 * （配额 ×2 + 节点 ×1 + 逐节点单卡 ×6）。不加缓存的话，页面每刷新一次就打 8 个请求，
 * 很容易撞上「一个账号 50 次/秒」的限流。缓存 60 秒与数据粒度对齐。
 *
 * 凭证来源优先级：
 *   1. 显式传入（设置页里配的云账号）
 *   2. 环境变量 ALIBABA_CLOUD_ACCESS_KEY_ID / _SECRET（适合试跑/容器注入）
 * 两者都没有时直接抛错，让上层给出「未配置凭证」而不是空数据。
 */

import { computeFreshness } from './cms.js';
import { collectQuotaSnapshot } from './cms.js';
import { listNodes, listNodePods } from './quota.js';

const CACHE_TTL_MS = 60_000;

/** 进程内缓存：key = quotaId|regionId */
const cache = new Map();

/** 从环境变量读凭证；没配返回 null */
export function credentialsFromEnv() {
  const accessKeyId = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID || '';
  const accessKeySecret = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET || '';
  const securityToken = process.env.ALIBABA_CLOUD_SECURITY_TOKEN || undefined;
  if (!accessKeyId || !accessKeySecret) return null;
  return { accessKeyId, accessKeySecret, securityToken };
}

/** 打码显示凭证来源，便于页面上核对「用的是哪把 Key」 */
export function describeCredentials(cred) {
  if (!cred) return null;
  return {
    accessKeyIdMasked: `${String(cred.accessKeyId).slice(0, 8)}***`,
    isSts: Boolean(cred.securityToken),
  };
}

/**
 * 给云监控节点补「总卡 / 已申请 / 未申请」容量信息（只读；PAI ListNodes join）。
 * - 总卡 totalCards = PAI allocatableGpu（缺失回退 totalGpu）；allocatableCards = allocatableGpu（可 null）
 * - 已申请 allocatedCards = 云监控 allocatedCards（不是利用率，也不是空闲卡；不使用 PAI allocatedGpu，实测不可靠）
 * - 未申请 remainingCards = totalCards - allocatedCards（两值都有效时；可负 → UI 显示数据不一致）
 * - PAI 节点未匹配/ListNodes 失败 → 容量字段 null（UI 显示 —（待核实），不猜），不影响 live 其它数据
 */
export function attachNodeCapacity(nodes, paiNodes, at = null, podCardsById = null) {
  const byId = new Map((Array.isArray(paiNodes) ? paiNodes : [])
    .filter((n) => n && n.nodeId)
    .map((n) => [String(n.nodeId), n]));
  const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null));
  const roundCards = (v) => (v == null ? null : Math.round(v * 10) / 10);
  const cmsNodes = Array.isArray(nodes) ? nodes : [];

  // Start with the CloudMonitor rows, then append PAI nodes that have no
  // recent CMS samples. A Cordoned/empty node can legitimately have no
  // series; it must not disappear from the node table.
  const out = cmsNodes.map((n) => {
    const p = byId.get(String(n.nodeId));
    const allocatable = p ? numOrNull(p.allocatableGpu) : null;
    const totalCards = p ? (allocatable ?? numOrNull(p.totalGpu)) : null;
    const cmsAllocated = numOrNull(n.allocatedCards);
    // Current allocation: sum of pods from ListNodePods (integer). If an
    // individual pod query failed, retain the CMS value for continuity and
    // label its source; never subtract raw floats in the UI.
    const podAllocated = podCardsById && podCardsById.has(String(n.nodeId)) ? numOrNull(podCardsById.get(String(n.nodeId))) : null;
    const paiAllocated = p ? numOrNull(p.allocatedGpu) : null;
    const allocated = roundCards(podAllocated ?? cmsAllocated ?? paiAllocated);
    const allocatedCardsSource = podAllocated != null ? 'pai-list-node-pods' : (cmsAllocated != null ? 'cms-window-average' : (paiAllocated != null ? 'pai-list-nodes' : null));
    return {
      ...n,
      totalCards,
      allocatableCards: allocatable,
      allocatedCards: allocated,
      remainingCards: totalCards != null && allocated != null ? roundCards(totalCards - allocated) : null,
      capacitySource: p ? 'pai-list-nodes' : null,
      nodeType: p?.nodeType ?? null,
      gpuType: p?.gpuType ?? null,
      capacityAt: p ? at : null,
      status: p?.status ?? null,
      podNum: p?.podNum ?? null,
      workloadNum: p?.workloadNum ?? null,
      allocatedCardsSource,
    };
  });

  const seen = new Set(out.map((n) => String(n.nodeId)));
  for (const [id, p] of byId.entries()) {
    if (seen.has(id)) continue;
    const totalCards = numOrNull(p.allocatableGpu) ?? numOrNull(p.totalGpu);
    // No CMS series means no allocatedCards metric. Use PAI's current
    // allocatedGpu as the explicit fallback; utilization stays null.
    const podAllocated = podCardsById && podCardsById.has(id) ? numOrNull(podCardsById.get(id)) : null;
    const allocated = roundCards(podAllocated ?? numOrNull(p.allocatedGpu));
    out.push({
      nodeId: id,
      allocatedCards: allocated,
      sampledCards: 0,
      zeroUtilCards: 0,
      avgUtilization: null,
      totalCards,
      allocatableCards: numOrNull(p.allocatableGpu),
      remainingCards: totalCards != null && allocated != null ? roundCards(totalCards - allocated) : null,
      capacitySource: 'pai-list-nodes',
      nodeType: p.nodeType ?? null,
      gpuType: p.gpuType ?? null,
      capacityAt: at,
      status: p.status ?? null,
      podNum: p.podNum ?? null,
      workloadNum: p.workloadNum ?? null,
      allocatedCardsSource: podAllocated != null ? 'pai-list-node-pods' : 'pai-list-nodes',
    });
  }
  return out;
}

/**
 * 取一次快照（带缓存）。
 *
 * @param {object} opts
 * @param {string} opts.quotaId
 * @param {string} opts.regionId
 * @param {object} [opts.credentials] 不给则用环境变量
 * @param {number} [opts.windowMinutes] 回看窗口，默认 60
 * @param {number} [opts.period] 粒度秒数，默认 300（云监控最细 60）
 * @param {boolean} [opts.force] 跳过缓存
 */
export async function getLiveSnapshot({
  quotaId, regionId, credentials, windowMinutes = 60, period = 300, force = false,
}) {
  const cred = credentials || credentialsFromEnv();
  if (!cred) {
    return { ok: false, code: 'NO_CREDENTIALS', error: '没有可用的云凭证（设置页未配置，环境变量也没有）' };
  }
  if (!quotaId) return { ok: false, code: 'NO_QUOTA_ID', error: '缺少 quotaId' };
  if (!regionId) return { ok: false, code: 'NO_REGION', error: '缺少 regionId' };

  const key = `${quotaId}|${regionId}|${period}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (!force && hit && now - hit.at < CACHE_TTL_MS) {
    return { ...hit.value, cached: true, cachedAgeMs: now - hit.at };
  }

  const endTime = new Date(now);
  const startTime = new Date(now - windowMinutes * 60_000);

  const snap = await collectQuotaSnapshot({
    quotaId, regionId, credentials: cred, startTime, endTime, period,
  });

  // 采集失败时不要把「空数据」写进缓存 —— 否则接下来一分钟都返回同一个失败
  if (snap.errors?.length && snap.summary?.sampledCards === 0) {
    return {
      ok: false,
      code: 'COLLECT_FAILED',
      error: snap.errors.join('；'),
      quotaId, regionId, window: snap.window, errors: snap.errors,
    };
  }

  // PAI ListNodes：拿每节点总卡（allocatableGpu/fallback totalGpu），与云监控按 nodeId join。
  // 失败只降级容量字段为 null，不影响 live 其它数据（不拖垮整块）。
  let paiNodes = null;
  let nodeCapacityAt = null;
  try {
    const nr = await listNodes({ credentials: cred, regionId, quotaId, pageSize: 100, timeoutMs: 10_000 });
    if (nr && nr.ok && Array.isArray(nr.nodes)) {
      paiNodes = nr.nodes;
      nodeCapacityAt = new Date(now).toISOString();
    }
  } catch { /* 降级：容量字段 null */ }

  // Exact current allocation per node: ListNodePods GPU sum. This avoids
  // showing the CloudMonitor window average (e.g. 14.4) as a current integer
  // card count. A failed per-node call simply falls back to CMS below.
  let podCardsById = null;
  if (paiNodes?.length) {
    podCardsById = new Map();
    const results = await Promise.allSettled(paiNodes.map(async (p) => {
      if (!p?.nodeId || !p?.resourceGroupId) return null;
      const pr = await listNodePods({ credentials: cred, regionId, nodeId: p.nodeId, resourceGroupId: p.resourceGroupId, pageSize: 100, pageNumber: 1, timeoutMs: 10_000 });
      if (!pr?.ok) return null;
      const cards = (pr.pods || []).reduce((sum, pod) => sum + (Number(pod.gpuCards) || 0), 0);
      return [String(p.nodeId), cards];
    }));
    for (const r of results) if (r.status === 'fulfilled' && r.value) podCardsById.set(r.value[0], r.value[1]);
  }

  const liveNodes = attachNodeCapacity(snap.nodes.map((n) => {
    const cards = snap.cards.filter((c) => c.nodeId === n.nodeId);
    const zero = cards.filter((c) => c.utilization <= 0).length;
    return {
      ...n,
      sampledCards: cards.length,
      zeroUtilCards: zero,
      // 节点内利用率均值：只看有采样的卡，避免「无数据」被当 0
      avgUtilization: cards.length
        ? Math.round((cards.reduce((s, c) => s + c.utilization, 0) / cards.length) * 10) / 10
        : null,
    };
  }), paiNodes, nodeCapacityAt, podCardsById);

  const value = {
    ok: true,
    source: 'cms',
    credential: describeCredentials(cred),
    quotaId, regionId,
    window: snap.window,
    allocatedCards: snap.allocatedCards,
    totalCards: snap.totalCards,
    utilizationPercent: snap.utilizationPercent,
    summary: { ...snap.summary, nodeCount: liveNodes.length },
    nodes: liveNodes,
    nodeCapacityAt,
    cards: snap.cards,
    /**
     * 新鲜度自检（与归因页同一套口径）。
     *
     * live 也展示利用率 —— 没有这个字段的话，同样的时区问题/采集停摆
     * 会让页面静默展示旧数，而数字本身自洽，看不出异常。
     */
    ...computeFreshness({
      latestSampleTs: snap.sampledAt ? Date.parse(snap.sampledAt) : 0,
      endTimeMs: Date.parse(snap.window?.endTime || '') || Date.now(),
      periodMs: (Number(snap.window?.period) || 300) * 1000,
    }),
    waste: {
      // 「分配了但一次都没算」的卡数，这是最硬的一个浪费指标
      zeroUtilCards: snap.summary?.zeroUtilCards ?? 0,
      // 按利用率线性折算的「等效空转卡数」：91 张卡跑在 55% → 约 40 张等效闲置
      effectiveIdleCards: snap.allocatedCards != null && snap.utilizationPercent != null
        ? Math.round(snap.allocatedCards * (1 - snap.utilizationPercent / 100) * 10) / 10
        : null,
    },
    errors: snap.errors,
  };

  cache.set(key, { at: now, value });
  return { ...value, cached: false };
}

/** 清缓存（测试与手动刷新用） */
export function clearLiveCache() { cache.clear(); }
