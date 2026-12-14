/**
 * 「按工作负载」表格的合计。
 *
 * 管理员看这张表是为了决定「要不要关实例」，所以必须能直接读出**合计浪费几张卡**，
 * 以及**其中哪些能停** —— DLC 与 DSW 的处置方式本来不同
 * （DSW 可停，DLC 停了丢训练进度），混在一张表里却不区分，等于把判断留给了读者。
 *
 * 纯函数，输入就是表格里那几行（已按 idleCards > 0 过滤），
 * 所以「合计 = 各行之和」天然成立。
 *
 * 放在 utils 而不是页面文件里：页面只应导出组件
 * （`react-refresh/only-export-components` 会因此报警告）。
 */
export interface IdleRow {
  workloadType: string;
  idleCards: number;
  sampledCards: number;
}

export interface IdleSummary {
  sampledCards: number;
  idleCards: number;
  /** 浪费率；分母为 0 时给 null 而不是 0 —— 0 会被读成「没有浪费」 */
  ratio: number | null;
  dswIdle: number;
  dlcIdle: number;
  /** 整行都空转的行数（idleCards === sampledCards 且 > 0） */
  fullIdleRows: number;
}

export function summarizeIdle(rows: IdleRow[]): IdleSummary {
  let sampledCards = 0; let idleCards = 0;
  let dswIdle = 0; let dlcIdle = 0; let fullIdleRows = 0;
  for (const w of rows) {
    const sampled = Number(w.sampledCards) || 0;
    const idle = Number(w.idleCards) || 0;
    sampledCards += sampled;
    idleCards += idle;
    if (w.workloadType === 'dsw') dswIdle += idle; else dlcIdle += idle;
    if (idle > 0 && idle === sampled) fullIdleRows += 1;
  }
  return {
    sampledCards, idleCards,
    ratio: sampledCards > 0 ? idleCards / sampledCards : null,
    dswIdle, dlcIdle, fullIdleRows,
  };
}


/**
 * 归因页的「总览」数字：把四个容易互相打架的分母一次算清。
 *
 * 这页曾同时出现四个「空转」数：24（summary）/ 16（各工作负载之和）/
 * 23（某一刻截图）/ 15 —— **四个都对，只是分母不同，而页面没说明**。
 * 更糟的是「合计 15 张采样卡中 15 张空转（100%）」：那是因为合计只对
 * `idleCards > 0` 的**显示行**求和，分母天然全是空转卡。
 *
 * 所以这里强制区分三个口径，并给出「等式是否成立」：
 *   · summary：全配额口径（`totalCards` / `idleCards` / `unattributedCards`）
 *   · rows：已归因口径（`byWorkload` **全量**求和的 `sampledCards` / `idleCards`）
 *   · 等式：`空转 = DSW 可停 + DLC 不可自动停 + 未归因`
 */
export interface IdleOverview {
  /** 全配额卡数（summary.totalCards） */
  totalCards: number | null;
  /** 全配额空转卡数（summary.idleCards） */
  summaryIdleCards: number | null;
  /** 已归因到工作负载的空转卡（byWorkload 全量求和） */
  attributedIdleCards: number;
  /** byWorkload 全量采样的卡数 —— 合计行**必须**用这个当分母 */
  sampledCards: number;
  dswIdle: number;
  dlcIdle: number;
  /**
   * **未归因的空转卡** = 全配额空转 − 已归因空转（减法得来）。
   *
   * 注意不要与 `summary.unattributedCards` 混用 —— 那是**另一个数**：
   * 服务端 `attribution.js` 里 `unattributedCards = totalCards − attributedCards`
   * （"没有任何工作负载可归属的卡"，76 − 60 = 16），与"空转但未归因"（24 − 16 = 8）不同。
   * 混用会让等式凭空差 −8，界面报出假的「数据不自洽」。
   */
  unattributedIdleCards: number | null;
  /** 未归因到任何工作负载的卡数（summary.unattributedCards），单独一行展示，不参与等式 */
  noWorkloadCards: number | null;
  /** 采样口径的浪费率（已归因）；分母为 0 → null */
  sampledRatio: number | null;
  /**
   * 等式两侧之差：`summaryIdle − (dswIdle + dlcIdle + unattributedIdle)`。
   * 由于未归因空转是减法得来的，正常情况下**恒为 0**；
   * 只有 `byWorkload` 的空转之和超过 `summary.idleCards`（真的冲突）时才会非 0。
   */
  equationGap: number | null;
  fullIdleRows: number;
}

export function buildIdleOverview(
  summary: { totalCards?: number; idleCards?: number; unattributedCards?: number } | null | undefined,
  rows: IdleRow[],
): IdleOverview {
  const base = summarizeIdle(rows);
  const totalCards = summary && Number.isFinite(Number(summary.totalCards)) ? Number(summary.totalCards) : null;
  const summaryIdleCards = summary && Number.isFinite(Number(summary.idleCards)) ? Number(summary.idleCards) : null;
  const noWorkloadCards = summary && Number.isFinite(Number(summary.unattributedCards))
    ? Number(summary.unattributedCards) : null;

  // 未归因的**空转**卡：减法得来，不依赖 summary.unattributedCards（语义不同）
  const unattributedIdleCards = summaryIdleCards == null
    ? null
    : Math.max(0, summaryIdleCards - (base.dswIdle + base.dlcIdle));

  const equationGap = summaryIdleCards == null
    ? null
    : summaryIdleCards - (base.dswIdle + base.dlcIdle + (unattributedIdleCards ?? 0));

  return {
    totalCards,
    summaryIdleCards,
    attributedIdleCards: base.idleCards,
    sampledCards: base.sampledCards,
    dswIdle: base.dswIdle,
    dlcIdle: base.dlcIdle,
    unattributedIdleCards,
    noWorkloadCards,
    sampledRatio: base.ratio,
    equationGap,
    fullIdleRows: base.fullIdleRows,
  };
}
