/**
 * 训练任务 MFU（通用解析 + 计算）—— 第 1 批（2026-12-16，管理员/验收方确认）。
 *
 * ## 输入契约（训练侧最小义务）
 * 任意一行：`<PREFIX> {json}`（前缀不绑模型/框架，如 `PERF` / `QWEN4_PERF`）；
 * JSON 最小字段 `tokens`（本段 token 数，>0）、`seconds`（同一段墙钟秒，>0）；
 * 建议带 `step`（用于去重/重启分段）、`cards`、`model`、`dtype`（缺省 fp16/bf16 口径）、
 * 可选 `params_active` / `params_total`（单位 B=十亿参数；兼容直接给参数个数的写法）。
 *
 * ## 与现有 `gpu-mfu.js` 的关系
 * - 这里只做「DLC 训练日志 → tok/s + 训练 6× 公式」；
 * - `gpu-mfu.js` 的 SSH + 推理 /metrics（2× 公式）路径保持不动；
 * - 峰值/激活参数表复用 `gpu-mfu.js`（`lookupPeakTflops` / 模型表 / `parseModelParamsB`），
 *   单一口径，不在两处各写一份。
 *
 * ## 口径（管理员 2026-12-16 确认）
 * - 训练 MFU = 6 × P_active（B）× 1e9 × tokens/s ÷ (cards × peak_TFLOPS × 1e12) × 100%
 * - P 来源优先级：日志行内 `params_active` → MODEL_ACTIVE_PARAMS_B 表 → 解析模型名 → 缺 P
 *   （来源会标记为 line/table/name；name 仅由名字推断，UI 应提示待确认）
 * - 缺卡数 / 缺 P / 缺峰值 → 不给 mfu（不写 0）；tokens/s 仍照常给（它不需要峰值/P）
 * - **dtype 缺省 = bf16 口径**（训练默认 BF16）：日志没写 dtype 时按峰值表 fp16 列（=BF16/FP16 稠密）计算，
 *   缺省不算「缺峰值」；写了 fp8 则必须查 fp8 列，查不到（如 GP7V 无 FP8 峰值）→ 缺峰值（不回退 fp16）
 * - 去重：同一 run 内同一 step 后到覆盖（同一批日志可能重复行）；step 回退视为重启，开新 run；
 *   MFU/tok/s 只按**最新 run** 计算，不混合重启前的数据。
 * - 「按 (jobId, step) 去重」在调用方按窗口计算时由本函数的 step 去重保证；
 *   TSDB 的作业级 gauge（tokens/s、mfu）每个采集周期写一个点（用采集时间），不把 step 做成标签。
 */
import { lookupPeakInfo, parseModelParamsB, lookupModelActiveParamsBTable } from '../gpu-mfu.js';

export const DLC_TOKENS_METRIC = 'pai_dlc_tokens_per_second';
export const DLC_MFU_METRIC = 'pai_dlc_mfu';

function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function median(values) {
  const arr = (values || []).filter((x) => Number.isFinite(x)).slice().sort((a, b) => a - b);
  if (arr.length === 0) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

function round2(v) {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

/** `params_active` 字段单位：约定 B（十亿参数）；>1000 视为直接给了参数个数 → /1e9 */
function normalizeParamsB(v) {
  const n = num(v);
  if (n == null || n <= 0) return null;
  return n > 1000 ? n / 1e9 : n;
}

/** 单个 JSON 对象 → 规范化 PERF 样本；缺 tokens/seconds 或 seconds<=0 → null */
function normalizePerfObject(obj, prefix = '') {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const tokens = num(obj.tokens);
  const seconds = num(obj.seconds);
  if (tokens == null || seconds == null || tokens < 0 || seconds <= 0) return null;
  const stepRaw = num(obj.step);
  const cardsRaw = num(obj.cards);
  const paramsRaw = num(obj.params_active ?? obj.paramsActive ?? obj.paramsActiveB);
  const totalRaw = num(obj.params_total ?? obj.paramsTotal ?? obj.paramsTotalB);
  const flopsRaw = num(obj.flops);
  const samplesWithFlopsRaw = num(obj.samples_with_flops ?? obj.samplesWithFlops);
  const trainableRaw = num(obj.params_trainable ?? obj.paramsTrainable ?? obj.paramsTrainableB);
  return {
    prefix: String(obj.prefix ?? prefix ?? ''),
    step: stepRaw == null ? null : Math.trunc(stepRaw),
    tokens,
    seconds,
    cards: cardsRaw == null || cardsRaw <= 0 ? null : Math.trunc(cardsRaw),
    model: String(obj.model ?? '').trim(),
    dtype: String(obj.dtype ?? '').trim().toLowerCase(),
    paramsActiveB: normalizeParamsB(paramsRaw),
    paramsTotalB: normalizeParamsB(totalRaw),
    // 规范 v1.1 可选字段（全部向后兼容）：objective/tuning/framework 分开；
    // RL 时 stage 必填；role 参与去重键 (role, stage, step)；
    // flops 为本段所有卡、同一时间区间、含前向+反向、不含 ckpt 的总量。
    objective: String(obj.objective ?? '').trim().toLowerCase(),
    tuning: String(obj.tuning ?? '').trim().toLowerCase(),
    framework: String(obj.framework ?? '').trim(),
    stage: String(obj.stage ?? '').trim().toLowerCase(),
    role: String(obj.role ?? '').trim().toLowerCase(),
    flops: flopsRaw != null && flopsRaw > 0 ? flopsRaw : null,
    flopsSource: String(obj.flops_source ?? obj.flopsSource ?? '').trim().toLowerCase(),
    samplesWithFlops: samplesWithFlopsRaw == null ? null : Math.trunc(samplesWithFlopsRaw),
    paramsTrainableB: normalizeParamsB(trainableRaw),
  };
}

/** 从日志文本里抽 `<PREFIX> {json}` 样本（要求 JSON 有数值 tokens 与 seconds>0；其余可选） */
export function parsePerfSamples(text) {
  const src = String(text ?? '');
  const out = [];
  // 前缀（字母开头、可带数字/下划线/点/横线）+ 可选空白 + JSON 对象起始 `{`
  const re = /\b([A-Za-z][A-Za-z0-9_.-]*)\s*\{/g;
  let m;
  while ((m = re.exec(src))) {
    const prefix = m[1];
    const braceStart = src.indexOf('{', m.index + prefix.length);
    if (braceStart < 0) break;
    // 花括号配对（跳过字符串里的引号/转义），找 JSON 结尾
    let depth = 0; let inStr = false; let esc = false; let end = -1;
    for (let i = braceStart; i < src.length; i += 1) {
      const ch = src[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
    }
    if (end < 0) {
      // 未闭合的 JSON：跳过这个 `{`，继续往后找后续 PERF 行（不能整段放弃）
      re.lastIndex = Math.max(re.lastIndex, braceStart + 1);
      continue;
    }
    re.lastIndex = end + 1;
    let obj;
    try { obj = JSON.parse(src.slice(braceStart, end + 1)); } catch { continue; }
    const norm = normalizePerfObject(obj, prefix);
    if (norm) out.push(norm);
  }
  return out;
}

/**
 * 分段 + 去重：
 *  - 同一 run 内同一 step 重复出现 → 后到覆盖（日志里同一行可能出现多次/轮询窗口重叠）；
 *  - step 回退（如重启后 step 归 0）→ 视为新 run；
 *  - 没有 step 的样本不去重，直接保留（无法判断同不同步）。
 * @returns {Array<{run:number, samples:Array}>}
 */
export function segmentPerfSamples(samples) {
  const runs = [];
  let cur = null;
  let lastStep = null;
  for (const s of Array.isArray(samples) ? samples : []) {
    if (!s || typeof s !== 'object') continue;
    const step = Number.isFinite(Number(s.step)) && s.step !== null ? Number(s.step) : null;
    if (cur && step != null && lastStep != null && step < lastStep) cur = null; // 回退 → 重启
    if (!cur) {
      cur = { samples: [], byStep: new Map() };
      runs.push(cur);
      lastStep = null;
    }
    if (step != null) {
      if (cur.byStep.has(step)) {
        cur.samples[cur.byStep.get(step)] = s; // 同 step 去重（后到覆盖）
      } else {
        cur.byStep.set(step, cur.samples.length);
        cur.samples.push(s);
      }
      lastStep = step;
    } else {
      cur.samples.push(s);
    }
  }
  return runs.map((r, i) => ({ run: i, samples: r.samples }));
}

/**
 * 激活参数量（B）解析：日志行内 params_active → MODEL_ACTIVE_PARAMS_B 表 → 解析模型名 → 缺。
 * 返回 { value:number|null, source:'line'|'table'|'name'|null }
 */
export function resolveActiveParamsB({ paramsActiveB = null, model = '' } = {}) {
  const lineVal = normalizeParamsB(paramsActiveB);
  if (lineVal != null) return { value: lineVal, source: 'line' };
  const fromTable = lookupModelActiveParamsBTable(model);
  if (fromTable && fromTable.activeB > 0) return { value: fromTable.activeB, source: 'table' };
  const fromName = parseModelParamsB(model);
  if (fromName != null && fromName > 0) return { value: fromName, source: 'name' };
  return { value: null, source: null };
}

/**
 * 日志行 dtype → 峰值表查询用 dtype：
 *   · 缺省（''）→ 按训练默认 **bf16** 口径 → fp16 列（表里 fp16 列 = BF16/FP16 稠密峰值）
 *   · bf16/bfloat16/fp16/float16/half → fp16 列
 *   · 含 fp8（fp8/float8/fp8e4m3/fp8e5m2）→ fp8 列；表里没有 fp8 峰值 → null（缺峰值，不回退 fp16）
 *   · 其它（fp32/fp4 等表里无峰值列）→ 原样传，lookup 得 null → 缺峰值
 */
function peakDtypeFor(dtype) {
  const d = String(dtype || '').trim().toLowerCase();
  if (!d) return 'fp16';
  if (d.includes('fp8')) return 'fp8';
  if (d.includes('bf16') || d.includes('bfloat16') || d.includes('fp16') || d.includes('float16') || d === 'half') return 'fp16';
  return d; // fp32/fp4 等表里没有峰值列 → lookupPeakTflops 返回 null（缺峰值）
}

const REASON_TEXT = {
  cards: '缺卡数（cards：日志未写且作业 RequestGPU 取不到）',
  p: '缺 P（日志未写 params_active，模型表与模型名也解析不出激活参数量）',
  peak: '缺峰值（当前 GPU 型号或精度在峰值表无值，不猜）',
  flops: '缺 FLOPs（flops 未提供或 <=0；rollout 的 MFU 需要 flops）',
  stage: '缺 stage（RL 作业必须按 stage 打点：sft/train/rollout）',
};

/**
 * 用日志/样本评估一个作业的训练 tok/s 与 MFU。
 *
 * @param {object} opts
 * @param {string} [opts.text]            日志文本
 * @param {Array}  [opts.samples]         已解析样本（给这个则不再 parse text）
 * @param {number|null} [opts.cardsFallback] 日志无 cards 时的作业卡数（GetJob.RequestGPU）
 * @param {string} [opts.modelFallback]   日志无 model 时的作业名（可解析激活参数）
 * @param {string} [opts.gpuName]         GPU 型号（如 GP7V / PPU-ZW810E / A100-80G / L20）
 *
 * @returns 可用: { available:true, code:null, reason:null, tokensPerSec, mfu, samples, emblems... }
 *          不可用: { available:false, code, reason, tokensPerSec(有样本时仍给), mfu:null, ... }
 */
function emptyEval(opts = {}) {
  return {
    available: false,
    code: 'NO_PERF_LINES',
    reason: '缺 tokens/seconds 结构化行（未发现 <PREFIX> {json} 日志）；训练侧尚未打点或日志窗口内没有',
    tokensPerSec: null,
    mfu: null,
    samples: 0,
    totalParsed: 0,
    runs: 0,
    missing: [],
    step: null,
    firstStep: null,
    lastStep: null,
    cards: null,
    model: opts.modelFallback || null,
    dtype: '',
    paramsActiveB: null,
    paramsSource: null,
    peakTflops: null,
    peakSource: null,
    peakConfidence: null,
    peakDense: null,
    peakSourceVersion: null,
    peakUpdatedAt: null,
    achievedTflops: null,
    flags: [],
    caveat: null,
    synthetic: false,
    syntheticLabel: null,
    objective: '',
    tuning: '',
    framework: '',
    stage: '',
    role: '',
    mfuCaliber: null,
    flopsSource: null,
    flopsSamples: 0,
    flopsCoverage: 0,
    paramsTrainableB: null,
    mfuReferenceOnly: false,
    stages: [],
    gpuName: opts.gpuName || '',
  };
}

/** 取最新一个非空元数据（objective/tuning/framework/stage/role） */
function pickMeta(list) {
  const pick = (key, fallback = '') => {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const v = list[i]?.[key];
      if (v != null && String(v).trim() !== '') return String(v).trim();
    }
    return fallback;
  };
  const objective = pick('objective').toLowerCase();
  const tuning = pick('tuning').toLowerCase();
  const framework = pick('framework');
  const stageRaw = pick('stage').toLowerCase();
  const role = pick('role').toLowerCase() || 'actor';
  const stage = stageRaw || (objective === 'rl' ? '' : 'train');
  return { objective, tuning, framework, stage, stageRaw, role };
}

/**
 * 评估单个 (role, stage) 分组：
 *  - 去重/重启在该组内按 step 做（组键固定 role+stage → 等价 (role,stage,step) 去重）；
 *  - 6P 与 flops 两条路径都按逐样本速率取中位数；同一阶段不混用两个公式：
 *      · 所有有效样本都有 flops → flops 路径（MFU = flops/s ÷ cards÷peak）
 *      · 否则 → 6P 路径（缺 flops 的样本不会把 6P 与 flops 混在一个中位数里）
 *  - RL 时 stage 缺失 → 不算 MFU（MISSING_STAGE）；rollout 无 flops → 仅 tokens/s（MISSING_FLOPS）
 *  - LoRA 无 flops（6P 路径）标 mfuReferenceOnly=true（全参等效参考，非实际 MFU）
 */
function evaluateStage(groupSamples, opts = {}, ctx = {}) {
  const meta = pickMeta(groupSamples);
  const runs = segmentPerfSamples(groupSamples);
  const latest = runs[runs.length - 1];
  const list = latest?.samples || [];
  const outBase = {
    ...emptyEval(opts),
    role: meta.role,
    stage: meta.stage,
    objective: meta.objective,
    tuning: meta.tuning,
    framework: meta.framework,
    totalParsed: ctx.totalParsed ?? groupSamples.length,
    runs: runs.length,
  };
  if (list.length === 0) return outBase;

  const records = [];
  const tpsList = [];
  let flopsCount = 0;
  const flopsSources = new Set();
  let paramsTrainableB = null;
  let firstStep = null;
  let lastStep = null;
  let metaStep = null;
  for (const s of list) {
    const tokens = num(s.tokens);
    const seconds = num(s.seconds);
    if (tokens == null || seconds == null || seconds <= 0 || tokens < 0) continue;
    const tps = tokens / seconds;
    tpsList.push(tps);
    const stepNum = s.step == null ? null : num(s.step);
    if (stepNum != null) {
      if (firstStep == null || stepNum < firstStep) firstStep = stepNum;
      if (lastStep == null || stepNum > lastStep) lastStep = stepNum;
      if (metaStep == null || stepNum > metaStep) metaStep = stepNum;
    }
    const cards = s.cards != null && Number(s.cards) > 0
      ? Number(s.cards)
      : (Number.isFinite(Number(opts.cardsFallback)) && Number(opts.cardsFallback) > 0 ? Number(opts.cardsFallback) : null);
    const model = (s.model || opts.modelFallback || '').trim();
    const p = resolveActiveParamsB({ paramsActiveB: s.paramsActiveB, model });
    const peakDt = peakDtypeFor(s.dtype);
    const peakInfo = opts.gpuName
      ? lookupPeakInfo(String(opts.gpuName), peakDt)
      : { tflops: null, source: null, confidence: null };
    const flops = num(s.flops);
    const hasFlops = flops != null && flops > 0;
    if (hasFlops) {
      flopsCount += 1;
      flopsSources.add(String(s.flopsSource || 'unspecified'));
    }
    if (s.paramsTrainableB != null && paramsTrainableB == null) paramsTrainableB = s.paramsTrainableB;
    records.push({ tps, seconds, cards, model, p, peakInfo, peak: peakInfo.tflops, flops, hasFlops, step: stepNum, dtype: String(s.dtype || '') });
  }

  const validCount = records.length;
  if (validCount === 0) {
    return {
      ...outBase,
      code: 'NO_VALID_SAMPLES',
      reason: '日志里有 PERF 行，但没有有效的 tokens/seconds（seconds 必须 >0）',
      totalParsed: ctx.totalParsed ?? groupSamples.length,
      runs: runs.length,
    };
  }

  // 同一阶段统一走一条路径：全部有效样本都有 flops → flops；否则 6P。
  // 部分有 flops、部分没有时不逐样本混用两个公式（覆盖度在 flopsCoverage 标出）。
  const path = flopsCount === validCount ? 'flops' : '6p';
  const flopsCoverage = Math.round((flopsCount / validCount) * 100) / 100;
  const metaOut = { cards: null, model: null, dtype: '', params: null, peakTflops: null, peakSource: null, peakConfidence: null, peakDense: null, peakSourceVersion: null, peakUpdatedAt: null };
  const mfuList = [];
  const achievedList = [];
  const missSet = new Set();
  const miss = { cards: 0, p: 0, peak: 0, flops: 0 };

  for (const r of records) {
    const missingHere = [];
    let mfu = null;
    let achieved = null;
    if (path === 'flops') {
      if (r.cards == null) { miss.cards += 1; missingHere.push('cards'); missSet.add('cards'); }
      if (!r.peak) { miss.peak += 1; missingHere.push('peak'); missSet.add('peak'); }
      if (!r.hasFlops) { miss.flops += 1; missingHere.push('flops'); missSet.add('flops'); }
      if (missingHere.length === 0) {
        const flopsPerSec = r.flops / r.seconds;
        mfu = (flopsPerSec / (r.cards * r.peak * 1e12)) * 100;
        achieved = flopsPerSec / 1e12;
      }
    } else {
      if (r.cards == null) { miss.cards += 1; missingHere.push('cards'); missSet.add('cards'); }
      if (r.p.value == null) { miss.p += 1; missingHere.push('p'); missSet.add('p'); }
      if (!r.peak) { miss.peak += 1; missingHere.push('peak'); missSet.add('peak'); }
      if (missingHere.length === 0) {
        mfu = ((6 * r.p.value * 1e9 * r.tps) / (r.cards * r.peak * 1e12)) * 100;
        achieved = (6 * r.p.value * 1e9 * r.tps) / 1e12;
      }
    }
    if (mfu != null) {
      mfuList.push(mfu);
      achievedList.push(achieved);
      if (metaOut.cards == null) metaOut.cards = r.cards;
      if (metaOut.model == null) metaOut.model = r.model || null;
      if (metaOut.params == null) metaOut.params = r.p;
      if (metaOut.peakTflops == null) {
        metaOut.peakTflops = r.peak;
        metaOut.peakSource = r.peakInfo.source;
        metaOut.peakConfidence = r.peakInfo.confidence;
        metaOut.peakDense = r.peakInfo.dense ?? null;
        metaOut.peakSourceVersion = r.peakInfo.sourceVersion ?? null;
        metaOut.peakUpdatedAt = r.peakInfo.updatedAt ?? null;
      }
      metaOut.dtype = metaOut.dtype || r.dtype;
    }
  }

  const out = {
    ...outBase,
    tokensPerSec: round2(median(tpsList)),
    samples: tpsList.length,
    totalParsed: ctx.totalParsed ?? groupSamples.length,
    runs: runs.length,
    step: metaStep,
    firstStep,
    lastStep,
    cards: metaOut.cards,
    model: metaOut.model ?? (opts.modelFallback || null),
    dtype: metaOut.dtype,
    paramsActiveB: metaOut.params ? metaOut.params.value : null,
    paramsSource: metaOut.params ? metaOut.params.source : null,
    peakTflops: metaOut.peakTflops,
    peakSource: metaOut.peakSource,
    peakConfidence: metaOut.peakConfidence,
    peakDense: metaOut.peakDense,
    peakSourceVersion: metaOut.peakSourceVersion,
    peakUpdatedAt: metaOut.peakUpdatedAt,
    flopsSource: flopsSources.size === 0 ? null : (flopsSources.size === 1 ? [...flopsSources][0] : 'mixed'),
    flopsSamples: flopsCount,
    flopsCoverage,
    paramsTrainableB,
    achievedTflops: achievedList.length ? round2(median(achievedList)) : null,
  };
  out.synthetic = /(?:probe-mlp|mfu-probe)/i.test(`${out.model || ''} ${opts.displayName || ''}`);
  out.syntheticLabel = out.synthetic ? '合成基准（非真实训练）' : null;

  // RL：stage 必填（缺 → 不默认 train，不算 MFU；tokens/s 仍显示）
  if (meta.objective === 'rl' && !meta.stageRaw) {
    return { ...out, available: false, code: 'MISSING_STAGE', reason: REASON_TEXT.stage, mfu: null, missing: ['stage'] };
  }
  // rollout：不能套 6P；没有 flops 只显示生成吞吐 tokens/s
  if (meta.stage === 'rollout' && path !== 'flops') {
    return {
      ...out,
      available: false,
      code: 'MISSING_FLOPS',
      reason: '缺 RL 口径（rollout 无 flops，仅显示生成吞吐 tokens/s；MFU 需要 flops）',
      mfu: null,
      missing: ['flops'],
    };
  }

  if (mfuList.length === 0) {
    const missing = [...missSet];
    const code = missing.length === 1 ? `MISSING_${missing[0].toUpperCase()}` : 'MISSING_INPUTS';
    const reasonParts = missing.map((k) => REASON_TEXT[k] || k);
    return { ...out, available: false, code, reason: reasonParts.join('；'), mfu: null, missing };
  }

  const mfu = round2(median(mfuList));
  const over = mfu > 100;
  const refOnly = meta.tuning === 'lora' && path === '6p';
  const flags = [];
  if (refOnly) flags.push('MFU_REFERENCE_ONLY');
  if (over) flags.push('MFU_GT_100');
  return {
    ...out,
    available: true,
    code: null,
    reason: null,
    mfu,
    missing: [],
    flags,
    caveat: over ? 'MFU 超过额定峰值 → 峰值分母或口径待复核，不代表训练超过物理极限' : null,
    mfuCaliber: path,
    mfuReferenceOnly: refOnly,
  };
}

/**
 * 用日志/样本评估一个作业的训练 tok/s 与 MFU（规范 v1.1：按 (role, stage) 分组）。
 * 单阶段：顶层字段与旧行为兼容（同时给出 stages 数组）；
 * 多阶段：顶层 available:false / code:MULTI_STAGE / mfu:null，不合成单一 MFU，请查看 stages。
 */
export function evaluateTrainingMfu(opts = {}) {
  const parsed = Array.isArray(opts.samples)
    ? opts.samples.map((s) => normalizePerfObject(s)).filter(Boolean)
    : parsePerfSamples(opts.text);
  const empty = { ...emptyEval(opts), totalParsed: parsed.length };
  if (parsed.length === 0) return empty;

  // 分组键 (role, stage)：role 缺省 actor；stage 缺省（非 RL）train；RL 缺 stage 归入 stage='' 的组（→ MISSING_STAGE）
  const groups = new Map();
  for (const s of parsed) {
    const role = String(s.role || '').trim().toLowerCase() || 'actor';
    const objective = String(s.objective || '').trim().toLowerCase();
    const stageRaw = String(s.stage || '').trim().toLowerCase();
    const stage = stageRaw || (objective === 'rl' ? '' : 'train');
    const key = `${role}\u0000${stage}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const stages = [...groups.values()].map((g) => evaluateStage(g, opts, { totalParsed: parsed.length }));
  if (stages.length === 1) {
    return { ...emptyEval(opts), ...stages[0], totalParsed: parsed.length, stages };
  }
  const scope = stages.map((st) => `${st.role || 'actor'}:${st.stage || '(缺stage)'}`).join(' / ');
  return {
    ...emptyEval(opts),
    available: false,
    code: 'MULTI_STAGE',
    reason: `多阶段作业（${scope}）：不合成单一 MFU，请查看 stages 各阶段`,
    samples: stages.reduce((a, st) => a + (st.samples || 0), 0),
    runs: stages.reduce((a, st) => a + (st.runs || 0), 0),
    totalParsed: parsed.length,
    stages,
  };
}

/**
 * 只读训练方式推断（辅助标签，非权威）：
 * 来源 GetJob.UserCommand / DisplayName / Image + 日志文本；PERF 行自带 objective/tuning/framework 时为准。
 * 推断结果仅用于 UI 的「推断·待确认」chip，不参与公式选择/口径判断。
 */
export function inferTrainingMode({ displayName = '', userCommand = '', image = '', text = '' } = {}) {
  const hay = [displayName, userCommand, image, text].filter(Boolean).join('\n');
  if (!hay) return { objective: null, tuning: null, framework: null, basis: [] };
  const basis = [];
  let objective = null;
  let tuning = null;
  let framework = null;
  if (/sftrl|sft[-_ ]?rl|geospo|\bverl\b|\bgrpo\b|\bppo\b|(?:^|[^a-z])rl(?:[^a-z]|$)|(?:^|[^a-z])rl[-_]|[-_]rl(?:[^a-z]|$)/i.test(hay)) {
    objective = 'rl'; basis.push('objective');
  } else if (/\bsft\b|sft[-_]|fine[-_ ]?tun|finetune|unsloth|lora|peft/i.test(hay)) {
    objective = 'sft'; basis.push('objective');
  }
  if (/lora|peft|unsloth/i.test(hay)) { tuning = 'lora'; basis.push('tuning'); }
  else if (/full[-_ ]?(?:param|ft|finetune)|全参/i.test(hay)) { tuning = 'full'; basis.push('tuning'); }
  if (/megatron/i.test(hay)) { framework = 'megatron'; basis.push('framework'); }
  else if (/unsloth/i.test(hay)) { framework = 'unsloth'; basis.push('framework'); }
  else if (/verl|geospo/i.test(hay)) { framework = 'verl'; basis.push('framework'); }
  else if (/peft/i.test(hay)) { framework = 'peft'; basis.push('framework'); }
  return { objective, tuning, framework, basis };
}

/**
 * 评估结果 → TSDB 样本（作业级 gauge）。
 * - 仅当有有限数值时写；缺 P/峰值 → 不写 mfu（由 API/UI 显示缺 X，不写 0）；
 * - labels: jobId / quotaId / model（TSDB 标签是序列级的，step 不进标签，避免每个 step 新建序列）。
 */
export function tsdbSamplesFromEvaluation({ jobId, quotaId = '', model = '', evaluation, timestamp = Date.now() } = {}) {
  const ev = evaluation || {};
  const baseLabels = {
    jobId: String(jobId || ''),
    quotaId: String(quotaId || ''),
    model: String(model || ev.model || ''),
  };
  const out = [];
  const add = (e, labels) => {
    if (!e) return;
    if (e.tokensPerSec != null && Number.isFinite(e.tokensPerSec)) {
      out.push({ name: DLC_TOKENS_METRIC, labels, value: e.tokensPerSec, timestamp });
    }
    // LoRA 无 flops 的 6P 值只作「全参等效参考（非实际 MFU，不用于排序/告警/KPI）」→ 不写 mfu 序列
    if (e.available && e.mfu != null && Number.isFinite(e.mfu) && !e.mfuReferenceOnly) {
      out.push({ name: DLC_MFU_METRIC, labels, value: e.mfu, timestamp });
    }
  };

  const stages = Array.isArray(ev.stages) ? ev.stages : null;
  if (stages && stages.length > 1) {
    // 多阶段：按 (role, stage) 写独立序列，标签加 stage/role；不写作业级无 stage 序列（避免合成单一 MFU / 旧序列混入）
    for (const st of stages) {
      if (!st) continue;
      add(st, {
        ...baseLabels,
        model: String(model || st.model || ev.model || ''),
        stage: String(st.stage || ''),
        role: String(st.role || 'actor'),
      });
    }
    return out;
  }
  // 单阶段 / 旧行：保持旧的作业级序列（无 stage 标签，兼容旧趋势/旧图）；mfuReferenceOnly 不写 mfu
  add(ev, baseLabels);
  return out;
}
