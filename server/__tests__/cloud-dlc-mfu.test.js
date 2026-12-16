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

describe('DLC 训练 MFU', () => {
  it('新路由 GET /api/cloud/aliyun/jobs/:id/mfu：getJob→getPodLogs→evaluateTrainingMfu，缺 X 时不写 0', () => {
    expect(CLOUD).toContain("router.get('/api/cloud/aliyun/jobs/:id/mfu'");
    expect(CLOUD).toContain('evaluateTrainingMfu');
    expect(CLOUD).toContain('getPodLogs');
    expect(CLOUD).toContain('resolveQuotaGpuType');
    expect(CLOUD).toMatch(/available:\s*false/);
    expect(CLOUD).toContain('MFU') ;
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
    expect(TM).toContain('6 * p.value * 1e9 * tps');
    expect(TM).toMatch(/QWEN4_PERF/);
    expect(TM).toContain('parsePerfSamples');
  });
});
