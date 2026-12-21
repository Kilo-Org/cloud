/**
 * Runs the pinned official `@modelcontextprotocol/conformance` CLI (`2025-11-25`)
 * against an ephemeral loopback HTTP harness backed by `createMcpHandler` (no
 * OAuth bearer required, since the conformance CLI's `server` runner does not
 * send Authorization headers).
 *
 * Usage (on a work VM / CI):
 *   pnpm --filter kilo-mcp conformance
 */
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

execFileSync(
  join(ROOT_DIR, 'node_modules', '.bin', 'vitest'),
  ['run', 'src/conformance.test.ts', '--silent=false'],
  {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    env: {
      ...process.env,
      KILO_MCP_RUN_OFFICIAL_CONFORMANCE: '1',
    },
  }
);
