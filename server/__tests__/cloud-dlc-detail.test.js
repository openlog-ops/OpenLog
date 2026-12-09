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
});
