import { useCallback, useEffect, useState } from 'react';
import { Check, ClipboardList, Loader2, Send, X } from 'lucide-react';
import { apiFetch, apiJson } from '../api/client';
import { clearUnseen, refreshUnseen } from '../hooks/useUnseenResults';
import PriorityBadge from '../components/PriorityBadge';
import { fetchPriorityRules, type PriorityRules } from '../utils/priority';

/**
 * 算力申请端。
 *
 * 定位：**申请人是算法组的同学，不是平台管理员**。
 * 所以这一页刻意只做三件事：说清要什么、提交、看自己的进度。
 * 审批、配额、节点这些平台侧的概念一概不出现 —— 申请人不需要懂 PAI 才配申请算力。
 *
 * 资格判定在服务端（组织是否放开申请），页面只负责把「为什么不能申请」讲清楚。
 */

interface Eligibility {
  eligible: boolean;
  reason: string;
  org: { id: string; name: string } | null;
}

interface Row {
  id: string;
  title: string;
  purpose: string;
  replicas: number;
  gpu: number;
  cpu: number;
  memory: number;
  hours: number | null;
  priority: boolean;
  priorityLevel?: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'withdrawn';
  reviewNote: string;
  createdAt: number | null;
  reviewedAt: number | null;
  totalCards: number;
  unseen?: boolean;
  userName?: string;
  orgName?: string;
}

/**
 * 受控挂载的展示形态。
 *
 * 只有 id（受控 ID）/ 名 / 类型 / 容器内挂载点 / 是否可写 / 配置版本。
 * 刻意不含 uri、连接参数、凭据引用 —— 这些留在服务端。
 */
interface Mount {
  id: string;
  name: string;
  kind: 'nas' | 'oss' | string;
  containerPath: string;
  writable: boolean;
  configVersion: number;
}

interface Check { level: 'block' | 'warn' | 'info'; title: string; detail: string }
interface Preset { id: string; label: string; replicas: number; gpu: number; cpu: number; memory: number }
interface Admission {
  ok: boolean;
  blockers: Array<{ field: string; reason: string }>;
  normalized: { outputPath: string; runningMinutes: number | null };
}
interface Advice {
  echo?: Record<string, unknown>;
  admission?: Admission;
  checks: Check[];
  nearest: Preset;
  alternatives: Preset[];
  presets: Preset[];
  advice: string | null;
}

const LEVEL: Record<Check['level'], { dot: string; text: string }> = {
  block: { dot: 'text-red-400', text: 'text-red-300' },
  warn: { dot: 'text-amber-400', text: 'text-amber-300' },
  info: { dot: 'text-dark-500', text: 'text-dark-400' },
};

const STATUS: Record<Row['status'], { label: string; cls: string }> = {
  pending: { label: '待审批', cls: 'border-amber-500/40 text-amber-300' },
  approved: { label: '已批准', cls: 'border-emerald-500/40 text-emerald-300' },
  rejected: { label: '未通过', cls: 'border-red-500/40 text-red-300' },
  /**
   * 已过期：审批通过后 24 小时内没有创建任务。
   * 用灰色而不是红色 —— 这不是「被驳回」，是「时效过了」，
   * 申请人要做的就是重新提交，没有别的含义。
   */
  expired: { label: '已过期', cls: 'border-dark-600 text-dark-400' },
  /** 已撤回（软删保留行）：中性色，不是失败也不是通过 */
  withdrawn: { label: '已撤回', cls: 'border-dark-600 text-dark-400' },
};

const input = 'w-full rounded-lg border border-dark-700 bg-dark-950 px-3 py-2 text-sm text-dark-100 outline-none focus:border-emerald-500/60';
const label = 'block text-xs text-dark-400';
const btn = 'rounded-lg border border-dark-700 px-3 py-2 text-xs text-dark-300 hover:bg-dark-800 disabled:opacity-40';

const fmt = (sec: number | null) => (sec ? new Date(sec * 1000).toLocaleString() : '—');

export default function ApplyPage() {
  const [elig, setElig] = useState<Eligibility | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  /** 资格 / 申请列表加载失败（独立于 msg：加载错误不显示「表单内容已保留」） */
  const [loadError, setLoadError] = useState<string | null>(null);
  /** 挂载清单加载失败（表单仍可用） */
  const [mountsError, setMountsError] = useState<string | null>(null);
  /** 正在撤回的申请 id（按行禁用 + 进度文案） */
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null);
  /** 应用内撤回确认弹层（不用浏览器原生确认框） */
  const [confirmWithdrawId, setConfirmWithdrawId] = useState<string | null>(null);
  /** 档位规则（能力接口）与当前选择：P0 紧急 / P1 常规（P2 不出现在新申请） */
  const [rules, setRules] = useState<PriorityRules | null>(null);
  const [rulesError, setRulesError] = useState<string | null>(null);
  const [priorityLevel, setPriorityLevel] = useState<'P0' | 'P1'>('P1');
  const [p0ConfirmOpen, setP0ConfirmOpen] = useState(false);
  const [form, setForm] = useState({
    title: '', purpose: '', replicas: '1', gpu: '8', cpu: '64', memory: '512', hours: '',
    // P1-2：DLC 训练必须声明输出路径，否则产物随容器销毁
    outputPath: '',
    /* v3：决定「跑什么」的四项 —— 镜像或模板（二选一）、启动命令、挂载、输入子路径 */
    image: '',
    templateId: '',
    command: '',
    inputPath: '',
    mountIds: [] as string[],
  });
  /**
   * 受控挂载清单（服务端只下发业务展示字段）。
   * 选的是「受控 ID」，连接参数与凭据永远不出服务端。
   */
  const [mounts, setMounts] = useState<Mount[]>([]);
  const [advice, setAdvice] = useState<Advice | null>(null);
  const [advising, setAdvising] = useState(false);
  const [explaining, setExplaining] = useState(false);
  /** 上一次实际发出的 payload（排查「填了却说没填」这类问题时是唯一可信证据） */
  const [lastPayload, setLastPayload] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [e, r] = await Promise.all([
        apiFetch<Eligibility>('/api/requests/eligibility'),
        apiFetch<{ requests: Row[] }>('/api/requests'),
      ]);
      setElig(e);
      setRows(r.requests || []);
    } catch (err) {
      // 加载失败是独立错误态：不把「资格未知 / 列表未知」渲染成空态或不可申请
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      // 加载完后同步侧栏角标（提交新单/审批状态变化都会走到这里）
      void refreshUnseen(true);
    }
  }, []);

  /**
   * 挂载清单单独一个请求：属于「可选资源目录」，拉失败不让整页报错。
   * 但要与「当前没有可用挂载」区分（挂载区显示失败 + 重试，表单仍可用）。
   */
  const loadMounts = useCallback(async () => {
    setMountsError(null);
    try {
      const m = await apiFetch<{ mounts: Mount[] }>('/api/mounts');
      setMounts(m.mounts || []);
    } catch (err) {
      setMountsError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const loadRules = useCallback(async () => {
    setRulesError(null);
    try {
      setRules(await fetchPriorityRules());
    } catch (err) {
      setRulesError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => { void load(); void loadMounts(); void loadRules(); }, [load, loadMounts, loadRules]);

  /** 规则检查：不调模型，立即返回 */
  const runCheck = async (explain = false) => {
    const payload = {
      title: form.title, purpose: form.purpose,
      replicas: Number(form.replicas), gpu: Number(form.gpu),
      cpu: Number(form.cpu), memory: Number(form.memory),
      hours: form.hours ? Number(form.hours) : null,
      outputPath: form.outputPath,
        // v3：镜像或训练模板、启动命令、授权挂载、输入子路径一并提交
        image: form.image.trim() || undefined,
        templateId: form.templateId.trim() || undefined,
        command: form.command.trim() || undefined,
        inputPath: form.inputPath.trim() || undefined,
        mountIds: form.mountIds,
      priorityLevel,
      explain,
    };
    setLastPayload(JSON.stringify(payload));
    explain ? setExplaining(true) : setAdvising(true);
    try {
      const r = await apiJson<Advice>('/api/requests/advise', 'POST', payload);
      setAdvice(r);
    } catch (err) {
      // 模型失败时接口仍会带回规则结论；真的整段失败才提示
      const msgText = err instanceof Error ? err.message : String(err);
      setMsg({ ok: false, text: `检查未完成：${msgText}` });
    } finally { setAdvising(false); setExplaining(false); }
  };

  const doSubmit = async () => {
    setBusy(true); setMsg(null);
    try {
      await apiJson('/api/requests', 'POST', {
        title: form.title, purpose: form.purpose,
        replicas: Number(form.replicas), gpu: Number(form.gpu),
        cpu: Number(form.cpu), memory: Number(form.memory),
        hours: form.hours ? Number(form.hours) : null,
        outputPath: form.outputPath,
        // v3：镜像或训练模板、启动命令、授权挂载、输入子路径一并提交
        image: form.image.trim() || undefined,
        templateId: form.templateId.trim() || undefined,
        command: form.command.trim() || undefined,
        inputPath: form.inputPath.trim() || undefined,
        mountIds: form.mountIds,
        priorityLevel,
      });
      setForm({ ...form, title: '', purpose: '', hours: '' });
      setMsg({ ok: true, text: '申请已提交，等待平台审批。批准后会通知你。' });
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally { setBusy(false); }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (overLimit) {
      setMsg({ ok: false, text: `本次合计 ${totalCards} 卡超过所选档位单次上限 ${selectedCap} 卡，请调整卡数或改选档位。` });
      return;
    }
    if (priorityLevel === 'P0' && rules?.applicable) {
      setP0ConfirmOpen(true);
      return;
    }
    await doSubmit();
  };

  const withdraw = async (id: string) => {
    setWithdrawingId(id);
    setMsg(null);
    try {
      await apiJson(`/api/requests/${id}`, 'DELETE');
      setMsg({ ok: true, text: '申请已撤回' });
      await load();
    } catch (err) {
      // 失败保留该行，提示原始错误
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setWithdrawingId(null);
      setConfirmWithdrawId(null);
    }
  };

  const totalCards = Number(form.replicas) * Number(form.gpu) || 0;
  /** 所选档位定义（来自能力接口；非 GP7V 时无 levels） */
  const selectedLevelDef = rules?.levels?.find((l) => l.key === priorityLevel) || null;
  const selectedCap = selectedLevelDef?.singleCap ?? null;
  const overLimit = Boolean(rules?.applicable && selectedLevelDef && selectedCap != null && totalCards > selectedCap);
  const pending = rows.filter((r) => r.status === 'pending');
  /** 表单是否有用户填写的内容（用于「表单内容已保留」提示，避免空表也提示） */
  const formHasContent = Boolean(
    form.title || form.purpose || form.hours || form.outputPath || form.image || form.templateId
    || form.command || form.inputPath || form.mountIds.length,
  );

  /**
   * 有结果但还没看过的申请。
   *
   * 审批结果必须让申请人知道 —— 否则他只能靠反复刷新页面去猜。
   * 这是提示，不是拦截：看见了、点掉了就不再打扰，但记录仍留在列表里。
   */
  const unseenRows = rows.filter((r) => r.unseen);
  const dismissUnseen = async () => {
    const ids = unseenRows.map((r) => r.id);
    if (!ids.length) return;
    // 先本地清掉，避免等待网络时提示还在闪
    setRows((prev) => prev.map((r) => (ids.includes(r.id) ? { ...r, unseen: false } : r)));
    // 侧栏红点同步归零，不必等下一次轮询
    clearUnseen();
    try { await apiJson('/api/requests/seen', 'POST', { ids }); } catch { /* 下次刷新还会提示，不算错 */ }
  };

  if (loading) {
    // 骨架而不是一行「读取中」：申请页首屏要等资格检查 + 列表两个接口，
    // 骨架能让布局先稳住，不会先闪一下空页再跳出内容
    return (
      <div className="space-y-4">
        <div className="h-8 w-40 animate-pulse rounded bg-dark-800/50" />
        <div className="h-32 animate-pulse rounded-xl bg-dark-800/40" />
        <div className="h-48 animate-pulse rounded-xl bg-dark-800/40" />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <header>
        <h1 className="flex items-center gap-2 text-2xl font-bold text-dark-100">
          <ClipboardList className="h-6 w-6 text-accent-500" />申请算力
        </h1>
        <p className="mt-1 text-dark-400">说明要做什么、需要多少卡，平台审批后为你开资源。</p>
      </header>

      {loadError ? (
        <section role="alert" data-testid="apply-load-error" className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          申请信息加载失败：{loadError}
          <button type="button" onClick={() => void load()} className="ml-2 underline hover:text-amber-100">重新加载</button>
        </section>
      ) : (
      <>
      {msg && (
        <p role="status" className={`rounded-lg border px-3 py-2 text-xs ${msg.ok ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300' : 'border-amber-500/40 bg-amber-500/10 text-amber-300'}`}>
          {msg.text}
          {/* 失败时告诉人「表单内容还在」—— 否则会以为要重新填一遍 */}
          {!msg.ok && elig?.eligible && formHasContent && <span className="ml-1 text-dark-400">（表单内容已保留，修改后可再次提交）</span>}
        </p>
      )}

      {/* 审批结果提示：申请人最关心「我的申请批了没」 */}
      {unseenRows.length > 0 && (
        <section role="status" className="glass rounded-xl border border-sky-500/40 p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-sky-300">
                {unseenRows.length} 条申请有结果了
              </h2>
              <ul className="mt-1.5 space-y-1">
                {unseenRows.map((r) => (
                  <li key={r.id} className="text-xs">
                    <span className="text-dark-200">{r.title}</span>
                    <span className={r.status === 'approved' ? 'ml-2 text-emerald-300' : r.status === 'rejected' ? 'ml-2 text-red-300' : 'ml-2 text-dark-400'}>
                      {STATUS[r.status].label}
                    </span>
                    <span className="ml-2 text-dark-500">
                      {r.replicas} × {r.gpu} 卡{r.reviewNote ? ` · ${r.reviewNote}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
            <button type="button" onClick={() => void dismissUnseen()} className={btn}>知道了</button>
          </div>
        </section>
      )}

      {/* 资格不足：说清原因与下一步，而不是给一个填了也提交不了的表单 */}
      {elig && !elig.eligible && (
        <section className="glass rounded-xl p-5">
          <h2 className="text-sm font-semibold text-dark-200">当前不能申请</h2>
          <p className="mt-2 text-sm text-dark-400">{elig.reason}</p>
          <p className="mt-2 text-xs text-dark-500">
            算力申请按团队开放：只有被放开申请的组织成员可以提交。请联系 root 处理。
          </p>
        </section>
      )}

      {elig?.eligible && (
        <form onSubmit={submit} className="glass space-y-4 rounded-xl p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-dark-200">新建申请</h2>
            <span className="text-xs text-dark-500">
              {elig.org ? `以「${elig.org.name}」身份提交` : '超级管理员提交'}
            </span>
          </div>

          <label className={label}>你要做什么？
            <input required className={input} value={form.title} placeholder="例如：27B 多模态 LoRA 微调"
              onChange={(e) => setForm({ ...form, title: e.target.value })} />
          </label>

          <label className={label}>补充说明（用什么数据、跑多久、有无时间要求）
            <textarea className={input} rows={3} maxLength={500} value={form.purpose}
              placeholder="例如：8k 序列、约 200 万样本，希望本周内跑完第一轮"
              onChange={(e) => setForm({ ...form, purpose: e.target.value })} />
          </label>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <label className={label}>Worker 数
              <input required type="number" min={1} max={8} className={input} value={form.replicas}
                onChange={(e) => setForm({ ...form, replicas: e.target.value })} />
            </label>
            <label className={label}>每 Worker 卡数
              <input required type="number" min={0} max={16} className={input} value={form.gpu}
                onChange={(e) => setForm({ ...form, gpu: e.target.value })} />
            </label>
            <label className={label}>每 Worker CPU 核
              <input required type="number" min={1} max={1024} className={input} value={form.cpu}
                onChange={(e) => setForm({ ...form, cpu: e.target.value })} />
            </label>
            <label className={label}>每 Worker 内存 GiB
              <input required type="number" min={1} max={4096} className={input} value={form.memory}
                onChange={(e) => setForm({ ...form, memory: e.target.value })} />
            </label>
            <label className={label}>预计时长（小时）
              <input type="number" min={1} max={240} className={input} value={form.hours} placeholder="不填则未知"
                onChange={(e) => setForm({ ...form, hours: e.target.value })} />
            </label>
          </div>

          {/*
            P1-2：输出路径是硬门禁。
            DLC 容器的 /root、/tmp 是本地盘，任务结束即销毁 —— 把 checkpoint
            写到那里等于训练白跑。这里把要求直接写在输入框下面，而不是等提交被拒。
          */}
          <label className={label}>输出路径（checkpoint / 产物目录）
            <input className={input} value={form.outputPath} placeholder="/mnt/data/你的名字/任务名"
              onChange={(e) => setForm({ ...form, outputPath: e.target.value })} />
            <span className="mt-1 block text-[11px] text-dark-500">
              必须以 <code className="text-dark-300">/mnt/data</code> 或 <code className="text-dark-300">/mnt/nas</code> 开头。
              容器本地盘 <code className="text-dark-300">/root</code>、<code className="text-dark-300">/tmp</code> 任务结束即销毁，产物会全部丢失。
            </span>
          </label>
          {/*
            v3：镜像/模板、启动命令、授权挂载、输入子路径。
            这几项决定「到底跑什么」，所以是必填 —— 缺了后端会在调 PAI 之前拒绝，
            不再用默认镜像和 sleep 命令兜底。
          */}
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={label}>镜像
              <input className={input} value={form.image} placeholder="registry/xxx:tag"
                onChange={(e) => setForm({ ...form, image: e.target.value })} />
              <span className="mt-1 block text-[11px] text-dark-500">
                与「训练模板」二选一。填了镜像就不必填模板。
              </span>
            </label>
            <label className={label}>训练模板 ID
              <input className={input} value={form.templateId} placeholder="受控清单里的模板 ID"
                onChange={(e) => setForm({ ...form, templateId: e.target.value })} />
              <span className="mt-1 block text-[11px] text-dark-500">
                模板由服务端解析成镜像+命令，适合固定流程。
              </span>
            </label>
          </div>

          <label className={label}>启动命令
            <input className={input} value={form.command} placeholder="python train.py --epochs 3"
              onChange={(e) => setForm({ ...form, command: e.target.value })} />
            <span className="mt-1 block text-[11px] text-dark-500">
              最终执行的命令。审批人可以看到并修改它，批准后按批准的那份执行。
            </span>
          </label>

          <div>
            <span className={label}>授权挂载（可多选）</span>
            {mountsError ? (
                <p role="alert" data-testid="apply-mounts-error" className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                  挂载清单加载失败：{mountsError}
                  <button type="button" onClick={() => void loadMounts()} className="ml-2 underline hover:text-amber-100">重试</button>
                </p>
              ) : mounts.length === 0 ? (
              <p className="rounded-lg border border-dark-700/60 px-3 py-2 text-[11px] text-dark-500">
                当前没有可用的挂载。需要管理员先配置 NAS 或 OSS 挂载，之后这里才会出现可选项。
              </p>
            ) : (
              <div className="space-y-1.5 rounded-lg border border-dark-700/60 p-2">
                {mounts.map((mo) => {
                  const picked = form.mountIds.includes(mo.id);
                  return (
                    <label key={mo.id} className="flex items-start gap-2 rounded px-1 py-1 text-sm hover:bg-dark-800/40">
                      <input type="checkbox" checked={picked} className="mt-1"
                        onChange={(e) => setForm({
                          ...form,
                          mountIds: e.target.checked
                            ? [...form.mountIds, mo.id]
                            : form.mountIds.filter((x) => x !== mo.id),
                        })} />
                      <span>
                        <span className="text-dark-200">{mo.name}</span>
                        <span className="ml-2 text-[11px] text-dark-500">
                          {mo.kind} · 挂载点 {mo.containerPath}
                          {mo.writable ? ' · 可写' : ' · 只读'}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
            <span className="mt-1 block text-[11px] text-dark-500">
              输出路径必须落在所选挂载的挂载点之下，且该挂载可写 —— 否则提交会被拒。
            </span>
          </div>

          <label className={label}>输入子路径（可选）
            <input className={input} value={form.inputPath} placeholder="datasets/coco"
              onChange={(e) => setForm({ ...form, inputPath: e.target.value })} />
            <span className="mt-1 block text-[11px] text-dark-500">
              挂载内的相对路径，会作为数据子路径传给 PAI。
            </span>
          </label>


          {/* 算力档位：规则来自 /api/requests/priority-rules（不写死 16/72/96/8） */}
          {rulesError ? (
            <p role="alert" data-testid="priority-rules-error" className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
              档位规则加载失败：{rulesError}
              <button type="button" onClick={() => void loadRules()} className="ml-2 underline">重试</button>
            </p>
          ) : rules && !rules.applicable ? (
            <p data-testid="priority-not-applicable" className="rounded-lg border border-dark-700/60 px-3 py-2 text-[11px] text-dark-400">
              优先级：不适用（仅 GP7V 配额支持 P0/P1/P2 分级）
            </p>
          ) : rules && rules.applicable ? (
            <div data-testid="priority-selector">
              <p className="mb-1 text-xs text-dark-400">算力档位（必选）</p>
              <div className="grid gap-2 sm:grid-cols-2">
                {rules.levels.map((l) => (
                  <label key={l.key} className={`cursor-pointer rounded-lg border p-2 text-xs ${priorityLevel === l.key ? 'border-accent-500/60 bg-accent-500/10' : 'border-dark-700/60 hover:bg-dark-800/40'}`}>
                    <input type="radio" name="priorityLevel" value={l.key} checked={priorityLevel === l.key}
                      data-testid={`priority-option-${l.key}`}
                      onChange={() => setPriorityLevel(l.key === 'P0' ? 'P0' : 'P1')} className="mr-1.5" />
                    <span className="font-medium text-dark-200">{l.title}</span>
                    <span className="mt-1 block text-[11px] leading-relaxed text-dark-500">{l.description}</span>
                  </label>
                ))}
              </div>
              {rules.notes?.length ? <p className="mt-1 text-[11px] text-dark-500">{rules.notes.join('；')}</p> : null}
              <p className="text-[11px] text-dark-500" data-testid="priority-quota">
                当前档位规则适用配额：{rules.quotaId || '默认'}（{rules.gpuType || 'GP7V 兼容'}）
              </p>
            </div>
          ) : null}
          <p className="text-xs text-dark-500">
            合计 <span className="text-dark-200">{totalCards}</span> 卡
            （{form.replicas} × {form.gpu}）
            {rules?.applicable && selectedCap != null ? (
              <span data-testid="priority-cap"> · 当前档位上限 {selectedCap} 卡</span>
            ) : null}
          </p>
          {overLimit && (
            <p role="alert" data-testid="priority-over-limit" className="text-xs text-red-300">
              本次合计 {totalCards} 卡超过所选档位（{selectedLevelDef?.label}）单次上限 {selectedCap} 卡，请调整卡数或改选档位。
            </p>
          )}

          {/*
            提交前自查。刻意不阻止提交：规则能抓离谱组合，但抓不出「27B 全参 8 卡会 OOM」，
            所以这里是提醒而不是门禁 —— 拦人会让申请人绕过它直接找 root 口头要卡。
          */}
          <div className="rounded-lg border border-dark-700/60 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={() => void runCheck(false)} disabled={advising || explaining}
                className={btn}>{advising ? '检查中…' : '帮我看看这个规格'}</button>
              {advice && (
                <button type="button" onClick={() => void runCheck(true)} disabled={advising || explaining}
                  className={btn}>{explaining ? '模型分析中…' : 'AI 再给点建议'}</button>
              )}
              {advice && <span className="text-[11px] text-dark-500">这是同行建议，不是审批结论</span>}
            </div>

            {advice && (
              <div className="mt-3 space-y-2">
                <p className="font-mono text-[10px] text-dark-600" aria-label="本次检查的输入">输入：{lastPayload}</p>
                {advice.checks.length === 0 && (
                  <p className="text-xs text-emerald-300">没有发现明显问题。提交后由 root 按当前资源情况审批。</p>
                )}
                {/* data-* 两个属性：出问题时能直接从 DOM 读出「渲染用的是哪份数据」，
                    不必再靠猜 —— 这次排查就是卡在「请求对、显示错」上。 */}
                {/* 硬门禁：路径/时长不合法就无法提交，放在最上面 */}
                {advice.admission && !advice.admission.ok && (
                  <ul className="space-y-1.5">
                    {advice.admission.blockers.map((b, i) => (
                      <li key={`adm-${i}`} className="text-xs">
                        <span className="font-medium text-red-300">
                          ✕ {b.field === 'outputPath' ? '输出路径不合法' : '运行时长超限'}
                        </span>
                        <span className="block pl-3 text-[11px] text-dark-500">{b.reason}</span>
                      </li>
                    ))}
                  </ul>
                )}
                <ul className="space-y-1.5" data-check-count={advice.checks.length}
                  data-check-levels={advice.checks.map((c) => c.level).join(',')}
                  data-nearest={advice.nearest?.id} data-payload={lastPayload} data-echo={JSON.stringify(advice.echo || {})}>
                  {advice.checks.map((c, i) => (
                    <li key={i} className="text-xs">
                      <span className={`${LEVEL[c.level].text} font-medium`}>
                        {c.level === 'block' ? '✕' : c.level === 'warn' ? '!' : '·'} {c.title}
                      </span>
                      <span className="block pl-3 text-[11px] text-dark-500">{c.detail}</span>
                    </li>
                  ))}
                </ul>

                <p className="text-[11px] text-dark-500">
                  参考档位：<span className="text-dark-300">{advice.nearest.label}</span>
                  （{advice.nearest.replicas} × {advice.nearest.gpu} 卡 · {advice.nearest.cpu} 核 / {advice.nearest.memory} GiB）
                  <button type="button" className="ml-2 underline hover:text-dark-300"
                    onClick={() => setForm({ ...form, replicas: String(advice.nearest.replicas), gpu: String(advice.nearest.gpu), cpu: String(advice.nearest.cpu), memory: String(advice.nearest.memory) })}>
                    用这个规格
                  </button>
                </p>

                {advice.advice && (
                  <div className="rounded border border-sky-500/30 bg-sky-500/5 p-2">
                    <p className="text-[10px] text-sky-300">AI 建议（仅依据数字，不知道你的显存占用与序列长度）</p>
                    <p className="mt-1 whitespace-pre-wrap text-xs text-dark-200">{advice.advice}</p>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button type="submit" disabled={busy || pending.length > 0 || overLimit}
              className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-500 disabled:opacity-40">
              <Send className="h-3.5 w-3.5" />{busy ? '提交中…' : '提交申请'}
            </button>
            {pending.length > 0 && <span className="text-xs text-amber-300">你有一张待审批的申请，等结果或先撤回</span>}
          </div>
        </form>
      )}

      <section className="glass rounded-xl p-5">
        <h2 className="text-sm font-semibold text-dark-200">我的申请（{rows.length}）</h2>
        {rows.length === 0 && <p className="mt-2 text-xs text-dark-500">还没有提交过申请。</p>}
        <ul className="mt-3 space-y-2">
          {rows.map((r) => (
            <li key={r.id} className="rounded-lg border border-dark-700/60 p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm text-dark-100">{r.title}</span>
                <span className="flex items-center gap-1.5">
                  <PriorityBadge level={r.priorityLevel} rules={rules} />
                  <span className={`rounded border px-1.5 py-0.5 text-[10px] ${STATUS[r.status].cls}`}>{STATUS[r.status].label}</span>
                </span>
              </div>
              <p className="mt-1 text-dark-400">
                {r.replicas} × {r.gpu} 卡 = {r.totalCards} 卡 · {r.cpu} 核 / {r.memory} GiB
                {r.hours ? ` · 约 ${r.hours} 小时` : ''}
                {r.orgName ? ` · ${r.orgName}` : ''}
              </p>
              {r.purpose && <p className="mt-1 text-dark-500">{r.purpose}</p>}
              <p className="mt-1 text-[10px] text-dark-600">提交 {fmt(r.createdAt)}{r.reviewedAt ? ` · 处理 ${fmt(r.reviewedAt)}` : ''}</p>
              {r.reviewNote && (
                <p className={`mt-1 flex items-start gap-1 text-[11px] ${r.status === 'approved' ? 'text-emerald-300' : r.status === 'rejected' ? 'text-red-300' : 'text-dark-400'}`}>
                  <Check className="mt-0.5 h-3 w-3 shrink-0" />{r.status === 'rejected' ? '驳回理由' : '审批意见'}：{r.reviewNote}
                </p>
              )}
              {r.status === 'pending' && (
                  <button type="button" disabled={withdrawingId === r.id} onClick={() => setConfirmWithdrawId(r.id)}
                    className={`${btn} mt-2 flex items-center gap-1`}>
                    <X className="h-3 w-3" />{withdrawingId === r.id ? '撤回中…' : '撤回'}
                  </button>
                )}
            </li>
          ))}
        </ul>
      </section>
      {p0ConfirmOpen && (
        <div role="dialog" aria-modal="true" data-testid="p0-confirm-dialog" className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="glass w-full max-w-sm space-y-3 rounded-xl p-4">
            <h3 className="text-sm font-semibold text-dark-100">确认申请 P0 紧急？</h3>
            <p className="text-xs text-dark-400">
              P0 紧急先用 {rules?.zone?.p0Cards ?? 16} 卡 P0 预留，超出部分占用常规池余量，可叠加至最高 {rules?.singleCap?.P0 ?? 88} 卡（常规池 {rules?.zone?.normalPoolCards ?? 72} 卡）；资源稀缺、需人工审批且不抢占；实际可用性以审批/创建时实时占用为准。
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" className={btn} disabled={busy} onClick={() => setP0ConfirmOpen(false)}>取消</button>
              <button type="button" data-testid="p0-confirm-btn" className={btn} disabled={busy}
                onClick={() => { setP0ConfirmOpen(false); void doSubmit(); }}>确认提交</button>
            </div>
          </div>
        </div>
      )}
      {confirmWithdrawId && (
        <div role="dialog" aria-modal="true" data-testid="withdraw-confirm-dialog" className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => { if (withdrawingId === null) setConfirmWithdrawId(null); }}>
          <div className="glass w-full max-w-sm space-y-3 rounded-xl p-4" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-dark-100">撤回这张申请？</h3>
            <p className="text-xs text-dark-400">撤回后不再进入审批；记录保留为已撤回，如需算力请重新申请。</p>
            <div className="flex justify-end gap-2">
              <button type="button" className={btn} disabled={withdrawingId !== null} onClick={() => setConfirmWithdrawId(null)}>取消</button>
              <button type="button" data-testid="withdraw-confirm-btn" className={`${btn} border-red-500/40 text-red-300`} disabled={withdrawingId !== null} onClick={() => void withdraw(confirmWithdrawId)}>
                {withdrawingId !== null ? '撤回中…' : '确认撤回'}
              </button>
            </div>
          </div>
        </div>
      )}
      </>
      )}
    </div>
  );
}
