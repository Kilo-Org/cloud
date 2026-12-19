/**
 * Runs the official `@modelcontextprotocol/conformance` CLI against the local
 * `kilo-mcp` Worker (`wrangler dev --local`) or a supplied `--url`.
 *
 * Usage (on a work VM / CI):
 *   pnpm --filter kilo-mcp conformance -- --url http://127.0.0.1:8815/mcp [--spec-version 2025-11-25]
 */
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const readFlag = (flag, fallback) => {
  const index = args.indexOf(flag);
  return index !== -1 && args[index + 1] ? args[index + 1] : fallback;
};

const mcpUrl = readFlag('--url', 'http://127.0.0.1:8815/mcp');
const specVersion = readFlag('--spec-version', '2025-11-25');
const scenarios =
  specVersion === '2026-07-28'
    ? ['server-stateless', 'tools-list', 'caching']
    : ['server-initialize', 'ping', 'tools-list'];

let failed = false;
for (const scenario of scenarios) {
  console.log(`\n=== @modelcontextprotocol/conformance (${specVersion}: ${scenario}) ===`);
  try {
    execFileSync(
      'npx',
      [
        '--yes',
        '@modelcontextprotocol/conformance@latest',
        'server',
        '--url',
        mcpUrl,
        '--spec-version',
        specVersion,
        '--scenario',
        scenario,
      ],
      { stdio: 'inherit' }
    );
  } catch {
    failed = true;
  }
}

if (failed) {
  process.exit(1);
}
