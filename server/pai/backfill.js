/**
 * PAI 指标回填（一次性 CLI）的核心逻辑 —— 纯函数 + 依赖注入，便于单测。
 *
 * ## 为什么需要
 *
 * 采集器是 2026-12-14 才上线的，之前的历史没有写进 TSDB ——
 * 「每日使用趋势」「单实例 7 天历史」只能看到上线之后的几天。
 * 云监控里其实还有更早的数据（period 300 时保留 91 天），可以回填进 TSDB。
 *
 * ## 边界（与管理员/d24 约定）
 *
 * - **只回填最近 30 天，且只写 ≤ 昨天** —— TSDB raw 保留 30 天（更早只会落降采样，
 *   而 usage-daily 读的是原始指标名）；今天由实时采集器写，回填不碰。
 * - 按**北京时间的一天**切窗口（与 usage-daily 同口径）。
 * - 分页走 `queryMetricPaged`（Length=1440 + NextToken）—— 实测单节点 1 天 3800 点 / 3 页。
 * - 调用量估算：6 节点 × 30 天 × 3 页 ≈ 540 次（CMS 月免费 100 万次）。
 * - **时间点 262/288 不算失败**：历史本来就有缺档，回填是「补齐有的那些点」。
 * - 不给回填数据打标签（标签是序列级，会把序列劈开）。
 *
 * ## 事实（2026-12-15 实测）
 *
 * - Namespace 必须用 `CMS_NAMESPACE`（acs_pai_quota）。手写 acs_pai_dsw 时同一 (ts,gpu)
 *   会挂多个 jobId/pod，看起来像「翻页重复」。
 * - `queryMetric` 不分页（1 天窗口被截在 1440 点）—— 回填用 `queryMetricPaged`。
 */
import { mapLimit } from '../concurrency.js';
import { NODE_METRIC, DSW_METRIC } from './metrics-collector.js';
import { podsFromDswPoints } from './pod-history.js';
import { beijingDayKey, beijingDayStartMs } from './usage-daily.js';

export const BACKFILL_KINDS = Object.freeze(['node', 'dsw', 'all']);
export const MAX_BACKFILL_DAYS = 30;

/** 解析 CLI 参数（不依赖 process.argv，便于测试） */
export function parseBackfillArgs(argv = []) {
  const out = {
    days: 14, kind: 'node', dryRun: false, resume: false,
    concurrency: 3, periodSec: 300, daysGiven: false, help: false, error: null, quota: '',
  };
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i]);
    const next = () => args[++i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--dry-run') { out.dryRun = true; continue; }
    if (a === '--resume') { out.resume = true; continue; }
    if (a === '--quota' || a.startsWith('--quota=')) {
      const v = a.includes('=') ? a.split('=')[1] : next();
      out.quota = String(v || '').trim();
      continue;
    }
    if (a === '--days' || a.startsWith('--days=')) {
      const v = a.includes('=') ? a.split('=')[1] : next();
      const n = Number(v);
      if (!Number.isFinite(n) || n < 1) { out.error = `--days 需要 >=1 的数字，收到 ${v}`; continue; }
      out.days = Math.min(MAX_BACKFILL_DAYS, Math.floor(n));
      out.daysGiven = true;
      continue;
    }
    if (a === '--kind' || a.startsWith('--kind=')) {
      const v = a.includes('=') ? a.split('=')[1] : next();
      if (!BACKFILL_KINDS.includes(v)) { out.error = `--kind 只能是 ${BACKFILL_KINDS.join(' / ')}`; continue; }
      out.kind = v;
      continue;
    }
    if (a === '--concurrency' || a.startsWith('--concurrency=')) {
      const v = a.includes('=') ? a.split('=')[1] : next();
      const n = Number(v);
      out.concurrency = Number.isFinite(n) ? Math.max(1, Math.min(5, Math.floor(n))) : 3;
      continue;
    }
    if (a === '--period' || a.startsWith('--period=')) {
      const v = a.includes('=') ? a.split('=')[1] : next();
      const n = Number(v);
      if (Number.isFinite(n) && n >= 30) out.periodSec = Math.floor(n);
      continue;
    }
    if (a.startsWith('--')) { out.error = `未知参数：${a}`; }
  }
  return out;
}

/**
 * 要回填的「北京日」窗口：**只到昨天为止**（今天由采集器实时写）。
 * 返回按时间升序（最老的在前），每项 `startTime/endTime` 是带 Z 的 ISO。
 */
export function backfillDayWindows({ days, nowMs = Date.now() } = {}) {
  const n = Math.max(1, Math.min(MAX_BACKFILL_DAYS, Math.floor(Number(days) || 14)));
  const todayStart = beijingDayStartMs(beijingDayKey(nowMs));
  const out = [];
  for (let back = n; back >= 1; back -= 1) {
    const startMs = todayStart - back * 86400_000;
    out.push({
      day: beijingDayKey(startMs),
      startMs,
      endMs: startMs + 86400_000,
      startTime: new Date(startMs).toISOString(),
      endTime: new Date(startMs + 86400_000).toISOString(),
    });
  }
  return out;
}

/** normalizePoints 的点 → TSDB 样本（与采集器同一标签 {node,gpu}） */
export function samplesFromNodePoints(node, points, { quotaId } = {}) {
  const out = [];
  for (const p of points || []) {
    const gpu = p?.dims?.gpu;
    const ts = Number(p?.ts);
    const v = Number(p?.value);
    if (!node || gpu == null || !Number.isFinite(ts) || ts <= 0 || !Number.isFinite(v)) continue;
    out.push({ name: NODE_METRIC, labels: { node: String(node), gpu: String(gpu), ...(quotaId ? { quota: String(quotaId) } : {}) }, value: v, timestamp: ts });
  }
  return out;
}

/**
 * DSW 的原始点 → 样本（**每个时间点都写**，不是每卡只取最新）。
 *
 * 注意与 `metrics-collector.js` 的 `samplesFromDswEntry` 区分：
 * 那个给实时采集用（只要最新点）；回填要的是当天**全部**时间点（288 时刻 × 卡数）。
 */
export function samplesFromDswDatapoints(instanceId, instanceName, datapoints, { quotaId } = {}) {
  let arr = datapoints;
  if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch { arr = []; } }
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const p of arr) {
    const gpu = p?.gpu;
    const ts = Number(p?.timestamp ?? p?.ts);
    const v = Number(p?.Value ?? p?.value);
    if (!instanceId || gpu == null || !Number.isFinite(ts) || ts <= 0 || !Number.isFinite(v)) continue;
    out.push({
      name: DSW_METRIC,
      labels: { instanceId: String(instanceId), instanceName: String(instanceName || ''), gpu: String(gpu), ...(quotaId ? { quota: String(quotaId) } : {}) },
      value: v,
      timestamp: ts,
    });
  }
  return out;
}

/** 哪些失败值得再试（callCms 只重试网络错误，不管 429/5xx） */
export function isRetryable(res) {
  if (!res) return false;
  if (res.ok !== false) return false;
  const st = Number(res.status);
  if (st === 429 || (st >= 500 && st < 600)) return true;
  const text = `${res.code || ''} ${res.error || ''}`;
  return /Throttl|timeout|timed out|network|ECONN|socket/i.test(text);
}

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 跑一轮回填。
 *
 * @param {object} opts
 * @param {number} [opts.days]        默认 14（先小后大）
 * @param {'node'|'dsw'|'all'} [opts.kind]
 * @param {boolean} [opts.dryRun]
 * @param {boolean} [opts.resume]
 * @param {number} [opts.concurrency]
 * @param {Function} opts.listNodes   () => nodeId[]
 * @param {Function} opts.queryNode   ({node, startTime, endTime, period}) => {ok, points, error, code, status}
 * @param {Function} opts.writeSamples (samples) => {written}
 * @param {object}   [opts.state]     已加载的状态对象（{done:{}}）
 * @param {Function} [opts.persistState] (state) => void
 * @param {object}   [opts.logger]
 * @param {Function} [opts.sleep]
 * @param {Function} [opts.now]
 */
export async function runBackfill({
  days = 14, kind = 'node', dryRun = false, resume = false, concurrency = 3, periodSec = 300,
  quotaId, listNodes, queryNode, listDsw, queryDsw, recordPods, writeSamples, state = {}, persistState = null,
  logger = console, sleep = sleepReal, now = () => Date.now(), retries = 2,
} = {}) {
  const summary = { units: 0, done: 0, skipped: 0, points: 0, written: 0, errors: [], days: 0 };
  const kinds = kind === 'all' ? ['node', 'dsw'] : [kind];
  if (kinds.includes('dsw') && typeof queryDsw !== 'function') {
    return { ...summary, ok: false, error: 'dsw 回填需要注入 listDsw / queryDsw' };
  }
  const windows = backfillDayWindows({ days, nowMs: now() });
  summary.days = windows.length;
  const done = state.done || (state.done = {});
  const units = [];

  if (kinds.includes('node')) {
    const nodes = await listNodes();
    const nodeList = (nodes || []).filter(Boolean);
    if (nodeList.length === 0 && kinds.length === 1) return { ...summary, ok: false, error: '节点列表为空' };
    for (const w of windows) for (const node of nodeList) units.push({ type: 'node', w, node });
  }
  if (kinds.includes('dsw')) {
    /**
     * DSW 回填**必须去 pod 维度**：Pod 重建后 pod 名变了，旧数据挂在旧 pod 名下 ——
     * 带当前 PodName 只能查到约 4 天；去掉 pod（{userId: TenantId, jobId, regionId}）可查到 45 天。
     * 实时采集器的 dimensions 不动（它用当前 PodName 是对的）。
     */
    const dswList = (await listDsw()) || [];
    for (const w of windows) for (const inst of dswList) units.push({ type: 'dsw', w, inst });
  }
  summary.units = units.length;

  await mapLimit(units, Math.max(1, Math.min(5, concurrency)), async (u) => {
    const { w } = u;
    const qpart = quotaId ? `${quotaId}|` : '';
    const key = u.type === 'node'
      ? `node|${qpart}${w.day}|${u.node}`
      : `dsw|${qpart}${w.day}|${u.inst.instanceId}`;
    if (resume && done[key]) { summary.skipped += 1; return; }
    try {
      let r = null;
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        r = u.type === 'node'
          ? await queryNode({ node: u.node, startTime: w.startTime, endTime: w.endTime, period: periodSec })
          : await queryDsw({ inst: u.inst, startTime: w.startTime, endTime: w.endTime, period: periodSec });
        if (r?.ok) break;
        if (attempt < retries && isRetryable(r)) { await sleep(400 * 2 ** attempt); continue; }
        break;
      }
      if (!r?.ok) {
        summary.errors.push(`${key}: ${r?.error || r?.code || '未知错误'}`);
        return;
      }
      let samples = [];
      if (u.type === 'node') {
        samples = samplesFromNodePoints(u.node, r.points, { quotaId });
      } else {
        samples = samplesFromDswDatapoints(u.inst.instanceId, u.inst.instanceName, r.datapoints, { quotaId });
        // pod 历史（点上的 pod 字段 → min/max）—— 不进序列标签，单独一张表
        if (!dryRun && typeof recordPods === 'function') {
          try { await recordPods(podsFromDswPoints(u.inst.instanceId, r.datapoints)); }
          catch (err) { summary.errors.push(`${key} pods: ${String(err?.message || err)}`); }
        }
      }
      summary.points += samples.length;
      if (!dryRun && samples.length) {
        const wr = await writeSamples(samples);
        summary.written += wr?.written ?? samples.length;
      }
      done[key] = { samples: samples.length, at: new Date(now()).toISOString() };
      if (persistState && !dryRun) persistState(state);
      summary.done += 1;
      logger.info?.(`[回填] ${w.day} ${u.type === 'node' ? String(u.node).slice(0, 24) : String(u.inst.instanceId).slice(0, 20)}`
        + ` 点=${samples.length}${dryRun ? '（dry-run 未写）' : ''}`);
    } catch (err) {
      summary.errors.push(`${key}: ${String(err?.message || err)}`);
    }
  });

  return { ...summary, ok: summary.errors.length === 0 };
}
