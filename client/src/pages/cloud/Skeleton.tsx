/**
 * 骨架屏。
 *
 * 解决的是「首屏闪烁」：数据没到之前，页面先画一版默认值（0 卡、空表格），
 * 数据回来再替换 —— 用户看到的是内容闪一下、布局跳一次。
 *
 * 原则：**骨架的形状要接近最终内容**。
 * 如果骨架比真内容矮很多，数据到达时仍会跳；所以这里按各区块的实际结构
 * 摆同样数量的占位块（4 个指标卡、N 行表格）。
 */

/** 通用占位块 */
export function Bar({ className = '' }: { className?: string }) {
  return <div className={`animate-pulse rounded bg-dark-800/70 ${className}`} />;
}

/** 指标卡骨架：标题 + 大数字 + 小字 */
export function MetricCardSkeleton() {
  return (
    <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-2.5 py-1.5">
      <Bar className="h-2.5 w-16" />
      <Bar className="h-5 w-20 mt-1.5" />
      <Bar className="h-2 w-12 mt-1" />
    </div>
  );
}

/** 表格骨架：表头 + N 行 */
export function TableSkeleton({ rows = 4, cols = 3 }: { rows?: number; cols?: number }) {
  return (
    <div className="space-y-1.5">
      <div className="flex gap-3 pb-1.5 border-b border-dark-700/60">
        {Array.from({ length: cols }).map((_, i) => (
          <Bar key={i} className={`h-2.5 ${i === 0 ? 'flex-1' : 'w-16'}`} />
        ))}
      </div>
      {Array.from({ length: rows }).map((_, r) => (
        <div key={r} className="flex gap-3 items-center">
          <Bar className="h-3 flex-1" />
          {Array.from({ length: cols - 1 }).map((_, c) => (
            <Bar key={c} className="h-3 w-16" />
          ))}
        </div>
      ))}
    </div>
  );
}

/** 区块骨架：标题条 + 内容 */
export function SectionSkeleton({ titleWidth = 'w-24', children }: { titleWidth?: string; children?: React.ReactNode }) {
  return (
    <section className="glass rounded-xl p-5">
      <div className="flex items-center justify-between mb-3">
        <Bar className={`h-4 ${titleWidth}`} />
        <Bar className="h-6 w-20" />
      </div>
      {children ?? <TableSkeleton />}
    </section>
  );
}
