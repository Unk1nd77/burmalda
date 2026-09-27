import js from '@eslint/js';
import globals from 'globals';
import { defineConfig, globalIgnores } from 'eslint/config';

export default defineConfig([
  globalIgnores([
    'node_modules/**',
    'dist/**',
    '.wrangler/**',
    'test-results/**',
    'playwright-report/**',
  ]),
  {
    files: ['site/**/*.{js,mjs}', 'worker/**/*.js'],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.worker,
      },
    },
  },
  {
    files: ['scripts/**/*.mjs', 'tests/**/*.{js,mjs}', 'playwright.config.js'],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node,
    },
  },
  {
    // Playwright callbacks execute in the browser, while the harness runs in Node.
    files: ['tests/browser/**/*.js'],
    languageOptions: { globals: globals.browser },
  },
]);
