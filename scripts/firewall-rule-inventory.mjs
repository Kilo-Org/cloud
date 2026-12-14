// Static guard for Vercel Firewall SDK rate-limit rules:
// 1. Only the two typed wrapper modules may import `@vercel/firewall` or call
//    `checkRateLimit(...)` in production code.
// 2. The per-project JSON manifest (`vercel-firewall-rules.json`) and the typed
//    TS ID lists (`firewall-rate-limit-manifest.ts`) must stay in exact parity.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';

export const MANIFEST_JSON_PATH = 'packages/web-shared/src/lib/vercel-firewall-rules.json';
export const MANIFEST_TS_PATH = 'packages/web-shared/src/lib/firewall-rate-limit-manifest.ts';

export const ALLOWED_FIREWALL_WRAPPERS = new Set([
  'apps/web/src/lib/auth/firewall-rate-limit.ts',
  'packages/web-shared/src/lib/ai-gateway/firewall-rate-limit.ts',
]);

const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const NON_PROD_FILE =
  /(?:^|\/)(?:test|tests|__tests__|__mocks__|fixtures|stories)\/|\.(?:test|spec|stories|d)\.[^/]+$/;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;
const DIRECT_FIREWALL_IMPORT =
  /from\s+['"]@vercel\/firewall['"]|require\(\s*['"]@vercel\/firewall['"]\s*\)/;
const DIRECT_CHECK_CALL = /\bcheckRateLimit\s*\(/;

export function listTrackedProductionFiles(repoRoot) {
  const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return out
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(file => file.replace(/\\/g, '/'))
    .filter(file => SOURCE_FILE.test(file) && !NON_PROD_FILE.test(file));
}

export function scanDirectFirewallUsages(repoRoot) {
  const violations = [];
  for (const rel of listTrackedProductionFiles(repoRoot)) {
    const normalized = posix.normalize(rel);
    if (ALLOWED_FIREWALL_WRAPPERS.has(normalized)) continue;
    let text;
    try {
      text = readFileSync(resolve(repoRoot, normalized), 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (COMMENT_LINE.test(line)) continue;
      if (DIRECT_FIREWALL_IMPORT.test(line) || DIRECT_CHECK_CALL.test(line)) {
        violations.push({ file: normalized, line: i + 1, text: line.trim() });
      }
    }
  }
  return violations;
}

export function extractConstStringArray(tsSource, constName) {
  const match = new RegExp(
    `export\\s+const\\s+${constName}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*as\\s+const`
  ).exec(tsSource);
  if (!match) {
    throw new Error(`Could not find 'export const ${constName} = [...] as const'`);
  }
  return [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map(m => m[1]);
}

export function validateManifestParity(repoRoot) {
  const jsonText = readFileSync(resolve(repoRoot, MANIFEST_JSON_PATH), 'utf8');
  const tsText = readFileSync(resolve(repoRoot, MANIFEST_TS_PATH), 'utf8');
  const manifest = JSON.parse(jsonText);

  const webJsonIds = (manifest.projects?.['kilocode-app']?.rules ?? []).map(r => r.id);
  const gwJsonIds = (manifest.projects?.['kilocode-ai-gateway']?.rules ?? []).map(r => r.id);

  const webTsIds = extractConstStringArray(tsText, 'WEB_FIREWALL_RATE_LIMIT_IDS');
  const gwTsIds = extractConstStringArray(tsText, 'AI_GATEWAY_FIREWALL_RATE_LIMIT_IDS');

  return { webJsonIds, webTsIds, gwJsonIds, gwTsIds, manifest };
}
