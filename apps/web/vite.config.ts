import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

/**
 * Core uses node:fs for the JSONL ledger; the dashboard talks to the
 * localhost HTTP API instead, so stub node built-ins out of the browser build.
 */
const nodeBuiltinsStub = {
  name: 'portledger-node-stub',
  enforce: 'pre' as const,
  resolveId(id: string) {
    if (/^(node:)?(fs|path|os|child_process|net|readline|events|crypto|util|stream|process|http)$/u.test(id)) {
      return '\0portledger-browser-stub';
    }
    return null;
  },
  load(id: string) {
    if (id === '\0portledger-browser-stub') {
      // Named exports used by core's ledger/scanner/server modules; all throw
      // if ever called in a browser context (the dashboard talks to the
      // HTTP API instead).
      const names = [
        'appendFileSync', 'copyFileSync', 'existsSync', 'mkdirSync', 'readFileSync',
        'renameSync', 'writeFileSync', 'statSync',
        'join', 'basename', 'dirname', 'resolve', 'sep',
        'execFile', 'promisify', 'createServer', 'spawn', 'spawnSync',
      ];
      const stub = (n: string) => {
        if (n === 'sep') return `export const sep = '/';`;
        if (n === 'promisify') {
          // scanner.ts calls promisify(execFile) at module load; return the
          // input so the bundle can initialize (calling it still throws).
          return `export const promisify = (fn) => fn;`;
        }
        return `export const ${n} = () => { throw new Error('node:${n} is unavailable in the browser build'); };`;
      };
      return names.map(stub).join('\n');
    }
    return null;
  },
};

export default defineConfig({
  plugins: [preact(), nodeBuiltinsStub],
  server: {
    host: '127.0.0.1',
    port: 4173,
  },
});