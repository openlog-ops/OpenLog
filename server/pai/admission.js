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

/** P0 单次申请静态上限：16 卡预留 + 常规池 72 卡可叠加（DSW 8 不参与 DLC）。P1/P2 仍为 NORMAL_POOL_CARDS=72。 */
export const P0_MAX_REQUEST_CARDS = P0_CARDS + NORMAL_POOL_CARDS;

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
 * 分区用量派生（P0 预留 16 + 常规池 72；DSW 8 不参与 DLC）。
 *
 * 口径：
 *   p0ReservedUsed = min(p0InUse, 16)
 *   p0Overflow     = max(0, p0InUse - 16)
 *   normalCommitted= normalInUse + p0Overflow
 *   P0 请求先用 P0 预留剩余（16 - p0ReservedUsed），超出部分使用常规池余量（72 - normalCommitted）；
 *   P1/P2 只能使用常规池，不能借 P0 预留。
 *
 * @returns {{p0InUseCards,p0ReservedUsed,p0Overflow,normalInUseCards,normalCommitted,p0ReservedRemaining,normalRemaining}}
 */
export function deriveZoneUsage(input = {}) {
  const p0InUseCards = Math.max(0, Number(input.p0InUseCards) || 0);
  const normalInUseCards = Math.max(0, Number(input.normalInUseCards) || 0);
  const p0ReservedUsed = Math.min(p0InUseCards, P0_CARDS);
  const p0Overflow = Math.max(0, p0InUseCards - P0_CARDS);
  const normalCommitted = normalInUseCards + p0Overflow;
  const p0ReservedRemaining = P0_CARDS - p0ReservedUsed;
  const normalRemaining = Math.max(0, NORMAL_POOL_CARDS - normalCommitted);
  return { p0InUseCards, p0ReservedUsed, p0Overflow, normalInUseCards, normalCommitted, p0ReservedRemaining, normalRemaining };
}

/**
 * 分区准入校验（v0.4 R2 / R3；2026-12-20 P0 溢出常规池修订）。
 *
 * 规则：
 *   · P0 单次静态上限 = 16 + 72 = 88；P1/P2 静态上限 = 72。
 *   · P0 动态：先用 P0 预留剩余 16 - p0ReservedUsed，超出部分必须 ≤ 72 - normalCommitted。
 *   · P1/P2 动态：normalCommitted + requested ≤ 72；不得使用 P0 预留。
 *   · 不把 sparse/无关限制混入；不跨区反向借用（P1 不借 P0 预留；P0 可借常规余量）。
 *
 * @returns {{ ok: boolean, zone: 'p0'|'normal', blockers: Array<{rule,reason,numbers}>, usage: object, limits: object }}
 */
export function checkZoneAdmission(input = {}) {
  const level = String(input.priorityLevel || DEFAULT_PRIORITY_LEVEL);
  const requested = Math.max(0, Number(input.requestedCards) || 0);
  const blockers = [];
  const isP0 = level === P0_ADMITTED_LEVEL;
  const zone = isP0 ? 'p0' : 'normal';
  const u = deriveZoneUsage(input);
  const limits = { p0Reserve: P0_CARDS, normalPool: NORMAL_POOL_CARDS, p0MaxRequestCards: P0_MAX_REQUEST_CARDS };

  if (isP0) {
    if (requested > P0_MAX_REQUEST_CARDS) {
      blockers.push({
        rule: 'R2',
        reason: `该任务需要 ${requested} 卡，超出 P0 申请上限 ${P0_MAX_REQUEST_CARDS} 卡`
          + `（P0 预留 ${P0_CARDS} + 常规池 ${NORMAL_POOL_CARDS} = ${P0_MAX_REQUEST_CARDS}；DSW ${DSW_CARDS} 不参与 DLC）`,
        numbers: { requested, capacity: P0_MAX_REQUEST_CARDS, p0Reserve: P0_CARDS, normalPool: NORMAL_POOL_CARDS, quotaTotal: QUOTA_TOTAL },
      });
    } else {
      const overflowRequested = Math.max(0, requested - u.p0ReservedRemaining);
      if (overflowRequested > u.normalRemaining) {
        blockers.push({
          rule: 'R2',
          reason: `P0 请求 ${requested} 卡：P0 预留剩余 ${u.p0ReservedRemaining} 卡，超出部分需占用常规池 ${overflowRequested} 卡；`
            + `常规池已提交 ${u.normalCommitted} 卡（常规任务 ${u.normalInUseCards} + P0 溢出 ${u.p0Overflow}），余量 ${u.normalRemaining} 卡，超过可用`,
          numbers: {
            requested, p0ReservedUsed: u.p0ReservedUsed, p0ReservedRemaining: u.p0ReservedRemaining,
            p0Overflow: u.p0Overflow, normalInUseCards: u.normalInUseCards, normalCommitted: u.normalCommitted,
            normalRemaining: u.normalRemaining, overflowRequested, capacity: P0_MAX_REQUEST_CARDS,
          },
        });
      }
    }
  } else if (requested > NORMAL_POOL_CARDS) {
    blockers.push({
      rule: 'R3',
      reason: `该任务需要 ${requested} 卡，超出常规池容量 ${NORMAL_POOL_CARDS} 卡`
        + `（${QUOTA_TOTAL} − ${DSW_CARDS} DSW − ${P0_CARDS} P0 = ${NORMAL_POOL_CARDS}；P1/P2 不借用 P0 预留）`,
      numbers: { requested, capacity: NORMAL_POOL_CARDS, quotaTotal: QUOTA_TOTAL, p0Reserve: P0_CARDS, dswCards: DSW_CARDS },
    });
  } else if (u.normalCommitted + requested > NORMAL_POOL_CARDS) {
    blockers.push({
      rule: 'R3',
      reason: `常规池已提交 ${u.normalCommitted} 卡（常规任务 ${u.normalInUseCards} 卡 + P0 溢出 ${u.p0Overflow} 卡），余量 ${u.normalRemaining} 卡；`
        + `加本次 ${requested} 卡将超过容量 ${NORMAL_POOL_CARDS} 卡（P1/P2 不借用 P0 预留 ${u.p0ReservedRemaining} 卡）`,
      numbers: {
        requested, normalInUseCards: u.normalInUseCards, p0Overflow: u.p0Overflow, normalCommitted: u.normalCommitted,
        normalRemaining: u.normalRemaining, p0ReservedRemaining: u.p0ReservedRemaining, capacity: NORMAL_POOL_CARDS,
      },
    });
  }

  return { ok: blockers.length === 0, zone, blockers, usage: u, limits };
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
