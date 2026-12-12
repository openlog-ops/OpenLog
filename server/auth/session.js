/**
 * 会话（登录态）。
 *
 * 方案：**HMAC 签名的自包含 token**，服务端不存会话表。
 *
 * 为什么不用「服务端 session 表 + 随机 id」：
 *   · 重启后所有会话失效，正在运维的人会被踢出去
 *   · 还要考虑清理过期行、并发写
 * 自包含 token 的成本是「不能立即撤销」，所以每个请求都回落查一次用户：
 * 用户被禁用或降级后，下一次请求就按新角色算 —— 比「等 token 过期」安全得多。
 *
 * token 格式：`v1.<base64url(payload)>.<base64url(hmac)>`
 * payload: { uid, iat, exp }
 *
 * 注意：payload 里**不放角色**。角色每次从库里读，
 * 否则管理员把某人降为 viewer 后，对方凭旧 token 仍是 admin。
 */
import crypto from 'node:crypto';
import { findById, publicUser, touchLastLogin } from './users.js';

/** 会话有效期：12 小时。运维班次内够用，过夜要重登。 */
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** 用户状态缓存：避免每个请求都查库，但改动最多滞后这么久生效 */
const USER_CACHE_MS = 30_000;

const cache = new Map();

export class SessionError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function secret() {
  // 与 settings 加密复用同一把密钥来源；没配时用固定派生（并已有启动告警）
  const base = process.env.OPENLOG_SECRET_KEY || 'openlog-session-fallback';
  return crypto.createHash('sha256').update(`openlog-session-v1:${base}`).digest();
}

function b64(buf) {
  return Buffer.from(buf).toString('base64url');
}

export function signSession(userId, now = Date.now()) {
  const payload = { uid: String(userId), iat: Math.floor(now / 1000), exp: Math.floor((now + SESSION_TTL_MS) / 1000) };
  const body = b64(JSON.stringify(payload));
  const mac = b64(crypto.createHmac('sha256', secret()).update(body).digest());
  return `v1.${body}.${mac}`;
}

/**
 * 解析并验签 token。
 *
 * @returns {{ userId:string, exp:number } | null}
 */
export function parseSession(token, now = Date.now()) {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const [, body, mac] = parts;
  const expect = b64(crypto.createHmac('sha256', secret()).update(body).digest());
  // 长度不同时 timingSafeEqual 会抛，先比长度
  if (mac.length !== expect.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect))) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); }
  catch { return null; }
  if (!payload?.uid || !Number.isFinite(payload.exp)) return null;
  if (payload.exp * 1000 <= now) return null;
  return { userId: String(payload.uid), exp: payload.exp };
}

/** 读用户（带 30 秒缓存；禁用后最多延迟这么久生效） */
async function cachedUser(id, now = Date.now()) {
  const hit = cache.get(id);
  if (hit && now - hit.at < USER_CACHE_MS) return hit.user;
  const row = await findById(id);
  const user = row ? publicUser(row) : null;
  cache.set(id, { at: now, user });
  return user;
}

/** 用户被改过就要立刻失效，不能等 30 秒 */
export function forgetUser(id) {
  cache.delete(String(id || ''));
}

export function forgetAll() {
  cache.clear();
}

/**
 * 令牌认证。
 *
 * **只接受会话令牌**（每账号一枚，HMAC 签名 + 库里查状态）。
 * 曾经的全局共享令牌已移除：一把 token 全公司传、出事查不到人，
 * 而且它绕过了所有角色判定（等于人人 root）。
 *
 * 脚本、CI、监控拨测需要自动化凭据时，请由 root 建一个 `type='service'`
 * 的服务账号，用它的用户名密码换取会话令牌 —— 与人的账号走同一条链路，
 * 同样能审计到具体身份，也同样支持 WebSocket。
 *
 * @param {string} rawToken
 * @param {{isLoopback?:boolean, allowLoopback?:boolean}} [opts]
 */
export async function authenticate(rawToken, { isLoopback = false, allowLoopback = false } = {}) {
  if (!rawToken) {
    // 仅非生产环境允许回环免鉴权（本机开发/自检方便）
    if (allowLoopback && isLoopback) {
      return {
        kind: 'loopback', role: 'root',
        user: { id: 'local', username: 'local', displayName: '本机', role: 'root', orgId: null, type: 'human' },
      };
    }
    return null;
  }

  const parsed = parseSession(rawToken);
  if (!parsed) return null;
  const user = await cachedUser(parsed.userId);
  if (!user) return null;
  if (!user.enabled) return null;
  // kind 保留以区分「服务账号」与「人」，但两者走完全相同的角色判定
  return { kind: user.type === 'service' ? 'service' : 'session', role: user.role, user, exp: parsed.exp };
}

export async function login(username, password, verify) {
  const { findByUsername } = await import('./users.js');
  const row = await findByUsername(username);
  // 用户不存在与密码错误返回同一句话，避免被用来枚举账号
  const fail = new SessionError(401, '用户名或密码错误', 'BAD_CREDENTIALS');
  if (!row) throw fail;
  if (Number(row.enabled) === 0) throw new SessionError(403, '该账号已被禁用，请联系管理员', 'DISABLED');
  if (!verify(password, row.password_hash)) throw fail;
  forgetUser(row.id);
  await touchLastLogin(row.id);
  const user = publicUser(row);
  return { token: signSession(row.id), user, expiresIn: Math.floor(SESSION_TTL_MS / 1000) };
}

export const sessionTtlMs = SESSION_TTL_MS;
