/**
 * DLC 任务详情。
 *
 * 守两件事：
 *   1. 列表不能用 ListJobs 拿（实测返回 0 条），要用 ListQuotaWorkloads + GetJob
 *   2. **不提供停止能力** —— 训练任务停了丢进度，且 StopJob 当前无权限。
 *      接口要明确返回 canStop:false 与原因，而不是让前端猜。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROUTES = fs.readFileSync(path.join(process.cwd(), 'server/routes/cloud.js'), 'utf8');
const DRAWER = fs.readFileSync(path.join(process.cwd(), 'client/src/pages/cloud/JobDrawer.tsx'), 'utf8');

describe('DLC 任务详情', () => {
  it('有按 ID 查详情的路由', () => {
    expect(ROUTES).toContain("router.get('/api/cloud/aliyun/jobs/:id'");
  });

  it('canStop 由部署侧开关控制，不写死', () => {
    // 权限到位后写死 false 会让功能永远不可用；这里守「可配置 + 有原因说明」
    expect(ROUTES).toContain('OPENLOG_DLC_ALLOW_STOP');
    expect(ROUTES).toMatch(/stopReason/);
    expect(ROUTES).toMatch(/丢 checkpoint|丢训练/);
  });

  it('不做运行期探测（StopJob 是写操作，探测等于真停任务）', () => {
    expect(ROUTES).toMatch(/不做运行期探测|不拿生产任务当探针/);
  });

  it('抽屉里没有停止按钮', () => {
    expect(DRAWER).not.toMatch(/onClick=\{[^}]*stopJob/);
    expect(DRAWER).not.toMatch(/>停止</);
  });

  it('读不到配置时给出权限缺口而不是空白', () => {
    expect(ROUTES).toContain('gaps');
    expect(DRAWER).toContain('权限缺口');
  });

  it('事件与指标都尝试读（指标缺参数不算错误）', () => {
    expect(ROUTES).toContain('getJobEvents');
    expect(ROUTES).toContain('getJobMetrics');
    expect(ROUTES).toMatch(/SKIPPED/);
  });

  it('暴露规范化 GpuEfficiency 字段并标明 PAI 来源', () => {
    expect(ROUTES).toContain('gpuEfficiency');
    expect(ROUTES).toContain("gpuEfficiencySource: 'pai-dlc:GetJob'");
    expect(ROUTES).toContain('normalizeGpuEfficiency');
    expect(ROUTES).toContain('n >= 0 && n <= 100');
  });

  it('GetJobMetrics 只在显式 ?metrics=1 时调用，不阻塞详情默认链路', () => {
    expect(ROUTES).toMatch(/req\.query\.metrics/);
    expect(ROUTES).toMatch(/wantMetrics\s*\?\s*await getJobMetrics/);
    expect(ROUTES).toContain('metrics?.ok');
  });

  it('canStop 使用活动状态白名单，终态与读取失败 fail-closed', () => {
    expect(ROUTES).toContain('STOPPABLE_JOB_STATUSES');
    expect(ROUTES).toContain('ENVPREPARING');
    expect(ROUTES).toContain('isStoppableJobStatus(status)');
    expect(ROUTES).toContain('无法读取任务状态');
    expect(ROUTES).toContain('不允许停止');
  });

  it('JobDrawer 展示 GPU 效率与日志 MFU 分开，并支持手动刷新/空值/终态', () => {
    expect(DRAWER).toContain('GPU 效率（PAI GpuEfficiency）');
    expect(DRAWER).toContain('任务级平台值 · 非实时 · 非 MFU');
    expect(DRAWER).toContain('暂无有效平台采样（任务过短或平台未返回）');
    expect(DRAWER).toContain('终态 · 不再刷新');
    expect(DRAWER).toContain('GpuEfficiency 与 MFU 口径不同，仅作校准参考；不驱动自动回收');
    expect(DRAWER).toContain('job-gpu-efficiency-section');
    expect(DRAWER).toContain('detailAbortRef');
    expect(DRAWER).toContain('lastDetailRefreshRef');
  });
});
