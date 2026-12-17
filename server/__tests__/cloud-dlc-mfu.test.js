/**
 * DLC 训练 MFU（第 1 批）：API 路由 / JobDrawer 展示 / 采集器接线 / 权限的源码级断言。
 * （核心解析与计算在 server/pai/__tests__/training-mfu.test.js 用真实 fixture 覆盖）
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { requiredPermission } from '../auth/rbac.js';

const read = (p) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');
const CLOUD = read('server/routes/cloud.js');
const DRAWER = read('client/src/pages/cloud/JobDrawer.tsx');
const INDEX = read('server/index.js');
const TM = read('server/pai/training-mfu.js');
const CLOUD_PAGE = read('client/src/pages/Cloud.tsx');
const ALL_WL = read('client/src/pages/cloud/AllWorkloadsSection.tsx');

describe('DLC 训练 MFU', () => {
  it('新路由 GET /api/cloud/aliyun/jobs/:id/mfu：getJob→getPodLogs→evaluateTrainingMfu，缺 X 时不写 0', () => {
    expect(CLOUD).toContain("router.get('/api/cloud/aliyun/jobs/:id/mfu'");
    expect(CLOUD).toContain('evaluateTrainingMfu');
    expect(CLOUD).toContain('getPodLogs');
    expect(CLOUD).toContain('resolveQuotaGpuType');
    expect(CLOUD).toMatch(/available:\s*false/);
    expect(CLOUD).toContain('MFU') ;
    expect(CLOUD).toContain('await loadMfuStatuses();');
    expect(CLOUD).toContain('createJobLogCache');
    expect(CLOUD).toContain('OPENLOG_PAI_JOB_LOG_CACHE_TTL_MS');
    expect(CLOUD).toContain('logCached');
  });

  it('权限沿用 /api/cloud/* 的 cloud.view', () => {
    const r = requiredPermission('GET', '/api/cloud/aliyun/jobs/dlc1ju7dhna7dg9g/mfu');
    expect(r.permission).toBe('cloud.view');
    expect(r.rootOnly).toBe(false);
  });

  it('JobDrawer 展示 tokens/s / MFU / 缺 X / 样本数 / 数据新鲜度 / P 来源待确认', () => {
    expect(DRAWER).toContain('/mfu`');
    expect(DRAWER).toContain('job-mfu-value');
    expect(DRAWER).toContain('MFU 暂不可用：');
    expect(DRAWER).toContain('数据新鲜度');
    expect(DRAWER).toContain('样本');
    expect(DRAWER).toContain('P 来自模型名推断，数值待确认');
    expect(DRAWER).toContain('训练 6× 公式');
  });

  it('index.js 接线 DLC MFU 采集器（默认开、可关、间隔可配）', () => {
    expect(INDEX).toContain('createDlcMfuCollector');
    expect(INDEX).toContain('OPENLOG_PAI_DLC_MFU_COLLECTOR');
    expect(INDEX).toContain('OPENLOG_PAI_DLC_MFU_INTERVAL_MS');
    expect(INDEX).toContain('paiDlcMfuCollector.start()');
  });

  it('training-mfu 用通用 <PREFIX> {json}（兼容 QWEN4_PERF）与 6× 公式、TSDB 指标名', () => {
    expect(TM).toContain("DLC_TOKENS_METRIC = 'pai_dlc_tokens_per_second'");
    expect(TM).toContain("DLC_MFU_METRIC = 'pai_dlc_mfu'");
    expect(TM).toMatch(/6 \* r\.p\.value \* 1e9 \* r\.tps/); // v1.1 分组后变量名 r.*，公式不变
    expect(TM).toMatch(/QWEN4_PERF/);
    expect(TM).toContain('parsePerfSamples');
  });
});

describe('DLC 的 JobDrawer 入口不依赖空转（2026-12-16 阻塞修复）', () => {
  it('新增 GET /api/cloud/aliyun/workloads（ListQuotaWorkloads 全部工作负载，不按空转过滤）', () => {
    expect(CLOUD).toContain("router.get('/api/cloud/aliyun/workloads'");
    expect(CLOUD).toContain('readScheduleWorkloads(scope)');
  });

  it('Cloud 页加载全部工作负载并渲染 AllWorkloadsSection：onOpenJob=setJobFor / onOpenDsw=setDetailFor', () => {
    expect(CLOUD_PAGE).toContain('/api/cloud/aliyun/workloads');
    expect(CLOUD_PAGE).toContain('<AllWorkloadsSection');
    expect(CLOUD_PAGE).toContain('onOpenJob={setJobFor}');
    expect(CLOUD_PAGE).toContain('onOpenDsw={setDetailFor}');
  });

  it('AllWorkloadsSection 每行都有详情按钮（DLC→onOpenJob、DSW→onOpenDsw），不按空转卡过滤', () => {
    expect(ALL_WL).toContain('data-testid="all-workloads"');
    expect(ALL_WL).toContain('data-testid={`all-workload-detail-${w.id}`}');
    expect(ALL_WL).toContain('onOpenJob(w.id)');
    expect(ALL_WL).toContain('onOpenDsw(w.id)');
    expect(ALL_WL).not.toContain('idleCards');
  });

  it('JobDrawer：dtype 缺省时显示「未知（按 bf16 峰值算）」，不显示空', () => {
    expect(DRAWER).toContain("mfu.dtype ? mfu.dtype : '未知（按 bf16 峰值算）'");
  });
});

describe('B+C：活跃工作负载 vs 最近作业（含已结束）', () => {
  it('后端 GET /api/cloud/aliyun/recent-jobs：ListJobs(workspace) → jobs（只读、cloud.view）', () => {
    expect(CLOUD).toContain("router.get('/api/cloud/aliyun/recent-jobs'");
    expect(CLOUD).toMatch(/listJobs\(\{[^}]*workspaceId/);
    const r = requiredPermission('GET', '/api/cloud/aliyun/recent-jobs');
    expect(r.permission).toBe('cloud.view');
  });
  it('Cloud 加载 /recent-jobs 并传 props；组件分两块、标题改「活跃工作负载」+「最近作业（含已结束，当前工作空间）」', () => {
    expect(CLOUD_PAGE).toContain('/api/cloud/aliyun/recent-jobs');
    expect(CLOUD_PAGE).toContain('recentJobs={recentJobs}');
    expect(ALL_WL).toContain('活跃工作负载（');
    expect(ALL_WL).toContain('最近作业（含已结束，当前工作空间');
    expect(ALL_WL).toContain('data-testid="recent-jobs"');
    expect(ALL_WL).toContain('recent-job-detail-');
    expect(ALL_WL).toContain('不含其它 workspace 的（如 dlcm9）');
    expect(ALL_WL).toContain('只列 Running/排队（PAI 不返回已结束）');
  });
});

describe('B 批：>100 展示 / 峰值来源 / 合成基准（UI）', () => {
  it('JobDrawer：主值带 6×P 口径+⚠、次行 achieved/额定峰值/来源、口径详情仅探针、合成基准标注、峰值来源显示', () => {
    expect(DRAWER).toContain('MFU_GT_100');
    expect(DRAWER).toContain('MFU（6×P 通用口径）');
    expect(DRAWER).toContain("{mfuOver100 ? ' ⚠' : ''}");
    expect(DRAWER).toContain('job-mfu-over-100');
    expect(DRAWER).toContain('job-mfu-achieved');
    expect(DRAWER).toContain('额定峰值');
    expect(DRAWER).toContain('来源：');
    expect(DRAWER).toContain('待官方复核');
    expect(DRAWER).toContain('job-mfu-caliber-details');
    expect(DRAWER).toContain('探针修正口径');
    expect(DRAWER).toContain('仅限本合成 GEMM 探针 L=16');
    expect(DRAWER).toContain('job-mfu-synthetic');
    expect(DRAWER).toContain('合成基准（非真实训练）');
    expect(DRAWER).toContain('管理员 PPT');
    expect(DRAWER).toContain('5.875 / 6');
  });
});

describe('C2：UI 多阶段/缺 X/LoRA/推断（源码断言）', () => {
  it('JobDrawer/JobMfuPanel：多阶段 tabs、stage meta、缺 X 分类+下一步、LoRA 参考/FLOPs、推断 chip', () => {
    expect(DRAWER).toContain('export function JobMfuPanel');
    expect(DRAWER).toContain('job-mfu-multi');
    expect(DRAWER).toContain('多阶段作业：不合成单一 MFU');
    expect(DRAWER).toContain('job-mfu-stage-meta');
    expect(DRAWER).toContain('全参等效参考（非实际 MFU，不用于排序/告警/KPI）');
    expect(DRAWER).toContain('MFU（FLOPs 口径）');
    expect(DRAWER).toContain('MFU（6×P 通用口径）');
    expect(DRAWER).toContain('job-mfu-inferred');
    expect(DRAWER).toContain('推断·待确认：');
    expect(DRAWER).toContain('运行中尚未打 PERF');
    expect(DRAWER).toContain('历史作业无结构化打点（无法补算）');
    expect(DRAWER).toContain('下一步：');
    expect(DRAWER).toContain('fmtMfuPct');
    expect(DRAWER).toContain('0.0%');
  });
  it('AllWorkloadsSection：mode chip + 状态点，不新增 MFU 列', () => {
    expect(ALL_WL).toContain('data-testid="mode-chip"');
    expect(ALL_WL).toContain('推断·待确认');
    expect(ALL_WL).toContain('mfu-status-');
    expect(ALL_WL).toContain('有 MFU');
    expect(ALL_WL).toContain('缺 X');
    expect(ALL_WL).toContain('多阶段·看详情');
  });
});
