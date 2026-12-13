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
import { getDb, isDbReady } from '../db/index.js';
import { findById } from './users.js';
import { checkAdmission } from '../pai/admission.js';

export class RequestError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || 'INVALID';
  }
}

/** 单次申请的上限：与高速通道 32 卡上限对齐，避免一眼就知道填不出结果的单子 */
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
  const expires = Number(row.expires_at)
    || computeExpiresAt(row.reviewed_at)
    || 0;
  if (!expires) return false;
  return Number(nowSeconds) >= expires;
}

const MAX_CARDS = 32;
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
    status: ['pending', 'approved', 'rejected', 'expired'].includes(row.status) ? row.status : 'pending',
    reviewerId: row.reviewer_id || null,
    reviewNote: row.review_note || '',
    createdAt: Number(row.created_at) || null,
    reviewedAt: Number(row.reviewed_at) || null,
    /**
     * 审批结果是否已被告知本人。
     *
     * 只对「已处理」的单有意义：待审的单没有结果可看。
     * 为 null 表示申请人还没看过结果 —— 前端据此显示提示。
     */
    unseen: row.status !== 'pending' && row.user_seen_at == null,
    /** 批准后真实创建出来的 DLC 任务 ID；为空表示还没创建或创建失败 */
    workloadId: row.workload_id || null,
    /** 创建失败的原因（审批已回滚时保留，便于排查） */
    createError: row.create_error || '',
    /** 申请人声明的输出路径（P1-2 硬门禁要求） */
    outputPath: row.output_path || '',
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
  const hours = input.hours == null || input.hours === ''
    ? null : toInt(input.hours, 1, 240, '预计时长（小时）');

  if (replicas * gpu > MAX_CARDS) {
    throw new RequestError(400, `单次申请最多 ${MAX_CARDS} 卡（当前 ${replicas * gpu} 卡）`, 'TOO_MANY_CARDS');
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
    `INSERT INTO app_requests (id, user_id, org_id, title, purpose, replicas, gpu, cpu, memory, hours, priority, output_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, String(user.id), verdict.org ? verdict.org.id : null, title, purpose,
    replicas, gpu, cpu, memory, hours, input.priority ? 1 : 0,
    String(input.outputPath || '').trim() || null,
  );
  const rows = await getDb().all('SELECT * FROM app_requests WHERE id = ?', id);
  return publicRequest(rows?.[0], { userName: user.username, orgName: verdict.org?.name || '' });
}

/** 列表：本人看自己的；root 看全部 */
export async function listRequests(user, { status = '' } = {}) {
  if (!isDbReady()) return [];
  const where = [];
  const params = [];
  if (user.role !== 'root') {
    where.push('r.user_id = ?');
    params.push(String(user.id));
  }
  if (['pending', 'approved', 'rejected', 'expired'].includes(status)) {
    where.push('r.status = ?');
    params.push(status);
  }
  const sql = `SELECT r.*, u.username AS user_name, o.name AS org_name
    FROM app_requests r
    LEFT JOIN app_users u ON u.id = r.user_id
    LEFT JOIN app_orgs o ON o.id = r.org_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY r.created_at DESC LIMIT 200`;
  const rows = await getDb().all(sql, ...params);
  return (rows || []).map((r) => publicRequest(r, { userName: r.user_name, orgName: r.org_name }));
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
async function createForRequest(request, scope) {
  const { createJob } = await import('../pai/dlc.js');
  // 申请单里存的规格直接转成创建参数
  const spec = {
    displayName: `openlog-${String(request.title || 'job').slice(0, 40)}-${String(request.id).slice(0, 8)}`,
    image: process.env.OPENLOG_PAI_SMOKE_IMAGE
      || 'ai-bit-acr-registry-vpc.cn-wulanchabu.cr.aliyuncs.com/ai-repo/train_mirror:ppu-train-261130',
    command: request.command || 'sleep 60',
    gpuPerWorker: request.gpu,
    workers: request.replicas,
    cpuPerWorker: request.cpu,
    memoryPerWorker: `${request.memory}Gi`,
    maxRunningMinutes: request.hours ? request.hours * 60 : undefined,
    workspaceId: scope.workspaceId,
  };
  return createJob({ ...scope, spec, allowCreate: true });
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
  const rows = await getDb().all("SELECT id, status, reviewed_at, expires_at FROM app_requests WHERE status = 'approved'");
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
      "UPDATE app_requests SET status = 'expired', expires_at = COALESCE(expires_at, ?) WHERE id = ? AND status = 'approved'",
      computeExpiresAt((await getDb().all('SELECT reviewed_at FROM app_requests WHERE id = ?', id))?.[0]?.reviewed_at) || nowSeconds,
      id,
    );
  }
  return { scanned: rows.length, expired: targets.length, ids: targets };
}

export async function reviewRequest(reviewer, id, { status, note = '', createScope = null, override = null } = {}) {
  if (reviewer.role !== 'root') {
    throw new RequestError(403, '只有 root 能审批算力申请', 'FORBIDDEN');
  }
  if (!['approved', 'rejected'].includes(status)) {
    throw new RequestError(400, '审批结果只能是 approved 或 rejected', 'INVALID_STATUS');
  }
  const rows = await getDb().all('SELECT * FROM app_requests WHERE id = ?', String(id || ''));
  const row = rows?.[0];
  if (!row) throw new RequestError(404, '申请不存在', 'NOT_FOUND');
  if (row.status !== 'pending') throw new RequestError(409, '该申请已处理过', 'ALREADY_REVIEWED');

  const reviewedAt = Math.floor(Date.now() / 1000);
  /**
   * 批准时写入有效期（reviewed_at + 24h）。
   * 驳回不写 —— 驳回的申请不需要过期，它本身已经终态。
   */
  const expiresAt = status === 'approved' ? computeExpiresAt(reviewedAt) : null;
  await getDb().run(
    'UPDATE app_requests SET status = ?, reviewer_id = ?, review_note = ?, reviewed_at = ?, expires_at = ? WHERE id = ?',
    status, String(reviewer.id), String(note || '').slice(0, 300), reviewedAt, expiresAt, String(id),
  );

  /**
   * 管理员改规格（B 的要求：可以「16 卡改成 8 卡再通过」）。
   *
   * 关键：**改完必须重新跑准入**，不能用原申请时的结论。
   * 这里再跑一次 checkAdmission，不合规就拒绝，不让它带着坏规格进创建。
   */
  if (override && status === 'approved') {
    const patched = {
      replicas: Number(override.replicas), gpu: Number(override.gpu),
      cpu: Number(override.cpu), memory: Number(override.memory),
      hours: override.hours == null ? null : Number(override.hours),
      outputPath: override.outputPath ?? row.output_path,
    };
    const guard = checkAdmission({
      outputPath: patched.outputPath,
      runningMinutes: patched.hours != null ? patched.hours * 60 : null,
    });
    if (!guard.ok) {
      throw new RequestError(400, `改后的规格未通过准入：${guard.blockers[0].reason}`, 'OVERRIDE_INVALID');
    }
    // 写回申请单：管理员批准的就是这个规格，后续创建与审计都按它
    await getDb().run(
      'UPDATE app_requests SET replicas = ?, gpu = ?, cpu = ?, memory = ?, hours = ?, output_path = ? WHERE id = ?',
      patched.replicas, patched.gpu, patched.cpu, patched.memory,
      patched.hours, patched.outputPath ? String(patched.outputPath) : null, String(id),
    );
    Object.assign(row, {
      replicas: patched.replicas, gpu: patched.gpu, cpu: patched.cpu,
      memory: patched.memory, hours: patched.hours, output_path: patched.outputPath,
    });
  }

  /**
   * 批准 → 真实创建（A2）。
   *
   * 只在「批准」且传入了创建范围时才创建：
   *   · 驳回不创建
   *   · 没传 createScope（比如单测、或创建开关关闭）时只记审批，不创建 ——
   *     这样审批流程本身永远可用，不会因为创建能力没配好就整个卡住
   */
  if (status === 'approved' && createScope) {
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
    const created = await createForRequest(row, createScope).catch((err) => ({
      ok: false, error: String(err?.message || err),
    }));
    if (created?.ok) {
      const workloadId = created.body?.JobId || created.body?.jobId || '';
      await getDb().run(
        'UPDATE app_requests SET workload_id = ?, create_error = NULL WHERE id = ?',
        String(workloadId), String(id),
      );
    } else {
      /**
       * 创建失败 → **回滚审批状态**。
       *
       * 派单要求「创建失败必须回滚」：否则申请人看到「已批准」却永远等不到资源，
       * 而管理员以为已经批过了。
       */
      const reason = String(created?.error || '创建失败').slice(0, 300);
      await getDb().run(
        "UPDATE app_requests SET status = 'pending', reviewer_id = NULL, reviewed_at = NULL, create_error = ? WHERE id = ?",
        reason, String(id),
      );
      const failed = await getDb().all('SELECT * FROM app_requests WHERE id = ?', String(id));
      return {
        ...publicRequest(failed?.[0]),
        createFailed: true,
        createError: reason,
      };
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

/** 申请人撤回（仅本人 + 仅待审） */
export async function withdrawRequest(user, id) {
  const rows = await getDb().all('SELECT * FROM app_requests WHERE id = ?', String(id || ''));
  const row = rows?.[0];
  if (!row) throw new RequestError(404, '申请不存在', 'NOT_FOUND');
  if (row.user_id !== String(user.id)) throw new RequestError(403, '只能撤回自己的申请', 'FORBIDDEN');
  if (row.status !== 'pending') throw new RequestError(409, '已处理的申请不能撤回', 'ALREADY_REVIEWED');
  await getDb().run('DELETE FROM app_requests WHERE id = ?', String(id));
  return true;
}

export { findById };
