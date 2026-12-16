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

const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|mdx)$/;
const NON_PROD_FILE =
  /(?:^|\/)(?:test|tests|__tests__|__mocks__|fixtures|stories)\/|\.(?:test|spec|stories|d)\.[^/]+$/;

// Match static, side-effect, dynamic `import(...)`, and `require(...)` specifiers,
// then decode JS string escapes (\xHH, \uHHHH, \u{...}, etc.). Zero-dependency so
// this guard runs inside the no-install `plugin-contract` CI job.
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
