/**
 * 日报定时推送（多配额版，P1-2）。
 *
 * 设计取舍：
 *   · **不用 cron 库**：只需要「每天某个钟点跑一次」，一个 setInterval + 时间比较就够，
 *     引一个依赖不值得。
 *   · **按「北京时间 09:00」触发，不按 UTC**：这是给人看的日报，要落在上班时间。
 *   · **进程内去重**：记录上次发送的日期，同一天不会重复发（重启后也不会 —— 日期落盘）。
 *   · **失败不崩**：推送失败只记日志，下一分钟不会重试轰炸（等到明天）。
 *
 * 多配额（P1-2）：白名单 `readQuotaConfig(process.env).list` 里的每个配额各生成一份日报
 * （各自的 quotaId / consoleUrl / 落库 quota）。去重 state 按 (date, quota) 记录在
 * `pai-digest-last-sent.json` 的 `quotas` 对象里；同时保留顶层 ymd/at/level/sent
 * 镜像默认配额，旧的读取方（及测试）仍可用。
 *   · 旧 state 没有 `quotas` 字段（只有顶层 ymd）→ 视为**旧默认配额**已发过（不重复发）
 *   · 白名单为空（未配 OPENLOG_PAI_QUOTA_IDS / OPENLOG_PAI_QUOTA）→ 回退旧行为：
 *     `OPENLOG_PAI_DIGEST_QUOTA || 'quota-default'` 单配额
 *
 * 环境变量：
 *   OPENLOG_PAI_QUOTA_IDS        配额白名单（多配额；逗号分隔）
 *   OPENLOG_PAI_QUOTA            默认配额（兼容旧配置）
 *   OPENLOG_PAI_DIGEST_WEBHOOK   推送地址（飞书/钉钉/企微），不配则不推，只打日志
 *   OPENLOG_PAI_DIGEST_HOUR      触发小时（北京时间，默认 9）
 *   OPENLOG_PAI_DIGEST_QUOTA     旧单配额回退（默认 quota-default，仅白名单为空时用）
 *   OPENLOG_PAI_DIGEST_REGION    区域（默认 cn-wulanchabu）
 */

import { saveDailyReport } from './reports-store.js';
import { readQuotaConfig } from './quota-resolve.js';
import fs from 'node:fs';
import path from 'node:path';
import { getAttribution } from './attribution-live.js';
import { classifyWaste, normalizePolicy, DEFAULT_POLICY } from './policy.js';
import { buildDailyDigest, consoleUrlFor, beijingTime } from './digest.js';

const CHECK_INTERVAL_MS = 60_000;   // 每分钟看一眼「到点了没」

/** 北京时间的「今天」与「小时」 */
function beijingNow(now = new Date()) {
  const d = new Date(now.getTime() + 8 * 3600_000);
  const ymd = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  return { ymd, hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}

export function createDigestScheduler({ dataDir, logger = console } = {}) {
  const dir = dataDir || process.env.OPENLOG_DATA_DIR || path.join(process.cwd(), 'data');
  const stateFile = path.join(dir, 'pai-digest-last-sent.json');
  const policyFile = path.join(dir, 'pai-policy.json');

  let timer = null;
  let running = false;

  const readJson = (f, fallback) => {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; }
  };
  const writeJson = (f, v) => {
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2), 'utf8'); } catch { /* 落盘失败不致命 */ }
  };

  const webhook = () => process.env.OPENLOG_PAI_DIGEST_WEBHOOK || '';
  const triggerHour = () => {
    const h = Number(process.env.OPENLOG_PAI_DIGEST_HOUR);
    return Number.isFinite(h) && h >= 0 && h <= 23 ? h : 9;
  };
  const regionId = () => process.env.OPENLOG_PAI_DIGEST_REGION || 'cn-wulanchabu';

  /** 要跑的配额列表：白名单优先；没有白名单 → 旧单配额（OPENLOG_PAI_DIGEST_QUOTA || quota-default） */
  const quotaList = () => {
    const { list } = readQuotaConfig(process.env);
    if (list.length > 0) return list;
    return [process.env.OPENLOG_PAI_DIGEST_QUOTA || 'quota-default'];
  };
  /** 默认配额：白名单的 defaultQuota（= OPENLOG_PAI_QUOTA 或列表第一）；没有则取回退单值 */
  const defaultQuota = () => {
    const { list, defaultQuota: dq } = readQuotaConfig(process.env);
    if (list.length > 0) return dq || list[0];
    return process.env.OPENLOG_PAI_DIGEST_QUOTA || 'quota-default';
  };

  /** 读 state → 每个配额的记录。兼容旧格式：顶层有 ymd、没有 quotas → 视为默认配额已发过 */
  const readState = () => {
    const raw = readJson(stateFile, {});
    if (raw && raw.quotas && typeof raw.quotas === 'object') return { ...raw.quotas };
    if (raw && raw.ymd) return { [defaultQuota()]: raw };
    return {};
  };

  /** 写 state：顶层镜像默认配额（兼容旧读取方），quotas 存每个配额 */
  const writeState = (quotas) => {
    const def = defaultQuota();
    const primary = quotas[def] || Object.values(quotas).slice(-1)[0] || {};
    writeJson(stateFile, { ...primary, quotas });
  };

  /** 单个配额跑一次：生成 + 落库 + 推送。返回该配额的结果 */
  async function runOne(quotaId, ymd, state, quotas) {
    if (state[quotaId]?.ymd === ymd) return { quotaId, skipped: true, reason: '今天已发过' };

    const attr = await getAttribution({ quotaId, regionId: regionId(), windowMinutes: 60 });
    if (!attr.ok) {
      logger.warn?.(`[PAI日报] ${quotaId} 归因失败：${attr.error}`);
      return { quotaId, ok: false, error: attr.error };
    }

    const policy = normalizePolicy(readJson(policyFile, DEFAULT_POLICY));
    const classification = classifyWaste(attr, policy);
    const digest = buildDailyDigest({
      classification,
      quotaId,
      regionId: regionId(),
      consoleUrl: consoleUrlFor({ regionId: regionId(), workspaceId: process.env.OPENLOG_PAI_WORKSPACE || '200001', quotaId }),
    });

    /**
     * 日报留痕（C 批）：除了发 webhook，还落库 —— 页面能查历史。
     * 落库失败**不影响发送**（正文已在 digest 里，丢了只是页面少一条历史）。
     */
    const def = defaultQuota();
    try {
      await saveDailyReport({ kind: 'pai', day: ymd, title: digest.title, markdown: digest.markdown, quota: quotaId, defaultQuota: def });
    } catch (err) {
      logger.warn?.(`[PAI日报] ${quotaId} 落库失败（不影响发送）：${err?.message || err}`);
    }

    const url = webhook();
    if (!url) {
      logger.log?.(`[PAI日报] ${quotaId} 未配置 OPENLOG_PAI_DIGEST_WEBHOOK，只生成不推送（${digest.level}，闲置 ${classification.idleCards} 卡）`);
      quotas[quotaId] = { ymd, at: beijingTime(), level: digest.level, sent: false };
      writeState(quotas);
      return { quotaId, ok: true, sent: false, level: digest.level, idleCards: classification.idleCards };
    }

    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          msg_type: 'text', content: { text: digest.markdown },
          msgtype: 'markdown', markdown: { title: digest.title, text: digest.markdown },
        }),
        signal: AbortSignal.timeout(15_000),
      });
      quotas[quotaId] = { ymd, at: beijingTime(), level: digest.level, sent: r.ok, status: r.status };
      writeState(quotas);
      if (!r.ok) logger.warn?.(`[PAI日报] ${quotaId} 推送返回 HTTP ${r.status}`);
      return { quotaId, ok: r.ok, sent: r.ok, level: digest.level, idleCards: classification.idleCards, status: r.status };
    } catch (err) {
      quotas[quotaId] = { ymd, at: beijingTime(), level: digest.level, sent: false, error: String(err?.message || err) };
      writeState(quotas);
      logger.warn?.(`[PAI日报] ${quotaId} 推送失败：${err?.message || err}`);
      return { quotaId, ok: false, sent: false, error: String(err?.message || err) };
    }
  }

  /** 跑一次：对白名单里每个配额各生成 + 推送。单配额时返回形状与旧版一致 */
  async function runOnce({ force = false } = {}) {
    const { ymd, hour } = beijingNow();
    const quotas = quotaList();
    const state = readState();
    // 先看「今天是否都已发过」（与旧逻辑顺序一致：已发过就跳过，不再看钟点）
    if (!force && quotas.every((q) => state[q]?.ymd === ymd)) {
      return quotas.length === 1
        ? { skipped: true, reason: '今天已发过' }
        : { skipped: true, reason: '今天已发过', results: quotas.map((q) => ({ quotaId: q, skipped: true, reason: '今天已发过' })) };
    }

    if (!force && hour !== triggerHour()) return { skipped: true, reason: `未到 ${triggerHour()} 点（当前 ${hour} 点）` };

    const results = [];
    for (const quotaId of quotas) {
      // force 时也要绕过单配额的去重
      const st = force ? { ...state, [quotaId]: undefined } : state;
      const r = await runOne(quotaId, ymd, st, state);
      results.push(r);
    }

    if (quotaList().length === 1) return results[0];
    return {
      ok: results.every((r) => r.ok || r.skipped),
      results,
    };
  }

  function start() {
    if (timer) return;
    timer = setInterval(async () => {
      if (running) return;         // 上一轮还没跑完，跳过（避免慢网络下堆积）
      running = true;
      try { await runOnce(); } catch (err) { logger.warn?.(`[PAI日报] 定时任务异常：${err?.message || err}`); } finally { running = false; }
    }, CHECK_INTERVAL_MS);
    timer.unref?.();               // 不阻止进程退出
    logger.log?.('[PAI日报] 定时推送已启动（每分钟检查，到点才发）');
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  return { start, stop, runOnce };
}
