/**
 * WebSocket 升级时的 token 判定。
 *
 * 背景（真实事故）：补上用户登录后，HTTP 侧全部正常，但 WebSocket 只认
 * 「共享令牌定值比较」—— 会话 token 是每人一枚的签名串，永远匹配不上，
 * 于是**登录成功却连不上实时推送**（升级被 401）。页面看着好好的，推送全哑。
 *
 * 这里守住三件事：
 *   1. extraCheck 能放行会话令牌
 *   2. 共享令牌的老路径不受影响
 *   3. extraCheck 抛错时不影响定值比较，也不会误放行
 */
import { describe, it, expect } from 'vitest';
import { isTokenValid, evaluateUpgradeRequest } from '../../ws-auth.js';

const SHARED = 'shared-token-value-abcdefghijklmnop';
const SESSION = 'v1.eyJ1aWQiOiJ1LTEiLCJleHAiOjllOX0.fake-mac';

/** 造一个带 Sec-WebSocket-Protocol 的最小 req */
function reqWithProtocol(value, url = '/ws') {
  return { headers: { 'sec-websocket-protocol': value }, url };
}

describe('isTokenValid · 两种凭据', () => {
  it('共享令牌（定值比较）仍然有效', () => {
    expect(isTokenValid(SHARED, SHARED)).toBe(true);
    expect(isTokenValid('wrong', SHARED)).toBe(false);
  });

  it('extraCheck 放行会话令牌（这正是修复点）', () => {
    const check = (t) => t === SESSION;
    expect(isTokenValid(SESSION, SHARED, undefined, check)).toBe(true);
  });

  it('extraCheck 返回 false 时，仍按定值比较判定', () => {
    const check = () => false;
    expect(isTokenValid(SHARED, SHARED, undefined, check)).toBe(true);
    expect(isTokenValid(SESSION, SHARED, undefined, check)).toBe(false);
  });

  it('extraCheck 抛错时不放行、也不影响后续比较', () => {
    const boom = () => { throw new Error('boom'); };
    expect(isTokenValid(SESSION, SHARED, undefined, boom)).toBe(false);
    // 共享令牌仍然通过（异常没有把整个判定打断）
    expect(isTokenValid(SHARED, SHARED, undefined, boom)).toBe(true);
  });

  it('空 token 一律无效，即使 extraCheck 说有效', () => {
    expect(isTokenValid('', SHARED, undefined, () => true)).toBe(false);
  });
});

describe('evaluateUpgradeRequest · 子协议携带会话令牌', () => {
  it('协议里带会话令牌 + extraCheck 通过 → ok', () => {
    const r = evaluateUpgradeRequest(
      reqWithProtocol(`openlog.v1, token.${SESSION}`),
      { expectedToken: SHARED, extraCheck: (t) => t === SESSION },
    );
    expect(r.ok).toBe(true);
    expect(r.token).toBe(SESSION);
    expect(r.source).toBe('protocol');
  });

  it('没有 extraCheck 时会话令牌被拒（回归：曾经 401 的原因）', () => {
    const r = evaluateUpgradeRequest(
      reqWithProtocol(`openlog.v1, token.${SESSION}`),
      { expectedToken: SHARED },
    );
    expect(r.ok).toBe(false);
  });

  it('伪造令牌即使形状像会话令牌也过不去', () => {
    const r = evaluateUpgradeRequest(
      reqWithProtocol('openlog.v1, token.v1.ZmFrZQ.ZmFrZQ'),
      { expectedToken: SHARED, extraCheck: () => false },
    );
    expect(r.ok).toBe(false);
  });
});
