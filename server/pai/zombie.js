/**
 * 僵尸任务检测与处置（P1-1）。
 *
 * 规则（决策 3）：
 *   Running 且**训练进度连续 2 小时未前进** → 飞书提醒 @负责人 @管理员
 *   → 再等 2 小时 → 复查：进度恢复则不动；仍停滞 → stopJob
 *
 * 三个关键设计：
 *
 * 1. **进度取自日志，不取自「有没有输出」**
 *    DLC 里卡死的任务照样会周期性打印心跳、tqdm 行、DDP 警告。
 *    「有输出」不等于「在学」。所以要抽出可比的进度量（step/epoch/loss），
 *    比数值是否变化 —— 而不是比日志行是否新增。
 *
 * 2. **tqdm 用 \r 原地刷新，分页日志是快照**
 *    `GetJobPagedLogs` 翻页会拿到**重复内容**，直接取最后一行常常是 0%。
 *    必须去重、且取「进度最大的那个」而不是「最后出现的那个」。
 *
 * 3. **不依赖飞书回复**
 *    派单明确「无响应不依赖飞书回复，以 2 小时后进度仍未前进为准」。
 *    所以状态机只看两次采样之间进度有没有变，跟人有没有回消息无关。
 *
 * 状态机（每个任务一条）：
 *   healthy   → 进度在变
 *   notified  → 首次发现停滞，已通知，等待窗口内
 *   ignored   → 管理员手动忽略，不再自动停
 *   stopped   → 已执行停止
 */

/** 停滞多久算僵尸：2 小时 */
export const STALL_THRESHOLD_MS = 2 * 60 * 60 * 1000;
/** 通知后再等多久才动手：2 小时 */
export const GRACE_PERIOD_MS = 2 * 60 * 60 * 1000;

/**
 * 从日志文本里抽进度。
 *
 * 支持三种来源，按可靠度排序：
 *   ① 结构化行 `PROGRESS {"epoch":3,"step":1200,...}`（派单建议训练脚本输出）
 *   ② tqdm / 常见训练框架的进度行（`1200/4000`、`epoch 3/10`、`step: 1200`）
 *   ③ 什么也抽不到 → 返回 null（**不猜测**，见 detectZombies 的处理）
 *
 * 为什么优先结构化行：正则匹配 tqdm 在不同库版本下格式会变，
 * 而结构化行是训练脚本自己打的，稳定且语义明确。
 *
 * @param {string} text 完整日志文本（可以很大）
 * @returns {{ step: number|null, epoch: number|null, loss: number|null, source: string } | null}
 */
export function parseProgress(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return null;

  // ① 结构化行：取最后一条（最新状态）
  const structured = [...raw.matchAll(/PROGRESS\s*(\{[^\n]*\})/g)];
  if (structured.length) {
    for (let i = structured.length - 1; i >= 0; i -= 1) {
      try {
        const obj = JSON.parse(structured[i][1]);
        const step = Number.isFinite(Number(obj.step)) ? Number(obj.step) : null;
        const epoch = Number.isFinite(Number(obj.epoch)) ? Number(obj.epoch) : null;
        const loss = Number.isFinite(Number(obj.loss)) ? Number(obj.loss) : null;
        if (step !== null || epoch !== null) {
          return { step, epoch, loss, source: 'structured' };
        }
      } catch {
        // 单行 JSON 坏了就往前找一条，不因为一行脏数据判定「无进度」
      }
    }
  }

  /**
   * ② 正则兜底。
   *
   * 关键：**取进度最大的那条**，不是最后出现的。
   * tqdm 的 \r 刷新加上分页快照重复，会让「最后一条」经常是更早的百分比。
   */
  let bestStep = null;
  let bestEpoch = null;

  /**
   * 比例对识别**必须带进度上下文**。
   *
   * 血的教训（由测试抓出）：日志里 `using 8/16 gpus` 会被朴素正则读成
   * 「进度 8/16」，而这个数字永远不变 —— 2 小时后任务被判僵尸并被停止。
   * 也就是说一个纯粹的资源描述行足以误杀一次训练。
   *
   * 所以只认这三类带上下文的比例：
   *   · tqdm 的 `%|...| 1200/4000`
   *   · 带速度单位 `1200/4000 [00:12<00:34, 8.5it/s]`
   *   · 同行含 progress/step/epoch/iter 字样
   * 并显式排除紧邻 gpu/card/node/worker 的资源描述。
   */
  for (const m of raw.matchAll(/(\d{1,7})\s*\/\s*(\d{1,7})/g)) {
    const cur = Number(m[1]);
    const total = Number(m[2]);
    if (!Number.isFinite(cur) || !Number.isFinite(total) || total <= 0 || cur > total) continue;

    // 取该匹配所在的整行做上下文判断
    const lineStart = raw.lastIndexOf('\n', m.index) + 1;
    const lineEnd = raw.indexOf('\n', m.index);
    const line = raw.slice(lineStart, lineEnd < 0 ? raw.length : lineEnd);
    const after = raw.slice(m.index + m[0].length, m.index + m[0].length + 24);

    // 排除资源描述：8/16 gpus、8/16 卡、8/16 nodes
    if (/^\s*(gpu|card|node|worker|device|卡|机)/i.test(after)) continue;
    if (/(?:using|on|with|allocate[ds]?)\s+$/i.test(raw.slice(Math.max(0, m.index - 20), m.index))) continue;

    const hasProgressContext = /%\|/.test(line)
      || /\d+(\.\d+)?\s*(it\/s|s\/it|batch\/s)/.test(line)
      || /\[\d{1,2}:\d{2}</.test(line)
      || /(progress|step|epoch|iter|track)/i.test(line);
    if (!hasProgressContext) continue;

    if (bestStep === null || cur > bestStep) bestStep = cur;
  }
  for (const m of raw.matchAll(/(?:epoch|Epoch|EPOCH)\s*[:=]?\s*(\d{1,5})/g)) {
    const v = Number(m[1]);
    if (Number.isFinite(v) && (bestEpoch === null || v > bestEpoch)) bestEpoch = v;
  }
  for (const m of raw.matchAll(/(?:step|Step|STEP|iteration|iter)\s*[:=]?\s*(\d{1,8})/g)) {
    const v = Number(m[1]);
    if (Number.isFinite(v) && (bestStep === null || v > bestStep)) bestStep = v;
  }

  if (bestStep === null && bestEpoch === null) return null;
  return { step: bestStep, epoch: bestEpoch, loss: null, source: 'regex' };
}

/**
 * 进度指纹。两次采样指纹相同 ⇒ 视为没前进。
 *
 * 只比 step/epoch，**不比 loss**：loss 抖动是正常的，
 * 用 loss 判断「有没有在学」会误杀正在收敛的任务。
 */
export function progressFingerprint(progress) {
  if (!progress) return null;
  return `${progress.step ?? '-'}|${progress.epoch ?? '-'}`;
}

/**
 * 判定一批任务里哪些是僵尸。
 *
 * @param {Array<{jobId:string, name?:string, owner?:string, cards?:number, status?:string, progress?:object|null}>} jobs
 *   当前采样：status + progress（由调用方从日志解析后传入）
 * @param {Map<string, {fingerprint:string|null, changedAt:number, notifiedAt?:number, ignored?:boolean, stoppedAt?:number}>} state
 *   跨采样保留的状态（调用方持有，本模块不落地）
 * @param {{ now?:number, stallMs?:number, graceMs?:number }} [opts]
 * @returns {{ actions: Array<object>, nextState: Map<string, object>, notes: string[] }}
 *   actions 里的每项都带 `kind`：stop / notify / ignore-due-to-no-signal / keep
 */
export function detectZombies(jobs, state, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const stallMs = Number.isFinite(opts.stallMs) ? opts.stallMs : STALL_THRESHOLD_MS;
  const graceMs = Number.isFinite(opts.graceMs) ? opts.graceMs : GRACE_PERIOD_MS;

  const actions = [];
  const notes = [];
  const nextState = new Map(state);

  for (const job of Array.isArray(jobs) ? jobs : []) {
    const id = String(job?.jobId || '');
    if (!id) continue;
    // 只看 Running：其它状态本来就不占卡（或者已经结束）
    if (String(job.status || '') !== 'Running') {
      nextState.delete(id);
      continue;
    }

    const prev = state.get(id) || { fingerprint: null, changedAt: now, notifiedAt: undefined, ignored: false, stoppedAt: undefined };
    if (prev.ignored || prev.stoppedAt) { nextState.set(id, prev); continue; }

    const fp = progressFingerprint(job.progress);

    /**
     * 抽不到进度时的处理：**不动手，只记录**。
     *
     * 宁可漏掉一个真僵尸，也不能因为「日志格式不认识」就停掉正常任务。
     * 这是本模块最重要的保守选择。
     */
    if (fp === null) {
      notes.push(`${id}: 日志里抽不到可比进度，跳过判定（不猜测）`);
      nextState.set(id, { ...prev, fingerprint: null, changedAt: now });
      continue;
    }

    // 进度变了 → 健康
    if (prev.fingerprint !== fp) {
      nextState.set(id, { ...prev, fingerprint: fp, changedAt: now, notifiedAt: undefined });
      continue;
    }

    // 进度没变：看停了多久
    const stalledFor = now - prev.changedAt;

    if (stalledFor < stallMs) {
      nextState.set(id, prev);
      continue;
    }

    // 已通知过，且在等待窗口内 → 继续等
    if (prev.notifiedAt !== undefined) {
      const sinceNotify = now - prev.notifiedAt;
      if (sinceNotify < graceMs) {
        nextState.set(id, prev);
        continue;
      }
      // 窗口结束仍未前进 → 停
      actions.push({
        kind: 'stop', jobId: id, name: job.name, owner: job.owner, cards: job.cards,
        stalledMinutes: Math.round(stalledFor / 60000),
        waitedMinutes: Math.round(sinceNotify / 60000),
      });
      nextState.set(id, { ...prev, stoppedAt: now });
      continue;
    }

    // 首次超阈值 → 通知
    actions.push({
      kind: 'notify', jobId: id, name: job.name, owner: job.owner, cards: job.cards,
      stalledMinutes: Math.round(stalledFor / 60000),
    });
    nextState.set(id, { ...prev, notifiedAt: now });
  }

  return { actions, nextState, notes };
}

/**
 * 生成飞书通知文案。
 *
 * 两段式消息（首次通知 / 停止执行）用同一条 markdown 结构，
 * 只是标题与最后一行不同 —— 让人一眼能分清「提醒」和「已停」。
 */
export function buildZombieMessage(action) {
  const isStop = action.kind === 'stop';
  const title = isStop ? `已自动停止僵尸任务：${action.name || action.jobId}` : `僵尸任务提醒：${action.name || action.jobId}`;
  const lines = [
    `**任务**：${action.name || action.jobId}（\`${action.jobId}\`）`,
    `**负责人**：${action.owner || '未标注'}`,
    `**占用**：${action.cards ?? '?'} 卡`,
    `**训练进度已停滞**：${action.stalledMinutes} 分钟`,
  ];
  if (isStop) {
    lines.push(`**处置**：通知后等待 ${action.waitedMinutes} 分钟仍无进展，已执行停止。`);
    lines.push('');
    lines.push('需要继续训练请重新提交，并把 checkpoint 输出到 `/mnt/data` 或 `/mnt/nas`。');
  } else {
    lines.push('');
    lines.push('**下一步**：请确认任务是否卡死。');
    lines.push(`若 ${Math.round(GRACE_PERIOD_MS / 60000)} 分钟后进度仍未前进，将自动停止。`);
    lines.push('如果这是正常的长耗时阶段（如数据预处理），请让管理员在 OpenLog 里点「忽略」。');
  }
  return { title, markdown: lines.join('\n'), level: isStop ? 'error' : 'warning' };
}
