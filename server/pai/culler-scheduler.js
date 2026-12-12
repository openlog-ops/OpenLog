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
import { getInstance, createIdleInstanceCuller, deleteIdleInstanceCuller } from './dsw.js';
import { sendFeishu, buildCullerNotice } from './notify.js';

/**
 * 「永不自动停」的闲置上限（分钟）= 1 年。
 *
 * 现在默认就是它：DSW 是交互式开发环境，写代码/看文档/开会时 GPU 恒为 0%，
 * 任何基于利用率自动回收的判据都会误杀，而停一次就丢容器本地盘上没提交的代码。
 * 要恢复自动回收，把下面两处 maxIdleTimeInMinutes 调回小时级即可（或设环境变量）。
 */
export const NEVER_IDLE_MINUTES = 525600;

const DEFAULT_POLICY = {
  enabled: true,
  /** 巡检间隔（分钟）。实例创建是低频事件，10 分钟够用 */
  intervalMinutes: 10,
  /**
   * CPU 阈值。**0 = 关闭该维度判据**，默认就是关的。
   *
   * 为什么默认关：PAI 的闲置判定是「任一维度低于阈值即算闲置」（OR），不是
   * 「两个都低」（AND）。而 0 在 OR 下是「永不成立」—— 正好用来关掉这一维。
   * 原来默认 20 的后果是：GPU 满载（40–95%）、但 CPU 因为数据加载/单线程推理
   * 只有十几个百分点时，实例从启动那一刻就被判闲置，计时器一路累加到 120 分钟
   * 准点被停（243 上 LiuZezhou20261112 就是这么没的）。
   */
  cpuPercentThreshold: 0,
  /** GPU 阈值。保留 10：显卡真闲着才回收，这是唯一该看的维度 */
  gpuPercentThreshold: 10,
  maxIdleTimeInMinutes: NEVER_IDLE_MINUTES,
  /**
   * 纯 CPU 实例（gpuCards = 0）的阈值，与 GPU 实例分开。
   *
   * 为什么必须分开：PAI 对非 GPU 实例**强制要求** CPU 阈值 > 0，直接给 0 会被拒
   * （`ValidationError: Cpu threshold is required for non-GPU instances`）。
   * 而这类实例又没有任何 GPU 维度可看 —— 唯一的杠杆就是闲置时长，所以默认给到
   * 24 小时，别让「没有显卡」等于「两小时准点阵亡」。
   */
  cpuOnlyCpuPercentThreshold: 20,
  cpuOnlyMaxIdleTimeInMinutes: NEVER_IDLE_MINUTES,
  /**
   * 是否把「已存在但和策略不一致」的配置收敛过来。
   *
   * 原来一律「已配置就不动」——出发点是尊重手工调参，但代价是：
   * 别人配过 120 分钟的实例会永远保持 120，我们的策略对它形同虚设
   * （LiuZezhou20261112 重启后仍会在 2 小时准点被停，就是这个缺口）。
   * 置 false 可退回旧的「只增不改」行为。
   */
  enforceExisting: true,
  /** 自动配置后是否通知（飞书/邮件等），由调用方决定怎么发 */
  notify: true,
};

/**
 * 按工作负载挑选阈值。
 *
 * 两个维度的默认值不能一刀切 —— 见 DEFAULT_POLICY 里 cpuOnly* 的说明。
 * 判定依据是 `gpuCards`（ListQuotaWorkloads 直接给，不必额外请求）。
 */
export function thresholdsFor(workload, policy) {
  const gpuCards = Number(workload?.gpuCards) || 0;
  if (gpuCards > 0) {
    return {
      cpuPercentThreshold: policy.cpuPercentThreshold,
      gpuPercentThreshold: policy.gpuPercentThreshold,
      maxIdleTimeInMinutes: policy.maxIdleTimeInMinutes,
    };
  }
  return {
    // 纯 CPU 实例：CPU 阈值必须 > 0，所以不能走「关闭该维度」
    cpuPercentThreshold: policy.cpuOnlyCpuPercentThreshold,
    gpuPercentThreshold: 0,
    maxIdleTimeInMinutes: policy.cpuOnlyMaxIdleTimeInMinutes,
  };
}

/** 百分比阈值合法区间：0（关闭）..100（恒成立） */
function clampPercent(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(0, Math.floor(n)));
}

export function normalizeCullerPolicy(p = {}) {
  const n = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    enabled: p.enabled !== false,
    intervalMinutes: Math.max(1, n(p.intervalMinutes, DEFAULT_POLICY.intervalMinutes)),
    cpuPercentThreshold: clampPercent(p.cpuPercentThreshold, DEFAULT_POLICY.cpuPercentThreshold),
    gpuPercentThreshold: clampPercent(p.gpuPercentThreshold, DEFAULT_POLICY.gpuPercentThreshold),
    maxIdleTimeInMinutes: Math.max(1, n(p.maxIdleTimeInMinutes, DEFAULT_POLICY.maxIdleTimeInMinutes)),
    // 纯 CPU 实例单独一套 —— PAI 拒收 cpu=0（见 DEFAULT_POLICY 注释）
    cpuOnlyCpuPercentThreshold: Math.max(
      1, // 下界是 1 而不是 0：0 会被 PAI 直接判非法
      clampPercent(p.cpuOnlyCpuPercentThreshold, DEFAULT_POLICY.cpuOnlyCpuPercentThreshold),
    ),
    cpuOnlyMaxIdleTimeInMinutes: Math.max(
      1,
      n(p.cpuOnlyMaxIdleTimeInMinutes, DEFAULT_POLICY.cpuOnlyMaxIdleTimeInMinutes),
    ),
    notify: p.notify !== false,
    enforceExisting: p.enforceExisting !== false,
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
    return { scanned: 0, alreadyConfigured: 0, newlyConfigured: 0, converged: 0, skippedDlc: 0, failed: 0, applied: [], errors: [], disabled: true };
  }

  // 两个维度都设为 0 = 「任何负载都不算闲置」：OR 语义下条件恒假，配上去等于没配。
  // 这种配置不报错，但一定是手滑 —— 直接跳过并留一条可读原因，别让它静默生效。
  if (p.cpuPercentThreshold === 0 && p.gpuPercentThreshold === 0) {
    logger.warn?.('[Culler] CPU 与 GPU 阈值都为 0（任何负载都不会判定闲置），本轮跳过；请至少保留一个维度');
    return {
      scanned: 0, alreadyConfigured: 0, newlyConfigured: 0, converged: 0, skippedDlc: 0, failed: 0,
      applied: [], errors: [], disabled: true, reason: 'cpu/gpu 阈值都为 0',
    };
  }

  const wl = await listQuotaWorkloads({ credentials, regionId, quotaId, pageSize: 100 });
  const all = wl.workloads || [];
  const dsws = all.filter((w) => String(w.type || '').toLowerCase() === 'dsw');
  const skippedDlc = all.length - dsws.length;

  let alreadyConfigured = 0;
  let converged = 0;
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
    const target = thresholdsFor(w, p);
    if (existing && existing.MaxIdleTimeInMinutes > 0) {
      // 已有配置：默认尊重（用户可能手工调过）。开启 enforceExisting 后，
      // 只要和策略不一致就收敛 —— 否则别人配过的 120 分钟会一直生效，
      // 新建/重启的实例照样在 2 小时准点被停（LiuZezhou20261112 就是这种）。
      const same = existing.MaxIdleTimeInMinutes === target.maxIdleTimeInMinutes
        && existing.CpuPercentThreshold === target.cpuPercentThreshold
        && existing.GpuPercentThreshold === target.gpuPercentThreshold;
      if (same || !p.enforceExisting) {
        alreadyConfigured += 1;
        continue;
      }
      // PAI 没有 update：改阈值只能删了重建
      await deleteIdleInstanceCuller(false, { credentials, regionId, workspaceId, instanceId: w.id });
      const rc = await createIdleInstanceCuller(false, { credentials, regionId, workspaceId, instanceId: w.id, ...target });
      if (rc.ok) {
        converged += 1;
        applied.push({
          instanceId: w.id,
          name: cur.body?.InstanceName || w.name || w.id,
          userName: cur.body?.UserName || w.user || '',
          gpuCards: Number(cur.body?.RequestedResource?.GPU ?? 0) || 0,
          convergedFrom: { cpu: existing.CpuPercentThreshold, gpu: existing.GpuPercentThreshold, maxIdle: existing.MaxIdleTimeInMinutes },
        });
      } else {
        failed += 1;
        errors.push({ instanceId: w.id, stage: 'converge', code: rc.code, error: rc.error });
      }
      continue;
    }

    const r = await createIdleInstanceCuller(false, {
      credentials, regionId, workspaceId, instanceId: w.id,
      // 按实例有没有 GPU 选阈值：纯 CPU 实例给 cpu=0 会被 PAI 直接拒
      ...thresholdsFor(w, p),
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
    scanned: dsws.length, alreadyConfigured, newlyConfigured, converged, skippedDlc, failed, applied, errors,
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
