/**
 * 闲置自动停止的自动巡检。
 *
 * 目标：**新创建的实例自动获得闲置保护**，不依赖人去点「检查覆盖」。
 *
 * 为什么用定时巡检而不是事件驱动：
 *   PAI 没有 webhook / 事件订阅，唯一能知道「有新实例」的方式就是轮询
 *   ListQuotaWorkloads。好在实例创建是低频事件，10 分钟一轮完全够用。
 *
 * 为什么幂等很重要：
 *   巡检每 10 分钟跑一次，同一批实例会被反复看到。所以每次都要先读
 *   IdleInstanceCuller，已配置的直接跳过 —— 否则会把用户手工调过的阈值覆盖掉。
 *
 * 安全边界：
 *   · 只处理 DSW（DLC 停了会丢训练进度）
 *   · 只处理「未配置」的（已有配置一律不动）
 *   · 失败不重试（下一轮自然会再试），且不会因为一个实例失败就中断整轮
 */
import { listQuotaWorkloads } from './quota.js';
import { getInstance, createIdleInstanceCuller } from './dsw.js';
import { sendFeishu, buildCullerNotice } from './notify.js';

const DEFAULT_POLICY = {
  enabled: true,
  /** 巡检间隔（分钟）。实例创建是低频事件，10 分钟够用 */
  intervalMinutes: 10,
  cpuPercentThreshold: 20,
  gpuPercentThreshold: 10,
  maxIdleTimeInMinutes: 120,
  /** 自动配置后是否通知（飞书/邮件等），由调用方决定怎么发 */
  notify: true,
};

export function normalizeCullerPolicy(p = {}) {
  const n = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    enabled: p.enabled !== false,
    intervalMinutes: Math.max(1, n(p.intervalMinutes, DEFAULT_POLICY.intervalMinutes)),
    cpuPercentThreshold: Math.max(0, n(p.cpuPercentThreshold, DEFAULT_POLICY.cpuPercentThreshold)),
    gpuPercentThreshold: Math.max(0, n(p.gpuPercentThreshold, DEFAULT_POLICY.gpuPercentThreshold)),
    maxIdleTimeInMinutes: Math.max(1, n(p.maxIdleTimeInMinutes, DEFAULT_POLICY.maxIdleTimeInMinutes)),
    notify: p.notify !== false,
  };
}

/**
 * 跑一轮巡检。
 *
 * @returns {Promise<{
 *   scanned: number, alreadyConfigured: number, newlyConfigured: number,
 *   skippedDlc: number, failed: number, applied: Array<object>, errors: Array<object>
 * }>}
 */
export async function runCullerSweep({
  credentials, regionId, quotaId, workspaceId, policy = {}, logger = console,
} = {}) {
  const p = normalizeCullerPolicy(policy);
  if (!p.enabled) {
    return { scanned: 0, alreadyConfigured: 0, newlyConfigured: 0, skippedDlc: 0, failed: 0, applied: [], errors: [], disabled: true };
  }

  const wl = await listQuotaWorkloads({ credentials, regionId, quotaId, pageSize: 100 });
  const all = wl.workloads || [];
  const dsws = all.filter((w) => String(w.type || '').toLowerCase() === 'dsw');
  const skippedDlc = all.length - dsws.length;

  let alreadyConfigured = 0;
  let newlyConfigured = 0;
  let failed = 0;
  const applied = [];
  const errors = [];

  for (const w of dsws) {
    // 先读当前配置 —— 已配置的一律不动（尊重用户手工调过的阈值）
    const cur = await getInstance({ credentials, regionId, workspaceId, instanceId: w.id });
    if (!cur.ok) {
      failed += 1;
      errors.push({ instanceId: w.id, stage: 'read', code: cur.code, error: cur.error });
      continue;
    }
    const existing = cur.body?.IdleInstanceCuller;
    if (existing && existing.MaxIdleTimeInMinutes > 0) {
      alreadyConfigured += 1;
      continue;
    }

    const r = await createIdleInstanceCuller(false, {
      credentials, regionId, workspaceId, instanceId: w.id,
      cpuPercentThreshold: p.cpuPercentThreshold,
      gpuPercentThreshold: p.gpuPercentThreshold,
      maxIdleTimeInMinutes: p.maxIdleTimeInMinutes,
    });

    if (r.ok) {
      newlyConfigured += 1;
      applied.push({
        instanceId: w.id,
        name: cur.body?.InstanceName || w.name || w.id,
        userName: cur.body?.UserName || w.user || '',
        gpuCards: Number(cur.body?.RequestedResource?.GPU ?? 0) || 0,
      });
    } else {
      failed += 1;
      errors.push({ instanceId: w.id, stage: 'create', code: r.code, error: r.error });
    }
  }

  const summary = {
    scanned: dsws.length, alreadyConfigured, newlyConfigured, skippedDlc, failed, applied, errors,
    policy: p,
  };
  if (logger?.info) {
    logger.info(`[Culler] 巡检完成：扫描 ${dsws.length} 个 DSW，新配置 ${newlyConfigured}，已配置 ${alreadyConfigured}，失败 ${failed}`);
  }
  return summary;
}

/**
 * 起一个定时巡检器。
 *
 * 与 digest-scheduler 一样，用「首次延迟 + 固定间隔」而不是 cron 表达式 ——
 * 这个任务的触发时刻不重要，重要的是「别太频繁、也别太久不跑」。
 */
export function createCullerScheduler({ logger = console, dataDir = './data', getConfig } = {}) {
  let timer = null;
  let running = false;
  let lastRun = null;
  let lastResult = null;

  /** 从 getConfig() 拿运行时配置（凭证、配额、策略），这样配置改了不用重启 */
  async function tick() {
    if (running) return;                      // 上一轮还没跑完就跳过，避免叠加
    running = true;
    try {
      const cfg = typeof getConfig === 'function' ? await getConfig() : null;
      if (!cfg || !cfg.credentials || !cfg.quotaId) {
        logger.warn?.('[Culler] 缺少凭证或配额，跳过本轮');
        return;
      }
      lastResult = await runCullerSweep({
        credentials: cfg.credentials,
        regionId: cfg.regionId,
        quotaId: cfg.quotaId,
        workspaceId: cfg.workspaceId,
        policy: cfg.policy,
        logger,
      });
      lastRun = new Date().toISOString();

      if (lastResult.newlyConfigured > 0) {
        logger.info?.(`[Culler] 本轮新保护了 ${lastResult.newlyConfigured} 个实例：${
          lastResult.applied.map((a) => `${a.name}(${a.gpuCards}卡/${a.userName || '未知'})`).join(', ')
        }`);

        // 通知：只在真的新配置了实例时才发，避免每 10 分钟一条噪音
        const webhook = cfg.feishuWebhook;
        if (cfg.policy?.notify && webhook) {
          const notice = buildCullerNotice(lastResult.applied, lastResult.policy);
          if (notice) {
            const sent = await sendFeishu(webhook, notice);
            lastResult.notified = sent;
            if (!sent.ok) logger.warn?.(`[Culler] 飞书通知失败：${sent.code || ''} ${sent.error || ''}`);
          }
        } else if (cfg.policy?.notify && !webhook) {
          logger.info?.('[Culler] 未配置 OPENLOG_PAI_DIGEST_WEBHOOK，跳过通知');
        }
      }
    } catch (err) {
      logger.warn?.(`[Culler] 巡检异常：${err?.message || err}`);
    } finally {
      running = false;
    }
  }

  return {
    async start() {
      const cfg = typeof getConfig === 'function' ? await getConfig() : null;
      const minutes = normalizeCullerPolicy(cfg?.policy).intervalMinutes;
      // 首次延迟 60 秒：让服务先把库、凭证、其它定时器都就绪
      setTimeout(() => { void tick(); }, 60_000);
      timer = setInterval(() => { void tick(); }, minutes * 60_000);
      if (timer.unref) timer.unref();
      logger.info?.(`[Culler] 自动巡检已启动，间隔 ${minutes} 分钟`);
    },
    stop() {
      if (timer) { clearInterval(timer); timer = null; }
    },
    /** 手动触发一轮（供接口/测试用） */
    runOnce: tick,
    get status() {
      return { lastRun, lastResult, running };
    },
  };
}
