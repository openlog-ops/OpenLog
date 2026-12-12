/**
 * 权限点定义。
 *
 * 为什么要拆到「权限点」而不是继续用固定三级角色：
 *   固定三级只能表达「粗一点/细一点」，表达不了
 *   「这个人能停实例但不能停训练任务」「这个人能看云服务但不能看设置」。
 *   权限点是**唯一事实来源**，角色只是权限点的命名集合（可被 root 自定义）。
 *
 * 命名约定：`领域.动作`，动作越靠后的越危险。
 *   view    看
 *   operate 普通运维动作（可回滚）
 *   *_stop_job / *_reserve 之类  不可逆或全局生效的动作，单独成点
 *
 * ⚠️ 前端也读这份清单来渲染权限配置页。改这里要同步考虑前端展示分组（GROUPS）。
 */

export const PERMISSIONS = Object.freeze([
  // ── 算力消费 ──────────────────────────────────────────────
  /**
   * 提交算力申请。
   *
   * 为什么它必须是一个权限点而不是「登录即可」：
   *   平台侧的人（admin/operator）是**资源的管理者**，不是消费者。
   *   让管理员也看到「申请算力」，他会以为平台在向自己申请资源 ——
   *   角色定位就乱了。默认不给，需要的人由 root 显式授权。
   *
   * 注意：有这个权限点只是「能进这个页面」，
   * 真正能不能提交还要看所属组织是否放开申请（server/auth/requests.js 的 canApply）。
   */
  { key: 'apply.request', label: '提交算力申请', group: '算力消费', desc: '进入申请页并提交算力申请（仍需所属组织放开）' },
  /**
   * 审批算力申请（含进入 /review 复核页）。
   *
   * 为什么它是独立权限点而不是 rootOnly：
   *   以后会有「审批员」这种非 root 角色（组长、值班管理员）。
   *   把它绑在 root 身份上，等于每加一个审批人都得给 root —— 那不可接受。
   *   注意：它与 rootOnly 解耦，root 仍然天然拥有（root 有一切）。
   */
  { key: 'apply.review', label: '审批算力申请', group: '算力消费', desc: '进入复核页、查看大模型意见、批准或驳回申请' },

  // ── 平台治理 ──────────────────────────────────────────────
  { key: 'user.manage', label: '用户管理', group: '治理', desc: '创建、编辑、禁用、删除用户（仅 root 可授予）', rootOnly: true },
  { key: 'org.manage', label: '组织管理', group: '治理', desc: '创建与调整组织，移动成员（仅 root）', rootOnly: true },
  { key: 'role.manage', label: '角色与权限', group: '治理', desc: '定义角色、勾选权限点（仅 root）', rootOnly: true },

  // ── 云服务观测 ────────────────────────────────────────────
  { key: 'cloud.view', label: '查看云服务', group: '云服务', desc: '配额、利用率、节点、任务列表、资源预检' },
  { key: 'cloud.operate', label: '实例与节点运维', group: '云服务', desc: '停/启实例、节点停调度/恢复、批量操作' },
  { key: 'cloud.stop_job', label: '停止训练任务', group: '云服务', desc: '不可逆：会丢 checkpoint 之后的进度' },
  { key: 'cloud.drain_node', label: '清空节点', group: '云服务', desc: '不可逆：驱逐节点上所有 Pod' },
  { key: 'cloud.cgroup', label: '闲置策略下发', group: '云服务', desc: '批量给实例配置闲置自动停止' },
  { key: 'cloud.reserve', label: '高速通道保留规则', group: '云服务', desc: '全站生效：决定哪台节点留给优先任务' },
  { key: 'cloud.digest', label: '生成与推送日报', group: '云服务', desc: '生成算力日报，可推送到群机器人' },

  // ── 平台设置 ──────────────────────────────────────────────
  { key: 'settings.view', label: '查看设置', group: '设置', desc: '查看模型、日志、告警等配置（不含密钥明文）' },
  { key: 'settings.manage', label: '修改设置', group: '设置', desc: '改模型、告警阈值、日志采集等' },
  { key: 'account.manage', label: '管理云账号凭证', group: '设置', desc: '新增/修改 AccessKey 等出站凭据' },

  // ── 其它模块 ──────────────────────────────────────────────
  { key: 'remote.manage', label: '远程服务器管理', group: '其它', desc: '新增、编辑、删除 SSH 服务器' },
  { key: 'remote.exec', label: '远程命令执行', group: '其它', desc: '在远端执行命令、打开 Shell' },
  { key: 'k8s.manage', label: 'K8s 集群管理', group: '其它', desc: '接入与修改集群配置' },
  { key: 'docker.manage', label: 'Docker 运维', group: '其它', desc: '启停容器、查看日志' },
  { key: 'assistant.use', label: '使用运维助手', group: '其它', desc: '调用 AI 助⼿与工具链' },
]);

export const PERMISSION_KEYS = Object.freeze(PERMISSIONS.map((p) => p.key));

/** 按 group 分组，供前端渲染权限勾选表 */
export const PERMISSION_GROUPS = Object.freeze(
  PERMISSIONS.reduce((acc, p) => {
    (acc[p.group] || (acc[p.group] = [])).push(p);
    return acc;
  }, {}),
);

export function isValidPermission(key) {
  return PERMISSION_KEYS.includes(key);
}

/**
 * 内置角色 = 预设权限集合。
 *
 * `root` 不在这个表里：它不是「一堆权限」，而是「身份级别」——
 * 只有 root 能创建用户、配组织、配角色，这些能力不通过权限点分发。
 * 这样设计是为了让「谁能再造一个 root」永远只有一个答案。
 */
export const BUILTIN_ROLES = Object.freeze({
  admin: {
    label: '管理员',
    desc: '平台侧管理者：除「用户/组织/角色」与「算力申请」之外的全部能力',
    /**
     * 显式排除三类：
     *   · root-only（用户/组织/角色）
     *   · apply.request —— 管理员是资源管理者，不是申请者
     *   · settings.*    —— 平台配置（模型 key、告警阈值、日志采集）属于 root 职责
     *
     * 需要时由 root 在「组织与权限」里给具体角色加，默认不张开。
     */
    permissions: PERMISSION_KEYS.filter((k) => {
      const def = PERMISSIONS.find((p) => p.key === k);
      return !def?.rootOnly && k !== 'apply.request' && k !== 'apply.review' && !k.startsWith('settings.');
    }),
  },
  operator: {
    label: '运维',
    desc: '可执行运维动作，不能改设置与凭证',
    permissions: [
      'cloud.view', 'cloud.operate', 'cloud.stop_job', 'cloud.cgroup', 'cloud.digest',
      'remote.exec', 'docker.manage', 'assistant.use',
    ],
  },
  viewer: {
    label: '只读',
    desc: '只能看平台观测数据',
    // 不含 settings.view：设置页是平台配置（模型 key、告警阈值、日志采集），
    // 属于 root 职责。个人改密码走右上角齿轮的「我的账号」，不依赖设置页。
    permissions: ['cloud.view'],
  },
  /**
   * 申请者：算力消费方（算法组同学）的最小角色。
   *
   * 它故意**不含** cloud.view —— 那个权限会把平台侧的节点、队列、配额、
   * 其它组的任务全打开给申请人看。申请人需要的是「申请」，
   * 不是「运维视角」。要给他看资源余量时，另开一个 cloud.quota_view 之类的细点，
   * 而不是把整套观测面推开。
   */
  applicant: {
    label: '申请者',
    desc: '只能提交算力申请、看自己的申请与改密码',
    // 改密码走右上角齿轮「我的账号」；设置页对它没有意义
    permissions: ['apply.request'],
  },
});

/** 合法角色 id：内置三者 + 自定义（custom:xxx） */
export function isBuiltinRole(role) {
  return Object.prototype.hasOwnProperty.call(BUILTIN_ROLES, role);
}

/**
 * 解析一个用户实际拥有的权限集合。
 *
 * @param {{role:string, permissions?:string[]}} user
 * @param {Record<string,{permissions:string[]}>} [customRoles] 自定义角色表
 * @returns {{ isRoot:boolean, permissions:Set<string> }}
 */
export function resolvePermissions(user, customRoles = {}, builtinOverrides = {}) {
  const role = String(user?.role || 'viewer');
  if (role === 'root') {
    // root 隐含全部权限点，且**不接受覆盖**：root 是身份，不是权限集合。
    // 允许覆盖 root 的权限等于允许把系统锁死。
    return { isRoot: true, permissions: new Set(PERMISSION_KEYS) };
  }
  if (isBuiltinRole(role)) {
    const override = builtinOverrides[role];
    if (Array.isArray(override)) {
      // 覆盖同样不允许夹带 root-only：那些能力只属于 root 身份
      const allowed = override.filter((k) => isValidPermission(k)
        && !PERMISSIONS.find((p) => p.key === k)?.rootOnly);
      return { isRoot: false, permissions: new Set(allowed) };
    }
    return { isRoot: false, permissions: new Set(BUILTIN_ROLES[role].permissions) };
  }
  const custom = customRoles[role];
  if (custom && Array.isArray(custom.permissions)) {
    // 自定义角色不允许夹带 root-only 权限：那是身份不是权限
    const allowed = custom.permissions.filter((k) => isValidPermission(k)
      && !PERMISSIONS.find((p) => p.key === k)?.rootOnly);
    return { isRoot: false, permissions: new Set(allowed) };
  }
  // 未知角色 → 最小权限（fail closed）
  return { isRoot: false, permissions: new Set() };
}
