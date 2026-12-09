/**
 * 异常断线的服务器必须自动重连。
 *
 * 事故：SSH 连上后网络抖动断开，guard 回调把状态写成 'disconnected' ——
 * 和「用户主动断开」同一个值；而 runReconnectPass 只挑 'error' 的机器。
 * 结果：异常断线的机器永远停在「已断开」，只能靠人点「重连」。
 *
 * 修复后引入 'lost' 状态：lost 自动重连，disconnected 不动。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC = fs.readFileSync(path.join(process.cwd(), 'server/remote.js'), 'utf8');

describe('异常断线的自动重连', () => {
  it('guard 回调把状态写成 lost，而不是 disconnected', () => {
    const guardCall = SRC.slice(SRC.indexOf('guardSshConnection(ssh, `服务器'));
    expect(guardCall.slice(0, 900)).toContain("srv.status = 'lost'");
  });

  it('自动重连同时覆盖 error 与 lost', () => {
    expect(SRC).toMatch(/s\.status !== 'error' && s\.status !== 'lost'/);
  });

  it('用户主动断开仍然不被重连', () => {
    // disconnectServer 明确把状态设为 disconnected，并清掉重试计划
    const fn = SRC.slice(SRC.indexOf('export async function disconnectServer'));
    expect(fn.slice(0, 700)).toContain("server.status = 'disconnected'");
    expect(fn.slice(0, 700)).toContain('retryState.delete(id)');
  });
});
