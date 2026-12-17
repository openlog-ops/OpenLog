import { describe, it, expect } from 'vitest';
import { buildQuotaScopeCopy, quotaModelLabel } from '../quotaScope';

describe('T1 quotaScope 文案（四类场景）', () => {
  it('GP7V 默认：机型 GP7V；数据按所选配额；规则仅适用 GP7V', () => {
    const c = buildQuotaScopeCopy({ quotaId: 'ai_pai_quota', option: { name: 'ai_pai_quota', gpuType: 'GP7V' } });
    expect(c.nameLine).toBe('当前配额：ai_pai_quota（GP7V）');
    expect(c.dataLine).toContain('按所选配额');
    expect(c.dataLine).not.toContain('均跟随');
    expect(c.ruleLine).toBe('规则：v0.4 仅适用于 GP7V');
  });
  it('A100/L20 非 GP7V：显示规格名 A100-80G / L20；规则不适用', () => {
    expect(quotaModelLabel({ gpuType: 'GU7E', gpuSpec: 'A100-80G' })).toBe('A100-80G');
    expect(quotaModelLabel({ gpuType: 'GU8IS', gpuSpec: 'GU8IS' })).toBe('L20');
    const c = buildQuotaScopeCopy({ quotaId: 'q-b', option: { name: 'Experiment', gpuType: 'GU7E', gpuSpec: 'A100-80G', resourceType: 'Lingjun' } });
    expect(c.nameLine).toBe('当前配额：Experiment（A100-80G）');
    expect(c.ruleLine).toBe('规则：v0.4 仅适用于 GP7V，当前配额不适用');
  });
  it('ECS（L20）：顶部带 ECS；规则明确 ECS 不适用', () => {
    const c = buildQuotaScopeCopy({ quotaId: 'q-c', option: { name: 'Inference-L20', gpuType: 'GU8IS', resourceType: 'ECS' } });
    expect(c.nameLine).toBe('当前配额：Inference-L20（L20 · ECS）');
    expect(c.ruleLine).toBe('规则：v0.4 仅适用于 GP7V，当前 ECS 配额不适用');
  });
  it('未接入/不可用（quotaError）：数据未接入；未知机型适用性待确认', () => {
    const c = buildQuotaScopeCopy({ quotaId: 'q-zzz', option: null, quotaError: '配额不在白名单' });
    expect(c.nameLine).toBe('当前配额：q-zzz（机型未知）');
    expect(c.dataLine).toContain('未接入');
    expect(c.ruleLine).toContain('适用性待确认');
  });
});
