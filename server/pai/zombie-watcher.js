/**
 * 僵尸任务巡检器（P1-1 的运行时外壳）。
 *
 * 纯判定在 `zombie.js`（可单测）；这里只负责：
 *   读任务 → 取日志 → 解析进度 → 调判定 → 按动作通知/停止 → 保留状态
 *
 * 三条安全约束，全部来自派单的硬约束：
 *
 * 1. **默认关闭**（`enabled` 必须显式为 true）。
 *    这是会真正停任务的处置，不能因为一次部署就悄悄生效。
 *
 * 2. **只处理 DLC**。派单第八节：开发机（DSW）不纳入任何处置策略。
 *    DSW 在 ListJobs 里根本不会出现，但这里再显式判一次任务类型。
 *
 * 3. **停止前再复查一次进度**。
 *    从采样到执行之间隔了几秒到几分钟，期间任务可能刚好恢复。
 *    多读一次日志的代价很小，停错一次训练的代价很大。
 */
import { listJobs, getJob, getJobPagedLogs, stopJob } from './dlc.js';
import { listQuotaWorkloads } from './quota.js';
import { detectZombies, parseProgress, buildZombieMessage, STALL_THRESHOLD_MS, GRACE_PERIOD_MS } from './zombie.js';
import { sendFeishu } from './notify.js';

/**
 * 取一个任务的进度。
 *
 * 只读**最后一页**：日志可能几十万行，全量拉取既慢又没必要 ——
 * 进度是「最新状态」，最后一页足够。但要注意分页是快照，
 * 所以解析函数必须能处理重复内容（见 zombie.js 的注释）。
 */
async function readProgress(scope, jobId, workspaceId) {
  try {
    const r = await getJobPagedLogs({
      ...scope,
      jobId,
      workspaceId,
      pageNumber: 1,
      pageSize: 200,
    });
    if (!r?.ok) return null;
    const body = r.body || {};
    const contents = body.Contents ?? body.Content ?? body.Logs ?? [];
    const text = Array.isArray(contents)
      ? contents.map((c) => (typeof c === 'string' ? c : (c?.Content ?? c?.content ?? ''))).join('\n')
      : String(contents || '');
    return parseProgress(text);
  } catch {
    return null;
  }
}

/**
 * 启动阶段的告警阈值（派单 2026-12-12 批准）。
 *
 * 背景：镜像不可用时任务会停在 `EnvPreparing` 十几分钟不前进，而僵尸检测靠
 * 训练日志进度，这个阶段根本没有日志 → 走「抽不到进度跳过」的保守分支 → 抓不到。
 *
 * **硬约束（管理员 2026-12-12）**：这条只告警，**永不调用 stopJob**。
 * 阈值 20 分钟（正常 EnvPreparing 约 1–3 分钟）。
 */
export const STARTUP_WARN_MS = Number(process.env.OPENLOG_PAI_STARTUP_WARN_MINUTES || 20) * 60_000;

/**
 * 巡检取数的并发度（P2.2 第 2 项）。
 *
 * 为什么要并发：一轮巡检要对每个候选任务调一次 `GetJob` 核实状态。
 * 串行时 18 个任务 ≈ 18 × 单次耗时；任务涨到几百就会把一轮拖到超过巡检间隔，
 * 结果是「轮次重叠 / 永远跑不完」。
 *
 * 为什么是 6 而不是更高：PAI 的 API 有 QPS 限制，撞限会返回 429/Throttling，
 * 反而更慢。6 是经验值 —— 单轮 18 个任务约 3 批。
 */
export const GETJOB_CONCURRENCY = Number(process.env.OPENLOG_PAI_GETJOB_CONCURRENCY || 6);

/** 单个 GetJob 的退避：失败一次后等这么久再试一次 */
export const GETJOB_RETRY_DELAY_MS = Number(process.env.OPENLOG_PAI_GETJOB_RETRY_DELAY_MS || 250);

/** 处于这些状态的任务属于「启动中」 */
const STARTUP_STATES = new Set(['Creating', 'EnvPreparing']);

/**
 * 限并发映射。
 *
 * 语义保证：
 *   · 任一项抛错**不影响其它项**（该项结果为 undefined，由调用方跳过）
 *   · 输出顺序与输入顺序一致
 *   · 并发数不超过 limit
 *
 * @param {Array} items
 * @param {number} limit
 * @param {(item:any, index:number)=>Promise<any>} fn
 */
export async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const results = new Array(list.length);
  const width = Math.max(1, Math.min(Number(limit) || 1, list.length));
  let cursor = 0;
  const workers = Array.from({ length: width }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= list.length) return;
      try {
        results[i] = await fn(list[i], i);
      } catch {
        results[i] = undefined;   // 单项失败不传播
      }
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * 带一次退避重试的 GetJob。
 *
 * 为什么要重试：巡检是后台循环，偶发网络抖动会让任务被误判成「查不到」，
 * 而查不到 = 跳过判定 = 漏检。一次短退避重试能吃掉大部分抖动。
 */
async function getJobWithRetry(scope, jobId, { delayMs = GETJOB_RETRY_DELAY_MS } = {}) {
  const first = await getJob({ ...scope, jobId }).catch(() => null);
  if (first?.ok) return first;
  if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  return getJob({ ...scope, jobId }).catch(() => null);
}

export function createZombieWatcher({
  enabled = false,
  /**
   * 'notify'（默认）| 'full'
   *
   * notify：只发飞书，**永不调用 stopJob**。用于上线初期跑 3–5 天看识别率。
   * full  ：提醒 → 等 2h → 仍停滞则停。
   *
   * 默认 notify 而不是 full：识别率的错判代价是「停掉一次跑了几天的训练」，
   * 而误判在日志格式各异的真实集群上很容易发生（P1 阶段就抓到过
   * 「8/16 gpus 被当成进度」这种会把正常任务判成僵尸的 bug）。
   */
  mode = 'notify',
  state = new Map(),
  intervalMs = 10 * 60_000,
  getContext = () => null,
  logger = console,
  now = () => Date.now(),
} = {}) {
  const fullMode = mode === 'full';
  let timer = null;
  let running = false;

  async function tick() {
    if (running) return { skipped: 'busy' };
    running = true;
    try {
      const ctx = getContext();
      if (!ctx || !ctx.credentials) return { skipped: 'no-credentials' };
      const scope = {
        credentials: ctx.credentials,
        regionId: ctx.regionId,
        quotaId: ctx.quotaId,
        workspaceId: ctx.workspaceId,
        timeoutMs: 15000,
      };

      /**
       * 取数方式（本轮修正，很重要）：
       *
       * **不能用 `ListJobs` 枚举任务** —— 实测它只返回 2 条，而同一配额下
       * `ListQuotaWorkloads` 有 18 个工作负载。用 ListJobs 做枚举，
       * 僵尸检测等于什么都没看到。
       *
       * **也不能信 `ListQuotaWorkloads` 的 status** —— 它有滞后：
       * 实测 `dlc1d38gzv8p4cnm` 在列表里曾标 Running，但 `GetJob` 返回
       * Stopped + GmtFinishTime=2026-12-10T15:08:49Z（早就在前一天结束了）。
       *
       * 所以取数是两段式：
       *   ① 用 listQuotaWorkloads **枚举**（覆盖面全）
       *   ② 用 GetJob **核实状态**（状态可信）
       * 列表里的 status 只用来决定「要不要去问 GetJob」，不用来下结论。
       */
      const quota = await listQuotaWorkloads({
        credentials: ctx.credentials, regionId: ctx.regionId,
        quotaId: ctx.quotaId, workspaceId: ctx.workspaceId,
        pageSize: 100, timeoutMs: 15000,
      });
      const workloads = Array.isArray(quota?.workloads) ? quota.workloads : [];
      if (!quota?.ok) return { skipped: 'quota-list-failed' };

      // 只看 DLC 训练（派单：DSW 不纳入任何处置）。dsw-* 用 DLC 接口查会 403，本来就该排除。
      const candidates = workloads
        .filter((w) => String(w.id || '') && !/^dsw-/i.test(String(w.id)))
        .filter((w) => !/DSW/i.test(String(w.type || '')));

      /**
       * 并发核实真实状态（P2.2 第 2 项）。
       *
       * 串行时一轮 18 个任务要 18 次串行往返；任务涨到几百就拖垮一轮。
       * 改并发后顺序不变、单项失败不影响其它（mapLimit 保证）。
       */
      const verified = await mapLimit(candidates, GETJOB_CONCURRENCY, async (w) => {
        const detail = await getJobWithRetry(scope, String(w.id));
        return detail?.ok ? { ...w, _detail: detail.body } : null;
      });
      const running = verified.filter((w) => w && String(w._detail?.Status || '') === 'Running');

      // 逐个读进度：串行 + 小幅并发会让这段代码更难读，任务数是几十级，串行可接受
      const observed = [];
      for (const j of running) {
        const jobId = String(j.id || '');
        if (!jobId) continue;
        const progress = await readProgress(scope, jobId, j._detail?.WorkspaceId || ctx.workspaceId);
        /**
         * 识别率日志（派单任务 D）。
         *
         * 每条一行 JSON，便于之后用 jq/grep 统计「多少次读到了进度、来源是哪种」。
         * 没有这份数据就没法回答「僵尸检测在这个集群上到底准不准」，
         * 也就没法决定要不要从 notify 切到 full。
         */
        logger.log?.(`[僵尸巡检][progress] ${JSON.stringify({
          jobId,
          parsed: progress !== null,
          source: progress?.source ?? null,
          step: progress?.step ?? null,
          epoch: progress?.epoch ?? null,
        })}`);
        observed.push({
          jobId,
          name: j._detail?.DisplayName || j.name || jobId,
          owner: j._detail?.UserId || j.user || '',
          cards: Number(j._detail?.JobSpecs?.[0]?.ResourceConfig?.GPU ?? 0) || undefined,
          status: 'Running',
          progress,
        });
      }

      /**
       * 启动阶段超时检测（只告警，绝不停止）。
       *
       * 与僵尸检测完全独立：
       *   · 判据不同：这个是「状态停留时长」，僵尸是「训练进度是否前进」
       *   · 处置不同：这个**永不 stopJob**，僵尸在 full 模式下会停
       * 状态用独立前缀 `startup:` 存，避免与僵尸状态互相污染。
       */
      const startupAlerts = [];
      /**
       * 启动阶段检测复用上面 `verified` 的 GetJob 结果 ——
       * 同一轮里对同一个任务查两次是浪费，而且第二次可能拿到不同状态，
       * 导致「僵尸判定」与「启动超时」看到不一致的事实。
       */
      for (const w of verified) {
        if (!w) continue;
        const jobId = String(w.id);
        const detail = { ok: true, body: w._detail };
        const status = String(detail.body?.Status || '');
        const key = `startup:${jobId}`;
        if (!STARTUP_STATES.has(status)) {
          // 已经离开启动阶段，清掉计时
          state.delete(key);
          continue;
        }
        const prev = state.get(key);
        const enteredAt = prev?.enteredAt ?? now();
        if (!prev) state.set(key, { enteredAt, notified: false });
        const stuckMs = now() - enteredAt;
        if (stuckMs >= STARTUP_WARN_MS && !prev?.notified) {
          startupAlerts.push({
            jobId,
            name: detail.body?.DisplayName || w.name || jobId,
            status,
            minutes: Math.round(stuckMs / 60000),
          });
          state.set(key, { enteredAt, notified: true });
          // 只告警一次；恢复后重新计时（离开启动阶段会删键）
        }
      }

      for (const a of startupAlerts) {
        const message = {
          title: `任务启动超时：${a.name}`,
          markdown: [
            `**任务**：${a.name}（\`${a.jobId}\`）`,
            `**当前状态**：${a.status}`,
            `**停留时长**：${a.minutes} 分钟（阈值 ${STARTUP_WARN_MS / 60000} 分钟）`,
            '',
            '常见原因：镜像拉取失败、镜像不存在、节点资源不足。',
            '**本告警只提示，不会自动停止任务。** 请人工确认。',
          ].join('\n'),
          level: 'warning',
        };
        if (ctx.webhook) {
          await sendFeishu(ctx.webhook, message).catch(() => null);
        }
        logger.warn?.(`[僵尸巡检][启动超时] ${a.jobId} 停在 ${a.status} ${a.minutes} 分钟（仅告警，不停止）`);
      }

      const { actions, nextState, notes } = detectZombies(observed, state, { now: now() });
      // 状态写回调用方持有的 Map（跨轮次保留）
      state.clear();
      for (const [k, v] of nextState) state.set(k, v);

      for (const note of notes) logger.log?.(`[僵尸巡检] ${note}`);

      const results = [];
      for (const action of actions) {
        // 停止前复查：这几秒内可能刚好恢复
        if (action.kind === 'stop') {
          const recheck = await readProgress(scope, action.jobId, ctx.workspaceId);
          const before = state.get(action.jobId)?.fingerprint;
          const after = recheck ? `${recheck.step ?? '-'}|${recheck.epoch ?? '-'}` : null;
          if (before && after && before !== after) {
            logger.log?.(`[僵尸巡检] ${action.jobId} 在停止前已恢复进度，取消停止`);
            state.set(action.jobId, { ...state.get(action.jobId), notifiedAt: undefined, changedAt: now() });
            results.push({ ...action, kind: 'recovered' });
            continue;
          }
        }

        const message = buildZombieMessage(action);
        let notifyResult = { ok: false, code: 'NO_WEBHOOK' };
        if (ctx.webhook) {
          notifyResult = await sendFeishu(ctx.webhook, {
            title: message.title, markdown: message.markdown, level: message.level,
          }).catch((err) => ({ ok: false, code: 'SEND_FAILED', error: String(err?.message || err) }));
        } else {
          logger.warn?.(`[僵尸巡检] 未配置 webhook，仅记录：${message.title}`);
        }

        if (action.kind === 'stop') {
          /**
           * notify 模式下**绝不调用 stopJob**。
           *
           * 这是任务 D 的核心安全约束：上线初期只观察不处置。
           * 把动作降级成一条「本应停止」的记录，而不是静默丢弃 ——
           * 运维要看得到「如果开 full，它会停这几个」。
           */
          if (!fullMode) {
            results.push({ ...action, kind: 'would-stop', notified: notifyResult.ok, stopped: false, mode });
            logger.warn?.(`[僵尸巡检] notify 模式：${action.jobId} 本应停止（停滞 ${action.stalledMinutes} 分钟），未执行`);
            continue;
          }
          const stopped = await stopJob({ ...scope, jobId: action.jobId })
            .catch((err) => ({ ok: false, error: String(err?.message || err) }));
          results.push({ ...action, notified: notifyResult.ok, stopped: stopped?.ok === true, stopError: stopped?.ok ? undefined : stopped?.error });
          logger.warn?.(`[僵尸巡检] 已停止 ${action.jobId}（停滞 ${action.stalledMinutes} 分钟）`);
        } else {
          results.push({ ...action, notified: notifyResult.ok });
        }
      }

      return { checked: observed.length, actions: results };
    } catch (err) {
      logger.warn?.('[僵尸巡检] 本轮失败：', err?.message || err);
      return { error: String(err?.message || err) };
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start() {
      if (!enabled) {
        logger.log?.('[僵尸巡检] 未启用（OPENLOG_PAI_ZOMBIE!=1），不会停止任何任务');
        return;
      }
      if (timer) return;
      timer = setInterval(() => { void tick(); }, intervalMs);
      if (timer.unref) timer.unref();
      logger.log?.(`[僵尸巡检] 已启动 mode=${mode}，间隔 ${Math.round(intervalMs / 60000)} 分钟`
        + `（停滞阈值 ${STALL_THRESHOLD_MS / 3600000}h，通知后等待 ${GRACE_PERIOD_MS / 3600000}h）`
        + (fullMode ? '' : ' —— 只提醒，不会停止任何任务'));
    },
    stop() {
      if (timer) { clearInterval(timer); timer = null; }
    },
    get running() { return running; },
  };
}