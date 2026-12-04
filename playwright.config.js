import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/browser', workers: 1, timeout: 60000,
  // Network guard (audit2): the browser resolves no host name but 127.0.0.1 and every
  // connection goes through a dead proxy, so nothing can reach burmalda.fans,
  // workers.dev, Supabase, toncenter, Telegram or Google (fonts included). The
  // tests' own route mocks still answer: they act before the network.
  use: { baseURL: 'http://127.0.0.1:4173', channel: 'chrome', headless: true,
    launchOptions: {
      args: ['--enable-unsafe-swiftshader', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'],
      proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1' },
    } },
  // Builds site/vendor (generated, not in git) first, then serves site/ with the Worker's HTML headers (CSP).
  webServer: { command: 'node scripts/vendor.mjs && node tests/serve.mjs', port: 4173, reuseExistingServer: false },
});
