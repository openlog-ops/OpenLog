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
