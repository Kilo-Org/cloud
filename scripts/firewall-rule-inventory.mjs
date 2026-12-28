// Static guard for Vercel Firewall SDK rate-limit rules:
// 1. Only the canonical shared firewall module may import `@vercel/firewall`
//    or call `checkRateLimit(...)` in production code.
// 2. The typed TS ID lists (`firewall-rate-limit-manifest.ts`) are generated
//    from the canonical per-project JSON manifest (`vercel-firewall-rules.json`).
//
// Regenerate after editing the manifest:
//   node scripts/firewall-rule-inventory.mjs --write

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateManifest } from './vercel-firewall-rules.mjs';

export const MANIFEST_JSON_PATH = 'packages/web-shared/src/lib/vercel-firewall-rules.json';
export const MANIFEST_TS_PATH = 'packages/web-shared/src/lib/firewall-rate-limit-manifest.ts';

export const ALLOWED_FIREWALL_WRAPPERS = new Set([
  'packages/web-shared/src/lib/firewall-rate-limit.ts',
]);

const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|mdx)$/;
const NON_PROD_FILE =
  /(?:^|\/)(?:test|tests|__tests__|__mocks__|fixtures|stories)\/|\.(?:test|spec|stories|d)\.[^/]+$/;

// Match static, side-effect, dynamic `import(...)`, and `require(...)` specifiers,
// then decode JS string escapes (\xHH, \uHHHH, \u{...}, etc.). Zero-dependency so
// this guard runs inside the no-install `repo-guards` CI job.
// Single-pass left-to-right scanner: matches code-level import/require specifiers
// first, and consumes any other string/template literal whole so quoted import
// examples inside diagnostic strings never false-positive.
const CODE_OR_STRING_RE =
  /\b(?:from\s*|import\s*|(?:import|require)\s*\(\s*)(['"`])((?:\\[\s\S]|(?!\1)[^\\\n])*)\1|(['"`])(?:\\[\s\S]|(?!\3)[^\\\n])*\3/g;
const DIRECT_CALL_RE = /\bcheckRateLimit\s*\(/g;

function decodeJsStringLiteral(raw) {
  return raw
    .replace(/\\\r?\n/g, '')
    .replace(
      /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(.))/g,
      (_, braceHex, uHex, xHex, ch) => {
        if (braceHex) return String.fromCodePoint(parseInt(braceHex, 16));
        if (uHex) return String.fromCharCode(parseInt(uHex, 16));
        if (xHex) return String.fromCharCode(parseInt(xHex, 16));
        if (ch === 'n') return '\n';
        if (ch === 'r') return '\r';
        if (ch === 't') return '\t';
        return ch;
      }
    );
}

// Strips // and /* */ comments while preserving string literals and line numbers.
function stripCommentsPreservingLines(source) {
  return source.replace(
    /(['"`])(?:\\[\s\S]|(?!\1)[^\\\n])*\1|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    match => {
      if (match.startsWith('/*')) return match.replace(/[^\n]/g, ' ');
      if (match.startsWith('//')) return '';
      return match;
    }
  );
}

// Blanks string/template literal contents (keeping line numbers) before scanning for calls.
function blankStringLiterals(source) {
  return source.replace(/(['"`])(?:\\[\s\S]|(?!\1)[^\\\n])*\1/g, match =>
    match.replace(/[^\n]/g, ' ')
  );
}

export function listTrackedProductionFiles(repoRoot) {
  const out = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    }
  );
  return out
    .split('\0')
    .filter(Boolean)
    .map(file => file.replace(/\\/g, '/'))
    .filter(file => SOURCE_FILE.test(file) && !NON_PROD_FILE.test(file));
}

export function scanSourceForDirectFirewallUsage(file, source) {
  const cleaned = stripCommentsPreservingLines(source);
  const violations = [];
  CODE_OR_STRING_RE.lastIndex = 0;
  let match;
  while ((match = CODE_OR_STRING_RE.exec(cleaned)) !== null) {
    if (match[2] !== undefined && decodeJsStringLiteral(match[2]) === '@vercel/firewall') {
      const line = cleaned.slice(0, match.index).split('\n').length;
      violations.push({ file, line, text: match[0].replace(/\s+/g, ' ').trim() });
    }
  }
  const withoutStrings = blankStringLiterals(cleaned);
  DIRECT_CALL_RE.lastIndex = 0;
  while ((match = DIRECT_CALL_RE.exec(withoutStrings)) !== null) {
    const line = withoutStrings.slice(0, match.index).split('\n').length;
    violations.push({ file, line, text: match[0].replace(/\s+/g, ' ').trim() });
  }
  return violations;
}

export function scanDirectFirewallUsages(repoRoot) {
  const violations = [];
  for (const rel of listTrackedProductionFiles(repoRoot)) {
    const normalized = posix.normalize(rel);
    if (ALLOWED_FIREWALL_WRAPPERS.has(normalized)) continue;
    let text;
    try {
      text = readFileSync(resolve(repoRoot, normalized), 'utf8');
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') continue;
      throw error;
    }
    violations.push(...scanSourceForDirectFirewallUsage(normalized, text));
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

export function renderTypedManifest(manifest, source = MANIFEST_JSON_PATH) {
  validateManifest(manifest, source);
  const renderIds = (constName, projectName) => {
    const rules = manifest.projects[projectName]?.rules ?? [];
    const lines = rules.map(rule => `  '${rule.id}',`).join('\n');
    return `export const ${constName} = [\n${lines}\n] as const;`;
  };
  const renderWindows = (constName, typeName, projectName) => {
    const rules = manifest.projects[projectName]?.rules ?? [];
    const lines = rules.map(rule => `  '${rule.id}': ${rule.window},`).join('\n');
    const header = `export const ${constName}: Record<${typeName}, number> = {`;
    // Match the 100-column formatter: wrap the generic when the header would overflow.
    const declaration =
      header.length > 100
        ? `export const ${constName}: Record<\n  ${typeName},\n  number\n> = {`
        : header;
    return `${declaration}\n${lines}\n};`;
  };
  return `/**
 * Typed Vercel Firewall SDK rate-limit rule IDs per Vercel project.
 *
 * GENERATED from \`vercel-firewall-rules.json\` in this directory by
 * \`node scripts/firewall-rule-inventory.mjs --write\`. Do not edit by hand.
 */

${renderIds('WEB_FIREWALL_RATE_LIMIT_IDS', 'kilocode-app')}

export type WebFirewallRateLimitId = (typeof WEB_FIREWALL_RATE_LIMIT_IDS)[number];

${renderWindows('WEB_FIREWALL_RATE_LIMIT_WINDOWS_SECONDS', 'WebFirewallRateLimitId', 'kilocode-app')}

${renderIds('AI_GATEWAY_FIREWALL_RATE_LIMIT_IDS', 'kilocode-ai-gateway')}

export type AiGatewayFirewallRateLimitId = (typeof AI_GATEWAY_FIREWALL_RATE_LIMIT_IDS)[number];

${renderWindows('AI_GATEWAY_FIREWALL_RATE_LIMIT_WINDOWS_SECONDS', 'AiGatewayFirewallRateLimitId', 'kilocode-ai-gateway')}
`;
}

export function loadManifestJson(repoRoot) {
  const jsonText = readFileSync(resolve(repoRoot, MANIFEST_JSON_PATH), 'utf8');
  return JSON.parse(jsonText);
}

export function validateManifestParity(repoRoot) {
  const manifest = loadManifestJson(repoRoot);
  const tsText = readFileSync(resolve(repoRoot, MANIFEST_TS_PATH), 'utf8');

  const webJsonIds = (manifest.projects?.['kilocode-app']?.rules ?? []).map(r => r.id);
  const gwJsonIds = (manifest.projects?.['kilocode-ai-gateway']?.rules ?? []).map(r => r.id);

  const webTsIds = extractConstStringArray(tsText, 'WEB_FIREWALL_RATE_LIMIT_IDS');
  const gwTsIds = extractConstStringArray(tsText, 'AI_GATEWAY_FIREWALL_RATE_LIMIT_IDS');

  return { webJsonIds, webTsIds, gwJsonIds, gwTsIds, manifest };
}

function main(argv) {
  const repoRoot = resolve(import.meta.dirname, '..');
  const manifest = loadManifestJson(repoRoot);
  const rendered = renderTypedManifest(manifest);
  const tsPath = resolve(repoRoot, MANIFEST_TS_PATH);
  if (argv.includes('--write')) {
    writeFileSync(tsPath, rendered);
    return;
  }
  const current = readFileSync(tsPath, 'utf8');
  if (current !== rendered) {
    process.stderr.write(
      `${MANIFEST_TS_PATH} is stale. Run: node scripts/firewall-rule-inventory.mjs --write\n`
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
