/**
 * 「按工作负载」表格上方的合计行。
 *
 * 为什么单独成组件：管理员在这张表上做的判断是「要不要关实例」，
 * 而原来的表头只写「空转 / 均值」，六行数字要自己相加才知道一共浪费几张卡。
 * 这一行就是那个「合计数」，所以它必须能被单测固定住（合计 = 各行之和）。
 *
 * 抽成独立组件而不是留在页面里：页面整页渲染需要 mock 全部接口，
 * 而这一行的正确性只取决于入参，独立出来才能真正做 DOM 断言。
 */
import { summarizeIdle, type IdleRow } from '../utils/idleSummary';

export default function IdleSummaryLine({ rows }: { rows: IdleRow[] }) {
  const s = summarizeIdle(rows);
  if (s.idleCards === 0) return null;
  const pct = s.ratio == null ? '—' : `${(s.ratio * 100).toFixed(1)}%`;
  return (
    <p className="text-[11px] text-amber-300/90 mb-1.5" data-testid="idle-summary">
      合计：{s.sampledCards} 张采样卡中
      {' '}<span className="font-mono" data-testid="idle-total">{s.idleCards}</span> 张空转（{pct}）
      {' · '}DSW 可停 <span className="font-mono" data-testid="idle-dsw">{s.dswIdle}</span> 张
      {' · '}DLC <span className="font-mono" data-testid="idle-dlc">{s.dlcIdle}</span> 张不可自动停（停了丢训练进度）
      {s.fullIdleRows > 0 && (
        <> {' · '}其中 <span className="font-mono" data-testid="idle-full">{s.fullIdleRows}</span> 行全空转</>
      )}
    </p>
  );
}
