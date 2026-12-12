/**
 * 构建标识（/api/ready 的 buildId）。
 *
 * 为什么值得测：这个项目反复出现「发版了但用户页面没变」，每次都靠人肉硬刷新。
 * 前端靠 buildId 判断「我手里这份是不是最新的」，一旦它算错：
 *   · 恒为 null  → 永远不提示，回到老问题
 *   · 每次变化   → 每个请求都提示「有新版本」，用户会直接无视所有提示
 * 所以这里锁住「读不到文件时返回 null（不误报）」这个行为。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC = fs.readFileSync(path.join(process.cwd(), 'server/auth/routes.js'), 'utf8');

describe('buildId', () => {
  it('/api/ready 返回 buildId（前端据此判断版本）', () => {
    expect(SRC).toContain('buildId: clientBuildId()');
  });

  it('用 index.html 的 mtime，不依赖手写版本号', () => {
    // 版本号在开发期经常忘记改；构建产物的时间每次都会变
    expect(SRC).toMatch(/index\.html/);
    expect(SRC).toMatch(/mtimeMs/);
  });

  it('读不到文件时返回 null，避免误报「有新版本」', () => {
    // catch 分支必须是 id = null，而不是抛错或返回固定值
    expect(SRC).toMatch(/catch\s*\{\s*id = null;/);
  });

  it('结果有缓存，不是每个请求都 stat 文件', () => {
    expect(SRC).toMatch(/buildIdCache/);
  });
});
