import { useEffect, useState } from 'react';
import { fetchPriorityRules, type PriorityRules } from '../../utils/priority';

/**
 * 云服务页「档位与分区」表：数据全部来自后端能力接口（不写死数字/文案）。
 */
export default function PriorityRulesCard({ quotaId }: { quotaId?: string } = {}) {
  const [rules, setRules] = useState<PriorityRules | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setErr(null);
    setRules(null);
    fetchPriorityRules(quotaId)
      .then((r) => { if (alive) setRules(r); })
      .catch((e: unknown) => { if (alive) setErr(e instanceof Error ? e.message : String(e)); });
    return () => { alive = false; };
  }, [quotaId]);

  return (
    <section data-testid="priority-rules-card" className="glass rounded-xl p-5 min-h-[120px]">
      <h2 className="text-sm font-semibold text-dark-200">档位与分区</h2>
      {err ? (
        <p role="alert" className="mt-1 text-xs text-amber-300">档位规则加载失败：{err}</p>
      ) : !rules ? (
        <p className="mt-1 text-xs text-dark-500">读取中…</p>
      ) : !rules.applicable ? (
        <p className="mt-1 text-xs text-dark-400" data-testid="priority-rules-not-applicable">
          {rules.message || '优先级：不适用（仅 GP7V 配额支持 P0/P1/P2 分级）'}
        </p>
      ) : (
        <>
          <p className="mt-1 text-[11px] text-dark-500">
            档位是 GP7V 的申请准入等级（不是 PAI 调度优先级）；不抢占、不插队；全部需人工审批。
          </p>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-dark-700/60 text-dark-500">
                  <th className="py-1.5 pr-3 text-left font-normal">档位</th>
                  <th className="py-1.5 pr-3 text-left font-normal">进入的池</th>
                  <th className="py-1.5 pr-3 text-right font-normal">单次上限</th>
                  <th className="py-1.5 pr-3 text-right font-normal">预留/自有池上限</th>
                  <th className="py-1.5 text-left font-normal">说明</th>
                </tr>
              </thead>
              <tbody>
                {rules.levels.map((l) => (
                  <tr key={l.key} data-testid={`priority-rules-row-${l.key}`} className="border-b border-dark-800/60 last:border-0">
                    <td className="py-1.5 pr-3 font-medium text-dark-200">{l.label}</td>
                    <td className="py-1.5 pr-3 text-dark-300">{l.zone === 'p0' ? 'P0 预留 + 常规池余量' : '常规池'}</td>
                    <td className="py-1.5 pr-3 text-right font-mono text-dark-300">{l.singleCap} 卡</td>
                    <td className="py-1.5 pr-3 text-right font-mono text-dark-300">{l.zone === 'p0' ? `预留池 ${l.poolCap} 卡（单次最高 ${l.singleCap} 卡，可借常规池余量）` : `${l.poolCap} 卡`}</td>
                    <td className="py-1.5 text-dark-400">{l.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rules.zone && (
            <p className="mt-2 text-[11px] text-dark-500" data-testid="priority-rules-zone">
              配额 {rules.zone.quotaTotal} 卡 = DSW {rules.zone.dswCards} + P0 预留 {rules.zone.p0Cards} + 常规 {rules.zone.normalPoolCards}；
              P0 先用 {rules.zone.p0Cards} 卡预留，超出部分占用常规池余量（单次最高 {rules.singleCap?.P0 ?? '—'} 卡）；P1/P2 仅用常规池（{rules.singleCap?.P1 ?? rules.zone.normalPoolCards} 卡），不借用 P0 预留。
            </p>
          )}
          <p className="mt-1 text-[11px] text-dark-600">P2 为历史低优先级标签，与 P1 同池（常规池），新申请不展示。</p>
          <p className="mt-1 text-[10px] text-dark-600" data-testid="priority-rules-version">
            规则版本 {rules.policyVersion}{rules.quotaId ? ` · 配额 ${rules.quotaId}（${rules.gpuType || 'GP7V'}）` : ''}
          </p>
        </>
      )}
    </section>
  );
}
