import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

const hasChrome = ['/Applications/Google Chrome.app', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].some((path) => existsSync(path));

export default defineConfig({
  testDir: '.',
  outputDir: '../../node_modules/.cache/editor-e2e/results',
  globalSetup: './build.ts',
  workers: 1, // 가짜 Worker가 정해진 포트 하나를 쓴다.
  timeout: 45_000,
  expect: { timeout: 8_000 },
  forbidOnly: true,
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:4329',
    // 설치된 Chrome이 있으면 그것을 쓰고, 없으면 `npx playwright install chromium`으로 받은 것을 쓴다.
    channel: hasChrome ? 'chrome' : undefined,
    locale: 'ko-KR',
    timezoneId: 'Asia/Seoul',
    viewport: { width: 1440, height: 900 },
    actionTimeout: 8_000,
    trace: 'retain-on-failure',
  },
});
