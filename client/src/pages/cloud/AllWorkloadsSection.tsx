import { useState } from 'react';
/**
 * 全部工作负载列表（Running + 排队，与「空转卡」无关）。
 *
 * 为什么需要它：归因表只列有空转卡的 workload，正常跑的 DLC（空转卡=0）不在表里，
 * 用户就没有入口打开 JobDrawer（训练 MFU / 日志 / 事件）。这里给所有工作负载一个
 * 稳定的「详情」入口：DLC → JobDrawer，DSW → InstanceDrawer。
 */
export interface WorkloadRow {
  id: string;
  name: string;
  type: string;
  status: string;
  gpuCards: number;
  queuePosition?: number | null;
  user?: string;
  quotaId?: string;
}

export default function AllWorkloadsSection({
  rows, loading, error, onRefresh, onOpenJob, onOpenDsw,
}: {
  rows: WorkloadRow[] | null;
  loading: boolean;
  error: string;
  onRefresh: () => void;
  onOpenJob: (id: string) => void;
  onOpenDsw: (id: string) => void;
}) {
  const [manualId, setManualId] = useState('');

  return (
    <section data-testid="all-workloads" className="glass rounded-xl p-5">
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-dark-200">全部工作负载（{rows?.length ?? 0}）</h2>
          <span className="text-[10px] text-dark-600">不按空转卡过滤；DLC 点「详情」看事件/日志/训练 MFU</span>
        </div>
        <button
          onClick={onRefresh}
          disabled={loading}
          className="text-[11px] px-2.5 py-1 rounded border border-dark-700 text-dark-400 hover:text-dark-200 disabled:opacity-50"
        >{loading ? '读取中…' : '刷新'}</button>
      </div>
      {/* 已结束/不在当前清单里的作业也能按 ID 打开（例如 dlcm9 的训练 MFU 验证） */}
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <input
          data-testid="job-id-input"
          value={manualId}
          onChange={(e) => setManualId(e.target.value)}
          placeholder="按任务 ID 打开详情（含已结束的 DLC）"
          className="w-72 rounded border border-dark-700 bg-dark-800 px-2 py-1 text-[11px] font-mono text-dark-200 outline-none focus:border-sky-500/40"
        />
        <button
          type="button"
          data-testid="job-id-open"
          onClick={() => { const id = manualId.trim(); if (id) onOpenJob(id); }}
          className="text-[11px] px-2.5 py-1 rounded border border-dark-700 text-dark-400 hover:text-sky-300 hover:border-sky-500/40"
        >打开详情</button>
      </div>
      {error && <p role="alert" className="text-[11px] text-amber-300/80">读取失败：{error}</p>}
      {!error && loading && rows == null && <p className="text-[11px] text-dark-500">读取中…</p>}
      {!error && rows && rows.length === 0 && <p className="text-[11px] text-dark-500">当前配额没有工作负载。</p>}
      {rows && rows.length > 0 && (
        <div className="max-h-64 overflow-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-dark-500 border-b border-dark-700/60">
                <th className="text-left py-1.5 pr-3 font-normal">工作负载</th>
                <th className="text-left py-1.5 pr-3 font-normal">类型</th>
                <th className="text-left py-1.5 pr-3 font-normal">状态</th>
                <th className="text-right py-1.5 pr-3 font-normal">申请卡</th>
                <th className="text-left py-1.5 pr-3 font-normal">用户</th>
                <th className="text-right py-1.5 font-normal">操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((w) => (
                <tr key={w.id} data-testid={`all-workload-${w.id}`} className="border-b border-dark-800/60 last:border-0">
                  <td className="py-1.5 pr-3 text-dark-300 truncate max-w-[260px]" title={w.id}>{w.name || w.id}</td>
                  <td className="py-1.5 pr-3">
                    <span className={`px-1.5 py-0.5 rounded text-[10px] ${w.type === 'dlc' ? 'bg-purple-500/20 text-purple-300' : 'bg-sky-500/20 text-sky-300'}`}>
                      {(w.type || 'workload').toUpperCase()}
                    </span>
                  </td>
                  <td className="py-1.5 pr-3 text-dark-400">
                    {w.status || '—'}{w.queuePosition != null ? ` · 队列 #${w.queuePosition}` : ''}
                  </td>
                  <td className="py-1.5 pr-3 text-right font-mono text-dark-300">{w.gpuCards ?? 0}</td>
                  <td className="py-1.5 pr-3 text-dark-400 truncate max-w-[140px]" title={w.user || ''}>{w.user || '—'}</td>
                  <td className="py-1.5 text-right whitespace-nowrap">
                    <button
                      data-testid={`all-workload-detail-${w.id}`}
                      onClick={() => (w.type === 'dsw' ? onOpenDsw(w.id) : onOpenJob(w.id))}
                      title={w.type === 'dsw' ? '实例详情与操作' : '训练任务详情（事件/日志/训练 MFU，不含停止）'}
                      className="text-[10px] px-2 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-sky-300 hover:border-sky-500/40"
                    >详情</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
