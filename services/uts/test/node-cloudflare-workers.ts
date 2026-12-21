import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Node stand-in for `cloudflare:workers` in the Node unit project. The pure route tests that reach
 * `test/runtime/test-env.ts` only read the test environment's vars, so read the vars of
 * `wrangler.test.jsonc` here instead of starting workerd.
 */
export class DurableObject {}
export class WorkerEntrypoint {}

const wranglerTestConfig = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'wrangler.test.jsonc'),
  'utf8'
);
const varsBlock = /"vars":\s*\{([\s\S]*?)\n {2}\}/.exec(wranglerTestConfig)?.[1] ?? '';

function parseVars(source: string): Record<string, string> {
  const vars: Record<string, string> = {};
  const entry = /"([A-Z0-9_]+)":\s*("(?:[^"\\]|\\.)*")/g;
  for (const match of source.matchAll(entry)) {
    const value: unknown = JSON.parse(match[2]);
    if (typeof value !== 'string') throw new Error(`non-string wrangler test var ${match[1]}`);
    vars[match[1]] = value;
  }
  return vars;
}

export const env = parseVars(varsBlock);
