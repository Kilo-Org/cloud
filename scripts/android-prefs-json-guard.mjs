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
const PREFS_SOURCE = /\b(?:getSharedPreferences|getDefaultSharedPreferences)\s*\(/;
const LAMBDA_METHODS = new Set([
  'all',
  'also',
  'any',
  'apply',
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
const RECEIVER_LAMBDA_METHODS = new Set(['apply', 'run']);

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
  if (tail.length > 0) parts.push(tail);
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
    while (pos > 0 && /\s/.test(code[pos - 1])) pos--;
    if (pos === 0) break;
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

function genericAngleClose(code, openIndex) {
  let depth = 0;
  let paren = 0;
  const limit = Math.min(code.length, openIndex + 256);
  for (let index = openIndex; index < limit; index++) {
    const char = code[index];
    if (char === '<') {
      depth++;
    } else if (char === '>' && code[index - 1] !== '-') {
      depth--;
      if (depth === 0) return paren === 0 ? index : -1;
    } else if (char === '(') {
      paren++;
    } else if (char === ')') {
      if (paren === 0) return -1;
      paren--;
    } else if (char === '-' && code[index + 1] === '>') {
      index++;
    } else if (char === ':' && paren > 0) {
      continue;
    } else if (!/[A-Za-z0-9_$.,\s?*<>\[\]]/.test(char)) {
      return -1;
    }
  }
  return -1;
}

function findExpressionBodyEnd(code, start, stopAtDeclarationBoundary = false) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  let seenToken = false;
  for (let index = start; index < code.length; index++) {
    const char = code[index];
    if (!/\s/.test(char)) seenToken = true;
    if (char === '(') {
      paren++;
    } else if (char === ')') {
      if (stopAtDeclarationBoundary && paren === 0) return index;
      paren = Math.max(0, paren - 1);
    } else if (char === '[') {
      bracket++;
    } else if (char === ']') {
      if (stopAtDeclarationBoundary && bracket === 0) return index;
      bracket = Math.max(0, bracket - 1);
    } else if (char === '{') {
      brace++;
    } else if (char === '}') {
      if (brace === 0 && paren === 0 && bracket === 0) return index;
      brace = Math.max(0, brace - 1);
    } else if (stopAtDeclarationBoundary && char === '<') {
      if (angle > 0 || genericAngleClose(code, index) >= 0) angle++;
    } else if (stopAtDeclarationBoundary && char === '>' && code[index - 1] !== '-') {
      angle = Math.max(0, angle - 1);
    } else if (
      stopAtDeclarationBoundary &&
      (char === ',' || char === ';') &&
      paren === 0 &&
      bracket === 0 &&
      brace === 0 &&
      angle === 0
    ) {
      return index;
    } else if (
      (char === '\n' || char === '\r') &&
      seenToken &&
      paren === 0 &&
      bracket === 0 &&
      brace === 0 &&
      angle === 0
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
        nextText.startsWith('{') ||
        endsWithBracelessIfCondition(before) ||
        /\belse$/.test(before);
      if (!continues) return index;
    }
  }
  return code.length;
}

function endsWithBracelessIfCondition(text) {
  if (!text.endsWith(')')) return false;
  const open = matchingOpen(text, text.length - 1);
  if (open < 0) return false;
  return /(?:^|[^A-Za-z0-9_$])if$/.test(text.slice(0, open).trimEnd());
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
    let beforeName = nameStart;
    while (beforeName > match.index && /\s/.test(code[beforeName - 1])) beforeName--;
    let prefsReceiver = false;
    if (code[beforeName - 1] === '.') {
      const dotIndex = beforeName - 1;
      let receiverStart = dotIndex;
      while (receiverStart > match.index && /[A-Za-z0-9_$.?<>]/.test(code[receiverStart - 1])) {
        receiverStart--;
      }
      const receiverText = code.slice(receiverStart, dotIndex).trim();
      if (
        /(?:^|\.)SharedPreferences\??$/.test(receiverText) &&
        !/SharedPreferences\s*\.\s*Editor\b/.test(receiverText)
      ) {
        prefsReceiver = true;
      }
    }
    const paramsText = code.slice(pos + 1, paramsClose);
    let scan = paramsClose + 1;
    let angle = 0;
    let bodyStart = -1;
    let bodyEnd = -1;
    while (scan < code.length) {
      const char = code[scan];
      if (char === '<') angle++;
      else if (char === '>' && code[scan - 1] !== '-') angle = Math.max(0, angle - 1);
      if (angle === 0) {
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
      }
      scan++;
    }
    if (bodyStart >= 0) {
      ranges.push({
        start: match.index,
        bodyStart,
        bodyEnd,
        name,
        paramsText,
        prefsReceiver,
      });
    }
  }
  return ranges;
}

function callsPrefsHelper(text, helpers) {
  for (const name of helpers) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_$])${escapeIdentifier(name)}\\s*\\(`);
    if (pattern.test(text)) return true;
  }
  return false;
}

function isPrefsSourceText(text, helpers) {
  return PREFS_SOURCE.test(text) || callsPrefsHelper(text, helpers);
}

function findPrefsHelpers(code, ranges) {
  const helpers = new Set(['getSharedPreferences', 'getDefaultSharedPreferences']);
  let changed = true;
  while (changed) {
    changed = false;
    for (const range of ranges) {
      if (!range.name || helpers.has(range.name)) continue;
      const body = code.slice(range.bodyStart, range.bodyEnd + 1);
      if (isPrefsSourceText(body, helpers)) {
        helpers.add(range.name);
        changed = true;
      }
    }
  }
  const properties = new Set();
  const inFunction = index => ranges.some(range => index >= range.start && index <= range.bodyEnd);
  const isDeclarationKeyword = index =>
    ['val', 'var'].some(
      keyword =>
        code.startsWith(keyword, index) &&
        !IDENTIFIER.test(code[index - 1] ?? '') &&
        !IDENTIFIER.test(code[index + keyword.length] ?? '')
    );
  for (const match of code.matchAll(/\b(?:val|var)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    if (inFunction(match.index)) continue;
    let pos = match.index + match[0].length;
    let angle = 0;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    while (pos < code.length) {
      const char = code[pos];
      if (char === '<') {
        angle++;
        pos++;
        continue;
      }
      if (char === '>' && code[pos - 1] !== '-') {
        angle = Math.max(0, angle - 1);
        pos++;
        continue;
      }
      if (char === '(') {
        paren++;
        pos++;
        continue;
      }
      if (char === '[') {
        bracket++;
        pos++;
        continue;
      }
      if (char === '{') {
        brace++;
        pos++;
        continue;
      }
      if (char === ')') {
        if (paren === 0) break;
        paren--;
        pos++;
        continue;
      }
      if (char === ']') {
        if (bracket === 0) break;
        bracket--;
        pos++;
        continue;
      }
      if (char === '}') {
        if (brace === 0) break;
        brace--;
        pos++;
        continue;
      }
      if (angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
        if (char === ';' || char === ',') break;
        if (isDeclarationKeyword(pos)) break;
        if (char === ':') {
          const typeMatch =
            /^(?:\s*[A-Za-z_][A-Za-z0-9_]*\s*\.)*\s*SharedPreferences\s*\??(?![A-Za-z0-9_$.])/.exec(
              code.slice(pos + 1)
            );
          if (typeMatch) {
            properties.add(match[1]);
            break;
          }
        }
        if (
          char === '=' &&
          code[pos + 1] !== '=' &&
          code[pos - 1] !== '=' &&
          code[pos - 1] !== '!' &&
          code[pos - 1] !== '<' &&
          code[pos - 1] !== '>'
        ) {
          const end = findExpressionBodyEnd(code, pos + 1, true);
          if (isPrefsSourceText(code.slice(pos + 1, end), helpers)) {
            properties.add(match[1]);
          }
          break;
        }
        if (
          code.startsWith('by', pos) &&
          !IDENTIFIER.test(code[pos - 1] ?? '') &&
          !IDENTIFIER.test(code[pos + 2] ?? '')
        ) {
          const end = findExpressionBodyEnd(code, pos + 2, true);
          if (isPrefsSourceText(code.slice(pos + 2, end), helpers)) {
            properties.add(match[1]);
          }
          break;
        }
        const getter = /^get\s*\(\s*\)/.exec(code.slice(pos));
        if (getter) {
          let scan = pos + getter[0].length;
          while (scan < code.length && /\s/.test(code[scan])) scan++;
          if (code[scan] === '=') {
            const end = findExpressionBodyEnd(code, scan + 1, true);
            if (isPrefsSourceText(code.slice(scan + 1, end), helpers)) {
              properties.add(match[1]);
            }
          } else if (code[scan] === '{') {
            const close = matchingClose(code, scan);
            if (close > 0 && isPrefsSourceText(code.slice(scan + 1, close), helpers)) {
              properties.add(match[1]);
            }
          }
          break;
        }
        if (char === '\n' || char === '\r') {
          let next = pos + 1;
          while (next < code.length && /\s/.test(code[next])) next++;
          if (!/^(?:get\s*\(|=|:|by\b)/.test(code.slice(next))) break;
        }
      }
      pos++;
    }
  }
  return { helpers, properties };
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

function extractParamNames(paramsText) {
  const names = [];
  for (const part of splitTopLevel(paramsText)) {
    const colon = part.indexOf(':');
    const head = colon < 0 ? part : part.slice(0, colon);
    const nameMatch = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(head.trim());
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
  const bodyText = code.slice(range.start, range.bodyEnd + 1);
  for (const match of bodyText.matchAll(/\b(?:val|var)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const pos = range.start + match.index;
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
    const rhsEnd = Math.min(findExpressionBodyEnd(code, rhsStart, true), range.bodyEnd);
    declarations.push({
      name: match[1],
      rhs: code.slice(rhsStart, rhsEnd),
      pos,
      rhsStart,
    });
  }
  for (const match of bodyText.matchAll(/\bfor\s*\(/g)) {
    const pos = range.start + match.index;
    if (inNested(pos)) continue;
    const open = pos + match[0].length - 1;
    const close = matchingClose(code, open);
    if (close < 0 || close > range.bodyEnd) continue;
    const header = code.slice(open + 1, close);
    let body = close + 1;
    while (body < range.bodyEnd && /\s/.test(code[body])) body++;
    let scopeEnd;
    if (code[body] === '{') {
      const bodyClose = matchingClose(code, body);
      scopeEnd = bodyClose < 0 ? range.bodyEnd : Math.min(bodyClose, range.bodyEnd);
    } else {
      scopeEnd = Math.min(findExpressionBodyEnd(code, body, true), range.bodyEnd);
    }
    const destructured = /^\s*(?:val\s+)?\(([^)]*)\)\s+in\s+([\s\S]+)$/.exec(header);
    if (destructured) {
      const names = splitTopLevel(destructured[1])
        .map(part => part.trim().split(':')[0].trim())
        .filter(name => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
      const rhsStart = open + 1 + header.length - destructured[2].length;
      for (const name of names) {
        declarations.push({ name, rhs: destructured[2], pos, rhsStart, scopeEnd });
      }
      continue;
    }
    const loopMatch = /^\s*(?:val\s+)?([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([\s\S]+)$/.exec(header);
    if (!loopMatch) continue;
    declarations.push({
      name: loopMatch[1],
      rhs: loopMatch[2],
      pos,
      rhsStart: open + 1 + header.length - loopMatch[2].length,
      scopeEnd,
    });
  }
  declarations.sort((left, right) => left.pos - right.pos);
  return declarations;
}

function isThisReceiverText(text) {
  let trimmed = text.trim();
  let previous;
  do {
    previous = trimmed;
    trimmed = trimmed.replace(/[?!]+$/, '').trim();
    if (
      trimmed.startsWith('(') &&
      trimmed.endsWith(')') &&
      matchingOpen(trimmed, trimmed.length - 1) === 0
    ) {
      trimmed = trimmed.slice(1, -1).trim();
    }
  } while (trimmed !== previous);
  return trimmed === 'this';
}

function isPrefsText(text, context) {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (context.implicitPrefs && isThisReceiverText(trimmed)) return true;
  if (PREFS_SOURCE.test(trimmed)) return true;
  for (const name of context.prefsVars) {
    if (referencesIdentifier(trimmed, name)) return true;
  }
  for (const name of context.prefsProperties ?? []) {
    if (referencesIdentifier(trimmed, name)) return true;
  }
  return callsPrefsHelper(trimmed, context.prefsHelpers);
}

function hasPrefsRead(text, context, allowShadowedAll = false, sourceIndex) {
  for (const match of text.matchAll(/(?<![A-Za-z0-9_$])getString\s*\(/g)) {
    const nameIndex = match.index;
    let before = nameIndex - 1;
    while (before >= 0 && /\s/.test(text[before])) before--;
    const dotted = before >= 0 && text[before] === '.';
    if (dotted) {
      const receiverStart = receiverExpressionStart(text, before);
      if (receiverStart < 0) continue;
      if (!isPrefsText(text.slice(receiverStart, before), context)) continue;
    } else {
      if (!context.implicitPrefs) continue;
      if (before >= 0 && text[before] === ':' && text[before - 1] !== '?') continue;
    }
    const open = nameIndex + match[0].indexOf('(');
    const close = matchingClose(text, open);
    if (close < 0) continue;
    const args = splitTopLevel(text.slice(open + 1, close));
    if (args.length === 2) return true;
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9_$])all\b/g)) {
    const nameIndex = match.index;
    let before = nameIndex - 1;
    while (before >= 0 && /\s/.test(text[before])) before--;
    const dotted = before >= 0 && text[before] === '.';
    if (!dotted) {
      if (!context.implicitPrefs) continue;
      const absoluteIndex = typeof sourceIndex === 'number' ? sourceIndex + nameIndex : sourceIndex;
      if (!allowShadowedAll && isAllShadowedAt(context, absoluteIndex)) continue;
      if (before >= 0 && text[before] === ':' && text[before - 1] !== '?') continue;
    }
    let next = nameIndex + match[0].length;
    while (next < text.length && /\s/.test(text[next])) next++;
    if (text[next] === '(' || text[next] === '{') continue;
    if (dotted) {
      const receiverStart = receiverExpressionStart(text, before);
      if (receiverStart < 0) continue;
      if (!isPrefsText(text.slice(receiverStart, before), context)) continue;
    }
    return true;
  }
  return false;
}

function isTextTainted(text, context, index, allowShadowedAll = false) {
  if (!text.trim()) return false;
  if (hasPrefsRead(text, context, allowShadowedAll, index)) return true;
  for (const name of context.tainted) {
    if (referencesIdentifier(text, name)) return true;
  }
  if (typeof index === 'number') {
    for (const lambda of context.lambdas ?? []) {
      if (index <= lambda.start || index >= lambda.end) continue;
      for (const param of lambda.params) {
        if (referencesIdentifier(text, param)) return true;
      }
    }
  }
  return false;
}

function findTaintedLambdas(code, range, context) {
  const lambdas = [];
  const contextStart = range.start;
  for (const match of code.slice(contextStart, range.bodyEnd + 1).matchAll(/\{/g)) {
    const braceStart = contextStart + match.index;
    if (braceStart <= contextStart || braceStart === range.bodyStart) continue;
    const prefix = code.slice(contextStart, braceStart).trimEnd();
    let receiverLambda = false;
    let tainted = false;
    const callMatch = /(\?\.|\.)\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?$/.exec(prefix);
    if (callMatch && LAMBDA_METHODS.has(callMatch[2])) {
      const dotIndex = contextStart + callMatch.index + (callMatch[1] === '?.' ? 1 : 0);
      const receiverStart = receiverExpressionStart(code, dotIndex);
      if (receiverStart >= 0) {
        const receiverText = code.slice(receiverStart, dotIndex);
        tainted = isTextTainted(receiverText, context, receiverStart);
        receiverLambda = RECEIVER_LAMBDA_METHODS.has(callMatch[2]);
      }
    } else if (prefix.endsWith(')')) {
      const closeIndex = contextStart + prefix.length - 1;
      const openIndex = matchingOpen(code, closeIndex);
      if (openIndex >= contextStart) {
        const beforeOpen = code.slice(contextStart, openIndex).trimEnd();
        if (/(?:^|[^A-Za-z0-9_$.])with$/.test(beforeOpen)) {
          const argText = code.slice(openIndex + 1, closeIndex);
          tainted = isTextTainted(argText, context, openIndex + 1);
          receiverLambda = true;
        }
      }
    }
    if (!tainted) continue;
    const braceEnd = matchingClose(code, braceStart);
    if (braceEnd < 0) continue;
    const lead = code.slice(braceStart + 1, Math.min(braceEnd, braceStart + 200));
    let params;
    const multi = /^\s*\(([^)]*)\)\s*->/.exec(lead);
    const single = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^{}\n;]+?)?\s*->/.exec(lead);
    if (multi) {
      params = splitTopLevel(multi[1])
        .map(part => part.trim().split(':')[0].trim())
        .filter(Boolean);
    } else if (single) {
      params = [single[1]];
    } else if (receiverLambda) {
      params = ['this'];
    } else {
      params = ['it'];
    }
    lambdas.push({ start: braceStart, end: braceEnd, params });
  }
  return lambdas;
}

function enclosingBlockEnd(code, index, range) {
  const stack = [];
  for (let pos = range.start; pos < index; pos++) {
    if (code[pos] === '{') stack.push(pos);
    else if (code[pos] === '}') stack.pop();
  }
  const open = stack[stack.length - 1];
  if (open === undefined) return range.bodyEnd;
  const close = matchingClose(code, open);
  return close < 0 ? range.bodyEnd : close;
}

function endsWithWhenSubject(prefix) {
  if (/(?:^|[^A-Za-z0-9_$])when$/.test(prefix)) return true;
  if (!prefix.endsWith(')')) return false;
  const open = matchingOpen(prefix, prefix.length - 1);
  if (open < 0) return false;
  return /(?:^|[^A-Za-z0-9_$])when$/.test(prefix.slice(0, open).trimEnd());
}

function collectLambdaParamScopes(code, range) {
  const scopes = [];
  const start = range.start;
  for (let braceStart = start; braceStart < range.bodyEnd; braceStart++) {
    if (code[braceStart] !== '{') continue;
    const braceEnd = matchingClose(code, braceStart);
    if (braceEnd < 0 || braceEnd > range.bodyEnd) continue;
    const prefix = code.slice(start, braceStart).trimEnd();
    if (endsWithWhenSubject(prefix)) continue;
    const lead = code.slice(braceStart + 1, Math.min(braceEnd, braceStart + 200));
    const multi = /^\s*\(([^)]*)\)\s*->/.exec(lead);
    const single = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^{}\n;]+?)?\s*->/.exec(lead);
    let params = [];
    if (multi) {
      params = splitTopLevel(multi[1])
        .map(part => part.trim().split(':')[0].trim())
        .filter(Boolean);
    } else if (single) {
      params = [single[1]];
    }
    if (params.includes('all')) scopes.push({ start: braceStart + 1, end: braceEnd });
  }
  return scopes;
}

function collectAllShadowScopes(code, range, declarations) {
  const scopes = [];
  if (extractParamNames(range.paramsText).includes('all')) {
    scopes.push({ start: range.start, end: range.bodyEnd });
  }
  for (const declaration of declarations) {
    if (declaration.name !== 'all') continue;
    scopes.push({
      start: declaration.pos,
      end: declaration.scopeEnd ?? enclosingBlockEnd(code, declaration.pos, range),
    });
  }
  scopes.push(...collectLambdaParamScopes(code, range));
  return scopes;
}

function isAllShadowedAt(context, index) {
  if (typeof index !== 'number') return context.allShadowed === true;
  return (context.allShadowScopes ?? []).some(scope => index >= scope.start && index <= scope.end);
}

function buildFunctionContext(code, range, ranges, prefsHelpers, prefsProperties) {
  const declarations = collectDeclarations(code, range, ranges);
  const prefsVars = new Set(extractPrefsParams(range.paramsText));
  const implicitPrefs = range.prefsReceiver === true;
  const hasAllParam = extractParamNames(range.paramsText).includes('all');
  const allShadowScopes = collectAllShadowScopes(code, range, declarations);
  const allShadowed = allShadowScopes.length > 0;
  const prefsContext = { prefsVars, prefsHelpers, prefsProperties, implicitPrefs };
  let changed = true;
  while (changed) {
    changed = false;
    for (const declaration of declarations) {
      if (prefsVars.has(declaration.name)) continue;
      if (isPrefsText(declaration.rhs, prefsContext)) {
        prefsVars.add(declaration.name);
        changed = true;
      }
    }
  }
  const tainted = new Set();
  const lambdas = new Map();
  changed = true;
  while (changed) {
    changed = false;
    const context = {
      prefsVars,
      prefsHelpers,
      prefsProperties,
      implicitPrefs,
      allShadowed,
      allShadowScopes,
      tainted,
      lambdas: [...lambdas.values()],
    };
    for (const declaration of declarations) {
      if (tainted.has(declaration.name)) continue;
      if (
        isTextTainted(
          declaration.rhs,
          context,
          declaration.rhsStart,
          declaration.name === 'all' && implicitPrefs && !hasAllParam
        )
      ) {
        tainted.add(declaration.name);
        changed = true;
      }
    }
    for (const lambda of findTaintedLambdas(code, range, context)) {
      if (!lambdas.has(lambda.start)) {
        lambdas.set(lambda.start, lambda);
        changed = true;
      }
    }
  }
  return {
    prefsVars,
    prefsHelpers,
    prefsProperties,
    implicitPrefs,
    allShadowed,
    allShadowScopes,
    tainted,
    lambdas: [...lambdas.values()],
  };
}

function findFunctionForIndex(ranges, index) {
  let best = null;
  for (const range of ranges) {
    if (index < range.start || index > range.bodyEnd) continue;
    if (!best || (range.start >= best.start && range.bodyEnd <= best.bodyEnd)) {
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
  const open = enclosingParenOpen(code, index, range.start);
  if (open < 0) return false;
  let pos = open;
  while (pos > range.start && /\s/.test(code[pos - 1])) pos--;
  const nameEnd = pos;
  while (pos > range.start && IDENTIFIER.test(code[pos - 1])) pos--;
  if (pos === nameEnd) return false;
  const methodName = code.slice(pos, nameEnd);
  if (!LAMBDA_METHODS.has(methodName)) return false;
  while (pos > range.start && /\s/.test(code[pos - 1])) pos--;
  if (code[pos - 1] !== '.') return false;
  let dot = pos - 1;
  if (code[dot - 1] === '?') dot--;
  const receiverStart = receiverExpressionStart(code, dot);
  if (receiverStart < 0) return false;
  const receiverText = code.slice(receiverStart, dot);
  if (isTextTainted(receiverText, context, receiverStart)) return true;
  // If the method reference is nested inside a tainted lambda, its argument
  // inherits the lambda receiver.
  for (const lambda of context.lambdas) {
    if (index <= lambda.start || index >= lambda.end) continue;
    for (const param of lambda.params) {
      if (referencesIdentifier(receiverText, param)) return true;
    }
  }
  return false;
}

function isArgumentTainted(arg, index, context) {
  if (isTextTainted(arg, context, index)) return true;
  for (const lambda of context.lambdas) {
    if (index <= lambda.start || index >= lambda.end) continue;
    for (const param of lambda.params) {
      if (referencesIdentifier(arg, param)) return true;
    }
  }
  return false;
}

function collectCandidates(code, range, context, allRanges, isFallback = false) {
  const candidates = [];
  const ownedByOther = index => {
    const owner = findFunctionForIndex(allRanges, index);
    return isFallback ? owner !== null : owner !== range;
  };
  for (const match of code.matchAll(/\b(JSONObject|JSONArray)\s*\(/g)) {
    const nameStart = match.index;
    if (code.slice(Math.max(0, nameStart - 2), nameStart) === '::') continue;
    if (ownedByOther(nameStart)) continue;
    const open = match.index + match[0].length - 1;
    if (open < range.start || open > range.bodyEnd) continue;
    const close = matchingClose(code, open);
    if (close < 0) continue;
    const argsText = code.slice(open + 1, close);
    if (!argsText.trim()) continue;
    if (match[1] === 'JSONArray' && isCollectionConversion(argsText)) continue;
    const args = splitTopLevel(argsText);
    const arg = args[0] ?? '';
    let argStart = open + 1;
    while (argStart < close && /\s/.test(code[argStart])) argStart++;
    if (!isArgumentTainted(arg, argStart, context)) continue;
    candidates.push({ index: nameStart });
  }
  for (const match of code.matchAll(/::\s*(JSONObject|JSONArray)\b(?!\s*\()/g)) {
    if (match.index < range.start || match.index > range.bodyEnd) continue;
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
    const { helpers: prefsHelpers, properties: prefsProperties } = findPrefsHelpers(code, ranges);
    const fallbackRange = {
      start: 0,
      bodyStart: 0,
      bodyEnd: code.length,
      name: '',
      paramsText: '',
      prefsReceiver: false,
    };
    const contextCache = new Map();
    const contextFor = range => {
      if (!contextCache.has(range)) {
        contextCache.set(
          range,
          buildFunctionContext(code, range, ranges, prefsHelpers, prefsProperties)
        );
      }
      return contextCache.get(range);
    };
    const candidates = [];
    for (const range of ranges) {
      candidates.push(...collectCandidates(code, range, contextFor(range), ranges));
    }
    candidates.push(
      ...collectCandidates(code, fallbackRange, contextFor(fallbackRange), ranges, true)
    );
    candidates.sort((left, right) => left.index - right.index);
    for (const candidate of candidates) {
      const range = findFunctionForIndex(ranges, candidate.index) ?? fallbackRange;
      const guardStart = candidate.index < range.bodyStart ? range.start : range.bodyStart;
      if (isGuarded(code, candidate.index, guardStart)) continue;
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
