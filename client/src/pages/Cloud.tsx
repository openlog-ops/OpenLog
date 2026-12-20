/**
 * 云服务页 —— 公有云算力治理（阿里云 PAI）。
 *
 * 为什么单独一个模块而不是塞进 K8s 页：
 *   K8s 的数据源是 kubeconfig（你能 kubectl 的集群）；云服务是**托管服务**，
 *   账号下没有 kubeconfig，只能走云厂商 OpenAPI + 监控指标。两者的鉴权、
 *   失败模式、可执行动作都不同（K8s 改对象，云上停实例），混在一起会互相拖累。
 *
 * 页面结构：
 *   ① 配额水位   各配额的 GPU / CPU / 内存（对应控制台「资源配额」下拉）
 *   ② 节点表     每台节点的卡用量、任务数、空闲卡
 *   ③ 实例表     每个实例占几卡、闲置多久、是否可释放
 *   ④ 资源预检   输入任务需求 → 立刻回答「能提吗 / 缺多少 / 停谁」
 *
 * 数据来源（三条，优先级从高到低）：
 *   · OPENLOG_DEMO=1      → /api/cloud/aliyun/state 返回内置演示数据
 *   · 手动导入控制台文本   → POST /api/cloud/aliyun/import
 *   · 配置了云账号        → 走 PAI OpenAPI 自动采集（等权限）
 */
import IdleSummaryLine from '../components/IdleSummaryLine';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Cloud, FileText, Plug, RefreshCw, Send, Settings2, TrendingDown } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import DailyUsageTrend from './cloud/DailyUsageTrend';
import PriorityRulesCard from './cloud/PriorityRulesCard';
import ReportHistory from './cloud/ReportHistory';
import { renderMarkdownToHtml } from '../utils/markdown';
import InstanceDrawer from './cloud/InstanceDrawer';
import JobDrawer from './cloud/JobDrawer';
import AllWorkloadsSection, { type WorkloadRow, type RecentJobRow } from './cloud/AllWorkloadsSection';
import NodeCapacityLine from './cloud/NodeCapacityLine';
import { capacityParts, NODE_CAPACITY_TITLE } from './cloud/nodeCapacity';
import { buildQuotaScopeCopy } from './cloud/quotaScope';
import AllocationPlan from './cloud/AllocationPlan';
import { useRole } from '../hooks/useRole';
import { Bar, MetricCardSkeleton, TableSkeleton, SectionSkeleton } from './cloud/Skeleton';

interface QuotaRow {
  quotaName: string; quotaId: string;
  gpuUsed: number; gpuTotal: number;
  cpuUsed: number | null; cpuTotal: number | null;
  memUsedGiB: number | null; memTotalGiB: number | null;
}
interface NodeRow {
  node: string; gpuType: string;
  gpuUsed: number; gpuAvailable: number; gpuTotal: number;
  cpuUsed: number | null; cpuTotal: number | null;
  memUsedGiB: number | null; memTotalGiB: number | null;
  tasks: number | null; instances: number | null;
}
interface InstanceRow {
  instanceId: string; type: string; name: string;
  status: string; cards: number; cpuCores: number; memGiB: number;
  idleMinutes?: number; node?: string; quotaId?: string;
}
interface ClusterState {
  available: boolean;
  demo?: boolean;
  at?: string;
  quotas?: QuotaRow[];
  nodes?: NodeRow[];
  instances?: InstanceRow[];
  warnings?: string[];
  reason?: string;
}
interface LiveNode {
  nodeId: string; allocatedCards: number;
  sampledCards: number; zeroUtilCards: number;
  avgUtilization: number | null;
  totalCards?: number | null;
  allocatableCards?: number | null;
  remainingCards?: number | null;
  capacitySource?: string | null;
  nodeType?: string | null;
  gpuType?: string | null;
  capacityAt?: string | null;
}
interface LiveSnapshot {
  ok: boolean;
  quotaId?: string;
  source?: string;
  credential?: { accessKeyIdMasked: string; isSts: boolean };
  allocatedCards: number | null;
  totalCards: number | null;
  utilizationPercent: number | null;
  stale?: boolean;
  dataAgeMinutes?: number | null;
  thresholdMinutes?: number | null;
  window?: { startTime: string; endTime: string; period: number };
  summary?: { nodeCount: number; allocatedCardsSum: number; sampledCards: number; zeroUtilCards: number; zeroUtilRatio: number | null };
  waste?: { zeroUtilCards: number; effectiveIdleCards: number | null };
  nodes?: LiveNode[];
  nodeCapacityAt?: string | null;
  cached?: boolean;
  error?: string;
}
interface AttributionWorkload {
  workloadId: string; workloadName: string; userName: string; workloadType: string;
  idleCards: number; sampledCards: number; avgUtilization: number | null; nodes?: string[];
}


interface AttributionUser {
  userName: string; workloads: number; idleCards: number; sampledCards: number;
}
interface ActionPreview {
  ok: boolean;
  action?: string;
  instanceId?: string;
  plan?: { method?: string; url?: string } | null;
  current?: { status?: string; gpuType?: string; gpuCount?: number; cpuCount?: number } | null;
  currentError?: { code?: string; permission?: { action: string; hint: string } } | null;
  idleProtection?: unknown;
  warning?: string;
}
interface ActionResponse {
  ok: boolean; action?: string; status?: number; code?: string; error?: string;
  permission?: { action: string; resource: string; hint: string } | null;
}
interface Attribution {
  ok: boolean;
  source?: string;
  summary?: { totalCards: number; idleCards: number; attributedCards: number; unattributedCards: number; workloadsWithIdle: number };
  byWorkload?: AttributionWorkload[];
  byUser?: AttributionUser[];
  /** 新鲜度自检（服务端算的）：最新采样点比窗口末尾旧超过一个 period 时为 true */
  stale?: boolean;
  dataAgeMinutes?: number | null;
  thresholdMinutes?: number | null;
  latestSampleAt?: string | null;
  nodeCount?: number; workloadCount?: number; podCount?: number;
  cached?: boolean;
  error?: string;
}
interface PaiPolicy {
  enabled: boolean; warnHours: number; alertHours: number; criticalHours: number;
  minIdleCards: number; onlyDsw: boolean;
}
interface DigestResult { ok: boolean; title?: string; markdown?: string; level?: string; hasIssue?: boolean; error?: string }
interface PlanStep { action: string; target: string; desc: string }
interface SchedulePlan {
  id: string; kind: string; title: string; risk: 'low' | 'medium' | 'high';
  steps: PlanStep[]; freedCards: number; affectedUser?: string;
  affectedWorkloads?: Array<{ workloadId: string; name: string; cards: number }>;
  unblocks?: Array<{ taskId: string; needCards: number }>;
  reasons: string[]; rollback: string;
}
interface ScheduleResult {
  ok: boolean;
  plans?: SchedulePlan[];
  recommended?: string | null;
  queue?: Array<{ taskId: string; name?: string; needCards?: number; reason?: string; code?: string; position?: number }>;
  demo?: boolean;
  allocation?: { queueStrategy?: string; allocationStrategy?: string; workloadTypes?: string[];
    gpuShare?: boolean | null; idleBorrowing?: boolean | null; selfPreemption?: boolean | null; subQuotaPreemption?: boolean | null };
  summary?: { nodeCount: number; freeCardsNow: number | null; idleWorkloads: number; idleCards: number; unreleasableIdleCards?: number; unreleasableWorkloads?: number; queueLength: number | null; blockedByFragmentation: number | null };
  warnings?: string[];
  error?: string;
}
interface ForecastTask {
  workloadId: string; name: string; user: string; type: string;
  gpuCards: number; steadyUtilization: number | null;
  suggestedCards: number; wasteCards: number; confidence: 'high' | 'medium' | 'low';
}
interface ForecastData {
  ok: boolean;
  headroom?: {
    totalCards: number; allocatedCards: number; requestedCards: number;
    effectiveCards: number; nominalIdle: number; freeCards: number;
    reclaimableIfRightSized: number; dataCoverage: number;
  };
  users?: Array<{ user: string; tasks: number; requestedCards: number; effectiveCards: number; overRequestRatio: number | null; reclaimableCards: number; dataCoverage: number }>;
  tasks?: ForecastTask[];
  explanation?: { method: string; target: string; limitation: string };
  error?: string;
}
interface CullerItem {
  instanceId: string; name: string; gpuCards: number; userName: string;
  status?: string; configured: boolean; readError?: string;
}
interface CullerStatus {
  ok: boolean; total: number; configured: number; unconfigured: number;
  unconfiguredCards: number; items: CullerItem[];
}
interface ReserveResult {
  ok: boolean;
  node?: string;
  release?: string[];
  releasedCards?: number;
  queuePosition?: number;
  shortfall?: string;
  reasons?: string[];
  precision?: string;
  totalFreeCards?: number;
  note?: string;
}

/** 闲置分级：0 表示「在算」，只有 DSW 闲置到一定时长才建议释放 */
function idleLevel(minutes?: number): { label: string; cls: string } | null {
  const m = Number(minutes) || 0;
  if (m <= 0) return null;
  if (m >= 1440) return { label: '全天未使用', cls: 'bg-red-500/20 text-red-300 border-red-500/40' };
  if (m >= 120) return { label: `闲置 ${Math.round(m / 60)}h`, cls: 'bg-amber-500/20 text-amber-300 border-amber-500/40' };
  return { label: `闲置 ${m}m`, cls: 'bg-dark-700 text-dark-400 border-dark-600' };
}

const fmtGiB = (v: number | null | undefined) => {
  if (v == null) return '—';
  return v >= 1024 ? `${(v / 1024).toFixed(2)} TiB` : `${Math.round(v)} GiB`;
};

/** 可选配额（GET /api/cloud/aliyun/quotas）—— 多配额 · 第 1 步 */
interface QuotaOption {
  id: string; name: string; gpuType: string; gpuSpec?: string | null; gpuMemory: number | null; cards: number; isDefault: boolean;
  resourceGroupIds?: string[]; resourceType?: string;
}
const QUOTA_STORAGE_KEY = 'openlog.cloud.quota';
/** 初始配额：URL ?quota= 优先，其次 localStorage。不合法也不预先拦截（交给服务端 400 展示） */
/** 初始配额 + 来源（URL 的非法值要保留给服务端 400；localStorage 的非法值要回退默认） */
function readInitialQuota(): { quota: string; source: 'url' | 'storage' | 'none' } {
  try {
    const u = new URLSearchParams(window.location.search).get('quota');
    if (u) return { quota: u, source: 'url' };
    const st = window.localStorage.getItem(QUOTA_STORAGE_KEY) || '';
    if (st) return { quota: st, source: 'storage' };
    return { quota: '', source: 'none' };
  } catch { return { quota: '', source: 'none' }; }
}

export default function CloudPage() {
  /** 角色只用于「要不要显示危险按钮」；真正的判定在服务端 RBAC */
  const { can } = useRole();
  /** 写类云操作（停/启实例、节点调度、批量）—— 与后端 cloud.operate 权限点对应 */
  const canOperate = can('cloud.operate');
  const [state, setState] = useState<ClusterState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [need, setNeed] = useState({ cards: 8, cpu: 80, mem: 800 });
  const [result, setResult] = useState<ReserveResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [live, setLive] = useState<LiveSnapshot | null>(null);
  // 初始为 true：首屏就该显示骨架，而不是先空白再填内容
  const [liveLoading, setLiveLoading] = useState(true);
  /** 多配额（第 1 步）：可选列表 / 当前选中 / 白名单 400 原因 */
  const [quotaOptions, setQuotaOptions] = useState<QuotaOption[]>([]);
  const quotaSourceRef = useRef<'url' | 'storage' | 'none'>('none');
  const [quota, setQuota] = useState<string>(() => {
    const init = readInitialQuota();
    quotaSourceRef.current = init.source;
    return init.quota;
  });
  const [quotaError, setQuotaError] = useState('');
  const [quotaLoading, setQuotaLoading] = useState(true);
  const quotaRef = useRef(quota);
  quotaRef.current = quota;
  /** 只展示属于当前选中配额的 live（旧配额数据不能当新配额的显示） */
  const liveFresh = Boolean(live?.ok && (!live.quotaId || live.quotaId === quota));
  /** 非默认配额的查询参数（治理/调度/预测/日报请求都用它） */
  const quotaQS = quota ? `quotaId=${encodeURIComponent(quota)}` : '';
  const selectedQuotaOption = quotaOptions.find((q) => q.id === quota) || null;
  /** v0.4 规则只适用于 GP7V（管理员已批准）；旧单配额环境（无选项）按 GP7V 处理 */
  const quotaIsGp7v = !selectedQuotaOption || selectedQuotaOption.gpuType === 'GP7V';
  const selectedQuotaLabel = selectedQuotaOption
    ? `${selectedQuotaOption.name}${selectedQuotaOption.gpuSpec ? ` · ${selectedQuotaOption.gpuSpec}` : ''}`
    : (quota || '默认配额');
  /** 顶部主提示/规则提示文案（按真实配额与状态生成；不按机型/是否默认配额硬编码） */
  const quotaScopeCopy = buildQuotaScopeCopy({ quotaId: quota, option: selectedQuotaOption, quotaError });
  const [attr, setAttr] = useState<Attribution | null>(null);
  const [attrLoading, setAttrLoading] = useState(false);
  const [preview, setPreview] = useState<ActionPreview | null>(null);
  const [previewFor, setPreviewFor] = useState<string>('');
  const [acting, setActing] = useState(false);
  const [policy, setPolicy] = useState<PaiPolicy | null>(null);
  const [digest, setDigest] = useState<DigestResult | null>(null);
  const [digestLoading, setDigestLoading] = useState(false);
  const [webhook, setWebhook] = useState('');
  const [pushMsg, setPushMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [detailFor, setDetailFor] = useState<string>('');
  const [jobFor, setJobFor] = useState<string>('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchMsg, setBatchMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [batching, setBatching] = useState(false);
  const [nodeMsg, setNodeMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [nodeBusy, setNodeBusy] = useState('');
  const [schedule, setSchedule] = useState<ScheduleResult | null>(null);
  const [scheduleLoading, setScheduleLoading] = useState(false);
  const [execMsg, setExecMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [cullerStatus, setCullerStatus] = useState<CullerStatus | null>(null);
  // cpu=0 表示「关闭 CPU 判据」：PAI 的闲置判定是「任一维度低于阈值」，
  // 默认给 20 会把 GPU 满载但 CPU 低的训练任务判死（2 小时准点被停）。
  const [cullerPolicy, setCullerPolicy] = useState({ cpu: 0, gpu: 10, minutes: 120 });
  const [cullerMsg, setCullerMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [cullerBusy, setCullerBusy] = useState(false);
  const [forecast, setForecast] = useState<ForecastData | null>(null);
  const [forecastBusy, setForecastBusy] = useState(false);
  /**
   * 页面分区。之前 11 个区块垂直堆叠，滚动很久才找得到「谁在浪费」。
   *
   * 用 HTML `hidden` 属性而不是条件渲染卸载：切 tab 不丢各组内部状态
   * （归因结果、已生成的调度方案），切回来还在。
   */
  const [activeTab, setActiveTab] = useState<'govern' | 'attrib'>('govern');
  /** 归因自动加载标记：同一配额首次切到「归因」自动拉一次；已有结果后切回不重复请求（手动按钮可刷新） */
  const attribAutoLoadedQuotaRef = useRef<string | null>(null);
  const attribSeqRef = useRef(0);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const [actionMsg, setActionMsg] = useState<{ ok: boolean; text: string } | null>(null);
  /** 全部工作负载（不按空转卡过滤）—— DLC 的 JobDrawer 稳定入口 */
  const [allWorkloads, setAllWorkloads] = useState<WorkloadRow[] | null>(null);
  const [allWorkloadsLoading, setAllWorkloadsLoading] = useState(false);
  const [allWorkloadsErr, setAllWorkloadsErr] = useState('');

  const loadAllWorkloads = useCallback(async () => {
    setAllWorkloadsLoading(true); setAllWorkloadsErr('');
    try {
      const qs = quota ? `?${quotaQS}` : '';
      const r = await apiFetch<{ ok?: boolean; workloads?: WorkloadRow[] }>(`/api/cloud/aliyun/workloads${qs}`);
      setAllWorkloads(r.workloads || []);
    } catch (e) {
      setAllWorkloadsErr(e instanceof Error ? e.message : String(e));
      setAllWorkloads(null);
    } finally {
      setAllWorkloadsLoading(false);
    }
  }, [quota, quotaQS]);

  useEffect(() => { void loadAllWorkloads(); }, [loadAllWorkloads]);

  /** 最近作业（含已结束，当前工作空间；DLC ListJobs）—— 与活跃工作负载分开显示 */
  const [recentJobs, setRecentJobs] = useState<RecentJobRow[] | null>(null);
  const [recentJobsLoading, setRecentJobsLoading] = useState(false);
  const [recentJobsErr, setRecentJobsErr] = useState('');
  const [recentJobsTotal, setRecentJobsTotal] = useState<number | null>(null);

  const loadRecentJobs = useCallback(async () => {
    setRecentJobsLoading(true); setRecentJobsErr('');
    try {
      const r = await apiFetch<{ ok?: boolean; jobs?: RecentJobRow[]; totalCount?: number | null }>('/api/cloud/aliyun/recent-jobs?pageSize=20');
      setRecentJobs(r.jobs || []);
      setRecentJobsTotal(r.totalCount ?? null);
    } catch (e) {
      setRecentJobsErr(e instanceof Error ? e.message : String(e));
      setRecentJobs(null);
      setRecentJobsTotal(null);
    } finally {
      setRecentJobsLoading(false);
    }
  }, []);

  useEffect(() => { void loadRecentJobs(); }, [loadRecentJobs]);

  /**
   * 拉集群状态。
   *
   * `silent` 用于刷新/轮询：**不设置 loading、不清空旧数据**。
   * 之前每次刷新都 setLoading(true)，条件渲染把整块内容卸载再挂载 ——
   * 表现就是页面闪一下、滚动位置也丢了。
   */
  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError('');
    try {
      const data = await apiFetch<ClusterState>('/api/cloud/aliyun/state');
      setState(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      // 静默刷新失败时保留旧数据，只提示错误，不清空页面
      if (!silent) setState(null);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  /**
   * 实时采集：配额利用率、每节点利用率、每卡 0% 情况。
   * 与 state 并行拉 —— state 给「分配量」，live 给「有没有在算」，
   * 两者缺一个都说明不了浪费。
   */
  const loadLive = useCallback(async (force = false, silent = false) => {
    if (!silent) setLiveLoading(true);
    const myQuota = quota;
    try {
      const q = new URLSearchParams({ windowMinutes: '60' });
      // 多配额：传 quotaId（空 = 由服务端默认配额决定）
      if (myQuota) q.set('quotaId', myQuota);
      if (force) q.set('force', '1');
      const data = await apiFetch<LiveSnapshot>(`/api/cloud/aliyun/live?${q}`);
      if (quotaRef.current !== myQuota) return; // 已切走：别用旧配额的响应覆盖新选择
      setLive(data);
    } catch (err) {
      if (quotaRef.current !== myQuota) return;
      /**
       * 配额不在白名单（400 QUOTA_NOT_ALLOWED）：把原因显示出来（amber 提示），
       * 不能像旧行为那样吞成「没数据」。其它错误（无凭证/采集失败）仍保持旧行为。
       */
      if (err instanceof ApiError && err.status === 400) setQuotaError(err.message);
      // 没有凭证/采集失败都不算页面错误 —— 粘贴导入那条路仍然可用
      setLive(null);
    } finally {
      if (!silent) setLiveLoading(false);
    }
  }, [quota]);

  useEffect(() => { void loadLive(); }, [loadLive]);

  /**
   * 动态刷新：每 30 秒静默拉一次实时数据。
   * 用 silent=true，页面内容不卸载、不闪烁，只有数字在变。
   */
  useEffect(() => {
    const timer = setInterval(() => { void loadLive(false, true); }, 30_000);
    return () => clearInterval(timer);
  }, [loadLive]);

  useEffect(() => {
    apiFetch<{ policy: PaiPolicy }>('/api/cloud/aliyun/policy')
      .then((r) => setPolicy(r.policy))
      .catch(() => undefined);
  }, []);

  const savePolicy = async (next: PaiPolicy) => {
    setPolicy(next);
    try {
      await apiFetch('/api/cloud/aliyun/policy', { method: 'PUT', body: JSON.stringify(next) });
    } catch { /* 保存失败不回滚 UI，下次刷新会拿到服务端的值 */ }
  };

  const genDigest = useCallback(async () => {
    setDigestLoading(true);
    setDigest(null);
    try {
      const d = await apiFetch<DigestResult>(`/api/cloud/aliyun/digest${quota ? `?${quotaQS}` : ''}`);
      setDigest(d);
    } catch (err) {
      setDigest({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setDigestLoading(false);
    }
  }, [quota, quotaQS]);

  const pushDigest = async () => {
    setPushMsg(null);
    try {
      const r = await apiFetch<{ ok: boolean; status?: number }>('/api/cloud/aliyun/digest/send', {
        method: 'POST', body: JSON.stringify({ markdown: digest?.markdown, webhookUrl: webhook }),
      });
      setPushMsg({ ok: r.ok, text: r.ok ? '已推送' : `推送失败（HTTP ${r.status}）` });
    } catch (err) {
      setPushMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  /** 预览：不联网、不签名，只拼出将要发出的请求 + 权限缺口 */
  /** 批量停止：串行执行，逐个汇报（不因一个失败就中断） */
  /**
   * 资源组 ID：OperateNode 必填，必须是**当前选中配额自己的** ResourceGroupId。
   * 之前写死了一个演示用资源组 ID → 切到 A100/L20 也会发它（错）。
   * 每个配额实测单 RG：GP7V→lingj1yz91qieqpm / A100→lingjnh2q6hk87aj / L20(ECS)→rg12uef4a93g864c。
   * 多 RG 或拿不到 → 不猜、不发（按钮禁用并说明原因）。
   */
  const selectedRgIds = selectedQuotaOption?.resourceGroupIds || [];
  const nodeOpResourceGroupId = selectedRgIds.length === 1 ? selectedRgIds[0] : '';
  const selectedQuotaIsEcs = selectedQuotaOption?.resourceType === 'ECS';
  const quotaNodeOpBlocked = selectedQuotaIsEcs
    ? '该节点类型不支持（ECS 节点不走 PAI OperateNode）'
    : selectedRgIds.length === 0
      ? '当前配额缺少资源组（ResourceGroupId），无法执行节点操作'
      : selectedRgIds.length > 1
        ? `当前配额有多个资源组（${selectedRgIds.join(', ')}），无法确定节点属于哪一个 —— 不执行`
        : '';

  const runBatch = async (action: 'stop' | 'start') => {
    if (selected.size === 0) return;
    setBatching(true);
    setBatchMsg(null);
    try {
      const r = await apiFetch<{ ok: boolean; total: number; succeeded: number; failed: number; results: Array<{ instanceId: string; permission?: { hint: string } | null; error?: string }> }>(
        '/api/cloud/aliyun/instances/batch',
        { method: 'POST', body: JSON.stringify({ action, instanceIds: [...selected] }) },
      );
      const firstFail = r.results.find((x) => !x.permission && x.error === undefined ? false : x.permission || x.error);
      setBatchMsg({
        ok: r.ok,
        text: r.ok
          ? `已提交 ${r.succeeded} 个${action === 'stop' ? '停止' : '启动'}`
          : `${r.succeeded}/${r.total} 成功；失败原因：${firstFail?.permission?.hint || firstFail?.error || '见控制台'}`,
      });
      if (r.ok) setSelected(new Set());
      // 只静默刷新实时数据；归因要 14 次上游调用、约 4 秒，不该在每次操作后重跑
      void loadLive(false, true);
    } catch (err) {
      setBatchMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBatching(false);
    }
  };

  /**
   * 节点操作。三档风险：
   *   Cordon / Uncordon  可逆，一次点击
   *   Drain              会驱逐正在跑的任务 —— 必须手输节点名
   */
  const doNodeOp = async (nodeId: string, operation: 'Cordon' | 'Uncordon' | 'Drain') => {
    if (quotaNodeOpBlocked) {
      setNodeMsg({ ok: false, text: quotaNodeOpBlocked });
      return;
    }
    if (operation === 'Drain') {
      const typed = window.prompt(
        `清空节点会驱逐该节点上正在跑的任务。\n请输入节点名确认：\n${nodeId}`,
        '',
      );
      if (typed !== nodeId) {
        setNodeMsg({ ok: false, text: '节点名不一致，已取消' });
        return;
      }
    }
    setNodeBusy(`${nodeId}:${operation}`);
    setNodeMsg(null);
    try {
      const r = await apiFetch<{ ok: boolean; code?: string; error?: string; hint?: string; suggest?: string }>(
        `/api/cloud/aliyun/nodes/${encodeURIComponent(nodeId)}/action`,
        {
          method: 'POST',
          body: JSON.stringify({
            operation,
            resourceGroupId: nodeOpResourceGroupId,
            ...(operation === 'Drain' ? { confirmNodeId: nodeId, force: true } : {}),
          }),
        },
      );
      setNodeMsg(r.ok
        ? { ok: true, text: `${operation} 已提交（${nodeId.slice(-22)}）` }
        : { ok: false, text: r.hint || r.error || `失败（${r.code}）` });
    } catch (err) {
      setNodeMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setNodeBusy('');
    }
  };

  /** 智能调度：生成方案（不执行任何动作） */
  const genSchedule = useCallback(async () => {
    setScheduleLoading(true);
    setSchedule(null);
    setExecMsg(null);
    try {
      const r = await apiFetch<ScheduleResult>(`/api/cloud/aliyun/schedule/plan${quota ? `?${quotaQS}` : ''}`, { method: 'POST', body: JSON.stringify({}) });
      setSchedule(r);
    } catch (err) {
      setSchedule({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setScheduleLoading(false);
    }
  }, [quota, quotaQS]);

  /** 执行方案：先干跑确认，再执行；任一步失败就停 */
  const execPlan = async (plan: SchedulePlan, dryRun: boolean) => {
    const instanceId = plan.steps[0]?.target;
    if (!dryRun && (!instanceId || window.prompt(`停止会中断实例中的运行状态。请输入实例 ID 确认：${instanceId}`) !== instanceId)) return;
    setExecMsg(null);
    try {
      const r = await apiFetch<{
        ok: boolean; dryRun?: boolean; steps?: PlanStep[];
        succeeded?: number; total?: number; stoppedAt?: { action: string; target: string; error?: string; permission?: { hint: string } | null } | null;
        error?: string;
      }>(`/api/cloud/aliyun/schedule/execute?${[dryRun ? 'dryRun=1' : '', quota ? quotaQS : ''].filter(Boolean).join('&')}`, {
        method: 'POST',
        body: JSON.stringify({ planId: plan.id, confirmInstanceId: dryRun ? undefined : instanceId }),
      });
      if (r.dryRun) {
        setExecMsg({ ok: true, text: `将执行 ${r.steps?.length ?? 0} 步：${(r.steps || []).map((x) => x.action).join(' → ')}` });
      } else if (r.ok) {
        setExecMsg({ ok: true, text: `已向 PAI 提交停止请求（${r.succeeded}/${r.total}）` });
        void loadLive(false, true);
      } else {
        setExecMsg({
          ok: false,
          text: `在「${r.stoppedAt?.action} ${r.stoppedAt?.target}」停下：${r.stoppedAt?.permission?.hint || r.stoppedAt?.error || r.error || '失败'}`,
        });
      }
    } catch (err) {
      setExecMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  /** 盘查闲置自动停止的覆盖情况 */
  const loadCullerStatus = useCallback(async () => {
    setCullerBusy(true);
    try {
      const r = await apiFetch<CullerStatus>(`/api/cloud/aliyun/culler-status${quota ? `?${quotaQS}` : ''}`);
      setCullerStatus(r);
    } catch (err) {
      setCullerMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setCullerBusy(false);
    }
  }, [quota, quotaQS]);

  /** 批量配置：干跑只列清单，执行才真下发 */
  const runBatchCuller = async (dryRun: boolean) => {
    setCullerBusy(true);
    setCullerMsg(null);
    try {
      const r = await apiFetch<{
        ok: boolean; dryRun?: boolean; total: number; succeeded: number; failed: number;
        message?: string;
        results: Array<{ instanceId: string; ok: boolean; permission?: { hint: string } | null; error?: string }>;
      }>(`/api/cloud/aliyun/batch-culler?${[dryRun ? 'dryRun=1' : '', quota ? quotaQS : ''].filter(Boolean).join('&')}`, {
        method: 'POST',
        body: JSON.stringify({
          cpuPercentThreshold: cullerPolicy.cpu,
          gpuPercentThreshold: cullerPolicy.gpu,
          maxIdleTimeInMinutes: cullerPolicy.minutes,
        }),
      });
      if (r.message) {
        setCullerMsg({ ok: true, text: r.message });
      } else if (dryRun) {
        setCullerMsg({ ok: true, text: `将给 ${r.total} 个实例配置：${cullerPolicy.cpu === 0 ? 'CPU 判据关闭' : `CPU<${cullerPolicy.cpu}%`} 或 ${cullerPolicy.gpu === 0 ? 'GPU 判据关闭' : `GPU<${cullerPolicy.gpu}%`}，持续 ${cullerPolicy.minutes} 分钟即停` });
      } else {
        const firstFail = r.results.find((x) => !x.ok);
        setCullerMsg(r.ok
          ? { ok: true, text: `已配置 ${r.succeeded}/${r.total} 个实例` }
          : { ok: false, text: `${r.succeeded}/${r.total} 成功；失败：${firstFail?.permission?.hint || firstFail?.error || '见日志'}` });
        if (r.ok) void loadCullerStatus();
      }
    } catch (err) {
      setCullerMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setCullerBusy(false);
    }
  };

  /** 资源需求预估：用历史稳态利用率反推合理卡数 */
  const loadForecast = useCallback(async () => {
    setForecastBusy(true);
    try {
      const r = await apiFetch<ForecastData>(`/api/cloud/aliyun/forecast${quota ? `?${quotaQS}` : ''}`);
      setForecast(r);
    } catch (err) {
      setForecast({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setForecastBusy(false);
    }
  }, [quota, quotaQS]);

  const openPreview = async (instanceId: string) => {
    setPreviewFor(instanceId);
    setPreview(null);
    setActionMsg(null);
    try {
      const r = await apiFetch<ActionPreview>(`/api/cloud/aliyun/instances/${encodeURIComponent(instanceId)}/preview`, {
        method: 'POST', body: JSON.stringify({ action: 'stop' }),
      });
      setPreview(r);
    } catch (err) {
      setActionMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  /** 执行停止 */
  const doStop = async (instanceId: string) => {
    setActing(true);
    setActionMsg(null);
    try {
      const r = await apiFetch<ActionResponse>(`/api/cloud/aliyun/instances/${encodeURIComponent(instanceId)}/action`, {
        method: 'POST', body: JSON.stringify({ action: 'stop' }),
      });
      if (r.ok) {
        setActionMsg({ ok: true, text: `已提交停止：${instanceId}` });
        setPreview(null); setPreviewFor('');
      } else {
        setActionMsg({ ok: false, text: r.permission?.hint || r.error || `失败（${r.code || r.status}）` });
      }
    } catch (err) {
      setActionMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setActing(false);
    }
  };

  /**
   * 归因：哪张 0% 卡被谁的哪个任务占着。
   * 一次要打约 14 个上游请求（串行约 4 秒），所以只在用户点开「归因」时才拉，
   * 不在页面加载时自动触发 —— 否则每次进页面都要等 4 秒。
   */
  const loadAttribution = useCallback(async (force = false) => {
    setAttrLoading(true);
    const myQuota = quota;
    const mySeq = ++attribSeqRef.current;
    const isCurrent = () => quotaRef.current === myQuota && attribSeqRef.current === mySeq;
    try {
      const q = new URLSearchParams({ windowMinutes: '60' });
      if (myQuota) q.set('quotaId', myQuota);
      if (force) q.set('force', '1');
      const data = await apiFetch<Attribution>(`/api/cloud/aliyun/attribution?${q}`);
      if (!isCurrent()) return;
      setAttr(data);
    } catch (err) {
      if (!isCurrent()) return;
      if (err instanceof ApiError && err.status === 400) {
        setQuotaError(err.message);
        setAttr(null);
        return;
      }
      setAttr({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      // 旧配额/旧序请求晚到时不能把新请求的 loading 关掉（否则骨架提前消失、按钮变可点）
      if (isCurrent()) setAttrLoading(false);
    }
  }, [quota]);

  /**
   * 切到「归因」tab 时自动加载（不必再手动点「开始归因」）。
   * 同一配额只自动拉一次；已有归因结果时切走再切回不重复请求（手动「重新归因」仍可刷新）。
   * 配额切换时 attr 会被清空；quota 变化使本 effect 触发一次自动加载（quota-change effect 不再重复调用）。
   */
  useEffect(() => {
    if (activeTab !== 'attrib') return;
    if (attribAutoLoadedQuotaRef.current === quota) return;
    attribAutoLoadedQuotaRef.current = quota;
    void loadAttribution();
  }, [activeTab, quota, loadAttribution]);

  /** 切 tab 后滚动回 tabs 顶部（归因内容紧接在 tab 下方，避免感觉“点了没反应”） */
  const switchTab = useCallback((key: 'govern' | 'attrib') => {
    setActiveTab(key);
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => {
        tabsRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
      });
    }
  }, []);

  /** 可选配额列表（多配额 · 第 1 步）。失败时选择器不显示，页面行为与改造前一致。 */
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const r = await apiFetch<{ ok: boolean; quotas?: QuotaOption[] }>('/api/cloud/aliyun/quotas');
        const list = Array.isArray(r?.quotas) ? r.quotas : [];
        if (!alive) return;
        setQuotaOptions(list);
        const def = list.find((q) => q.isDefault)?.id || list[0]?.id || '';
        setQuota((prev) => {
          /**
           * localStorage 里的旧值/非法值 → 回退默认（并同步 localStorage + URL）。
           * URL ?quota= 的非法值**不**回退 —— 保留它，交给服务端 400 展示（按批准的口径）。
           */
          if (prev) {
            if (quotaSourceRef.current === 'storage' && !list.some((q) => q.id === prev)) {
              try {
                if (def) window.localStorage.setItem(QUOTA_STORAGE_KEY, def);
                else window.localStorage.removeItem(QUOTA_STORAGE_KEY);
                const u = new URL(window.location.href);
                if (def) u.searchParams.set('quota', def);
                else u.searchParams.delete('quota');
                window.history.replaceState({}, '', `${u.pathname}${u.search}${u.hash}`);
              } catch { /* ignore */ }
              return def;
            }
            return prev;
          }
          return def;
        });
      } catch { /* 没有云凭证 / ListQuotas 失败 → 不显示选择器（旧行为） */ }
      finally { if (alive) setQuotaLoading(false); }
    })();
    return () => { alive = false; };
  }, []);

  /**
   * 切配额时：清空上一配额的 live/attr（避免「选了 A100 还显示 GP7V 的数」）；
   * 若当前在归因 tab 就重新归因（live 由 loadLive 的依赖 quota 自动重取）。
   */
  /** 治理/调度/预测是否已加载（切换配额时：加载过的用新配额重取，其余保持空） */
  const govLoadedRef = useRef({ digest: false, culler: false, forecast: false, schedule: false });
  govLoadedRef.current = {
    digest: digest != null,
    culler: cullerStatus != null,
    forecast: forecast != null,
    schedule: schedule != null,
  };

  const prevQuotaRef = useRef(quota);
  useEffect(() => {
    if (prevQuotaRef.current === quota) return;
    prevQuotaRef.current = quota;
    setQuotaError('');
    setLive(null);
    setAttr(null);
    // 治理 / 调度 / 预测：不能残留上一配额的数据；加载过的用新配额重取
    const was = pendingGovReloadRef.current || govLoadedRef.current;
    pendingGovReloadRef.current = null;
    setDigest(null);
    setCullerStatus(null);
    setForecast(null);
    setSchedule(null);
    setExecMsg(null);
    setCullerMsg(null);
    if (was.digest) void genDigest();
    if (was.culler) void loadCullerStatus();
    if (was.forecast) void loadForecast();
    if (was.schedule) void genSchedule();
  }, [quota, genDigest, loadCullerStatus, loadForecast, genSchedule]);

  const scrollRestoreRef = useRef<number | null>(null);
  /** changeQuota 里同步清空状态会让 effect 读到的「已加载」变 false —— 先在这里快照 */
  const pendingGovReloadRef = useRef<{ digest: boolean; culler: boolean; forecast: boolean; schedule: boolean } | null>(null);
  const changeQuota = useCallback((id: string) => {
    if (id === quota) return;
    // 记录当前滚动位置（切换后内容稳定时恢复）
    scrollRestoreRef.current = typeof window !== 'undefined' ? window.scrollY : null;
    pendingGovReloadRef.current = { ...govLoadedRef.current };
    // 同步清空旧配额数据：与 setQuota 同一批渲染 —— 避免「新配额标签 + 旧配额数字」的一帧
    setQuotaError('');
    setLive(null);
    setLiveLoading(true);
    setAttr(null);
    setDigest(null);
    setCullerStatus(null);
    setForecast(null);
    setSchedule(null);
    setExecMsg(null);
    setCullerMsg(null);
    setQuota(id);
    try { window.localStorage.setItem(QUOTA_STORAGE_KEY, id); } catch { /* ignore */ }
    try {
      const u = new URL(window.location.href);
      if (id) u.searchParams.set('quota', id); else u.searchParams.delete('quota');
      window.history.replaceState({}, '', `${u.pathname}${u.search}${u.hash}`);
    } catch { /* ignore */ }
  }, [quota]);

  // 新配额数据落地后：恢复切换前的滚动位置（不超过新文档高度）
  useEffect(() => {
    const target = scrollRestoreRef.current;
    if (target == null) return;
    if (!liveFresh && !quotaError) return;
    const max = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    window.scrollTo(0, Math.min(target, max));
    scrollRestoreRef.current = null;
  }, [liveFresh, quota, quotaError]);

  // 包 useMemo：这三个派生数组进到下面的 useMemo 依赖里，
  // 每次都新建引用会让依赖永不相等（exhaustive-deps 警告的根因）。
  const quotas = useMemo(() => state?.quotas || [], [state]);
  const nodes = useMemo(() => state?.nodes || [], [state]);
  const instances = useMemo(() => state?.instances || [], [state]);

  /** 全天未使用的实例（浪费的主犯） */
  const fullyIdle = useMemo(
    () => instances.filter((i) => (Number(i.idleMinutes) || 0) >= 1440 && Number(i.cards) > 0),
    [instances],
  );
  const fullyIdleCards = fullyIdle.reduce((s, i) => s + (Number(i.cards) || 0), 0);

  const totalFreeCards = useMemo(() => {
    const fromNodes = nodes.reduce((s, n) => s + Math.max(0, (n.gpuAvailable ?? n.gpuTotal ?? 0) - (n.gpuUsed ?? 0)), 0);
    const fromQuotas = quotas.reduce((s, q) => s + Math.max(0, (q.gpuTotal || 0) - (q.gpuUsed || 0)), 0);
    return nodes.length > 0 ? fromNodes : fromQuotas;
  }, [nodes, quotas]);

  const runCheck = async () => {
    setChecking(true);
    setError('');
    try {
      const r = await apiFetch<ReserveResult>('/api/cloud/aliyun/reserve', {
        method: 'POST',
        body: JSON.stringify({ needCards: need.cards, needCpu: need.cpu, needMemGiB: need.mem }),
      });
      setResult(r);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setResult(null);
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="space-y-4 animate-fade-in">
      {/* 页头 */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-sky-500/20">
            <Cloud className="w-6 h-6 text-sky-400" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-dark-100">云服务</h1>
            <p className="text-xs text-dark-500">
              阿里云 PAI 算力治理 · 配额水位 · 空转识别 · 资源预检
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {quotaOptions.length > 0 && (
            <select
              data-testid="quota-selector"
              aria-label="配额"
              value={quota}
              onChange={(e) => changeQuota(e.target.value)}
              title="选择要查看的配额"
              className="text-[11px] bg-dark-800 border border-dark-700 rounded px-1.5 py-1 text-dark-200 outline-none focus:border-sky-500/60 max-w-[280px]"
            >
              {quota && !quotaOptions.some((o) => o.id === quota) && (
                <option value={quota}>{quota}（不在白名单）</option>
              )}
              {quotaOptions.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}{(o.gpuSpec || o.gpuType) ? ` · ${o.gpuSpec || o.gpuType}` : ''}{o.gpuMemory ? ` · ${o.gpuMemory}G` : ''} · {o.cards}卡
                </option>
              ))}
            </select>
          )}
          {state?.at && (
            <span className="text-[11px] text-dark-600">
              数据时间 {new Date(state.at).toLocaleString('zh-CN')}
            </span>
          )}
          <button
            onClick={() => { void load(true); void loadLive(false, true); }}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-dark-400 hover:bg-dark-800 border border-dark-700"
            title="增量刷新：保留当前内容，只更新数字"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300 break-words">
          {error}
        </div>
      )}
      {quotaError && (
        <div data-testid="quota-error" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300 break-words">
          {quotaError}
        </div>
      )}
      <div data-testid="quota-partial-notice" className="min-h-[52px] rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2 text-[11px] text-dark-400">
        <p data-testid="quota-scope-line" className="text-dark-300">
          {quotaScopeCopy.nameLine}
          <span className="text-dark-500"> · {quotaScopeCopy.dataLine}</span>
        </p>
        <p data-testid="quota-rule-note" className="mt-1 inline-flex items-center rounded border border-dark-700 px-1.5 py-0.5 text-[10px] text-dark-500">
          {quotaScopeCopy.ruleLine}
        </p>
      </div>



      {/* 没有数据时的引导：live 有数据时不该说「什么都没有」 */}
      {!loading && !liveLoading && (!state || !state.available) && !live?.ok && (
        <section className="glass rounded-xl p-5">
          <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-4 py-6 text-center">
            <Plug className="w-6 h-6 mx-auto text-dark-600 mb-2" />
            <p className="text-sm text-dark-300">还没有集群数据</p>
            <p className="text-xs text-dark-500 mt-1.5 max-w-lg mx-auto leading-relaxed">
              两条路：① 配置只读 AccessKey 自动采集；② 直接粘贴 PAI 控制台的配额/节点表格。
              第二条不需要任何权限。
            </p>
          </div>
        </section>
      )}

      {/* ① 配额水位 */}
      {quotas.length === 0 && loading && (
        <SectionSkeleton titleWidth="w-20">
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
                <Bar className="h-2.5 w-20" />
                <Bar className="h-5 w-24 mt-1.5" />
                <Bar className="h-1.5 w-full mt-2" />
              </div>
            ))}
          </div>
        </SectionSkeleton>
      )}

      {quotas.length > 0 && (
        <section className="glass rounded-xl p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-dark-200">配额水位</h2>
            <span className="text-[11px] text-dark-600">共 {totalFreeCards} 张卡空闲</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
            {quotas.map((q) => {
              const pct = q.gpuTotal > 0 ? Math.round((q.gpuUsed / q.gpuTotal) * 100) : 0;
              return (
                <div key={q.quotaId || q.quotaName} className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
                  <p className="text-[11px] text-dark-500 truncate" title={q.quotaName}>{q.quotaName}</p>
                  <p className="text-lg font-mono text-dark-100 mt-0.5">
                    {q.gpuUsed}<span className="text-dark-500 text-sm"> / {q.gpuTotal}</span>
                  </p>
                  {q.gpuTotal > 0 && (
                    <div className="mt-1.5 h-1.5 rounded-full bg-dark-700 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${pct >= 90 ? 'bg-red-500' : pct >= 70 ? 'bg-amber-500' : 'bg-emerald-500'}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  )}
                  <p className="text-[11px] text-dark-500 mt-1.5">
                    CPU {q.cpuUsed ?? '—'}/{q.cpuTotal ?? '—'} · 内存 {fmtGiB(q.memUsedGiB)}/{fmtGiB(q.memTotalGiB)}
                  </p>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 实时利用率（云监控）*/}
      {/*
        首屏骨架：数据没到之前先摆出同样形状的占位块。
        之前这里是 `{live?.ok && ...}` —— 没数据整块不渲染，
        数据回来才突然出现，用户看到的是布局跳一下 + 内容闪一下。
      */}
        <div className="min-h-[320px]" data-testid="live-slot">
        {!liveFresh && (
        <section className="glass rounded-xl p-5">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Bar className="h-4 w-24" />
              <Bar className="h-4 w-14" />
            </div>
            <Bar className="h-6 w-20" />
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-3">
            {Array.from({ length: 4 }).map((_, i) => <MetricCardSkeleton key={i} />)}
          </div>
          <TableSkeleton rows={6} cols={4} />
        {!liveLoading && <p className="mt-2 text-[11px] text-dark-500">暂无实时数据（采集失败或未配置凭证）</p>}
        </section>
      )}

      {live?.ok && liveFresh && (
        <section className="glass rounded-xl p-5">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-dark-200">实时利用率</h2>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                云监控
              </span>
              {live.cached && <span className="text-[10px] text-dark-600">缓存</span>}
              {live.credential && (
                <span className="text-[10px] text-dark-600 font-mono">{live.credential.accessKeyIdMasked}</span>
              )}
            </div>
            <button
              onClick={() => void loadLive(true)}
              disabled={liveLoading}
              className="text-[11px] px-2 py-1 rounded border border-dark-700 text-dark-400 hover:text-dark-200 disabled:opacity-50"
            >
              {liveLoading ? '采集中…' : '强制刷新'}
            </button>
          </div>

          {live.stale && (
            <p className="text-[11px] text-amber-300/90 mb-1.5" data-testid="live-stale">
              ⚠ 数据陈旧：最新采样点距今 <span className="font-mono">{live.dataAgeMinutes ?? '—'}</span> 分钟
              {live.thresholdMinutes != null && (<> （超过阈值 <span className="font-mono">{live.thresholdMinutes}</span> 分钟）</>)}
              —— 可能时区或采集异常，请确认后再据此决策
            </p>
          )}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
              <p className="text-[11px] text-dark-500">配额利用率</p>
              <p className={`text-lg font-mono mt-0.5 ${
                (live.utilizationPercent ?? 0) < 60 ? 'text-amber-300' : 'text-emerald-300'
              }`}>{live.utilizationPercent?.toFixed(1) ?? '—'}%</p>
            </div>
            <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
              <p className="text-[11px] text-dark-500">已分配 / 总量</p>
              <p className="text-lg font-mono text-dark-100 mt-0.5">
                {live.allocatedCards ?? '—'}
                <span className="text-dark-500 text-sm"> / {live.totalCards ?? '—'}</span>
              </p>
            </div>
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5">
              <p className="text-[11px] text-red-300/80" title="最近一次采样窗口内 GPU 使用率为 0 的卡（不是 MFU）；无采样时显示 —">最近采样 0% 的卡</p>
              <p className="text-lg font-mono text-red-300 mt-0.5">
                {live.summary?.sampledCards === 0 ? '—' : (live.waste?.zeroUtilCards ?? '—')}
                <span className="text-xs text-red-300/60 ml-1">
                  /{live.summary?.sampledCards ?? '—'}
                </span>
              </p>
            </div>
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5">
              <p className="text-[11px] text-amber-300/80">等效空转卡</p>
              <p className="text-lg font-mono text-amber-300 mt-0.5">{live.waste?.effectiveIdleCards ?? '—'}</p>
            </div>
          </div>

                      {live.nodes && live.nodes.length > 0 && (
              <div className="mt-3 space-y-2">
                <p data-testid="live-node-source" className="text-[10px] text-dark-600">
                  总卡：PAI 节点列表{live.nodeCapacityAt ? `（容量更新于 ${new Date(live.nodeCapacityAt).toLocaleString('zh-CN', { hour12: false })}）` : ''}；已申请/利用率：云监控 · 利用率为 GPU duty cycle（不是 MFU）
                </p>
                {live.nodes.map((n) => {
                  const util = n.avgUtilization; // number | null：无采样是 null，不能当 0
                  const sampled = Number(n.sampledCards) || 0;
                  const zeroCount = Number(n.zeroUtilCards) || 0;
                  return (
                    <div key={n.nodeId} className="text-[11px]">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-dark-400 w-40 truncate" title={n.nodeId}>
                          {n.nodeId.replace(/^lingj[a-z0-9]+-/, '…-')}
                        </span>
                        {util == null ? (
                          <span className="flex-1 min-w-[80px] text-dark-600 text-[10px]" title="无采样：不能当 0%">GPU 利用率 —（暂无采样）</span>
                        ) : (
                          <>
                            <div className="flex-1 min-w-[80px] h-1.5 rounded-full bg-dark-700 overflow-hidden">
                              <div
                                className={`h-full ${util < 40 ? 'bg-red-500' : util < 70 ? 'bg-amber-500' : 'bg-emerald-500'}`}
                                style={{ width: `${Math.min(100, util)}%` }}
                              />
                            </div>
                            <span className="w-14 text-right font-mono text-dark-400">{util.toFixed(1)}%</span>
                          </>
                        )}
                        <span className="text-[10px] text-dark-500 whitespace-nowrap">
                          {sampled === 0 ? '—' : `采样 ${sampled} 卡 · ${zeroCount} 卡 GPU 利用率为 0%`}
                        </span>
                      </div>
                      <div className="mt-0.5 pl-1">
                        <NodeCapacityLine node={n} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
      )}
        </div>

      {/* 每日使用趋势（TSDB 日聚合） */}
      <DailyUsageTrend quotaId={quota} pending={quotaLoading} />

      {/* 活跃工作负载 + 最近作业（含已结束）：DLC 的 JobDrawer 稳定入口，不依赖归因表「有空转卡」 */}
      <AllWorkloadsSection
        rows={allWorkloads}
        loading={allWorkloadsLoading}
        error={allWorkloadsErr}
        onRefresh={() => { void loadAllWorkloads(); }}
        onOpenJob={setJobFor}
        onOpenDsw={setDetailFor}
        recentJobs={recentJobs}
        recentLoading={recentJobsLoading}
        recentError={recentJobsErr}
        onRefreshRecent={() => { void loadRecentJobs(); }}
        recentTotalCount={recentJobsTotal}
      />

      {/* 治理 / 归因 切换（概览与资产常显，不参与切换） */}
      <div ref={tabsRef} className="flex items-center gap-1 border-b border-dark-800">
        {([
          { key: 'govern' as const, label: '治理', hint: '自动治理 · 智能调度 · 管控策略' },
          { key: 'attrib' as const, label: '归因', hint: '资源预估 · 浪费归因 · 空转汇总' },
        ]).map((t) => (
          <button
            key={t.key}
            onClick={() => switchTab(t.key)}
            title={t.hint}
            className={`px-4 py-2 text-xs font-medium border-b-2 -mb-px transition-colors ${
              activeTab === t.key
                ? 'border-accent-500 text-accent-300'
                : 'border-transparent text-dark-500 hover:text-dark-300'
            }`}
          >{t.label}</button>
        ))}
      </div>

      <div hidden={activeTab !== 'govern'}><AllocationPlan /></div>
      <div hidden={activeTab !== 'govern'}><PriorityRulesCard quotaId={quota} /></div>

      {/* 自动治理：闲置自动停止 */}
      <section data-testid="gov-auto-culler" hidden={activeTab !== 'govern'} className="glass rounded-xl p-5 min-h-[120px]">
        {!quotaIsGp7v && (
          <p data-testid="v04-inline-gov-auto-culler" className="text-xs text-dark-300">v0.4 规则仅适用于 GP7V —— 当前配额（{selectedQuotaLabel}）不适用；自动治理只读，不展示 GP7V 结论。</p>
        )}
        <div hidden={!quotaIsGp7v}>
        <div className="flex items-start justify-between mb-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-dark-200">自动治理</h2>
            <p className="text-[11px] text-dark-600 mt-0.5">
              给实例配「闲置自动停止」—— 由阿里云侧执行，配错删掉即可，不涉及删实例
            </p>
          </div>
          <button
            onClick={() => void loadCullerStatus()}
            disabled={cullerBusy}
            className="flex-shrink-0 px-3 py-1.5 rounded-lg border border-dark-700 text-xs text-dark-400 hover:text-dark-200 disabled:opacity-50"
          >
            {cullerBusy ? '检查中…' : '检查覆盖'}
          </button>
        </div>

        {cullerStatus && (
          <>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] mb-3">
              <span className="text-dark-500">
                {cullerStatus.total} 个 DSW · 已配置 <span className="text-emerald-300">{cullerStatus.configured}</span> ·
                未配置 <span className={cullerStatus.unconfigured > 0 ? 'text-amber-300 font-semibold' : 'text-dark-500'}>{cullerStatus.unconfigured}</span>
                {cullerStatus.unconfiguredCards > 0 && (
                  <span className="text-amber-300"> （{cullerStatus.unconfiguredCards} 卡无保护）</span>
                )}
              </span>
            </div>

            <div className="flex flex-wrap items-end gap-2 mb-3">
              {[
                { k: 'cpu' as const, label: 'CPU%', w: 'w-14' },
                { k: 'gpu' as const, label: 'GPU%', w: 'w-14' },
                { k: 'minutes' as const, label: '分钟', w: 'w-16' },
              ].map((f) => (
                <label key={f.k} className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-dark-600">{f.label}</span>
                  <input
                    type="number" min={1} value={cullerPolicy[f.k]}
                    onChange={(e) => setCullerPolicy((p) => ({ ...p, [f.k]: Number(e.target.value) || 1 }))}
                    className={`${f.w} px-1.5 py-1 rounded bg-dark-800 border border-dark-700 text-[11px] text-dark-200 outline-none focus:border-sky-500/60`}
                  />
                </label>
              ))}
              <button
                onClick={() => void runBatchCuller(true)}
                disabled={cullerBusy}
                className="px-3 py-1 rounded border border-dark-700 text-[11px] text-dark-400 hover:text-dark-200 disabled:opacity-50"
              >干跑</button>
              {canOperate ? (
                <button
                  onClick={() => void runBatchCuller(false)}
                  disabled={cullerBusy || cullerStatus.unconfigured === 0}
                  className="px-3 py-1 rounded border border-emerald-500/40 bg-emerald-500/10 text-[11px] text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-40"
                >给未配置的 {cullerStatus.unconfigured} 个配置</button>
              ) : <span className="text-[10px] text-dark-600">下发策略需要运维权限</span>}
            </div>
          </>
        )}

        {cullerMsg && (
          <div className={`mb-2 rounded-lg border px-3 py-2 text-[11px] ${
            cullerMsg.ok ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
          }`}>{cullerMsg.text}</div>
        )}

        {cullerStatus && cullerStatus.unconfigured > 0 && (
          <div className="space-y-1 max-h-48 overflow-y-auto">
            {cullerStatus.items.filter((i) => !i.configured).map((i) => (
              <div key={i.instanceId} className="flex items-center justify-between text-[10px] text-dark-500 border-b border-dark-800/50 last:border-0 py-1">
                <span className="truncate max-w-[240px]" title={i.instanceId}>⚠️ {i.name || i.instanceId}</span>
                <span className="flex-shrink-0 font-mono">
                  {i.gpuCards} 卡 · {i.userName || '—'}
                </span>
              </div>
            ))}
          </div>
        )}
        </div>
      </section>

      {/* 资源需求预估 */}
      <section data-testid="gov-forecast" hidden={activeTab !== 'attrib'} className="glass rounded-xl p-5 min-h-[120px]">
        {!quotaIsGp7v && (
          <p data-testid="v04-inline-gov-forecast" className="text-xs text-dark-300">v0.4 规则仅适用于 GP7V —— 当前配额（{selectedQuotaLabel}）不适用；资源需求预估只读，不展示 GP7V 结论。</p>
        )}
        <div hidden={!quotaIsGp7v}>
        <div className="flex items-start justify-between mb-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-dark-200">资源需求预估</h2>
            <p className="text-[11px] text-dark-600 mt-0.5">
              用最近 60 分钟的利用率探索规格优化机会；结果需实测验证
            </p>
          </div>
          <button
            onClick={() => void loadForecast()}
            disabled={forecastBusy}
            className="flex-shrink-0 px-3 py-1.5 rounded-lg border border-dark-700 text-xs text-dark-400 hover:text-dark-200 disabled:opacity-50"
          >
            {forecastBusy ? '计算中…' : '生成预估'}
          </button>
        </div>

        {forecast && !forecast.ok && <p className="text-[11px] text-red-300">{forecast.error}</p>}

        {forecast?.headroom && (
          <>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2 mb-3">
              {[
                { label: '已分配', value: `${forecast.headroom.allocatedCards}/${forecast.headroom.totalCards}`, cls: 'text-dark-200' },
                { label: '配额未分配', value: `${forecast.headroom.freeCards} 卡`, cls: 'text-amber-300', hint: '不等于单节点可调度容量' },
                { label: '假设优化空间', value: `${forecast.headroom.reclaimableIfRightSized} 卡`, cls: 'text-emerald-300' },
                { label: '数据覆盖', value: `${Math.round(forecast.headroom.dataCoverage * 100)}%`, cls: 'text-dark-400', hint: '覆盖率低时预估不可信' },
              ].map((c) => (
                <div key={c.label} className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-2.5 py-1.5">
                  <p className="text-[10px] text-dark-600">{c.label}</p>
                  <p className={`text-sm font-mono ${c.cls}`}>{c.value}</p>
                  {c.hint && <p className="text-[9px] text-dark-700">{c.hint}</p>}
                </div>
              ))}
            </div>

            {forecast.tasks && forecast.tasks.length > 0 && (
              <div className="mb-3">
                <p className="text-[11px] text-dark-500 mb-1">待验证的优化候选（按估计差额排序）</p>
                <div className="overflow-x-auto">
                  <table className="w-full text-[11px]">
                    <thead>
                      <tr className="text-dark-600 border-b border-dark-700/60">
                        <th className="text-left py-1 pr-2 font-normal">任务</th>
                        <th className="text-right py-1 pr-2 font-normal">申请</th>
                        <th className="text-right py-1 pr-2 font-normal">实测</th>
                        <th className="text-right py-1 pr-2 font-normal">建议</th>
                        <th className="text-right py-1 font-normal">可省</th>
                      </tr>
                    </thead>
                    <tbody>
                      {forecast.tasks.map((t) => (
                        <tr key={t.workloadId} className="border-b border-dark-800/50 last:border-0">
                          <td className="py-1 pr-2 text-dark-300 truncate max-w-[220px]" title={t.name}>{t.name || t.workloadId}</td>
                          <td className="py-1 pr-2 text-right font-mono text-dark-400">{t.gpuCards}</td>
                          <td className="py-1 pr-2 text-right font-mono text-dark-400">{Math.round(t.steadyUtilization || 0)}%</td>
                          <td className="py-1 pr-2 text-right font-mono text-sky-300">{t.suggestedCards}</td>
                          <td className="py-1 text-right font-mono text-emerald-300">{t.wasteCards}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {forecast.users && forecast.users.length > 0 && (
              <div className="mb-2">
                <p className="text-[11px] text-dark-500 mb-1">按责任人</p>
                <div className="space-y-0.5">
                  {forecast.users.filter((u) => u.reclaimableCards > 0).map((u) => (
                    <div key={u.user} className="flex items-center justify-between text-[10px] text-dark-500 py-0.5">
                      <span className="truncate max-w-[200px]">{u.user || '未知'}</span>
                      <span className="font-mono">
                        申请 {u.requestedCards} → 估计 {u.effectiveCards} · 倍数 {u.overRequestRatio?.toFixed(1) ?? '—'}
                        <span className="text-amber-300 ml-2">估计差额 {u.reclaimableCards} 卡</span>
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {forecast.explanation && (
              <p className="text-[10px] text-dark-600 border-t border-dark-800 pt-1.5">
                口径：{forecast.explanation.method}；{forecast.explanation.target}。
                {forecast.explanation.limitation}
              </p>
            )}
          </>
        )}
        </div>
      </section>

      {/* 智能调度 */}
      <section data-testid="gov-schedule" hidden={activeTab !== 'govern'} className="glass rounded-xl p-5 min-h-[120px]">
        {!quotaIsGp7v && (
          <p data-testid="v04-inline-gov-schedule" className="text-xs text-dark-300">v0.4 规则仅适用于 GP7V —— 当前配额（{selectedQuotaLabel}）不适用；智能调度只读，不展示 GP7V 结论。</p>
        )}
        <div hidden={!quotaIsGp7v}>
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-dark-200">智能调度</h2>
            <span className="text-[11px] text-dark-600">
              不替代 PAI 调度器，只调整它的调度边界（释放闲置 / 停调度 / 清空节点）
            </span>
          </div>
          <button
            onClick={() => void genSchedule()}
            disabled={scheduleLoading}
            className="px-3 py-1.5 rounded-lg bg-amber-500/20 border border-amber-500/40 text-xs text-amber-300 hover:bg-amber-500/30 disabled:opacity-50"
          >
            {scheduleLoading ? '计算中…' : '生成调度方案'}
          </button>
        </div>

        {schedule?.summary && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-dark-500 mb-3">
            <span>配额未分配 {schedule.summary.freeCardsNow == null ? '未知' : `${schedule.summary.freeCardsNow} 卡`}</span>
            <span>闲置实例 {schedule.summary.idleWorkloads} 个（{schedule.summary.idleCards} 卡）</span>
            <span>队列 {schedule.summary.queueLength == null ? '未核全' : `${schedule.summary.queueLength} 个`}</span>
            <span className={(schedule.summary.blockedByFragmentation ?? 0) > 0 ? 'text-amber-300' : ''}>
              碎片化阻塞 {schedule.summary.blockedByFragmentation == null ? '待核实' : `${schedule.summary.blockedByFragmentation} 个`}
            </span>
            {(schedule.summary.unreleasableIdleCards ?? 0) > 0 && (
              <span className="text-amber-300" title="DLC 训练任务的空转卡：停了会丢训练进度，只能观测不能自动释放">
                DLC 空转 {schedule.summary.unreleasableIdleCards} 卡（{schedule.summary.unreleasableWorkloads} 个任务，不可自动停）
              </span>
            )}
          </div>
        )}

        {schedule?.allocation && (
          <p className="mb-2 text-[11px] text-dark-500">
            配置读回：{schedule.allocation.queueStrategy || '排队策略未知'} · {schedule.allocation.allocationStrategy || '分配策略未知'}
            {' · '}闲时借用{schedule.allocation.idleBorrowing == null ? '未知' : schedule.allocation.idleBorrowing ? '开启' : '关闭'}
            {' · '}本配额抢占{schedule.allocation.selfPreemption == null ? '未知' : schedule.allocation.selfPreemption ? '开启' : '关闭'}
          </p>
        )}
        {!!schedule?.queue?.length && (
          <ul className="mb-3 space-y-1 text-xs text-dark-400" aria-label="已识别的排队任务">
            {schedule.queue.map((task) => (
              <li key={task.taskId} className="break-words">
                {task.name || task.taskId} · {task.needCards ?? '—'} 卡
                {task.position != null ? ` · 位置 ${task.position}` : ''} · {task.reason || task.code || 'PAI 暂未返回排队原因'}
              </li>
            ))}
          </ul>
        )}
        {schedule?.warnings?.map((w, i) => (
          <p key={i} className="text-[11px] text-amber-300/80 mb-1">{w}</p>
        ))}

        {schedule && !schedule.ok && <p className="text-[11px] text-red-300">{schedule.error}</p>}

        {execMsg && (
          <div className={`mb-2 rounded-lg border px-3 py-2 text-[11px] ${
            execMsg.ok ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
          }`}>{execMsg.text}</div>
        )}

        {schedule?.ok && (schedule.plans?.length ?? 0) === 0 && (
          <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
            <p className="text-[11px] text-dark-400 mb-1">当前没有可执行的调度方案</p>
            <ul className="text-[10px] text-dark-500 space-y-0.5 list-disc pl-4">
              {schedule.summary?.idleWorkloads === 0 && <li>未发现达到停机复核条件的 DSW 实例</li>}
              {schedule.summary?.queueLength === 0 && <li>当前可见配额范围内没有识别到排队任务</li>}
              {(schedule.summary?.unreleasableIdleCards ?? 0) > 0 && (
                <li className="text-amber-300/80">
                  有 {schedule.summary?.unreleasableIdleCards} 张卡在 DLC 上空转 ——
                  训练任务停了会丢 checkpoint，所以不提供自动释放。要看细节请到 PAI 控制台。
                </li>
              )}
            </ul>
          </div>
        )}

        {schedule?.plans && schedule.plans.length > 0 && (
          <div className="space-y-2 max-h-[420px] overflow-y-auto">
            {schedule.plans.map((p) => {
              const isRec = p.id === schedule.recommended;
              const riskCls = p.risk === 'low' ? 'border-emerald-500/40 bg-emerald-500/5'
                : p.risk === 'high' ? 'border-red-500/40 bg-red-500/5'
                  : 'border-amber-500/40 bg-amber-500/5';
              const riskIcon = p.risk === 'low' ? '🟢' : p.risk === 'high' ? '🔴' : '🟡';
              return (
                <div key={p.id} className={`rounded-lg border px-3 py-2 ${riskCls} ${isRec ? 'ring-1 ring-amber-400/40' : ''}`}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-xs text-dark-200">
                        {riskIcon} {p.title}
                        {isRec && <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300">推荐</span>}
                      </p>
                      <p className="text-[10px] text-dark-500 mt-0.5">
                        腾 {p.freedCards} 卡
                        {p.unblocks && p.unblocks.length > 0 && ` · ${p.unblocks.length} 个任务满足模拟卡数条件`}
                        {p.affectedWorkloads && ` · 影响 ${p.affectedWorkloads.length} 个任务`}
                        {' · '}回滚：{p.rollback}
                      </p>
                    </div>
                    <div className="flex gap-1.5 flex-shrink-0">
                      <button
                        onClick={() => void execPlan(p, true)}
                        className="text-[10px] px-2 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-dark-200"
                      >干跑</button>
                      {canOperate ? (
                        <button
                          onClick={() => void execPlan(p, false)}
                          className={`text-[10px] px-2 py-0.5 rounded border ${
                            p.risk === 'high'
                              ? 'border-red-500/40 text-red-300 hover:bg-red-500/20'
                              : 'border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/20'
                          }`}
                        >执行</button>
                      ) : <span className="text-[10px] text-dark-600">执行需运维权限</span>}
                    </div>
                  </div>
                  <ul className="mt-1 space-y-0.5">
                    {p.reasons.map((r, i) => (
                      <li key={i} className="text-[10px] text-dark-500">· {r}</li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        )}
        </div>
      </section>

      {/* 管控策略 + 日报 */}
      <section hidden={activeTab !== 'govern'} className="glass rounded-xl p-5">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <Settings2 className="w-4 h-4 text-sky-400" />
            <h2 className="text-sm font-semibold text-dark-200">管控策略</h2>
            <span className="text-[11px] text-dark-600">分级阈值 + 每日清单（不需要写权限）</span>
          </div>
        </div>

        {policy ? (
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-dark-500">提示（h）</span>
              <input type="number" min={0} value={policy.warnHours}
                onChange={(e) => void savePolicy({ ...policy, warnHours: Number(e.target.value) || 0 })}
                className="w-20 px-2 py-1.5 rounded-lg bg-dark-800 border border-dark-700 text-sm text-dark-200 outline-none focus:border-sky-500/60" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-dark-500">需确认（h）</span>
              <input type="number" min={0} value={policy.alertHours}
                onChange={(e) => void savePolicy({ ...policy, alertHours: Number(e.target.value) || 0 })}
                className="w-20 px-2 py-1.5 rounded-lg bg-dark-800 border border-dark-700 text-sm text-dark-200 outline-none focus:border-sky-500/60" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-dark-500">建议停（h）</span>
              <input type="number" min={0} value={policy.criticalHours}
                onChange={(e) => void savePolicy({ ...policy, criticalHours: Number(e.target.value) || 0 })}
                className="w-20 px-2 py-1.5 rounded-lg bg-dark-800 border border-dark-700 text-sm text-dark-200 outline-none focus:border-sky-500/60" />
            </label>
            <label className="flex items-center gap-1.5 pb-2">
              <input type="checkbox" checked={policy.onlyDsw}
                onChange={(e) => void savePolicy({ ...policy, onlyDsw: e.target.checked })} />
              <span className="text-[11px] text-dark-400">只统计 DSW</span>
            </label>
            <label className="flex items-center gap-1.5 pb-2">
              <input type="checkbox" checked={policy.enabled}
                onChange={(e) => void savePolicy({ ...policy, enabled: e.target.checked })} />
              <span className="text-[11px] text-dark-400">启用</span>
            </label>
            <div className="flex-1" />
            <button onClick={() => void genDigest()} disabled={digestLoading}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-500/20 border border-sky-500/40 text-xs text-sky-300 hover:bg-sky-500/30 disabled:opacity-50">
              <FileText className="w-3.5 h-3.5" />
              {digestLoading ? '生成中…' : '生成日报'}
            </button>
          </div>
        ) : <p className="text-[11px] text-dark-500">加载策略中…</p>}

        {digest && !digest.ok && (
          <p className="mt-3 text-[11px] text-red-300">{digest.error || '生成失败'}</p>
        )}

        {digest?.ok && (
          <div className="mt-3">
            <div className="flex items-center justify-between mb-1.5">
              <span className={`text-[11px] ${
                digest.level === 'critical' ? 'text-red-300' : digest.level === 'alert' ? 'text-amber-300' : 'text-emerald-300'
              }`}>{digest.title}</span>
              <div className="flex items-center gap-2">
                <input value={webhook} onChange={(e) => setWebhook(e.target.value)}
                  placeholder="Webhook 地址（飞书/钉钉/企微，可选）"
                  className="w-56 px-2 py-1 rounded border border-dark-700 bg-dark-800 text-[11px] text-dark-300 outline-none focus:border-sky-500/60" />
                <button onClick={() => void pushDigest()} disabled={!webhook.trim()}
                  className="px-2 py-1 rounded border border-dark-700 text-[11px] text-dark-400 hover:text-dark-200 disabled:opacity-40">
                  <Send className="w-3 h-3 inline mr-1" />推送
                </button>
                <button onClick={() => void navigator.clipboard?.writeText(digest.markdown || '')}
                  className="px-2 py-1 rounded border border-dark-700 text-[11px] text-dark-400 hover:text-dark-200">
                  复制
                </button>
              </div>
            </div>
            {pushMsg && (
              <p className={`text-[11px] mb-1 ${pushMsg.ok ? 'text-emerald-300' : 'text-red-300'}`}>{pushMsg.text}</p>
            )}
            {/*
              日报是 markdown（表格/标题/链接），必须渲染而不是当源码贴。
              用 utils/markdown.ts 的统一入口：marked 解析 + DOMPurify 净化，
              排版交给 index.css 的 .markdown-body（表格边框、标题层级都在那儿）。
            */}
            <div
              className="markdown-body max-h-80 overflow-auto rounded-lg border border-dark-700/60 bg-dark-900/60 p-3 text-[11px] leading-relaxed"
              dangerouslySetInnerHTML={{ __html: renderMarkdownToHtml(digest.markdown || '') }}
            />
          </div>
        )}
      </section>

      {/* 日报历史（落库后的列表，点开看 markdown） */}
      <ReportHistory quotaId={quota} pending={quotaLoading} />

      {/* 浪费归因 */}
      <section hidden={activeTab !== 'attrib'} className="glass rounded-xl p-5">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-dark-200">浪费归因</h2>
            <span className="text-[10px] text-dark-600">
              把「哪张卡空转」接到「谁的哪个任务」
            </span>
            {attr?.cached && <span className="text-[10px] text-dark-600">缓存</span>}
          </div>
          <button
            onClick={() => void loadAttribution()}
            disabled={attrLoading}
            className="text-[11px] px-2.5 py-1 rounded border border-dark-700 text-dark-400 hover:text-dark-200 disabled:opacity-50"
          >
            {attrLoading ? '归因中（约 4 秒）…' : attr ? '重新归因' : '开始归因'}
          </button>
        </div>

        {attrLoading && (
          <div className="space-y-2">
            <Bar className="h-2.5 w-48" />
            <TableSkeleton rows={5} cols={4} />
            <p className="text-[10px] text-dark-600">正在读取节点 Pod 与卡号映射（约 4 秒）…</p>
          </div>
        )}

        {!attr && !attrLoading && (
          <p className="text-[11px] text-dark-500">
            点「开始归因」—— 会读取每台节点上的 Pod 与卡号映射，把 0% 的卡对应到具体工作负载和人。
            一次约 14 个上游请求，耗时 4 秒左右。
          </p>
        )}

        {attr && !attr.ok && (
          <p className="text-[11px] text-red-300">{attr.error || '归因失败'}</p>
        )}

        {attr?.ok && (
          <div className="space-y-4">
            {attr.stale && (
              <p className="text-[11px] text-amber-300/90 mb-1.5" data-testid="attribution-stale">
                ⚠ 数据陈旧：最新采样点距今 <span className="font-mono">{attr.dataAgeMinutes ?? "—"}</span> 分钟
                {attr.thresholdMinutes != null && (<> （超过阈值 <span className="font-mono">{attr.thresholdMinutes}</span> 分钟）</>)}
                {attr.latestSampleAt && (<> （<span className="font-mono">{attr.latestSampleAt}</span>）</>)}                —— 可能时区或采集异常，请确认后再据此决策
              </p>
            )}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5">
                <p className="text-[11px] text-red-300/80">空转卡</p>
                <p className="text-lg font-mono text-red-300 mt-0.5">
                  {attr.summary?.idleCards ?? '—'}<span className="text-xs text-red-300/60 ml-1">/{attr.summary?.totalCards ?? '—'}</span>
                </p>
              </div>
              <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
                <p className="text-[11px] text-dark-500">已归因</p>
                <p className="text-lg font-mono text-dark-100 mt-0.5">{attr.summary?.attributedCards ?? '—'}</p>
              </div>
              <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
                <p className="text-[11px] text-dark-500">涉及工作负载</p>
                <p className="text-lg font-mono text-dark-100 mt-0.5">{attr.summary?.workloadsWithIdle ?? '—'}</p>
              </div>
              <div className="rounded-lg border border-dark-700/60 bg-dark-800/40 px-3 py-2.5">
                <p className="text-[11px] text-dark-500">按人（空转卡）</p>
                <p className="text-sm font-mono text-dark-200 mt-0.5 truncate">
                  {attr.byUser?.filter((u) => u.idleCards > 0).slice(0, 2).map((u) => `${u.userName.split('@')[0].slice(-8)}:${u.idleCards}`).join(' · ') || '—'}
                </p>
              </div>
            </div>

            {/* 按人 */}
            {attr.byUser && attr.byUser.some((u) => u.idleCards > 0) && (
              <div>
                <p className="text-[11px] text-dark-500 mb-1.5">按人</p>
                <div className="space-y-1">
                  {attr.byUser.filter((u) => u.idleCards > 0).map((u) => (
                    <div key={u.userName} className="flex items-center gap-2 text-[11px]">
                      <span className="text-dark-400 w-52 truncate" title={u.userName}>{u.userName}</span>
                      <div className="flex-1 h-1.5 rounded-full bg-dark-700 overflow-hidden">
                        <div className="h-full bg-red-500" style={{ width: `${Math.min(100, (u.idleCards / Math.max(1, attr.summary?.idleCards ?? 1)) * 100)}%` }} />
                      </div>
                        <span className="w-32 text-right font-mono text-red-300">{u.idleCards} 空转 / {u.sampledCards} 采样（{u.sampledCards > 0 ? `${Math.round((u.idleCards / u.sampledCards) * 100)}%` : "—"}）</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 按工作负载 */}
            {attr.byWorkload && attr.byWorkload.filter((w) => w.idleCards > 0).length > 0 && (
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <p className="text-[11px] text-dark-500">按工作负载（只列有空转卡的）</p>
                  {selected.size > 0 && (
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] text-dark-400">已选 {selected.size} 个</span>
                      {!canOperate && <span className="text-[10px] text-dark-600">批量停/启需要运维权限</span>}
                      {canOperate && (<>
                      <button
                        onClick={() => void runBatch('stop')}
                        disabled={batching}
                        className="px-2 py-0.5 rounded border border-red-500/40 bg-red-500/10 text-[10px] text-red-300 hover:bg-red-500/20 disabled:opacity-50"
                      >{batching ? '执行中…' : '批量停止'}</button>
                      <button
                        onClick={() => void runBatch('start')}
                        disabled={batching}
                        className="px-2 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-[10px] text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
                      >批量启动</button>
                      </>)}
                      <button
                        onClick={() => setSelected(new Set())}
                        className="px-2 py-0.5 rounded border border-dark-700 text-[10px] text-dark-500 hover:text-dark-300"
                      >清空</button>
                    </div>
                  )}
                </div>
                  <IdleSummaryLine rows={attr.byWorkload ?? []} summary={attr.summary} />
                {batchMsg && (
                  <p className={`text-[10px] mb-1.5 ${batchMsg.ok ? 'text-emerald-300' : 'text-amber-300'}`}>{batchMsg.text}</p>
                )}
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-dark-500 border-b border-dark-700/60">
                        <th className="w-6 py-1.5 pr-1">
                          <input
                            type="checkbox"
                            aria-label="全选可操作实例"
                            className="cursor-pointer"
                            checked={(() => {
                              const rows = (attr.byWorkload ?? []).filter((w) => w.idleCards > 0 && w.workloadType === 'dsw');
                              return rows.length > 0 && rows.every((w) => selected.has(w.workloadId));
                            })()}
                            onChange={(e) => {
                              const rows = (attr.byWorkload ?? []).filter((w) => w.idleCards > 0 && w.workloadType === 'dsw');
                              setSelected(e.target.checked ? new Set(rows.map((w) => w.workloadId)) : new Set());
                            }}
                          />
                        </th>
                        <th className="text-left py-1.5 pr-3 font-normal">工作负载</th>
                        <th className="text-left py-1.5 pr-3 font-normal">类型</th>
                        <th className="text-right py-1.5 pr-3 font-normal" title="采样卡 = 本次采样到数据的卡数；空转卡 = 其中利用率低于阈值的卡数">空转卡/采样卡</th>
                        <th className="text-right py-1.5 pr-3 font-normal" title="该工作负载的采样卡中，空转卡所占比例">浪费率</th>
                        <th className="text-right py-1.5 pr-3 font-normal" title="云监控 GPU 设备使用率（duty cycle）均值；不是 MFU">GPU 设备使用率均值</th>
                        <th className="text-left py-1.5 pr-3 font-normal">用户</th>
                        <th className="text-right py-1.5 font-normal">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...attr.byWorkload].filter((w) => w.idleCards > 0)
                        .sort((a, b) => b.idleCards - a.idleCards || a.workloadId.localeCompare(b.workloadId))
                        .map((w) => (
                        <tr key={w.workloadId} className="border-b border-dark-800/60 last:border-0">
                          <td className="py-1.5 pr-1">
                            <input
                              type="checkbox"
                              aria-label={`选择 ${w.workloadName || w.workloadId}`}
                              className="cursor-pointer"
                              disabled={w.workloadType !== 'dsw'}
                              checked={selected.has(w.workloadId)}
                              onChange={(e) => {
                                const next = new Set(selected);
                                if (e.target.checked) next.add(w.workloadId); else next.delete(w.workloadId);
                                setSelected(next);
                              }}
                            />
                          </td>
                          <td className="py-1.5 pr-3 text-dark-300 truncate max-w-[240px]" title={w.workloadId}>{w.workloadName || w.workloadId}</td>
                          <td className="py-1.5 pr-3">
                            <span className={`px-1.5 py-0.5 rounded text-[10px] ${w.workloadType === 'dlc' ? 'bg-purple-500/20 text-purple-300' : 'bg-sky-500/20 text-sky-300'}`}>
                              {w.workloadType?.toUpperCase()}
                            </span>
                          </td>
                              <td className="py-1.5 pr-3 text-right font-mono text-red-300">
                                {w.idleCards}/{w.sampledCards}
                                {w.idleCards > 0 && w.idleCards === w.sampledCards && (
                                  <span
                                    className="ml-1 px-1 py-0.5 rounded text-[9px] bg-red-500/20 text-red-300 align-middle"
                                    title="该工作负载采样到的卡全部空转"
                                  >全空</span>
                                )}
                              </td>
                            <td className="py-1.5 pr-3 text-right font-mono text-amber-300">
                              {w.sampledCards > 0 ? `${Math.round((w.idleCards / w.sampledCards) * 100)}%` : '—'}
                            </td>
                          <td className="py-1.5 pr-3 text-right font-mono text-dark-500">{w.avgUtilization == null ? '—' : `${w.avgUtilization}%`}</td>
                          <td className="py-1.5 pr-3 text-dark-400 truncate max-w-[160px]" title={w.userName}>{w.userName || '—'}</td>
                          <td className="py-1.5 text-right whitespace-nowrap">
                            <button
                              onClick={() => (w.workloadType === 'dsw' ? setDetailFor(w.workloadId) : setJobFor(w.workloadId))}
                              title={w.workloadType === 'dsw' ? '实例详情与操作' : '训练任务详情（事件/指标，不含停止）'}
                              className="text-[10px] px-2 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-sky-300 hover:border-sky-500/40 mr-1"
                            >
                              详情
                            </button>
                            <button
                              onClick={() => void openPreview(w.workloadId)}
                              disabled={w.workloadType !== 'dsw'}
                              title={w.workloadType !== 'dsw' ? '训练任务（DLC）不提供一键停止 —— 会丢训练进度' : ''}
                              className="text-[10px] px-2 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-red-300 hover:border-red-500/40 disabled:opacity-30 disabled:cursor-not-allowed"
                            >
                              停止
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 实例详情抽屉 */}
      {detailFor && (
        <InstanceDrawer
          instanceId={detailFor}
          onClose={() => setDetailFor('')}
          onActionDone={() => void loadLive(false, true)}
        />
      )}

      {/* 训练任务详情抽屉 */}
      {jobFor && <JobDrawer jobId={jobFor} onClose={() => setJobFor('')} />}

      {/* 停止预览弹窗 */}
      {previewFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4" onClick={() => { setPreviewFor(''); setPreview(null); }}>
          <div className="w-full max-w-lg rounded-xl border border-dark-700 bg-dark-900 p-5" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-dark-100">停止实例</h3>
            <p className="text-[11px] text-dark-500 mt-1 font-mono break-all">{previewFor}</p>

            {preview ? (
              <>
                <div className="mt-3 rounded-lg border border-dark-700/60 bg-dark-800/50 px-3 py-2">
                  <p className="text-[11px] text-dark-500">将要发出的请求</p>
                  <p className="text-[11px] font-mono text-dark-300 mt-0.5 break-all">
                    {preview.plan?.method} {preview.plan?.url}
                  </p>
                </div>

                {preview.current && (
                  <div className="mt-2 text-[11px] text-dark-400">
                    当前：{preview.current.status} · {preview.current.gpuType} · {preview.current.gpuCount} 卡 · {preview.current.cpuCount} 核
                  </div>
                )}

                {preview.currentError?.permission && (
                  <div className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2">
                    <p className="text-[11px] text-amber-300">权限不足</p>
                    <p className="text-[11px] text-amber-200/80 mt-0.5">{preview.currentError.permission.hint}</p>
                  </div>
                )}

                {preview.warning && (
                  <p className="mt-2 text-[11px] text-dark-500">{preview.warning}</p>
                )}

                {actionMsg && (
                  <div className={`mt-2 rounded-lg border px-3 py-2 text-[11px] ${
                    actionMsg.ok ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300' : 'border-red-500/30 bg-red-500/10 text-red-300'
                  }`}>{actionMsg.text}</div>
                )}

                <div className="mt-4 flex justify-end gap-2">
                  <button
                    onClick={() => { setPreviewFor(''); setPreview(null); setActionMsg(null); }}
                    className="px-3 py-1.5 rounded-lg border border-dark-700 text-xs text-dark-400 hover:text-dark-200"
                  >取消</button>
                  <button
                    onClick={() => void doStop(previewFor)}
                    disabled={acting}
                    className="px-3 py-1.5 rounded-lg bg-red-500/20 border border-red-500/40 text-xs text-red-300 hover:bg-red-500/30 disabled:opacity-50"
                  >{acting ? '执行中…' : '确认停止'}</button>
                </div>
              </>
            ) : (
              <p className="mt-3 text-[11px] text-dark-500">生成预览中…</p>
            )}
          </div>
        </div>
      )}

      {/* 空转汇总 */}
      {fullyIdle.length > 0 && (
        <section hidden={activeTab !== 'attrib'} className="glass rounded-xl p-5 border border-red-500/20">
          <div className="flex items-start gap-3">
            <TrendingDown className="w-5 h-5 text-red-400 flex-shrink-0 mt-0.5" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-dark-200">
                {fullyIdleCards} 张卡全天未使用
                <span className="ml-2 text-xs font-normal text-dark-500">由 {fullyIdle.length} 个实例占用</span>
              </h2>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {fullyIdle.map((i) => (
                  <span key={i.instanceId} className="text-[11px] px-2 py-0.5 rounded border border-red-500/40 bg-red-500/10 text-red-300 font-mono">
                    {i.name || i.instanceId} · {i.cards}卡
                  </span>
                ))}
              </div>
              <p className="text-[11px] text-dark-500 mt-2">
                这些实例 24 小时内每个分钟样本的 GPU 利用率都是 0% —— 占着卡但一次都没算。
              </p>
            </div>
          </div>
        </section>
      )}

      {/* ② 节点表：优先用导入的 state（含 CPU/内存明细），没有就用实时采集的节点数据 */}
      {nodes.length === 0 && (
        <div className="min-h-[360px]" data-testid="live-nodes-slot">
          {live?.ok && liveFresh && (live.nodes?.length ?? 0) > 0 ? (
        <section className="glass rounded-xl p-5 min-h-[340px]">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-dark-200">节点（{live.nodes?.length} 台）</h2>
            <span className="text-[11px] text-dark-600">总卡：PAI 节点列表；已申请/利用率：云监控{live.nodeCapacityAt ? `；容量更新于 ${new Date(live.nodeCapacityAt).toLocaleString('zh-CN', { hour12: false })}` : ''}</span>
          </div>
          <p data-testid="node-op-note-live" className="text-[10px] text-dark-600 mb-2">
            {selectedQuotaIsEcs ? '当前配额为 ECS 资源，停调度 / 恢复 / 清空仅支持 PAI 节点，此处不适用。' : '停调度 / 恢复 / 清空仅作用于当前配额下的 PAI 节点，不影响其他配额。'}
          </p>
          {nodeMsg && (
            <p className={`mb-2 text-[11px] ${nodeMsg.ok ? 'text-emerald-300' : 'text-amber-300'}`}>{nodeMsg.text}</p>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-dark-500 border-b border-dark-700/60">
                  <th className="text-left py-2 pr-3 font-normal">节点</th>
                  <th className="text-right py-2 pr-3 font-normal" title={NODE_CAPACITY_TITLE}>总卡</th>
                  <th className="text-right py-2 pr-3 font-normal" title="云监控 allocatedCards（已申请/调度量）；不是利用率">已申请</th>
                  <th className="text-right py-2 pr-3 font-normal" title="未申请 = 总卡 - 已申请；不代表可立即调度">未申请</th>
                  <th className="text-right py-2 pr-3 font-normal" title="云监控 GPU 设备使用率（duty cycle）的卡级均值；不是 MFU">GPU 设备使用率均值</th>
                  <th className="text-right py-2 pr-3 font-normal" title="最近一次采样 GPU 使用率为 0 的卡；无采样显示 —">0% 利用率卡</th>
                  <th className="text-right py-2 font-normal">调度管控</th>
                </tr>
              </thead>
              <tbody>
                {(live.nodes || []).map((n) => {
                  const util = n.avgUtilization; // number | null：无采样是 null，不能当 0
                  const cap = capacityParts(n);
                  return (
                    <tr key={n.nodeId} className="border-b border-dark-800/60 last:border-0">
                      <td className="py-2 pr-3 font-mono text-dark-300 truncate max-w-[280px]" title={n.nodeId}>
                        {n.nodeId.replace(/^lingj[a-z0-9]+-/, '…-')}
                      </td>
                      <td className="py-2 pr-3 text-right font-mono text-dark-300">{cap.totalText}</td>
                      <td className="py-2 pr-3 text-right font-mono text-dark-300">{cap.allocText}</td>
                      <td className={`py-2 pr-3 text-right font-mono ${cap.mismatch ? 'text-amber-300/80' : 'text-dark-300'}`} title={cap.mismatch ? '已申请超过总卡：数据不一致' : NODE_CAPACITY_TITLE}>{cap.remainText}</td>
                      <td className="py-2 pr-3 text-right">
                        {util == null ? (
                          <span className="font-mono text-dark-500" title="无采样：不能当 0%">—（暂无采样）</span>
                        ) : (
                          <div className="flex items-center justify-end gap-2">
                            <div className="w-16 h-1.5 rounded-full bg-dark-700 overflow-hidden">
                              <div className={`h-full ${util < 40 ? 'bg-red-500' : util < 70 ? 'bg-amber-500' : 'bg-emerald-500'}`} style={{ width: `${Math.min(100, util)}%` }} />
                            </div>
                            <span className="font-mono text-dark-400 w-12 text-right">{util.toFixed(1)}%</span>
                          </div>
                        )}
                      </td>
                      <td className={`py-2 pr-3 text-right font-mono ${n.zeroUtilCards > 0 ? 'text-red-300' : 'text-dark-600'}`}>{n.sampledCards === 0 ? '—' : n.zeroUtilCards}</td>
                      <td className="py-2 text-right whitespace-nowrap">
                        {canOperate ? (quotaNodeOpBlocked ? (
                          <span data-testid="node-op-blocked" title={quotaNodeOpBlocked} className="text-[10px] text-dark-500">{selectedQuotaIsEcs ? '该节点类型不支持' : quotaNodeOpBlocked}</span>
                        ) : (<>
                        <button
                          disabled={nodeBusy === `${n.nodeId}:Cordon`}
                          onClick={() => void doNodeOp(n.nodeId, 'Cordon')}
                          title="不再派新任务到该节点（已在跑的继续）"
                          className="text-[10px] px-1.5 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-amber-300 disabled:opacity-40 mr-1"
                        >停调度</button>
                        <button
                          disabled={nodeBusy === `${n.nodeId}:Uncordon`}
                          onClick={() => void doNodeOp(n.nodeId, 'Uncordon')}
                          title="重新允许任务调度到该节点"
                          className="text-[10px] px-1.5 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-emerald-300 disabled:opacity-40 mr-1"
                        >恢复</button>
                        <button
                          disabled={nodeBusy === `${n.nodeId}:Drain`}
                          onClick={() => void doNodeOp(n.nodeId, 'Drain')}
                          title="驱逐该节点上的 Pod（会中断正在跑的任务，需手输节点名确认）"
                          className="text-[10px] px-1.5 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-red-300 disabled:opacity-40"
                        >清空</button>
                        </>)) : <span className="text-[10px] text-dark-600">需要运维权限</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
          ) : (
            <section className="glass rounded-xl p-5 min-h-[340px]">
              <div className="flex items-center justify-between mb-3">
                <h2 className="text-sm font-semibold text-dark-200">节点</h2>
              </div>
              {liveLoading ? <TableSkeleton rows={3} cols={5} /> : <p className="text-[11px] text-dark-500">暂无节点数据</p>}
            </section>
          )}
        </div>
      )}

      {nodes.length > 0 && (
        <section className="glass rounded-xl p-5">
          <h2 className="text-sm font-semibold text-dark-200 mb-3">节点（{nodes.length} 台）</h2>
          <p data-testid="node-op-note-console" className="text-[10px] text-dark-600 mb-2">
            {selectedQuotaIsEcs ? '当前配额为 ECS 资源，停调度 / 恢复 / 清空仅支持 PAI 节点，此处不适用。' : '停调度 / 恢复 / 清空仅作用于当前配额下的 PAI 节点，不影响其他配额。'}
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-dark-500 border-b border-dark-700/60">
                  <th className="text-left py-2 pr-3 font-normal">节点</th>
                  <th className="text-left py-2 pr-3 font-normal">卡型</th>
                  <th className="text-right py-2 pr-3 font-normal">GPU 用量</th>
                  <th className="text-right py-2 pr-3 font-normal">空闲</th>
                  <th className="text-right py-2 pr-3 font-normal">CPU</th>
                  <th className="text-right py-2 pr-3 font-normal">内存</th>
                  <th className="text-right py-2 pr-3 font-normal">任务</th>
                  <th className="text-right py-2 font-normal">调度管控</th>
                </tr>
              </thead>
              <tbody>
                {nodes.map((n) => {
                  const free = Math.max(0, (n.gpuAvailable ?? n.gpuTotal ?? 0) - (n.gpuUsed ?? 0));
                  const pct = n.gpuTotal > 0 ? Math.round((n.gpuUsed / n.gpuTotal) * 100) : 0;
                  return (
                    <tr key={n.node} className="border-b border-dark-800/60 last:border-0">
                      <td className="py-2 pr-3 font-mono text-dark-300 truncate max-w-[260px]" title={n.node}>
                        {n.node.replace(/^lingj[a-z0-9]+-/, '…-')}
                      </td>
                      <td className="py-2 pr-3 text-dark-400">{n.gpuType || '—'}</td>
                      <td className="py-2 pr-3 text-right">
                        <span className="font-mono text-dark-200">{n.gpuUsed}/{n.gpuTotal}</span>
                        <div className="mt-1 h-1 rounded-full bg-dark-700 overflow-hidden">
                          <div className={`h-full ${pct >= 95 ? 'bg-red-500' : pct >= 70 ? 'bg-amber-500' : 'bg-emerald-500'}`} style={{ width: `${pct}%` }} />
                        </div>
                      </td>
                      <td className={`py-2 pr-3 text-right font-mono ${free > 0 ? 'text-emerald-400' : 'text-dark-600'}`}>{free}</td>
                      <td className="py-2 pr-3 text-right font-mono text-dark-400">
                        {n.cpuUsed ?? '—'}/{n.cpuTotal ?? '—'}
                      </td>
                      <td className="py-2 pr-3 text-right font-mono text-dark-400">
                        {fmtGiB(n.memUsedGiB)}/{fmtGiB(n.memTotalGiB)}
                      </td>
                      <td className="py-2 pr-3 text-right text-dark-400">{n.tasks ?? '—'}</td>
                      <td className="py-2 text-right whitespace-nowrap">
                        {quotaNodeOpBlocked ? (
                          <span data-testid="node-op-blocked" title={quotaNodeOpBlocked} className="text-[10px] text-dark-500">{selectedQuotaIsEcs ? '该节点类型不支持' : quotaNodeOpBlocked}</span>
                        ) : (<>
                        <button
                          disabled={nodeBusy === `${n.node}:Cordon`}
                          onClick={() => void doNodeOp(n.node, 'Cordon')}
                          title="不再派新任务到该节点（已在跑的继续）"
                          className="text-[10px] px-1.5 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-amber-300 disabled:opacity-40 mr-1"
                        >停调度</button>
                        <button
                          disabled={nodeBusy === `${n.node}:Uncordon`}
                          onClick={() => void doNodeOp(n.node, 'Uncordon')}
                          title="重新允许任务调度到该节点"
                          className="text-[10px] px-1.5 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-emerald-300 disabled:opacity-40 mr-1"
                        >恢复</button>
                        <button
                          disabled={nodeBusy === `${n.node}:Drain`}
                          onClick={() => void doNodeOp(n.node, 'Drain')}
                          title="驱逐该节点上的 Pod（会中断正在跑的任务，需手输节点名确认）"
                          className="text-[10px] px-1.5 py-0.5 rounded border border-dark-700 text-dark-400 hover:text-red-300 disabled:opacity-40"
                        >清空</button>
                        </>)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* ④ 资源预检 */}
      {state?.available && (
        <section className="glass rounded-xl p-5">
          <div className="flex items-center gap-2 mb-3">
            <Send className="w-4 h-4 text-sky-400" />
            <h2 className="text-sm font-semibold text-dark-200">资源预检</h2>
            <span className="text-[11px] text-dark-600">提训练任务前先问一句：现在放得下吗</span>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            {[
              { k: 'cards' as const, label: 'GPU 卡数', unit: '卡' },
              { k: 'cpu' as const, label: 'vCPU', unit: '核' },
              { k: 'mem' as const, label: '内存', unit: 'GiB' },
            ].map((f) => (
              <label key={f.k} className="flex flex-col gap-1">
                <span className="text-[11px] text-dark-500">{f.label}</span>
                <input
                  type="number"
                  value={need[f.k]}
                  min={0}
                  onChange={(e) => setNeed((p) => ({ ...p, [f.k]: Number(e.target.value) || 0 }))}
                  className="w-28 px-2 py-1.5 rounded-lg bg-dark-800 border border-dark-700 text-sm text-dark-200 focus:border-sky-500/60 outline-none"
                />
              </label>
            ))}
            <button
              onClick={() => void runCheck()}
              disabled={checking}
              className="px-4 py-1.5 rounded-lg bg-sky-500/20 border border-sky-500/40 text-sky-300 text-xs hover:bg-sky-500/30 disabled:opacity-50"
            >
              {checking ? '检查中…' : '检查能否提交'}
            </button>
          </div>

          {result && (
            <div className={`mt-4 rounded-lg border px-3 py-3 ${
              result.ok ? 'border-emerald-500/30 bg-emerald-500/10' : 'border-amber-500/30 bg-amber-500/10'
            }`}>
              <p className={`text-sm font-medium ${result.ok ? 'text-emerald-300' : 'text-amber-300'}`}>
                {result.ok ? '✅ 现在可以提交' : '⏳ 需要排队'}
              </p>
              {(result.reasons || []).map((r, i) => (
                <p key={i} className="text-[11px] text-dark-400 mt-1 font-mono break-words">{r}</p>
              ))}
              {result.shortfall && (
                <p className="text-[11px] text-amber-300 mt-1">缺口：{result.shortfall}</p>
              )}
              {result.note && <p className="text-[11px] text-dark-500 mt-1">{result.note}</p>}
            </div>
          )}
        </section>
      )}

      {/* ③ 实例表 */}
      {instances.length > 0 && (
        <section className="glass rounded-xl p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-dark-200">实例（{instances.length} 个）</h2>
            <span className="text-[11px] text-dark-600">
              只有 DSW 且闲置 ≥ 2h 才会被建议释放（DLC 是训练中的任务，不算浪费）
            </span>
          </div>
          <div className="overflow-x-auto max-h-[520px] overflow-y-auto">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-dark-900/95 backdrop-blur">
                <tr className="text-dark-500 border-b border-dark-700/60">
                  <th className="text-left py-2 pr-3 font-normal">实例</th>
                  <th className="text-left py-2 pr-3 font-normal">类型</th>
                  <th className="text-right py-2 pr-3 font-normal">卡</th>
                  <th className="text-right py-2 pr-3 font-normal">CPU</th>
                  <th className="text-right py-2 pr-3 font-normal">内存</th>
                  <th className="text-left py-2 font-normal">状态</th>
                </tr>
              </thead>
              <tbody>
                {[...instances]
                  .sort((a, b) => (Number(b.idleMinutes) || 0) - (Number(a.idleMinutes) || 0))
                  .map((i) => {
                    const lv = idleLevel(i.idleMinutes);
                    return (
                      <tr key={i.instanceId} className="border-b border-dark-800/60 last:border-0 hover:bg-dark-800/30">
                        <td className="py-2 pr-3">
                          <p className="text-dark-300 truncate max-w-[220px]" title={`${i.name} · ${i.instanceId}`}>
                            {i.name || i.instanceId}
                          </p>
                          <p className="text-[10px] text-dark-600 font-mono">{i.instanceId}</p>
                        </td>
                        <td className="py-2 pr-3">
                          <span className={`px-1.5 py-0.5 rounded text-[10px] ${
                            i.type === 'DLC' ? 'bg-purple-500/20 text-purple-300' : 'bg-sky-500/20 text-sky-300'
                          }`}>{i.type}</span>
                        </td>
                        <td className="py-2 pr-3 text-right font-mono text-dark-300">{i.cards}</td>
                        <td className="py-2 pr-3 text-right font-mono text-dark-500">{i.cpuCores}</td>
                        <td className="py-2 pr-3 text-right font-mono text-dark-500">{fmtGiB(i.memGiB)}</td>
                        <td className="py-2">
                          {lv ? (
                            <span className={`px-1.5 py-0.5 rounded border text-[10px] ${lv.cls}`}>{lv.label}</span>
                          ) : (
                            <span className="text-[10px] text-dark-600">在算</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
