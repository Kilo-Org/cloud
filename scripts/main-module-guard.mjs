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
  ['import-meta-main', /\bimport\.meta\.main\b/g, 'code', false],
  [
    'path-to-file-url-argv',
    /\bpathToFileURL\s*\(\s*(?:resolve\s*\(\s*)?process\.argv\[1\]/g,
    'code',
    true,
  ],
  ['argv-file-url-template', /`file:\/\/\$\{\s*process\.argv\[1\]\s*\}`/g, 'templates', true],
  ['realpath-argv', /\breal\s*\(\s*process\.argv\[1\]\s*\)/g, 'code', true],
];

const guardOperandPatterns = [
  /^\s*process\.argv\[1\]\s*$/,
  /^\s*Boolean\s*\(\s*process\.argv\[1\]\s*\)\s*$/,
  /^\s*typeof\s+process\.argv\[1\]\s*===\s*['"]string['"]\s*$/,
];

const STOP_KEYWORDS = new Set([
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'default',
  'do',
  'else',
  'export',
  'extends',
  'finally',
  'for',
  'function',
  'if',
  'let',
  'return',
  'switch',
  'throw',
  'try',
  'var',
  'while',
]);

const BRACKET_PAIRS = { ')': '(', ']': '[', '}': '{' };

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

function regexCanStart(code, index) {
  let cursor = index - 1;
  while (cursor >= 0 && /\s/.test(code[cursor])) cursor--;
  if (cursor < 0) return true;
  const last = code[cursor];
  if ('=(:,[!&|?{};+-*%^~<>'.includes(last)) return true;
  let start = cursor;
  while (start >= 0 && /[\w$]/.test(code[start])) start--;
  if (start === cursor) return false;
  return REGEX_PREFIX_KEYWORDS.has(code.slice(start + 1, cursor + 1).join(''));
}

function scanRegexLiteral(source, start) {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') {
      index = Math.min(index + 2, source.length);
      continue;
    }
    if (char === '\n') return { end: index, closed: false };
    if (char === '[') {
      inClass = true;
    } else if (char === ']') {
      inClass = false;
    } else if (char === '/' && !inClass) {
      return { end: index + 1, closed: true };
    }
    index++;
  }
  return { end: index, closed: false };
}

function sanitize(source) {
  const code = source.split('');
  const templates = source.split('');
  const guard = source.split('');

  const mask = (buffers, start, end) => {
    const limit = Math.min(end, source.length);
    for (let index = Math.max(0, start); index < limit; index++) {
      if (source[index] === '\n' || source[index] === '\r') continue;
      for (const buffer of buffers) buffer[index] = ' ';
    }
  };

  const scanQuoted = start => {
    const quote = source[start];
    let cursor = start + 1;
    while (cursor < source.length) {
      const char = source[cursor];
      if (char === '\\') {
        cursor = Math.min(cursor + 2, source.length);
        continue;
      }
      if (char === quote) {
        mask([code, templates], start + 1, cursor);
        return cursor + 1;
      }
      if (char === '\n') {
        mask([code, templates], start + 1, cursor);
        return cursor;
      }
      cursor++;
    }
    mask([code, templates], start + 1, cursor);
    return cursor;
  };

  const scanTemplate = start => {
    let cursor = start + 1;
    while (cursor < source.length) {
      const char = source[cursor];
      if (char === '\\') {
        mask([code], cursor, cursor + 2);
        cursor = Math.min(cursor + 2, source.length);
        continue;
      }
      if (char === '`') return cursor + 1;
      if (char === '$' && source[cursor + 1] === '{') {
        cursor = scanCode(cursor + 2, true);
        if (source[cursor] === '}') cursor++;
        continue;
      }
      if (char !== '\n' && char !== '\r') code[cursor] = ' ';
      cursor++;
    }
    return cursor;
  };

  const scanCode = (start, stopAtClosingBrace) => {
    let cursor = start;
    let braceDepth = stopAtClosingBrace ? 1 : 0;
    while (cursor < source.length) {
      const char = source[cursor];
      if (char === '/' && source[cursor + 1] === '/') {
        const commentStart = cursor;
        while (cursor < source.length && source[cursor] !== '\n') cursor++;
        mask([code, templates, guard], commentStart, cursor);
        continue;
      }
      if (char === '/' && source[cursor + 1] === '*') {
        const commentStart = cursor;
        cursor += 2;
        while (cursor < source.length && !(source[cursor] === '*' && source[cursor + 1] === '/')) {
          cursor++;
        }
        if (cursor < source.length) cursor += 2;
        mask([code, templates, guard], commentStart, cursor);
        continue;
      }
      if (char === "'" || char === '"') {
        cursor = scanQuoted(cursor);
        continue;
      }
      if (char === '`') {
        cursor = scanTemplate(cursor);
        continue;
      }
      if (char === '/' && regexCanStart(code, cursor)) {
        const regex = scanRegexLiteral(source, cursor);
        mask([code, templates], cursor + 1, regex.closed ? regex.end - 1 : regex.end);
        cursor = regex.end;
        continue;
      }
      if (stopAtClosingBrace) {
        if (char === '{') {
          braceDepth++;
        } else if (char === '}') {
          braceDepth--;
          if (braceDepth === 0) return cursor;
        }
      }
      cursor++;
    }
    return cursor;
  };

  scanCode(0, false);
  return {
    code: code.join(''),
    templates: templates.join(''),
    guard: guard.join(''),
  };
}

function matchingOpen(code, closeIndex) {
  const stack = [code[closeIndex]];
  for (let index = closeIndex - 1; index >= 0; index--) {
    const char = code[index];
    if (char === ')' || char === ']' || char === '}') {
      stack.push(char);
    } else if (char === '(' || char === '[' || char === '{') {
      if (BRACKET_PAIRS[stack[stack.length - 1]] !== char) return -1;
      stack.pop();
      if (stack.length === 0) return index;
    }
  }
  return -1;
}

function enclosingOpen(code, index) {
  const stack = [];
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const char = code[cursor];
    if (char === ')' || char === ']' || char === '}') {
      stack.push(char);
    } else if (char === '(' || char === '[' || char === '{') {
      if (stack.length === 0) return cursor;
      if (BRACKET_PAIRS[stack[stack.length - 1]] !== char) return -1;
      stack.pop();
    }
  }
  return -1;
}

function operandStart(code, end) {
  let index = end;
  while (index > 0) {
    const char = code[index - 1];
    if (char === ')' || char === ']' || char === '}') {
      const open = matchingOpen(code, index - 1);
      if (open < 0) break;
      index = open;
      continue;
    }
    if (
      char === '(' ||
      char === '[' ||
      char === '{' ||
      char === ';' ||
      char === ',' ||
      char === '?' ||
      char === ':'
    ) {
      break;
    }
    if ((char === '&' && code[index - 2] === '&') || (char === '|' && code[index - 2] === '|')) {
      break;
    }
    if (/[\w$]/.test(char)) {
      let start = index;
      while (start > 0 && /[\w$]/.test(code[start - 1])) start--;
      if (STOP_KEYWORDS.has(code.slice(start, index))) return index;
      index = start;
      continue;
    }
    if (char === '>') {
      if (code[index - 2] === '=') break;
      index--;
      continue;
    }
    if (char === '=') {
      const previous = code[index - 2];
      const next = code[index];
      if (
        next !== '=' &&
        previous !== '=' &&
        previous !== '!' &&
        previous !== '<' &&
        previous !== '>'
      ) {
        break;
      }
      index--;
      continue;
    }
    index--;
  }
  return index;
}

function hasGuardBefore(code, guard, index) {
  let focal = index;
  let cursor = index;
  while (cursor > 0) {
    const char = code[cursor - 1];
    if (char === ')' || char === ']' || char === '}') {
      const open = matchingOpen(code, cursor - 1);
      if (open < 0) return false;
      cursor = open;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') {
      cursor--;
      continue;
    }
    if (char === '&' && code[cursor - 2] === '&') {
      const operator = cursor - 2;
      const start = operandStart(code, operator);
      const operand = guard.slice(start, operator);
      if (guardOperandPatterns.some(pattern => pattern.test(operand))) return true;
      cursor = operator;
      continue;
    }
    if (char === ';') return false;
    if (char === '?' && code[cursor] === '.') {
      cursor--;
      continue;
    }
    if (
      char === ',' ||
      char === '?' ||
      char === ':' ||
      (char === '|' && code[cursor - 2] === '|')
    ) {
      const open = enclosingOpen(code, focal);
      if (open < 0) return false;
      focal = open;
      cursor = open;
      continue;
    }
    if (char === '>') {
      if (code[cursor - 2] === '=') return false;
      cursor--;
      continue;
    }
    if (char === '=') {
      const previous = code[cursor - 2];
      const next = code[cursor];
      if (
        next === '=' ||
        previous === '=' ||
        previous === '!' ||
        previous === '<' ||
        previous === '>'
      ) {
        cursor--;
        continue;
      }
      const open = enclosingOpen(code, focal);
      if (open < 0) return false;
      focal = open;
      cursor = open;
      continue;
    }
    if (/[\w$]/.test(char)) {
      let start = cursor;
      while (start > 0 && /[\w$]/.test(code[start - 1])) start--;
      if (STOP_KEYWORDS.has(code.slice(start, cursor))) return false;
      cursor = start;
      continue;
    }
    cursor--;
  }
  return false;
}

export function violations(files, waivers = baseline) {
  const remaining = [...waivers];
  const errors = [];
  for (const [path, source] of files) {
    const views = sanitize(source);
    for (const [name, pattern, view, requiresGuard] of rules) {
      const text = views[view];
      for (const match of text.matchAll(pattern)) {
        if (requiresGuard && hasGuardBefore(views.code, views.guard, match.index)) continue;
        const key = `${name} ${path}`;
        const index = remaining.indexOf(key);
        if (index === -1) {
          const line = text.slice(0, match.index).split('\n').length;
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
