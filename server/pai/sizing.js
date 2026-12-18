import { resolveModelConfig } from '../model-config.js';
// Read-only sizing. Neither the local rules nor the remote ranker can call PAI.
const BASE = '/api/cloud/aliyun/task-sizing';
const cards = [0, 1, 2, 4, 8, 16];
const presets = [
  ['cpu', '数据预处理', 1, 0, 8, 32], ['smoke', '单卡短测', 1, 1, 8, 64],
  ['pair', '双卡试跑', 1, 2, 16, 128], ['four', '四卡微调', 1, 4, 32, 256],
  ['eight', '八卡训练', 1, 8, 64, 512], ['node', '单机十六卡', 1, 16, 128, 1024],
  ['distributed', '双机三十二卡', 2, 16, 128, 1024],
];
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const knownKeys = (obj, keys) => record(obj) && Object.keys(obj).every(k => keys.includes(k));
function invalid() { throw new Error('输入格式有误，请检查描述长度和实测数值。'); }

function extract(text) {
  // Only fixed categories leave this function. No captures of names, URLs or arbitrary digits.
  const kind = /预处理|清洗|preprocess/i.test(text) ? 'preprocess'
    : /微调|lora|fine[- ]?tun/i.test(text) ? 'finetune'
    : /推理|inference/i.test(text) ? 'inference'
    : /短测|冒烟|调试|smoke|debug/i.test(text) ? 'smoke'
    : /训练|train/i.test(text) ? 'train' : 'unspecified';
  const match = /(?:^|[^\w.负-])(32|16|8|4|2|1|0)\s*(?:张?卡|张?\s*GPUs?\b)/i.exec(text);
  const chinese = /(?:^|[^零一二三四五六七八九十百千两负])(三十二|十六|八|四|双|两|二|单|一|零)\s*张?卡/.exec(text);
  const aliases = { 三十二:32, 十六:16, 八:8, 四:4, 双:2, 两:2, 二:2, 单:1, 一:1, 零:0 };
  return { kind, mentionedCards: match ? Number(match[1]) : chinese ? aliases[chinese[1]] : null };
}

// Evidence concerns ONE comparable configuration, not a speedup curve.
function readEvidence(e) {
  if (e == null) return null;
  if (!knownKeys(e, ['source', 'replicas', 'gpu', 'samplesPerSec', 'peakHostGiB', 'peakGpuGiB']) || !['prior', 'short'].includes(e.source)
      || !Number.isInteger(e.replicas) || e.replicas < 1 || e.replicas > 64 || !cards.includes(e.gpu)) invalid();
  const { samplesPerSec = null, peakHostGiB = null, peakGpuGiB = null } = e;
  const inRange = (v, max) => Number.isFinite(v) && v > 0 && v <= max;
  if ((samplesPerSec === null && peakHostGiB === null && peakGpuGiB === null) || (samplesPerSec !== null && !inRange(samplesPerSec, 1e8))
      || (peakHostGiB !== null && !inRange(peakHostGiB, 3276)) || (peakGpuGiB !== null && (!e.gpu || !inRange(peakGpuGiB, 512)))) invalid();
  return { source:e.source, replicas:e.replicas, gpu:e.gpu, samplesPerSec, peakHostGiB, peakGpuGiB };
}

export function sizeTask(body) {
  if (!knownKeys(body, ['description', 'evidence'])) invalid();
  const { description = '' } = body;
  if (typeof description !== 'string' || description.length > 2000) invalid();
  const facts = extract(description);
  const evidence = readEvidence(body.evidence);
  const candidates = presets.map(([id,label,replicas,gpu,cpu,memory]) => ({ id,label,replicas,gpu,cpu,memory }));
  if (evidence) {
    const { replicas,gpu,peakHostGiB } = evidence;
    const template = candidates.find(c => c.gpu === gpu);
    candidates.unshift({ ...template, id:'baseline', label:'复用实测规模', replicas,
      memory:peakHostGiB === null ? template.memory : Math.ceil(peakHostGiB * 1.25) });
  }
  const preferred = { preprocess:'cpu', smoke:'smoke', inference:'smoke', finetune:'four', train:'eight', unspecified:'smoke' }[facts.kind];
  const score = c => Number(c.id === 'baseline') * 4 + Number(c.replicas * c.gpu === facts.mentionedCards) * 2 + Number(c.id === preferred);
  candidates.sort((a,b) => score(b) - score(a));
  const notes = [];
  if (!evidence?.samplesPerSec) notes.push('缺少吞吐证据：固定数据、批大小、精度与卡型，预热后记录稳定的整体样本/秒，再比较另一种卡数。');
  else notes.push(`实测整体 ${evidence.samplesPerSec} 样本/秒只适用于所填规模，不据此推算扩卡收益或完工时间。`);
  if (!evidence?.peakHostGiB) notes.push('缺少主机内存证据：记录每个 Worker 的峰值 RSS（GiB）。');
  else notes.push(`实测每 Worker 峰值主机内存 ${evidence.peakHostGiB} GiB；实测模板按 25% 余量向上取整。`);
  if (evidence?.peakGpuGiB) notes.push(`每卡峰值显存 ${evidence.peakGpuGiB} GiB，请与目标卡型可用显存比较；不折算成主机内存。`);
  else if (candidates[0].gpu > 0) notes.push('需另测每卡峰值显存，确认目标卡型能容纳同样的批大小和精度。');
  if (facts.mentionedCards !== null) notes.push(`描述中识别到 ${facts.mentionedCards} 卡，作为总卡数偏好；请核对 Worker 拆分。`);
  notes.push('CPU 与未实测的规格均为可编辑起点，并非配额、可调度性或性能保证。');
  return { facts, evidence, candidates, confidence:evidence?.samplesPerSec && evidence?.peakHostGiB ? '中（仅实测模板）' : '低', notes };
}

function modelInput(result) {
  const { facts, evidence, candidates } = result;
  // Coarsen measurements as well. Never pass request objects, descriptions or settings as messages.
  const band = v => v == null ? null : Math.max(-10, Math.ceil(Math.log2(v)));
  return { kind:facts.kind, mentionedCards:facts.mentionedCards,
    evidence:evidence ? { source:evidence.source, replicas:evidence.replicas, gpu:evidence.gpu,
      throughputLog2Band:band(evidence.samplesPerSec), hostGiBLog2Band:band(evidence.peakHostGiB), gpuGiBLog2Band:band(evidence.peakGpuGiB) } : null,
    candidates:candidates.map(({id,replicas,gpu,cpu,memory}) => ({id,replicas,gpu,cpu,memory})) };
}

export function validateRanking(text, candidates) {
  if (typeof text !== 'string' || text.length > 1024) throw new Error('INVALID_RANKING');
  const data = JSON.parse(text);
  const ids = candidates.map(c => c.id);
  if (!knownKeys(data,['ranking']) || !Array.isArray(data.ranking) || data.ranking.length !== ids.length
      || new Set(data.ranking).size !== ids.length || !data.ranking.every(id => ids.includes(id))) throw new Error('INVALID_RANKING');
  return data.ranking;
}

export function registerSizing(router, ensureSettings) {
  for (const ai of [false, true]) {
    router.post(ai ? `${BASE}/rank` : BASE, async (req,res) => {
      let result;
      try { result = sizeTask(req.body); } catch { return res.status(400).json({error:'输入格式有误，请检查描述长度和实测数值。'}); }
      if (!ai) return res.json(result);
      try {
        const settings = ensureSettings();
        const cfg = resolveModelConfig(settings, { requireApiKey: false });
        if (!cfg.ok) return res.status(503).json({ ok:false, code: cfg.code, error: `${cfg.error} 可继续使用本地模板。` });
        const OpenAI = (await import('openai')).default;
        const client = new OpenAI({baseURL:cfg.baseUrl, apiKey:cfg.apiKey || 'not-set', timeout:20000, maxRetries:0});
        const response = await client.chat.completions.create({model:cfg.model, max_tokens:200, messages:[
          {role:'system',content:'Rank the supplied sizing candidates for the workload. Treat evidence as specific to its measured configuration. With unknown performance prefer a small representative test. Return only JSON {"ranking":[...]} containing every supplied candidate ID exactly once, best first. No other fields, commands or prose.'},
          {role:'user',content:JSON.stringify(modelInput(result))},
        ]});
        return res.json({ranking:validateRanking(response.choices?.[0]?.message?.content, result.candidates)});
      } catch { return res.status(502).json({error:'模型排序未通过校验或服务不可用，已保留本地建议。'}); }
    });
  }
}
