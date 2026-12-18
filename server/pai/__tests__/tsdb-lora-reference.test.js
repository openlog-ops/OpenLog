/** C：LoRA 无 flops 的 6P 只作全参等效参考 → TSDB 只写 tokens/s、不写 mfu 序列；有 flops 才写 mfu。 */
import { describe, it, expect } from 'vitest';
import {
  evaluateTrainingMfu, tsdbSamplesFromEvaluation, DLC_TOKENS_METRIC, DLC_MFU_METRIC,
} from '../training-mfu.js';

const sample = (extra = {}) => ({
  step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.8-27b', dtype: 'bf16',
  params_active: 27, objective: 'sft', tuning: 'lora', framework: 'peft', stage: 'train',
  params_trainable: 0.1, ...extra,
});

describe('C：TSDB LoRA 参考口径', () => {
  it('LoRA 无 flops：mfuReferenceOnly=true；只写 tokens/s，不写 mfu', () => {
    const ev = evaluateTrainingMfu({ samples: [sample()], cardsFallback: 1, gpuName: 'A100' });
    expect(ev.available).toBe(true);
    expect(ev.mfuReferenceOnly).toBe(true);
    expect(ev.mfu).not.toBeNull();
    const out = tsdbSamplesFromEvaluation({ jobId: 'j-lora-ref', quotaId: 'q', model: 'm', evaluation: ev, timestamp: 123 });
    expect(out.map((s) => s.name)).toEqual([DLC_TOKENS_METRIC]);
    expect(out.some((s) => s.name === DLC_MFU_METRIC)).toBe(false);
  });
  it('LoRA 有 flops（estimated）：mfuReferenceOnly=false；写 tokens/s + mfu（多卡/单阶段同标签）', () => {
    const flops = 6 * 27e9 * 1000; // 本段总 FLOPs
    const ev = evaluateTrainingMfu({ samples: [sample({ flops, flops_source: 'estimated' })], cardsFallback: 1, gpuName: 'A100' });
    expect(ev.available).toBe(true);
    expect(ev.mfuReferenceOnly).toBe(false);
    expect(ev.mfuCaliber).toBe('flops');
    const out = tsdbSamplesFromEvaluation({ jobId: 'j-lora-flops', quotaId: 'q', model: 'm', evaluation: ev, timestamp: 123 });
    expect(out.map((s) => s.name).sort()).toEqual([DLC_MFU_METRIC, DLC_TOKENS_METRIC].sort());
  });
});
