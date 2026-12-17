/**
 * T8：A100 四场景 16 条 PERF 固化为 fixture，验证解析与 6P/flops/LoRA 参考/RL 多阶段口径。
 * 数据来自真实 A100 探针日志（synthetic probe-mlp），不需要云作业。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { parsePerfSamples, evaluateTrainingMfu } from '../training-mfu.js';

const fx = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'server/pai/__tests__/fixtures/a100-probe-4cases-20261218.json'), 'utf8'));
const evalCase = (key) => {
  const c = fx.cases[key];
  return {
    samples: parsePerfSamples(c.lines.join('\n')),
    ev: evaluateTrainingMfu({ text: c.lines.join('\n'), cardsFallback: 1, modelFallback: 'probe-mlp', displayName: c.displayName, gpuName: 'A100' }),
  };
};

describe('T8 A100 四场景 fixture 数据验证', () => {
  it('每个 case 16 条 PERF，字段/前缀归一化正确', () => {
    for (const key of ['sft_full', 'lora_nof', 'lora_flops', 'rl_multi']) {
      const { samples } = evalCase(key);
      expect(samples.length, key).toBe(16);
      expect(samples.every((s) => s.tokens === 131072 && s.cards === 1 && s.model === 'probe-mlp' && s.dtype === 'bf16')).toBe(true);
      expect(samples.every((s) => s.paramsActiveB === 0.268435456)).toBe(true);
    }
    expect(evalCase('sft_full').samples[0]).toMatchObject({ objective: 'sft', tuning: 'full', stage: 'train', flops: null });
    expect(evalCase('lora_nof').samples[0]).toMatchObject({ objective: 'sft', tuning: 'lora', stage: 'train', flops: null, paramsTrainableB: 0.01 });
    expect(evalCase('lora_flops').samples[0]).toMatchObject({ tuning: 'lora', flopsSource: 'estimated', paramsTrainableB: 0.01 });
    expect(evalCase('lora_flops').samples[0].flops).toBeCloseTo(211106232532992, 0);
    const rl = evalCase('rl_multi').samples;
    expect(rl[0]).toMatchObject({ step: 1, objective: 'rl', stage: 'rollout', role: 'actor', flops: null });
    expect(rl[1]).toMatchObject({ step: 2, objective: 'rl', stage: 'train', role: 'actor', flops: null });
    expect(rl.filter((s) => s.stage === 'train').length).toBe(8);
    expect(rl.filter((s) => s.stage === 'rollout').length).toBe(8);
  });

  it('SFT full：6P 口径 available true、mfu 71.23、峰值 312、16 samples、synthetic', () => {
    const { ev } = evalCase('sft_full');
    expect(ev).toMatchObject({
      available: true, mfu: 71.23, tokensPerSec: 137986.95, mfuCaliber: '6p', mfuReferenceOnly: false,
      samples: 16, firstStep: 1, lastStep: 16, cards: 1, peakTflops: 312, synthetic: true,
    });
    expect(ev.flags).toEqual([]);
    expect(ev.achievedTflops).toBeCloseTo(222.24, 1);
  });

  it('LoRA 无 flops：available true 但 mfuReferenceOnly=true + MFU_REFERENCE_ONLY；tokens/s 主值；paramsTrainable 仅展示', () => {
    const { ev } = evalCase('lora_nof');
    expect(ev).toMatchObject({
      available: true, mfu: 71.66, tokensPerSec: 138817.52, mfuCaliber: '6p', mfuReferenceOnly: true,
      samples: 16, peakTflops: 312, paramsTrainableB: 0.01,
    });
    expect(ev.flags).toContain('MFU_REFERENCE_ONLY');
  });

  it('LoRA 有 flops：mfuCaliber=flops、mfuReferenceOnly=false、flopsSource=estimated、覆盖 100%', () => {
    const { ev } = evalCase('lora_flops');
    expect(ev).toMatchObject({
      available: true, mfu: 71.56, tokensPerSec: 138629.01, mfuCaliber: 'flops', mfuReferenceOnly: false,
      samples: 16, peakTflops: 312,
    });
    const st = ev.stages?.[0] || ev;
    expect(st).toMatchObject({ flopsSource: 'estimated', flopsSamples: 16, flopsCoverage: 1 });
    expect(ev.flags).toEqual([]);
  });

  it('RL 多阶段：顶层 MULTI_STAGE；train 6P mfu 71.6（8 samples, step 2..16）；rollout MISSING_FLOPS tokens/s（8 samples, step 1..15）', () => {
    const { ev } = evalCase('rl_multi');
    expect(ev).toMatchObject({ available: false, code: 'MULTI_STAGE', mfu: null, tokensPerSec: null, samples: 16 });
    expect(ev.stages).toHaveLength(2);
    const train = ev.stages.find((s) => s.stage === 'train');
    const rollout = ev.stages.find((s) => s.stage === 'rollout');
    expect(train).toMatchObject({
      available: true, mfu: 71.6, tokensPerSec: 138708.45, mfuCaliber: '6p', mfuReferenceOnly: false,
      samples: 8, firstStep: 2, lastStep: 16, cards: 1, peakTflops: 312,
    });
    expect(rollout).toMatchObject({
      available: false, code: 'MISSING_FLOPS', mfu: null, tokensPerSec: 139049.55,
      samples: 8, firstStep: 1, lastStep: 15, cards: 1, peakTflops: 312,
    });
  });
});
