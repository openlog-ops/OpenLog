/**
 * 认证与用户管理路由。
 *
 * 端点分工：
 *   POST /api/auth/login          用户名 + 密码登录 → 会话 token
 *   POST /api/auth/logout         登出（自包含 token 无法服务端撤销，这里只是前端清理）
 *   GET  /api/auth/me             当前登录身份与角色（前端据此渲染菜单/按钮）
 *   POST /api/auth/password       改自己的密码
 *   GET  /api/auth/users          用户列表（admin）
 *   POST /api/auth/users          建用户（admin）
 *   PUT  /api/auth/users/:id      改用户（admin）
 *   DELETE /api/auth/users/:id    删用户（admin）
 *
 * 登录端点必须公开（在 PUBLIC_PATHS 里），其余走全局鉴权。
 */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import {
  listUsers, createUser, updateUser, deleteUser, findById, verifyPassword,
  hashPassword, publicUser, UserError, ROLES,
} from '../auth/users.js';
import { login, forgetUser, forgetAll } from '../auth/session.js';
import { getDb, isDbReady } from '../db/index.js';
import {
  listOrgs, createOrg, updateOrg, deleteOrg,
  listCustomRoles, createCustomRole, updateCustomRole, deleteCustomRole,
  listBuiltinOverrides, setBuiltinOverride, clearBuiltinOverride,
  OrgError,
} from '../auth/orgs.js';
import { PERMISSIONS, PERMISSION_GROUPS, BUILTIN_ROLES, resolvePermissions } from '../auth/permissions.js';
import {
  canApply, createRequest, listRequests, requestCounts, reviewRequest, withdrawRequest, markSeen,
  expireApprovals, RequestError,
} from '../auth/requests.js';
import { checkSpec, nearestPreset, modelFacts, adviseWithModel, PRESETS, ADVISE_PROMPT_VERSION } from '../auth/advise.js';
import { appendAdviceRun, listAdviceRuns, getAdviceRun, referencedAdviceIdOf, adviceInputHash } from './advice-runs.js';
import { checkAdmission } from '../pai/admission.js';
import { buildPriorityRules, resolveQuotaGpuType } from '../pai/priority-rules.js';
import { resolveQuota } from '../pai/quota-resolve.js';
import { listVisibleMounts } from './mounts.js';
import { estimateWait, describeWait } from '../pai/wait-estimate.js';

import { isDemoMode } from '../demo/mode.js';

/** 组织/角色的错误同样带 status */
function sendOrgError(res, err) {
  if (err instanceof RequestError) return res.status(err.status).json({ error: err.message, code: err.code });
  if (err instanceof OrgError) return res.status(err.status).json({ error: err.message, code: err.code });
  if (err instanceof UserError) return res.status(err.status).json({ error: err.message, code: err.code });
  throw err;
}

/**
 * 前端构建标识 = client/dist/index.html 的 mtime（毫秒）。
 *
 * 每次 `npm run build` 都会重写该文件，所以它能反映「服务端手上的页面版本」。
 * 读不到（未构建/仅 API 部署）时返回 null，前端就不会误报「有新版本」。
 */
let buildIdCache = { at: 0, id: null };
function clientBuildId() {
  const now = Date.now();
  if (now - buildIdCache.at < 30_000) return buildIdCache.id;
  let id = null;
  try {
    // ESM 模块没有 require：用文件顶部已导入的 fs/path
    const file = path.join(process.cwd(), 'client', 'dist', 'index.html');
    id = String(fs.statSync(file).mtimeMs);
  } catch { id = null; }
  buildIdCache = { at: now, id };
  return id;
}

/** 把 UserError 翻成 HTTP；其它异常不当成用户输入问题 */
function sendUserError(res, err) {
  if (err instanceof UserError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  throw err;
}

export default function createAuthRouter({ ensureSettings }) {
  const router = express.Router();

  /**
   * 公开就绪探测。
   *
   * 为什么需要它：/api/health 含版本、数据库概况等运行信息，生产模式要求鉴权；
   * 而「服务是否已经起来」这个判断本身不该要求凭据 —— 部署脚本、容器探针、
   * 测试的就绪轮询都需要它。
   *
   * 只返回两个布尔量，不泄露任何配置或拓扑。
   */
  router.get('/api/ready', (req, res) => {
    res.set('Cache-Control', 'no-store');
    /**
     * buildId：前端用来判断「我手里这份页面是不是最新的」。
     *
     * 用构建产物 index.html 的修改时间（毫秒），不依赖版本号 ——
     * 版本号在开发期经常忘记改，而每次 `npm run build` 都会刷新文件时间。
     *
     * 为什么需要它：这个项目反复出现过「改了代码、用户页面没变」，
     * 每次都要人肉硬刷新。有了这个字段，前端可以自己发现不一致并提示。
     */
    res.json({ ready: true, dbReady: isDbReady(), buildId: clientBuildId() });
  });

  /**
   * 登录。
   *
   * 有意的失败信息统一：无论「用户不存在」「密码错」「已禁用」，
   * 对外都只说「用户名或密码错误」—— 除了「已禁用」需要告知用户去找管理员，
   * 否则本人会以为是自己记错密码。
   */
  router.post('/api/auth/login', async (req, res) => {
    const username = String(req.body?.username ?? '').trim();
    const password = String(req.body?.password ?? '');
    if (!username || !password) {
      return res.status(400).json({ error: '请输入用户名和密码', code: 'MISSING_FIELDS' });
    }
    try {
      const r = await login(username, password, verifyPassword);
      res.json({ ok: true, token: r.token, user: r.user, expiresIn: r.expiresIn });
    } catch (err) {
      if (err?.status) return res.status(err.status).json({ error: err.message, code: err.code });
      res.status(500).json({ error: '登录失败，请稍后重试', code: 'LOGIN_FAILED' });
    }
  });

  /** 登出：自包含 token 无从撤销，前端删掉即可。这里返回成功以保持接口语义清晰。 */
  router.post('/api/auth/logout', (req, res) => {
    res.json({ ok: true, note: '会话凭证由客户端丢弃' });
  });

  /** 当前身份。前端用它决定显示哪些菜单和按钮。 */
  router.get('/api/auth/me', async (req, res) => {
    const auth = req.auth;
    if (!auth) return res.status(401).json({ error: '未认证', code: 'UNAUTHENTICATED' });
    // 会话用户重新读一次库，保证角色/禁用状态是最新的
    /**
     * 返回 user + 解析后的权限点。
     *
     * 前端的按钮级控制读这份 permissions：界面藏按钮与后端拒绝用的是**同一套判定**，
     * 不会出现「界面能点、接口 403」或「界面灰了、接口却放行」的错位。
     * 但权限的最终裁决仍在服务端 —— 这里只是让 UI 别显示注定失败的操作。
     */
    const row = auth.user.id === 'local' ? null : await findById(auth.user.id);
    if (auth.user.id !== 'local' && !row) {
      return res.status(401).json({ error: '账号已不存在', code: 'UNAUTHENTICATED' });
    }
    const user = row ? publicUser(row) : auth.user;
    const custom = await listCustomRoles();
    const customMap = Object.fromEntries(custom.map((r) => [r.id, r]));
    const overrides = await listBuiltinOverrides();
    const { isRoot, permissions } = resolvePermissions({ role: user.role }, customMap, overrides);
    res.json({
      user,
      kind: auth.kind,
      isRoot,
      permissions: [...permissions],
      orgs: isRoot ? await listOrgs() : undefined,
    });
  });

  /** 改自己的密码。要求当前密码，避免 token 被盗后直接改密码锁死本人。 */
  router.post('/api/auth/password', async (req, res) => {
    const auth = req.auth;
    if (auth?.kind !== 'session') {
      return res.status(400).json({ error: '服务账号不能通过此接口改密码', code: 'NOT_SESSION' });
    }
    const current = String(req.body?.currentPassword ?? '');
    const next = String(req.body?.newPassword ?? '');
    const row = await findById(auth.user.id);
    if (!row) return res.status(401).json({ error: '账号已不存在', code: 'UNAUTHENTICATED' });
    if (!verifyPassword(current, row.password_hash)) {
      return res.status(400).json({ error: '当前密码不正确', code: 'BAD_PASSWORD' });
    }
    try {
      await updateUser(row.id, { password: next });
      forgetUser(row.id);
      res.json({ ok: true, note: '密码已更新，其它设备上的会话将在过期后失效' });
    } catch (err) { sendUserError(res, err); }
  });

  // ── 用户管理（RBAC 里已限制为 admin）──────────────────────
  router.get('/api/auth/users', async (req, res) => {
    res.json({ users: await listUsers(), roles: ROLES });
  });

  router.post('/api/auth/users', async (req, res) => {
    try {
      const user = await createUser({
        username: req.body?.username,
        password: req.body?.password,
        role: req.body?.role || 'viewer',
        displayName: req.body?.displayName || '',
        orgId: req.body?.orgId || null,
        type: req.body?.type === 'service' ? 'service' : 'human',
      });
      res.status(201).json({ user });
    } catch (err) { sendUserError(res, err); }
  });

  router.put('/api/auth/users/:id', async (req, res) => {
    try {
      const user = await updateUser(String(req.params.id || ''), {
        displayName: req.body?.displayName,
        role: req.body?.role,
        enabled: req.body?.enabled,
        password: req.body?.password,
        orgId: req.body?.orgId,
      });
      forgetUser(user.id);
      forgetAll();
      res.json({ user });
    } catch (err) { sendUserError(res, err); }
  });

  // ── 内置角色权限覆盖（root）─────────────────────────────────
  router.put('/api/auth/roles/builtin/:role', async (req, res) => {
    try {
      res.json({ role: await setBuiltinOverride(req.params.role, req.body?.permissions || []) });
      forgetAll();
    } catch (err) { sendOrgError(res, err); }
  });

  router.delete('/api/auth/roles/builtin/:role', async (req, res) => {
    try {
      await clearBuiltinOverride(req.params.role);
      forgetAll();
      res.json({ ok: true, note: '已恢复该角色的代码默认权限' });
    } catch (err) { sendOrgError(res, err); }
  });

  // ── 算力申请 ───────────────────────────────────────────────
  /**
   * 我能不能申请 / 为什么不能。
   *
   * 单独一个端点而不是让前端猜：申请资格取决于「组织是否放开」，
   * 而组织配置只有 root 能改。前端不该复制这套判定逻辑。
   */
  router.get('/api/requests/eligibility', async (req, res) => {
    const auth = req.auth;
    if (!auth) return res.status(401).json({ error: '未认证', code: 'UNAUTHENTICATED' });
    const row = await findById(auth.user.id);
    const user = row ? publicUser(row) : auth.user;
    const verdict = await canApply(user);
    res.json({ eligible: verdict.ok, reason: verdict.reason || '', org: verdict.org ? { id: verdict.org.id, name: verdict.org.name } : null });
  });

  /**
   * 申请前的合理性检查。
   *
   * 分两段返回：
   *   · checks / 档位参照 —— 确定性规则，立即返回，不需要模型
   *   · advice —— 只有显式 `explain: true` 时才调模型
   *
   * 这个端点**不写库、不阻止提交**。它只是让申请人在提交前多一次自查机会；
   * 能不能批仍然由 root 在审批时判断。
   */
  /**
   * 档位（P0 紧急 / P1 常规）能力与规则 —— 后端唯一来源。
   * 申请者、审批人、云服务页都可读；前端不写死 16/72/96/8。
   */
  router.get('/api/requests/priority-rules', async (req, res) => {
    try {
      // 云服务页多配额：按当前 quotaId 返回该配额是否适用 P0/P1；不传则保持默认配额（GP7V）旧行为
      const rq = resolveQuota({ query: req.query, env: process.env });
      if (!rq.ok) return res.status(400).json({ ok: false, code: rq.code, error: rq.error });
      const gpuType = await resolveQuotaGpuType({ quotaId: rq.quotaId, env: process.env });
      res.json(buildPriorityRules({ quotaId: rq.quotaId, gpuType }));
    } catch (err) {
      res.status(500).json({ error: `读取档位规则失败：${err?.message || err}`, code: 'PRIORITY_RULES_FAILED' });
    }
  });

  router.post('/api/requests/advise', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    // 回显收到的关键字段：申请表里「填了却报没填」这类问题，没有回显根本查不出来
    const echo = { replicas: body.replicas, gpu: body.gpu, cpu: body.cpu, memory: body.memory,
      hours: body.hours, titleLen: String(body.title || '').length, purposeLen: String(body.purpose || '').length };
    const checks = checkSpec(body);

    /**
     * 准入结论（P1-2 输出路径 / P1-3 时长）单独返回：
     * 它和「规格是否合理」是两回事 —— 规格可以很合理但路径不合法。
     * 放在同一个响应里，申请人一次就能看到全部阻断项。
     */
    const admission = checkAdmission({
      outputPath: body.outputPath,
      runningMinutes: body.hours != null && body.hours !== '' ? Number(body.hours) * 60 : null,
      approvedOverride: body.approvedOverride === true,
    });

    const { nearest, alternatives } = nearestPreset(body);

    if (body.explain !== true) {
      return res.json({ echo, checks, admission, nearest, alternatives, presets: PRESETS, advice: null });
    }

    // 模型不可用不该让整个检查失败：规则结论本身就是有用的
    if (isDemoMode()) {
      return res.json({ echo, checks, admission, nearest, alternatives, presets: PRESETS, advice: '演示模式不请求模型。' });
    }
    try {
      const facts = modelFacts(body, checks);
      const advice = await adviseWithModel(ensureSettings(), facts);
      return res.json({ echo, checks, admission, nearest, alternatives, presets: PRESETS, advice });
    } catch (err) {
      if (err?.code === 'MODEL_NOT_CONFIGURED') {
        return res.status(400).json({
          ok: false, code: err.code, error: err.message,
          checks, nearest, alternatives, presets: PRESETS, advice: null,
        });
      }
      return res.status(502).json({
        error: '模型未配置、超时或未返回建议。上面的规则检查仍然有效。',
        checks, nearest, alternatives, presets: PRESETS,
      });
    }
  });

  router.get('/api/requests', async (req, res) => {
    const auth = req.auth;
    if (!auth) return res.status(401).json({ error: '未认证', code: 'UNAUTHENTICATED' });
    const row = await findById(auth.user.id);
    const user = row ? publicUser(row) : auth.user;
    // status: pending / approved / rejected / expired / handled（已处理 = 非 pending）；q 搜标题/申请人/workloadId
    res.json({
      requests: await listRequests(user, { status: String(req.query.status || ''), q: String(req.query.q || '') }),
      counts: await requestCounts(user),
    });
  });

  /** 审批动作流水：submit / approve / reject / expire / withdraw / create_ok / create_fail / rollback */
  router.get('/api/requests/:id/events', async (req, res) => {
    const auth = req.auth;
    if (!auth) return res.status(401).json({ error: '未认证', code: 'UNAUTHENTICATED' });
    const id = String(req.params.id || '');
    const row = await getDb().get('SELECT id, user_id FROM app_requests WHERE id = ?', id);
    if (!row) return res.status(404).json({ error: '申请不存在', code: 'NOT_FOUND' });
    // 可见范围与列表一致：root 看全部，其他人只能看自己的
    if (auth.user?.role !== 'root' && String(row.user_id) !== String(auth.user.id)) {
      return res.status(403).json({ error: '无权查看该申请的审批记录', code: 'FORBIDDEN' });
    }
    const { listRequestEvents } = await import('./request-events.js');
    res.json({ events: await listRequestEvents(id) });
  });

  /**
   * 大模型辅助复核（派单第十节第 1 条）。
   *
   * 只对 root 开放（审批动作本身就要 root）。回答三件事：
   *   卡数是否合理、当前资源够不够、该 ok / wait / no
   *
   * **它是建议，不是决定**：返回里刻意不含任何「自动批准」字段，
   * 审批仍走 /api/requests/:id/review 由人点。
   */
  /**
   * 列出当前用户可用的受控挂载（v3 派单 A 侧）。
   *
   * **只返回业务展示字段**：id / name / kind / containerPath / writable / configVersion。
   * 连接参数、URI、凭据引用一律不出这一层 —— 申请表和前端都不该看到它们。
   */
  router.get('/api/mounts', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const auth = req.auth;
    if (!auth) return res.status(401).json({ error: '未认证', code: 'UNAUTHENTICATED' });
    const row = await findById(auth.user.id);
    const currentUser = row ? publicUser(row) : auth.user;
    const mounts = await listVisibleMounts(currentUser);
    res.json({ mounts });
  });

  /**
   * 手动清理过期审批（P4）。
   *
   * 把超过 24 小时有效期的 approved 置为 `expired`。
   * **手动触发、不做定时** —— 自动改状态出错时人不知道发生了什么（派单要求）。
   *
   * 权限：`apply.review`（能批的人才能判废，与审批同一权限点）。
   */
/**
   * 对账：把「结果待确认」的提交与 PAI 真实状态对齐（v3 冻结契约）。
   *
   * 为什么不自动重发：PAI 没有幂等键，只能用「显示名 + 参数」近似匹配。
   * 查不到 / 多条匹配 / 查询失败一律**保持待确认**，由人判断 ——
   * 把「查不到」当「没创建」然后重发，就会造出重复任务。
   *
   * 权限走 `apply.review`：能批的人才能决定「这条到底成没成」。
   */
  router.post('/api/requests/:id/reconcile', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const auth = req.auth;
    if (!auth) return res.status(401).json({ error: '未认证', code: 'UNAUTHENTICATED' });
    try {
      const row = await findById(String(req.params.id || ''));
      if (!row) return res.status(404).json({ error: '申请不存在', code: 'REQUEST_NOT_FOUND' });
      const { reconcileRequest } = await import('./reconcile.js');
      const { listQuotaWorkloads } = await import('../pai/quota.js');
      const { credentialsFromEnv } = await import('../pai/live.js');

      /**
       * 列举函数在这里构造而不是传进 reconcile.js：
       * 那个模块不该知道凭据从哪来（它只负责匹配逻辑），
       * 这样测试可以直接注入假的 listFn，不用碰环境变量。
       */
      const listFn = async () => {
        const cred = credentialsFromEnv();
        if (!cred) throw new Error('没有 PAI 凭据，无法对账');
        const r = await listQuotaWorkloads({
          credentials: cred,
          regionId: process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu',
          quotaId: process.env.OPENLOG_PAI_QUOTA || '',
          workspaceId: process.env.OPENLOG_PAI_JOB_WORKSPACE || process.env.OPENLOG_PAI_WORKSPACE || '',
          pageSize: 100,
          timeoutMs: 20000,
        });
        if (r && r.ok === false) throw new Error(r.error || '列举任务失败');
        return r?.workloads || [];
      };

      const out = await reconcileRequest(row, { listFn });
      res.json(out);
    } catch (err) { sendOrgError(res, err); }
  });


  router.post('/api/requests/expire', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const result = await expireApprovals();
    res.json({
      ...result,
      message: result.expired > 0
        ? `已把 ${result.expired} 条超过 24 小时有效期的审批置为过期。`
        : `扫描 ${result.scanned} 条已批准申请，均未超过 24 小时有效期。`,
    });
  });

  router.post('/api/requests/review-advice', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const checks = checkSpec(body);
    const admission = checkAdmission({
      outputPath: body.outputPath,
      runningMinutes: body.hours != null && body.hours !== '' ? Number(body.hours) * 60 : null,
    });

    // 结论：准入不过 → no；有阻塞项或警戒项 → wait；否则 ok
    let verdict = 'ok';
    let reason = '规格与准入检查均通过。批准前请到「云服务 → 分配计划」核对当前余量。';
    if (!admission.ok) {
      verdict = 'no';
      reason = admission.blockers[0].reason;
    } else if (checks.some((c) => c.level === 'block')) {
      verdict = 'no';
      reason = checks.find((c) => c.level === 'block')?.title || '存在阻断项。';
    } else if (checks.some((c) => c.level === 'warn')) {
      verdict = 'wait';
      reason = checks.find((c) => c.level === 'warn')?.title || '存在需要确认的项。';
    }

    const base = { verdict, reason, checks, admission, wait: null, model: null };

    // E：可选 requestId → 只对 pending 申请写 AI 意见快照（apply.review 由 RBAC 保证）
    const requestId = String(body.requestId || '').trim();
    let snapRow = null;
    if (requestId) {
      snapRow = (await getDb().get(
        'SELECT id, status, spec_version FROM app_requests WHERE id = ?', requestId,
      )) || null;
      if (!snapRow) return res.status(404).json({ error: '申请不存在', code: 'REQUEST_NOT_FOUND' });
      if (snapRow.status !== 'pending') {
        return res.status(409).json({ error: '该申请已处理，不能写入 AI 意见快照', code: 'NOT_REVIEWABLE' });
      }
    }

    let model = null;
    let modelError = '';
    if (body.explain === true && !isDemoMode()) {
      try {
        const facts = modelFacts(body, checks);
        model = await adviseWithModel(ensureSettings(), facts);
      } catch (err) {
        /**
         * 模型不可用时仍然返回 200（规则结论照常可用）；但快照要记录 model_error，不伪造 verdict。
         * 未配置模型时写入明确可读错误（含 MODEL_NOT_CONFIGURED 的提示），不发起出站请求。
         */
        modelError = err?.code === 'MODEL_NOT_CONFIGURED'
          ? `${err.message} 下面的规则结论与资源预检仍然有效。`
          : '模型未配置、超时或未返回复核意见。下面的规则结论与资源预检仍然有效。';
      }
    }

    let adviceId = null;
    let snapshotSaved = false;
    if (snapRow && !isDemoMode()) {
      const settings = ensureSettings() || {};
      const u = req.auth?.user || {};
      const saved = await appendAdviceRun({
        requestId,
        stage: 'review',
        actorId: u.id || null,
        actorName: u.displayName || u.username || '',
        provider: String(settings.provider || ''),
        model: String(settings.model || ''),
        promptVersion: ADVISE_PROMPT_VERSION,
        inputHash: adviceInputHash(body),
        specVersion: Number(snapRow.spec_version) || 0,
        verdict, reason, checks, admission,
        adviceText: model || '',
        modelError,
      });
      if (saved?.ok) { adviceId = saved.id; snapshotSaved = true; }
    }

    const payload = { ...base, model };
    if (modelError) payload.modelError = modelError;
    if (body.explain === true && isDemoMode()) payload.model = '演示模式不请求模型。';
    if (snapRow) {
      payload.snapshotSaved = snapshotSaved;
      // 落库失败不返回可用 adviceId（UI 不得引用）
      if (adviceId) payload.adviceId = adviceId;
    }
    res.json(payload);
  });

  /**
   * E：某申请的 AI 意见快照。权限：root / 本人（自己的申请）/ 有 apply.review 的审批人。
   * ?adviceId= 精确取（已处理记录引用快照）；默认返回最新 limit 条（≤50）。
   */
  router.get('/api/requests/:id/advice-runs', async (req, res) => {
    const auth = req.auth;
    if (!auth) return res.status(401).json({ error: '未认证', code: 'UNAUTHENTICATED' });
    const id = String(req.params.id || '');
    const row = await getDb().get('SELECT id, user_id FROM app_requests WHERE id = ?', id);
    if (!row) return res.status(404).json({ error: '申请不存在', code: 'NOT_FOUND' });
    const custom = await listCustomRoles();
    const customMap = Object.fromEntries(custom.map((r) => [r.id, r]));
    const overrides = await listBuiltinOverrides();
    const perms = resolvePermissions({ role: auth.user?.role || auth.role || '' }, customMap, overrides);
    if (!perms.isRoot && String(row.user_id) !== String(auth.user?.id) && !perms.permissions.has('apply.review')) {
      return res.status(403).json({ error: '无权查看该申请的 AI 意见快照', code: 'FORBIDDEN' });
    }
    const wantId = String(req.query.adviceId || '').trim();
    let runs;
    if (wantId) {
      const run = await getAdviceRun(wantId);
      if (!run || String(run.requestId) !== id) {
        return res.status(404).json({ error: 'AI 意见快照不存在', code: 'ADVICE_NOT_FOUND' });
      }
      runs = [run];
    } else {
      runs = await listAdviceRuns(id, { limit: req.query.limit });
    }
    res.json({ runs, referencedAdviceId: await referencedAdviceIdOf(id) });
  });

  /** 把已处理的结果标记为已读（前端看完提示后调用） */
  router.post('/api/requests/seen', async (req, res) => {
    const auth = req.auth;
    if (!auth) return res.status(401).json({ error: '未认证', code: 'UNAUTHENTICATED' });
    const row = await findById(auth.user.id);
    const user = row ? publicUser(row) : auth.user;
    res.json({ marked: await markSeen(user, req.body?.ids) });
  });

  router.post('/api/requests', async (req, res) => {
    const auth = req.auth;
    if (!auth) return res.status(401).json({ error: '未认证', code: 'UNAUTHENTICATED' });
    const row = await findById(auth.user.id);
    const user = row ? publicUser(row) : auth.user;
    try { res.status(201).json({ request: await createRequest(user, req.body || {}) }); }
    catch (err) { sendOrgError(res, err); }
  });

  router.post('/api/requests/:id/review', async (req, res) => {
    const auth = req.auth;
    try {
      const row = await findById(auth.user.id);
      const user = row ? publicUser(row) : auth.user;
      /**
       * 批准时把创建范围传下去（A2）。
       * 只有显式 request.body.create === true 才真创建 —— 让「先批后建」
       * 与「批准即建」两种流程都能用，避免一处改动同时改变两处行为。
       */
      const createScope = req.body?.create === true ? {
        credentials: (await import('../pai/live.js')).credentialsFromEnv(),
        regionId: process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu',
        workspaceId: process.env.OPENLOG_PAI_JOB_WORKSPACE || process.env.OPENLOG_PAI_WORKSPACE || '',
      } : null;
      if (createScope && !createScope.credentials) {
        return res.status(409).json({ error: '没有 PAI 凭据，无法创建任务', code: 'NO_CREDENTIALS' });
      }
      /**
       * 灵骏任务的 WorkspaceId 与 DSW 的不是同一个，必须由环境变量显式给出。
       * 这里不再写死默认值（曾是真实 workspace ID），缺失时明确报错，
       * 而不是带着空串去调 PAI、拿回一个难懂的参数错误。
       */
      if (createScope && !String(createScope.workspaceId || '').trim()) {
        return res.status(409).json({
          error: '未配置任务 workspace（需要 OPENLOG_PAI_JOB_WORKSPACE）',
          code: 'NO_JOB_WORKSPACE',
        });
      }
      /**
       * 审批入口对齐 v3（复审门槛 2）：
       *   · `specVersion` 必须转发下去 —— 服务层要靠它做「预检后有人改过规格」的判定
       *   · 创建开关在服务层由 `createJob` 按环境变量检查，这里不传 allowCreate
       *
       * 开关关闭时：`createJob` 返回 CREATE_DISABLED → 服务层结算为 failed 并回滚审批，
       * **全程不发任何云端写请求**。
       */
      res.json({ request: await reviewRequest(user, req.params.id, {
        status: req.body?.status,
        note: req.body?.note,
        createScope,
        override: req.body?.override || null,
        specVersion: req.body?.specVersion ?? null,
        adviceId: req.body?.adviceId ?? null,
      }) });
    } catch (err) { sendOrgError(res, err); }
  });

  router.delete('/api/requests/:id', async (req, res) => {
    const auth = req.auth;
    try {
      const row = await findById(auth.user.id);
      const user = row ? publicUser(row) : auth.user;
      await withdrawRequest(user, req.params.id);
      res.json({ ok: true });
    } catch (err) { sendOrgError(res, err); }
  });

  /** 转移 root：把 root 身份交给另一个人，自己降为 admin。唯一能换 root 的路径。 */
  router.post('/api/auth/root-transfer', async (req, res) => {
    const targetId = String(req.body?.userId || '');
    const password = String(req.body?.password || '');
    const me = req.auth?.user;
    if (req.auth?.kind !== 'session' || me?.role !== 'root') {
      return res.status(403).json({ error: '只有 root 本人可以转移 root 身份', code: 'FORBIDDEN' });
    }
    const self = await findById(me.id);
    if (!self || !verifyPassword(password, self.password_hash)) {
      return res.status(400).json({ error: '需要输入你自己的密码来确认转移', code: 'BAD_PASSWORD' });
    }
    const target = await findById(targetId);
    if (!target) return res.status(404).json({ error: '目标用户不存在', code: 'NOT_FOUND' });
    if (target.id === self.id) return res.status(400).json({ error: '不能转移给自己', code: 'INVALID_TARGET' });
    // 顺序很重要：先把对方升为 root（此时系统有 2 个 root，瞬时），再降自己。
    // 反过来会在中间态出现「系统没有 root」，万一第二步失败就永远没人能管。
    await getDb().run("UPDATE app_users SET role = 'root' WHERE id = ?", target.id);
    try {
      await getDb().run("UPDATE app_users SET role = 'admin' WHERE id = ?", self.id);
    } catch (err) {
      // 回滚：不能让系统停在「有两个 root」的破防状态
      await getDb().run("UPDATE app_users SET role = ? WHERE id = ?", self.role, target.id).catch(() => {});
      throw err;
    }
    forgetAll();
    res.json({ ok: true, note: 'root 已转移，你现在的角色是管理员' });
  });

  // ── 组织（root）────────────────────────────────────────────
  router.get('/api/auth/orgs', async (req, res) => {
    const orgs = await listOrgs();
    const users = await listUsers();
    // 附带成员数，前端表格要显示；这里一次算完，避免前端 N+1
    const counts = new Map();
    for (const u of users) if (u.orgId) counts.set(u.orgId, (counts.get(u.orgId) || 0) + 1);
    res.json({ orgs: orgs.map((o) => ({ ...o, memberCount: counts.get(o.id) || 0 })) });
  });

  router.post('/api/auth/orgs', async (req, res) => {
    try { res.status(201).json({ org: await createOrg({ name: req.body?.name, description: req.body?.description, canApply: req.body?.canApply }) }); }
    catch (err) { sendOrgError(res, err); }
  });

  router.put('/api/auth/orgs/:id', async (req, res) => {
    try {
      res.json({ org: await updateOrg(String(req.params.id || ''), { name: req.body?.name, description: req.body?.description, canApply: req.body?.canApply }) });
    } catch (err) { sendOrgError(res, err); }
  });

  router.delete('/api/auth/orgs/:id', async (req, res) => {
    try {
      const orgId = String(req.params.id || '');
      await deleteOrg(orgId, { countMembers: async (id) => (await listUsers()).filter((u) => u.orgId === id).length });
      res.json({ ok: true });
    } catch (err) { sendOrgError(res, err); }
  });

  // ── 自定义角色（root）──────────────────────────────────────
  router.get('/api/auth/roles', async (req, res) => {
    const [roles, users] = await Promise.all([listCustomRoles(), listUsers()]);
    const used = new Map();
    for (const u of users) used.set(u.role, (used.get(u.role) || 0) + 1);
    const overrides = await listBuiltinOverrides();
    res.json({
      roles: roles.map((r) => ({ ...r, userCount: used.get(r.id) || 0 })),
      permissions: PERMISSIONS,
      groups: PERMISSION_GROUPS,
      builtin: BUILTIN_ROLES,
      // 内置角色的当前生效权限（有覆盖就用覆盖）+ 是否被改过
      builtinEffective: Object.fromEntries(Object.keys(BUILTIN_ROLES).map((k) => [k, {
        permissions: overrides[k] || BUILTIN_ROLES[k].permissions,
        overridden: Array.isArray(overrides[k]),
      }])),
    });
  });

  router.post('/api/auth/roles', async (req, res) => {
    try {
      res.status(201).json({ role: await createCustomRole({
        name: req.body?.name, description: req.body?.description, permissions: req.body?.permissions || [],
      }) });
    } catch (err) { sendOrgError(res, err); }
  });

  router.put('/api/auth/roles/:id', async (req, res) => {
    try {
      res.json({ role: await updateCustomRole(String(req.params.id || ''), {
        name: req.body?.name, description: req.body?.description, permissions: req.body?.permissions,
      }) });
      forgetAll();
    } catch (err) { sendOrgError(res, err); }
  });

  router.delete('/api/auth/roles/:id', async (req, res) => {
    try {
      const roleId = String(req.params.id || '');
      await deleteCustomRole(roleId, { countUsers: async (id) => (await listUsers()).filter((u) => u.role === id).length });
      res.json({ ok: true });
    } catch (err) { sendOrgError(res, err); }
  });

  router.delete('/api/auth/users/:id', async (req, res) => {
    try {
      await deleteUser(String(req.params.id || ''));
      forgetAll();
      res.json({ ok: true });
    } catch (err) { sendUserError(res, err); }
  });

  return router;
}
