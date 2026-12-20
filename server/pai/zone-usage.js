/**
 * 分区占用解析（v0.4 R2 / R3，Q2 定案）。
 *
 * ## 为什么要「求交」而不是只算本库
 *
 * 本库只知道「我提交过哪些 workload_id」，不知道它们有没有结束。
 * 只按本库累加的话，已结束的任务会被**永久算作占用**，P0 区越用越「满」，
 * 最后把 16 卡保护区锁死 —— 那不是保护，是自锁。
 *
 * 所以：**本库的 workload_id ∩ PAI 实时 workload 列表**，只算仍存在的。
 *
 * ## 为什么按「创建时」而不是「提交申请时」查
 *
 * 同一个依赖放在链路不同位置，故障代价差一个数量级：
 *   · 申请时查 → PAI 抖动会导致**提不了申请**（业务中断）
 *   · 创建时查 → 抖动只导致**这次创建被拒**，用户重试即可
 * 所以本模块只在创建前调用。
 *
 * ## fail-closed
 *
 * 查询失败时**拒绝创建**，而不是放行。理由：常规池与 P0 溢出的准入约束是本地规则，
 * 平台只保证总量 96（含 DSW 8）；不核实占用会超卖 P0 预留或常规池（P0 超 16 卡部分计入常规池）。
 */
import { getDb } from '../db/index.js';
import { P0_ADMITTED_LEVEL, P0_CARDS, NORMAL_POOL_CARDS, deriveZoneUsage } from './admission.js';

/**
 * 本库中「可能已经占用算力」的申请。
 *
 * **不只看 `workload_id` 非空的**：`settleSubmitted` 在「云端成功但没拿到 JobId」时
 * 会把提交转成 `unconfirmed` 而**不写 workload_id** —— 那种任务可能真的在跑，
 * 只按 workload_id 求交的话它完全不可见，P0 区就可能被超卖。
 *
 * 所以候选集 = 有 workload_id 的 ∪ 有活跃提交记录（submitting/unconfirmed）的。
 */
export async function listSubmittedRequests(db = null) {
  const conn = db || getDb();
  return conn.all(
    "SELECT r.id, r.title, r.priority_level, r.workload_id, r.gpu, r.replicas, r.approved_spec "
    + "FROM app_requests r "
    + "WHERE r.status IN ('approved','expired') "
    + "  AND ( (r.workload_id IS NOT NULL AND TRIM(r.workload_id) <> '') "
    + "        OR EXISTS (SELECT 1 FROM app_submissions s WHERE s.request_id = r.id "
    + "                   AND s.state IN ('submitting','unconfirmed')) )",
  );
}

/**
 * 解析两个区的在用卡数。
 *
 * @param {object} opts
 * @param {Function} opts.listWorkloads 返回 PAI 实时 workload 数组（只读）
 * @param {object} [opts.db]            可选，注入数据库句柄（测试用）
 * @returns {Promise<{ok:true, p0InUseCards, p0ActiveCount, normalInUseCards, normalActiveCount}
 *          | {ok:false, error:string}>}
 */
export async function resolveZoneUsage({ listWorkloads, db = null } = {}) {
  if (typeof listWorkloads !== 'function') {
    return { ok: false, error: '缺少 PAI workload 枚举函数' };
  }

  let live;
  try {
    live = await listWorkloads();
  } catch (err) {
    return { ok: false, error: String(err?.message || err).slice(0, 200) };
  }
  if (!Array.isArray(live)) {
    return { ok: false, error: 'PAI workload 枚举返回结构异常' };
  }

  const liveIds = new Set(live.map((w) => String(w?.id || '')).filter(Boolean));
  /**
   * 同时按**显示名**建立索引。
   *
   * 显示名形如 `openlog-<title前40>-<requestId前8>`（见 reconcile.js 的 expectedWorkloadName），
   * 里面带 requestId 前缀 —— 所以「云端有任务、但本地没写回 JobId」的情况
   * （典型：`unconfirmed`）也能反查回本库行，从而得到 priority_level。
   * 不建这个索引的话，这类任务的占用完全不可见。
   */
  const liveNames = new Set(live.map((w) => String(w?.name || '')).filter(Boolean));
  const rows = await listSubmittedRequests(db).catch(() => null);
  if (!rows) return { ok: false, error: '读取本库已提交申请失败' };

  let p0InUseCards = 0; let p0ActiveCount = 0;
  let normalInUseCards = 0; let normalActiveCount = 0;

  const { expectedWorkloadName } = await import('../auth/reconcile.js');

  for (const r of rows) {
    const wid = String(r.workload_id || '').trim();
    const byId = wid && liveIds.has(wid);
    // 没有可用 JobId 时，用显示名回查（覆盖 unconfirmed：云端可能已建但本地没拿到 id）
    const byName = !byId && liveNames.has(expectedWorkloadName({ title: r.title }, r.id));
    if (!byId && !byName) continue;    // 已结束/已消失 → 不计占用
    /**
     * 卡数**取批准快照，不取行上的列值**。
     *
     * 原因：审批人可以用 `override` 改卡数（requests.js:562），而批准时的 UPDATE
     * 只写 `approved_spec`、**不回写 `gpu`/`replicas` 列**（requests.js:694）。
     * 用列值记账的后果是双向的：
     *   · 8 卡改成 16 卡批准 → 只记 8 卡 → P0 区被少算一倍
     *   · 16 卡改成 8 卡批准 → 仍记 16 卡 → 挡住本可放行的申请
     * 前者正好打在 P0 区 16 卡的临界点上：少算 8 卡就足够让第二个 16 卡任务挤进来。
     *
     * `gpu` 用 `??` 而不是 `||`：`gpu: 0`（纯 CPU 任务）是合法值，
     * 用 `||` 会把它错算成行上的旧值。
     */
    const snap = (() => {
      try { return JSON.parse(r.approved_spec || 'null'); } catch { return null; }
    })();
    const replicas = Number(snap?.replicas) || Number(r.replicas) || 1;
    const gpu = snap?.gpu != null ? Number(snap.gpu) : (Number(r.gpu) || 0);
    const cards = replicas * gpu;
    if (String(r.priority_level) === P0_ADMITTED_LEVEL) {
      p0InUseCards += cards; p0ActiveCount += 1;
    } else {
      normalInUseCards += cards; normalActiveCount += 1;
    }
  }

  const derived = deriveZoneUsage({ p0InUseCards, normalInUseCards });
  return {
    ok: true,
    ...derived,
    p0ActiveCount,
    normalActiveCount,
  };
}

/**
 * 把 `checkZoneAdmission` 的 blocker 翻成一句带数字、可直接给人看的话。
 *
 * 验收方指定格式：
 * `P0 区当前在占用 X 卡（N 个仍存在的 workload），加本次 Y 卡将超过 16 卡`
 */
export function formatZoneBlock(blocker, { priorityLevel, requestedCards, usage }) {
  if (!blocker) return '';
  const isP0 = String(priorityLevel) === P0_ADMITTED_LEVEL;
  const hasUsage = usage && Number.isFinite(Number(isP0 ? usage.p0InUseCards : usage.normalInUseCards));
  const staticCap = isP0 ? P0_CARDS + NORMAL_POOL_CARDS : NORMAL_POOL_CARDS;
  const requested0 = Math.max(0, Number(requestedCards) || 0);
  const isStaticBlock = requested0 > staticCap || (isP0 && requested0 > P0_CARDS + NORMAL_POOL_CARDS);
  if (!hasUsage || isStaticBlock) return `${blocker.reason}（规则 ${blocker.rule}）`;
  const u = deriveZoneUsage(usage);
  const requested = Math.max(0, Number(requestedCards) || 0);
  if (isP0) {
    const overflowRequested = Math.max(0, requested - u.p0ReservedRemaining);
    return `P0 预留已用 ${u.p0ReservedUsed}/16 卡（P0 在用 ${u.p0InUseCards} 卡，其中溢出 ${u.p0Overflow} 卡计入常规池）；`
      + `常规池已提交 ${u.normalCommitted}/72 卡（常规 ${u.normalInUseCards} 卡 + P0 溢出 ${u.p0Overflow} 卡），余量 ${u.normalRemaining} 卡；`
      + `本次 ${requested} 卡需 P0 预留 ${requested - overflowRequested} 卡 + 常规池 ${overflowRequested} 卡，超过可用上限（规则 ${blocker.rule}）`;
  }
  return `常规池已提交 ${u.normalCommitted}/72 卡（常规 ${u.normalInUseCards} 卡 + P0 溢出 ${u.p0Overflow} 卡），余量 ${u.normalRemaining} 卡；`
    + `加本次 ${requested} 卡将超过容量 ${NORMAL_POOL_CARDS} 卡（P1/P2 不借用 P0 预留 ${u.p0ReservedRemaining} 卡，规则 ${blocker.rule}）`;
}

/** fail-closed 时的统一文案：要能让人一眼看出是依赖问题、不是配额问题。 */
export function formatZoneUnverified(priorityLevel, error) {
  const isP0 = String(priorityLevel) === P0_ADMITTED_LEVEL;
  const zoneName = isP0 ? 'P0 区' : '常规池';
  return `无法核实${zoneName}占用（查询失败），已拒绝创建。`
    + `这不代表配额不足，而是 PAI 状态查询异常：${error}`;
}
