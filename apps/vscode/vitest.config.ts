import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

/**
 * Vitest config for the VS Code extension package.
 *
 * Aliases the `vscode` module to the mocked extension host in
 * test/vscode-mock.ts so extension tests run without a real VS Code
 * instance. Run via `npm test` inside apps/vscode.
 */
export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^vscode$/,
        replacement: resolve(__dirname, 'test/vscode-mock.ts'),
      },
    ],
  },
  test: {
    include: ['src/**/*.test.ts'],
  },
});