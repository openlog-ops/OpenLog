/**
 * DSW 结构核对（规则 v0.4 R1 / R4）。
 *
 * ## 管什么
 *
 * 「DSW 只许一个 8 卡实例」—— 但 OpenLog **没有 DSW 创建入口**，
 * 所以本条不可能靠拦截落地，只能在巡检里**核对与告警**。
 *
 * ## 三条核对
 *
 *   1. 实例数应为 1
 *   2. 卡数合计应为 8
 *   3. 是否出现新建实例（相对上一次核对见过的 id 集合）
 *
 * ## 两条硬约束（管理员 2026-12-12 / v0.4 派单）
 *
 * - **永不调用 stopInstance / deleteInstance**：越界只报告，处置权在管理员。
 * - **按状态去重**：偏离状态**变化时立即报**；状态未变则**每天最多一条**。
 *   理由与 doc-lint 误报同源 —— 每 10 分钟一条会训练人忽略这个通道，
 *   到那时候真告警也看不见了。
 *
 * ## 数据来源：**不用 `listInstances`**
 *
 * `pai/dsw.js` 的注释里记着这个坑：`ListInstances` 对 workspace 200001
 * 返回 `{"Instances": [], "TotalCount": 0}`，而统计里确实有实例 —— 两者矛盾。
 * 实测（2026-12-14）同样返回 0 条。
 *
 * 所以取数走**配额工作负载枚举**（`listQuotaWorkloads`），按 `dsw-` 前缀过滤、
 * 累加 `gpuCards`。实测得到 10 条 / 12 卡，与派单里的现状数字一致。
 */

/** 逻辑上期望的 DSW 结构（唯一来源见 pai/admission.js）。 */
import { DSW_CARDS } from './admission.js';

export const DSW_EXPECTED_INSTANCES = 1;

/**
 * 从配额工作负载里挑出 DSW 实例。
 *
 * 判定用**前缀**而不是「type 字段」：`type` 在 ListQuotaWorkloads 里是 workload 类型
 * （如 `dlc`/`dsw`），但历史上出现过缺失；id/name 的 `dsw-` 前缀更稳定。
 */
export function pickDswInstances(workloads = []) {
  return (Array.isArray(workloads) ? workloads : []).filter((w) => {
    const id = String(w?.id || '');
    const name = String(w?.name || '');
    return /^dsw[-_]/i.test(id) || /^dsw[-_]/i.test(name);
  });
}

/** 汇总 DSW 结构：实例数、卡数合计、id 列表。 */
export function summarizeDsw(workloads = []) {
  const list = pickDswInstances(workloads);
  const cards = list.reduce((sum, w) => sum + (Number(w?.gpuCards) || 0), 0);
  return {
    count: list.length,
    cards,
    ids: list.map((w) => String(w.id || '')),
  };
}

/**
 * 判定是否偏离期望。
 *
 * @returns {{ deviated: boolean, reasons: string[], newInstances: string[] }}
 */
export function evaluateDsw(summary, { knownIds = null } = {}) {
  const reasons = [];
  if (summary.count > DSW_EXPECTED_INSTANCES) {
    reasons.push(`实例数 ${summary.count}，期望 ${DSW_EXPECTED_INSTANCES}`);
  }
  if (summary.cards > DSW_CARDS) {
    reasons.push(`卡数合计 ${summary.cards}，期望 ${DSW_CARDS}`);
  }
  // 新建实例：与「上一次核对见过的 id」比较（首次核对不算新建）
  const newInstances = knownIds
    ? summary.ids.filter((id) => !knownIds.has(id))
    : [];
  if (newInstances.length) {
    reasons.push(`出现新建实例 ${newInstances.length} 个：${newInstances.join(', ')}`);
  }
  return { deviated: reasons.length > 0, reasons, newInstances };
}

/** 告警正文：必须带「当前 / 期望」，否则读的人不知道差多少。 */
export function formatDswAlert(summary, reasons) {
  return [
    '【DSW 结构偏离】规则 v0.4 · R1',
    `当前 ${summary.count} 实例 / ${summary.cards} 卡，期望 ${DSW_EXPECTED_INSTANCES} 实例 / ${DSW_CARDS} 卡`,
    ...reasons.map((r) => `· ${r}`),
    '',
    '这是真实偏离，不是误报。OpenLog 不会自动处置（硬约束）：',
    '收敛需管理员决定 —— 停实例或改端口/配额规划。',
  ].join('\n');
}

/**
 * 创建 DSW 核对 watcher。
 *
 * 依赖全部注入，所以可以在没有网络的情况下测「去重」与「不自动处置」两类行为。
 *
 * @param {object} opts
 * @param {boolean} [opts.enabled]        默认 false（与僵尸巡检一致：需显式打开）
 * @param {number}  [opts.intervalMs]     轮询间隔
 * @param {Function} opts.getWorkloads    返回配额工作负载数组（只读）
 * @param {Function} [opts.notify]        (text) => Promise，默认不发送
 * @param {object}  [opts.logger]
 * @param {Function} [opts.now]           注入时钟，便于测「每天一条」
 * @param {number}  [opts.dedupeMs]       状态未变时的最小告警间隔，默认 24h
 */
export function createDswGuard({
  enabled = false,
  intervalMs = 10 * 60 * 1000,
  getWorkloads,
  notify = async () => ({ ok: true }),
  logger = console,
  now = () => Date.now(),
  dedupeMs = 24 * 60 * 60 * 1000,
} = {}) {
  let timer = null;
  /** 上一次核对见过的 id（用于识别「新建」） */
  let knownIds = null;
  /** 上一次告警时的「偏离签名」与时间 */
  let lastSignature = null;
  let lastAlertAt = 0;

  /**
   * 跑一次核对。**永远是只读 + 最多发一条消息**，没有任何处置动作。
   */
  async function tick() {
    const workloads = await getWorkloads().catch((err) => {
      logger.warn?.(`[DSW 核对] 取数失败，本轮跳过: ${String(err?.message || err)}`);
      return null;
    });
    if (workloads === null) return { skipped: true };

    const summary = summarizeDsw(workloads);
    const verdict = evaluateDsw(summary, { knownIds });
    // 首次核对只建立基线，不算「新建」
    if (knownIds === null) knownIds = new Set(summary.ids);
    else for (const id of summary.ids) knownIds.add(id);

    if (!verdict.deviated) {
      // 回到正常：清空签名，下次偏离会立即报
      lastSignature = null;
      return { ok: true, summary, deviated: false };
    }

    /**
     * 去重签名：**必须纳入偏离程度，否则会吞掉「恶化」。**
     *
     * 原来我把 reason 里的数字全替换成 `#`，只保留「偏离的种类」：
     *   实例数 10 → 15 都归一成「实例数 #，期望 #」→ 签名不变 → 被判「状态未变」
     *   → 当天的告警被抑制，最坏要等 24 小时。
     * 也就是说：**新增实例会立刻报，但「同一个实例被改成更多卡」不会。**
     * 这不是实现错误，是签名定义与告警目的不一致 —— 我们关心的是「偏离了多少」。
     *
     * 现在的签名含三样：
     *   · `c:` 实例数（超限时给实际值，否则 ok）
     *   · `k:` 卡数合计（同上）
     *   · `new:` 本轮新出现的实例数
     * **不含原始 id**：单纯 id 变化（实例重建）不该被当成「偏离恶化」，
     * 但重建会体现在 `new:` 上，仍会立刻报。
     */
    const signature = [
      summary.count > DSW_EXPECTED_INSTANCES ? `c:${summary.count}` : 'c:ok',
      summary.cards > DSW_CARDS ? `k:${summary.cards}` : 'k:ok',
      `new:${verdict.newInstances.length}`,
    ].join('|');
    const changed = signature !== lastSignature;
    const elapsed = now() - lastAlertAt;
    if (!changed && elapsed < dedupeMs) {
      return { ok: true, summary, deviated: true, notified: false, suppressed: true };
    }

    const text = formatDswAlert(summary, verdict.reasons);
    let sent = false;
    try {
      const r = await notify(text);
      sent = r?.ok !== false;
    } catch (err) {
      logger.warn?.(`[DSW 核对] 告警发送失败: ${String(err?.message || err)}`);
    }
    lastSignature = signature;
    lastAlertAt = now();

    logger.warn?.(`[DSW 核对] ${summary.count} 实例 / ${summary.cards} 卡（期望 1 / ${DSW_CARDS}）`
      + `${changed ? '状态变化，已告警' : '状态未变，按每日一条告警'}`);
    return { ok: true, summary, deviated: true, notified: sent, suppressed: false };
  }

  function start() {
    if (!enabled) {
      logger.log?.('[DSW 核对] 未启用（OPENLOG_PAI_DSW_GUARD!=1），不做任何核对');
      return { started: false };
    }
    if (timer) return { started: false, reason: 'already-running' };
    timer = setInterval(() => { void tick(); }, intervalMs);
    if (typeof timer?.unref === 'function') timer.unref();
    logger.log?.(`[DSW 核对] 已启动，间隔 ${Math.round(intervalMs / 60000)} 分钟；`
      + `只告警不处置，状态未变时每天最多一条`);
    return { started: true };
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  return { tick, start, stop, isRunning: () => Boolean(timer) };
}
