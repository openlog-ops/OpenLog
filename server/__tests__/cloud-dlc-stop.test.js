/**
 * 停止训练任务的三道确认。
 *
 * 关键点：**后端必须自己校验**，不能只靠前端。
 * 否则一个 curl 就能停掉别人跑了一周的训练 —— 前端的确认只是交互，不是守门人。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROUTES = fs.readFileSync(path.join(process.cwd(), 'server/routes/cloud.js'), 'utf8');
const DRAWER = fs.readFileSync(path.join(process.cwd(), 'client/src/pages/cloud/JobDrawer.tsx'), 'utf8');

describe('停止训练任务 · 后端守门', () => {
  it('有停止路由', () => {
    expect(ROUTES).toContain("router.post('/api/cloud/aliyun/jobs/:id/stop'");
  });

  it('confirmJobId 必须与路径 ID 完全一致', () => {
    expect(ROUTES).toMatch(/confirmJobId !== jobId/);
    expect(ROUTES).toContain('CONFIRM_JOBID_REQUIRED');
  });

  it('confirmPhrase 必须是 STOP', () => {
    expect(ROUTES).toMatch(/confirmPhrase !== 'STOP'/);
    expect(ROUTES).toContain('CONFIRM_PHRASE_REQUIRED');
  });

  it('停止前先读一次并记下快照（出事能回溯）', () => {
    expect(ROUTES).toMatch(/停之前先读一次/);
    expect(ROUTES).toContain('const before = await getJob');
    expect(ROUTES).toContain('before: snapshot');
  });

  it('demo 模式下禁用（不能拿演示数据真停生产任务）', () => {
    const block = ROUTES.slice(ROUTES.indexOf('/jobs/:id/stop'));
    expect(block.slice(0, 400)).toContain('DEMO_DISABLED');
  });
});

describe('停止训练任务 · 前端三屏', () => {
  it('第 1 屏说明后果并显示已运行时长', () => {
    expect(DRAWER).toContain('第 1/3 步');
    expect(DRAWER).toContain('已运行');
    expect(DRAWER).toMatch(/不可回滚/);
  });

  it('第 2 屏要求原样输入任务 ID', () => {
    expect(DRAWER).toContain('第 2/3 步');
    expect(DRAWER).toMatch(/typedId !== jobId/);
  });

  it('第 3 屏要求勾选不可撤回确认', () => {
    expect(DRAWER).toContain('第 3/3 步');
    expect(DRAWER).toMatch(/ackRisk/);
    expect(DRAWER).toMatch(/不允许撤回/);
  });

  it('两项都满足才允许提交', () => {
    expect(DRAWER).toMatch(/disabled=\{stopping \|\| typedId !== jobId \|\| !ackRisk\}/);
  });

  it('只在运行中的任务上显示停止入口', () => {
    expect(DRAWER).toContain('isActiveDlcStatus(j.Status)');
  });

  it('OPENLOG_DLC_ALLOW_STOP=0 时 stop 路由 403 且不调用上游', () => {
    const block = ROUTES.slice(ROUTES.indexOf('/jobs/:id/stop'));
    expect(block.slice(0, 1200)).toContain('STOP_DISABLED');
    expect(block.slice(0, 1200)).toContain('OPENLOG_DLC_ALLOW_STOP');
  });

  it('停止前状态读取失败或终态时返回明确错误，绝不调用 StopJob', () => {
    const start = ROUTES.indexOf('/jobs/:id/stop');
    const block = ROUTES.slice(start, start + 5000);
    expect(block).toContain('JOB_STATE_UNAVAILABLE');
    expect(block).toContain('JOB_NOT_STOPPABLE');
    expect(block).toContain('isStoppableJobStatus(beforeStatus)');
    expect(block.indexOf('JOB_NOT_STOPPABLE')).toBeLessThan(block.indexOf('await stopJob'));
  });
});
