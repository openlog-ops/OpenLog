/**
 * 申请前的合理性检查（「帮我看看这个规格合不合理」）。
 *
 * 定位必须说清楚：**这是同行建议，不是审批**。
 *   · 审批权在 root（/api/requests/:id/review）
 *   · 这里只回答「这个数字有没有明显问题」「同类任务大概什么规模」
 *   · 绝不替申请人决定，也不阻止提交
 *
 * 为什么不能只靠模型：模型不知道你的模型有多大、序列多长、显存峰值多少。
 * 所以先跑确定性规则（这些是硬事实），模型只负责「同类任务通常多大」这类软判断。
 *
 * 为什么不能只靠规则：规则能抓「8 卡配 8 核」这种离谱组合，
 * 但抓不出「27B 全参微调用 8 张卡会 OOM」—— 那需要任务语义。
 */
import { resolveModelConfig } from '../model-config.js';
import { memoryGiB } from '../pai/allocation-plan.js';

/** AI 复核提示词版本（快照记录；改提示词时递增） */
export const ADVISE_PROMPT_VERSION = 'advise-v1';

/** 已知的档位（与任务规格助手一致，避免两处各说一套） */
const PRESETS = [
  { id: 'cpu', label: '数据预处理', replicas: 1, gpu: 0, cpu: 8, memory: 32 },
  { id: 'smoke', label: '单卡短测', replicas: 1, gpu: 1, cpu: 8, memory: 64 },
  { id: 'pair', label: '双卡试跑', replicas: 1, gpu: 2, cpu: 16, memory: 128 },
  { id: 'four', label: '四卡微调', replicas: 1, gpu: 4, cpu: 32, memory: 256 },
  { id: 'eight', label: '八卡训练', replicas: 1, gpu: 8, cpu: 64, memory: 512 },
  { id: 'node', label: '单机十六卡', replicas: 1, gpu: 16, cpu: 128, memory: 1024 },
  { id: 'distributed', label: '双机三十二卡', replicas: 2, gpu: 16, cpu: 128, memory: 1024 },
];

/**
 * 确定性检查。每条都给出「为什么」和「怎么改」，不给一个孤零零的红叉。
 *
 * @returns {Array<{level:'block'|'warn'|'info', title:string, detail:string}>}
 */
export function checkSpec(input) {
  const out = [];
  const replicas = Number(input.replicas) || 1;
  const gpu = Number(input.gpu) || 0;
  const cpu = Number(input.cpu) || 0;
  const memory = Number(input.memory) || 0;
  const totalCards = replicas * gpu;

  /**
   * v0.4：不再对总卡数设人为上限（原为 32 卡 block 项）。
   * 卡数的真实约束来自分区容量，由准入校验负责；这里只管「配比是否合理」。
   */

  if (gpu === 0 && cpu === 0) {
    out.push({ level: 'block', title: '既没有卡也没有 CPU', detail: '至少填一项，否则这张单没有意义。' });
  }

  // 核:卡 比例。训练任务每卡通常配 8–16 核；低于 4 核/卡基本会被数据加载拖住
  if (gpu > 0 && cpu > 0) {
    const perCard = cpu / gpu / replicas;
    if (perCard < 4) {
      out.push({ level: 'warn', title: `每卡只有 ${perCard.toFixed(1)} 个 CPU 核，大概率喂不满 GPU`,
        detail: '训练时数据加载与预处理很容易成为瓶颈。通常每卡配 8–16 核；'
          + `按 8 核/卡算，${totalCards} 卡建议至少 ${totalCards * 8} 核。` });
    } else if (perCard > 32) {
      out.push({ level: 'info', title: `每卡 ${perCard.toFixed(0)} 个核，可能申请过多`,
        detail: 'CPU 核会一起被占住，其它任务可能因此排不上。够用即可。' });
    }
  }

  // 内存:卡 比例。每卡 64GiB 是常见起点；低于 32 容易在数据加载阶段 OOM
  if (gpu > 0 && memory > 0) {
    const perCard = memory / gpu / replicas;
    if (perCard < 32) {
      out.push({ level: 'warn', title: `每卡只有 ${perCard.toFixed(1)} GiB 主机内存，偏少`,
        detail: '注意这是主机内存（不是显存）。数据加载和预处理常在这里 OOM。'
          + `按 64 GiB/卡算，${totalCards} 卡建议至少 ${totalCards * 64} GiB。` });
    }
  }

  // 非 2 的幂的卡数：不是错，但多数并行策略对齐 2 的幂效率更好
  if (gpu > 0 && ![1, 2, 4, 8, 16].includes(gpu)) {
    out.push({ level: 'info', title: `每 Worker ${gpu} 卡不是常见的 1/2/4/8/16`,
      detail: '并非错误，但数据并行切分通常按 2 的幂对齐效率更好。确认是有意为之即可。' });
  }

  // 时长缺失：审批时最需要的字段之一
  if (input.hours == null || input.hours === '') {
    out.push({ level: 'info', title: '没有填预计时长',
      detail: '审批时要靠它判断能不能排上。不知道就写个范围（如 24–48 小时），比不填好。' });
  }

  // 任务描述过短：模型和人都无法判断合理性
  const title = String(input.title || '').trim();
  const purpose = String(input.purpose || '').trim();
  if (title.length < 6) {
    out.push({ level: 'info', title: '任务名称太短', detail: '写清做什么（如「27B LoRA 微调」），审批人才能判断。' });
  }
  if (purpose.length < 20) {
    out.push({ level: 'warn', title: '补充说明太少，无法判断规格是否合理',
      detail: '写清模型规模、序列长度、数据量、精度、是否全参/微调。'
        + '这些直接决定要多少卡——不写的话，多给的卡是浪费，少给的卡跑到一半 OOM。' });
  }

  return out;
}

/** 找出与当前规格最接近的档位，作为「同类任务通常这么大」的参照 */
export function nearestPreset(input) {
  const replicas = Number(input.replicas) || 1;
  const gpu = Number(input.gpu) || 0;
  const totalCards = replicas * gpu;
  const scored = PRESETS.map((p) => ({ ...p, total: p.replicas * p.gpu,
    distance: Math.abs(p.replicas * p.gpu - totalCards) + Math.abs(p.replicas - replicas) }));
  scored.sort((a, b) => a.distance - b.distance);
  return { nearest: scored[0], alternatives: scored.slice(0, 3) };
}

/**
 * 发给模型的事实：**只有数字与档位标识**。
 *
 * 不发送任务名称、补充说明原文（可能含客户名、数据路径、内部项目代号）。
 * 任务类型由本地正则归到固定枚举，出去的只有那一个词。
 */
export function modelFacts(input, checks) {
  const text = `${input.title || ''} ${input.purpose || ''}`;
  const kind = /预处理|清洗|preprocess/i.test(text) ? 'preprocess'
    : /微调|lora|fine[- ]?tun/i.test(text) ? 'finetune'
    : /推理|inference|serving/i.test(text) ? 'inference'
    : /短测|冒烟|调试|smoke|debug/i.test(text) ? 'smoke'
    : /训练|train/i.test(text) ? 'train' : 'unspecified';
  const replicas = Number(input.replicas) || 1;
  const gpu = Number(input.gpu) || 0;
  const cpu = Number(input.cpu) || 0;
  const memory = Number(input.memory) || 0;
  return {
    kind,
    replicas, gpuPerWorker: gpu, cpuPerWorker: cpu, memoryGiBPerWorker: memory,
    totalCards: replicas * gpu,
    hours: input.hours == null || input.hours === '' ? null : Number(input.hours),
    purposeLength: String(input.purpose || '').trim().length,
    ruleFindings: checks.map((c) => c.level),
  };
}

export async function adviseWithModel(settings, facts) {
  const cfg = resolveModelConfig(settings, { requireApiKey: false });
  if (!cfg.ok) {
    const err = new Error(cfg.error);
    err.code = cfg.code;
    err.missing = cfg.missing;
    throw err;
  }
  const OpenAI = (await import('openai')).default;
  const client = new OpenAI({
    baseURL: cfg.baseUrl, apiKey: cfg.apiKey || 'not-set', timeout: 25000, maxRetries: 0,
  });
  const r = await client.chat.completions.create({
    model: cfg.model,
    max_tokens: 320,
    messages: [
      {
        role: 'system',
        content: '你是算力申请的同行评审。只根据给出的数字判断这个规模对所述任务类型是否常见，'
          + '指出可能偏多或偏少之处，并给出一个更合理的总数或拆分方式。'
          + '你不知道显存占用、模型参数、序列长度这些细节，必须明说这一点。'
          + '不要审批、不要下结论说能不能跑、不要编造等待时间或性能数字。'
          + '中文，200 字以内，直说要点，不要客套。',
      },
      { role: 'user', content: JSON.stringify(facts) },
    ],
  });
  const text = r.choices?.[0]?.message?.content?.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '').trim();
  if (!text) throw new Error('EMPTY_RESPONSE');
  return text.slice(0, 2000);
}

export { PRESETS, memoryGiB };
