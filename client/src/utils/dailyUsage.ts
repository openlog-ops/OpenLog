/**
 * 「每日使用趋势」的显示口径。
 *
 * ## 为什么单独一个文件
 *
 * 首版把 `samples === 0` 的日子也画成柱子（`height = Math.max(2, …)`）——
 * 于是「采集器还没跑的那几天」在页面上显示成「0 卡空转」。
 * 这是「**没有数据 ≠ 数据是 0**」这一类错误：归因页的「100% 假值」、
 * `unattributedCards` 当「未归因空转」都是同一个形状。
 *
 * 所以这里把「有采样 / 无采样」的分支抽出来，让组件与测试都走同一套判断。
 */
export interface DailyUsageItem {
  day: string;
  idleCards: number;
  avgUtilization: number | null;
  samples: number;
  seriesCount?: number;
}

/** 这一天到底有没有采到数据 */
export function hasSample(d: DailyUsageItem | null | undefined): boolean {
  return Number(d?.samples || 0) > 0;
}

/** 「最近有采样的一天」——从末尾往前找，全部无采样则 null */
export function latestSampledDay(items: DailyUsageItem[]): DailyUsageItem | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (hasSample(items[i])) return items[i];
  }
  return null;
}

/** 近 N 天里有多少天没有采样（用于文案「其中 N 天无采样」） */
export function missingSampleDays(items: DailyUsageItem[]): number {
  return items.filter((d) => !hasSample(d)).length;
}

/**
 * 把「每日两个数」变成折线分段 —— **无采样日断开，不连线**。
 *
 * 为什么不在画图时判断：与 `hasSample` 一样，判断放纯函数里，组件只消费结果。
 * 断线的语义：连着画会把「中间 6 天没有采集器」画成一条斜线，读者会以为数据是连续的。
 */
export interface TrendPoint {
  day: string;
  value: number;
  /** 在原数组里的下标（用于算 x 位置，保证断线处仍占一个位置） */
  index: number;
}

export function buildTrendSegments(
  items: DailyUsageItem[],
  pick: (d: DailyUsageItem) => number | null,
): TrendPoint[][] {
  const segs: TrendPoint[][] = [];
  let cur: TrendPoint[] = [];
  items.forEach((d, index) => {
    const v = hasSample(d) ? pick(d) : null;
    if (v == null || !Number.isFinite(v)) {
      if (cur.length) { segs.push(cur); cur = []; }
      return;
    }
    cur.push({ day: d.day, value: v, index });
  });
  if (cur.length) segs.push(cur);
  return segs;
}

/** y 轴最大值（向上取整到 5 的倍数，避免出现 3.7 这种刻度） */
export function niceMax(values: number[]): number {
  const m = Math.max(0, ...values.filter((v) => Number.isFinite(v)));
  if (m <= 0) return 1;
  const step = m > 50 ? 10 : 5;
  return Math.ceil(m / step) * step;
}
