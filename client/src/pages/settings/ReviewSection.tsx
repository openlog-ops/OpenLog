import { useCallback, useEffect, useState } from 'react';
import { Check, Loader2, X } from 'lucide-react';
import { apiFetch, apiJson } from '../../api/client';

/**
 * 审批台（仅 root 可见）。
 *
 * 审批要回答三个问题，所以每一行都把它们摆出来：
 *   1. 谁、哪个组要的   → 申请人与组织
 *   2. 要多少、多久     → 卡数、CPU、内存、时长
 *   3. 为什么           → 任务描述与补充说明（没有这个就没法判断合理性）
 *
 * 刻意不显示「当前余量够不够」的自动结论：审批是人的决定，
 * 平台余量会随时变化，把它写成一个结论会让人误以为系统已经校验过。
 * 需要看余量时去「云服务 → 分配计划」，那里是按实际任务核算的。
 */

interface Row {
  id: string;
  userName: string;
  orgName: string;
  title: string;
  purpose: string;
  replicas: number;
  gpu: number;
  cpu: number;
  memory: number;
  hours: number | null;
  priority: boolean;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  reviewNote: string;
  createdAt: number | null;
  reviewedAt: number | null;
  totalCards: number;
}

interface Review {
  verdict: 'ok' | 'wait' | 'no' | 'unknown';
  reason: string;
  checks: Array<{ level: string; title: string; detail: string }>;
  admission: { ok: boolean; blockers: Array<{ field: string; reason: string }> };
  wait: string | null;
  model: string | null;
}

const VERDICT: Record<Review['verdict'], { label: string; cls: string }> = {
  ok: { label: '可以放行', cls: 'border-emerald-500/40 text-emerald-300' },
  wait: { label: '需要排队', cls: 'border-amber-500/40 text-amber-300' },
  no: { label: '不应放行', cls: 'border-red-500/40 text-red-300' },
  unknown: { label: '待核实', cls: 'border-dark-700 text-dark-400' },
};

const input = 'w-full rounded border border-dark-700 bg-dark-950 px-2 py-1.5 text-xs text-dark-100';
const button = 'rounded border border-dark-700 px-2.5 py-1 text-xs text-dark-300 hover:bg-dark-800 disabled:opacity-40';
const fmt = (sec: number | null) => (sec ? new Date(sec * 1000).toLocaleString() : '—');

export default function ReviewSection() {
  const [rows, setRows] = useState<Row[]>([]);
  const [filter, setFilter] = useState<'pending' | 'all'>('pending');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [reviews, setReviews] = useState<Record<string, Review>>({});
  const [reviewing, setReviewing] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await apiFetch<{ requests: Row[] }>(`/api/requests${filter === 'pending' ? '?status=pending' : ''}`);
      setRows(d.requests || []);
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally { setLoading(false); }
  }, [filter]);

  useEffect(() => { void load(); }, [load]);

  /**
   * 大模型辅助复核（第十节第 1 条）。
   *
   * 它回答三件事：卡数是否合理、当前资源够不够、该 ok / wait / no。
   * **只是建议** —— 派单明确要求「管理员在复核结论基础上确认 / 驳回 / 修改」，
   * 所以这里不自动批准，也不阻止管理员驳回。
   */
  const runReview = async (r: Row) => {
    setReviewing(r.id);
    setMsg(null);
    try {
      const d = await apiJson<Review>('/api/requests/review-advice', 'POST', {
        title: r.title, purpose: r.purpose,
        replicas: r.replicas, gpu: r.gpu, cpu: r.cpu, memory: r.memory,
        hours: r.hours, outputPath: (r as unknown as { outputPath?: string }).outputPath,
        explain: true,
      });
      setReviews({ ...reviews, [r.id]: d });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally { setReviewing(''); }
  };

  const review = async (id: string, status: 'approved' | 'rejected') => {
    setBusy(id);
    setMsg(null);
    try {
      await apiJson(`/api/requests/${id}/review`, 'POST', { status, note: notes[id] || '' });
      setMsg({ ok: true, text: status === 'approved' ? '已批准' : '已驳回' });
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally { setBusy(''); }
  };

  const pendingCount = rows.filter((r) => r.status === 'pending').length;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-dark-200">算力申请审批</h3>
          <p className="mt-0.5 text-[11px] text-dark-500">
            批准只表示「同意这个规格」，实际能不能跑要看当前资源；建单前请到「云服务 → 分配计划」核算。
          </p>
        </div>
        <div className="flex gap-1">
          <button type="button" className={button} disabled={filter === 'pending'} onClick={() => setFilter('pending')}>
            待审批{pendingCount ? `（${pendingCount}）` : ''}
          </button>
          <button type="button" className={button} disabled={filter === 'all'} onClick={() => setFilter('all')}>全部</button>
        </div>
      </div>

      {msg && (
        <p role="status" className={`text-xs ${msg.ok ? 'text-emerald-300' : 'text-amber-300'}`}>{msg.text}</p>
      )}

      {loading && (
        <p className="flex items-center gap-2 text-xs text-dark-500">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />读取中…
        </p>
      )}

      {!loading && rows.length === 0 && (
        <p className="text-xs text-dark-500">
          {filter === 'pending' ? '没有待审批的申请。' : '还没有任何申请。'}
        </p>
      )}

      <ul className="space-y-2">
        {rows.map((r) => (
          <li key={r.id} className="rounded-lg border border-dark-700/60 p-3 text-xs">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm text-dark-100">{r.title}</p>
                <p className="mt-0.5 text-dark-400">
                  {r.userName} · {r.orgName || '无组织'} · 提交 {fmt(r.createdAt)}
                </p>
              </div>
              <span className={`rounded border px-1.5 py-0.5 text-[10px] ${
                r.status === 'pending' ? 'border-amber-500/40 text-amber-300'
                  : r.status === 'approved' ? 'border-emerald-500/40 text-emerald-300'
                    : 'border-red-500/40 text-red-300'}`}>
                {r.status === 'pending' ? '待审批' : r.status === 'approved' ? '已批准' : '未通过'}
              </span>
            </div>

            <p className="mt-1.5 text-dark-300">
              <span className="text-dark-100">{r.replicas} × {r.gpu} 卡 = {r.totalCards} 卡</span>
              {' · '}{r.cpu} 核 / {r.memory} GiB
              {r.hours ? ` · 约 ${r.hours} 小时` : ' · 时长未填'}
              {r.priority ? ' · 申请优先通道' : ''}
            </p>

            {r.purpose && <p className="mt-1 whitespace-pre-wrap text-dark-400">{r.purpose}</p>}

            {/* 大模型复核结论：管理员据此确认 / 驳回 / 改规格 */}
            {reviews[r.id] && (
              <div className="mt-2 space-y-1.5 rounded border border-sky-500/30 bg-sky-500/5 p-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[10px] text-sky-300">大模型复核</span>
                  <span className={`rounded border px-1.5 py-0.5 text-[10px] ${VERDICT[reviews[r.id].verdict].cls}`}>
                    {VERDICT[reviews[r.id].verdict].label}
                  </span>
                </div>
                <p className="text-[11px] text-dark-300">{reviews[r.id].reason}</p>
                {reviews[r.id].checks.length > 0 && (
                  <ul className="space-y-0.5">
                    {reviews[r.id].checks.map((c, i) => (
                      <li key={i} className="text-[10px] text-dark-500">· {c.title}</li>
                    ))}
                  </ul>
                )}
                {reviews[r.id].wait && <p className="text-[10px] text-dark-500">{reviews[r.id].wait}</p>}
                {reviews[r.id].model && (
                  <p className="whitespace-pre-wrap border-t border-sky-500/20 pt-1 text-[10px] text-dark-400">
                    {reviews[r.id].model}
                  </p>
                )}
                <p className="text-[10px] text-dark-600">这是辅助结论，不是决定。批准与否仍由你判断。</p>
              </div>
            )}

            {r.status === 'pending' ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={reviewing === r.id || busy === r.id}
                  onClick={() => void runReview(r)}
                  className={`${button} border-sky-500/40 text-sky-300 hover:bg-sky-500/10`}
                >{reviewing === r.id ? '复核中…' : '大模型复核'}</button>
                <input
                  className={`${input} flex-1`}
                  aria-label={`审批意见：${r.title}`}
                  placeholder="审批意见（会显示给申请人）"
                  value={notes[r.id] || ''}
                  onChange={(e) => setNotes({ ...notes, [r.id]: e.target.value })}
                />
                <button
                  type="button"
                  disabled={busy === r.id}
                  onClick={() => void review(r.id, 'approved')}
                  className={`${button} border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10`}
                ><Check className="mr-1 inline h-3 w-3" />批准</button>
                <button
                  type="button"
                  disabled={busy === r.id}
                  onClick={() => void review(r.id, 'rejected')}
                  className={`${button} border-red-500/40 text-red-300 hover:bg-red-500/10`}
                ><X className="mr-1 inline h-3 w-3" />驳回</button>
              </div>
            ) : (
              r.reviewNote && <p className="mt-1.5 text-[11px] text-dark-500">审批意见：{r.reviewNote}</p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
