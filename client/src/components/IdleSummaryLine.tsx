/**
 * 归因页顶部的「空转总览」。
 *
 * ## 它修的是什么
 *
 * 这一页曾同时出现四个「空转」数（24 summary / 16 各工作负载之和 / 23 截图 / 15），
 * 四个都对，但分母不同且页面没说明 —— 于是管理者看到的是「互相矛盾」。
 * 最刺眼的一句是「合计 15 张采样卡中 15 张空转（100.0%）」：
 * 因为合计只对 `idleCards > 0` 的**显示行**求和，分母天然全是空转卡。
 *
 * 所以这里**分三行**把口径写死：
 *   ① 等式：空转 N ＝ DSW 可立即停 A ＋ DLC 不可自动停 B ＋ 未归因 C
 *   ② 采样口径：M 张采样卡中 K 张空转（x%）
 *   ③ 全配额口径：全配额 T 张卡里 N 张空转
 *
 * `rows` 必须是 `byWorkload` 的**全量**（不要先过滤 idleCards > 0），
 * 否则分母又会退化成 100%。
 */
import { buildIdleOverview, type IdleRow } from '../utils/idleSummary';

interface Props {
  rows: IdleRow[];
  summary?: { totalCards?: number; idleCards?: number; unattributedCards?: number } | null;
}

export default function IdleSummaryLine({ rows, summary }: Props) {
  const o = buildIdleOverview(summary, rows);
  if (o.attributedIdleCards === 0 && (o.summaryIdleCards ?? 0) === 0) return null;

  const sampledPct = o.sampledRatio == null ? '—' : `${(o.sampledRatio * 100).toFixed(1)}%`;
  const totalPct = o.totalCards && o.summaryIdleCards != null
    ? `${((o.summaryIdleCards / o.totalCards) * 100).toFixed(1)}%`
    : '—';

  return (
    <div className="text-[11px] mb-1.5 space-y-0.5" data-testid="idle-overview">
      {o.summaryIdleCards != null && (
        <p className="text-amber-300/90" data-testid="idle-equation">
          空转 <span className="font-mono" data-testid="idle-total">{o.summaryIdleCards}</span> 张
          {' ＝ '}DSW 可立即停 <span className="font-mono" data-testid="idle-dsw">{o.dswIdle}</span>
          {' ＋ '}DLC 不可自动停 <span className="font-mono" data-testid="idle-dlc">{o.dlcIdle}</span>
          {' ＋ '}未归因{' '}
          <span className="font-mono" data-testid="idle-unattributed">{o.unattributedIdleCards ?? '—'}</span>
          {o.equationGap != null && o.equationGap !== 0 && (
            <span className="ml-1 text-red-300" title="数据本身不自洽：三块之和与全配额空转数不等">
              （等式差 {o.equationGap}，数据不自洽）
            </span>
          )}
        </p>
      )}
      <p className="text-dark-400">
        采样口径：<span className="font-mono" data-testid="idle-sampled">{o.sampledCards}</span> 张采样卡中{' '}
        <span className="font-mono" data-testid="idle-attributed">{o.attributedIdleCards}</span> 张空转（{sampledPct}）
        {o.totalCards != null && (
          <> {' · '}全配额 <span className="font-mono">{o.totalCards}</span> 张卡里{' '}
            <span className="font-mono">{o.summaryIdleCards ?? '—'}</span> 张空转（{totalPct}）</>
        )}
        {o.fullIdleRows > 0 && <> {' · '}其中 <span className="font-mono">{o.fullIdleRows}</span> 行全空转</>}
      </p>
      {o.noWorkloadCards != null && o.noWorkloadCards > 0 && (
        /**
         * 与上面的「未归因空转」是**两个不同的数**：
         *   未归因空转   = 全配额空转 − 已归因空转（24 − 16 = 8）
         *   未归因卡（本行）= 全配额卡 − 已归因卡（76 − 60 = 16）
         * 混在一起会让读者以为等式不成立。
         */
        <p className="text-dark-500" data-testid="idle-no-workload">
          另有 <span className="font-mono">{o.noWorkloadCards}</span> 张卡未归因到任何工作负载
          {o.totalCards != null && (<> （全配额 <span className="font-mono">{o.totalCards}</span>
            {' − '}已归因 <span className="font-mono">{o.totalCards - o.noWorkloadCards}</span>）</>)}
          ；这部分不在上面的等式里
        </p>
      )}
    </div>
  );
}
