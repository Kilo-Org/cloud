import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './validate.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const RULE = 'prefs-json';
const SKIPPED_SEGMENTS = new Set([
  '__fixtures__',
  '__tests__',
  'androidTest',
  'fixtures',
  'test',
  'tests',
]);

const PREF_NAMES = '(?:prefs|preferences|state|store)';
const HOME_WIDGET_STORE =
  'apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt';
const SESSION_NOTIFICATIONS =
  'apps/mobile/modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/SessionNotifications.kt';

// One entry per legacy occurrence. Delete the matching entry in the same PR as the remediation.
export const baseline = [
  `${RULE} ${HOME_WIDGET_STORE}`,
  `${RULE} ${HOME_WIDGET_STORE}`,
  `${RULE} ${HOME_WIDGET_STORE}`,
  `${RULE} ${HOME_WIDGET_STORE}`,
  `${RULE} ${HOME_WIDGET_STORE}`,
  `${RULE} ${HOME_WIDGET_STORE}`,
  `${RULE} ${HOME_WIDGET_STORE}`,
  `${RULE} ${SESSION_NOTIFICATIONS}`,
  `${RULE} ${SESSION_NOTIFICATIONS}`,
  `${RULE} ${SESSION_NOTIFICATIONS}`,
  `${RULE} ${SESSION_NOTIFICATIONS}`,
];

function sanitize(source) {
  const output = source.split('');
  const mask = (start, end) => {
    const limit = Math.min(end, source.length);
    for (let index = Math.max(0, start); index < limit; index++) {
      if (source[index] === '\n' || source[index] === '\r') continue;
      output[index] = ' ';
    }
  };

  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '/' && source[index + 1] === '/') {
      let cursor = index + 2;
      while (cursor < source.length && source[cursor] !== '\n') cursor++;
      mask(index, cursor);
      index = cursor;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      let cursor = index + 2;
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
      mask(index, cursor);
      index = cursor;
      continue;
    }
    if (char === '"' && source[index + 1] === '"' && source[index + 2] === '"') {
      let cursor = index + 3;
      while (
        cursor < source.length &&
        !(source[cursor] === '"' && source[cursor + 1] === '"' && source[cursor + 2] === '"')
      ) {
        cursor++;
      }
      const end = Math.min(source.length, cursor + 3);
      mask(index, end);
      index = end;
      continue;
    }
    if (char === '"') {
      let cursor = index + 1;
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
      mask(index, cursor);
      index = cursor;
      continue;
    }
    if (char === "'") {
      let cursor = index + 1;
      if (source[cursor] === '\\') cursor += 2;
      else cursor++;
      if (source[cursor] === "'") cursor++;
      mask(index, cursor);
      index = cursor;
      continue;
    }
    index++;
  }
  return output.join('');
}

function matchDelimiters(code) {
  const pairs = new Map();
  const stack = [];
  for (let index = 0; index < code.length; index++) {
    const char = code[index];
    if (char === '(' || char === '[' || char === '{') {
      stack.push(index);
    } else if (char === ')' || char === ']' || char === '}') {
      const open = stack.pop();
      if (open !== undefined) {
        pairs.set(open, index);
        pairs.set(index, open);
      }
    }
  }
  return pairs;
}

function braceBlocks(pairs, code) {
  const blocks = [];
  for (const [open, close] of pairs) {
    if (open < close && code[open] === '{') blocks.push({ open, close });
  }
  return blocks.sort((left, right) => left.open - right.open);
}

function expressionEnd(code, start) {
  let depth = 0;
  let index = start;
  let lastNonSpace = '';
  let seenNonSpace = false;
  while (index < code.length) {
    const char = code[index];
    if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char)) depth = Math.max(0, depth - 1);
    if (char === '\n' && depth === 0) {
      let cursor = index + 1;
      while (cursor < code.length && /[ \t\r]/.test(code[cursor])) cursor++;
      const next = code[cursor];
      if (
        !seenNonSpace ||
        next === '.' ||
        next === '?' ||
        next === ':' ||
        next === ',' ||
        next === '+' ||
        next === '-' ||
        next === '*' ||
        next === '/' ||
        next === '&' ||
        next === '|' ||
        '=+-*/&|.,?:'.includes(lastNonSpace)
      ) {
        index = cursor;
        continue;
      }
      return index;
    }
    if (!/\s/.test(char)) {
      lastNonSpace = char;
      seenNonSpace = true;
    }
    index++;
  }
  return index;
}

const FUN_PATTERN = /\bfun\s+(?:<[^>{}()]*>\s*)?(?:[A-Za-z_]\w*\s*\.\s*)*(?:[A-Za-z_]\w*)\s*\(/g;

function functionRanges(code, pairs) {
  const ranges = [];
  for (const match of code.matchAll(FUN_PATTERN)) {
    const openParen = match.index + match[0].length - 1;
    const closeParen = pairs.get(openParen);
    if (closeParen === undefined) continue;
    let cursor = closeParen + 1;
    let angleDepth = 0;
    let bodyStart = -1;
    let bodyKind = null;
    while (cursor < code.length) {
      const char = code[cursor];
      if (char === '<') {
        angleDepth++;
        cursor++;
        continue;
      }
      if (char === '>' && angleDepth > 0) {
        angleDepth--;
        cursor++;
        continue;
      }
      if (angleDepth > 0) {
        cursor++;
        continue;
      }
      if (char === '{') {
        bodyStart = cursor;
        bodyKind = 'block';
        break;
      }
      if (char === '=') {
        bodyStart = cursor;
        bodyKind = 'expr';
        break;
      }
      if (char === '\n') {
        const rest = code.slice(cursor + 1);
        const nextFunction =
          /^\s*(?:@\w+\s+)*(?:private |internal |public |protected |override |suspend |inline )*fun\b/;
        if (nextFunction.test(rest)) break;
      }
      cursor++;
    }
    if (bodyStart < 0) continue;
    let end;
    if (bodyKind === 'block') {
      const close = pairs.get(bodyStart);
      end = close === undefined ? bodyStart + 1 : close + 1;
    } else {
      end = expressionEnd(code, bodyStart + 1);
    }
    ranges.push({
      start: match.index,
      end,
      openParen,
      closeParen,
      extensionReceiver: /\bfun\s+SharedPreferences\s*\./.test(code.slice(match.index, openParen)),
    });
  }
  return ranges.sort((left, right) => left.start - right.start || right.end - left.end);
}

function functionAt(ranges, index) {
  let found = null;
  for (const range of ranges) {
    if (range.start <= index && index < range.end) {
      if (
        found === null ||
        range.start > found.start ||
        (range.start === found.start && range.end < found.end)
      ) {
        found = range;
      }
    }
  }
  return found;
}

function containsPrefsSource(text, allowBareGetString = false) {
  if (/\bgetSharedPreferences\s*\(/.test(text)) return true;
  if (new RegExp(`\\b${PREF_NAMES}\\s*\\(`).test(text)) return true;
  if (
    new RegExp(`\\b${PREF_NAMES}\\s*(?:\\?\\.|\\.)\\s*(?:getString|getStringSet|all)\\b`).test(text)
  ) {
    return true;
  }
  if (allowBareGetString) {
    if (/\b(?:getString|getStringSet)\s*\(/.test(text)) return true;
    if (/\.\s*all\b/.test(text)) return true;
  }
  return false;
}

function referencesTainted(text, tainted) {
  for (const name of tainted) {
    if (new RegExp(`\\b${name}\\b`).test(text)) return true;
  }
  return false;
}

function isTaintedExpression(text, tainted, allowBareGetString) {
  return referencesTainted(text, tainted) || containsPrefsSource(text, allowBareGetString);
}

function findLoops(segment, segmentPairs) {
  const loops = [];
  for (const match of segment.matchAll(/\bfor\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = segmentPairs.get(open);
    if (close === undefined) continue;
    const inside = segment.slice(open + 1, close);
    const parsed = /^\s*([A-Za-z_]\w*)\s+in\s+([\s\S]+)$/.exec(inside);
    if (parsed === null) continue;
    loops.push({ name: parsed[1], expression: parsed[2] });
  }
  return loops;
}

function collectTainted(code, range, pairs) {
  const tainted = new Set();
  const params = code.slice(range.openParen + 1, range.closeParen);
  for (const match of params.matchAll(
    /\b([A-Za-z_]\w*)\s*:\s*(?:[A-Za-z_]\w*\.)*SharedPreferences\b/g
  )) {
    tainted.add(match[1]);
  }

  const segment = code.slice(range.start, range.end);
  const segmentPairs = matchDelimiters(segment);
  const declarations = [];
  for (const match of segment.matchAll(/\b(?:val|var)\s+([A-Za-z_]\w*)\b/g)) {
    const name = match[1];
    let cursor = match.index + match[0].length;
    let depth = 0;
    let equals = -1;
    while (cursor < segment.length) {
      const char = segment[cursor];
      if ('([{<'.includes(char)) depth++;
      else if (')]}>'.includes(char)) depth = Math.max(0, depth - 1);
      if (
        depth === 0 &&
        char === '=' &&
        segment[cursor + 1] !== '=' &&
        segment[cursor - 1] !== '=' &&
        segment[cursor - 1] !== '!' &&
        segment[cursor - 1] !== '<' &&
        segment[cursor - 1] !== '>'
      ) {
        equals = cursor;
        break;
      }
      if (depth === 0 && char === '\n') break;
      cursor++;
    }
    if (equals === -1) continue;
    const type = segment.slice(match.index + match[0].length, equals);
    if (/\b(?:[A-Za-z_]\w*\.)*SharedPreferences\b/.test(type)) tainted.add(name);
    const end = expressionEnd(segment, equals + 1);
    declarations.push({ name, expression: segment.slice(equals + 1, end) });
  }

  const loops = findLoops(segment, segmentPairs);
  let changed = true;
  while (changed) {
    changed = false;
    for (const declaration of declarations) {
      if (tainted.has(declaration.name)) continue;
      if (isTaintedExpression(declaration.expression, tainted, range.extensionReceiver)) {
        tainted.add(declaration.name);
        changed = true;
      }
    }
    for (const loop of loops) {
      if (tainted.has(loop.name)) continue;
      if (isTaintedExpression(loop.expression, tainted, range.extensionReceiver)) {
        tainted.add(loop.name);
        changed = true;
      }
    }
  }
  return tainted;
}

function isGuarded(code, pairs, blocks, index) {
  const enclosing = blocks
    .filter(block => block.open < index && index < block.close)
    .sort((left, right) => right.open - left.open);
  for (const block of enclosing) {
    const before = code.slice(Math.max(0, block.open - 80), block.open);
    if (/\brunCatching\s*$/.test(before)) return true;
    if (/\btry\s*$/.test(before)) {
      let cursor = block.close + 1;
      while (cursor < code.length) {
        while (cursor < code.length && /\s/.test(code[cursor])) cursor++;
        const match = /^catch\s*\(([^)]*)\)\s*\{/.exec(code.slice(cursor));
        if (match === null) break;
        if (/:\s*(?:[A-Za-z_]\w*\.)*(?:JSONException|Exception|Throwable)\b/.test(match[1])) {
          return true;
        }
        const catchOpen = cursor + match[0].length - 1;
        const catchClose = pairs.get(catchOpen);
        if (catchClose === undefined) break;
        cursor = catchClose + 1;
      }
    }
  }
  return false;
}

const LAMBDA_PATTERN =
  /(?:\.\s*)?(?:let|run|also|forEach|map|filter|flatMap|mapNotNull|filterNotNull)\s*$/;

function lambdaReceiverPrefix(code, keywordIndex) {
  let start = code.lastIndexOf('\n', keywordIndex - 1) + 1;
  let prefix = code.slice(start, keywordIndex);
  let cursor = start;
  while ((prefix.trim() === '' || /^\s*[?.]/.test(prefix)) && cursor > 0) {
    const previousEnd = cursor - 1;
    const previousStart = code.lastIndexOf('\n', previousEnd - 1) + 1;
    prefix = code.slice(previousStart, keywordIndex);
    cursor = previousStart;
    if (keywordIndex - cursor > 1000) break;
  }
  return prefix;
}

function isTaintedLambdaArgument(code, blocks, index, argumentText, tainted, range) {
  const enclosing = blocks
    .filter(block => block.open < index && index < block.close)
    .sort((left, right) => right.open - left.open);
  for (const block of enclosing) {
    const beforeStart = Math.max(0, block.open - 120);
    const before = code.slice(beforeStart, block.open);
    const match = LAMBDA_PATTERN.exec(before);
    if (match === null) continue;
    const keywordIndex = beforeStart + match.index;
    const header = code.slice(block.open + 1, Math.min(block.close, block.open + 200));
    const arrow = /^\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*->/.exec(header);
    const params = arrow === null ? ['it'] : arrow[1].split(',').map(name => name.trim());
    if (!params.some(name => new RegExp(`\\b${name}\\b`).test(argumentText))) continue;
    const receiver = lambdaReceiverPrefix(code, keywordIndex);
    if (isTaintedExpression(receiver, tainted, range.extensionReceiver)) return true;
  }
  return false;
}

export function violations(files, waivers = baseline) {
  const remaining = [...waivers];
  const errors = [];
  for (const [path, source] of files) {
    const code = sanitize(source);
    const pairs = matchDelimiters(code);
    const blocks = braceBlocks(pairs, code);
    const ranges = functionRanges(code, pairs);
    const taintCache = new Map();
    for (const match of code.matchAll(/\b(?:JSONObject|JSONArray)\s*\(/g)) {
      const open = match.index + match[0].length - 1;
      const close = pairs.get(open);
      if (close === undefined) continue;
      const argument = code.slice(open + 1, close).trim();
      if (argument === '') continue;
      if (isGuarded(code, pairs, blocks, match.index)) continue;
      const range = functionAt(ranges, match.index);
      let tainted;
      if (range === null) continue;
      if (taintCache.has(range.start)) {
        tainted = taintCache.get(range.start);
      } else {
        tainted = collectTainted(code, range, pairs);
        taintCache.set(range.start, tainted);
      }
      const taintedArgument =
        isTaintedExpression(argument, tainted, range.extensionReceiver) ||
        isTaintedLambdaArgument(code, blocks, match.index, argument, tainted, range);
      if (!taintedArgument) continue;
      const index = remaining.indexOf(`${RULE} ${path}`);
      if (index === -1) {
        const line = source.slice(0, match.index).split('\n').length;
        errors.push(`Unwaived ${RULE} ${path}:${line}`);
      } else {
        remaining.splice(index, 1);
      }
    }
  }
  return errors.concat(remaining.map(entry => `Remove stale waiver: ${entry}`));
}

export function* trackedSources(root = DEFAULT_ROOT) {
  const modules = join(root, 'apps/mobile/modules');
  if (!existsSync(modules)) return;
  const files = [];
  const walk = directory => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    );
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_SEGMENTS.has(entry.name)) continue;
        walk(path);
        continue;
      }
      if (!entry.name.endsWith('.kt')) continue;
      const relativePath = relative(root, path).replaceAll('\\', '/');
      if (!relativePath.includes('/android/src/main/')) continue;
      if (relativePath.split('/').some(segment => SKIPPED_SEGMENTS.has(segment))) {
        continue;
      }
      files.push([relativePath, path]);
    }
  };
  walk(modules);
  files.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  for (const [relativePath, path] of files) {
    yield [relativePath, readFileSync(path, 'utf8')];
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
