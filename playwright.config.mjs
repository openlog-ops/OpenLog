import { defineConfig } from '@playwright/test';

/**
 * 稳定性测试（云服务切换配额 / 审批页首屏等）用 Playwright。
 * 只跑 e2e/ 目录，不碰 vitest 的单元/组件测试。
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['line']],
  use: {
    browserName: 'chromium',
    viewport: { width: 1440, height: 900 },
    // 本机已有 chromium 时可用 PLAYWRIGHT_CHROMIUM_EXECUTABLE 指过去（避免重复下载浏览器）
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : {},
  },
  webServer: {
    command: 'npm run dev --prefix client -- --port 5179 --strictPort',
    url: 'http://127.0.0.1:5179',
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
