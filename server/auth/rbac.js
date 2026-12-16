/**
 * 角色权限（RBAC）—— 权限点驱动。
 *
 * 演进说明：最初是固定三级（admin/operator/viewer）+ 集中式路径规则。
 * 现在改成**权限点 + 集中式路径映射**：
 *
 *   路径 → 需要的权限点（这张表是唯一的判定依据）
 *   角色 → 一堆权限点（内置角色预置，自定义角色由 root 配置）
 *   用户 → 角色 → 权限点
 *
 * 为什么保留「集中式路径表」而不是逐路由标注：
 *   191 个路由逐个标注意味着 191 个可能漏掉的地方。默认规则保证
 *   新加的路由不会裸奔（读要 cloud.view 级别的宽权限，写要 operator 级）。
 *
 * 前端的按钮显示也读同一份权限点（/api/auth/me 返回），
 * 所以「界面藏了按钮、接口却没拦」这种错位不会发生 —— 但**真正的守门人始终是这里**。
 */
import { resolvePermissions } from './permissions.js';

/** 路径 → 所需权限点。从上往下第一条命中生效。 */
const OVERRIDES = [
  // ── root 专属 ─────────────────────────────────────────────
  { pattern: /^\/api\/auth\/(users|orgs|roles|root-transfer)(\/|$)/, permission: 'user.manage', rootOnly: true },

  // ── 设置与凭证 ────────────────────────────────────────────
  { pattern: /^\/api\/settings$/, methods: ['GET'], permission: 'settings.view' },
  { pattern: /^\/api\/settings(\/|$)/, permission: 'settings.manage' },
  { pattern: /^\/api\/cloud\/accounts(\/|$)/, permission: 'account.manage' },

  // ── 云服务：按动作分权限点 ────────────────────────────────
  { pattern: /^\/api\/cloud\/aliyun\/jobs\/[^/]+\/stop$/, permission: 'cloud.stop_job' },
  { pattern: /^\/api\/cloud\/aliyun\/nodes\/[^/]+\/action$/, permission: 'cloud.operate' },
  { pattern: /^\/api\/cloud\/aliyun\/instances\/[^/]+\/action$/, permission: 'cloud.operate' },
  { pattern: /^\/api\/cloud\/aliyun\/instances\/batch$/, permission: 'cloud.operate' },
  { pattern: /^\/api\/cloud\/aliyun\/schedule\/execute$/, permission: 'cloud.operate' },
  { pattern: /^\/api\/cloud\/aliyun\/(batch-)?culler$/, permission: 'cloud.cgroup' },
  { pattern: /^\/api\/cloud\/aliyun\/allocation-reserve$/, permission: 'cloud.reserve' },
  { pattern: /^\/api\/cloud\/aliyun\/policy$/, methods: ['GET'], permission: 'cloud.view' },
  { pattern: /^\/api\/cloud\/aliyun\/policy$/, permission: 'cloud.operate' },
  { pattern: /^\/api\/cloud\/aliyun\/digest\/send$/, permission: 'cloud.digest' },
  { pattern: /^\/api\/cloud\//, permission: 'cloud.view' },

  // ── 算力申请的挂载清单 ────────────────────────────────────
  /**
   * 申请页必须先拿到挂载清单才能提交（v3/v0.4 都要求「必须选至少一个授权挂载」），
   * 所以 `/api/mounts` 属于**申请链路的前置**，不是云服务观测面。
   *
   * 但也不能简单降到 `apply.request`：平台侧的人（只有 cloud.view）同样要看挂载。
   * 因此这条规则用「任一权限即可」（anyOf），两个角色都能过。
   *
   * 安全性由接口自身保证：`listVisibleMounts` 按可见性过滤，
   * `publicMount` 只返回白名单字段（id/name/kind/containerPath/writable/configVersion），
   * **不返回后端存储地址**。
   */
  {
    pattern: /^\/api\/mounts(\/|$)/,
    methods: ['GET'],
    anyOf: ['cloud.view', 'apply.request'],
  },

  // ── 其它模块 ──────────────────────────────────────────────
  { pattern: /^\/api\/remote\/servers(\/|$)/, methods: ['GET'], permission: 'cloud.view' },
  { pattern: /^\/api\/remote\/servers(\/|$)/, permission: 'remote.manage' },
  { pattern: /^\/api\/remote\/exec/, permission: 'remote.exec' },
  { pattern: /^\/api\/k8s\/clusters(\/|$)/, methods: ['GET'], permission: 'cloud.view' },
  { pattern: /^\/api\/k8s\//, permission: 'k8s.manage' },
  { pattern: /^\/api\/docker\//, permission: 'docker.manage' },
  { pattern: /^\/api\/chat/, permission: 'assistant.use' },
];

/**
 * 判定一次请求需要的权限点。
 *
 * @returns {{ permission: string|null, rootOnly: boolean, note: string }}
 *   permission=null 表示只需登录（例如 /api/auth/me、改自己密码）
 */
export function requiredPermission(method, pathname) {
  const verb = String(method || 'GET').toUpperCase();
  const path = String(pathname || '/');

  // 任何登录用户都能做：看自己是谁、改自己密码、登出
  if (/^\/api\/auth\/(me|password|logout)$/.test(path)) {
    return { permission: null, rootOnly: false, note: '本人操作' };
  }

  /**
   * 算力申请：登录即可访问。
   *
   * 能不能「提交」不挂在权限点上，而由「所属组织是否放开申请」决定 ——
   * 额度是团队预算问题，不是个人权限问题：算法组的实习生可以申请，
   * 平台组的运维即使权限更高也不该占用算法组的卡。
   * 组织判定在 server/auth/requests.js 的 canApply()，那里才是守门人。
   */
  if (/^\/api\/requests\/priority-rules$/.test(path)) {
    // 档位规则：申请者、审批人、云服务观测面都要读（前端不写死数字）
    return { permission: 'apply.request', anyOf: ['apply.request', 'apply.review', 'cloud.view'], rootOnly: false, note: '档位规则' };
  }
  if (/^\/api\/requests\/[^/]+\/advice-runs$/.test(path)) {
    // 申请者本人 + 审批人（apply.review）都可读 AI 意见快照
    return { permission: 'apply.request', anyOf: ['apply.request', 'apply.review'], rootOnly: false, note: 'AI 意见快照' };
  }
  if (/^\/api\/requests(\/|$)/.test(path)) {
    // 审批与全量列表是 root 的动作；其余（提交、看自己的、撤回）要 apply.request
    // 审批：按权限点判定，不再绑 root 身份（任务 C）
    if (/^\/api\/requests\/(expire|review-advice|[^/]+\/(review|reconcile))$/.test(path)) {
      return { permission: 'apply.review', rootOnly: false, note: '审批算力申请' };
    }
    return { permission: 'apply.request', rootOnly: false, note: '算力申请（仍需组织放开）' };
  }

  for (const rule of OVERRIDES) {
    if (rule.methods && !rule.methods.includes(verb)) continue;
    if (rule.pattern.test(path)) {
      // anyOf：拥有其中**任一**权限即可（用于「两类角色都需要、但理由不同」的接口）
      if (Array.isArray(rule.anyOf) && rule.anyOf.length) {
        return {
          permission: rule.anyOf[0],
          anyOf: [...rule.anyOf],
          rootOnly: Boolean(rule.rootOnly),
          note: rule.note || '',
        };
      }
      return { permission: rule.permission, rootOnly: Boolean(rule.rootOnly), note: '' };
    }
  }

  // 默认：读要 cloud.view（最宽的只读权限），写要 cloud.operate。
  // 这样新加的路由不会因为忘记登记而裸奔。
  // 带 drain 语义的路径单独提级到 cloud.drain_node。
  if (/drain/i.test(path)) return { permission: 'cloud.drain_node', rootOnly: false, note: '清空节点' };
  const isRead = verb === 'GET' || verb === 'HEAD' || verb === 'OPTIONS';
  return { permission: isRead ? 'cloud.view' : 'cloud.operate', rootOnly: false, note: '默认规则' };
}

/** 401/403 分开：401 是没登录（前端回登录页），403 是登录了但权限不够 */
export function deny(res, { permission, role, hint }) {
  return res.status(403).json({
    error: `当前角色无权执行该操作（需要权限：${permission}）`,
    code: 'FORBIDDEN',
    requiredPermission: permission,
    currentRole: role,
    hint: hint || undefined,
  });
}

/**
 * 授权中间件。
 *
 * 依赖 req.auth（由 authMiddleware 填充），必须在其后挂载。
 * 公开路径（登录、取令牌）不经过这里 —— 见 index.js 里的同一份清单。
 */
export function rbacMiddleware({ getCustomRoles, getBuiltinOverrides } = {}) {
  return async (req, res, next) => {
    const auth = req.auth;
    if (!auth || !auth.role) {
      return res.status(401).json({ error: '未认证', code: 'UNAUTHENTICATED' });
    }
    const { permission, anyOf, rootOnly } = requiredPermission(req.method, req.path);

    // 本人操作（看自己/改自己密码）：登录即可
    if (permission === null) return next();

    let customRoles = {};
    if (typeof getCustomRoles === 'function') {
      try { customRoles = await getCustomRoles(); } catch { customRoles = {}; }
    }
    let overrides = {};
    if (typeof getBuiltinOverrides === 'function') {
      try { overrides = await getBuiltinOverrides(); } catch { overrides = {}; }
    }
    const { isRoot, permissions } = resolvePermissions({ role: auth.role }, customRoles, overrides);

    /**
     * root-only 规则**只看身份，不看权限点**。
     *
     * 原来这里检查完 isRoot 还要再查一次 permissions，导致
     * 「apply.review」这类只属于 root 身份、但没进 PERMISSION_KEYS 的能力
     * 连 root 自己都被拒（实测 root 拿到 403）。
     *
     * root 的语义是「身份」，不是「权限集合的一个成员」——
     * 只要判定为 rootOnly，通过身份校验就放行，不再要求权限点。
     */
    if (rootOnly) {
      return isRoot ? next() : deny(res, { permission: 'root', role: auth.role, hint: '该能力仅 root 可执行' });
    }
      /**
       * `anyOf` 语义：拥有任一即可。
       * 用于「两类角色都需要看、但所需能力不同的接口」
       * （如 /api/mounts：申请者靠 apply.request、平台侧靠 cloud.view）。
       */
      if (Array.isArray(anyOf) && anyOf.length) {
        if (!anyOf.some((p) => permissions.has(p))) {
          return deny(res, { permission: anyOf.join(' 或 '), role: auth.role });
        }
      } else if (!permissions.has(permission)) {
        return deny(res, { permission, role: auth.role });
      }
    // 把解析结果挂到 req 上，路由内可复用（避免重复查角色表）
    req.authz = { isRoot, permissions };
    return next();
  };
}
