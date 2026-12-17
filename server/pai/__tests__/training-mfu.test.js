/**
 * 训练 MFU 通用解析/计算（第 1 批）：用真实 dlcm9 457 条 + B 探针 5 条 fixture，
 * 覆盖缺 P/缺峰值/缺卡数、去重、重启分段、TSDB 样本与参数优先级。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateTrainingMfu, parsePerfSamples, segmentPerfSamples, resolveActiveParamsB,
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
    expect(ev.peakSource).toBe('admin-spec-2026-12-16');
    expect(ev.peakConfidence).toBe('rated');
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
    expect(ev.peakSource).toBe('admin-ppt-2026-12-16');
    expect(ev.peakConfidence).toBe('rated-unverified');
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
