/**
 * 复核台的资源预检展示（派单四条要求）。
 *
 * 这里锁的是**展示层的安全语义**，不是接口本身：
 *   · unknown（节点没核全）绝不能显示成「可安排」
 *   · 采样时间必须存在
 *   · 落点要展示
 * 用静态断言的原因是这些是渲染条件，跑 DOM 成本高且易因无关改动红。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(resolve(HERE, '../Review.tsx'), 'utf8');

describe('资源预检的三态展示', () => {
  it('candidate 才显示「账面可安排」', () => {
    expect(SRC).toContain("precheck.plan.status === 'candidate' ? '账面可安排'");
  });

  it('wait 显示「需要排队」', () => {
    expect(SRC).toContain("precheck.plan.status === 'wait' ? '需要排队'");
  });

  it('unknown 显示「无法预检，请刷新」，不是绿勾', () => {
    expect(SRC).toMatch(/'无法预检，请刷新'/);
    // 兜底分支不能落到 emerald（绿色 = 通过）
    const fallback = SRC.slice(SRC.indexOf("'无法预检，请刷新'"), SRC.indexOf("precheck.plan.reason"));
    expect(fallback).not.toContain('emerald');
  });
});

describe('采样时间与保留节点标注', () => {
  it('展示 sampledAt（否则旧数会被当实时）', () => {
    expect(SRC).toMatch(/precheck\.sampledAt/);
    expect(SRC).toMatch(/采样于/);
  });

  it('未设高速通道时明确注明：结论未排除任何节点', () => {
    expect(SRC).toMatch(/当前未设高速通道/);
    expect(SRC).toMatch(/未排除任何节点/);
  });

  it('设了保留节点时显示被排除的节点', () => {
    expect(SRC).toMatch(/已排除高速通道保留节点/);
  });

  it('落点用「预计落点」措辞（候选 ≠ 已预留）', () => {
    expect(SRC).toMatch(/预计落点/);
  });
});

describe('规格映射', () => {
  it('draft 传给 allocation-plan 的是 replicas/gpu/cpu/memory 四个字段', () => {
    const idx = SRC.indexOf('/api/cloud/aliyun/allocation-plan');
    const block = SRC.slice(idx, idx + 400);
    for (const f of ['replicas', 'gpu', 'cpu', 'memory']) {
      expect(block, f).toContain(`${f}: draft.${f}`);
    }
  });

  it('改规格会作废结论并要求重算', () => {
    expect(SRC).toMatch(/setStale\(true\)/);
    expect(SRC).toMatch(/规格已改，结论作废/);
  });
});
