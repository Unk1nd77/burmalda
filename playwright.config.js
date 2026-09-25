import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/browser', workers: 1, timeout: 60000,
  use: { baseURL: 'http://127.0.0.1:4173', channel: 'chrome', headless: true,
    launchOptions: { args: ['--enable-unsafe-swiftshader'] } },
  webServer: { command: 'node tests/serve.mjs', port: 4173, reuseExistingServer: false },
});
