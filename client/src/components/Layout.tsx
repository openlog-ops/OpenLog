import { useState, useEffect, useRef, useCallback, Suspense } from 'react';
import { Outlet, NavLink, useNavigate, useLocation } from 'react-router-dom';
import { AssistantProvider } from '../contexts/AssistantContext';
import { useToast } from '../contexts/ToastContext';
import { apiFetch } from '../api/client';
import { containerToastGroup, dockerContainerLink } from '../utils/alertKeys';
import {
  LayoutDashboard,
  FileText,
  Brain,
  Activity,
  Settings,
  Menu,
  X,
  Terminal,
  Server,
  History,
  MessageSquare,
  Boxes,
  Layers,
  BookOpen,
  Cpu,
  Cloud,
} from 'lucide-react';
import clsx from 'clsx';
import GlobalStatusBar from './GlobalStatusBar';
import DemoBanner from './DemoBanner';
import { useDemoMode } from '../hooks/useDemoMode';
import { useRole, fetchAuthz } from '../hooks/useRole';
import { useUnseenResults } from '../hooks/useUnseenResults';
import { ROUTE_PERMISSIONS } from '../auth/route-permissions';
import AIAnalysisToast from './AIAnalysisToast';
import { ClipboardList, ClipboardCheck } from 'lucide-react';
import CapacityAlertModal from './CapacityAlertModal';
import { withWsToken, wsProtocols } from '../api/auth';

/**
 * 侧栏菜单。
 *
 * `need` 是该菜单要求的权限点；没有就不显示。
 *
 * 为什么菜单要按权限过滤而不是全显示：申请者（算法组只读）看到「K8s 集群」
 * 「Docker 容器」「技能管理」这些平台运维菜单，点进去是空的或 403 ——
 * 界面在骗人。菜单应该只列这个人真能用的东西。
 *
 * `open: true` 表示登录即可（申请页：能不能提交由组织判定，不由权限点判定）。
 */
const navItems: Array<{ path: string; icon: typeof Activity; label: string; need?: string; open?: boolean }> = [
  { path: '/apply', icon: ClipboardList, label: '申请算力', need: 'apply.request' },
  { path: '/review', icon: ClipboardCheck, label: '算力审批', need: 'apply.review' },
  { path: '/monitor', icon: Activity, label: '系统监控', need: 'cloud.view' },
  { path: '/gpu', icon: Cpu, label: '算力监控', need: 'cloud.view' },
  { path: '/dashboard', icon: LayoutDashboard, label: '仪表盘', need: 'cloud.view' },
  { path: '/logs', icon: FileText, label: '日志流', need: 'cloud.view' },
  { path: '/remote', icon: Server, label: '远程服务器', need: 'remote.manage' },
  { path: '/docker', icon: Boxes, label: 'Docker 容器', need: 'docker.manage' },
  { path: '/k8s', icon: Layers, label: 'K8s 集群', need: 'k8s.manage' },
  { path: '/cloud', icon: Cloud, label: '云服务', need: 'cloud.view' },
  { path: '/infra', icon: Cpu, label: 'AI Infra', need: 'cloud.view' },
  // { path: '/dev-assistant', icon: Code2, label: '开发助手' },
  { path: '/analytics', icon: Brain, label: 'AI 分析', need: 'assistant.use' },
  { path: '/analysis-history', icon: History, label: '分析历史', need: 'assistant.use' },
  { path: '/assistant', icon: MessageSquare, label: '运维助手', need: 'assistant.use' },
  { path: '/skills', icon: BookOpen, label: '技能管理', need: 'assistant.use' },
  { path: '/settings', icon: Settings, label: '设置', need: 'settings.view' },
];

function LayoutContent() {
  /**
   * 当前是否在「审单」页面（/review、/apply）。
   *
   * 用路径前缀而不是精确匹配，这样这两个页面的子路由也自动继承横幅模式。
   * 放在这里而不是模块级，是因为它要跟着路由变化重新求值。
   */
  const isReviewingPage = /^\/(review|apply)(\/|$)/.test(window.location.pathname);
  // 演示横幅通栏置顶、不属于任何模块：下面的 fixed 元素要整体下移 32px（h-8）
  const { demo } = useDemoMode();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [ws, setWs] = useState<WebSocket | null>(null);
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();

  // 统一 WebSocket 连接（带自动重连，供全局通知使用）
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout>>();
  /** docker 源 id → 显示名（导出告警时要知道「哪台机器」） */
  const sourceNamesRef = useRef<Record<string, string>>({ local: '本机 Docker' });
  /** docker 源 id → 机器 IP（导出的「机器」列用 IP，比名字更能定位） */
  const sourceHostsRef = useRef<Record<string, string>>({});

  const loadSourceNames = useCallback(async () => {
    try {
      const authz = await fetchAuthz();
      if (!(authz.isRoot || authz.permissions.has('docker.manage'))) return;
      const data = await apiFetch<{ sources?: Array<{ sourceId?: string; id?: string; sourceName?: string; name?: string; host?: string }> }>('/api/docker/containers');
      const map: Record<string, string> = { local: '本机 Docker' };
      const hosts: Record<string, string> = {};
      for (const s of data.sources || []) {
        const id = s.sourceId || s.id;
        const name = s.sourceName || s.name;
        if (id && name) map[id] = name;
        // 优先用后端解析出的 host；local 源后端给的就是本机对外 IP
        if (id && s.host) hosts[id] = s.host;
      }
      sourceNamesRef.current = map;
      sourceHostsRef.current = hosts;
    } catch { /* 拿不到名字就留空，导出时显示 ID */ }
  }, []);

  const sourceNameOf = (sourceId?: string) => (sourceId ? (sourceNamesRef.current[sourceId] || '') : '');
  const sourceHostOf = (sourceId?: string) => (sourceId ? (sourceHostsRef.current[sourceId] || '') : '');

  const connectWs = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsInstance = new WebSocket(withWsToken(`${protocol}//${window.location.host}/ws`), wsProtocols());
    wsRef.current = wsInstance;

    wsInstance.onopen = () => {
      console.log('[WS] Connected');
      // 机器名映射（导出告警时要写清是哪台机器）
      loadSourceNames();
      // 重连后检查是否有遗漏的巡检/退出事件（docker 查看需 docker.manage；无权限不请求）
      void (async () => {
        const authz = await fetchAuthz();
        if (!(authz.isRoot || authz.permissions.has('docker.manage'))) return;
      apiFetch<{ results?: { containerName?: string; containerId?: string; totalUnique?: number; uniqueCount?: number; sourceId?: string }[] }>('/api/docker/patrol/last')
        .then(data => {
          const results = data.results ?? [];
          if (results.length > 0) {
            for (const r of results) {
              const cName = r.containerName || r.containerId?.slice(0, 12);
              const count = r.totalUnique || r.uniqueCount;
              const link = r.containerId ? dockerContainerLink(r.sourceId, r.containerId) : '/analytics?autoPatrol=1';
              toast.warning(
                `🐳 ${cName} · ${count} 种异常`,
                { action: { label: '查看容器 →', onClick: () => navigate(link) },
                  group: containerToastGroup(r.sourceId, r.containerId, cName),
                  nav: r.containerId ? link : undefined,
                  meta: {
                    sourceId: r.sourceId,
                    sourceName: sourceNameOf(r.sourceId), sourceHost: sourceHostOf(r.sourceId),
                    containerName: cName,
                    containerId: r.containerId,
                    level: 'WARNING',
                    errorType: '巡检异常',
                    errorContent: `${count} 种异常日志`,
                  } }
              );
            }
          }
        })
        .catch(() => {});
      })();
    };
    wsInstance.onclose = () => {
      console.log('[WS] Disconnected, 5s 后重连...');
      wsRef.current = null;
      setWs(null);
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = setTimeout(connectWs, 5000);
    };
    wsInstance.onerror = () => {
      wsInstance.close(); // 触发 onclose → 重连
    };

    // 全局监听容器退出和巡检事件
    wsInstance.addEventListener('message', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.type === 'container_exited') {
          const { containerName, containerId, exitCode, exitType, sourceId, image } = data;
          const name = containerName || containerId?.slice(0, 12);
          const label = exitType === 'oom' ? 'OOM 内存溢出'
            : exitType === 'error' ? '异常退出'
            : exitType === 'segfault' ? '段错误崩溃'
            : '已退出';
          const code = exitCode != null ? ` (${exitCode})` : '';
          // 非正常退出才给分析入口
          if (exitType && exitType !== 'normal') {
            const params = new URLSearchParams({
              autoExit: '1',
              sourceId: sourceId || '',
              containerId: containerId || '',
              containerName: name,
              exitCode: String(exitCode || ''),
              exitType: exitType,
              exitLabel: label,
              image: image || '',
            });
            toast.error(`${name} ${label}${code}`, {
              action: { label: '诊断 →', onClick: () => navigate(`/analytics?${params.toString()}`) },
              group: containerToastGroup(sourceId, containerId, name),
              // 通知列表里点它 → 直接打开这个容器的日志视图（不用再手选服务器）
              nav: containerId ? dockerContainerLink(sourceId, containerId) : undefined,
              meta: {
                sourceId, sourceName: sourceNameOf(sourceId), sourceHost: sourceHostOf(sourceId),
                containerName: name, containerId,
                level: 'ERROR',
                errorType: `${label}${code}`,
                errorContent: `容器 ${name} ${label}${code}${image ? `（镜像 ${image}）` : ''}`,
              },
            });
          } else {
            toast.error(`${name} ${label}${code}`, {
              group: containerToastGroup(sourceId, containerId, name),
              nav: containerId ? dockerContainerLink(sourceId, containerId) : undefined,
              meta: {
                sourceId, sourceName: sourceNameOf(sourceId), sourceHost: sourceHostOf(sourceId),
                containerName: name, containerId,
                level: 'INFO', errorType: label,
                errorContent: `容器 ${name} ${label}${code}`,
              },
            });
          }
        }
        if (data.type === 'container_patrol') {
          const results = data.data?.results || [];
          if (!location.pathname.startsWith('/analytics')) {
            for (const r of results) {
              const cName = r.containerName || r.containerId?.slice(0, 12);
              const count = r.totalUnique || r.uniqueCount;
              const link = r.containerId ? dockerContainerLink(r.sourceId, r.containerId) : '/analytics?autoPatrol=1';
              toast.warning(
                `🐳 ${cName} · ${count} 种异常`,
                { action: { label: '查看容器 →', onClick: () => navigate(link) },
                  group: containerToastGroup(r.sourceId, r.containerId, cName),
                  nav: r.containerId ? link : undefined,
                  meta: {
                    sourceId: r.sourceId, sourceName: sourceNameOf(r.sourceId), sourceHost: sourceHostOf(r.sourceId),
                    containerName: cName, containerId: r.containerId,
                    level: 'WARNING', errorType: '巡检异常',
                    errorContent: `容器 ${cName} 检出 ${count} 种异常日志`,
                  } }
              );
            }
          }
        }
        // 容器日志实时错误（ERROR / FATAL 一行一推）
        if (data.type === 'container_log_alert') {
          const d = data.data || {};
          const cName = d.containerName || d.containerId?.slice(0, 12) || '容器';
          const level = (d.level || 'ERROR').toUpperCase();
          const text = String(d.content || d.line || '').replace(/\s+/g, ' ').slice(0, 160);
          // suppressed 现在同时包含「单轮超过 5 条被截断的部分」和「同模板在抑制窗口内
          // 被合并的次数」（见 server/container-log-watch.js 的 P2-8 注释），
          // 所以文案不再说「同批」—— 用户要知道的是「这条错误其实还在反复发生」。
          const extra = d.suppressed > 0 ? `（同类消息已抑制 ${d.suppressed} 条）` : '';
          const notify = level === 'FATAL' ? toast.error : toast.warning;
          const link = dockerContainerLink(d.sourceId, d.containerId);
          notify(`🐳 ${cName} · ${level}`, {
            description: text + extra,
            action: { label: '查看日志 →', onClick: () => navigate(link) },
            // 同一个容器的 ERROR/警告都合并到一条（不再按 level 拆成两条）
            group: containerToastGroup(d.sourceId, d.containerId, cName),
            nav: link,
            meta: {
              sourceId: d.sourceId, sourceName: sourceNameOf(d.sourceId), sourceHost: sourceHostOf(d.sourceId),
              containerName: cName, containerId: d.containerId,
              level, errorType: '日志异常',
              errorContent: text + extra,
            },
          });
        }
      } catch {}
    });

    setWs(wsInstance);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 只依赖稳定字段而非整个对象：依赖整个对象会在每次 render 重跑（对象未 memo 化），导致重复请求甚至死循环
  }, []);

  // 挂载时连接，卸载时清理
  useEffect(() => {
    connectWs();
    return () => {
      clearTimeout(reconnectTimer.current);
      wsRef.current?.close();
    };
  }, [connectWs]);

  const handleViewLogs = () => {
    navigate('/logs');
  };

  useEffect(() => {
    const handleResize = () => {
      if (window.innerWidth < 768) {
        setSidebarOpen(false);
        setMobileOpen(false);
      } else {
        setSidebarOpen(true);
      }
    };
    
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  /**
   * 按权限过滤菜单。
   *
   * 读不到角色时（roleLoading）只保留 open 项：宁可少显示，
   * 也不要给申请者摆一堆点进去 403 的平台运维入口 —— 界面不该骗人。
   */
  const { can, isRoot } = useRole();
  /** 待告知的审批结果数量：侧栏「申请算力」上的红点 */
  const unseenResults = useUnseenResults();
  /**
   * 菜单可见性 = 路由权限。
   *
   * 从 ROUTE_PERMISSIONS 取，而不是各写一份 —— 否则迟早出现
   * 「菜单里没有、URL 却进得去」或反过来的错位。
   */
  const visibleNav = navItems.filter((item) => {
    if (isRoot) return true;
    const need = ROUTE_PERMISSIONS[item.path] ?? item.need;
    return need ? can(need) : false;
  });

  return (
    <div className="flex min-h-screen flex-col bg-dark-950">
      {/* 演示横幅：通栏置顶，独立于侧边栏与内容区（不属于任何模块） */}
      <DemoBanner />
      <div className="flex min-h-0 flex-1">
      {/* Desktop Sidebar */}
      <aside 
        className={clsx(
          'fixed left-0 z-40 transition-transform duration-300 h-screen top-0',
          demo ? '!top-8 !h-[calc(100vh-2rem)]' : '',
          'bg-dark-900 border-r border-dark-800',
          sidebarOpen ? 'w-64' : 'w-16',
          'hidden md:block'
        )}
      >
        <div className="flex flex-col h-full">
          {/* Logo */}
          <div className="flex items-center h-12 px-4 border-b border-dark-800">
            <Terminal className="w-8 h-8 text-accent-500 flex-shrink-0" />
            {sidebarOpen && (
              <span className="ml-3 font-semibold text-lg truncate">OpenLog</span>
            )}
          </div>
          
          {/* Navigation */}
          <nav className="flex-1 px-2 py-4 space-y-1">
            {visibleNav.map((item) => (
              // 侧边栏折叠时文字节点不渲染，只剩图标 —— 给链接一个稳定的可访问名
              <NavLink
                key={item.path}
                to={item.path}
                aria-label={item.label}
                className={({ isActive }) =>
                  clsx(
                    'flex items-center px-3 py-2.5 rounded-lg transition-all duration-200',
                    isActive
                      ? 'bg-accent-500/20 text-accent-400'
                      : 'text-dark-400 hover:bg-dark-800 hover:text-dark-200'
                  )
                }
              >
                <span className="relative">
                  <item.icon className="w-5 h-5 flex-shrink-0" />
                  {/* 有审批结果没看时打红点：申请人不必反复刷新猜结果 */}
                  {item.path === '/apply' && unseenResults > 0 && (
                    <span className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-red-500"
                      aria-label={`${unseenResults} 条申请有结果`} />
                  )}
                </span>
                {sidebarOpen && <span className="ml-3 flex-1">{item.label}</span>}
                {sidebarOpen && item.path === '/apply' && unseenResults > 0 && (
                  <span className="rounded-full bg-red-500/20 px-1.5 text-[10px] text-red-300">{unseenResults}</span>
                )}
              </NavLink>
            ))}
          </nav>

          {/* Toggle Button */}
          <button
            onClick={() => setSidebarOpen(!sidebarOpen)}
            aria-label={sidebarOpen ? '收起侧边栏' : '展开侧边栏'}
            aria-expanded={sidebarOpen}
            className="flex items-center justify-center h-12 border-t border-dark-800 text-dark-500 hover:text-dark-300 transition-colors"
          >
            <Menu className="w-5 h-5" />
          </button>
        </div>
      </aside>

      {/* Mobile Overlay */}
      {mobileOpen && (
        <div 
          className={clsx("fixed inset-0 z-40 md:hidden", demo ? "top-8" : "top-0")}
          style={{ background: 'var(--modal-backdrop)' }}
          onClick={() => setMobileOpen(false)}
        />
      )}

      {/* Mobile Sidebar */}
      <aside 
        className={clsx(
            'fixed left-0 z-50 w-64 bg-dark-900 border-r border-dark-800 transition-transform duration-300 md:hidden',
            // 横幅占顶部 32px 时抽屉整体下移，避免盖住「演示数据」提示
            demo ? 'top-8 h-[calc(100vh-2rem)]' : 'top-0 h-screen',
          mobileOpen ? 'translate-x-0' : '-translate-x-full'
        )}
      >
        <div className="flex flex-col h-full">
          <div className="flex items-center justify-between h-12 px-4 border-b border-dark-800">
            <div className="flex items-center">
              <Terminal className="w-8 h-8 text-accent-500" />
              <span className="ml-3 font-semibold text-lg">OpenLog</span>
            </div>
            <button aria-label="关闭导航菜单" onClick={() => setMobileOpen(false)}>
              <X className="w-5 h-5 text-dark-400" />
            </button>
          </div>
          
          {/* Device Selector (mobile) - removed as per user request */}
          
          <nav className="flex-1 px-2 py-4 space-y-1">
            {visibleNav.map((item) => (
              <NavLink
                key={item.path}
                to={item.path}
                onClick={() => setMobileOpen(false)}
                className={({ isActive }) =>
                  clsx(
                    'flex items-center px-3 py-2.5 rounded-lg transition-all duration-200',
                    isActive
                      ? 'bg-accent-500/20 text-accent-400'
                      : 'text-dark-400 hover:bg-dark-800 hover:text-dark-200'
                  )
                }
              >
                <span className="relative">
                  <item.icon className="w-5 h-5" />
                  {item.path === '/apply' && unseenResults > 0 && (
                    <span className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-red-500" />
                  )}
                </span>
                <span className="ml-3">{item.label}</span>
              </NavLink>
            ))}
          </nav>
        </div>
      </aside>

      {/* Main Content */}
      <main className={clsx(
        'flex-1 min-w-0 max-w-full overflow-x-hidden transition-all duration-300',
        // 顶栏是 fixed h-14：偏移放在 main 上，演示横幅才能排在它下面（不被盖住）
        demo ? 'md:pt-[5.5rem]' : 'md:pt-14',
        sidebarOpen ? 'md:ml-64' : 'md:ml-16'
      )}>

        {/* Global Status Bar (desktop only) */}
        <GlobalStatusBar demo={demo} />

        {/*
          审单页的容量告警：作为**内容流的一部分**插在页面顶部。

          为什么必须放在 main 内部而不是 main 之后：
          放在 main 之后时它出现在内容下方（DOM 顺序），视觉上把复核页挤出视野 ——
          实测两条磁盘告警会占满首屏，管理员仍然看不到要审的单子。
          放进内容流后它就在标题上方，高度随内容自适应，不裁剪按钮。

          为什么审单页用横幅而不是遮罩：那里在做审批，
          被无关的磁盘告警拦住、必须先点「我知道了」才能继续，不合适。
          告警该看得见，但不该拦路。
        */}
        {isReviewingPage && (
          <div className="px-4 md:px-6 pt-4">
            <CapacityAlertModal inline />
          </div>
        )}
        
        {/* Mobile Header */}
        <header className={clsx("sticky z-30 flex items-center h-14 px-4 bg-dark-950/80 backdrop-blur border-b border-dark-800 md:hidden", demo ? "top-8" : "top-0")}>
          <button 
            onClick={() => setMobileOpen(true)}
            aria-label="打开导航菜单"
            className="p-2 -ml-2 text-dark-400 hover:text-dark-200"
          >
            <Menu className="w-6 h-6" />
          </button>
          <span className="ml-4 font-semibold">OpenLog</span>
        </header>

        {/* Page Content */}
        <div className="p-4 md:p-6 min-w-0 max-w-full overflow-x-hidden">
          {/* 路由懒加载占位：只替换内容区，顶栏/侧边栏/通知中心不闪 */}
          <Suspense fallback={
            <div className="flex items-center justify-center min-h-[240px] text-dark-600 text-sm">加载中…</div>
          }>
            <Outlet />
          </Suspense>
        </div>
      </main>

      {/* AI 错误分析通知（右下角） */}
      <AIAnalysisToast wsRef={{ current: ws }} onViewLogs={handleViewLogs} />

      {/* 非审单页：全屏强制确认（放这里，因为它需要脱离内容流覆盖整页） */}
      {!isReviewingPage && <CapacityAlertModal />}
      </div>
    </div>
  );
}

export default function Layout() {

  return (
    <AssistantProvider>
      <LayoutContent />
    </AssistantProvider>
  );
}
