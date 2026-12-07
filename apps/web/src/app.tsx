import { version } from '@portledger/core';

/**
 * PortLedger dashboard shell.
 * Full port table / heatmap / action buttons land in step 9.
 */
export function App() {
  return (
    <main>
      <h1>PortLedger</h1>
      <p>Local-first port ledger — dashboard scaffold (core v{version}).</p>
    </main>
  );
}