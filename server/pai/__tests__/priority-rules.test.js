/**
 * 档位规则模块（后端唯一来源）：能力载荷、适用性、配额 gpuType 解析（env 覆盖，不联网）。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  buildPriorityRules, priorityApplicable, priorityApplicableForSnapshot, isGp7vGpuType,
  resolveQuotaGpuType, resolveRequestQuotaSnapshot, _resetQuotaGpuTypeCacheForTests,
} from '../priority-rules.js';

beforeEach(() => {
  _resetQuotaGpuTypeCacheForTests();
  delete process.env.OPENLOG_PAI_QUOTA;
  delete process.env.OPENLOG_PAI_QUOTA_IDS;
  delete process.env.OPENLOG_PAI_QUOTA_GPU_TYPE;
  delete process.env.OPENLOG_PAI_QUOTA_GPU_TYPE_MAP;
});

describe('★ 能力载荷 buildPriorityRules（GP7V）', () => {
  it('GP7V：applicable=true / p0Available=true / P0 上限 88（16 预留+72 常规）/ P1 72 / 96-8 分区', () => {
    const r = buildPriorityRules({ quotaId: 'q-gp7v', gpuType: 'GP7V' });
    expect(r.applicable).toBe(true);
    expect(r.p0Available).toBe(true);
    expect(r.levels.map((l) => l.key)).toEqual(['P0', 'P1']);
    expect(r.levels[0]).toMatchObject({ label: 'P0 紧急', zone: 'p0', singleCap: 88, poolCap: 88 });
      expect(r.levels[0].title).toContain('16 卡预留');
      expect(r.levels[0].title).toContain('最高 88');
      expect(r.levels[0].description).not.toContain('单次最多 16 卡');
      expect(r.levels[0].description).toContain('常规池余量');
    expect(r.levels[1]).toMatchObject({ label: 'P1 常规', zone: 'normal', singleCap: 72, poolCap: 72 });
    expect(r.zone).toEqual({ quotaTotal: 96, dswCards: 8, p0Cards: 16, normalPoolCards: 72 });
    expect(r.singleCap).toEqual({ P0: 88, P1: 72 });
    expect(r.poolCap).toEqual({ P0: 88, P1: 72 });
    expect(r.policyVersion).toBeTruthy();
    expect(r.message).toBeNull();
    // P2 不展示（新申请）
    expect(r.levels.some((l) => l.key === 'P2')).toBe(false);
  });

  it('非 GP7V（A100/L20）：applicable=false / p0Available=false / levels 空 / 不适用文案', () => {
    const r = buildPriorityRules({ quotaId: 'q-a100', gpuType: 'A100-80G' });
    expect(r.applicable).toBe(false);
    expect(r.p0Available).toBe(false);
    expect(r.levels).toEqual([]);
    expect(r.zone).toBeNull();
    expect(r.singleCap).toEqual({});
    expect(r.message).toContain('不适用');
    expect(r.message).toContain('GP7V');
  });

  it('未知 gpuType（空）：按旧行为 GP7V 兼容（applicable=true）', () => {
    const r = buildPriorityRules({ quotaId: '', gpuType: '' });
    expect(r.applicable).toBe(true);
    expect(r.p0Available).toBe(true);
  });
});

describe('★ priorityApplicable / isGp7vGpuType', () => {
  it('GP7V → true；A100/L20 → false；空 → true（旧兼容）', () => {
    expect(isGp7vGpuType('GP7V')).toBe(true);
    expect(isGp7vGpuType('gp7v')).toBe(true);
    expect(priorityApplicable('GP7V')).toBe(true);
    expect(priorityApplicable('A100-80G')).toBe(false);
    expect(priorityApplicable('L20')).toBe(false);
    expect(priorityApplicable('')).toBe(true);
  });
});

describe('★ resolveQuotaGpuType（env 覆盖，不联网）', () => {
  it('OPENLOG_PAI_QUOTA_GPU_TYPE 覆盖单配额 gpuType', async () => {
    process.env.OPENLOG_PAI_QUOTA = 'q-a100';
    process.env.OPENLOG_PAI_QUOTA_GPU_TYPE = 'A100-80G';
    expect(await resolveQuotaGpuType({ quotaId: 'q-a100' })).toBe('A100-80G');
  });

  it('OPENLOG_PAI_QUOTA_GPU_TYPE_MAP 按配额 id 映射', async () => {
    process.env.OPENLOG_PAI_QUOTA_GPU_TYPE_MAP = JSON.stringify({ 'q-gp7v': 'GP7V', 'q-a100': 'A100-80G' });
    expect(await resolveQuotaGpuType({ quotaId: 'q-gp7v' })).toBe('GP7V');
    expect(await resolveQuotaGpuType({ quotaId: 'q-a100' })).toBe('A100-80G');
  });

  it('无配置/无凭据 → 返回空（未知；不猜）', async () => {
    expect(await resolveQuotaGpuType({ quotaId: '' })).toBe('');
    process.env.OPENLOG_PAI_QUOTA = 'q-xx';
    expect(await resolveQuotaGpuType({ quotaId: 'q-xx' })).toBe('');
  });

  it('resolveRequestQuotaSnapshot 取 readQuotaConfig 的默认配额', async () => {
    process.env.OPENLOG_PAI_QUOTA_IDS = 'q-gp7v,q-a100';
    process.env.OPENLOG_PAI_QUOTA = 'q-a100';
    process.env.OPENLOG_PAI_QUOTA_GPU_TYPE_MAP = JSON.stringify({ 'q-gp7v': 'GP7V', 'q-a100': 'A100-80G' });
    const snap = await resolveRequestQuotaSnapshot(process.env);
    expect(snap.quotaId).toBe('q-a100');
    expect(snap.gpuType).toBe('A100-80G');
  });
});

describe('★ priorityApplicableForSnapshot（配额已配置但 gpuType 未知 → fail-closed）', () => {
  it('已配置 quotaId 且 gpuType 未知（解析失败）→ false（不回退 GP7V）', () => {
    expect(priorityApplicableForSnapshot({ quotaId: 'q-a100-unknown', gpuType: '' })).toBe(false);
  });
  it('未配置配额（quotaId 空）且 gpuType 未知 → true（旧行为兼容）', () => {
    expect(priorityApplicableForSnapshot({ quotaId: '', gpuType: '' })).toBe(true);
  });
  it('GP7V → true；A100-80G → false', () => {
    expect(priorityApplicableForSnapshot({ quotaId: 'q-gp7v', gpuType: 'GP7V' })).toBe(true);
    expect(priorityApplicableForSnapshot({ quotaId: 'q-a100', gpuType: 'A100-80G' })).toBe(false);
  });
  it('buildPriorityRules：配额已配置但 gpuType 未知 → applicable=false 且 message 说明无法确认机型', () => {
    const r = buildPriorityRules({ quotaId: 'q-a100-unknown', gpuType: '' });
    expect(r.applicable).toBe(false);
    expect(r.p0Available).toBe(false);
    expect(r.message).toContain('无法确认当前配额机型');
  });
});

describe('T3：resolveQuotaGpuType 代号归一化（不动 priorityApplicable）', () => {
  it('env map 的 GU7E→A100-80G、GU8IS→L20；GU7E/GU8IS 仍非 GP7V（P0/P2 继续拒绝）', async () => {
    process.env.OPENLOG_PAI_QUOTA_GPU_TYPE_MAP = JSON.stringify({ 'q-a100': 'GU7E', 'q-l20': 'GU8IS' });
    expect(await resolveQuotaGpuType({ quotaId: 'q-a100' })).toBe('A100-80G');
    expect(await resolveQuotaGpuType({ quotaId: 'q-l20' })).toBe('L20');
    expect(priorityApplicable('GU7E')).toBe(false);
    expect(priorityApplicable('GU8IS')).toBe(false);
    expect(priorityApplicableForSnapshot({ quotaId: 'q-a100', gpuType: 'A100-80G' })).toBe(false);
    expect(priorityApplicableForSnapshot({ quotaId: 'q-l20', gpuType: 'L20' })).toBe(false);
  });
});
