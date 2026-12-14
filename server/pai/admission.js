/**
 * DLC 申请的准入校验（P1-2 输出路径 / P1-3 时长上限）。
 *
 * 定位：这是**提交前的硬门禁**，与「预检能不能放下」是两件事。
 *   · 这里回答：这份申请本身合不合法（路径会不会丢数据、时长会不会占死卡）
 *   · 预检回答：现在有没有资源放得下
 * 两者都要过，缺一不可 —— 路径不合法的任务即使能跑，跑完数据也没了。
 *
 * 为什么路径必须卡死：DLC 容器的 `/root`、`/tmp` 是容器本地盘，
 * 任务结束即销毁。把 checkpoint 写到那里，等于训练白跑 ——
 * 这是新手最常见、代价最大的一次错误，值得在提交时就拦下来。
 */

/** 允许持久化的挂载点。任务结束后仍然存在。 */
export const PERSISTENT_MOUNTS = Object.freeze(['/mnt/data', '/mnt/nas']);

/** 默认最长运行时长：7 天（派单 P1-3 / 决策 5） */
export const DEFAULT_MAX_RUNNING_MINUTES = 7 * 24 * 60;

/**
 * 算力分区容量（规则 v0.4，2026-12-14 管理员新策略）。
 *
 * **这几个数是唯一来源**：其它任何地方需要 96 / 8 / 16 / 72，都必须 import 这里，
 * 不允许再写字面量。教训来自 `ACTIVE_STATES`：同一事实写 10 处，改一处就漂。
 *
 * 分组原则（v0.4 派单）：**外部事实 / 策略参数 / 推导值** 三类不混放。
 * `QUOTA_TOTAL` 是外部事实（可能随配额变更），`DSW_CARDS`/`P0_CARDS` 是策略参数，
 * `NORMAL_POOL_CARDS` 是推导值。将来若再出现「单次上限」类参数，必须单独成组。
 *
 * 分区是**准入规则**，不是配额硬隔离 —— 配额最小粒度是 1 台 16 卡
 * （`AllocateStrategy: ByNodeSpecs`），所以不做 `QuotaId` 切分，保持共池 96。
 */
export const QUOTA_TOTAL = 96;   // 灵骏配额可分配总量（实测 AllocatableQuota.GPU = 96）
export const DSW_CARDS = 8;      // DSW 唯一实例可占：半台
export const P0_CARDS = 16;      // P0 专用：1 台整机

/**
 * 常规池 = 配额总量 − DSW − P0。
 *
 * **派生而不写常量**：写死 72 的话，管理员把 P0 区调成 32 时常规池不会跟着变，
 * 而读代码的人看不出这个数本该是算出来的。
 */
export const NORMAL_POOL_CARDS = QUOTA_TOTAL - DSW_CARDS - P0_CARDS;

/**
 * 优先级等级（R2 / R5）。
 *
 * 与既有的 `app_requests.priority`（boolean「需要优先通道」复选框，**无任何行为语义**）
 * 不是同一个概念 —— 后者已弃用，见 `requests.js` 迁移处的注释。
 */
export const PRIORITY_LEVELS = Object.freeze(['P0', 'P1', 'P2']);
export const DEFAULT_PRIORITY_LEVEL = 'P1';
/** 只有这个等级可以进 P0 区（16 卡）；缺省 P1 不得进入。 */
export const P0_ADMITTED_LEVEL = 'P0';

/**
 * 分区准入校验（v0.4 R2 / R3）。
 *
 * 纯函数：占用数由调用方注入（来自 PAI 实时核对），**不在这里查任何外部接口** ——
 * 这样规则本身可以被穷举测试，而「占用怎么数」是另一个可单独验证的问题。
 *
 * 两条独立的拦截，**报错必须说清是哪条规则、哪个分区、差多少**：
 *   · 非 P0 落常规池：`在占用 + 本次 > NORMAL_POOL_CARDS` → R3
 *   · P0 落 P0 区：`在占用 + 本次 > P0_CARDS` → R2
 *
 * **不允许跨区借用**：常规池满了不能去占 P0 区的 16 卡，反过来 P0 区满了也不能挤常规池 ——
 * 否则「P0 专用」这个说法就不成立了。
 *
 * @returns {{ ok: boolean, zone: 'p0'|'normal', blockers: Array<{rule,reason,numbers}> }}
 */
export function checkZoneAdmission(input = {}) {
  const level = String(input.priorityLevel || DEFAULT_PRIORITY_LEVEL);
  const requested = Math.max(0, Number(input.requestedCards) || 0);
  const blockers = [];

  const isP0 = level === P0_ADMITTED_LEVEL;
  const zone = isP0 ? 'p0' : 'normal';
  const capacity = isP0 ? P0_CARDS : NORMAL_POOL_CARDS;
  const inUse = Math.max(0, Number(isP0 ? input.p0InUseCards : input.normalInUseCards) || 0);

  if (requested > capacity) {
    blockers.push({
      rule: isP0 ? 'R2' : 'R3',
      reason: isP0
        ? `该任务需要 ${requested} 卡，超出 P0 区容量 ${P0_CARDS} 卡`
          + `（${QUOTA_TOTAL} − ${DSW_CARDS} DSW − ${NORMAL_POOL_CARDS} 常规 = ${P0_CARDS}）`
        : `该任务需要 ${requested} 卡，超出常规池容量 ${NORMAL_POOL_CARDS} 卡`
          + `（${QUOTA_TOTAL} − ${DSW_CARDS} DSW − ${P0_CARDS} P0 = ${NORMAL_POOL_CARDS}）`,
      numbers: { requested, capacity, quotaTotal: QUOTA_TOTAL },
    });
  } else if (inUse + requested > capacity) {
    blockers.push({
      rule: isP0 ? 'R2' : 'R3',
      reason: isP0
        ? `P0 区当前在占用 ${inUse} 卡，再加 ${requested} 卡会超过容量 ${P0_CARDS} 卡`
        : `常规池当前在占用 ${inUse} 卡，再加 ${requested} 卡会超过容量 ${NORMAL_POOL_CARDS} 卡`,
      numbers: { requested, inUse, capacity },
    });
  }

  return { ok: blockers.length === 0, zone, blockers };
}



/** 容器本地盘：写得进去，但任务结束即销毁 */
const EPHEMERAL_PREFIXES = ['/root', '/tmp', '/var/tmp', '/dev/shm', '/local'];

/**
 * 校验输出路径。
 *
 * @param {string} outputPath 申请人填的路径
 * @returns {{ ok: boolean, reason: string, normalized: string }}
 */
export function checkOutputPath(outputPath) {
  const raw = String(outputPath ?? '').trim();
  if (!raw) {
    return {
      ok: false,
      reason: '必须声明输出路径。未声明时训练产物可能落在容器本地盘 `/root`、`/tmp`，任务结束即丢失。',
      normalized: '',
    };
  }

  // 只接受绝对路径：相对路径的落点取决于容器工作目录，不可预期
  if (!raw.startsWith('/')) {
    return {
      ok: false,
      reason: '输出路径必须是绝对路径（以 / 开头）。相对路径的落点取决于容器工作目录，无法确认数据会留在哪。',
      normalized: raw,
    };
  }

  // 归一化 `.` / `..` / 重复斜杠，防止 `/mnt/data/../../root` 这类绕过
  const segments = [];
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { segments.pop(); continue; }
    segments.push(part);
  }
  const normalized = '/' + segments.join('/');

  const inPersistent = PERSISTENT_MOUNTS.some(
    (mount) => normalized === mount || normalized.startsWith(`${mount}/`),
  );
  if (inPersistent) {
    return { ok: true, reason: '', normalized };
  }

  const ephemeral = EPHEMERAL_PREFIXES.find(
    (p) => normalized === p || normalized.startsWith(`${p}/`),
  );
  if (ephemeral) {
    return {
      ok: false,
      reason: `\`${ephemeral}\` 是容器本地盘，任务结束即销毁，训练产物会全部丢失。`
        + `请改到 ${PERSISTENT_MOUNTS.join(' 或 ')} 下面。`,
      normalized,
    };
  }

  return {
    ok: false,
    reason: `输出路径必须位于 ${PERSISTENT_MOUNTS.join(' 或 ')} 之下。`
      + `其它位置在任务结束后不保证保留（容器本地盘 /root、/tmp 会随任务销毁）。`,
    normalized,
  };
}

/**
 * 校验运行时长。
 *
 * @param {number|string|null|undefined} minutes 申请的分钟数
 * @param {{ maxMinutes?: number, approvedOverride?: boolean }} [options]
 *   approvedOverride=true 表示管理员已人工批准超期（派单允许「特殊情况人工拉长」）
 * @returns {{ ok: boolean, reason: string, minutes: number|null, needsApproval: boolean }}
 */
export function checkRunningTime(minutes, options = {}) {
  const maxMinutes = Number.isFinite(options.maxMinutes) ? options.maxMinutes : DEFAULT_MAX_RUNNING_MINUTES;

  if (minutes === null || minutes === undefined || minutes === '') {
    // 不填按默认上限走，而不是报错 —— 大多数任务不会跑满 7 天
    return { ok: true, reason: '', minutes: maxMinutes, needsApproval: false };
  }
  const n = Number(minutes);
  if (!Number.isFinite(n) || n <= 0) {
    return { ok: false, reason: '预计时长必须是正数（分钟）。', minutes: null, needsApproval: false };
  }
  const rounded = Math.ceil(n);
  if (rounded > maxMinutes) {
    if (options.approvedOverride) {
      return {
        ok: true,
        reason: `超过默认上限 ${maxMinutes} 分钟，但已由管理员人工批准。`,
        minutes: rounded,
        needsApproval: false,
      };
    }
    return {
      ok: false,
      reason: `超过默认最长运行时长 ${maxMinutes} 分钟（7 天）。`
        + '确实需要更久的话，请说明理由，由管理员人工拉长；不要靠改任务参数绕过。',
      minutes: rounded,
      needsApproval: true,
    };
  }
  return { ok: true, reason: '', minutes: rounded, needsApproval: false };
}

/**
 * 汇总成一次准入检查。供申请提交与预检共用，避免两处口径不一致。
 *
 * @param {{ outputPath?: string, runningMinutes?: number|string|null, approvedOverride?: boolean }} input
 * @returns {{ ok: boolean, blockers: Array<{field:string, reason:string}>, normalized: { outputPath: string, runningMinutes: number } }}
 */
export function checkAdmission(input = {}) {
  const blockers = [];

  const path = checkOutputPath(input.outputPath);
  if (!path.ok) blockers.push({ field: 'outputPath', reason: path.reason });

  const time = checkRunningTime(input.runningMinutes, { approvedOverride: input.approvedOverride === true });
  if (!time.ok) blockers.push({ field: 'runningMinutes', reason: time.reason });

  return {
    ok: blockers.length === 0,
    blockers,
    normalized: {
      outputPath: path.normalized,
      runningMinutes: time.minutes,
    },
  };
}
