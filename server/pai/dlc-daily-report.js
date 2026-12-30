/**
 * DLC 每日使用日报。
 *
 * 与 PAI 算力日报、DSW 开发机日报并列，只读输出当前活跃 DLC 作业：
 *   · 数据：ListQuotaWorkloads + 当前归因 + DLC MFU 状态缓存
 *   · 不停止、不迁移、不删除任何任务或持久数据
 *   · 支持多配额，按 (date, quota) 落盘去重
 *
 * 环境变量：
 *   OPENLOG_PAI_DLC_REPORT_ENABLED  设为 0 关闭
 *   OPENLOG_PAI_DLC_REPORT_HOUR     触发小时（北京时间，默认 9）
 *   OPENLOG_PAI_DLC_REPORT_WEBHOOK  推送地址；未配则回退 OPENLOG_PAI_DIGEST_WEBHOOK
 */
import fs from 'node:fs';
import path from 'node:path';
import { saveDailyReport } from './reports-store.js';
import { readQuotaConfig } from './quota-resolve.js';
import { listQuotaWorkloads } from './quota.js';
import { getAttribution } from './attribution-live.js';
import { getMfuStatusInfo } from './mfu-status-cache.js';
import { sendFeishu } from './notify.js';

const CHECK_INTERVAL_MS = 60_000;
const ACTIVE_STATUSES = new Set(['Running', 'Queuing', 'Queued', 'Creating', 'EnvPreparing', 'Pending']);

function beijingNow(now = new Date()) {
  const d = new Date(now.getTime() + 8 * 3600_000);
  return {
    ymd: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`,
    hour: d.getUTCHours(),
  };
}

function shortUser(user) {
  const s = String(user || '').trim();
  if (!s) return '—';
  const m = /-([a-z0-9]+)(?:\(Role\))?$/i.exec(s);
  return (m ? m[1] : s).slice(0, 24);
}

function mfuLabel(jobId) {
  const v = getMfuStatusInfo(jobId);
  if (!v) return '—';
  if (v.status === 'has') return '有';
  if (v.status === 'multi') return '多阶段';
  return '缺失';
}

/** 采集当前活跃 DLC（Running/Queuing）。只读，不触达任务写接口。 */
export async function collectDlcUsage({ credentials, regionId, quotaId, workspaceId, timeoutMs } = {}) {
  const wl = await listQuotaWorkloads({ credentials, regionId, quotaId, workspaceId, pageSize: 100, timeoutMs });
  if (!wl?.ok) return { ok: false, rows: [], totalCards: 0, quotaId, error: wl?.error || '读取工作负载失败' };

  const dlcs = (wl.workloads || []).filter((w) => {
    const type = String(w.type || w.workloadType || '').toLowerCase();
    return (type === 'dlc' || /^dlc[-_]/i.test(String(w.id || ''))) && ACTIVE_STATUSES.has(String(w.status || ''));
  });

  let attrById = new Map();
  try {
    const attr = await getAttribution({ quotaId, regionId, credentials, windowMinutes: 60 });
    if (attr?.ok) attrById = new Map((attr.byWorkload || []).map((w) => [String(w.workloadId || w.id || ''), w]));
  } catch { /* 利用率不是报告前提 */ }

  const rows = dlcs.map((w) => {
    const id = String(w.id || '');
    const u = attrById.get(id);
    return {
      jobId: id,
      name: w.name || id,
      user: w.user || '',
      status: w.status || '',
      gpuCards: Number(w.gpuCards) || 0,
      createdAt: w.createdAt || '',
      avgUtilization: u && Number.isFinite(Number(u.avgUtilization)) ? Number(u.avgUtilization) : null,
      idleCards: u && Number.isFinite(Number(u.idleCards)) ? Number(u.idleCards) : null,
      mfu: mfuLabel(id),
    };
  });

  rows.sort((a, b) => {
    const ar = /^running$/i.test(a.status) ? 0 : 1;
    const br = /^running$/i.test(b.status) ? 0 : 1;
    return ar - br || b.gpuCards - a.gpuCards || String(a.name).localeCompare(String(b.name));
  });
  return {
    ok: true,
    rows,
    totalCards: rows.reduce((n, r) => n + r.gpuCards, 0),
    running: rows.filter((r) => /^running$/i.test(r.status)).length,
    queued: rows.filter((r) => /^(queuing|queued|creating|envpreparing|pending)$/i.test(r.status)).length,
    quotaId,
  };
}

/** 生成飞书/Markdown 日报。 */
export function buildDlcDailyReport(usage, { ymd } = {}) {
  const rows = usage?.rows || [];
  const day = ymd || '';
  const lines = [];
  lines.push(`**DLC 训练日报 · ${day}**`);
  lines.push('');
  if (rows.length === 0) {
    lines.push('当前没有活跃 DLC 训练任务。');
    return { title: `DLC 训练日报 · ${day}`, markdown: lines.join('\n') };
  }
  lines.push(`活跃 DLC **${rows.length} 个** · **${usage.totalCards} 卡** · Running ${usage.running ?? '—'} · Queuing ${usage.queued ?? '—'}`);
  lines.push('');
  lines.push('| 作业 | 负责人 | 状态 | GPU | GPU 利用率 | MFU | 创建时间 |');
  lines.push('|---|---|---|---:|---:|---|---|');
  for (const r of rows) {
    const util = Number.isFinite(r.avgUtilization) ? `${Math.round(r.avgUtilization)}%` : '—';
    lines.push(`| ${r.name} | ${shortUser(r.user)} | ${r.status || '—'} | ${r.gpuCards} | ${util} | ${r.mfu || '—'} | ${r.createdAt || '—'} |`);
  }
  lines.push('');
  lines.push('> DLC 训练低 GPU 利用率可能来自数据加载、落盘或阶段切换，本报告只读展示，不自动停止训练任务。');
  lines.push('> MFU 状态取最近一次 DLC MFU/PERF 采集缓存；未采集或缺少 PERF 显示 — 或缺失；GPU 利用率不是 MFU。');
  lines.push('> 申请制 DLC、PERF 打点、持久 OSS/NAS 输出和完成后回收规则，以管理员公告为准。');
  return { title: `DLC 训练日报 · ${day}`, markdown: lines.join('\n') };
}

export function createDlcDailyReporter({ getConfig, logger = console, dataDir } = {}) {
  const dir = dataDir || process.env.OPENLOG_DATA_DIR || path.join(process.cwd(), 'data');
  const stateFile = path.join(dir, 'pai-dlc-report-last-sent.json');
  let timer = null;
  let running = false;
  let lastRun = null;
  let lastResult = null;

  const readJson = (f, fb) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fb; } };
  const writeJson = (f, v) => {
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2), 'utf8'); } catch { /* 落盘失败不致命 */ }
  };
  const enabled = () => process.env.OPENLOG_PAI_DLC_REPORT_ENABLED !== '0';
  const triggerHour = () => {
    const h = Number(process.env.OPENLOG_PAI_DLC_REPORT_HOUR);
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
        logger.warn?.('[DLC日报] 缺少凭证或配额，跳过');
        return { skipped: true, reason: '缺少凭证或配额' };
      }
      const quotas = quotaList(cfg.quotaId);
      const defQuota = defaultQuota(cfg.quotaId);
      const state = readState(defQuota);
      if (!force && quotas.every((q) => state[q]?.ymd === ymd)) {
        return { skipped: true, reason: '今天已发过' };
      }
      if (!force && hour !== triggerHour()) return { skipped: true, reason: `未到 ${triggerHour()} 点` };

      const results = [];
      for (const quotaId of quotas) {
        if (!force && state[quotaId]?.ymd === ymd) { results.push({ quotaId, skipped: true, reason: '今天已发过' }); continue; }
        const qcfg = { ...cfg, quotaId };
        const usage = await collectDlcUsage(qcfg);
        if (!usage.ok) { results.push({ quotaId, ok: false, error: usage.error }); continue; }
        const report = buildDlcDailyReport(usage, { ymd });
        try {
          await saveDailyReport({ kind: 'dlc', day: ymd, title: report.title, markdown: report.markdown, quota: quotaId, defaultQuota: defQuota });
        } catch (err) { logger.warn?.(`[DLC日报] ${quotaId} 落库失败（不影响发送）：${err?.message || err}`); }
        const webhook = qcfg.webhook || '';
        let sent = { ok: false, skipped: true };
        if (webhook) sent = await sendFeishu(webhook, { ...report, level: 'info' });
        else logger.info?.(`[DLC日报] ${quotaId} 未配置 webhook，只生成：\n${report.markdown}`);
        state[quotaId] = { ymd, at: new Date().toISOString(), rows: usage.rows.length, sent: Boolean(sent.ok) };
        writeState(state, defQuota);
        results.push({ quotaId, ok: true, rows: usage.rows.length, totalCards: usage.totalCards, sent });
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
      if (!enabled()) { logger.info?.('[DLC日报] 已关闭（OPENLOG_PAI_DLC_REPORT_ENABLED=0）'); return; }
      timer = setInterval(() => { void runOnce(); }, CHECK_INTERVAL_MS);
      if (timer.unref) timer.unref();
      logger.info?.(`[DLC日报] 已启动，每天 ${triggerHour()}:00（北京时间）输出 DLC 日报`);
    },
    stop() { if (timer) { clearInterval(timer); timer = null; } },
    runOnce,
    get status() { return { lastRun, lastResult, running }; },
  };
}
