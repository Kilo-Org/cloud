import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// One entry per legacy occurrence. Delete the matching entry in the same PR as the remediation.
export const baseline = [
  'apps/mobile/modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/SessionNotifications.kt:124',
  'apps/mobile/modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/SessionNotifications.kt:478',
  'apps/mobile/modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/SessionNotifications.kt:491',
  'apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt:132',
  'apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt:163',
  'apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt:205',
  'apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt:233',
  'apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt:236',
  'apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt:268',
];

function maskKotlin(source) {
  const out = source.split('');
  const blank = (from, to) => {
    for (let index = from; index < to; index++) {
      if (out[index] !== '\n' && out[index] !== '\r') out[index] = ' ';
    }
  };
  const keepDelimiters = (from, to, quote) => {
    blank(from, to);
    out[from] = quote;
    if (to - 1 > from && source[to - 1] === quote) out[to - 1] = quote;
  };
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '/' && source[index + 1] === '/') {
      let end = index + 2;
      while (end < source.length && source[end] !== '\n') end++;
      blank(index, end);
      index = end;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      let depth = 1;
      let end = index + 2;
      while (end < source.length && depth > 0) {
        if (source[end] === '/' && source[end + 1] === '*') {
          depth++;
          end += 2;
        } else if (source[end] === '*' && source[end + 1] === '/') {
          depth--;
          end += 2;
        } else {
          end++;
        }
      }
      blank(index, end);
      index = end;
      continue;
    }
    if (char === '"') {
      let end;
      if (source.startsWith('"""', index)) {
        end = index + 3;
        while (end < source.length && !source.startsWith('"""', end)) end++;
        end = Math.min(source.length, end + 3);
      } else {
        end = index + 1;
        while (end < source.length) {
          if (source[end] === '\\') {
            end += 2;
            continue;
          }
          if (source[end] === '"' || source[end] === '\n') {
            end++;
            break;
          }
          end++;
        }
      }
      keepDelimiters(index, end, '"');
      index = end;
      continue;
    }
    if (char === "'") {
      let end = index + 1;
      while (end < source.length) {
        if (source[end] === '\\') {
          end += 2;
          continue;
        }
        if (source[end] === "'" || source[end] === '\n') {
          end++;
          break;
        }
        end++;
      }
      keepDelimiters(index, end, "'");
      index = end;
      continue;
    }
    index++;
  }
  return out.join('');
}

function buildBraces(masked) {
  const close = new Map();
  const stack = [];
  for (let index = 0; index < masked.length; index++) {
    if (masked[index] === '{') stack.push(index);
    else if (masked[index] === '}' && stack.length > 0) close.set(stack.pop(), index);
  }
  const pairs = [...close.entries()]
    .map(([open, end]) => ({ open, close: end }))
    .sort((left, right) => left.open - right.open);
  return { braceClose: close, pairs };
}

function findMatchingOpen(text, closeIndex, openChar, closeChar) {
  let depth = 0;
  for (let index = closeIndex; index >= 0; index--) {
    if (text[index] === closeChar) depth++;
    else if (text[index] === openChar) {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function findMatchingClose(text, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let index = openIndex; index < text.length; index++) {
    if (text[index] === openChar) depth++;
    else if (text[index] === closeChar) {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function enclosingBraces(pairs, index) {
  const result = [];
  for (let cursor = pairs.length - 1; cursor >= 0; cursor--) {
    if (pairs[cursor].open < index && pairs[cursor].close > index) result.push(pairs[cursor]);
  }
  return result;
}

function scopeClose(pairs, index) {
  for (let cursor = pairs.length - 1; cursor >= 0; cursor--) {
    if (pairs[cursor].open < index && pairs[cursor].close > index) return pairs[cursor].close;
  }
  return Number.POSITIVE_INFINITY;
}

function callArguments(text, openParen, closeParen) {
  const parts = [];
  let depth = 0;
  let start = openParen + 1;
  for (let index = openParen + 1; index < closeParen; index++) {
    const char = text[index];
    if (char === '(' || char === '[' || char === '{') depth++;
    else if (char === ')' || char === ']' || char === '}') depth = Math.max(0, depth - 1);
    else if (char === ',' && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  const tail = text.slice(start, closeParen);
  if (parts.length === 0) return tail.trim() === '' ? [] : [tail];
  if (tail.trim() !== '') parts.push(tail);
  return parts;
}

// SharedPreferences.getString(key, defValue) always has two arguments; one-argument getString calls
// belong to other APIs (Map-like readers, Resources, JS bridges) and are not SharedPreferences reads.
function hasPrefsGetString(masked) {
  const pattern = /\bgetString\s*\(/g;
  let match;
  while ((match = pattern.exec(masked)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = findMatchingClose(masked, open, '(', ')');
    if (close < 0) continue;
    const args = callArguments(masked, open, close);
    if (args.length !== 2) continue;
    if (/^R\s*\./.test(args[0].trim()) || /^\d+$/.test(args[0].trim())) continue;
    return true;
  }
  return false;
}

function scanReceiverStart(text, end) {
  let index = end - 1;
  let boundary = end;
  while (index >= 0) {
    const char = text[index];
    if (/\s/.test(char)) {
      let previous = index;
      while (previous >= 0 && /\s/.test(text[previous])) previous--;
      if (previous >= 0) {
        const prev = text[previous];
        const acrossLines = text.slice(previous + 1, index + 1).includes('\n');
        if (
          prev === '.' ||
          prev === ')' ||
          prev === ']' ||
          prev === '}' ||
          (!acrossLines && /[A-Za-z0-9_]/.test(prev))
        ) {
          index = previous;
          continue;
        }
      }
      break;
    }
    if (char === ')' || char === ']' || char === '}') {
      const openChar = char === ')' ? '(' : char === ']' ? '[' : '{';
      const open = findMatchingOpen(text, index, openChar, char);
      if (open < 0) break;
      boundary = open;
      index = open - 1;
      continue;
    }
    if (char === '!' && text[index - 1] === '!') {
      index -= 2;
      continue;
    }
    if (/[A-Za-z0-9_]/.test(char)) {
      let start = index;
      while (start >= 0 && /[A-Za-z0-9_]/.test(text[start])) start--;
      const word = text.slice(start + 1, index + 1);
      if (
        [
          'return',
          'val',
          'var',
          'fun',
          'if',
          'else',
          'when',
          'while',
          'for',
          'throw',
          'is',
          'as',
          'in',
        ].includes(word)
      ) {
        break;
      }
      boundary = start + 1;
      index = start;
      continue;
    }
    if (char === '.') {
      index--;
      if (text[index] === '?') index--;
      continue;
    }
    break;
  }
  return boundary;
}

function lambdaReceiver(masked, braceOpen) {
  let index = braceOpen - 1;
  while (index >= 0 && /\s/.test(masked[index])) index--;
  const endWord = index + 1;
  let startWord = index;
  while (startWord >= 0 && /[A-Za-z0-9_]/.test(masked[startWord])) startWord--;
  const method = masked.slice(startWord + 1, endWord);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(method)) return null;
  let cursor = startWord;
  while (cursor >= 0 && /\s/.test(masked[cursor])) cursor--;
  if (masked[cursor] !== '.') return null;
  cursor--;
  if (masked[cursor] === '?') cursor--;
  const receiverEnd = cursor + 1;
  const receiverStart = scanReceiverStart(masked, receiverEnd);
  return { method, receiver: masked.slice(receiverStart, receiverEnd) };
}

function lambdaParam(masked, braceOpen, method) {
  let index = braceOpen + 1;
  while (index < masked.length && /\s/.test(masked[index])) index++;
  const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*->/.exec(masked.slice(index, index + 120));
  if (match) return match[1];
  return method === 'run' || method === 'apply' ? 'this' : 'it';
}

function statementEnd(text, start) {
  let parens = 0;
  let brackets = 0;
  let braces = 0;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (char === '(') parens++;
    else if (char === ')') parens = Math.max(0, parens - 1);
    else if (char === '[') brackets++;
    else if (char === ']') brackets = Math.max(0, brackets - 1);
    else if (char === '{') braces++;
    else if (char === '}') {
      if (braces === 0) return index;
      braces--;
    } else if (parens === 0 && brackets === 0 && braces === 0) {
      if (char === ';') return index;
      if (char === '\n') {
        let previous = index - 1;
        while (previous >= 0 && /[ \t\r]/.test(text[previous])) previous--;
        const before = previous >= 0 ? text[previous] : '';
        if (`=.,?:+-*/|&`.includes(before)) continue;
        let next = index + 1;
        while (next < text.length && /[ \t\r]/.test(text[next])) next++;
        if (text[next] === '.' || (text[next] === '?' && text[next + 1] === '.')) continue;
        return index;
      }
    }
  }
  return text.length;
}

const kotlinKeywords = new Set([
  'val',
  'var',
  'fun',
  'if',
  'else',
  'when',
  'while',
  'for',
  'return',
  'throw',
  'is',
  'as',
  'in',
  'null',
  'true',
  'false',
  'try',
  'catch',
  'finally',
  'object',
  'class',
  'interface',
  'package',
  'import',
]);

function expressionIdentifiers(expression) {
  const result = [];
  const pattern = /[A-Za-z_][A-Za-z0-9_]*/g;
  let match;
  while ((match = pattern.exec(expression)) !== null) {
    const name = match[0];
    if (kotlinKeywords.has(name)) continue;
    if (name === 'this') {
      result.push(name);
      continue;
    }
    if (match.index > 0 && expression[match.index - 1] === '.') continue;
    let after = match.index + name.length;
    while (after < expression.length && /\s/.test(expression[after])) after++;
    if (expression[after] === '=' && expression[after + 1] !== '=' && expression[after - 1] !== '=')
      continue;
    result.push(name);
  }
  return result;
}

function resolveDeclaration(masked, pairs, name, beforeIndex) {
  const prefix = masked.slice(0, beforeIndex);
  const declaration = /\b(?:val|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]*)?=\s*/g;
  let best = null;
  let match;
  while ((match = declaration.exec(prefix)) !== null) {
    if (match[1] !== name) continue;
    const rhsStart = match.index + match[0].length;
    const rhsEnd = statementEnd(masked, rhsStart);
    if (beforeIndex < rhsEnd) continue;
    if (beforeIndex >= scopeClose(pairs, match.index)) continue;
    if (!best || match.index > best.index) {
      best = { index: match.index, rhs: masked.slice(rhsStart, rhsEnd) };
    }
  }
  return best;
}

function expressionIsPrefsDerived(masked, pairs, expression, beforeIndex, depth) {
  if (hasPrefsGetString(expression)) return true;
  if (depth <= 0) return false;
  for (const name of expressionIdentifiers(expression)) {
    if (identifierIsPrefsDerived(masked, pairs, name, beforeIndex, depth - 1)) return true;
  }
  return false;
}

function identifierIsPrefsDerived(masked, pairs, name, beforeIndex, depth) {
  for (const pair of enclosingBraces(pairs, beforeIndex)) {
    const receiver = lambdaReceiver(masked, pair.open);
    if (!receiver) continue;
    if (lambdaParam(masked, pair.open, receiver.method) !== name) continue;
    if (hasPrefsGetString(receiver.receiver)) return true;
    if (depth <= 0) return false;
    return expressionIsPrefsDerived(masked, pairs, receiver.receiver, pair.open, depth - 1);
  }
  const declaration = resolveDeclaration(masked, pairs, name, beforeIndex);
  if (!declaration) return false;
  return hasPrefsGetString(declaration.rhs);
}

function isPrefsDerived(masked, parseIndex, parseEnd, pairs) {
  const args = masked.slice(parseIndex, parseEnd).trim();
  if (args === '') return false;
  if (hasPrefsGetString(args)) return true;
  for (const name of expressionIdentifiers(args)) {
    if (identifierIsPrefsDerived(masked, pairs, name, parseIndex, 4)) return true;
  }
  return false;
}

function isCaughtJsonType(header) {
  const colon = header.indexOf(':');
  if (colon < 0) return false;
  const types = header
    .slice(colon + 1)
    .split('|')
    .map(type => type.replace(/\s+/g, ''));
  return types.some(type =>
    [
      'JSONException',
      'org.json.JSONException',
      'Exception',
      'java.lang.Exception',
      'kotlin.Exception',
      'Throwable',
      'java.lang.Throwable',
      'kotlin.Throwable',
    ].includes(type)
  );
}

function tryCatchesJsonException(masked, braceClose, close) {
  let cursor = close + 1;
  while (true) {
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
    if (!masked.startsWith('catch', cursor) || /[A-Za-z0-9_]/.test(masked[cursor + 5] ?? ''))
      return false;
    cursor += 5;
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
    if (masked[cursor] !== '(') return false;
    const headerClose = findMatchingClose(masked, cursor, '(', ')');
    if (headerClose < 0) return false;
    const header = masked.slice(cursor + 1, headerClose);
    if (isCaughtJsonType(header)) return true;
    cursor = headerClose + 1;
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
    if (masked[cursor] !== '{') return false;
    const bodyClose = braceClose.get(cursor);
    if (bodyClose === undefined) return false;
    cursor = bodyClose + 1;
  }
}

function guardedRanges(masked, braceClose) {
  const ranges = [];
  const collect = (pattern, requireJsonCatch) => {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(masked)) !== null) {
      const open = match.index + match[0].lastIndexOf('{');
      const close = braceClose.get(open);
      if (close === undefined) continue;
      if (requireJsonCatch && !tryCatchesJsonException(masked, braceClose, close)) continue;
      ranges.push([open, close]);
    }
  };
  collect(/\btry\s*\{/g, true);
  collect(/\brunCatching(?:\s*<[^>{}\n]*>)?\s*\{/g, false);
  return ranges;
}

export function findUnguardedPrefsJsonParses(source) {
  const masked = maskKotlin(source);
  const { braceClose, pairs } = buildBraces(masked);
  const guarded = guardedRanges(masked, braceClose);
  const findings = [];
  const call = /\b(JSONObject|JSONArray)\s*\(/g;
  let match;
  while ((match = call.exec(masked)) !== null) {
    const openParen = match.index + match[0].length - 1;
    const closeParen = findMatchingClose(masked, openParen, '(', ')');
    if (closeParen < 0) continue;
    if (guarded.some(([open, close]) => match.index > open && match.index < close)) continue;
    if (!isPrefsDerived(masked, openParen + 1, closeParen, pairs)) continue;
    const line = source.slice(0, match.index).split('\n').length;
    findings.push({ line, kind: match[1] });
  }
  return findings;
}

export function violations(files, waivers = baseline) {
  const remaining = [...waivers];
  const errors = [];
  for (const [path, source] of files) {
    for (const finding of findUnguardedPrefsJsonParses(source)) {
      const key = `${path}:${finding.line}`;
      const index = remaining.indexOf(key);
      if (index === -1) {
        errors.push(`Unwaived prefs ${finding.kind} parse: ${key}`);
      } else {
        remaining.splice(index, 1);
      }
    }
  }
  return errors.concat(remaining.map(entry => `Remove stale waiver: ${entry}`));
}

function ktFiles(directory) {
  const files = [];
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (['build', 'node_modules', '.gradle', '.cxx', '.idea'].includes(entry.name)) continue;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...ktFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.kt')) files.push(full);
  }
  return files;
}

export function* trackedSources(root = fileURLToPath(new URL('../', import.meta.url))) {
  const modules = join(root, 'apps/mobile/modules');
  for (const file of ktFiles(modules)) {
    yield [relative(root, file).split('\\').join('/'), readFileSync(file, 'utf8')];
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  return pathToFileURL(process.argv[1]).href === import.meta.url;
}

if (isMain()) {
  const errors = violations(trackedSources());
  if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('android-prefs-json-guard: ok');
  }
}
