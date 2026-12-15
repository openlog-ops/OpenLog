/**
 * 日报历史（C 批）：PAI 日报 / DSW 日报落库后的列表 + 点开看 markdown。
 *
 * 接口：`GET /api/cloud/aliyun/reports?kind=&limit=&offset=`、
 * `GET /api/cloud/aliyun/reports/:id`。
 *
 * 同日同 kind 只保留一条（后端 upsert），所以列表不会出现两份几乎相同的日报。
 */
import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../api/client';
import MarkdownBody from '../../components/MarkdownBody';

interface ReportItem {
  id: string;
  kind: string;
  day: string;
  title?: string;
  markdown: string;
  created_at?: number;
  updated_at?: number;
}
interface ListResp {
  ok: boolean;
  items?: ReportItem[];
  total?: number;
  error?: string;
}

const KIND_LABEL: Record<string, string> = { pai: 'PAI 日报', dsw: '开发机日报' };

export default function ReportHistory({ notCollected = false, pending = false }: { notCollected?: boolean; pending?: boolean } = {}) {
  const [kind, setKind] = useState<'' | 'pai' | 'dsw'>('');
  const [items, setItems] = useState<ReportItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const q = new URLSearchParams();
      if (kind) q.set('kind', kind);
      q.set('limit', '20');
      const r = await apiFetch<ListResp>(`/api/cloud/aliyun/reports?${q.toString()}`);
      if (r?.ok === false) { setError(r.error || '读取失败'); setItems([]); setTotal(0); return; }
      setItems(Array.isArray(r.items) ? r.items : []);
      setTotal(Number(r.total) || 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [kind]);

  useEffect(() => { if (!notCollected && !pending) void load(); }, [load, notCollected, pending]);

  if (notCollected) {
    return (
      <section className="glass rounded-xl p-5" data-testid="report-history">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-dark-200">日报历史</h2>
          </div>
        </div>
        <p className="text-[11px] text-dark-500" data-testid="report-history-uncollected">
          该配额尚未接入日报
        </p>
      </section>
    );
  }

  return (
    <section className="glass rounded-xl p-5" data-testid="report-history">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-dark-200">日报历史</h2>
          <span className="text-[10px] text-dark-500">每日 9:00 与手动生成都会落库（同日覆盖）</span>
        </div>
        <div className="flex items-center gap-1.5">
          {([
            { k: '' as const, label: '全部' },
            { k: 'pai' as const, label: 'PAI 日报' },
            { k: 'dsw' as const, label: '开发机日报' },
          ]).map(({ k, label }) => (
            <button
              key={k || 'all'}
              onClick={() => setKind(k)}
              className={`text-[10px] px-2 py-0.5 rounded border ${
                kind === k
                  ? 'border-sky-500/60 text-sky-300 bg-sky-500/10'
                  : 'border-dark-700 text-dark-400 hover:text-dark-200'
              }`}
            >{label}</button>
          ))}
          <button
            onClick={() => void load()}
            disabled={loading}
            className="text-[11px] px-2 py-1 rounded border border-dark-700 text-dark-400 hover:text-dark-200 disabled:opacity-50"
          >{loading ? '读取中…' : '刷新'}</button>
        </div>
      </div>

      {error && <p className="text-[11px] text-amber-300/80">{error}</p>}
      {!error && !loading && items.length === 0 && (
        <p className="text-[11px] text-dark-500" data-testid="report-history-empty">
          还没有日报记录 —— 每天 9:00 定时或点「生成日报」后会出现在这里
        </p>
      )}

      {items.length > 0 && (
        <div className="space-y-1.5" data-testid="report-history-list">
          <p className="text-[10px] text-dark-600">共 {total} 条</p>
          {items.map((r) => {
            const open = openId === r.id;
            return (
              <div key={r.id} className="rounded border border-dark-700/60">
                <button
                  onClick={() => setOpenId(open ? null : r.id)}
                  className="w-full flex items-center gap-2 px-3 py-1.5 text-left hover:bg-dark-800/60"
                  data-testid="report-history-item"
                >
                  <span className="px-1.5 py-0.5 rounded text-[10px] bg-dark-700 text-dark-300">
                    {KIND_LABEL[r.kind] || r.kind}
                  </span>
                  <span className="text-[11px] font-mono text-dark-200">{r.day}</span>
                  <span className="text-[11px] text-dark-400 truncate flex-1">{r.title || ''}</span>
                  <span className="text-[10px] text-dark-600">{open ? '收起' : '展开'}</span>
                </button>
                {open && (
                  <div className="border-t border-dark-700/60 px-3 py-2 max-h-96 overflow-y-auto"
                       data-testid="report-history-body">
                    <MarkdownBody text={r.markdown || ''} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
