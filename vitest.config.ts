import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: [
      // The VS Code extension tests run against a mocked `vscode` module.
      {
        find: /^vscode$/,
        replacement: resolve(__dirname, 'apps/vscode/test/vscode-mock.ts'),
      },
    ],
  },
  test: {
    include: ['packages/*/src/**/*.test.{ts,tsx}', 'apps/*/src/**/*.test.{ts,tsx}'],
  },
});