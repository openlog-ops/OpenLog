/**
 * DLC 训练 MFU 采集器（第 1 批，2026-12-16）。
 *
 * ## 做什么
 * 定时遍历「当前 Running 的 DLC 作业」→ 读最近 2000 行日志（getJob 找 PodId + getPodLogs）→
 * `training-mfu.js` 解析 `<PREFIX> {json}`（兼容 QWEN4_PERF）→ 按 step 去重/重启分段 →
 * 计算作业级 tokens/s 与 MFU → 写 TSDB（`pai_dlc_tokens_per_second` / `pai_dlc_mfu`）。
 *
 * ## 边界
 * - **只读 PAI + 只写本地 TSDB**，不写云端、不动任何任务；
 * - 日志窗口固定最近 2000 行、无 NextToken（见 dlc.js 注释）→ 周期采样覆盖；
 * - 缺卡数/缺 P/缺峰值时 evaluate 返回 available:false；这里只写 tokens/s（若能得到），
 *   **不写 mfu、不写 0**；原因由 API/UI 现算展示；
 * - TSDB 写入幂等由 (series, ts_ms) 主键保证；每个采集周期写一个 gauge 点（时间=采集时间），
 *   step 不进标签（避免每步一条序列）；
 * - 默认开启（只读 + 本地写），可用 `OPENLOG_PAI_DLC_MFU_COLLECTOR=0` 关闭；
 *   间隔默认 300s（`OPENLOG_PAI_DLC_MFU_INTERVAL_MS`）。
 */
import { evaluateTrainingMfu, tsdbSamplesFromEvaluation } from './training-mfu.js';
import { recordMfuStatus } from './mfu-status-cache.js';

export const DEFAULT_COLLECT_INTERVAL_MS = 300_000;

/**
 * 创建采集器（依赖全注入，可离线单测）。
 *
 * @param {object} opts
 * @param {boolean} [opts.enabled=true]
 * @param {number}  [opts.intervalMs=300000]
 * @param {Function} opts.listJobs    () => Promise<Array<{id,name,gpuCards,quotaId,gpuName}>>
 * @param {Function} opts.getJobText  (job) => Promise<{ok:boolean, text?:string, error?:string}>
 * @param {Function} opts.writeSamples (samples) => Promise<{written?:number}>
 * @param {object}  [opts.logger]
 * @param {Function} [opts.now]
 * @param {number}  [opts.initialDelayMs=60000]
 */
export function createDlcMfuCollector({
  enabled = true,
  intervalMs = DEFAULT_COLLECT_INTERVAL_MS,
  listJobs,
  getJobText,
  writeSamples,
  logger = console,
  now = () => Date.now(),
  initialDelayMs = 60_000,
} = {}) {
  let timer = null;
  let kick = null;
  let running = false;
  let lastRun = null;
  let lastResult = null;
  let failures = 0;

  async function tick() {
    if (running) return { skipped: 'running' };
    running = true;
    const startedAt = now();
    const errors = [];
    const jobsOut = [];
    const allSamples = [];
    try {
      let jobs = [];
      try {
        jobs = (await listJobs?.()) || [];
      } catch (err) {
        errors.push(`列举 DLC 作业异常：${String(err?.message || err)}`);
      }
      for (const job of jobs) {
        const id = String(job?.id || '');
        if (!id) continue;
        try {
          const r = await getJobText?.(job);
          if (!r || r.ok === false) {
            errors.push(`${id}：${r?.error || '读日志失败'}`);
            jobsOut.push({ jobId: id, available: false, reason: r?.error || '读日志失败' });
            continue;
          }
          const ev = evaluateTrainingMfu({
            text: r.text || '',
            cardsFallback: Number(job.gpuCards) || null,
            modelFallback: String(job.name || ''),
            displayName: String(job.name || ''),
            gpuName: String(job.gpuName || ''),
          });
          recordMfuStatus(id, ev);
          const samples = tsdbSamplesFromEvaluation({
            jobId: id,
            quotaId: job.quotaId || '',
            model: ev.model || job.name || '',
            evaluation: ev,
            timestamp: startedAt,
          });
          allSamples.push(...samples);
          jobsOut.push({
            jobId: id,
            available: ev.available,
            code: ev.code || null,
            tokensPerSec: ev.tokensPerSec ?? null,
            mfu: ev.mfu ?? null,
            samples: ev.samples ?? 0,
            reason: ev.reason || null,
          });
        } catch (err) {
          errors.push(`${id}：${String(err?.message || err)}`);
        }
      }

      let written = 0;
      if (allSamples.length > 0 && typeof writeSamples === 'function') {
        try {
          const w = await writeSamples(allSamples);
          written = w?.written ?? 0;
        } catch (err) {
          errors.push(`写 TSDB 失败：${String(err?.message || err)}`);
        }
      }

      lastRun = new Date(startedAt).toISOString();
      if (errors.length) failures += 1; else failures = 0;
      lastResult = {
        jobs: jobs.length,
        withData: jobsOut.filter((j) => j.available).length,
        samples: allSamples.length,
        written,
        errors: errors.length,
      };
      if (errors.length) {
        logger.warn?.(`[DLC MFU 采集] ${jobs.length} 个作业、写入 ${written} 点；有 ${errors.length} 项失败（连续第 ${failures} 轮）：${errors.slice(0, 3).join('；')}`);
      } else {
        logger.info?.(`[DLC MFU 采集] ${jobs.length} 个作业、写入 ${written} 点`);
      }
      return { ...lastResult, jobsOut };
    } finally {
      running = false;
    }
  }

  function start() {
    if (!enabled) {
      logger.log?.('[DLC MFU 采集] 未启用（OPENLOG_PAI_DLC_MFU_COLLECTOR=0）');
      return { started: false };
    }
    if (timer) return { started: false, reason: 'already-running' };
    // 首次延迟（默认 60s）：等库、凭证、其它定时器就绪
    kick = setTimeout(() => { void tick(); }, Math.max(0, initialDelayMs));
    if (kick.unref) kick.unref();
    timer = setInterval(() => { void tick(); }, intervalMs);
    if (timer.unref) timer.unref();
    logger.info?.(`[DLC MFU 采集] 已启动，间隔 ${Math.round(intervalMs / 1000)} 秒；只读 PAI 日志 + 写本地 TSDB`);
    return { started: true };
  }

  function stop() {
    if (kick) { clearTimeout(kick); kick = null; }
    if (timer) { clearInterval(timer); timer = null; }
  }

  return {
    tick,
    start,
    stop,
    runOnce: tick,
    isRunning: () => Boolean(timer),
    get status() { return { lastRun, lastResult, running, failures }; },
  };
}
