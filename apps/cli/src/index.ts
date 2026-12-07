#!/usr/bin/env node
/**
 * PortLedger CLI — thin adapter over @portledger/core.
 * Full command surface (scan, reserve, kill, ...) lands in step 7.
 */
import { health, version } from '@portledger/core';

const args = process.argv.slice(2);

if (args.includes('--version') || args.includes('-v')) {
  console.log(version);
} else {
  const h = health();
  console.log(`portledger ${version} — core ${h.ok ? 'healthy' : 'unhealthy'}`);
}