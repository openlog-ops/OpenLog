/**
 * 配额白名单解析（多配额 · 第 1 步）。
 *
 * 规则（管理员批准）：OPENLOG_PAI_QUOTA_IDS > OPENLOG_PAI_QUOTA > 空；
 * 默认配额 = OPENLOG_PAI_QUOTA（若在列表）否则列表第一项；
 * query.quotaId 不在列表 → 400 QUOTA_NOT_ALLOWED（不静默回退）；
 * 重复 query（数组）→ 400；空/没传 → 默认配额。
 */
import { describe, it, expect } from 'vitest';
import { readQuotaConfig, resolveQuota } from '../quota-resolve.js';

describe('readQuotaConfig', () => {
  it('都没设 → 空列表 / 默认空（旧行为）', () => {
    expect(readQuotaConfig({})).toEqual({ list: [], defaultQuota: '' });
  });
  it('只设 OPENLOG_PAI_QUOTA → 列表=[它]，默认=它', () => {
    expect(readQuotaConfig({ OPENLOG_PAI_QUOTA: 'q1' })).toEqual({ list: ['q1'], defaultQuota: 'q1' });
  });
  it('IDS 去空白/去重/去空项', () => {
    expect(readQuotaConfig({ OPENLOG_PAI_QUOTA_IDS: ' a , b ,a , ' })).toEqual({ list: ['a', 'b'], defaultQuota: 'a' });
  });
  it('单值在列表里 → 默认=它', () => {
    expect(readQuotaConfig({ OPENLOG_PAI_QUOTA: 'b', OPENLOG_PAI_QUOTA_IDS: 'a,b' })).toEqual({ list: ['a', 'b'], defaultQuota: 'b' });
  });
  it('单值不在列表里 → 默认=列表第一项', () => {
    expect(readQuotaConfig({ OPENLOG_PAI_QUOTA: 'z', OPENLOG_PAI_QUOTA_IDS: 'a,b' })).toEqual({ list: ['a', 'b'], defaultQuota: 'a' });
  });
  it('IDS 设了但为空串 → 回退单值', () => {
    expect(readQuotaConfig({ OPENLOG_PAI_QUOTA_IDS: ' , ', OPENLOG_PAI_QUOTA: 'q1' })).toEqual({ list: ['q1'], defaultQuota: 'q1' });
  });
});

describe('resolveQuota', () => {
  const env = { OPENLOG_PAI_QUOTA: 'q1', OPENLOG_PAI_QUOTA_IDS: 'q1,q2' };

  it('没传 quotaId → 默认配额', () => {
    expect(resolveQuota({ query: {}, env })).toMatchObject({ ok: true, quotaId: 'q1' });
  });
  it('空 quotaId → 默认配额', () => {
    expect(resolveQuota({ query: { quotaId: '' }, env })).toMatchObject({ ok: true, quotaId: 'q1' });
  });
  it('在白名单 → 用它', () => {
    expect(resolveQuota({ query: { quotaId: 'q2' }, env })).toMatchObject({ ok: true, quotaId: 'q2' });
  });
  it('★ 不在白名单 → 400 QUOTA_NOT_ALLOWED，error 里带可选列表', () => {
    const r = resolveQuota({ query: { quotaId: 'q9' }, env });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('QUOTA_NOT_ALLOWED');
    expect(r.error).toContain('q9');
    expect(r.error).toContain('q1, q2');
  });
  it('★ 重复参数（数组）→ 400（不隐式转字符串）', () => {
    const r = resolveQuota({ query: { quotaId: ['q1', 'q2'] }, env });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('QUOTA_NOT_ALLOWED');
  });
  it('白名单为空时传 quotaId → 400；不传 → 空', () => {
    expect(resolveQuota({ query: { quotaId: 'q1' }, env: {} }).ok).toBe(false);
    expect(resolveQuota({ query: {}, env: {} })).toMatchObject({ ok: true, quotaId: '' });
  });
  it('只设 OPENLOG_PAI_QUOTA（无 IDS）→ 该配额可传，别的 400（3011 兼容）', () => {
    const e = { OPENLOG_PAI_QUOTA: 'q1' };
    expect(resolveQuota({ query: { quotaId: 'q1' }, env: e }).ok).toBe(true);
    expect(resolveQuota({ query: { quotaId: 'q2' }, env: e }).ok).toBe(false);
  });
});
