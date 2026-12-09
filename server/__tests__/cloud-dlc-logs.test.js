/**
 * DLC 任务日志。
 *
 * 两个必须守住的点：
 *   1. 日志行在 API 里是**对象**（{Content, Id}），不是字符串 ——
 *      直接透传会让前端渲染出 [object Object]
 *   2. 日志可能含数据路径与凭证，响应必须带警示
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROUTES = fs.readFileSync(path.join(process.cwd(), 'server/routes/cloud.js'), 'utf8');
const DLC = fs.readFileSync(path.join(process.cwd(), 'server/pai/dlc.js'), 'utf8');
const DRAWER = fs.readFileSync(path.join(process.cwd(), 'client/src/pages/cloud/JobDrawer.tsx'), 'utf8');

describe('DLC 日志', () => {
  it('有任务级与 Pod 级两个封装', () => {
    expect(DLC).toContain('export async function getJobPagedLogs');
    expect(DLC).toContain('export async function getPodLogs');
  });

  it('路由接受 podId 参数，缺省走任务级', () => {
    expect(ROUTES).toContain("router.get('/api/cloud/aliyun/jobs/:id/logs'");
    expect(ROUTES).toContain('req.query.podId');
    expect(ROUTES).toContain("scope: podId ? 'pod' : 'job'");
  });

  it('日志行提取 Content，不把对象透传给前端', () => {
    expect(ROUTES).toMatch(/x\?\.Content/);
    expect(ROUTES).toContain('.map(asText)');
  });

  it('响应带敏感信息警示', () => {
    expect(ROUTES).toMatch(/训练日志可能包含数据路径与凭证/);
    expect(DRAWER).toContain('logs.warning');
  });

  it('日志失败时给出权限提示而不是空白', () => {
    expect(ROUTES).toContain('permission: explainPermission(r.error)');
    expect(DRAWER).toMatch(/logs\.permission\?\.hint/);
  });
});
