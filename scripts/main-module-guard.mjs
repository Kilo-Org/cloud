import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './validate.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SKIPPED_DIRECTORIES = new Set(['__fixtures__', '__tests__', 'fixtures']);

// One entry per legacy occurrence. Delete the matching entry in the same PR as the remediation.
const baseline = [
  'import-meta-main scripts/affected-workspaces.mjs',
  'import-meta-main scripts/changed-dependencies.mjs',
  'import-meta-main scripts/ci/check-cache-key.mjs',
  'import-meta-main scripts/ci/inherit-secret-bindings.mjs',
  'import-meta-main scripts/ci/match-path-filters.mjs',
  'import-meta-main scripts/ci/match-path-filters.mjs',
  'import-meta-main scripts/ci/resolve-base-sha.mjs',
  'import-meta-main scripts/ci/scan-commit-range-trufflehog.mjs',
  'import-meta-main scripts/ci/verify-kwf-receipt.mjs',
  'import-meta-main scripts/ci/verify-kwf-verified-pr.mjs',
  'import-meta-main scripts/ci/verify-main-tree-reuse.mjs',
  'import-meta-main scripts/deploy-bundle.mjs',
  'import-meta-main scripts/sync-eas-secrets.mjs',
  'import-meta-main scripts/ttsc-plugin-key.mjs',
  'path-to-file-url-argv scripts/inspect-mobile-artifacts.mjs',
  'path-to-file-url-argv scripts/kilo-app-changelog-rewrite-history.mjs',
  'path-to-file-url-argv scripts/kilo-app-release-notes.mjs',
  'path-to-file-url-argv scripts/kilo-app-release-upload-cap.mjs',
  'path-to-file-url-argv scripts/kilo-extension-release-notes.mjs',
  'path-to-file-url-argv scripts/kilo-extension-sbom.mjs',
  'path-to-file-url-argv scripts/kilo-mcp-release-notes.mjs',
  'path-to-file-url-argv scripts/kilo-mcp-sbom.mjs',
  'path-to-file-url-argv scripts/mobile-sbom.mjs',
  'argv-file-url-template scripts/sts-deployment-watch.mjs',
  'realpath-argv scripts/vercel-app-decision.mjs',
  'realpath-argv scripts/vercel-live-commit.mjs',
];

const rules = [
  // `import.meta.main` needs Node 24.2+, while package.json admits older 24.x releases.
  ['import-meta-main', /\bimport\.meta\.main\b/g, false],
  ['path-to-file-url-argv', /\bpathToFileURL\s*\(\s*(?:resolve\s*\(\s*)?process\.argv\[1\]/g, true],
  ['argv-file-url-template', /`file:\/\/\$\{\s*process\.argv\[1\]\s*\}`/g, true],
  ['realpath-argv', /\breal\s*\(\s*process\.argv\[1\]\s*\)/g, true],
];

const guardPatterns = [
  /\bprocess\.argv\[1\]\s*&&/,
  /\bBoolean\s*\(\s*process\.argv\[1\]\s*\)\s*&&/,
  /\btypeof\s+process\.argv\[1\]\s*===\s*['"]string['"]\s*&&/,
];

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'instanceof',
  'in',
  'of',
  'yield',
  'await',
  'else',
  'do',
]);

function regexCanStart(prefix) {
  const trimmed = prefix.trimEnd();
  if (trimmed.length === 0) return true;
  const last = trimmed[trimmed.length - 1];
  if ('=(:,[!&|?{};+-*%^~<>'.includes(last)) return true;
  const word = /([A-Za-z_$][\w$]*)$/.exec(trimmed)?.[1];
  return word !== undefined && REGEX_PREFIX_KEYWORDS.has(word);
}

function copyRegexLiteral(source, start) {
  let result = '';
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const char = source[index];
    result += char;
    index++;
    if (char === '\\') {
      if (index < source.length) result += source[index++];
      continue;
    }
    if (char === '\n') break;
    if (char === '[') {
      inClass = true;
    } else if (char === ']') {
      inClass = false;
    } else if (char === '/' && !inClass) {
      break;
    }
  }
  return { result, index };
}

function stripComments(source) {
  let result = '';
  let quote = null;
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (quote) {
      result += char;
      if (char === '\\') {
        index++;
        if (index < source.length) result += source[index];
      } else if (char === quote) {
        quote = null;
      }
      index++;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      result += char;
      index++;
      continue;
    }
    if (char === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') {
        result += ' ';
        index++;
      }
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      result += '  ';
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        result += source[index] === '\n' ? '\n' : ' ';
        index++;
      }
      if (index < source.length) {
        result += '  ';
        index += 2;
      }
      continue;
    }
    if (char === '/' && regexCanStart(result)) {
      const regex = copyRegexLiteral(source, index);
      result += `/${regex.result}`;
      index = regex.index;
      continue;
    }
    result += char;
    index++;
  }
  return result;
}

function hasGuardBefore(source, index) {
  const boundary = Math.max(
    source.lastIndexOf(';', index - 1),
    source.lastIndexOf('{', index - 1),
    source.lastIndexOf('}', index - 1)
  );
  const prefix = source.slice(boundary + 1, index);
  return guardPatterns.some(pattern => pattern.test(prefix));
}

export function violations(files, waivers = baseline) {
  const remaining = [...waivers];
  const errors = [];
  for (const [path, source] of files) {
    const code = stripComments(source);
    for (const [name, pattern, requiresGuard] of rules) {
      for (const match of code.matchAll(pattern)) {
        if (requiresGuard && hasGuardBefore(code, match.index)) continue;
        const key = `${name} ${path}`;
        const index = remaining.indexOf(key);
        if (index === -1) {
          const line = code.slice(0, match.index).split('\n').length;
          errors.push(`Unwaived ${key}:${line}`);
        } else {
          remaining.splice(index, 1);
        }
      }
    }
  }
  return errors.concat(remaining.map(entry => `Remove stale waiver: ${entry}`));
}

function listScriptFiles(directory) {
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  );
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) files.push(...listScriptFiles(path));
      continue;
    }
    if (!entry.name.endsWith('.mjs')) continue;
    if (/\.(?:test|spec)[.-]/.test(entry.name)) continue;
    files.push(path);
  }
  return files;
}

export function* trackedSources(root = DEFAULT_ROOT) {
  for (const file of listScriptFiles(join(root, 'scripts'))) {
    yield [relative(root, file).replaceAll('\\', '/'), readFileSync(file, 'utf8')];
  }
}

export function run(files = trackedSources()) {
  const errors = violations(files);
  for (const error of errors) console.error(error);
  return errors.length === 0 ? 0 : 1;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = run();
}
