/**
 * 开发机（DSW）每日使用报告。
 *
 * 决策 6（2026-12-11）：**巡检不关、也不自动杀；开发机不设规则限制，但每天要输出使用情况。**
 *
 * 所以这个模块的立场很明确：
 *   · **只读** —— 只调 ListQuotaWorkloads / GetIdleInstanceCuller / 归因，绝不停止实例；
 *   · **只报** —— 输出「谁占了几张卡、用了多少、空转多久」，由人决定要不要关；
 *   · **不评判** —— 不做「浪费」定性（开发机空转是正常的），只给客观数字。
 *
 * 为什么不复用算力日报（digest-scheduler）：那份报告的核心是「闲置卡 = 浪费」，
 * 而开发机恰恰不该被这样算。混在一起会让每天的报告自相矛盾。
 *
 * 环境变量：
 *   OPENLOG_PAI_DSW_REPORT_WEBHOOK  推送地址；不配则只生成、打日志
 *   OPENLOG_PAI_DSW_REPORT_HOUR     触发小时（北京时间，默认 9）
 *   OPENLOG_PAI_DSW_REPORT_ENABLED  设为 0 关闭
 */

import { saveDailyReport } from './reports-store.js';
import fs from 'node:fs';
import path from 'node:path';
import { listQuotaWorkloads } from './quota.js';
import { readQuotaConfig } from './quota-resolve.js';
import { getIdleInstanceCuller } from './dsw.js';
import { getAttribution } from './attribution-live.js';
import { sendFeishu } from './notify.js';

const CHECK_INTERVAL_MS = 60_000;

/** 把分钟数说成人话：185 → "3 小时 5 分钟" */
export function humanMinutes(min) {
  // null / undefined / '' 都要显示「—」而不是 0：Number(null) === 0，
  // 直接转换会把「读不到」画成「空转 0 分钟」，两个含义完全不同。
  if (min === null || min === undefined || min === '') return '—';
  const n = Number(min);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 60) return `${Math.round(n)} 分钟`;
  const h = Math.floor(n / 60);
  const m = Math.round(n % 60);
  return m > 0 ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
}

/**
 * 采集当前所有 DSW 的使用情况。
 *
 * 三份数据拼起来：
 *   1. `listQuotaWorkloads` —— 有哪些 DSW、占几张卡、谁在用（一次调用）
 *   2. `getIdleInstanceCuller` —— 连续闲置多久（每台一次）
 *   3. `getAttribution` —— GPU 真实利用率（一次调用，失败不影响主表）
 *
 * `getIdleInstanceCuller` 单台失败只让那一台的空转时长显示「—」，不让整份报告失败。
 *
 * @returns {Promise<{ok:boolean, rows:object[], totalCards:number, quotaId:string, error?:string}>}
 */
export async function collectDswUsage({ credentials, regionId, quotaId, workspaceId, timeoutMs } = {}) {
  const wl = await listQuotaWorkloads({ credentials, regionId, quotaId, pageSize: 100, timeoutMs });
  if (!wl.ok) return { ok: false, rows: [], totalCards: 0, quotaId, error: wl.error || '读取工作负载失败' };

  const dsws = (wl.workloads || []).filter((w) => String(w.type || '').toLowerCase() === 'dsw');

  // 归因是「Nice to have」：拿不到利用率也要出报告，标「—」即可
  let utilById = new Map();
  try {
    const attr = await getAttribution({ quotaId, regionId, credentials, windowMinutes: 60 });
    if (attr?.ok) {
      utilById = new Map((attr.byWorkload || []).map((w) => [w.workloadId, w]));
    }
  } catch { /* 忽略：利用率不是报告的前提 */ }

  const rows = [];
  for (const w of dsws) {
    let idleMinutes = null;
    try {
      const c = await getIdleInstanceCuller({ credentials, regionId, workspaceId, instanceId: w.id, timeoutMs });
      const v = c?.body?.IdleTimeInMinutes;
      if (c?.ok && Number.isFinite(Number(v))) idleMinutes = Number(v);
    } catch { /* 单台失败不影响整份 */ }

    const u = utilById.get(w.id);
    rows.push({
      instanceId: w.id,
      name: w.name || w.id,
      user: w.user || '',
      gpuCards: Number(w.gpuCards) || 0,
      status: w.status || '',
      createdAt: w.createdAt || '',
      idleMinutes,
      avgUtilization: u ? Number(u.avgUtilization) : null,
      idleCards: u ? Number(u.idleCards) : null,
    });
  }

  rows.sort((a, b) => b.gpuCards - a.gpuCards || String(a.name).localeCompare(String(b.name)));
  const totalCards = rows.reduce((n, r) => n + r.gpuCards, 0);
  return { ok: true, rows, totalCards, quotaId };
}

/**
 * 生成飞书 markdown。
 *
 * 刻意不放「浪费金额」和「建议关闭」之类的判断 —— 开发机空转是正常现象，
 * 报告只回答「谁占了多少、用了多少」，处置权在人。
 */
export function buildDswDailyReport(usage, { ymd } = {}) {
  const rows = usage?.rows || [];
  const day = ymd || '';
  const lines = [];
  lines.push(`**开发机使用情况 · ${day}**`);
  lines.push('');
  if (rows.length === 0) {
    lines.push('当前没有运行中的开发机。');
    return { title: `开发机日报 · ${day}`, markdown: lines.join('\n') };
  }

  const idleTotal = rows.reduce((n, r) => n + (Number.isFinite(r.idleMinutes) ? r.idleMinutes : 0), 0);
  lines.push(`共 **${rows.length} 台** · **${usage.totalCards} 卡** · 闲置计数合计 ${humanMinutes(idleTotal)}`);
  lines.push('');
  lines.push('| 实例 | 负责人 | 卡 | GPU 利用率 | 闲置计数 |');
  lines.push('|---|---|---|---|---|');
  for (const r of rows) {
    const util = Number.isFinite(r.avgUtilization) ? `${Math.round(r.avgUtilization)}%` : '—';
    const idle = Number.isFinite(r.idleMinutes) ? humanMinutes(r.idleMinutes) : '—';
    lines.push(`| ${r.name} | ${shortUser(r.user)} | ${r.gpuCards} | ${util} | ${idle} |`);
  }
  lines.push('');
  // 口径要说清：这个数是 PAI 的 IdleTimeInMinutes，不是我们按墙钟算的「连续空转」。
  // 实测出现过「GPU 利用率 100% 但闲置计数 7 小时」的实例，说明两者不是一回事，
  // 不能拿它当「没人用」的证据。
  lines.push('> **闲置计数**取自 PAI `IdleInstanceCuller.IdleTimeInMinutes`（平台口径），与 GPU 利用率不一定同步。');
  lines.push('> 开发机不参与自动回收，是否关闭由负责人自行决定。本报告只陈述占用情况。');
  return { title: `开发机日报 · ${day}`, markdown: lines.join('\n') };
}

/** 负责人字段可能是 `AliyunReservedSSO-mt-pai-dev-xxx(Role)`，取最后一段 */
function shortUser(user) {
  const s = String(user || '').trim();
  if (!s) return '—';
  const m = /-([a-z0-9]+)(?:\(Role\))?$/i.exec(s);
  return (m ? m[1] : s).slice(0, 20);
}

function beijingNow(now = new Date()) {
  const d = new Date(now.getTime() + 8 * 3600_000);
  const ymd = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  return { ymd, hour: d.getUTCHours() };
}

/**
 * 每天定点跑一次的调度器。
 *
 * 与 digest-scheduler 同一套手法：60 秒看一眼钟点 + 日期落盘去重，
 * 不引 cron 依赖、重启后不会重复发。
 */
/**
 * 每天定点跑一次的调度器（多配额版，P1-2）。
 *
 * 与 digest-scheduler 同一套手法：60 秒看一眼钟点 + 日期落盘去重，
 * 不引 cron 依赖、重启后不会重复发。
 *
 * 多配额：白名单 readQuotaConfig(process.env).list 里的每个配额各跑一次
 * collectDswUsage / buildDswDailyReport / saveDailyReport（quota + defaultQuota）。
 * 去重 state 按 (date, quota) 存 `quotas` 对象；顶层保留 ymd/at/rows/sent 镜像默认配额
 * （旧读取方仍可用）。旧 state 没有 `quotas` → 视为默认配额已发过（不重复发）。
 * 白名单为空 → 回退旧行为：用 getConfig() 返回的 quotaId 单配额。
 */
export function createDswDailyReporter({ getConfig, logger = console, dataDir } = {}) {
  const dir = dataDir || process.env.OPENLOG_DATA_DIR || path.join(process.cwd(), 'data');
  const stateFile = path.join(dir, 'pai-dsw-report-last-sent.json');
  let timer = null;
  let running = false;
  let lastRun = null;
  let lastResult = null;

  const readJson = (f, fb) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fb; } };
  const writeJson = (f, v) => {
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2), 'utf8'); } catch { /* 落盘失败不致命 */ }
  };

  const enabled = () => process.env.OPENLOG_PAI_DSW_REPORT_ENABLED !== '0';
  const triggerHour = () => {
    const h = Number(process.env.OPENLOG_PAI_DSW_REPORT_HOUR);
    return Number.isFinite(h) && h >= 0 && h <= 23 ? h : 9;
  };

  const quotaList = (fallbackQuota) => {
    const { list } = readQuotaConfig(process.env);
    if (list.length > 0) return list;
    return fallbackQuota ? [fallbackQuota] : [];
  };
  const defaultQuota = (fallbackQuota) => {
    const { list, defaultQuota: dq } = readQuotaConfig(process.env);
    if (list.length > 0) return dq || list[0];
    return fallbackQuota || '';
  };
  const readState = (defQuota) => {
    const raw = readJson(stateFile, {});
    if (raw && raw.quotas && typeof raw.quotas === 'object') return { ...raw.quotas };
    if (raw && raw.ymd) return { [defQuota]: raw };
    return {};
  };
  const writeState = (quotas, defQuota) => {
    const primary = quotas[defQuota] || Object.values(quotas).slice(-1)[0] || {};
    writeJson(stateFile, { ...primary, quotas });
  };

  async function runOnce({ force = false } = {}) {
    if (running) return { skipped: true, reason: '上一轮还没结束' };
    running = true;
    try {
      const { ymd, hour } = beijingNow();
      const cfg = typeof getConfig === 'function' ? await getConfig() : null;
      if (!cfg || !cfg.credentials || !cfg.quotaId) {
        logger.warn?.('[开发机日报] 缺少凭证或配额，跳过');
        return { skipped: true, reason: '缺少凭证或配额' };
      }
      const quotas = quotaList(cfg.quotaId);
      const defQuota = defaultQuota(cfg.quotaId);
      const state = readState(defQuota);
      if (!force && quotas.every((q) => state[q]?.ymd === ymd)) {
        return quotas.length === 1
          ? { skipped: true, reason: '今天已发过' }
          : { skipped: true, reason: '今天已发过', results: quotas.map((q) => ({ quotaId: q, skipped: true, reason: '今天已发过' })) };
      }
      if (!force && hour !== triggerHour()) return { skipped: true, reason: `未到 ${triggerHour()} 点` };

      const results = [];
      for (const quotaId of quotas) {
        if (!force && state[quotaId]?.ymd === ymd) {
          results.push({ quotaId, skipped: true, reason: '今天已发过' });
          continue;
        }
        const qcfg = { ...cfg, quotaId };
          const usage = await collectDswUsage(qcfg);
        if (!usage.ok) {
          logger.warn?.(`[开发机日报] ${quotaId} 采集失败：${usage.error}`);
          results.push({ quotaId, ok: false, error: usage.error });
          continue;
        }
        const report = buildDswDailyReport(usage, { ymd });
        try {
          await saveDailyReport({ kind: 'dsw', day: ymd, title: report.title || '', markdown: report.markdown || '', quota: quotaId, defaultQuota: defQuota });
        } catch (err) {
          logger.warn?.(`[开发机日报] ${quotaId} 落库失败（不影响发送）：${err?.message || err}`);
        }
        const webhook = qcfg.webhook || '';
        let sent = { ok: false, skipped: true };
        if (webhook) {
              sent = await sendFeishu(webhook, { ...report, level: 'info' });
        } else logger.info?.(`[开发机日报] ${quotaId} 未配置 webhook，只生成：\n${report.markdown}`);

        state[quotaId] = { ymd, at: new Date().toISOString(), rows: usage.rows.length, sent: Boolean(sent.ok) };
        writeState(state, defQuota);
        results.push({ quotaId, ok: true, ymd, rows: usage.rows.length, totalCards: usage.totalCards, sent });
      }

      const single = quotas.length === 1;
      const primary = single ? results[0] : { ok: results.every((r) => r.ok || r.skipped), results };
      lastRun = new Date().toISOString();
      lastResult = single ? { ymd, rows: primary.rows, totalCards: primary.totalCards, sent: primary.sent } : primary;
      return single ? { ok: true, ...lastResult } : primary;
    } finally {
      running = false;
    }
  }

  return {
    start() {
      if (!enabled()) { logger.info?.('[开发机日报] 已关闭（OPENLOG_PAI_DSW_REPORT_ENABLED=0）'); return; }
      timer = setInterval(() => { void runOnce(); }, CHECK_INTERVAL_MS);
      if (timer.unref) timer.unref();
      logger.info?.(`[开发机日报] 已启动，每天 ${triggerHour()}:00（北京时间）输出开发机使用情况`);
    },
    stop() { if (timer) { clearInterval(timer); timer = null; } },
    runOnce,
    get status() { return { lastRun, lastResult, running }; },
  };
}
