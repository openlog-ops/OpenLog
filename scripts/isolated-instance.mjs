#!/usr/bin/env node
/**
 * 起一个**隔离的** OpenLog 实例，用于浏览器端真实单卡验收。
 *
 * ## 为什么需要这个脚本
 *
 * 验收要求「隔离 OpenLog 实例与独立库」，同时「不部署、不重启、不动现有服务」。
 * 手工敲一长串环境变量既容易漏（漏一个 CULLER_ENABLED 就会去改云端实例配置），
 * 事后也无法说明当时到底用了什么口径。所以把口径固定在代码里。
 *
 * ## 三条硬隔离
 *
 * 1. **独立数据目录**：`OPENLOG_DATA_DIR` 指向本脚本新建的临时目录。
 *    默认库在仓库 `data/` 下 —— 那是运行库，一个字节都不能写。
 * 2. **独立端口**：默认 3111，与运行中的 3001 错开；被占用则直接退出而不是顺延
 *    （顺延容易连错实例）。
 * 3. **关掉会写云端的后台任务**：
 *    · `OPENLOG_PAI_CULLER_ENABLED=0` —— 不碰任何已有实例的 IdleInstanceCuller
 *    · `OPENLOG_PAI_ZOMBIE` 不设 —— 僵尸巡检默认关（`=1` 才会真停任务）
 *    · `OPENLOG_PAI_CULLER_ENFORCE=0` —— 双重保险，只增不改
 *
 * ## CREATEJOB 要显式给
 *
 * `OPENLOG_PAI_CREATEJOB=1` 才会真调 PAI 创建。默认**不开**：
 * 先把页面走通、确认请求体对，再开它。这样「误触创建」不会发生。
 *
 * 用法：
 *   node scripts/isolated-instance.mjs                 # 不创建，只起服务
 *   node scripts/isolated-instance.mjs --create        # 允许真实创建
 *   node scripts/isolated-instance.mjs --port 3112
 *   node scripts/isolated-instance.mjs --keep          # 退出时不删临时目录
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const wantCreate = process.argv.includes('--create');
const keep = process.argv.includes('--keep');
const port = Number(arg('port', 3111));

/** 端口被占用就退出 —— 宁可失败也不顺延，顺延容易连到别的实例 */
function assertPortFree(p) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', (err) => reject(new Error(`端口 ${p} 不可用：${err.message}`)));
    srv.once('listening', () => srv.close(() => resolve()));
    srv.listen(p, '127.0.0.1');
  });
}

/**
 * 从 `.env` 里取**只读连接参数**（区域/配额/workspace），但不取创建开关。
 *
 * 取真值是因为要连真实 PAI；不取 CREATEJOB 是因为它必须由 --create 显式决定，
 * 不能让 `.env` 里的生产配置顺带把测试实例变成「可以创建」。
 */
function readEnvFile() {
  const f = path.join(ROOT, '.env');
  const out = {};
  if (!fs.existsSync(f)) return out;
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
  }
  return out;
}

async function main() {
  await assertPortFree(port);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlog-e2e-'));
  const envFile = readEnvFile();

  const env = {
    ...process.env,
    // ① 独立库
    OPENLOG_DATA_DIR: dir,
    // ② 独立端口
    PORT: String(port),
    HOST: '127.0.0.1',
    // ③ 关掉会写云端的后台维护
    OPENLOG_PAI_CULLER_ENABLED: '0',
    OPENLOG_PAI_CULLER_ENFORCE: '0',
    OPENLOG_PAI_ZOMBIE: '',
    OPENLOG_PAI_ZOMBIE_MODE: 'notify',
    // ④ 创建开关只由 --create 决定
    OPENLOG_PAI_CREATEJOB: wantCreate ? '1' : '0',
    /** 待确认阈值：隔离验收用 300s，生产默认仍 600s（这里显式写短，不改默认） */
    OPENLOG_SUBMIT_TIMEOUT_SECONDS: String(Number(arg('submit-timeout', 300)) || 300),
    // ⑤ 清除任何可能指向生产库的变量
    OPENLOG_DATABASE_URL: '',
    DATABASE_URL: '',
    OPENLOG_DB_TYPE: '',
    DB_TYPE: '',
    /**
     * ⑥ 初始 root 密码固定下来。
     *
     * 不设的话服务会随机生成并写到 `<dataDir>/.initial_admin_password`——
     * 那对浏览器验收不方便：每起一次就得去读文件。
     * 这是**隔离实例专用**的固定口令，与生产无关（生产不该设这个变量）。
     */
    OPENLOG_INITIAL_ADMIN_PASSWORD: arg('admin-password', 'openlog-e2e-admin-2026'),
    // ⑦ 只读连接参数从 .env 取（区域/配额/workspace/AK）
    OPENLOG_PAI_REGION: envFile.OPENLOG_PAI_REGION || '',
    OPENLOG_PAI_QUOTA: envFile.OPENLOG_PAI_QUOTA || '',
    OPENLOG_PAI_WORKSPACE: envFile.OPENLOG_PAI_WORKSPACE || '',
    OPENLOG_PAI_JOB_WORKSPACE: envFile.OPENLOG_PAI_JOB_WORKSPACE || envFile.OPENLOG_PAI_WORKSPACE || '',
    ALIBABA_CLOUD_ACCESS_KEY_ID: envFile.ALIBABA_CLOUD_ACCESS_KEY_ID || '',
    ALIBABA_CLOUD_ACCESS_KEY_SECRET: envFile.ALIBABA_CLOUD_ACCESS_KEY_SECRET || '',
  };
  for (const [k, v] of Object.entries(env)) if (v === '') delete env[k];

  const masked = (v) => (v ? `${String(v).slice(0, 6)}…(${String(v).length})` : '(未设置)');
  console.log('=== 隔离实例 ===');
  console.log(`  数据目录   ${dir}`);
  console.log(`  登录账号   admin / ${env.OPENLOG_INITIAL_ADMIN_PASSWORD}`);
  console.log(`  地址       http://127.0.0.1:${port}`);
  console.log(`  创建开关   ${wantCreate ? '开（会真实调 PAI）' : '关（只走页面，不创建）'}`);
  console.log(`  待确认阈值 ${env.OPENLOG_SUBMIT_TIMEOUT_SECONDS}s（生产默认 600s）`);
  console.log(`  CULLER     disabled（不碰已有实例的闲置配置）`);
  console.log(`  僵尸巡检   关闭`);
  console.log(`  区域       ${env.OPENLOG_PAI_REGION || '(未设置)'}`);
  console.log(`  配额       ${masked(env.OPENLOG_PAI_QUOTA)}`);
  console.log(`  workspace  ${masked(env.OPENLOG_PAI_JOB_WORKSPACE)}`);
  console.log(`  凭据       ${env.ALIBABA_CLOUD_ACCESS_KEY_ID ? '已取用（不打印）' : '(未设置)'}`);
  console.log('');

  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT, env, stdio: 'inherit',
  });

  const stop = (sig) => {
    if (child.killed) return;
    child.kill(sig);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));

  child.on('exit', (code) => {
    if (!keep) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      console.log(`\n[隔离实例] 已清理 ${dir}`);
    } else {
      console.log(`\n[隔离实例] 保留 ${dir}（--keep）`);
    }
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error('[隔离实例] 启动失败：', err.message);
  process.exit(1);
});
