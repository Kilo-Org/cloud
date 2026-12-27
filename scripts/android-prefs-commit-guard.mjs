import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './validate.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SKIPPED_DIRECTORIES = new Set([
  '.gradle',
  '__fixtures__',
  '__tests__',
  'build',
  'fixtures',
  'test',
]);
const RULE = 'unchecked-prefs-commit';

// One entry per legacy occurrence. Delete the matching entry in the same PR as the remediation.
const baseline = [
  `${RULE} apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt`,
  `${RULE} apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt`,
  `${RULE} apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt`,
  `${RULE} apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt`,
];

const BRACKET_PAIRS = { ')': '(', ']': '[', '}': '{' };
const IDENTIFIER = /[A-Za-z0-9_$]/;
const CONSUMING_KEYWORDS = new Set([
  'assert',
  'check',
  'do',
  'else',
  'if',
  'require',
  'return',
  'throw',
  'when',
  'while',
]);

function maskRange(chars, source, start, end) {
  const limit = Math.min(end, source.length);
  for (let index = Math.max(0, start); index < limit; index++) {
    if (source[index] === '\n' || source[index] === '\r') continue;
    chars[index] = ' ';
  }
}

function isTripleQuote(source, index) {
  return source[index] === '"' && source[index + 1] === '"' && source[index + 2] === '"';
}

function stripKotlinCommentsAndLiterals(source) {
  const chars = source.split('');
  const mask = (start, end) => maskRange(chars, source, start, end);
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '/' && source[index + 1] === '/') {
      const start = index;
      index += 2;
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') {
        index++;
      }
      mask(start, index);
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      const start = index;
      index += 2;
      let depth = 1;
      while (index < source.length && depth > 0) {
        if (source[index] === '/' && source[index + 1] === '*') {
          depth++;
          index += 2;
        } else if (source[index] === '*' && source[index + 1] === '/') {
          depth--;
          index += 2;
        } else {
          index++;
        }
      }
      mask(start, index);
      continue;
    }
    if (isTripleQuote(source, index)) {
      const start = index;
      index += 3;
      while (index < source.length && !isTripleQuote(source, index)) {
        index++;
      }
      if (index < source.length) index += 3;
      mask(start, index);
      continue;
    }
    if (char === '"' || char === "'") {
      const start = index;
      index++;
      while (index < source.length) {
        if (source[index] === '\\') {
          index = Math.min(index + 2, source.length);
          continue;
        }
        if (source[index] === char) {
          index++;
          break;
        }
        if (source[index] === '\n' || source[index] === '\r') break;
        index++;
      }
      mask(start, index);
      continue;
    }
    index++;
  }
  return chars.join('');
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
  let pos = index;
  while (pos > 0 && /\s/.test(code[pos - 1])) pos--;
  return pos;
}

function consumePostfixModifiers(code, index) {
  let pos = index;
  while (pos > 0 && (code[pos - 1] === '!' || code[pos - 1] === '?')) {
    if (code[pos - 1] === '!' && code[pos - 2] === '!') {
      pos -= 2;
      continue;
    }
    break;
  }
  return pos;
}

function consumeTermBack(code, index) {
  let pos = index;
  if (pos === 0) return pos;
  const char = code[pos - 1];
  if (IDENTIFIER.test(char)) {
    while (pos > 0 && IDENTIFIER.test(code[pos - 1])) pos--;
    return pos;
  }
  if (char === ')' || char === ']' || char === '}') {
    const open = matchingOpen(code, pos - 1);
    if (open < 0) return index;
    pos = open;
    let callee = pos;
    while (callee > 0 && /[ \t]/.test(code[callee - 1])) callee--;
    if (callee > 0 && IDENTIFIER.test(code[callee - 1])) {
      while (callee > 0 && IDENTIFIER.test(code[callee - 1])) callee--;
      pos = callee;
    }
    return pos;
  }
  return pos;
}

function receiverStart(code, callStart) {
  let pos = skipWhitespaceBack(code, callStart);
  if (code[pos - 1] !== '.') return -1;
  pos--;
  if (code[pos - 1] === '?') pos--;
  pos = skipWhitespaceBack(code, pos);

  while (pos > 0) {
    const afterModifiers = consumePostfixModifiers(code, pos);
    const termStart = consumeTermBack(code, afterModifiers);
    if (termStart === pos) break;
    pos = termStart;
    const probe = skipWhitespaceBack(code, pos);
    if (code[probe - 1] === '.') {
      let dot = probe - 1;
      if (code[dot - 1] === '?') dot--;
      pos = skipWhitespaceBack(code, dot);
      continue;
    }
    break;
  }
  return pos;
}

function isSuffixConsuming(code, end) {
  let pos = end;
  while (pos < code.length && /\s/.test(code[pos])) pos++;
  if (pos >= code.length) return false;
  const rest = code.slice(pos, pos + 3);
  if (
    rest.startsWith('?.') ||
    rest.startsWith('?:') ||
    rest.startsWith('&&') ||
    rest.startsWith('||') ||
    rest.startsWith('==') ||
    rest.startsWith('!=') ||
    rest.startsWith('<=') ||
    rest.startsWith('>=') ||
    rest.startsWith('->')
  ) {
    return true;
  }
  const char = code[pos];
  if (char === '.' || char === ',' || char === ')' || char === ']') return true;
  if ('+-*/%<>'.includes(char)) return true;
  if (rest.startsWith('as') && !IDENTIFIER.test(code[pos + 2] ?? '')) return true;
  return false;
}

function isPrefixConsuming(code, expressionStart) {
  let pos = skipWhitespaceBack(code, expressionStart);
  if (pos === 0) return false;
  const char = code[pos - 1];
  if (IDENTIFIER.test(char)) {
    const wordEnd = pos;
    while (pos > 0 && IDENTIFIER.test(code[pos - 1])) pos--;
    return CONSUMING_KEYWORDS.has(code.slice(pos, wordEnd));
  }
  if (
    char === '(' ||
    char === '[' ||
    char === ',' ||
    char === '=' ||
    char === '<' ||
    char === '>' ||
    char === '+' ||
    char === '-' ||
    char === '*' ||
    char === '/' ||
    char === '%' ||
    char === '?' ||
    char === ':'
  ) {
    return true;
  }
  if (char === '!') return code[pos - 2] !== '!';
  if (char === '&' || char === '|') return code[pos - 2] === char;
  return false;
}

function isCheckedCommit(code, callStart, callEnd) {
  if (isSuffixConsuming(code, callEnd)) return true;
  const receiver = receiverStart(code, callStart);
  if (receiver < 0) return false;
  return isPrefixConsuming(code, receiver);
}

export function violations(files, waivers = baseline) {
  const remaining = [...waivers];
  const errors = [];
  for (const [path, source] of files) {
    const code = stripKotlinCommentsAndLiterals(source);
    if (!/\bSharedPreferences\b/.test(code)) continue;
    for (const match of code.matchAll(/\bcommit\s*\(\s*\)/g)) {
      const callStart = match.index;
      const callEnd = callStart + match[0].length;
      const receiver = receiverStart(code, callStart);
      if (receiver < 0) continue;
      if (isCheckedCommit(code, callStart, callEnd)) continue;
      const key = `${RULE} ${path}`;
      const waiverIndex = remaining.indexOf(key);
      if (waiverIndex === -1) {
        const line = code.slice(0, callStart).split('\n').length;
        errors.push(`Unwaived ${key}:${line}`);
      } else {
        remaining.splice(waiverIndex, 1);
      }
    }
  }
  return errors.concat(remaining.map(entry => `Remove stale waiver: ${entry}`));
}

function listKotlinFiles(directory) {
  if (!existsSync(directory)) return [];
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  );
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) files.push(...listKotlinFiles(path));
      continue;
    }
    if (!entry.name.endsWith('.kt')) continue;
    files.push(path);
  }
  return files;
}

export function* trackedSources(root = DEFAULT_ROOT) {
  for (const file of listKotlinFiles(join(root, 'apps', 'mobile', 'modules'))) {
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
