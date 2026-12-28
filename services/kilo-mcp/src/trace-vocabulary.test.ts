import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

const TRACE_SOURCE = fileURLToPath(new URL('./trace.ts', import.meta.url).href);
const TSGO_BIN = resolve(
  dirname(createRequire(import.meta.url).resolve('@typescript/native-preview/package.json')),
  'bin/tsgo'
);

const SYNTHETIC_ANALYTICS = `
export type ToolErrorClass =
  | 'auth_failure'
  | 'unknown_path'
  | 'schema_invalid'
  | 'invalid_params'
  | 'unknown_tool'
  | 'upstream_unreachable'
  | 'upstream_unreachable_ambiguous'
  | 'upstream_error'
  | 'internal_error'
  | 'unknown'
  | '__drift_probe__';
`;

const SYNTHETIC_TYPES = `
export const JSON_RPC_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32000,
  UNAUTHORIZED: -32001,
  LEGACY_RESOURCE_NOT_FOUND: -32002,
  HEADER_MISMATCH: -32020,
  UNSUPPORTED_PROTOCOL_VERSION: -32022,
} as const);
`;

const SHARED_TRACE_CONTRACT = `
export declare function parseTraceparent(
  value: string | null | undefined
): { traceparent: string; traceId: string } | undefined;
export declare function validateTracestate(value: string | null | undefined): string | undefined;
export declare function traceHeaders(trace: {
  traceparent: string;
  tracestate?: string;
}): Record<string, string>;
`;

it('fails typecheck when a ToolErrorClass member is added without updating the trace vocabulary', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'kilo-mcp-trace-'));
  try {
    const sourceDir = join(workspace, 'services/kilo-mcp/src');
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, 'trace.ts'), readFileSync(TRACE_SOURCE, 'utf8'));
    writeFileSync(join(sourceDir, 'analytics.ts'), SYNTHETIC_ANALYTICS);
    writeFileSync(join(sourceDir, 'types.ts'), SYNTHETIC_TYPES);

    const contractDir = join(workspace, 'packages/ai-gateway-secure-proxy-contracts/src');
    mkdirSync(contractDir, { recursive: true });
    writeFileSync(join(contractDir, 'trace.ts'), SHARED_TRACE_CONTRACT);

    const tsconfigPath = join(workspace, 'tsconfig.json');
    writeFileSync(
      tsconfigPath,
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          lib: ['ES2024', 'DOM'],
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['services/kilo-mcp/src/trace.ts'],
      })
    );

    const result = spawnSync(
      process.execPath,
      [TSGO_BIN, '-p', tsconfigPath, '--pretty', 'false'],
      { encoding: 'utf8' }
    );

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain('__drift_probe__');
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
