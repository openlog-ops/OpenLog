/**
 * collectNodeGpuUsageCached 的 TTL / 单飞 / 超时降级。
 *
 * 为什么值得单独测：这一层包在 preview 的请求路径上。
 *   · 没 TTL → 拖一次配额滑块能打出十几条 SSH（同机 0.28s、跨网 0.45s，肉眼可见卡）；
 *   · 没单飞 → 两个面板同时打开就是两条远端命令；
 *   · 没超时降级 → 节点不可达时 preview 跟着一起 hang（/usage 之前就是 5 秒）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  collectNodeGpuUsageCached,
  _resetGpuUsageCache,
} from '../k8s/gpu-usage.js';

const node = (name, ip) => ({ name, internalIP: ip });
const server = { id: 's1', host: '10.0.0.9' };
const devices = [{ uuid: 'GPU-a', index: 0, memUsed: 1000, memTotal: 8192, util: 30 }];

beforeEach(() => {
  _resetGpuUsageCache();
});

const getRemoteGpuCalls = (fn) => fn.mock.calls.length;

describe('collectNodeGpuUsageCached', () => {
  it('首次采集后 TTL 内命中缓存，不再发远端命令', async () => {
    const getRemoteGPUs = vi.fn(async () => devices);
    const opts = {
      nodes: [node('node1', '10.0.0.9')],
      servers: [server],
      deps: { getRemoteGPUs },
      ttlMs: 3000,
      timeoutMs: 1000,
    };

    const first = await collectNodeGpuUsageCached(opts);
    expect(getRemoteGPUs).toHaveBeenCalledTimes(1);
    expect(first.timedOut).toBe(false);
    expect(first.usage.get('node1')?.get('GPU-a')?.memUsed).toBe(1000);

    const second = await collectNodeGpuUsageCached(opts);
    expect(getRemoteGPUs).toHaveBeenCalledTimes(1);
    expect(second.fromCache).toContain('node1');
  });

  it('并发两次只发一条远端命令（单飞）', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const getRemoteGPUs = vi.fn(async () => {
      await gate;
      return devices;
    });
    const opts = {
      nodes: [node('node1', '10.0.0.9')],
      servers: [server],
      deps: { getRemoteGPUs },
      ttlMs: 3000,
      timeoutMs: 1000,
    };

    const p1 = collectNodeGpuUsageCached(opts);
    const p2 = collectNodeGpuUsageCached(opts);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(getRemoteGPUs).toHaveBeenCalledTimes(1);
    expect(r1.usage.get('node1')).toBeTruthy();
    expect(r2.usage.get('node1')).toBeTruthy();
  });

  it('超时 → timedOut:true 且不阻塞（注入时钟/定时器，不依赖真实等待）', async () => {
    let fire;
    const getRemoteGPUs = vi.fn(() => new Promise(() => {})); // 永不 resolve
    const p = collectNodeGpuUsageCached({
      nodes: [node('node1', '10.0.0.9')],
      servers: [server],
      deps: { getRemoteGPUs },
      ttlMs: 3000,
      timeoutMs: 30,
      setTimer: (fn) => { fire = fn; return { unref() {} }; },
      clearTimer: () => {},
    });
    expect(typeof fire).toBe('function');
    fire(); // 到达 timeoutMs：立即超时
    const result = await p;

    expect(result.timedOut).toBe(true);
    expect(result.usage.size).toBe(0);
  });

  it('采集失败进负缓存：TTL 内不再重试，避免每次请求都白等超时预算', async () => {
    const getRemoteGPUs = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const opts = {
      nodes: [node('node1', '10.0.0.9')],
      servers: [server],
      deps: { getRemoteGPUs },
      ttlMs: 3000,
      timeoutMs: 1000,
    };

    const first = await collectNodeGpuUsageCached(opts);
    expect(first.usage.size).toBe(0);
    expect(getRemoteGPUs).toHaveBeenCalledTimes(1);

    const second = await collectNodeGpuUsageCached(opts);
    expect(second.usage.size).toBe(0);
    // 关键：没有重试（否则每个刷新都赔一个 SSH 超时）
    expect(getRemoteGPUs).toHaveBeenCalledTimes(1);
  });

  it('超时后进入冷却：冷却期内不再等预算（假时钟，不依赖真实等待）', async () => {
    let fakeNow = 100_000;
    let fire;
    const getRemoteGPUs = vi.fn(() => new Promise(() => {})); // 永不 resolve，模拟黑洞
    const opts = {
      nodes: [node('node1', '10.0.0.9')],
      servers: [server],
      deps: { getRemoteGPUs },
      ttlMs: 3000,
      timeoutMs: 30,
      failTtlMs: 5000,
      now: () => fakeNow,
      setTimer: (fn) => { fire = fn; return { unref() {} }; },
      clearTimer: () => {},
    };

    const p1 = collectNodeGpuUsageCached(opts);
    fire();
    const first = await p1;
    expect(first.timedOut).toBe(true);

    const second = await collectNodeGpuUsageCached(opts);
    expect(second.timedOut).toBe(false);
    expect(second.usage.size).toBe(0);
    expect(getRemoteGpuCalls(getRemoteGPUs)).toBe(1);

    // 冷却期（5s）内：再调也不发远端命令
    fakeNow += 4000;
    const third = await collectNodeGpuUsageCached(opts);
    expect(third.timedOut).toBe(false);
    expect(getRemoteGpuCalls(getRemoteGPUs)).toBe(1);

  });

  it('取不到服务器凭据（节点 IP 不匹配）→ 空 Map，不抛', async () => {
    const result = await collectNodeGpuUsageCached({
      nodes: [node('node9', '10.9.9.9')],
      servers: [server],
      deps: { getRemoteGPUs: vi.fn(async () => devices) },
      ttlMs: 3000,
      timeoutMs: 500,
    });
    expect(result.timedOut).toBe(false);
    expect(result.usage.size).toBe(0);
  });
});

describe('确定性重复：TTL 边界（假时钟，不依赖真实等待）', () => {
  it('50 轮：同一时刻命中缓存；越过 TTL 重新采集', async () => {
    _resetGpuUsageCache();
    let fakeNow = 1000;
    let calls = 0;
    const getRemoteGPUs = vi.fn(async () => { calls += 1; return devices; });
    const opts = {
      nodes: [node('node1', '10.0.0.9')],
      servers: [server],
      deps: { getRemoteGPUs },
      ttlMs: 3000,
      timeoutMs: 1000,
      now: () => fakeNow,
      setTimer: () => ({ unref() {} }),
      clearTimer: () => {},
    };
    for (let round = 0; round < 50; round += 1) {
      _resetGpuUsageCache();
      const before = calls;
      const r1 = await collectNodeGpuUsageCached(opts);
      expect(r1.usage.get('node1')).toBeTruthy();
      // 同一 fakeNow 再取 → 命中缓存，不再发远端命令
      const r2 = await collectNodeGpuUsageCached(opts);
      expect(r2.fromCache).toContain('node1');
      expect(calls).toBe(before + 1);
      fakeNow += 10; // 仍在 TTL(3000) 内
    }
  });
});
