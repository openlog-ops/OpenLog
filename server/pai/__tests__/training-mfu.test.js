/**
 * 训练 MFU 通用解析/计算（第 1 批）：用真实 dlcm9 457 条 + B 探针 5 条 fixture，
 * 覆盖缺 P/缺峰值/缺卡数、去重、重启分段、TSDB 样本与参数优先级。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateTrainingMfu, inferTrainingMode, parsePerfSamples, segmentPerfSamples, resolveActiveParamsB,
  tsdbSamplesFromEvaluation, DLC_TOKENS_METRIC, DLC_MFU_METRIC,
} from '../training-mfu.js';
import { lookupPeakTflops, parseModelParamsB, lookupModelActiveParamsBTable } from '../../gpu-mfu.js';

const dir = path.join(process.cwd(), 'server/pai/__tests__/fixtures');
const dlcm9 = JSON.parse(fs.readFileSync(path.join(dir, 'dlcm9-qwen4-perf-samples.json'), 'utf8'));
const probe = JSON.parse(fs.readFileSync(path.join(dir, 'probe-mfu-perf.json'), 'utf8'));
const dlText = dlcm9.samples.map((s) => `QWEN4_PERF ${JSON.stringify(s)}`).join('\n');
const probeText = probe.samples.map((s) => `QWEN4_PERF ${JSON.stringify(s)}`).join('\n');

describe('训练 MFU 解析（通用 <PREFIX> {json}）', () => {
  it('认任意前缀（QWEN4_PERF 兼容）、跳过无 tokens/seconds 的行与坏行', () => {
    const text = [
      'noise',
      'QWEN4_PERF {"step":1,"tokens":100,"seconds":2,"cards":1,"model":"m","dtype":"bf16","params_active":3}',
      'PERF {"step":2,"tokens":200,"seconds":4,"cards":1,"model":"m","dtype":"bf16"}',
      "SFT {'replicas': 2, 'step': 3, 'loss': 0.1, 'seconds': 20}",
      'OTHER {"step":4,"loss":0.2,"seconds":20}',
      'BROKEN {"step":5,"tokens":10,"seconds":',
      'QWEN4_PERF {"step":6,"tokens":10,"seconds":0}',
      'QWEN4_PERF {"step":7,"tokens":10,"seconds":1,"cards":1,"cards":1}',
    ].join('\n');
    const s = parsePerfSamples(text);
    expect(s.map((x) => x.step)).toEqual([1, 2, 7]);
    expect(s[0]).toMatchObject({ prefix: 'QWEN4_PERF', tokens: 100, seconds: 2, cards: 1, model: 'm', dtype: 'bf16', paramsActiveB: 3 });
    expect(s[1]).toMatchObject({ prefix: 'PERF', paramsActiveB: null });
  });

  it('真实 dlcm9 fixture（457 条）：median tok/s 1843.68、MFU 3.37%、P=3B 来自模型名、peak 123', () => {
    const ev = evaluateTrainingMfu({ text: dlText, cardsFallback: dlcm9.job.requestGPU, modelFallback: dlcm9.job.displayName, gpuName: 'GP7V' });
    expect(ev.available).toBe(true);
    expect(ev.samples).toBe(457);
    expect(ev.tokensPerSec).toBe(1843.68);
    expect(ev.mfu).toBe(3.37);
    expect(ev.cards).toBe(8);
    expect(ev.peakTflops).toBe(123);
    expect(ev.paramsActiveB).toBe(3);
    expect(ev.paramsSource).toBe('name');
    expect(ev.firstStep).toBe(3073);
    expect(ev.lastStep).toBe(3529);
  });

  it('真实 B 探针 fixture（5 条）：tok/s 151703.70、MFU 99.32%、P 来自行内 params_active（个数归一化为 B）、dtype autocast_bf16', () => {
    const ev = evaluateTrainingMfu({ text: probeText, cardsFallback: 1, modelFallback: 'probe-mlp', gpuName: 'PPU-ZW810E' });
    expect(ev.available).toBe(true);
    expect(ev.samples).toBe(5);
    expect(ev.tokensPerSec).toBe(151703.7);
    expect(ev.mfu).toBe(99.32);
    expect(ev.paramsActiveB).toBeCloseTo(0.134217728, 9);
    expect(ev.paramsSource).toBe('line');
    expect(ev.cards).toBe(1);
    expect(ev.peakTflops).toBe(123);
  });

  it('参数优先级 line > table > name；缺 P → 缺；小写 b 修复', () => {
    expect(resolveActiveParamsB({ paramsActiveB: 0.5, model: 'qwen3.6-35b-a3b' })).toEqual({ value: 0.5, source: 'line' });
    expect(resolveActiveParamsB({ model: 'qwen3.6-35b-a3b' })).toEqual({ value: 3, source: 'table' });
    expect(resolveActiveParamsB({ model: 'qwen4-35b-a3b' })).toEqual({ value: 3, source: 'name' });
    expect(resolveActiveParamsB({ model: 'qwen3.5-4b' })).toEqual({ value: 4, source: 'name' });
    expect(resolveActiveParamsB({ model: 'unknown-model' })).toEqual({ value: null, source: null });
    expect(parseModelParamsB('qwen3.5-4b')).toBe(4);
    expect(lookupModelActiveParamsBTable('qwen3.6-35b-a3b')).toEqual({ activeB: 3, totalB: 35 });
  });

  it('缺峰值（未知型号 L200 / GP7V fp8 无值不回退 fp16）/ 缺 P / 缺卡数 → available:false + 原因；tokens/s 仍给', () => {
    let ev = evaluateTrainingMfu({ samples: [{ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16' }], gpuName: 'NVIDIA L200' });
    expect(ev.available).toBe(false); expect(ev.code).toBe('MISSING_PEAK'); expect(ev.mfu).toBeNull(); expect(ev.tokensPerSec).toBe(500);

    ev = evaluateTrainingMfu({ samples: [{ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'fp8' }], gpuName: 'GP7V' });
    expect(ev.available).toBe(false); expect(ev.code).toBe('MISSING_PEAK');
    expect(lookupPeakTflops('GP7V', 'fp8')).toBeNull();
    expect(lookupPeakTflops('A100', 'fp8')).toBeNull(); // 不回退 fp16

    ev = evaluateTrainingMfu({ samples: [{ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'unknown-model', dtype: 'bf16' }], gpuName: 'GP7V' });
    expect(ev.available).toBe(false); expect(ev.code).toBe('MISSING_P');

    ev = evaluateTrainingMfu({ samples: [{ step: 1, tokens: 1000, seconds: 2, model: 'qwen3.6-35b-a3b', dtype: 'bf16' }], gpuName: 'GP7V' });
    expect(ev.available).toBe(false); expect(ev.code).toBe('MISSING_CARDS');
  });

  it('NVIDIA L20（官方稠密峰值）：bf16 119.5 → available、MFU 7.53；fp8 239 → 3.77；未知 L200 仍缺峰值', () => {
    let ev = evaluateTrainingMfu({ samples: [{ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16' }], gpuName: 'NVIDIA L20' });
    expect(ev.available).toBe(true);
    expect(ev.peakTflops).toBe(119.5);
    expect(ev.mfu).toBe(7.53);
    ev = evaluateTrainingMfu({ samples: [{ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'fp8' }], gpuName: 'NVIDIA L20' });
    expect(ev.available).toBe(true);
    expect(ev.peakTflops).toBe(239);
    expect(ev.mfu).toBe(3.77);
    ev = evaluateTrainingMfu({ samples: [{ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16' }], gpuName: 'NVIDIA L200' });
    expect(ev.available).toBe(false); expect(ev.code).toBe('MISSING_PEAK'); expect(ev.tokensPerSec).toBe(500);
  });

  it('没有结构化行 → NO_PERF_LINES，tokens/s 也 null（不写 0）', () => {
    const ev = evaluateTrainingMfu({ text: 'SFT {...}\nloss=0.2', cardsFallback: 8, gpuName: 'GP7V' });
    expect(ev.available).toBe(false); expect(ev.code).toBe('NO_PERF_LINES');
    expect(ev.tokensPerSec).toBeNull(); expect(ev.mfu).toBeNull();
  });

  it('同 step 去重（后到覆盖）；step 回退视为重启 → 只按最新 run 计算', () => {
    const samples = [
      { step: 1, tokens: 100, seconds: 2, cards: 1, params_active: 3, model: 'qwen3.6-35b-a3b', dtype: 'bf16' },
      { step: 1, tokens: 200, seconds: 2, cards: 1, params_active: 3, model: 'qwen3.6-35b-a3b', dtype: 'bf16' },
      { step: 2, tokens: 100, seconds: 2, cards: 1, params_active: 3, model: 'qwen3.6-35b-a3b', dtype: 'bf16' },
      { step: 1, tokens: 50, seconds: 1, cards: 1, params_active: 3, model: 'qwen3.6-35b-a3b', dtype: 'bf16' },
    ];
    const runs = segmentPerfSamples(samples);
    expect(runs.map((r) => r.samples.length)).toEqual([2, 1]);
    const ev = evaluateTrainingMfu({ samples, gpuName: 'GP7V' });
    expect(ev.runs).toBe(2);
    expect(ev.samples).toBe(1);
    expect(ev.tokensPerSec).toBe(50);
    expect(ev.step).toBe(1);
  });

  it('TSDB 样本：可用时写 tokens/s + mfu；缺峰值只写 tokens/s，不写 0', () => {
    const ok = evaluateTrainingMfu({ text: dlText, cardsFallback: 8, modelFallback: dlcm9.job.displayName, gpuName: 'GP7V' });
    const s1 = tsdbSamplesFromEvaluation({ jobId: 'j1', quotaId: 'q1', evaluation: ok, timestamp: 123 });
    expect(s1.map((x) => x.name)).toEqual([DLC_TOKENS_METRIC, DLC_MFU_METRIC]);
    expect(s1[0]).toMatchObject({ labels: { jobId: 'j1', quotaId: 'q1' }, value: 1843.68, timestamp: 123 });
    const miss = evaluateTrainingMfu({ text: probeText, cardsFallback: 1, modelFallback: 'probe-mlp', gpuName: 'NVIDIA L200' });
    const s2 = tsdbSamplesFromEvaluation({ jobId: 'j2', evaluation: miss, timestamp: 124 });
    expect(s2.map((x) => x.name)).toEqual([DLC_TOKENS_METRIC]);
    const l20 = evaluateTrainingMfu({ text: dlText, cardsFallback: 8, modelFallback: dlcm9.job.displayName, gpuName: 'NVIDIA L20' });
    const s3 = tsdbSamplesFromEvaluation({ jobId: 'j3', evaluation: l20, timestamp: 125 });
    expect(s3.map((x) => x.name).sort()).toEqual([DLC_TOKENS_METRIC, DLC_MFU_METRIC].sort());
    expect(s3.find((x) => x.name === DLC_MFU_METRIC).value).toBe(3.47);
  });
});

describe('MFU 元数据 / >100 / 合成基准（B 批）', () => {
  it('L20 结果带 peakSource/peakConfidence/achievedTflops；普通结果 flags 空、caveat null', () => {
    const ev = evaluateTrainingMfu({ samples: [{ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16' }], gpuName: 'NVIDIA L20' });
    expect(ev.available).toBe(true);
    expect(ev.peakSource).toBe('spec-table-2026-12-20');
    expect(ev.peakConfidence).toBe('rated-unverified');
      expect(ev.peakDense).toBe(true);
    expect(ev.achievedTflops).toBe(9);
    expect(ev.flags).toEqual([]);
    expect(ev.caveat).toBeNull();
    expect(ev.synthetic).toBe(false);
    expect(ev.syntheticLabel).toBeNull();
  });

  it('MFU>100：保留原值不 clamp，flags=[MFU_GT_100] + caveat + achievedTflops + 峰值来源', () => {
    const ev = evaluateTrainingMfu({ samples: [{ step: 1, tokens: 8000, seconds: 1, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16' }], gpuName: 'GP7V' });
    expect(ev.available).toBe(true);
    expect(ev.mfu).toBe(117.07);
    expect(ev.flags).toEqual(['MFU_GT_100']);
    expect(ev.caveat).toContain('额定峰值');
    expect(ev.achievedTflops).toBe(144);
    expect(ev.peakSource).toBe('official-2026-12-17');
    expect(ev.peakConfidence).toBe('verified');
  });

  it('合成探针标注：model=probe-mlp 或 displayName=mfu-probe → synthetic；普通模型 false', () => {
    const synth = evaluateTrainingMfu({ samples: [{ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'probe-mlp', dtype: 'bf16', params_active: 0.268435456 }], gpuName: 'GP7V' });
    expect(synth.synthetic).toBe(true);
    expect(synth.syntheticLabel).toBe('合成基准（非真实训练）');
    const viaName = evaluateTrainingMfu({ samples: [{ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'unknown-model', dtype: 'bf16' }], gpuName: 'GP7V', displayName: 'mfu-probe-1card-20261217' });
    expect(viaName.synthetic).toBe(true);
    expect(viaName.syntheticLabel).toBe('合成基准（非真实训练）');
    const normal = evaluateTrainingMfu({ samples: [{ step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16' }], gpuName: 'GP7V' });
    expect(normal.synthetic).toBe(false);
    expect(normal.syntheticLabel).toBeNull();
  });
});

describe('规范 v1.1：objective/tuning/framework/stage/role/flops/多阶段（C1）', () => {
  const base = { step: 1, tokens: 1000, seconds: 2, cards: 1, model: 'qwen3.6-35b-a3b', dtype: 'bf16', params_active: 3 };

  it('新字段解析/输出：LoRA 无 flops → 6P 仅参考（mfuReferenceOnly/flags），params_trainable 仅展示', () => {
    const ev = evaluateTrainingMfu({
      samples: [{ ...base, objective: 'sft', tuning: 'lora', framework: 'unsloth', stage: 'train', role: 'actor', params_trainable: 0.12 }],
      gpuName: 'GP7V',
    });
    expect(ev.available).toBe(true);
    expect(ev.objective).toBe('sft');
    expect(ev.tuning).toBe('lora');
    expect(ev.framework).toBe('unsloth');
    expect(ev.stage).toBe('train');
    expect(ev.role).toBe('actor');
    expect(ev.paramsTrainableB).toBe(0.12);
    expect(ev.mfuCaliber).toBe('6p');
    expect(ev.mfuReferenceOnly).toBe(true);
    expect(ev.flags).toContain('MFU_REFERENCE_ONLY');
    expect(ev.mfu).toBe(7.32);
  });

  it('LoRA 有 flops → FLOPs 口径，不再是 reference only', () => {
    const ev = evaluateTrainingMfu({
      samples: [{ ...base, objective: 'sft', tuning: 'lora', framework: 'peft', stage: 'train', flops: 6.24e13, flops_source: 'measured', params_active: 0.1 }],
      gpuName: 'A100',
    });
    expect(ev.available).toBe(true);
    expect(ev.mfuCaliber).toBe('flops');
    expect(ev.mfuReferenceOnly).toBe(false);
    expect(ev.flopsSource).toBe('measured');
    expect(ev.tokensPerSec).toBe(500);
    // A100 bf16 312 TFLOPS：6.24e13/2 / 312e12 *100 = 10.0%
    expect(ev.mfu).toBe(10);
    expect(ev.achievedTflops).toBe(31.2);
  });

  it('RL stage 必填：缺 stage → MISSING_STAGE（不默认 train，mfu null，tokens/s 仍给）', () => {
    const ev = evaluateTrainingMfu({ samples: [{ ...base, objective: 'rl' }], gpuName: 'GP7V' });
    expect(ev.available).toBe(false);
    expect(ev.code).toBe('MISSING_STAGE');
    expect(ev.mfu).toBeNull();
    expect(ev.tokensPerSec).toBe(500);
    expect(ev.stage).toBe('');
  });

  it('rollout 无 flops → MISSING_FLOPS（不用 6P，仅 tokens/s）；有 flops 则 FLOPs 口径', () => {
    const noFlops = evaluateTrainingMfu({ samples: [{ ...base, objective: 'rl', stage: 'rollout' }], gpuName: 'GP7V' });
    expect(noFlops.available).toBe(false);
    expect(noFlops.code).toBe('MISSING_FLOPS');
    expect(noFlops.mfu).toBeNull();
    expect(noFlops.tokensPerSec).toBe(500);
    const withFlops = evaluateTrainingMfu({
      samples: [{ ...base, objective: 'rl', stage: 'rollout', flops: 1.23e13, flops_source: 'estimated' }],
      gpuName: 'A100',
    });
    expect(withFlops.available).toBe(true);
    expect(withFlops.mfuCaliber).toBe('flops');
    expect(withFlops.flopsSource).toBe('estimated');
    expect(withFlops.mfu).toBe(1.97);
  });

  it('flops 路径逐样本中位数；achievedTflops 为逐样本 flops/s 中位数；flops_source 记录', () => {
    const ev = evaluateTrainingMfu({
      samples: [
        { ...base, step: 1, flops: 6.24e12, seconds: 2, flops_source: 'framework' },
        { ...base, step: 2, flops: 1.248e13, seconds: 2, flops_source: 'framework' },
      ],
      gpuName: 'A100',
    });
    expect(ev.available).toBe(true);
    expect(ev.mfuCaliber).toBe('flops');
    expect(ev.samples).toBe(2);
    expect(ev.mfu).toBe(1.5); // (1% + 2%) / 2
    expect(ev.achievedTflops).toBe(4.68); // (3.12 + 6.24) / 2
    expect(ev.flopsSamples).toBe(2);
    expect(ev.flopsCoverage).toBe(1);
    expect(ev.flopsSource).toBe('framework');
  });

  it('同一阶段部分有 flops、部分没有 → 不混公式（走 6P），flopsCoverage=0.5', () => {
    const ev = evaluateTrainingMfu({
      samples: [
        { ...base, step: 1, flops: 1.23e13, flops_source: 'measured' },
        { ...base, step: 2 },
      ],
      gpuName: 'A100',
    });
    expect(ev.available).toBe(true);
    expect(ev.mfuCaliber).toBe('6p');
    expect(ev.mfu).toBe(2.88); // 6P 口径（没有把 flops 与 6P 混合）
    expect(ev.flopsSamples).toBe(1);
    expect(ev.flopsCoverage).toBe(0.5);
  });

  it('去重键 (role,stage,step)：同 role/stage/step 后到覆盖；不同 stage/role 互不覆盖', () => {
    const ev = evaluateTrainingMfu({
      samples: [
        { ...base, step: 1, tokens: 1000, seconds: 2, objective: 'rl', stage: 'train', role: 'actor' },
        { ...base, step: 1, tokens: 3000, seconds: 2, objective: 'rl', stage: 'train', role: 'actor' }, // 覆盖上一条
      ],
      gpuName: 'GP7V',
    });
    expect(ev.available).toBe(true);
    expect(ev.samples).toBe(1);
    expect(ev.tokensPerSec).toBe(1500); // 后到者 3000/2
    expect(ev.mfu).toBe(21.95); // 6*3e9*1500 / 123e12 *100

    const multi = evaluateTrainingMfu({
      samples: [
        { ...base, step: 1, tokens: 1000, seconds: 2, objective: 'rl', stage: 'train', role: 'actor' },
        { ...base, step: 1, tokens: 1000, seconds: 2, objective: 'rl', stage: 'train', role: 'critic' },
      ],
      gpuName: 'GP7V',
    });
    expect(multi.code).toBe('MULTI_STAGE');
    expect(multi.stages.length).toBe(2);
    expect(multi.stages.map((x) => x.role).sort()).toEqual(['actor', 'critic']);
  });

  it('多阶段：顶层 MULTI_STAGE / 不合成 MFU；各 stage 独立（train 7.32%，rollout 无 flops → MISSING_FLOPS）', () => {
    const ev = evaluateTrainingMfu({
      samples: [
        { ...base, objective: 'rl', stage: 'train' },
        { ...base, objective: 'rl', stage: 'rollout', tokens: 800 },
      ],
      gpuName: 'GP7V',
    });
    expect(ev.available).toBe(false);
    expect(ev.code).toBe('MULTI_STAGE');
    expect(ev.mfu).toBeNull();
    expect(ev.tokensPerSec).toBeNull();
    expect(ev.stages.length).toBe(2);
    const tr = ev.stages.find((x) => x.stage === 'train');
    const ro = ev.stages.find((x) => x.stage === 'rollout');
    expect(tr.available).toBe(true);
    expect(tr.mfu).toBe(7.32);
    expect(ro.available).toBe(false);
    expect(ro.code).toBe('MISSING_FLOPS');
    expect(ro.tokensPerSec).toBe(400);
  });

  it('TSDB：多阶段写 stage/role 标签序列（不写无 stage 的作业级）；LoRA 6P 参考不写 mfu', () => {
    const multi = evaluateTrainingMfu({
      samples: [
        { ...base, objective: 'rl', stage: 'train' },
        { ...base, objective: 'rl', stage: 'rollout', flops: 1.23e13, flops_source: 'measured' },
      ],
      gpuName: 'A100',
    });
    const samples = tsdbSamplesFromEvaluation({ jobId: 'j-multi', quotaId: 'q', model: 'm', evaluation: multi, timestamp: 123 });
    expect(samples.every((s) => s.labels.stage != null && s.labels.role != null)).toBe(true);
    expect(samples.some((s) => s.labels.stage === 'train' && s.name === DLC_MFU_METRIC)).toBe(true);
    expect(samples.some((s) => s.labels.stage === 'rollout' && s.name === DLC_MFU_METRIC)).toBe(true);
    expect(samples.filter((s) => s.labels.stage == null)).toEqual([]);

    const lora = evaluateTrainingMfu({
      samples: [{ ...base, objective: 'sft', tuning: 'lora', stage: 'train' }],
      gpuName: 'GP7V',
    });
    expect(lora.mfuReferenceOnly).toBe(true);
    const s2 = tsdbSamplesFromEvaluation({ jobId: 'j-lora', quotaId: 'q', model: 'm', evaluation: lora, timestamp: 124 });
    expect(s2.map((x) => x.name)).toEqual([DLC_TOKENS_METRIC]); // 不写 mfu（参考值不进趋势/KPI）
  });
});

describe('inferTrainingMode（只读辅助推断，非权威）', () => {
  it('unsloth/lora → sft+lora+unsloth；GeoSPO/verl+rl → rl+verl；sftrl → rl；Megatron；未知为空', () => {
    expect(inferTrainingMode({ displayName: 'text2cad_qwen38_27b_v95_unsloth', userCommand: 'bash launch_dlc.sh --lora' }))
      .toMatchObject({ objective: 'sft', tuning: 'lora', framework: 'unsloth' });
    expect(inferTrainingMode({ displayName: 'text2cad-rl-9b-clean', userCommand: 'cd /mnt/nas/GeoSPO/v7-rl-clean && bash rl_epoch3.sh' }))
      .toMatchObject({ objective: 'rl', tuning: null, framework: 'verl' });
    expect(inferTrainingMode({ displayName: 'text2cad-sftrl-9b-clean', userCommand: 'bash train.sh' }))
      .toMatchObject({ objective: 'rl' });
    expect(inferTrainingMode({ displayName: 'CADEditor-训练-A1Megatron单步' }))
      .toMatchObject({ framework: 'megatron' });
    expect(inferTrainingMode({ displayName: 'unknown-job' }))
      .toMatchObject({ objective: null, tuning: null, framework: null });
  });
});
