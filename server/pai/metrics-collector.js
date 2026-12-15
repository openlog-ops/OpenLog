/**
 * PAI 指标采集器：把「节点卡级利用率」与「DSW 单实例卡级利用率」写进 TSDB。
 *
 * ## 为什么需要它
 *
 * 归因页/单实例抽屉读的都是**实时快照**（60 分钟窗口），过了就没了 ——
 * 「每日使用趋势」「单实例 7 天历史」没有数据源。TSDB 的 30 天保留早已就绪，
 * 缺的是把 PAI 的指标采进去的东西。
 *
 * ## 采什么（两类，都带精确标签）
 *
 * ```
 * pai_node_gpu_utilization{node, gpu}              ← live 快照的 cards[]（来源 CARD_GPU_DUTY_CYCLE）
 * pai_dsw_gpu_utilization{instanceId, instanceName, gpu}  ← GetMetrics（Dimensions 四件套，见 dsw.js）
 * ```
 *
 * ## 幂等
 *
 * `ts_sample` 的主键是 `(series_id, ts_ms)`，`sampleInsertSql` 对 PG/SQLite 用
 * `ON CONFLICT DO NOTHING`、MySQL 用 `ON DUPLICATE KEY UPDATE value=value` ——
 * **同一 (series, ts) 重复写不产生重复点**，所以采集器的重试是安全的。
 * 采集器自己也用「采样点自带的时间戳」而不是 `now()`，让两轮重复跑落在同一 ts 上。
 *
 * ## 失败处理
 *
 * 单实例失败只记日志并跳过，不阻塞其它实例；整轮失败不抛出（调度器不能死）。
 * 不写云端 —— 只读 PAI/云监控接口 + 只写本地 TSDB。
 */
import { mapLimit } from '../concurrency.js';

export const NODE_METRIC = 'pai_node_gpu_utilization';
export const DSW_METRIC = 'pai_dsw_gpu_utilization';

/** 默认间隔 5 分钟（对齐云监控粒度与 live/attribution 的 period） */
export const DEFAULT_COLLECT_INTERVAL_MS = 300_000;

const toNum = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const tsOf = (at) => {
  if (typeof at === 'number' && Number.isFinite(at) && at > 0) return at;
  const p = Date.parse(String(at || ''));
  return Number.isFinite(p) && p > 0 ? p : null;
};

/**
 * live 快照 → 节点卡级样本。
 *
 * `snapshot.cards` 形如 `{ nodeId, gpu, utilization, at }`（见 cms.js 的 collectQuotaSnapshot），
 * 这正是节点/卡级利用率 —— **不需要为采集另写取数逻辑**。
 *
 * @returns {Array<{name:string,labels:Object,value:number,timestamp:number}>}
 */
export function samplesFromLiveSnapshot(snapshot, { fallbackTs = Date.now(), quotaId } = {}) {
  const cards = Array.isArray(snapshot?.cards) ? snapshot.cards : [];
  const out = [];
  for (const c of cards) {
    const node = c?.nodeId;
    const gpu = c?.gpu;
    const v = toNum(c?.utilization);
    if (!node || gpu == null || v == null) continue;
    const ts = tsOf(c?.at) ?? fallbackTs;
    out.push({
      name: NODE_METRIC,
      // quota 标签：多配额采集（第 2 步）—— 旧序列没有这个标签，usage-daily 兼容两者
      labels: { node: String(node), gpu: String(gpu), ...(quotaId ? { quota: String(quotaId) } : {}) },
      value: v,
      timestamp: ts,
    });
  }
  return out;
}

/**
 * DSW 实例的指标 → 样本（每卡取最新点）。
 *
 * @param {object} opts
 * @param {{instanceId:string, instanceName?:string, datapoints:Array}} opts.entry
 * @returns {Array<{name:string,labels:Object,value:number,timestamp:number}>}
 */
export function samplesFromDswEntry(entry, { fallbackTs = Date.now(), quotaId } = {}) {
  const instanceId = String(entry?.instanceId || '');
  const instanceName = String(entry?.instanceName || '');
  if (!instanceId) return [];
  let arr = entry?.datapoints;
  if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch { arr = []; } }
  if (!Array.isArray(arr)) return [];
  // 每个 gpu 取时间最大的那个点
  const latest = new Map();
  for (const p of arr) {
    const gpu = p?.gpu;
    const ts = toNum(p?.timestamp) ?? toNum(p?.ts) ?? 0;
    const v = toNum(p?.Value ?? p?.value);
    if (gpu == null || !ts || v == null) continue;
    const cur = latest.get(String(gpu));
    if (!cur || ts >= cur.ts) latest.set(String(gpu), { ts, v });
  }
  const out = [];
  for (const [gpu, { ts, v }] of latest) {
    out.push({
      name: DSW_METRIC,
      labels: { instanceId, instanceName, gpu, ...(quotaId ? { quota: String(quotaId) } : {}) },
      value: v,
      timestamp: ts || fallbackTs,
    });
  }
  return out;
}

/**
 * 创建采集器。
 *
 * 依赖全部注入，所以可以在没有任何网络的情况下测「幂等 / 失败跳过 / 并发 / 开关」。
 *
 * @param {object} opts
 * @param {boolean} [opts.enabled]      默认 true（只读 PAI + 写本地 TSDB，可用 env 关）
 * @param {number}  [opts.intervalMs]   默认 5 分钟
 * @param {Function} opts.getSnapshot   () => live 快照（含 cards[]）
 * @param {Function} opts.listDswIds    () => DSW 实例 id 列表
 * @param {Function} opts.getInstanceInfo (id) => {TenantId, PodName, InstanceName}
 * @param {Function} opts.getMetrics    ({instanceId, dimensions, periodSec}) => Datapoints
 * @param {Function} opts.buildDimensions ({instance, instanceId}) => dimensions|null
 * @param {Function} opts.writeSamples  (samples) => result
 * @param {object}  [opts.logger]
 * @param {Function} [opts.now]
 */
export function createMetricsCollector({
  enabled = true,
  intervalMs = DEFAULT_COLLECT_INTERVAL_MS,
  listQuotaIds,
  getSnapshot,
  listDswIds,
  getInstanceInfo,
  getMetrics,
  buildDimensions,
  recordPod,
  writeSamples,
  logger = console,
  now = () => Date.now(),
} = {}) {
  let timer = null;
  let running = false;
  let lastRun = null;
  let lastResult = null;
  /** 连续失败计数（用于日志里区分"偶发"和"一直不成功"） */
  let failures = 0;

  async function tick() {
    if (running) return { skipped: 'running' };
    running = true;
    const startedAt = now();
    const samples = [];
    const errors = [];
      try {
        /**
         * 多配额（第 2 步）：listQuotaIds 存在时逐个配额采（node/dsw 样本加 quota 标签）；
         * 没给 listQuotaIds 时退回旧的单配额行为（[undefined]）——旧测试/旧调用不受影响。
         */
        let quotaList = [undefined];
        try {
          if (typeof listQuotaIds === 'function') {
            const qs = await listQuotaIds();
            if (Array.isArray(qs) && qs.length > 0) quotaList = qs;
          }
        } catch (err) {
          errors.push(`配额列表异常：${String(err?.message || err)}`);
        }

        for (const quotaId of quotaList) {
          const qtag = quotaId ? `[${String(quotaId).slice(0, 16)}]` : '';
          // ── ① 节点卡级（一次 live 快照能拿到全部卡）──
          try {
            const snap = await getSnapshot(quotaId);
            if (snap && snap.ok !== false) {
              samples.push(...samplesFromLiveSnapshot(snap, { fallbackTs: startedAt, quotaId }));
            } else {
              errors.push(`live 快照不可用：${qtag}${snap?.error || snap?.code || '未知'}`);
            }
          } catch (err) {
            errors.push(`live 快照异常：${qtag}${String(err?.message || err)}`);
          }

          // ── ② DSW 单实例（并发受限，单实例失败不影响其它）──
          try {
            const ids = (await listDswIds(quotaId)) || [];
            await mapLimit(ids, 4, async (id) => {
              try {
                const info = await getInstanceInfo(id, quotaId);
                /**
                 * pod 历史（批 3）：顺手记下当前 PodName —— 只进 `pai_instance_pods` 表，
                 * **不进序列标签**（标签是序列级，30 天 8 个 pod 会把实例裂成 8 条序列）。
                 * 失败不影响采集（只是少一条映射）。
                 */
                if (typeof recordPod === 'function' && info?.PodName) {
                  try { await recordPod({ instanceId: id, podName: String(info.PodName), tsMs: startedAt }); }
                  catch { /* 采集优先；pod 映射丢了可由回填补 */ }
                }
                const dims = buildDimensions ? buildDimensions({ instance: info, instanceId: id }) : null;
                if (!dims) {
                  errors.push(`${id}：无 PodName（实例未运行/刚创建），跳过`);
                  return;
                }
                const datapoints = await getMetrics({ instanceId: id, dimensions: dims, quotaId, periodSec: Math.round(intervalMs / 1000) });
                const got = samplesFromDswEntry({ instanceId: id, instanceName: info?.InstanceName, datapoints }, { fallbackTs: startedAt, quotaId });
                if (got.length === 0) errors.push(`${id}：该实例暂无指标（无数据点）`);
                samples.push(...got);
              } catch (err) {
                errors.push(`${id}：${String(err?.message || err)}`);
              }
            });
          } catch (err) {
            errors.push(`DSW 枚举异常：${qtag}${String(err?.message || err)}`);
          }
        }


      // ── ③ 写 TSDB（幂等由 (series, ts) 主键保证）──
      let written = 0;
      if (samples.length > 0) {
        const r = await writeSamples(samples);
        written = r?.written ?? 0;
      }

      lastRun = new Date().toISOString();
      if (errors.length) failures += 1; else failures = 0;
      const nodeCount = samples.filter((s) => s.name === NODE_METRIC).length;
      const dswCount = samples.filter((s) => s.name === DSW_METRIC).length;
      lastResult = { samples: samples.length, nodeCount, dswCount, written, errors: errors.length };
      if (errors.length) {
        logger.warn?.(`[PAI 指标采集] ${nodeCount} 节点卡 + ${dswCount} DSW 卡，写入 ${written}；`
          + `有 ${errors.length} 项失败（连续第 ${failures} 轮）：${errors.slice(0, 3).join('；')}`);
      } else {
        logger.info?.(`[PAI 指标采集] ${nodeCount} 节点卡 + ${dswCount} DSW 卡，写入 ${written}`);
      }
      return lastResult;
    } finally {
      running = false;
    }
  }

  function start() {
    if (!enabled) {
      logger.log?.('[PAI 指标采集] 未启用（OPENLOG_PAI_METRICS_COLLECTOR=0）');
      return { started: false };
    }
    if (timer) return { started: false, reason: 'already-running' };
    // 首次延迟 60 秒：等库、凭证、其它定时器就绪（与 culler-scheduler 一致）
    const kick = setTimeout(() => { void tick(); }, 60_000);
    if (kick.unref) kick.unref();
    timer = setInterval(() => { void tick(); }, intervalMs);
    if (timer.unref) timer.unref();
    logger.info?.(`[PAI 指标采集] 已启动，间隔 ${Math.round(intervalMs / 60_000)} 分钟；`
      + '只读 PAI 接口 + 写本地 TSDB（不写云端）');
    return { started: true };
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  return { tick, start, stop, runOnce: tick, isRunning: () => Boolean(timer), get status() { return { lastRun, lastResult, running, failures }; } };
}
