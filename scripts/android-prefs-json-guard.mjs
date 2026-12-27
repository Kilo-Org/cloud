import { isMainModule } from './validate.mjs';
import {
  matchingOpen,
  stripKotlinCommentsAndLiterals,
  trackedSources,
} from './android-prefs-commit-guard.mjs';

export { trackedSources };

const RULE = 'unguarded-prefs-json';

// One entry per legacy occurrence, identified by path and line. Delete the
// matching entry in the same PR as the remediation.
const baseline = [
  `${RULE} apps/mobile/modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/SessionNotifications.kt:63`,
  `${RULE} apps/mobile/modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/SessionNotifications.kt:124`,
  `${RULE} apps/mobile/modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/SessionNotifications.kt:478`,
  `${RULE} apps/mobile/modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/SessionNotifications.kt:491`,
  `${RULE} apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt:60`,
  `${RULE} apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt:143`,
  `${RULE} apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt:174`,
  `${RULE} apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt:216`,
  `${RULE} apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt:244`,
  `${RULE} apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt:247`,
  `${RULE} apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt:279`,
];

const BRACKET_PAIRS = { ')': '(', ']': '[', '}': '{' };
const OPEN_TO_CLOSE = { '(': ')', '[': ']', '{': '}' };
const IDENTIFIER = /[A-Za-z0-9_$]/;
const LAMBDA_METHODS = new Set([
  'all',
  'also',
  'any',
  'filter',
  'filterNot',
  'first',
  'firstOrNull',
  'flatMap',
  'forEach',
  'getOrDefault',
  'getOrElse',
  'getOrNull',
  'last',
  'lastOrNull',
  'let',
  'map',
  'mapNotNull',
  'none',
  'onEach',
  'onFailure',
  'onSuccess',
  'orElse',
  'recover',
  'recoverCatching',
  'run',
  'takeIf',
  'takeUnless',
  'use',
]);

function matchingClose(code, openIndex) {
  const stack = [code[openIndex]];
  for (let index = openIndex + 1; index < code.length; index++) {
    const char = code[index];
    if (Object.hasOwn(OPEN_TO_CLOSE, char)) {
      stack.push(char);
    } else if (Object.hasOwn(BRACKET_PAIRS, char)) {
      if (OPEN_TO_CLOSE[stack[stack.length - 1]] !== char) return -1;
      stack.pop();
      if (stack.length === 0) return index;
    }
  }
  return -1;
}

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (Object.hasOwn(OPEN_TO_CLOSE, char)) {
      depth++;
    } else if (Object.hasOwn(BRACKET_PAIRS, char)) {
      depth = Math.max(0, depth - 1);
    } else if (char === ',' && depth === 0) {
      parts.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail.length > 0 || parts.length > 0) parts.push(tail);
  return parts;
}

function escapeIdentifier(name) {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function referencesIdentifier(text, name) {
  return new RegExp(`(?<![A-Za-z0-9_$])${escapeIdentifier(name)}(?![A-Za-z0-9_$])`).test(text);
}

function receiverExpressionStart(code, dotIndex) {
  let pos = dotIndex;
  while (pos > 0 && /\s/.test(code[pos - 1])) pos--;
  if (code[pos - 1] === '?' || code[pos - 1] === '!') {
    if (code[pos - 1] === '!' && code[pos - 2] === '!') pos -= 2;
    else pos--;
  }
  while (pos > 0) {
    const char = code[pos - 1];
    if (char === ')' || char === ']' || char === '}') {
      const open = matchingOpen(code, pos - 1);
      if (open < 0) break;
      pos = open;
      let callee = pos;
      while (callee > 0 && /[ \t]/.test(code[callee - 1])) callee--;
      const calleeEnd = callee;
      while (callee > 0 && IDENTIFIER.test(code[callee - 1])) callee--;
      if (callee < calleeEnd) pos = callee;
    } else if (IDENTIFIER.test(char)) {
      while (pos > 0 && IDENTIFIER.test(code[pos - 1])) pos--;
    } else {
      break;
    }
    while (pos > 0 && /\s/.test(code[pos - 1])) pos--;
    if (code[pos - 1] === '.') {
      let dot = pos - 1;
      if (code[dot - 1] === '?') dot--;
      pos = dot;
      continue;
    }
    break;
  }
  return pos;
}

function findExpressionBodyEnd(code, start) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let seenToken = false;
  for (let index = start; index < code.length; index++) {
    const char = code[index];
    if (!/\s/.test(char)) seenToken = true;
    if (char === '(') paren++;
    else if (char === ')') paren = Math.max(0, paren - 1);
    else if (char === '[') bracket++;
    else if (char === ']') bracket = Math.max(0, bracket - 1);
    else if (char === '{') brace++;
    else if (char === '}') {
      if (brace === 0 && paren === 0 && bracket === 0) return index;
      brace = Math.max(0, brace - 1);
    } else if (
      (char === '\n' || char === '\r') &&
      seenToken &&
      paren === 0 &&
      bracket === 0 &&
      brace === 0
    ) {
      const before = code.slice(start, index).trimEnd();
      const beforeChar = before[before.length - 1] ?? '';
      let next = index + 1;
      while (next < code.length && /\s/.test(code[next])) next++;
      const nextText = code.slice(next, next + 8);
      const continues =
        /[+\-*/%=<>&|?:.,(]/.test(beforeChar) ||
        /^[.?:&|]/.test(nextText) ||
        /^(?:else|catch|finally)\b/.test(nextText) ||
        nextText.startsWith('{');
      if (!continues) return index;
    }
  }
  return code.length;
}

function findFunctionRanges(code) {
  const ranges = [];
  const re = /\bfun\b/g;
  let match;
  while ((match = re.exec(code))) {
    let pos = match.index + 3;
    while (
      pos < code.length &&
      code[pos] !== '(' &&
      code[pos] !== '\n' &&
      code[pos] !== '\r' &&
      code[pos] !== '{' &&
      code[pos] !== '='
    ) {
      pos++;
    }
    if (code[pos] !== '(') continue;
    const paramsClose = matchingClose(code, pos);
    if (paramsClose < 0) continue;
    let nameEnd = pos;
    while (nameEnd > match.index && /\s/.test(code[nameEnd - 1])) nameEnd--;
    let nameStart = nameEnd;
    while (nameStart > match.index && IDENTIFIER.test(code[nameStart - 1])) nameStart--;
    const name = code.slice(nameStart, nameEnd);
    const paramsText = code.slice(pos + 1, paramsClose);
    let scan = paramsClose + 1;
    let bodyStart = -1;
    let bodyEnd = -1;
    while (scan < code.length) {
      const char = code[scan];
      if (char === '{') {
        const close = matchingClose(code, scan);
        if (close < 0) break;
        bodyStart = scan;
        bodyEnd = close;
        break;
      }
      if (char === '=') {
        bodyStart = scan + 1;
        bodyEnd = Math.min(findExpressionBodyEnd(code, scan + 1), code.length);
        break;
      }
      if (char === '\n' || char === '\r') {
        let next = scan + 1;
        while (next < code.length && /\s/.test(code[next])) next++;
        if (code[next] === '{' || code[next] === '=' || code[next] === ':') {
          scan = next;
          continue;
        }
        break;
      }
      if (char === ';' || char === ',') break;
      scan++;
    }
    if (bodyStart >= 0) {
      ranges.push({ start: match.index, bodyStart, bodyEnd, name, paramsText });
    }
  }
  return ranges;
}

function findPrefsHelpers(code, ranges) {
  const helpers = new Set(['getSharedPreferences']);
  for (const range of ranges) {
    if (!range.name) continue;
    if (/\bgetSharedPreferences\s*\(/.test(code.slice(range.bodyStart, range.bodyEnd + 1))) {
      helpers.add(range.name);
    }
  }
  return helpers;
}

function extractPrefsParams(paramsText) {
  const names = [];
  for (const part of splitTopLevel(paramsText)) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    const type = part.slice(colon + 1);
    if (!/SharedPreferences\b/.test(type) || /SharedPreferences\s*\.\s*Editor\b/.test(type)) {
      continue;
    }
    const nameMatch = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(part.slice(0, colon).trim());
    if (nameMatch) names.push(nameMatch[1]);
  }
  return names;
}

function collectDeclarations(code, range, allRanges) {
  const nested = allRanges.filter(
    other => other !== range && other.start > range.start && other.bodyEnd <= range.bodyEnd
  );
  const inNested = pos => nested.some(other => pos >= other.start && pos <= other.bodyEnd);
  const declarations = [];
  const bodyText = code.slice(range.bodyStart, range.bodyEnd + 1);
  for (const match of bodyText.matchAll(/\b(?:val|var)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const pos = range.bodyStart + match.index;
    if (inNested(pos)) continue;
    let eq = -1;
    for (let index = pos + match[0].length; index < range.bodyEnd; index++) {
      const char = code[index];
      if (
        char === '=' &&
        code[index + 1] !== '=' &&
        code[index - 1] !== '=' &&
        code[index - 1] !== '!' &&
        code[index - 1] !== '<' &&
        code[index - 1] !== '>'
      ) {
        eq = index;
        break;
      }
      if (char === '\n' || char === '\r') break;
    }
    if (eq < 0) continue;
    const rhsStart = eq + 1;
    const rhsEnd = Math.min(findExpressionBodyEnd(code, rhsStart), range.bodyEnd);
    declarations.push({
      name: match[1],
      rhs: code.slice(rhsStart, rhsEnd),
      pos,
    });
  }
  for (const match of bodyText.matchAll(/\bfor\s*\(/g)) {
    const pos = range.bodyStart + match.index;
    if (inNested(pos)) continue;
    const open = pos + match[0].length - 1;
    const close = matchingClose(code, open);
    if (close < 0 || close > range.bodyEnd) continue;
    const header = code.slice(open + 1, close);
    const loopMatch = /^\s*(?:val\s+)?([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([\s\S]+)$/.exec(header);
    if (!loopMatch) continue;
    declarations.push({
      name: loopMatch[1],
      rhs: loopMatch[2],
      pos,
    });
  }
  declarations.sort((left, right) => left.pos - right.pos);
  return declarations;
}

function isPrefsText(text, context) {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/\bgetSharedPreferences\s*\(/.test(trimmed)) return true;
  for (const name of context.prefsVars) {
    if (referencesIdentifier(trimmed, name)) return true;
  }
  for (const name of context.prefsHelpers) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_$])${escapeIdentifier(name)}\\s*\\(`);
    if (pattern.test(trimmed)) return true;
  }
  return false;
}

function hasPrefsRead(text, context) {
  for (const match of text.matchAll(/\.\s*getString\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = matchingClose(text, open);
    if (close < 0) continue;
    const args = splitTopLevel(text.slice(open + 1, close));
    if (args.length === 2) return true;
  }
  for (const match of text.matchAll(/\.\s*all\b/g)) {
    const dotIndex = match.index + match[0].indexOf('.');
    let next = match.index + match[0].length;
    while (next < text.length && /\s/.test(text[next])) next++;
    if (text[next] === '(' || text[next] === '{') continue;
    const receiverStart = receiverExpressionStart(text, dotIndex);
    if (receiverStart < 0) continue;
    if (isPrefsText(text.slice(receiverStart, dotIndex), context)) return true;
  }
  return false;
}

function isTextTainted(text, context) {
  if (!text.trim()) return false;
  if (hasPrefsRead(text, context)) return true;
  for (const name of context.tainted) {
    if (referencesIdentifier(text, name)) return true;
  }
  return false;
}

function findTaintedLambdas(code, range, context) {
  const lambdas = [];
  for (const match of code.slice(range.bodyStart, range.bodyEnd + 1).matchAll(/\{/g)) {
    const braceStart = range.bodyStart + match.index;
    if (braceStart <= range.bodyStart) continue;
    const prefix = code.slice(range.bodyStart, braceStart).trimEnd();
    const callMatch = /(\?\.|\.)\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?$/.exec(prefix);
    if (!callMatch || !LAMBDA_METHODS.has(callMatch[2])) continue;
    const dotIndex = range.bodyStart + callMatch.index + (callMatch[1] === '?.' ? 1 : 0);
    const receiverStart = receiverExpressionStart(code, dotIndex);
    if (receiverStart < 0) continue;
    const receiverText = code.slice(receiverStart, dotIndex);
    if (!isTextTainted(receiverText, context)) continue;
    const braceEnd = matchingClose(code, braceStart);
    if (braceEnd < 0) continue;
    const lead = code.slice(braceStart + 1, Math.min(braceEnd, braceStart + 200));
    let params;
    const multi = /^\s*\(([^)]*)\)\s*->/.exec(lead);
    const single = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*->/.exec(lead);
    if (multi) {
      params = multi[1]
        .split(',')
        .map(part => part.trim().split(':')[0].trim())
        .filter(Boolean);
    } else if (single) {
      params = [single[1]];
    } else {
      params = ['it'];
    }
    lambdas.push({ start: braceStart, end: braceEnd, params });
  }
  return lambdas;
}

function buildFunctionContext(code, range, ranges, prefsHelpers) {
  const declarations = collectDeclarations(code, range, ranges);
  const prefsVars = new Set(extractPrefsParams(range.paramsText));
  let changed = true;
  while (changed) {
    changed = false;
    for (const declaration of declarations) {
      if (prefsVars.has(declaration.name)) continue;
      if (isPrefsText(declaration.rhs, { prefsVars, prefsHelpers })) {
        prefsVars.add(declaration.name);
        changed = true;
      }
    }
  }
  const tainted = new Set();
  changed = true;
  while (changed) {
    changed = false;
    for (const declaration of declarations) {
      if (tainted.has(declaration.name)) continue;
      if (isTextTainted(declaration.rhs, { prefsVars, prefsHelpers, tainted })) {
        tainted.add(declaration.name);
        changed = true;
      }
    }
  }
  const context = { prefsVars, prefsHelpers, tainted, lambdas: [] };
  context.lambdas = findTaintedLambdas(code, range, context);
  return context;
}

function findFunctionForIndex(ranges, index) {
  let best = null;
  for (const range of ranges) {
    if (index < range.bodyStart || index > range.bodyEnd) continue;
    if (!best || (range.bodyStart >= best.bodyStart && range.bodyEnd <= best.bodyEnd)) {
      best = range;
    }
  }
  return best;
}

function isCollectionConversion(arg) {
  const trimmed = arg.trim();
  return (
    /\.(?:toList|toSet|toMutableList|toMutableSet|toTypedArray|toListOf)\s*\(\s*\)\s*$/.test(
      trimmed
    ) || /\.(?:keys|values)\s*$/.test(trimmed)
  );
}

function hasCoveringCatch(code, tryBraceOpen) {
  const tryClose = matchingClose(code, tryBraceOpen);
  if (tryClose < 0) return false;
  let pos = tryClose + 1;
  while (pos < code.length) {
    while (pos < code.length && /\s/.test(code[pos])) pos++;
    if (!/^catch\b/.test(code.slice(pos, pos + 6))) return false;
    pos += 5;
    while (pos < code.length && /\s/.test(code[pos])) pos++;
    if (code[pos] !== '(') return false;
    const paramClose = matchingClose(code, pos);
    if (paramClose < 0) return false;
    const param = code.slice(pos + 1, paramClose);
    pos = paramClose + 1;
    while (pos < code.length && /\s/.test(code[pos])) pos++;
    if (code[pos] !== '{') return false;
    const catchClose = matchingClose(code, pos);
    if (catchClose < 0) return false;
    if (/\b(?:JSONException|Exception|Throwable)\b/.test(param)) return true;
    pos = catchClose + 1;
  }
  return false;
}

function isGuarded(code, index, bodyStart) {
  let depth = 0;
  for (let pos = index - 1; pos >= bodyStart; pos--) {
    const char = code[pos];
    if (char === '}') {
      depth++;
      continue;
    }
    if (char !== '{') continue;
    if (depth > 0) {
      depth--;
      continue;
    }
    const prefix = code.slice(bodyStart, pos).trimEnd();
    if (/(?:^|[^A-Za-z0-9_$])runCatching\s*(?:<[^<>]*>)?$/.test(prefix)) return true;
    if (/(?:^|[^A-Za-z0-9_$])try$/.test(prefix) && hasCoveringCatch(code, pos)) {
      return true;
    }
  }
  return false;
}

function enclosingParenOpen(code, index, bodyStart) {
  let depth = 0;
  for (let pos = index - 1; pos >= bodyStart; pos--) {
    const char = code[pos];
    if (char === ')') depth++;
    else if (char === '(') {
      if (depth === 0) return pos;
      depth--;
    }
  }
  return -1;
}

function isMethodReferenceTainted(code, index, range, context) {
  const open = enclosingParenOpen(code, index, range.bodyStart);
  if (open < 0) return false;
  let pos = open;
  while (pos > range.bodyStart && /\s/.test(code[pos - 1])) pos--;
  const nameEnd = pos;
  while (pos > range.bodyStart && IDENTIFIER.test(code[pos - 1])) pos--;
  if (pos === nameEnd) return false;
  const methodName = code.slice(pos, nameEnd);
  if (!LAMBDA_METHODS.has(methodName)) return false;
  while (pos > range.bodyStart && /\s/.test(code[pos - 1])) pos--;
  if (code[pos - 1] !== '.') return false;
  let dot = pos - 1;
  if (code[dot - 1] === '?') dot--;
  const receiverStart = receiverExpressionStart(code, dot);
  if (receiverStart < 0) return false;
  const receiverText = code.slice(receiverStart, dot);
  if (isTextTainted(receiverText, context)) return true;
  // If the method reference is nested inside a tainted lambda, its argument
  // inherits the lambda receiver.
  return false;
}

function isArgumentTainted(arg, index, context) {
  if (isTextTainted(arg, context)) return true;
  for (const lambda of context.lambdas) {
    if (index <= lambda.start || index >= lambda.end) continue;
    for (const param of lambda.params) {
      if (referencesIdentifier(arg, param)) return true;
    }
  }
  return false;
}

function collectCandidates(code, range, context, allRanges) {
  const candidates = [];
  const ownedByOther = index =>
    allRanges.length > 0 && findFunctionForIndex(allRanges, index) !== range;
  for (const match of code.matchAll(/\b(JSONObject|JSONArray)\s*\(/g)) {
    const nameStart = match.index;
    if (code.slice(Math.max(0, nameStart - 2), nameStart) === '::') continue;
    if (ownedByOther(nameStart)) continue;
    const open = match.index + match[0].length - 1;
    if (open < range.bodyStart || open > range.bodyEnd) continue;
    const close = matchingClose(code, open);
    if (close < 0) continue;
    const argsText = code.slice(open + 1, close);
    if (!argsText.trim()) continue;
    if (match[1] === 'JSONArray' && isCollectionConversion(argsText)) continue;
    const args = splitTopLevel(argsText);
    const arg = args[0] ?? '';
    if (!isArgumentTainted(arg, open, context)) continue;
    candidates.push({ index: nameStart });
  }
  for (const match of code.matchAll(/::\s*(JSONObject|JSONArray)\b(?!\s*\()/g)) {
    if (match.index < range.bodyStart || match.index > range.bodyEnd) continue;
    if (ownedByOther(match.index)) continue;
    if (!isMethodReferenceTainted(code, match.index, range, context)) continue;
    candidates.push({ index: match.index });
  }
  return candidates;
}

export function violations(files, waivers = baseline) {
  const remaining = [...waivers];
  const errors = [];
  for (const [path, source] of files) {
    const code = stripKotlinCommentsAndLiterals(source);
    if (!/SharedPreferences\b|getSharedPreferences\b/.test(code)) continue;
    const ranges = findFunctionRanges(code);
    const prefsHelpers = findPrefsHelpers(code, ranges);
    const fallbackRange = {
      start: 0,
      bodyStart: 0,
      bodyEnd: code.length,
      name: '',
      paramsText: '',
    };
    const contextCache = new Map();
    const contextFor = range => {
      if (!contextCache.has(range)) {
        contextCache.set(range, buildFunctionContext(code, range, ranges, prefsHelpers));
      }
      return contextCache.get(range);
    };
    const candidates = [];
    for (const range of ranges) {
      candidates.push(...collectCandidates(code, range, contextFor(range), ranges));
    }
    if (ranges.length === 0) {
      candidates.push(...collectCandidates(code, fallbackRange, contextFor(fallbackRange), ranges));
    }
    candidates.sort((left, right) => left.index - right.index);
    for (const candidate of candidates) {
      const range = findFunctionForIndex(ranges, candidate.index) ?? fallbackRange;
      if (isGuarded(code, candidate.index, range.bodyStart)) continue;
      const line = code.slice(0, candidate.index).split('\n').length;
      const key = `${RULE} ${path}:${line}`;
      const waiverIndex = remaining.indexOf(key);
      if (waiverIndex === -1) {
        errors.push(`Unwaived ${key}`);
      } else {
        remaining.splice(waiverIndex, 1);
      }
    }
  }
  return errors.concat(remaining.map(entry => `Remove stale waiver: ${entry}`));
}

export function run(files = trackedSources()) {
  const errors = violations(files);
  for (const error of errors) console.error(error);
  return errors.length === 0 ? 0 : 1;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = run();
}
