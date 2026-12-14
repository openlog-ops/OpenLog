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
