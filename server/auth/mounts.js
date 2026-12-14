/**
 * 受控挂载（NAS/OSS）服务。
 *
 * ## 为什么挂载要单独一层
 *
 * 派单要求：申请页只传**受控 ID**，服务端按用户/组织校验访问范围，
 * 再解析连接配置 —— 申请表、日志、模型输入都不带存储凭据。
 *
 * 所以对外只暴露 `{id, name, kind, containerPath, writable}`；
 * `uri` / `config_json` / `credential_ref` 永远不出这一层。
 *
 * ## 三个时点都要校验（派单 v3 明确）
 *
 *   ① 申请提交时：挂载是否在「该用户/组织可见」范围内且启用
 *   ② 批准时：再查一次（期间可能被停用）
 *   ③ 提交 PAI 前：按申请人和组织复核启用状态与授权
 *
 * 只做 ① 是不够的 —— 批准到提交之间可能隔很久，期间管理员可能停用挂载。
 */
import { getDb } from '../db/index.js';

export class MountError extends Error {
  constructor(status, message, code = 'MOUNT_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** 输出路径必须落在这些容器挂载点之下（与 admission.js 的白名单保持一致的语义） */
const DEFAULT_ROOTS = ['/mnt/nas', '/mnt/data'];

/**
 * 列出某用户可见的挂载（**只返回业务展示字段**）。
 *
 * 可见规则：`global` 全部可见；`org` 匹配用户组织；`user` 匹配本人。
 * 停用的不返回 —— 申请页不该让人选一个用不了的挂载。
 */
export async function listVisibleMounts(user) {
  const rows = await getDb().all(
    'SELECT * FROM app_mounts WHERE enabled = 1 ORDER BY kind, name',
  );
  return rows.filter((m) => isVisibleTo(m, user)).map(publicMount);
}

/** 某挂载对某用户是否可见（不看 enabled，调用方自己判断） */
export function isVisibleTo(mount, user) {
  if (!mount) return false;
  const scope = String(mount.scope_type || 'global');
  if (scope === 'global') return true;
  if (scope === 'org') return Boolean(user?.orgId) && String(mount.scope_id) === String(user.orgId);
  if (scope === 'user') return Boolean(user?.id) && String(mount.scope_id) === String(user.id);
  return false;
}

/**
 * 对外展示字段。
 *
 * **白名单式返回**，不是"删掉敏感字段"——
 * 后者一旦将来加了新列（比如再加个 `token`），就会漏掉。
 */
export function publicMount(mount) {
  return {
    id: String(mount.id),
    name: String(mount.name || ''),
    kind: String(mount.kind || 'nas'),
    containerPath: String(mount.container_path || ''),
    writable: Number(mount.writable) === 1,
    configVersion: Number(mount.config_version) || 1,
  };
}

/**
 * 把前端传来的 `mount_ids` 解析成挂载记录，并校验可见/启用。
 *
 * @param {string[]|string} rawIds
 * @param {object} user
 * @param {{ requireWritable?: boolean }} [opts]
 * @returns {Promise<object[]>} 内部记录（含 uri/config，**不要直接回前端**）
 */
export async function resolveMounts(rawIds, user, opts = {}) {
  const ids = normalizeIds(rawIds);
  if (!ids.length) {
    throw new MountError(400, '必须选择至少一个授权挂载（数据集与产物都要落在持久存储上）。', 'NO_MOUNT');
  }
  const all = await getDb().all('SELECT * FROM app_mounts');
  const byId = new Map(all.map((m) => [String(m.id), m]));

  const picked = [];
  for (const id of ids) {
    const m = byId.get(id);
    if (!m) throw new MountError(400, `挂载 ${id} 不存在。`, 'MOUNT_NOT_FOUND');
    if (!isVisibleTo(m, user)) {
      // 不透露"存在但你没权限"这种信息，统一说不存在或不在这份申请里
      throw new MountError(403, `挂载 ${id} 不在你的可用范围内。`, 'MOUNT_FORBIDDEN');
    }
    if (Number(m.enabled) !== 1) {
      throw new MountError(409, `挂载「${m.name || id}」已停用，请重新选择。`, 'MOUNT_DISABLED');
    }
    if (opts.requireWritable && Number(m.writable) !== 1) {
      throw new MountError(400, `挂载「${m.name || id}」是只读的，不能作为输出目录。`, 'MOUNT_READONLY');
    }
    picked.push(m);
  }
  return picked;
}

/** `['a','b']` / `'["a","b"]'` / `'a,b'` → 去重数组 */
export function normalizeIds(raw) {
  let arr = [];
  if (Array.isArray(raw)) arr = raw;
  else if (typeof raw === 'string' && raw.trim()) {
    const t = raw.trim();
    if (t.startsWith('[')) {
      try { arr = JSON.parse(t); } catch { arr = []; }
    } else {
      arr = t.split(',');
    }
  }
  return [...new Set(arr.map((x) => String(x ?? '').trim()).filter(Boolean))];
}

/**
 * 校验输出路径归属与越界。
 *
 * 规则（派单 v3）：
 *   · 按**路径段**判断归属，不是字符串前缀 —— 防止 `/mnt/nas2` 被当成 `/mnt/nas`
 *   · 处理重叠挂载：选「最长匹配」的那个
 *   · 输出目录必须属于本次提交的挂载，且该挂载 writable
 *   · 归一化 `..` 后再判定，防止 `/mnt/nas/../../root` 绕过
 *
 * @returns {{ mount: object, normalized: string, relative: string }}
 */
export function checkOutputOwnership(outputPath, mounts) {
  const normalized = normalizePath(outputPath);
  if (!normalized) {
    throw new MountError(400, '输出路径不能为空。', 'OUTPUT_REQUIRED');
  }
  const candidates = (mounts || [])
    .map((m) => ({ mount: m, root: normalizePath(m.container_path) }))
    .filter((x) => x.root && isUnder(normalized, x.root))
    // 重叠挂载取最长匹配（更具体的那个）
    .sort((a, b) => b.root.length - a.root.length);

  if (!candidates.length) {
    throw new MountError(
      400,
      `输出路径必须位于本次授权挂载的容器挂载点之下（${(mounts || []).map((m) => m.container_path).join(' 或 ') || '未选择挂载'}）。`,
      'OUTPUT_OUTSIDE_MOUNTS',
    );
  }
  const { mount, root } = candidates[0];
  if (Number(mount.writable) !== 1) {
    throw new MountError(400, `落点挂载「${mount.name || mount.id}」是只读的，不能写产物。`, 'OUTPUT_READONLY_MOUNT');
  }
  return {
    mount,
    normalized,
    relative: normalized.slice(root.length).replace(/^\/+/, ''),
  };
}

/** 归一化：处理 `.` `..` 与重复斜杠。返回绝对路径或 '' */
export function normalizePath(p) {
  const raw = String(p ?? '').trim();
  if (!raw || !raw.startsWith('/')) return '';
  const segs = [];
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { segs.pop(); continue; }
    segs.push(part);
  }
  return '/' + segs.join('/');
}

/** 按路径段判断 a 是否在 b 之下（`/mnt/nas2` 不在 `/mnt/nas` 之下） */
export function isUnder(a, b) {
  if (a === b) return true;
  return a.startsWith(b.endsWith('/') ? b : `${b}/`);
}

/**
 * 拼装 PAI 的 `DataSources`。
 *
 * **只在服务端做**：这里会用到 `uri` 与 `config_json`（可能含连接参数），
 * 拼装结果只进 PAI 请求体，不回传前端。
 *
 * 首版只支持 NAS；OSS 返回 null 并由调用方标「未验证」。
 */
export function buildDataSources(mounts, { inputPath = '' } = {}) {
  const out = [];
  for (const m of mounts || []) {
    const kind = String(m.kind || '');
    if (kind !== 'nas') continue;   // OSS 本批不交付
    const uri = String(m.uri || '').trim();
    if (!uri) continue;
    const mountPath = String(m.container_path || '').trim();
    if (!mountPath) continue;

    /**
     * **按 PAI 真实契约拼装**（从在跑任务的顶层 DataSources 反查得到）：
     *
     *   {"DataSourceId":"","DataSourceType":"nas","MountPath":"/mnt/nas/","Options":"","Uri":"nas://…/"}
     *
     * 三个容易写错的地方：
     *   ① 必须带 `DataSourceType` —— 少这个字段 PAI 不知道按哪种协议挂
     *   ② `MountPath` 真实值带**结尾斜杠**
     *   ③ 子路径拼进 `Uri`，不是单独传 `SubPath`
     *      （真实任务里输入子目录是 URI 的一部分：`.../lijiahao/`）
     *
     * 我们原来的版本只给了 Uri/MountPath/SubPath，与契约不符 ——
     * 那种请求体发出去要么被拒，要么挂不上盘。
     */
    const sub = String(inputPath || '').replace(/^\/+|\/+$/g, '');
    const fullUri = sub ? `${uri.replace(/\/+$/, '')}/${sub}/` : uri.replace(/\/+$/, '') + '/';
    out.push({
      DataSourceId: '',
      DataSourceType: kind,
      MountPath: mountPath.replace(/\/+$/, '') + '/',
      Options: kind === 'nas' ? '' : '',
      Uri: fullUri,
    });
  }
  return out;
}

/** 供测试/迁移用：按给定种子写入挂载（幂等） */
export async function upsertMount(spec) {
  const row = {
    id: String(spec.id),
    name: String(spec.name || spec.id),
    kind: String(spec.kind || 'nas'),
    uri: String(spec.uri || ''),
    container_path: String(spec.containerPath || spec.container_path || ''),
    config_json: typeof spec.config === 'string' ? spec.config : JSON.stringify(spec.config || {}),
    credential_ref: String(spec.credentialRef || spec.credential_ref || ''),
    scope_type: String(spec.scopeType || spec.scope_type || 'global'),
    scope_id: spec.scopeId || spec.scope_id ? String(spec.scopeId || spec.scope_id) : '',
    writable: spec.writable ? 1 : 0,
    enabled: spec.enabled ? 1 : 0,
    config_version: Number(spec.configVersion || spec.config_version) || 1,
  };
  const db = getDb();
  const existing = await db.all('SELECT id FROM app_mounts WHERE id = ?', row.id);
  if (existing?.length) {
    await db.run(
      `UPDATE app_mounts SET name=?, kind=?, uri=?, container_path=?, config_json=?,
       credential_ref=?, scope_type=?, scope_id=?, writable=?, enabled=?, config_version=?,
       updated_at=? WHERE id=?`,
      row.name, row.kind, row.uri, row.container_path, row.config_json,
      row.credential_ref, row.scope_type, row.scope_id, row.writable, row.enabled,
      row.config_version, Math.floor(Date.now() / 1000), row.id,
    );
  } else {
    await db.run(
      `INSERT INTO app_mounts (id, name, kind, uri, container_path, config_json,
        credential_ref, scope_type, scope_id, writable, enabled, config_version)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      row.id, row.name, row.kind, row.uri, row.container_path, row.config_json,
      row.credential_ref, row.scope_type, row.scope_id, row.writable, row.enabled,
      row.config_version,
    );
  }
  return row.id;
}

/** 默认种子：全部 enabled=0 —— 占位让代码路径可测，但不会被真实使用 */
export const DEFAULT_MOUNT_SEEDS = Object.freeze([
  {
    id: 'mount-nas-test-01',
    name: '测试 NAS（占位，未启用）',
    kind: 'nas',
    uri: 'nas://placeholder-not-configured/team',
    containerPath: '/mnt/nas',
    scopeType: 'global',
    writable: true,
    enabled: false,
    credentialRef: 'OPENLOG_TEST_NAS_CRED',
  },
  {
    id: 'mount-oss-test-01',
    name: '测试 OSS（占位，本批不交付）',
    kind: 'oss',
    uri: 'oss://placeholder-bucket/prefix',
    containerPath: '/mnt/data',
    scopeType: 'global',
    writable: true,
    enabled: false,
    credentialRef: 'OPENLOG_TEST_OSS_CRED',
  },
]);

/** 写入默认种子（幂等；已存在则跳过，不覆盖管理员的真实配置） */
export async function seedDefaultMounts() {
  const db = getDb();
  const seen = [];
  for (const s of DEFAULT_MOUNT_SEEDS) {
    const exists = await db.all('SELECT id FROM app_mounts WHERE id = ?', s.id);
    if (exists?.length) { seen.push({ id: s.id, skipped: true }); continue; }
    await upsertMount(s);
    seen.push({ id: s.id, skipped: false });
  }
  return seen;
}

/** 导出默认根，供测试对照 */
export const CONTAINER_ROOTS = Object.freeze([...DEFAULT_ROOTS]);
