#!/usr/bin/env node
/**
 * PAI 指标回填（一次性 CLI）。
 *
 * 用法：
 *   node scripts/backfill-pai-metrics.mjs --days 14 --dry-run
 *   node scripts/backfill-pai-metrics.mjs --days 14 --kind node --resume
 *   node scripts/backfill-pai-metrics.mjs --days 30 --kind node
 *
 * 规则（与管理员/d24 对齐）：
 *   · 只写 ≤ 昨天（今天由采集器实时写）；最多 30 天（TSDB raw 保留上限）
 *   · 按北京时间的一天切窗口；分页走 queryMetricPaged（Length=1440 + NextToken）
 *   · namespace 用 CMS_NAMESPACE（acs_pai_quota），不手写字面量
 *   · 不给回填数据打标签
 *   · --resume 读状态文件跳过已完成块；失败块不写入 done，会被重试；每块短写入
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBackfillArgs, runBackfill } from '../server/pai/backfill.js';
import { credentialsFromEnv } from '../server/pai/live.js';
import { listNodes, listQuotaWorkloads } from '../server/pai/quota.js';
import * as dswApi from '../server/pai/dsw.js';
import { recordInstancePods } from '../server/pai/pod-history.js';
import { mapLimit } from '../server/concurrency.js';
import { queryMetricPaged } from '../server/pai/cms.js';
import { readQuotaConfig } from '../server/pai/quota-resolve.js';
import { CMS_NAMESPACE } from '../server/pai/metric-catalog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.OPENLOG_DATA_DIR || path.join(__dirname, '..', 'data');
const stateFile = path.join(dataDir, 'pai-backfill-state.json');

const HELP = `PAI 指标回填 CLI
  --days N          回填最近 N 天（默认 14；最多 30；只到昨天为止）
  --kind node|dsw|all  目前只支持 node（dsw 在批 3 加）
  --dry-run         只拉数并打印点数，不写库
  --resume          跳过状态文件里已完成的块
  --concurrency N   并发（默认 3，上限 5）
  --period SEC      采样周期（默认 300）
  --quota ID        配额（默认 OPENLOG_PAI_QUOTA / OPENLOG_PAI_QUOTA_IDS 第一项）
  --help            显示本帮助`;

const args = parseBackfillArgs(process.argv.slice(2));
if (args.help) { console.log(HELP); process.exit(0); }
if (args.error) { console.error(args.error); process.exit(2); }

const regionId = process.env.OPENLOG_PAI_REGION || 'cn-wulanchabu';
const quotaId = String(args.quota || process.env.OPENLOG_PAI_QUOTA || readQuotaConfig(process.env).defaultQuota || '');
const cred = credentialsFromEnv();
if (!cred) { console.error('缺少云凭证（OPENLOG_* 账号环境变量）'); process.exit(2); }
if (!quotaId) { console.error('缺少配额（--quota 或 OPENLOG_PAI_QUOTA / OPENLOG_PAI_QUOTA_IDS）'); process.exit(2); }

let store = null;
if (!args.dryRun) {
  const dbm = await import('../server/db/index.js');
  await dbm.initDb({});
  const { createTsdbStore } = await import('../server/tsdb/store.js');
  store = createTsdbStore({ getDb: dbm.getDb, getDbType: dbm.getDbType, now: () => Date.now() });
  await store.ensureSchema();
}

let state = { done: {} };
if (args.resume && fs.existsSync(stateFile)) {
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || { done: {} }; } catch { state = { done: {} }; }
  if (!state.done) state.done = {};
}

if (!args.dryRun) fs.mkdirSync(dataDir, { recursive: true });
const persistState = (st) => {
  if (args.dryRun) return;
  fs.writeFileSync(stateFile, JSON.stringify(st, null, 2));
};

if (args.dryRun) {
  console.log('[回填] 注意：回填会把历史天的覆盖率变全（原本只有采集器上线后的时段），'
    + '那天的数字会随之变化 —— 是覆盖率变全，不是数据被改写');
}
const summary = await runBackfill({
  days: args.days, kind: args.kind, dryRun: args.dryRun, resume: args.resume,
  concurrency: args.concurrency, periodSec: args.periodSec, quotaId,
  listNodes: async () => {
    const r = await listNodes({ credentials: cred, regionId, quotaId });
    if (r && r.ok === false) throw new Error(r.error || 'ListNodes 失败');
    return (r.nodes || []).map((n) => n.nodeId).filter(Boolean);
  },
  queryNode: ({ node, startTime, endTime, period }) => queryMetricPaged({
    credentials: cred, regionId, namespace: CMS_NAMESPACE,
    metricName: 'CARD_GPU_DUTY_CYCLE',
    dimensions: { quotaId, nodeId: node },
    startTime, endTime, period,
  }),
  listDsw: async () => {
    const ws = process.env.OPENLOG_PAI_WORKSPACE || '';
    const r = await listQuotaWorkloads({
      credentials: cred, regionId, quotaId, workspaceId: process.env.OPENLOG_PAI_JOB_WORKSPACE || ws,
      pageSize: 100, timeoutMs: 20_000,
    });
    if (r && r.ok === false) throw new Error(r.error || '列举任务失败');
    const ids = (r?.workloads || []).map((w) => String(w.id || '')).filter((id) => /^dsw[-_]/i.test(id));
    const out = [];
    await mapLimit(ids, 4, async (id) => {
      const g = await dswApi.getInstance({ credentials: cred, regionId, workspaceId: ws, instanceId: id });
      if (!g.ok) throw new Error(`${id}: ${g.error || 'GetInstance 失败'}`);
      out.push({
        instanceId: id,
        instanceName: g.body?.InstanceName || '',
        tenantId: String(g.body?.TenantId || ''),
      });
    });
    return out;
  },
  queryDsw: async ({ inst, startTime, endTime, period }) => {
    /**
     * **去掉 pod 维度**：Pod 重建后 pod 名变了，旧数据挂在旧 pod 名下 ——
     * 带当前 PodName 只能查到 ~4 天；{userId: TenantId, jobId, regionId} 可查 45 天。
     * 实时采集器不用这个（它用当前 PodName 是对的）。
     */
    const r = await dswApi.getMetrics({
      credentials: cred, regionId, workspaceId: process.env.OPENLOG_PAI_WORKSPACE || '',
      instanceId: inst.instanceId, metricName: 'CARD_GPU_DUTY_CYCLE',
      startTime, endTime, period, length: 1440,
      dimensions: { userId: inst.tenantId, jobId: inst.instanceId, regionId },
    });
    if (!r.ok) return { ok: false, error: r.error, code: r.code };
    const d = r.body?.Datapoints;
    let datapoints = [];
    if (typeof d === 'string') { try { datapoints = JSON.parse(d); } catch { datapoints = []; } }
    else if (Array.isArray(d)) datapoints = d;
    return { ok: true, datapoints };
  },
  recordPods: (entries) => recordInstancePods(entries),
  writeSamples: (samples) => store.writeSamples(samples),
  state, persistState,
  logger: console,
});

console.log(`\n[回填] 完成：days=${summary.days} 单元=${summary.units} 完成=${summary.done} `
  + `跳过=${summary.skipped} 点=${summary.points} 写入=${summary.written} 失败=${summary.errors.length}`);
for (const e of summary.errors.slice(0, 10)) console.log(`  ✗ ${e}`);
process.exit(summary.errors.length ? 1 : 0);
