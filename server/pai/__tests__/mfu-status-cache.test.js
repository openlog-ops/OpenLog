import { describe, it, expect, beforeEach } from 'vitest';
import { classifyMfuStatus, recordMfuStatus, getMfuStatus, _clearMfuStatusCache } from '../mfu-status-cache.js';

describe('mfu-status-cache（列表状态轻量缓存）', () => {
  beforeEach(() => _clearMfuStatusCache());

  it('classifyMfuStatus：has = available 且非参考；multi = MULTI_STAGE；其余 missing；无缓存返回 null', () => {
    expect(classifyMfuStatus({ available: true, mfu: 3.37, mfuReferenceOnly: false })).toBe('has');
    expect(classifyMfuStatus({ available: true, mfu: 2, mfuReferenceOnly: true })).toBe('missing'); // LoRA 6P 仅参考不算有 MFU
    expect(classifyMfuStatus({ available: false, code: 'MISSING_PEAK' })).toBe('missing');
    expect(classifyMfuStatus({ available: false, code: 'NO_PERF_LINES' })).toBe('missing');
    expect(classifyMfuStatus({ available: false, code: 'MULTI_STAGE', stages: [{}, {}] })).toBe('multi');
    expect(classifyMfuStatus({ available: false, stages: [{}, {}] })).toBe('multi');
    expect(classifyMfuStatus(null)).toBe('missing');
    expect(getMfuStatus('never-seen')).toBeNull();
  });

  it('record/get 写入与覆盖；_clear 清空', () => {
    expect(recordMfuStatus('dlc-a', { available: true, mfu: 3, mfuReferenceOnly: false })).toBe('has');
    expect(getMfuStatus('dlc-a')).toBe('has');
    expect(recordMfuStatus('dlc-a', { available: false, code: 'MISSING_PEAK' })).toBe('missing');
    expect(getMfuStatus('dlc-a')).toBe('missing');
    recordMfuStatus('dlc-m', { available: false, code: 'MULTI_STAGE' });
    expect(getMfuStatus('dlc-m')).toBe('multi');
    _clearMfuStatusCache();
    expect(getMfuStatus('dlc-a')).toBeNull();
  });
});
