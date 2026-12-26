import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './validate.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const MODULES_DIRECTORY = 'apps/mobile/modules';
const SKIPPED_DIRECTORIES = new Set([
  '__fixtures__',
  '__tests__',
  'androidTest',
  'commonTest',
  'fixtures',
  'test',
]);
const COMMIT_PATTERN = /(?:\?\.|\.)\s*commit\s*\(\s*\)/g;
const SHARED_PREFERENCES_PATTERN = /\b(?:SharedPreferences|getSharedPreferences)\b/;
const CONTEXT_KEYWORDS = new Set(['if', 'while', 'when']);
const NO_CALL_KEYWORDS = new Set([
  'as',
  'break',
  'catch',
  'class',
  'continue',
  'do',
  'else',
  'enum',
  'finally',
  'for',
  'fun',
  'object',
  'package',
  'try',
  'val',
  'var',
]);

// One entry per legacy occurrence. Delete the matching entry in the same PR as the remediation.
const baseline = [
  'unchecked-commit apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt',
  'unchecked-commit apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt',
  'unchecked-commit apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt',
  'unchecked-commit apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt',
];

const BRACKET_PAIRS = { ')': '(', ']': '[', '}': '{' };
const IDENT_CHAR = /[\w$]/;

function sanitizeKotlin(source) {
  const code = source.split('');
  const mask = (start, end) => {
    const limit = Math.min(end, source.length);
    for (let index = Math.max(0, start); index < limit; index++) {
      if (source[index] === '\n' || source[index] === '\r') continue;
      code[index] = ' ';
    }
  };

  let cursor = 0;
  while (cursor < source.length) {
    const char = source[cursor];
    if (char === '/' && source[cursor + 1] === '/') {
      const start = cursor;
      while (cursor < source.length && source[cursor] !== '\n') cursor++;
      mask(start, cursor);
      continue;
    }
    if (char === '/' && source[cursor + 1] === '*') {
      const start = cursor;
      cursor += 2;
      let depth = 1;
      while (cursor < source.length && depth > 0) {
        if (source[cursor] === '/' && source[cursor + 1] === '*') {
          depth++;
          cursor += 2;
        } else if (source[cursor] === '*' && source[cursor + 1] === '/') {
          depth--;
          cursor += 2;
        } else {
          cursor++;
        }
      }
      mask(start, cursor);
      continue;
    }
    if (char === '"') {
      const start = cursor;
      if (source[cursor + 1] === '"' && source[cursor + 2] === '"') {
        cursor += 3;
        while (
          cursor < source.length &&
          !(source[cursor] === '"' && source[cursor + 1] === '"' && source[cursor + 2] === '"')
        ) {
          cursor++;
        }
        if (cursor < source.length) cursor += 3;
        mask(start, cursor);
        continue;
      }
      cursor++;
      while (cursor < source.length) {
        if (source[cursor] === '\\') {
          cursor += 2;
          continue;
        }
        if (source[cursor] === '"') {
          cursor++;
          break;
        }
        if (source[cursor] === '\n') break;
        cursor++;
      }
      mask(start, cursor);
      continue;
    }
    if (char === "'") {
      const start = cursor;
      cursor++;
      while (cursor < source.length) {
        if (source[cursor] === '\\') {
          cursor += 2;
          continue;
        }
        if (source[cursor] === "'") {
          cursor++;
          break;
        }
        if (source[cursor] === '\n') break;
        cursor++;
      }
      mask(start, cursor);
      continue;
    }
    cursor++;
  }
  return code.join('');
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

function skipWhitespaceBack(code, index) {
  let cursor = index;
  while (cursor >= 0 && /\s/.test(code[cursor])) cursor--;
  return cursor;
}

function skipWhitespaceForward(code, index) {
  let cursor = index;
  while (cursor < code.length && /\s/.test(code[cursor])) cursor++;
  return cursor;
}

function consumeIdentifierBack(code, index) {
  let cursor = index;
  while (cursor >= 0 && IDENT_CHAR.test(code[cursor])) cursor--;
  return cursor;
}

function receiverStart(code, dotIndex) {
  let cursor = skipWhitespaceBack(code, dotIndex - 1);
  while (cursor >= 0) {
    const char = code[cursor];
    if (char === ')' || char === ']' || char === '}') {
      const open = matchingOpen(code, cursor);
      if (open < 0) return cursor + 1;
      const before = skipWhitespaceBack(code, open - 1);
      if (before >= 0 && (char === ')' || char === '}') && IDENT_CHAR.test(code[before])) {
        cursor = consumeIdentifierBack(code, before);
        const dot = skipWhitespaceBack(code, cursor);
        if (dot >= 0 && code[dot] === '.') {
          cursor = skipWhitespaceBack(code, dot - (code[dot - 1] === '?' ? 2 : 1));
          continue;
        }
        return cursor + 1;
      }
      if (before >= 0 && code[before] === '.') {
        cursor = skipWhitespaceBack(code, before - (code[before - 1] === '?' ? 2 : 1));
        continue;
      }
      if (before >= 0 && (code[before] === ')' || code[before] === ']' || code[before] === '}')) {
        cursor = before;
        continue;
      }
      return open;
    }
    if (IDENT_CHAR.test(char)) {
      const before = skipWhitespaceBack(code, consumeIdentifierBack(code, cursor));
      if (before >= 0 && code[before] === '.') {
        cursor = skipWhitespaceBack(code, before - (code[before - 1] === '?' ? 2 : 1));
        continue;
      }
      return before + 1;
    }
    return cursor + 1;
  }
  return 0;
}

function isChecked(code, start, end) {
  const after = skipWhitespaceForward(code, end);
  if (code[after] === '&' && code[after + 1] === '&') return true;
  if (code[after] === '|' && code[after + 1] === '|') return true;
  if (code[after] === '-' && code[after + 1] === '>') return true;
  if (code[after] === '?' && code[after + 1] === ':') return true;
  if (code[after] === '=' && code[after + 1] === '=') return true;
  if (code[after] === '!' && code[after + 1] === '=') return true;

  let left = skipWhitespaceBack(code, start - 1);
  while (left >= 0) {
    const char = code[left];
    if (char === '!') return true;
    if ((char === '&' && code[left - 1] === '&') || (char === '|' && code[left - 1] === '|')) {
      return true;
    }
    if (char === '=') return true;
    if (char === '(') {
      const tokenEnd = skipWhitespaceBack(code, left - 1);
      if (tokenEnd >= 0 && IDENT_CHAR.test(code[tokenEnd])) {
        const tokenStart = consumeIdentifierBack(code, tokenEnd);
        const token = code.slice(tokenStart + 1, tokenEnd + 1);
        if (CONTEXT_KEYWORDS.has(token) || token === 'return') return true;
        if (!NO_CALL_KEYWORDS.has(token)) return true;
      }
      left = skipWhitespaceBack(code, left - 1);
      continue;
    }
    if (IDENT_CHAR.test(char)) {
      const tokenStart = consumeIdentifierBack(code, left);
      const token = code.slice(tokenStart + 1, left + 1);
      if (token === 'return') return true;
      if (code[tokenStart] === '@') {
        const labelStart = consumeIdentifierBack(code, tokenStart - 1);
        if (code.slice(labelStart + 1, tokenStart) === 'return') return true;
      }
      return false;
    }
    return false;
  }
  return false;
}

export function violations(files, waivers = baseline) {
  const remaining = [...waivers];
  const errors = [];
  for (const [path, source] of files) {
    if (!SHARED_PREFERENCES_PATTERN.test(source)) continue;
    const code = sanitizeKotlin(source);
    for (const match of code.matchAll(COMMIT_PATTERN)) {
      const dotIndex = match.index + (code[match.index] === '?' ? 1 : 0);
      const start = receiverStart(code, dotIndex);
      const end = match.index + match[0].length;
      if (isChecked(code, start, end)) continue;
      const key = `unchecked-commit ${path}`;
      const index = remaining.indexOf(key);
      if (index === -1) {
        const line = code.slice(0, match.index).split('\n').length;
        errors.push(`Unwaived ${key}:${line}`);
      } else {
        remaining.splice(index, 1);
      }
    }
  }
  return errors.concat(remaining.map(entry => `Remove stale waiver: ${entry}`));
}

function isTestPath(path) {
  const base = path.slice(path.lastIndexOf('/') + 1);
  return /(?:Test|Spec)\.kt$/.test(base) || /\.(?:test|spec)\.kt$/.test(base);
}

function listKotlinFiles(directory, root) {
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  );
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      files.push(...listKotlinFiles(path, root));
      continue;
    }
    if (!entry.name.endsWith('.kt')) continue;
    const relativePath = relative(root, path).replaceAll('\\', '/');
    if (isTestPath(relativePath)) continue;
    files.push(relativePath);
  }
  return files;
}

export function* trackedSources(root = DEFAULT_ROOT) {
  const modules = join(root, MODULES_DIRECTORY);
  let paths;
  try {
    paths = listKotlinFiles(modules, root);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const path of paths) {
    yield [path, readFileSync(join(root, path), 'utf8')];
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
