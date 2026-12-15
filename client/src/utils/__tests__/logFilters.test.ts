/**
 * P2-4：日志搜索范围（message + source + metadata）—— 前端实时推送行的匹配
 * 必须与服务端 /api/logs 的 search 同一范围。
 */
import { describe, it, expect } from 'vitest';
import { matchesLogFilters } from '../logFilters';
import type { Log } from '../../types';

const base: Log = {
  id: '1',
  timestamp: '2026-12-16T00:00:00.000Z',
  level: 'INFO',
  message: 'hello world',
  source: '默认服务/micro.log',
};

describe('★ P2-4 matchesLogFilters', () => {
  it('搜 micro 命中 source（默认服务/micro.log）', () => {
    expect(matchesLogFilters(base, 'micro', '')).toBe(true);
  });
  it('搜正文仍命中（大小写不敏感）', () => {
    expect(matchesLogFilters({ ...base, message: 'CUDA out of memory' }, 'cuda', '')).toBe(true);
  });
  it('metadata 也可搜到', () => {
    expect(matchesLogFilters({ ...base, metadata: JSON.stringify({ trace: 'META-TOKEN' }) }, 'meta-token', '')).toBe(true);
  });
  it('与 source 名不相关且正文不匹配 → false', () => {
    expect(matchesLogFilters({ ...base, source: '默认服务/other.log' }, 'micro', '')).toBe(false);
  });
  it('levelFilter 仍生效（AND 关系）', () => {
    expect(matchesLogFilters({ ...base, level: 'ERROR' }, 'micro', 'INFO')).toBe(false);
    expect(matchesLogFilters({ ...base, level: 'INFO' }, '', 'INFO')).toBe(true);
  });
});
