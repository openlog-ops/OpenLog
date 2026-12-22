/**
 * 算力申请（业务层）。
 *
 * 核心规则：**只有被放开申请的组织成员能提交**。
 *
 * 这条规则为什么不只看角色：角色回答「能做什么动作」，组织回答「属于哪个团队」。
 * 申请额度本质是团队预算问题 —— 算法组的实习助理可以申请，
 * 平台组的运维即使权限更高也不该占用算法组的卡。
 *
 * 所以判定是「组织.canApply」而不是「权限点」。root 可以在组织页开关。
 */
import crypto from 'node:crypto';
import { appendRequestEvent } from './request-events.js';
import { getDb, isDbReady, withTransaction } from '../db/index.js';
import { findById } from './users.js';
import {
  checkAdmission, checkZoneAdmission,
  PRIORITY_LEVELS, DEFAULT_PRIORITY_LEVEL, NORMAL_POOL_CARDS, P0_MAX_REQUEST_CARDS,
} from '../pai/admission.js';
import { readQuotaConfig } from '../pai/quota-resolve.js';
import {
  priorityApplicableForSnapshot, resolveQuotaGpuType, resolveRequestQuotaSnapshot, PRIORITY_NOT_APPLICABLE_CODE,
} from '../pai/priority-rules.js';
import { resolveZoneUsage, formatZoneBlock, formatZoneUnverified } from '../pai/zone-usage.js';
import { resolveMounts, checkOutputOwnership, normalizeIds, MountError } from './mounts.js';
import { adviceInputHash } from './advice-runs.js';

/** 创建阶段的串行链：保证「分区占用复核 + 创建 + 占用回写」在并发审批间原子（8+8 成功 / 9+8 拒一张） */
let creationZoneChain = Promise.resolve();

export class RequestError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || 'INVALID';
  }
}

/**
 * 结构上限（不是总量上限）。
 *
 * 原来这里还有一句「单次申请的上限：与高速通道 32 卡上限对齐」——
 * v0.4 取消了 32 卡总量上限，那句注释一并移除；卡数的真实约束见分区容量。
 */
/**
 * 审批有效期：24 小时（规则 v0.2 决策 4）。
 *
 * 为什么需要它：审批通过后如果放着不管，一条 approved 会永远有效 ——
 * 有人三天后才来创建任务，占的还是三天前核过的配额。
 * 配额是实时的，审批必须有时效。
 */
export const APPROVAL_TTL_SECONDS = 24 * 60 * 60;

/** 计算某次审批的到期时刻（秒）。reviewedAt 为空则返回 null。 */
export function computeExpiresAt(reviewedAt) {
  const t = Number(reviewedAt);
  if (!Number.isFinite(t) || t <= 0) return null;
  return Math.floor(t) + APPROVAL_TTL_SECONDS;
}

/**
 * 判断一条申请是否已过期。
 *
 * 只对 `approved` 有意义：pending 还没批、rejected 已废、expired 本身即过期态。
 *
 * **没有 expires_at 的旧数据（迁移前批准的）按 reviewed_at + 24h 推算** ——
 * 否则那两条挂了 70 小时的申请会被当成永久有效。
 */
export function isApprovalExpired(row, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!row || row.status !== 'approved') return false;
  /**
   * **已提交到 PAI 的不算过期**（派单要求）。
   *
   * 24h 有效期约束的是「批准了但还没提交」这段空窗 —— 防止有人三天后才来创建、
   * 占的还是三天前核过的配额。一旦已经提交（有 workload_id，包括排队中），
   * 它已经在 PAI 侧排队/运行，本地把它标成过期既无意义也会误导管理员。
   *
   * 这类记录若要处置，走对账（查 PAI 真实状态），不是走过期清理。
   */
  if (String(row.workload_id || '').trim()) return false;
  /**
   * **有未结清的提交记录也不判废**（复审门槛 1）。
   *
   * submitting / unconfirmed 意味着「可能已经在云端创建了，只是还没确认」。
   * 把它标成 expired 会让管理员以为这条从没提交过，
   * 而实际上可能有个任务正在排队 —— 那是最容易造成重复创建的状态。
   * 这类记录的处理路径是**先对账**，不是过期清理。
   */
  if (row.has_active_submission) return false;

  const expires = Number(row.expires_at)
    || computeExpiresAt(row.reviewed_at)
    || 0;
  if (!expires) return false;
  return Number(nowSeconds) >= expires;
}

/**
 * v0.4（2026-12-14）**取消 32 卡单次上限**。
 *
 * 依据：v3 派单原文「普通训练不设人为 32 卡总限；如云端、配额或节点确有约束，
 * 按实际来源报出」—— 而这里的 `MAX_CARDS = 32` 是与该要求直接矛盾的遗留实现。
 * 更关键的是它与分区容量语义冲突：一个 P1 请求 40 卡，到底该报「超过 32」
 * 还是「超过常规池可用」？前者是无依据的人造约束，后者才是真实约束。
 *
 * 卡数的真实约束现在来自分区容量（`QUOTA_TOTAL` / `P0_CARDS` / `NORMAL_POOL_CARDS`，
 * 见 `pai/admission.js`）。**单 Worker 16 卡、Worker 数 8 两个结构上限保留** ——
 * 它们约束「一台机器怎么摆」，与总量无关。
 */
const MAX_REPLICAS = 8;

function toInt(value, min, max, label) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new RequestError(400, `${label}需为 ${min}–${max} 的整数`, 'INVALID_NUMBER');
  }
  return n;
}

export function publicRequest(row, extra = {}) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    userName: extra.userName || '',
    orgId: row.org_id || null,
    orgName: extra.orgName || '',
    title: row.title,
    purpose: row.purpose || '',
    replicas: Number(row.replicas) || 1,
    gpu: Number(row.gpu) || 0,
    cpu: Number(row.cpu) || 0,
    memory: Number(row.memory) || 0,
    hours: row.hours == null ? null : Number(row.hours),
    priority: Number(row.priority) === 1,
    status: ['pending', 'approved', 'rejected', 'expired', 'withdrawn'].includes(row.status) ? row.status : 'pending',
    reviewerId: row.reviewer_id || null,
    reviewerName: extra.reviewerName || '',
    reviewNote: row.review_note || '',
    createdAt: Number(row.created_at) || null,
    reviewedAt: Number(row.reviewed_at) || null,
    /**
     * 审批结果是否已被告知本人。
     *
     * 只对「已处理」的单有意义：待审的单没有结果可看。
     * 为 null 表示申请人还没看过结果 —— 前端据此显示提示。
     */
    unseen: row.status !== 'pending' && row.status !== 'withdrawn' && row.user_seen_at == null,
    /** 批准后真实创建出来的 DLC 任务 ID；为空表示还没创建或创建失败 */
    workloadId: row.workload_id || null,
    /** 创建失败的原因（审批已回滚时保留，便于排查） */
    createError: row.create_error || '',
    /** 申请人声明的输出路径（P1-2 硬门禁要求） */
    outputPath: row.output_path || '',
    /* ── 训练规格（v3 派单 A 侧）：只给业务字段，不含挂载的连接参数 ── */
    image: row.image || '',
    templateId: row.template_id || '',
    command: row.command || '',
    inputPath: row.input_path || '',
    /** 受控挂载 ID 列表；名称/挂载点由 GET /api/mounts 单独给 */
    mountIds: (() => { try { return JSON.parse(row.mount_ids || '[]'); } catch { return []; } })(),
    /** 规格版本号：任何影响执行的字段变更都会 +1 */
    specVersion: Number(row.spec_version) || 0,
    /**
     * 优先级等级（v0.4 R2/R5）。
     *
     * 与已弃用的 `priority`（boolean 复选框）不是一回事：那个字段没有任何行为语义，
     * 保留仅为兼容旧前端；判定一律用 `priorityLevel`。
     */
    quotaId: row.quota_id || '',
    quotaGpuType: row.gpu_type || '',
    priorityLevel: PRIORITY_LEVELS.includes(row.priority_level)
      ? row.priority_level : DEFAULT_PRIORITY_LEVEL,
    /** 批准时的规格快照 —— 提交以它为准，不是以当前字段为准 */
    approvedSpec: (() => {
      try { return row.approved_spec ? JSON.parse(row.approved_spec) : null; } catch { return null; }
    })(),
    /**
     * 审批有效期（秒级时间戳）。仅 approved / expired 有意义。
     * 旧数据没有 expires_at 时用 reviewed_at + 24h 推算 —— 与 isApprovalExpired 同口径。
     */
    expiresAt: (row.status === 'approved' || row.status === 'expired')
      ? (Number(row.expires_at) || computeExpiresAt(row.reviewed_at))
      : null,
    /**
     * 这条申请**现在还能不能用**。
     *
     * 语义是「已失效」，不是「时间上超期了」 —— 两者容易混：
     *   · status === 'expired' 是已判定的终态，它就是废了
     *   · approved 但时间超了，是「事实过期但还没被清理」
     * 消费方（含前端）按 `if (row.expired)` 判断「这条废了」时，
     * 只查时间会漏掉第一种 —— 所以这里把两件事合并成一个字段。
     *
     * 若要单独表达「时间上是否超期」，用 `expiresAt < now` 自行判断。
     */
    expired: row.status === 'expired' || isApprovalExpired(row),
    /** 总卡数，审批时最关心的一个数 */
    totalCards: (Number(row.replicas) || 1) * (Number(row.gpu) || 0),
  };
}

/**
 * 判断某用户能否申请。
 *
 * @returns {Promise<{ok:boolean, org?:object, reason?:string}>}
 */
export async function canApply(user, { ignoreRole = false } = {}) {
  if (!isDbReady()) return { ok: false, reason: '数据库未就绪' };
  if (!user) return { ok: false, reason: '未登录' };
  if (!user.enabled) return { ok: false, reason: '账号已禁用' };
  // root 永远可以（它要能自己验证整条链路，否则流程坏了没人能测）
  if (!ignoreRole && user.role === 'root') {
    return { ok: true, org: null, reason: '' };
  }
  if (!user.orgId) {
    return { ok: false, reason: '你还没有归属组织。算力申请按团队开放，请联系 root 把你加入组织。' };
  }
  const rows = await getDb().all('SELECT * FROM app_orgs WHERE id = ?', String(user.orgId));
  const org = rows?.[0];
  if (!org) return { ok: false, reason: '你的组织已不存在，请联系 root。' };
  if (Number(org.can_apply) !== 1) {
    return { ok: false, org, reason: `「${org.name}」当前未开放算力申请。` };
  }
  return { ok: true, org, reason: '' };
}

export async function createRequest(user, input = {}) {
  const verdict = await canApply(user);
  if (!verdict.ok) throw new RequestError(403, verdict.reason, 'APPLY_NOT_ALLOWED');

  const title = String(input.title ?? '').trim();
  if (title.length < 2 || title.length > 80) {
    throw new RequestError(400, '任务名称需 2–80 个字符', 'INVALID_TITLE');
  }
  const purpose = String(input.purpose ?? '').trim().slice(0, 500);
  const replicas = toInt(input.replicas ?? 1, 1, MAX_REPLICAS, 'Worker 数');
  const gpu = toInt(input.gpu ?? 1, 0, 16, '每 Worker 卡数');
  const cpu = toInt(input.cpu ?? 8, 1, 1024, '每 Worker CPU 核');
  const memory = toInt(input.memory ?? 64, 1, 4096, '每 Worker 内存 GiB');
  /**
   * 优先级等级（v0.4 R2/R5）：缺省 P1。
   *
   * **P0 是唯一能进 16 卡区的依据**，所以它必须是显式声明的等级，
   * 不能从任何历史字段推断 —— 见 §Q1 的定案。
   */
  const priorityLevel = (() => {
    const raw = String(input.priorityLevel ?? '').trim().toUpperCase();
    if (!raw) return DEFAULT_PRIORITY_LEVEL;
    if (!PRIORITY_LEVELS.includes(raw)) {
      throw new RequestError(400,
        `优先级只能是 ${PRIORITY_LEVELS.join(' / ')}（收到「${input.priorityLevel}」）`,
        'INVALID_PRIORITY_LEVEL');
    }
    return raw;
  })();

  const hours = input.hours == null || input.hours === ''
    ? null : toInt(input.hours, 1, 240, '预计时长（小时）');

  /**
   * **分区容量天花板（v0.4 R2/R3）—— 申请阶段就要拦。**
   *
   * 为什么必须在提交时就查：32 卡人为上限取消之后，结构上限是
   * `replicas ≤ 8` × `gpu ≤ 16` = **128 卡**，而整份配额只有 `QUOTA_TOTAL`(96)。
   * 若不拦，「取消 32」就等于「允许申请超过整份配额的卡数」—— 那不是放松人造约束，
   * 是留下一个真空。
   *
   * 这里只做**静态天花板**（本次申请 ≤ 所属分区的容量），不查 PAI 占用：
   * 「在占用 + 本次 > 容量」需要查 PAI 实时状态，放在审批/创建链路里做
   * （fail-closed，见 Q2 定案）。两级配合才不会把 PAI 不可用变成「不能提交申请」。
   */
  // 提交时解析「申请时实际作业配额」快照（默认配额 + its gpuType）；新请求必填
  const quotaSnapshot = await resolveRequestQuotaSnapshot(process.env);
  const priorityApplicableForQuota = priorityApplicableForSnapshot(quotaSnapshot);
  if (!priorityApplicableForQuota && priorityLevel !== DEFAULT_PRIORITY_LEVEL) {
    throw new RequestError(400,
      `优先级 ${priorityLevel} 不适用于当前作业配额（${quotaSnapshot.gpuType || '非 GP7V'}）：仅 GP7V 配额支持 P0/P1/P2 分级，请改选 P1 常规后重新提交。`,
      PRIORITY_NOT_APPLICABLE_CODE);
  }
  if (priorityApplicableForQuota) {
    const zone = checkZoneAdmission({
      priorityLevel,
      requestedCards: replicas * gpu,
      // 不传 inUse → 只校验静态天花板
    });
    if (!zone.ok) {
      const b = zone.blockers[0];
      throw new RequestError(400, b.reason, b.rule === 'R2' ? 'P0_CAPACITY_EXCEEDED' : 'NORMAL_POOL_CAPACITY_EXCEEDED');
    }
  }

  /**
   * 挂载与训练规格（v3 派单 A 侧）。
   *
   * 三件事在这里一次做完：
   *   ① mount_ids 必须在本用户/组织可见范围内且启用
   *   ② output_path 必须落在「本次提交的某个 writable 挂载」之下（按路径段判定）
   *   ③ image/template/command 至少要有能跑起来的东西
   *
   * 这里抛的是 MountError；上层统一转成 400/403/409。
   */
  const isTrainingRequest = String(input.kind || input.taskType || 'train') !== 'preprocess' && gpu > 0;
  let resolvedMounts = [];
  let outputOwnership = null;
  if (isTrainingRequest) {
    try {
      resolvedMounts = await resolveMounts(input.mountIds, user);
      outputOwnership = checkOutputOwnership(input.outputPath, resolvedMounts);
    } catch (err) {
      if (err instanceof MountError) throw new RequestError(err.status, err.message, err.code);
      throw err;
    }
    const image = String(input.image || '').trim();
    const templateId = String(input.templateId || '').trim();
    if (!image && !templateId) {
      throw new RequestError(400, '必须指定镜像或训练模板（否则不知道要跑什么）。', 'NO_IMAGE_OR_TEMPLATE');
    }
    if (!String(input.command || '').trim()) {
      throw new RequestError(400, '必须提供启动命令。', 'NO_COMMAND');
    }
  }

  /**
   * DLC 训练的准入硬门禁（派单 P1-2 / P1-3）。
   *
   *   · 输出路径必须在 /mnt/data 或 /mnt/nas —— 否则产物随容器销毁
   *   · 时长超过 7 天需管理员人工批准
   *
   * 只在「训练类」任务上卡路径：CPU 数据预处理没有 checkpoint 问题，
   * 硬套路径要求只会制造无意义的摩擦。
   */
  const isTraining = String(input.kind || input.taskType || 'train') !== 'preprocess' && gpu > 0;
  if (isTraining) {
    const admission = checkAdmission({
      outputPath: input.outputPath,
      runningMinutes: hours != null ? hours * 60 : null,
      approvedOverride: input.approvedOverride === true,
    });
    if (!admission.ok) {
      const first = admission.blockers[0];
      throw new RequestError(400, first.reason, first.field === 'outputPath' ? 'INVALID_OUTPUT_PATH' : 'OVER_MAX_RUNTIME');
    }
  }

  // 同一人同一时间只允许一张待审单：避免刷单一堆压审批
  const dup = await getDb().all(
    "SELECT id FROM app_requests WHERE user_id = ? AND status = 'pending'",
    String(user.id),
  );
  if (dup?.length) {
    throw new RequestError(409, '你已有一张待审批的申请，等审批结果或先撤回它', 'PENDING_EXISTS');
  }

  const id = crypto.randomUUID();
  await getDb().run(
    `INSERT INTO app_requests (id, user_id, org_id, title, purpose, replicas, gpu, cpu, memory, hours, priority, output_path,
       image, template_id, command, input_path, mount_ids, spec_version, priority_level, quota_id, gpu_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, String(user.id), verdict.org ? verdict.org.id : null, title, purpose,
    replicas, gpu, cpu, memory, hours, input.priority ? 1 : 0,
    outputOwnership ? outputOwnership.normalized : (String(input.outputPath || '').trim() || null),
    String(input.image || '').trim(),
    String(input.templateId || '').trim(),
    String(input.command || '').trim(),
    String(input.inputPath || '').trim(),
    JSON.stringify(normalizeIds(input.mountIds)),
    1,   // 首次提交即版本 1
    priorityLevel,
    quotaSnapshot.quotaId || null,
    quotaSnapshot.gpuType || null,
  );
  const rows = await getDb().all('SELECT * FROM app_requests WHERE id = ?', id);
  {
    await appendRequestEvent({
      requestId: id, action: 'submit', actorId: user.id, actorName: user.displayName || user.username || '',
      fromStatus: '', toStatus: 'pending',
    });
  }
  return publicRequest(rows?.[0], { userName: user.username, orgName: verdict.org?.name || '' });
}

/** 列表：本人看自己的；root 看全部 */
export async function listRequests(user, { status = '', q = '' } = {}) {
  if (!isDbReady()) return [];
  const where = [];
  const params = [];
  if (user.role !== 'root') {
    where.push('r.user_id = ?');
    params.push(String(user.id));
  }
  if (['pending', 'approved', 'rejected', 'expired', 'withdrawn'].includes(status)) {
    where.push('r.status = ?');
    params.push(status);
  } else if (status === 'handled') {
    // 审批记录 = 所有已处理（approved / rejected / expired）
    where.push("r.status <> 'pending'");
  }
  const kw = String(q || '').trim();
  if (kw) {
    where.push('(r.title LIKE ? OR r.workload_id LIKE ? OR u.username LIKE ? OR u.display_name LIKE ?)');
    const like = `%${kw}%`;
    params.push(like, like, like, like);
  }
  const sql = `SELECT r.*, u.username AS user_name, u.display_name AS user_display, o.name AS org_name,
      rv.username AS reviewer_username, rv.display_name AS reviewer_display
    FROM app_requests r
    LEFT JOIN app_users u ON u.id = r.user_id
    LEFT JOIN app_orgs o ON o.id = r.org_id
    LEFT JOIN app_users rv ON rv.id = r.reviewer_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY COALESCE(r.reviewed_at, r.created_at) DESC LIMIT 200`;
  const rows = await getDb().all(sql, ...params);
  return (rows || []).map((r) => publicRequest(r, {
    userName: r.user_display || r.user_name, orgName: r.org_name,
    reviewerName: r.reviewer_display || r.reviewer_username || '',
  }));
}

/** 各状态计数（与 listRequests 同一可见范围：root 全部；其它人只看自己） */
export async function requestCounts(user) {
  if (!isDbReady()) return { pending: 0, approved: 0, rejected: 0, expired: 0, withdrawn: 0, handled: 0, total: 0 };
  const params = [];
  let where = '';
  if (user.role !== 'root') { where = 'WHERE user_id = ?'; params.push(String(user.id)); }
  const rows = await getDb().all(`SELECT status AS s, COUNT(*) AS n FROM app_requests ${where} GROUP BY status`, ...params);
  const counts = { pending: 0, approved: 0, rejected: 0, expired: 0, withdrawn: 0, handled: 0, total: 0 };
  for (const r of rows || []) {
    const n = Number(r.n) || 0;
    counts.total += n;
    if (r.s === 'pending') counts.pending += n;
    else if (r.s === 'approved') counts.approved += n;
    else if (r.s === 'rejected') counts.rejected += n;
    else if (r.s === 'expired') counts.expired += n;
    else if (r.s === 'withdrawn') counts.withdrawn += n;
  }
  counts.handled = counts.total - counts.pending;
  return counts;
}

/**
 * 审批通过后真实创建 DLC 任务（A2）。
 *
 * 事务性要求（派单）：**不能出现「批了但没创建」或「创建了但没记录」**。
 * 做法：先写审批状态并标记「创建中」→ 调创建 → 成功则写 workloadId，
 * 失败则**把审批状态回滚成 pending** 并把失败原因记下来。
 *
 * 为什么不是「先创建再写审批」：创建成功但写库失败，会留下一个没人知道的占卡任务。
 * 现在的顺序最坏情况是「库里有审批但创建失败」，而这个状态会在回滚里被清掉。
 */
/**
 * 按**已批准的规格快照**构造并发起 PAI 创建。
 *
 * v3 派单要点（全部体现在这里）：
 *   · 只读 `approvedSpec`，不读当前申请字段 —— 批准后有人改字段也不会影响这次提交
 *   · **移除短测兜底**：不再回落到 `sleep 60` 或写死的镜像。
 *     缺镜像/命令/挂载就在调 PAI **之前**报明确错误，而不是偷偷用默认值跑起来
 *   · 挂载走顶层 `DataSources`（v3 明确要求），由 `buildDataSources` 从
 *     `mount_ids` 解析出的受控挂载拼装，凭据不进请求体
 */
async function createForAcceptedSpec(approvedSpec, request, scope) {
  const { createJob } = await import('../pai/dlc.js');
  const { buildDataSources } = await import('./mounts.js');

  const spec0 = approvedSpec || {};
  const image = String(spec0.image || '').trim();
  const command = String(spec0.command || '').trim();

  /** 调 PAI 前的最后一道配置检查 —— 缺什么说什么，绝不回落默认值 */
  const missing = [];
  if (!image) missing.push('镜像（image）');
  if (!command) missing.push('启动命令（command）');
  if (missing.length) {
    throw new RequestError(
      409,
      `批准的规格缺少 ${missing.join('、')}，无法提交。不会用默认镜像或 sleep 命令代替，请补齐后重新审批。`,
      'SPEC_INCOMPLETE',
    );
  }

  /**
   * 挂载：重新按申请人和组织复核启用与授权（派单要求「提交 PAI 前复核」）。
   * 期间被停用/撤销的挂载在这里被拦下，不会带着失效挂载去创建。
   */
  const mountIds = Array.isArray(spec0.mountIds) ? spec0.mountIds : [];
  let mounts = [];
  if (mountIds.length) {
    const requester = { id: request.user_id, orgId: request.org_id };
    mounts = await resolveMounts(mountIds, requester).catch((err) => {
      if (err instanceof MountError) {
        throw new RequestError(
          err.status,
          `提交前复核挂载失败：${err.message}`,
          'MOUNT_UNAVAILABLE',
        );
      }
      throw err;
    });
  }
  const dataSources = buildDataSources(mounts, { inputPath: spec0.inputPath || '' });

  const spec = {
    displayName: `openlog-${String(request.title || 'job').slice(0, 40)}-${String(request.id).slice(0, 8)}`,
    image,
    command,
    gpuPerWorker: spec0.gpu,
    workers: spec0.replicas,
    cpuPerWorker: spec0.cpu,
    memoryPerWorker: spec0.memory ? `${spec0.memory}Gi` : undefined,
    maxRunningMinutes: spec0.hours ? Number(spec0.hours) * 60 : undefined,
    workspaceId: scope.workspaceId,
    dataSources,
  };
  /**
   * **不传 allowCreate**（复审门槛 2）。
   *
   * 原来写死 `allowCreate: true`，等于绕过 `OPENLOG_PAI_CREATEJOB` 开关 ——
   * 开关关着的时候，审批仍然是真实创建。现在交给 createJob 自己按环境变量判断：
   * 关闭时返回 `CREATE_DISABLED`，不会发出任何云端写请求。
   */
  return createJob({ ...scope, spec });
}

/**
 * 把过期的 approved 申请置为 `expired`。
 *
 * **手动触发，不做定时自动执行** —— 派单明确要求「先只做标记 + 可查询」。
 * 理由：自动改状态的动作一旦出错，管理员会看到「明明批过却变成失效」，
 * 而手动触发时人知道自己在做什么。
 *
 * 只处理 `approved`：pending 还没批、rejected 已终态、expired 已是目标态。
 *
 * @returns {{ scanned: number, expired: number, ids: string[] }}
 */
export async function expireApprovals(nowSeconds = Math.floor(Date.now() / 1000)) {
  /**
   * 只扫「已批准但**尚未提交**」的记录。
   * workload_id 为空才是真正的空窗；已提交的交给对账，不在这里判废。
   */
  /**
   * 排除两类不能判废的记录：
   *   ① 已有 JobId（不管排不排队）—— 已提交，交给对账
   *   ② 有活跃提交记录（submitting / submitted / unconfirmed）—— 先对账
   *
   * `failed` 不算活跃：云端明确未受理，仍受原审批 24h 约束（复审门槛 1 明确要求）。
   */
  const rows = await getDb().all(
    "SELECT r.id, r.status, r.reviewed_at, r.expires_at, r.workload_id,"
    + " EXISTS(SELECT 1 FROM app_submissions s WHERE s.request_id = r.id"
    + "        AND s.state IN ('submitting','submitted','unconfirmed')) AS has_active_submission"
    + " FROM app_requests r"
    + " WHERE r.status = 'approved'"
    + "   AND (r.workload_id IS NULL OR TRIM(r.workload_id) = '')"
    + "   AND NOT EXISTS(SELECT 1 FROM app_submissions s2 WHERE s2.request_id = r.id"
    + "                  AND s2.state IN ('submitting','submitted','unconfirmed'))",
  );
  const targets = [];
  for (const row of rows) {
    if (isApprovalExpired({ ...row, status: 'approved' }, nowSeconds)) {
      targets.push(String(row.id));
    }
  }
  if (targets.length === 0) return { scanned: rows.length, expired: 0, ids: [] };

  for (const id of targets) {
    /**
     * 置为 expired 的同时补写 expires_at（旧数据可能没有），
     * 这样查询时能直接看到「它是什么时候失效的」。
     * review_note 保留原审批意见不动 —— 那是历史记录，不该被覆盖。
     */
    await getDb().run(
      "UPDATE app_requests SET status = 'expired', expires_at = COALESCE(expires_at, ?) "
      + "WHERE id = ? AND status = 'approved' AND (workload_id IS NULL OR TRIM(workload_id) = '')"
      + " AND NOT EXISTS(SELECT 1 FROM app_submissions s WHERE s.request_id = app_requests.id"
      + "                AND s.state IN ('submitting','submitted','unconfirmed'))",
      computeExpiresAt((await getDb().all('SELECT reviewed_at FROM app_requests WHERE id = ?', id))?.[0]?.reviewed_at) || nowSeconds,
      id,
    );
    {
      await appendRequestEvent({
        requestId: String(id), action: 'expire', actorName: '系统', fromStatus: 'approved', toStatus: 'expired',
      });
    }
  }
  return { scanned: rows.length, expired: targets.length, ids: targets };
}

export async function reviewRequest(reviewer, id, { status, note = '', createScope = null, override = null, specVersion: expectedSpecVersion = null, adviceId = null } = {}) {
  /**
   * 审批权限（复审门槛 2）：**root 或有 `apply.review` 的审批员**。
   *
   * 原来硬编码 `role !== 'root'` 就拒，导致「非 root 但被授予 apply.review」的人
   * 在 HTTP 层通过了 RBAC、到服务层又被拒 —— 两处判定不一致。
   * 现在统一到服务层：只要具备审批权限点就能批，与路由层同口径。
   */
  const { resolvePermissions } = await import('./permissions.js');
  const { isRoot, permissions } = resolvePermissions({ role: reviewer.role });
  if (!isRoot && !permissions.has('apply.review')) {
    throw new RequestError(403, '需要审批权限（apply.review）才能处理算力申请', 'FORBIDDEN');
  }
  if (!['approved', 'rejected'].includes(status)) {
    throw new RequestError(400, '审批结果只能是 approved 或 rejected', 'INVALID_STATUS');
  }
  const rows = await getDb().all('SELECT * FROM app_requests WHERE id = ?', String(id || ''));
  const row = rows?.[0];
  if (!row) throw new RequestError(404, '申请不存在', 'NOT_FOUND');
  if (row.status !== 'pending') throw new RequestError(409, '该申请已处理过', 'ALREADY_REVIEWED');

  /**
   * 管理员改规格（v3：可以「16 卡改成 8 卡再通过」）。
   *
   * **必须放在批准快照构造之前** —— 否则快照拍的是原申请规格，
   * 管理员改成 1 卡后，快照和 PAI 请求仍是 8 卡（复审发现的缺陷）。
   *
   * 两道校验：
   *   ① 准入（路径 / 时长）不合规 → 直接拒绝，审批状态不变（仍 pending）
   *   ② 写回申请单，使后续快照与提交都以新规格为准
   */
  /**
   * 管理员改规格（v3：可以「16 卡改成 8 卡再通过」）。
   *
   * **这里只做校验，不写库。** 写库必须进事务（复审要求）——
   * 否则「改规格成功、但审批写失败」会留下被改过却没批的申请单，
   * 管理员再打开时看到的是自己没确认过的规格。
   *
   * 校验提前做的好处：不合规的改动在**开事务之前**就拒绝，
   * 不占用写锁、也不产生任何需要回滚的中间状态。
   */
  let pendingOverride = null;
  if (override && status === 'approved') {
    const patched = {
      replicas: Number(override.replicas), gpu: Number(override.gpu),
      cpu: Number(override.cpu), memory: Number(override.memory),
      hours: override.hours == null ? null : Number(override.hours),
      outputPath: override.outputPath ?? row.output_path,
      /* v3：审批人可以直接修最终规格里的「跑什么」——镜像、模板、命令、输入子路径 */
      image: override.image !== undefined ? String(override.image).trim() : String(row.image || '').trim(),
      templateId: override.templateId !== undefined ? String(override.templateId).trim() : String(row.template_id || '').trim(),
      command: override.command !== undefined ? String(override.command).trim() : String(row.command || '').trim(),
      inputPath: override.inputPath !== undefined ? String(override.inputPath).trim() : String(row.input_path || '').trim(),
    };
    const guard = checkAdmission({
      outputPath: patched.outputPath,
      runningMinutes: patched.hours != null ? patched.hours * 60 : null,
    });
    if (!guard.ok) {
      throw new RequestError(400, `改后的规格未通过准入：${guard.blockers[0].reason}`, 'OVERRIDE_INVALID');
    }
    if (!patched.image && !patched.templateId) {
      throw new RequestError(400, '改后的规格缺少镜像或训练模板，无法执行。', 'OVERRIDE_INVALID');
    }
    if (!patched.command) {
      throw new RequestError(400, '改后的规格缺少启动命令，无法执行。', 'OVERRIDE_INVALID');
    }
    pendingOverride = patched;
  }

  const reviewedAt = Math.floor(Date.now() / 1000);

  /**
   * **批准快照**（v3 派单核心）。
   *
   * 批准这一刻把「最终规格」固化下来，提交时只认它，不认申请单当前字段 ——
   * 否则批准后有人改了 image/command，提交出去的就不是管理员批的那份。
   *
   * 快照含：镜像、命令、挂载 ID、输入/输出路径、卡数/CPU/内存/时长、规格版本。
   */
  /**
   * 批准时写入有效期（reviewed_at + 24h）。
   * 驳回不写 —— 驳回的申请不需要过期，它本身已经终态。
   */
  const expiresAt = status === 'approved' ? computeExpiresAt(reviewedAt) : null;
  /**
   * **同一事务里**：写批准快照与审批状态 + 领取提交记录（v3 复审要求）。
   *
   * 为什么必须同事务：
   *   · 只写审批不领提交 → 看起来批了，实际没有提交记录，界面显示「已批准·未提交」
   *   · 只领提交不写审批 → 有一条 submitting 记录但申请还是 pending，对账无从下手
   * 两种情况都是「半条状态」，事后很难判断发生了什么。
   *
   * `claimSubmission` 靠数据库的部分唯一索引拦截并发：
   * 双击 / 跨版本并发都只有一个能拿到，另一个在事务内抛错 → 整个事务回滚。
   */
  /**
   * 客户端携带的规格版本（可选）。
   *
   * 有值时会在事务内与库里当前 `spec_version` 比对 ——
   * 不一致说明「预检之后有人改了规格」，此时批准下去批的不是看到的那份。
   * 不传则跳过这道检查（兼容旧调用方与单测）。
   */
  const expectedVersion = expectedSpecVersion;

  const willCreate = status === 'approved' && Boolean(createScope);
  let claimedSubmission = null;
  /** 批准快照：在事务内按 override 之后的值构造，事务外创建时用它 */
  let approvalSnapshot = null;
  /** 申请时/当次解析的作业配额快照（无 gpu_type 的旧单/旧待审批行用当次默认配额） */
  let snapQuotaId = '';
  let snapGpuType = '';
  let snapApplicable = true;
  try {
    await withTransaction(async (db) => {
        /**
         * **先读后写**（复审要求）。顺序必须是：
         *   ① 条件读：仍是 pending 且版本匹配 → 否则整笔回滚
         *   ② 应用规格变更（override）
         *   ③ 构造批准快照（基于 override 之后的真实值）
         *   ④ 写审批状态与快照
         *   ⑤ 领取提交记录（唯一约束拦并发）
         * 之前是先 UPDATE 再 SELECT，那个顺序下「并发第二个请求」会先覆盖状态、
         * 再发现自己不该做 —— 状态已经被改脏了。
         */
        const cur = (await db.all(
          "SELECT * FROM app_requests WHERE id = ? AND status = ?", String(id), "pending",
        ))?.[0];
        if (!cur) {
          throw new RequestError(409, "该申请已被处理或不存在，请刷新后再看。", "ALREADY_REVIEWED");
        }
        if (expectedVersion != null && Number(cur.spec_version) !== Number(expectedVersion)) {
          throw new RequestError(409, "规格已被他人修改，请重新预检后再审批。", "SPEC_VERSION_CONFLICT");
        }

        // ── 作业配额快照（多配额守卫；单配额恒等不误伤） ────────────────────
        const currentDefaultQuota = readQuotaConfig(process.env).defaultQuota || '';
        if (cur.quota_id && currentDefaultQuota && String(cur.quota_id) !== currentDefaultQuota) {
          throw new RequestError(409,
            `平台配额配置已变更，请重新提交申请（申请时配额 ${cur.quota_id}，当前默认配额 ${currentDefaultQuota}）`,
            'QUOTA_CONFIG_CHANGED');
        }
        snapQuotaId = String(cur.quota_id || '').trim();
        snapGpuType = String(cur.gpu_type || '').trim();
        if (!snapQuotaId) {
          // 旧待审批行：补写当次解析的默认配额（不是猜）；旧终态行不走这里
          snapQuotaId = currentDefaultQuota;
          snapGpuType = snapQuotaId ? await resolveQuotaGpuType({ quotaId: snapQuotaId }) : '';
          await db.run(
            'UPDATE app_requests SET quota_id = ?, gpu_type = ? WHERE id = ?',
            snapQuotaId || null, snapGpuType || null, String(id),
          );
        } else if (!snapGpuType) {
          snapGpuType = await resolveQuotaGpuType({ quotaId: snapQuotaId });
          if (snapGpuType) await db.run('UPDATE app_requests SET gpu_type = ? WHERE id = ?', snapGpuType, String(id));
        }
        snapApplicable = priorityApplicableForSnapshot({ quotaId: snapQuotaId, gpuType: snapGpuType });
        if (pendingOverride) {
          await db.run(
            "UPDATE app_requests SET replicas = ?, gpu = ?, cpu = ?, memory = ?, hours = ?, output_path = ?, image = ?, template_id = ?, command = ?, input_path = ? WHERE id = ?",
            pendingOverride.replicas, pendingOverride.gpu, pendingOverride.cpu, pendingOverride.memory,
            pendingOverride.hours, pendingOverride.outputPath ? String(pendingOverride.outputPath) : null,
      pendingOverride.image, pendingOverride.templateId, pendingOverride.command, pendingOverride.inputPath, String(id),
          );
          Object.assign(cur, {
      image: pendingOverride.image, template_id: pendingOverride.templateId,
      command: pendingOverride.command, input_path: pendingOverride.inputPath,
            replicas: pendingOverride.replicas, gpu: pendingOverride.gpu, cpu: pendingOverride.cpu,
            memory: pendingOverride.memory, hours: pendingOverride.hours, output_path: pendingOverride.outputPath,
          });
        }
        /**
         * 审批阶段静态档位上限（与提交/创建同口径）：override 后也可能超限；
         * 在写快照前拦截，避免批准一份创建阶段必然被拒的超限规格。
         * 动态占用复核仍在创建路径（fail-closed）。
         */
        if (status === 'approved' && snapApplicable) {
          const curLevel = PRIORITY_LEVELS.includes(cur.priority_level) ? cur.priority_level : DEFAULT_PRIORITY_LEVEL;
          const curCards = (Number(cur.replicas) || 1) * (Number(cur.gpu) || 0);
          const capCheck = checkZoneAdmission({ priorityLevel: curLevel, requestedCards: curCards });
          if (!capCheck.ok) {
            const b = capCheck.blockers[0];
            throw new RequestError(400, b.reason, b.rule === 'R2' ? 'P0_CAPACITY_EXCEEDED' : 'NORMAL_POOL_CAPACITY_EXCEEDED');
          }
        }

        /**
         * AI 意见引用校验（E）：存在 + 属于本申请 + spec_version 一致 + 最终规格 input_hash 一致。
         * 必须放在 override 应用之后（比较的是最终审批快照的输入）。
         */
        let validatedAdviceId = null;
        if (adviceId) {
          const runRow = await db.get('SELECT * FROM app_request_advice_runs WHERE id = ?', String(adviceId));
          if (!runRow || String(runRow.request_id) !== String(id)) {
            throw new RequestError(400, 'AI 意见快照不存在或不属于该申请，不能引用。', 'ADVICE_INVALID');
          }
          if (Number(runRow.spec_version) !== Number(cur.spec_version || 0)) {
            throw new RequestError(409, 'AI 意见对应旧规格，已失效，请重新运行 AI 复核后再审批。', 'ADVICE_SPEC_MISMATCH');
          }
          const finalHash = adviceInputHash({
            title: cur.title, purpose: cur.purpose, replicas: cur.replicas, gpu: cur.gpu,
            cpu: cur.cpu, memory: cur.memory, hours: cur.hours, outputPath: cur.output_path,
          });
          if (String(runRow.input_hash || '') !== finalHash) {
            throw new RequestError(409, 'AI 意见对应的规格输入与本次审批规格不一致（可能改过 draft/override），请重新运行 AI 复核。', 'ADVICE_INPUT_MISMATCH');
          }
          validatedAdviceId = String(runRow.id);
        }
        /**
         * 快照必须基于 **`cur`**（override 已应用的值），不是 `row`（原始申请）。
         * 用 `row` 就会出现「申请 8 卡、改成 1 卡通过，快照仍记 8 卡」——
         * 复审发现的就是这个。
         */
        approvalSnapshot = status === 'approved' ? {
          image: String(cur.image || '').trim(),
          templateId: String(cur.template_id || '').trim(),
          command: String(cur.command || '').trim(),
          mountIds: (() => { try { return JSON.parse(cur.mount_ids || '[]'); } catch { return []; } })(),
          inputPath: String(cur.input_path || '').trim(),
          outputPath: String(cur.output_path || '').trim(),
          replicas: Number(cur.replicas) || 1,
          gpu: Number(cur.gpu) || 0,
          cpu: Number(cur.cpu) || 0,
          memory: Number(cur.memory) || 0,
          hours: cur.hours == null ? null : Number(cur.hours),
          specVersion: Number(cur.spec_version) || 0,
          /**
           * 优先级等级（v0.4 R5）：**必须进快照**。
           *
           * P0 是唯一能进 16 卡区的依据，创建时按快照取值、不读申请单当前值 ——
           * 否则批准后有人把 P1 改成 P0，就能拿到一个未经审批的 16 卡区资格。
           */
          priorityLevel: PRIORITY_LEVELS.includes(cur.priority_level)
            ? cur.priority_level : DEFAULT_PRIORITY_LEVEL,
          /** 审批时引用的 AI 意见快照 id（未引用为 null） */
          adviceId: validatedAdviceId,
          /** 档位策略机器字段（D8：不存中文文案，展示层映射） */
          priorityPolicy: snapApplicable ? 'GP7V' : 'none',
          quotaId: snapQuotaId || null,
          quotaGpuType: snapGpuType || '',
          zone: snapApplicable
            ? (PRIORITY_LEVELS.includes(cur.priority_level) && cur.priority_level === 'P0' ? 'p0' : 'normal')
            : null,
          capCards: snapApplicable
            ? (PRIORITY_LEVELS.includes(cur.priority_level) && cur.priority_level === 'P0' ? P0_MAX_REQUEST_CARDS : NORMAL_POOL_CARDS)
            : null,
          /** 快照自身的口径标记，便于以后排查「这条是按哪版逻辑拍的」 */
          snapshotOf: 'approval',
          takenAt: reviewedAt,
        } : null;
        await db.run(
          "UPDATE app_requests SET status = ?, reviewer_id = ?, review_note = ?, reviewed_at = ?, expires_at = ?, approved_spec = ? WHERE id = ?",
          status, String(reviewer.id), String(note || "").slice(0, 300), reviewedAt, expiresAt,
          approvalSnapshot ? JSON.stringify(approvalSnapshot) : null, String(id),
        );
        {
              await appendRequestEvent({
            requestId: String(id), action: status === 'approved' ? 'approve' : 'reject',
            actorId: reviewer.id, actorName: reviewer.displayName || reviewer.username || reviewer.name || '',
            note: String(note || ''), fromStatus: 'pending', toStatus: status,
            adviceId: validatedAdviceId,
            db,
          });
        }
        if (willCreate) {
          const { claimSubmission } = await import("./submissions.js");
          claimedSubmission = await claimSubmission({
            requestId: String(id),
            specVersion: Number(cur.spec_version) || 0,
            clientToken: `${id}:${Number(cur.spec_version) || 0}:${reviewedAt}`,
            db,
          });
        }
    });
  } catch (err) {
    // 领取失败（已有活跃提交）= 拒绝本次审批动作，审批状态保持 pending
    if (err?.code === 'PENDING_SUBMISSION' || err?.code === 'SUBMISSION_ERROR') {
      throw new RequestError(409, err.message, err.code);
    }
    throw err;
  }

  /**
   * 批准 → 真实创建（A2）。
   *
   * 只在「批准」且传入了创建范围时才创建：
   *   · 驳回不创建
   *   · 没传 createScope（比如单测、或创建开关关闭）时只记审批，不创建 ——
   *     这样审批流程本身永远可用，不会因为创建能力没配好就整个卡住
   */
  if (willCreate && claimedSubmission) {
    // 分区占用复核 + 创建 + 占用回写 串行化：并发审批只有一个能看到上一个的占用结果
    const prevCreation = creationZoneChain;
    let releaseCreation = () => {};
    creationZoneChain = new Promise((resolve) => { releaseCreation = resolve; });
    await prevCreation.catch(() => {});
    try {
    /**
     * 创建前的过期防御检查。
     *
     * **说明：在 `reviewRequest` 里这一支当前不可达** —— 上面的守卫要求
     * `row.status === 'pending'`，刚批准的申请 expires_at = now + 24h，永远不过期。
     *
     * 保留它是因为：`createScope` 是唯一的真实创建入口，将来若把「创建」从
     * 「审批」里拆出来（比如允许对已批准单单独点创建），这里就是那道闸。
     * 现在它做的是「万一有人绕过守卫直接走到创建」时的最后一道检查。
     *
     * 真正生效的过期处置在 `expireApprovals()`：把过期的 approved 置为 expired，
     * 使其不再是 approved，自然也就不能再被创建。
     */
    const fresh = (await getDb().all('SELECT * FROM app_requests WHERE id = ?', String(id)))?.[0] || row;
    if (isApprovalExpired({ ...fresh, status: 'approved' })) {
      throw new RequestError(409,
        '审批已超过 24 小时有效期，请重新提交申请（或由管理员重新审批）。',
        'APPROVAL_EXPIRED');
    }
    /**
     * 按**批准快照**创建（不是按申请单当前字段）。
     * 缺镜像/命令会在调 PAI 之前抛 SPEC_INCOMPLETE，不会回落默认值。
     */
    /**
     * **动态分区校验（v0.4 R2/R3）：在占用 + 本次 ≤ 容量。**
     *
     * 申请阶段只做了静态天花板（本次 ≤ 容量）；这里补上「已有占用」这一半，
     * 否则 P0 区可以被两个 16 卡任务各建一次、合计 32 卡 —— 规则等于没兑现。
     *
     * **fail-closed**：查询失败就拒绝创建。两个区都不例外，因为
     * 「常规池溢出」平台同样不会拦（80 + 8 DSW = 88 ≤ 96 仍会被接受），
     * 它只会安静吃掉 P0 区储备，而那正是 R2 禁止的事。
     * 校验点在创建而非提交，所以 fail 的代价是「这次创建被拒、稍后重试」，
     * 不是「提不了申请」。
     */
    /** 动态分区校验失败时回滚审批（与创建失败回滚一致：不能留在 approved 无创建） */
    const settleZoneFailure = async (code, message) => {
      const { settleFailed } = await import('./submissions.js');
      await settleFailed(claimedSubmission.id, { code, text: message });
      await getDb().run(
        "UPDATE app_requests SET status = 'pending', reviewer_id = NULL, reviewed_at = NULL,"
        + " approved_spec = NULL, expires_at = NULL, create_error = ? WHERE id = ?",
        message, String(id),
      );
      await appendRequestEvent({
        requestId: String(id), action: 'rollback', actorId: reviewer?.id || null,
        actorName: reviewer?.displayName || reviewer?.username || '系统',
        note: message, fromStatus: 'approved', toStatus: 'pending',
        errorCode: code, errorMessage: message,
      });
    };
    if (snapApplicable) {
      const snapLevel = (approvalSnapshot && approvalSnapshot.priorityLevel)
        || DEFAULT_PRIORITY_LEVEL;
      const snapCards = ((approvalSnapshot && approvalSnapshot.replicas) || 1)
        * ((approvalSnapshot && approvalSnapshot.gpu) || 0);
      const { listQuotaWorkloads } = await import('../pai/quota.js');
      const { credentialsFromEnv } = await import('../pai/live.js');
      /**
       * `createScope.zoneUsage` 是**测试注入点**：给一个已解析好的占用快照，
       * 就不去查 PAI。生产路径不传它（路由只从环境构造 createScope），
       * 所以「跳过校验」这件事在生产上不可达 —— 它不是开关，是一个依赖。
       */
      const injected = createScope && typeof createScope.zoneUsage === 'object'
        && createScope.zoneUsage !== null ? createScope.zoneUsage : null;
      const usage = injected || await resolveZoneUsage({
        listWorkloads: async () => {
          const r = await listQuotaWorkloads({
            credentials: credentialsFromEnv(),
            regionId: process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu',
            workspaceId: process.env.OPENLOG_PAI_JOB_WORKSPACE || process.env.OPENLOG_PAI_WORKSPACE || '',
            quotaId: process.env.OPENLOG_PAI_QUOTA || '',
            pageSize: 100,
            timeoutMs: 20000,
          });
          if (r && r.ok === false) throw new Error(r.error || '列举任务失败');
          return r?.workloads || [];
        },
      });

      if (!usage.ok) {
        // fail-closed：核实不了就不建；失败要回滚审批（不能留在 approved 无创建）
        const msg = formatZoneUnverified(snapLevel, usage.error);
        await settleZoneFailure('ZONE_USAGE_UNVERIFIED', msg);
        throw new RequestError(409, msg, 'ZONE_USAGE_UNVERIFIED');
      }

      const zoneCheck = checkZoneAdmission({
        priorityLevel: snapLevel,
        requestedCards: snapCards,
        p0InUseCards: usage.p0InUseCards,
        normalInUseCards: usage.normalInUseCards,
      });
      if (!zoneCheck.ok) {
        const code = snapLevel === 'P0' ? 'P0_ZONE_FULL' : 'NORMAL_POOL_FULL';
        const msg = formatZoneBlock(zoneCheck.blockers[0], {
          priorityLevel: snapLevel, requestedCards: snapCards, usage,
        });
        await settleZoneFailure(code, msg);
        throw new RequestError(409, msg, code);
      }
    }

    const { settleSubmitted, settleFailed, settleUnconfirmed } = await import('./submissions.js');
    const snapshot = approvalSnapshot
      || (() => { try { return JSON.parse(fresh.approved_spec || 'null'); } catch { return null; } })();
    const created = await createForAcceptedSpec(snapshot, fresh, createScope).catch((err) => ({
      ok: false,
      code: err?.code,
      error: String(err?.message || err),
    }));
    if (created?.ok) {
      const workloadId = created.body?.JobId || created.body?.jobId || '';
      /**
       * 先结算提交记录（条件更新：已确认的不被迟到响应覆盖），再回写申请单。
       * 缺 JobId 会被 settleSubmitted 转成 unconfirmed —— 那种情况**不写 workload_id**，
       * 否则会留下「有 JobId 字段但实际没拿到」的假记录。
       */
      const settled = await settleSubmitted(claimedSubmission.id, workloadId);
      if (settled.state === 'submitted') {
        await getDb().run(
          'UPDATE app_requests SET workload_id = ?, create_error = NULL WHERE id = ?',
          String(settled.workloadId || workloadId), String(id),
        );
        {
              await appendRequestEvent({
            requestId: String(id), action: 'create_ok', actorId: reviewer?.id || null,
            actorName: reviewer?.displayName || reviewer?.username || '系统',
            toStatus: 'approved', workloadId: String(settled.workloadId || workloadId),
          });
        }
      } else {
        await getDb().run(
          'UPDATE app_requests SET create_error = ? WHERE id = ?',
          '云端返回成功但没有 JobId，已转待确认，需对账', String(id),
        );
        {
              await appendRequestEvent({
            requestId: String(id), action: 'create_fail', actorId: reviewer?.id || null,
            actorName: reviewer?.displayName || reviewer?.username || '系统',
            note: '云端返回成功但没有 JobId，已转待确认，需对账', errorCode: 'UNCONFIRMED',
          });
        }
      }
    } else {
      /**
       * 创建失败 → **回滚审批状态**。
       *
       * 派单要求「创建失败必须回滚」：否则申请人看到「已批准」却永远等不到资源，
       * 而管理员以为已经批过了。
       */
      const reason = String(created?.error || '创建失败').slice(0, 300);
      /**
       * 区分两种失败（v3 要求）：
       *   · SPEC_INCOMPLETE / INVALID_SPEC / CREATE_DISABLED / MOUNT_UNAVAILABLE / NO_JOB_WORKSPACE
       *     → **明确未受理**，结算为 failed，允许按原批准版本重试
       *   · 其它（超时、网络中断、5xx 未知）
       *     → **结果待确认**，结算为 unconfirmed，必须先对账、禁止重发
       */
      const definitelyNotAccepted = [
        'SPEC_INCOMPLETE', 'INVALID_SPEC', 'CREATE_DISABLED', 'MOUNT_UNAVAILABLE', 'NO_JOB_WORKSPACE',
      ].includes(String(created?.code || ''));
      if (definitelyNotAccepted) {
        await settleFailed(claimedSubmission.id, { code: created?.code || '', text: reason });
      } else {
        await settleUnconfirmed(claimedSubmission.id, { code: created?.code || 'UNKNOWN', text: reason });
      }
      await getDb().run(
        /**
         * 回滚必须连**批准快照与有效期**一起清掉。
         *
         * 只清 status 会留下「一条 pending 的申请带着上一轮的 approved_spec」——
         * publicRequest 会把那个快照吐给前端，界面看起来像「批过但没成」；
         * expires_at 残留同理，虽然 isApprovalExpired 要求 status='approved' 才生效，
         * 但留着是纯粹的误导。
         */
        "UPDATE app_requests SET status = 'pending', reviewer_id = NULL, reviewed_at = NULL,"
        + " approved_spec = NULL, expires_at = NULL, create_error = ? WHERE id = ?",
        reason, String(id),
      );
      {
          await appendRequestEvent({
          requestId: String(id), action: 'rollback', actorId: reviewer?.id || null,
          actorName: reviewer?.displayName || reviewer?.username || '系统',
          note: reason, fromStatus: 'approved', toStatus: 'pending',
          errorCode: String(created?.code || ''), errorMessage: reason,
        });
      }
      const failed = await getDb().all('SELECT * FROM app_requests WHERE id = ?', String(id));
      return {
        ...publicRequest(failed?.[0]),
        createFailed: true,
        createError: reason,
      };
      }
    } finally {
      releaseCreation();
    }
  }

  const after = await getDb().all('SELECT * FROM app_requests WHERE id = ?', String(id));
  return publicRequest(after?.[0]);
}

/**
 * 把「已处理」的申请标记为已读。
 *
 * 为什么落库而不是存 localStorage：换台设备、换个浏览器也该知道批没批。
 * 这是审批结果的告知状态，属于业务事实，不是本机偏好。
 */
export async function markSeen(user, ids) {
  if (!isDbReady()) return 0;
  const list = (Array.isArray(ids) ? ids : []).map(String).filter(Boolean).slice(0, 100);
  if (!list.length) return 0;
  const now = Math.floor(Date.now() / 1000);
  let n = 0;
  for (const id of list) {
    const r = await getDb().run(
      "UPDATE app_requests SET user_seen_at = ? WHERE id = ? AND user_id = ? AND user_seen_at IS NULL AND status <> 'pending'",
      now, id, String(user.id),
    );
    n += Number(r?.changes) || 0;
  }
  return n;
}

/** 申请人撤回（仅本人 + 仅待审）—— 软删除：保留申请行，状态置 withdrawn。 */
export async function withdrawRequest(user, id) {
  return withTransaction(async (db) => {
    const rows = await db.all('SELECT * FROM app_requests WHERE id = ?', String(id || ''));
    const row = rows?.[0];
    if (!row) throw new RequestError(404, '申请不存在', 'NOT_FOUND');
    if (row.user_id !== String(user.id)) throw new RequestError(403, '只能撤回自己的申请', 'FORBIDDEN');
    if (row.status !== 'pending') throw new RequestError(409, '已处理的申请不能撤回', 'ALREADY_REVIEWED');
    const upd = await db.run(
      "UPDATE app_requests SET status = 'withdrawn' WHERE id = ? AND status = 'pending'",
      String(id),
    );
    if (!(Number(upd?.changes) > 0)) {
      throw new RequestError(409, '该申请已处理，撤回未生效，请刷新', 'ALREADY_REVIEWED');
    }
    await appendRequestEvent({
      requestId: String(id), action: 'withdraw', actorId: user.id,
      actorName: user.displayName || user.username || '', fromStatus: 'pending', toStatus: 'withdrawn',
      db,
    });
    return true;
  });
}

export { findById };
