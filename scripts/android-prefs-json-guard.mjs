import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// One entry per legacy occurrence. Delete the matching entry in the same PR as the remediation.
export const baseline = [
  'apps/mobile/modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/SessionNotifications.kt:63',
  'apps/mobile/modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/SessionNotifications.kt:124',
  'apps/mobile/modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/SessionNotifications.kt:478',
  'apps/mobile/modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/SessionNotifications.kt:491',
  'apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt:58',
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
  const maskLineComment = index => {
    let end = index + 2;
    while (end < source.length && source[end] !== '\n') end++;
    blank(index, end);
    return end;
  };
  const maskBlockComment = index => {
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
    return end;
  };
  const maskBacktick = index => {
    let end = index + 1;
    while (end < source.length && source[end] !== '`' && source[end] !== '\n') end++;
    if (end < source.length && source[end] === '`') end++;
    keepDelimiters(index, end, '`');
    return end;
  };
  const maskChar = index => {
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
    return end;
  };
  const maskString = start => {
    if (source.startsWith('"""', start)) {
      out[start] = '"';
      out[start + 1] = '"';
      out[start + 2] = '"';
      let index = start + 3;
      while (index < source.length) {
        if (source.startsWith('"""', index)) {
          out[index] = '"';
          out[index + 1] = '"';
          out[index + 2] = '"';
          return index + 3;
        }
        if (source[index] === '$' && source[index + 1] === '{') {
          blank(index, index + 2);
          index = maskInterpolation(index + 2);
          continue;
        }
        if (source[index] !== '\n' && source[index] !== '\r') out[index] = ' ';
        index++;
      }
      return index;
    }
    out[start] = '"';
    let index = start + 1;
    while (index < source.length) {
      const char = source[index];
      if (char === '"') {
        out[index] = '"';
        return index + 1;
      }
      if (char === '\n') return index;
      if (char === '\\') {
        blank(index, Math.min(source.length, index + 2));
        index += 2;
        continue;
      }
      if (char === '$' && source[index + 1] === '{') {
        blank(index, index + 2);
        index = maskInterpolation(index + 2);
        continue;
      }
      out[index] = ' ';
      index++;
    }
    return index;
  };
  const maskInterpolation = start => {
    let depth = 1;
    let index = start;
    while (index < source.length) {
      const char = source[index];
      if (char === '/' && source[index + 1] === '/') {
        index = maskLineComment(index);
        continue;
      }
      if (char === '/' && source[index + 1] === '*') {
        index = maskBlockComment(index);
        continue;
      }
      if (char === '`') {
        index = maskBacktick(index);
        continue;
      }
      if (char === '"') {
        index = maskString(index);
        continue;
      }
      if (char === "'") {
        index = maskChar(index);
        continue;
      }
      if (char === '{') {
        depth++;
        index++;
        continue;
      }
      if (char === '}') {
        depth--;
        if (depth === 0) {
          out[index] = ' ';
          return index + 1;
        }
        index++;
        continue;
      }
      index++;
    }
    return index;
  };
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '/' && source[index + 1] === '/') {
      index = maskLineComment(index);
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      index = maskBlockComment(index);
      continue;
    }
    if (char === '`') {
      index = maskBacktick(index);
      continue;
    }
    if (char === '"') {
      index = maskString(index);
      continue;
    }
    if (char === "'") {
      index = maskChar(index);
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

function findMatchingGenericOpen(text, closeIndex) {
  let depth = 0;
  for (let index = closeIndex; index >= 0; index--) {
    if (text[index] === '>' && text[index - 1] !== '-') depth++;
    else if (text[index] === '<') {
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
const prefsFactoryNames = /^(?:prefs|preferences|sharedPrefs|sharedPreferences|state|.*Prefs)$/;

function isSharedPreferencesType(type) {
  if (type === null) return false;
  return /(?:^|[.<])SharedPreferences(?:\?|$)/.test(type.replace(/\s+/g, ''));
}

function receiverBeforeDot(masked, dotIndex) {
  let cursor = dotIndex - 1;
  while (cursor >= 0 && /\s/.test(masked[cursor])) cursor--;
  if (masked[cursor] === '?') cursor--;
  while (cursor >= 0 && /\s/.test(masked[cursor])) cursor--;
  const end = cursor + 1;
  const start = scanReceiverStart(masked, end);
  return start < end ? { start, end } : null;
}

function memberAccessReceiver(masked, nameStart) {
  let index = nameStart - 1;
  while (index >= 0 && /\s/.test(masked[index])) index--;
  if (masked[index] !== '.') return null;
  return receiverBeforeDot(masked, index);
}

function declarationScopeEnd(masked, pairs, matchIndex, parameter) {
  if (!parameter) return scopeClose(pairs, matchIndex);
  let open = masked[matchIndex] === '(' ? matchIndex : -1;
  if (open < 0) {
    let depth = 0;
    for (let cursor = matchIndex - 1; cursor >= 0; cursor--) {
      if (masked[cursor] === ')') depth++;
      else if (masked[cursor] === '(') {
        if (depth === 0) {
          open = cursor;
          break;
        }
        depth--;
      }
    }
  }
  if (open < 0) return -1;
  const close = findMatchingClose(masked, open, '(', ')');
  if (close < 0) return -1;
  let cursor = close + 1;
  while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
  if (masked[cursor] === ':') {
    cursor++;
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
    while (
      cursor < masked.length &&
      masked[cursor] !== '=' &&
      masked[cursor] !== '{' &&
      masked[cursor] !== '}' &&
      masked[cursor] !== ';' &&
      masked[cursor] !== '\n'
    ) {
      cursor++;
    }
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
  }
  if (masked[cursor] === '=') return statementEnd(masked, cursor + 1);
  if (masked[cursor] === '{') return findMatchingClose(masked, cursor, '{', '}');
  return -1;
}

function declaredTypeOf(masked, pairs, name, beforeIndex) {
  const prefix = masked.slice(0, beforeIndex);
  const patterns = [
    {
      pattern: new RegExp(`\\b(?:val|var)\\s+${name}\\s*:\\s*([A-Za-z0-9_.?]+)`, 'g'),
      parameter: false,
    },
    {
      pattern: new RegExp(`[(,]\\s*${name}\\s*:\\s*([A-Za-z0-9_.?]+)`, 'g'),
      parameter: true,
    },
  ];
  let best = null;
  for (const { pattern, parameter } of patterns) {
    let match;
    while ((match = pattern.exec(prefix)) !== null) {
      const scopeEnd = declarationScopeEnd(masked, pairs, match.index, parameter);
      if (scopeEnd < 0 || beforeIndex > scopeEnd) continue;
      if (!best || match.index > best.index) {
        best = { index: match.index, type: match[1] };
      }
    }
  }
  return best ? best.type : null;
}

function findPrefsSourceDefinition(masked, pairs, name, depth, seen) {
  let found = false;
  const functionPattern = new RegExp(`\\bfun\\s+${name}\\s*\\(`, 'g');
  let match;
  while ((match = functionPattern.exec(masked)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = findMatchingClose(masked, open, '(', ')');
    if (close < 0) continue;
    let cursor = close + 1;
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
    let returnType = null;
    if (masked[cursor] === ':') {
      cursor++;
      while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
      const typeStart = cursor;
      while (
        cursor < masked.length &&
        masked[cursor] !== '=' &&
        masked[cursor] !== '{' &&
        masked[cursor] !== '}' &&
        masked[cursor] !== '\n' &&
        masked[cursor] !== ';'
      ) {
        cursor++;
      }
      const typeText = masked.slice(typeStart, cursor).trim();
      if (typeText !== '') returnType = typeText;
      while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
    }
    if (returnType !== null && isSharedPreferencesType(returnType)) return true;
    let start = -1;
    let end = -1;
    if (masked[cursor] === '=') {
      start = cursor + 1;
      end = statementEnd(masked, start);
    } else if (masked[cursor] === '{') {
      const bodyClose = findMatchingClose(masked, cursor, '{', '}');
      if (bodyClose > cursor) {
        start = cursor + 1;
        end = bodyClose;
      }
    }
    if (start < 0) {
      if (returnType !== null) found = true;
      continue;
    }
    found = true;
    const key = `fun:${match.index}:${name}`;
    if (seen.has(key) || depth <= 0) continue;
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    const text = masked.slice(start, end);
    if (/\bgetSharedPreferences\s*\(/.test(text)) return true;
    if (rangeIsPrefsSource(masked, pairs, start, end, depth - 1, nextSeen, false)) return true;
  }
  const propertyPattern = new RegExp(
    `\\b(?:val|var)\\s+${name}\\b(?:\\s*:\\s*[^=\\n]+)?(?:\\s*\\n\\s*)?(?:get\\s*\\(\\s*\\)\\s*)?=`,
    'g'
  );
  while ((match = propertyPattern.exec(masked)) !== null) {
    found = true;
    const start = match.index + match[0].length;
    const end = statementEnd(masked, start);
    const key = `val:${match.index}:${name}`;
    if (seen.has(key) || depth <= 0) continue;
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    const text = masked.slice(start, end);
    if (/\bgetSharedPreferences\s*\(/.test(text)) return true;
    if (rangeIsPrefsSource(masked, pairs, start, end, depth - 1, nextSeen, false)) return true;
  }
  return found ? false : null;
}

function identifierIsPrefsFactory(masked, pairs, name, beforeIndex, depth, seen, allowFallback) {
  if (kotlinKeywords.has(name)) return false;
  const declaration = resolveDeclaration(masked, pairs, name, beforeIndex);
  if (declaration) {
    const key = `decl:${declaration.index}:${name}`;
    if (!seen.has(key) && depth > 0) {
      const nextSeen = new Set(seen);
      nextSeen.add(key);
      if (
        rangeIsPrefsSource(
          masked,
          pairs,
          declaration.rhsStart,
          declaration.rhsEnd,
          depth - 1,
          nextSeen,
          allowFallback
        )
      ) {
        return true;
      }
    }
    if (declaration.type !== null) return isSharedPreferencesType(declaration.type);
    return false;
  }
  const type = declaredTypeOf(masked, pairs, name, beforeIndex);
  if (type !== null) return isSharedPreferencesType(type);
  const definition = findPrefsSourceDefinition(masked, pairs, name, depth, seen);
  if (definition !== null) return definition;
  return allowFallback && prefsFactoryNames.test(name);
}

function rangeIsPrefsSource(masked, pairs, start, end, depth, seen, allowFallback = true) {
  if (start >= end) return false;
  const text = masked.slice(start, end);
  if (/\bgetSharedPreferences\s*\(/.test(text)) return true;
  if (depth <= 0) return false;
  if (text.trim() === 'this' && implicitReceiverIsPrefs(masked, pairs, start, depth - 1, seen))
    return true;
  for (const name of expressionIdentifiers(text)) {
    if (identifierIsPrefsFactory(masked, pairs, name, start, depth - 1, seen, allowFallback))
      return true;
  }
  for (const name of memberAccessIdentifiers(text)) {
    if (identifierIsPrefsFactory(masked, pairs, name, start, depth - 1, seen, allowFallback))
      return true;
  }
  return false;
}

function hasPrefsGetString(masked, pairs, start, end, depth, seen) {
  const pattern = /\bgetString\s*\(/g;
  pattern.lastIndex = start;
  let match;
  while ((match = pattern.exec(masked)) !== null) {
    if (match.index >= end) break;
    const open = match.index + match[0].length - 1;
    const close = findMatchingClose(masked, open, '(', ')');
    if (close < 0) continue;
    const args = callArguments(masked, open, close);
    if (args.length !== 2) continue;
    if (/^R\s*\./.test(args[0].trim()) || /^\d+$/.test(args[0].trim())) continue;
    const receiver = memberAccessReceiver(masked, match.index);
    if (receiver) {
      if (rangeIsPrefsSource(masked, pairs, receiver.start, receiver.end, depth, seen)) return true;
    } else if (implicitReceiverIsPrefs(masked, pairs, match.index, depth, seen)) {
      return true;
    }
  }
  return false;
}

function hasPrefsDataSource(masked, pairs, start, end, depth, seen) {
  if (hasPrefsGetString(masked, pairs, start, end, depth, seen)) return true;
  const allPattern = /\ball\b(?!\s*[({])/g;
  allPattern.lastIndex = start;
  let match;
  while ((match = allPattern.exec(masked)) !== null) {
    if (match.index >= end) break;
    const receiver = memberAccessReceiver(masked, match.index);
    if (receiver) {
      if (rangeIsPrefsSource(masked, pairs, receiver.start, receiver.end, depth, seen)) return true;
    } else if (implicitReceiverIsPrefs(masked, pairs, match.index, depth, seen)) {
      return true;
    }
  }
  const getAllPattern = /\bgetAll\s*\(\s*\)/g;
  getAllPattern.lastIndex = start;
  while ((match = getAllPattern.exec(masked)) !== null) {
    if (match.index >= end) break;
    const receiver = memberAccessReceiver(masked, match.index);
    if (receiver) {
      if (rangeIsPrefsSource(masked, pairs, receiver.start, receiver.end, depth, seen)) return true;
    } else if (implicitReceiverIsPrefs(masked, pairs, match.index, depth, seen)) {
      return true;
    }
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
        if (acrossLines) {
          const continues = text[index + 1] === '.' || text.startsWith('?.', index + 1);
          if (continues) {
            index = previous;
            continue;
          }
          break;
        }
        if (
          prev === '.' ||
          prev === ')' ||
          prev === ']' ||
          prev === '}' ||
          /[A-Za-z0-9_]/.test(prev)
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
    if (char === '>' && text[index - 1] !== '-') {
      const open = findMatchingGenericOpen(text, index);
      if (open >= 0) {
        boundary = open;
        index = open - 1;
        continue;
      }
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

function withReceiver(masked, braceOpen) {
  let index = braceOpen - 1;
  while (index >= 0 && /\s/.test(masked[index])) index--;
  if (masked[index] !== ')') return null;
  const open = findMatchingOpen(masked, index, '(', ')');
  if (open < 0) return null;
  let nameEnd = open - 1;
  while (nameEnd >= 0 && /\s/.test(masked[nameEnd])) nameEnd--;
  const wordEnd = nameEnd + 1;
  while (nameEnd >= 0 && /[A-Za-z0-9_]/.test(masked[nameEnd])) nameEnd--;
  if (masked.slice(nameEnd + 1, wordEnd) !== 'with') return null;
  return { receiverStart: open + 1, receiverEnd: index };
}

function memberReceiversAt(masked, index) {
  const receivers = [];
  const functionPattern = /\bfun\s+/g;
  let match;
  while ((match = functionPattern.exec(masked)) !== null) {
    if (match.index >= index) break;
    let cursor = match.index + match[0].length;
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
    if (masked[cursor] === '<') {
      let depth = 0;
      let probe = cursor;
      let complete = false;
      while (probe < masked.length) {
        if (masked[probe] === '<') depth++;
        else if (masked[probe] === '>' && masked[probe - 1] !== '-') {
          depth--;
          if (depth === 0) {
            probe++;
            complete = true;
            break;
          }
        }
        probe++;
      }
      if (!complete) continue;
      cursor = probe;
      while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
    }
    let paren = -1;
    let angle = 0;
    for (let probe = cursor; probe < masked.length; probe++) {
      const char = masked[probe];
      if (char === '<') angle++;
      else if (char === '>' && masked[probe - 1] !== '-') angle = Math.max(0, angle - 1);
      else if (char === '(' && angle === 0) {
        paren = probe;
        break;
      } else if (char === '\n' || char === ';') break;
    }
    if (paren < 0) continue;
    const paramsClose = findMatchingClose(masked, paren, '(', ')');
    if (paramsClose >= index) continue;
    let after = paramsClose + 1;
    while (after < masked.length && /\s/.test(masked[after])) after++;
    if (masked[after] === ':') {
      after++;
      while (after < masked.length && /\s/.test(masked[after])) after++;
      while (
        after < masked.length &&
        masked[after] !== '=' &&
        masked[after] !== '{' &&
        masked[after] !== '}' &&
        masked[after] !== '\n' &&
        masked[after] !== ';'
      ) {
        after++;
      }
      while (after < masked.length && /\s/.test(masked[after])) after++;
    }
    let bodyStart = -1;
    let bodyEnd = -1;
    if (masked[after] === '=') {
      bodyStart = after + 1;
      bodyEnd = statementEnd(masked, bodyStart);
    } else if (masked[after] === '{') {
      const bodyClose = findMatchingClose(masked, after, '{', '}');
      if (bodyClose > after) {
        bodyStart = after + 1;
        bodyEnd = bodyClose;
      }
    }
    if (bodyStart < 0 || index < bodyStart || index > bodyEnd) continue;
    const declaration = masked.slice(cursor, paren).trim();
    const dot = declaration.lastIndexOf('.');
    receivers.push({
      receiverType: dot > 0 ? declaration.slice(0, dot).trim() : null,
      index: match.index,
    });
  }
  return receivers;
}

function implicitReceiverIsPrefs(masked, pairs, index, depth, seen) {
  if (depth <= 0) return false;
  for (const pair of enclosingBraces(pairs, index)) {
    const key = `lambda:${pair.open}`;
    if (seen.has(key)) continue;
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    const receiver = lambdaReceiver(masked, pair.open);
    if (
      receiver &&
      lambdaParam(masked, pair.open, receiver.method) === 'this' &&
      rangeIsPrefsSource(
        masked,
        pairs,
        receiver.receiverStart,
        receiver.receiverEnd,
        depth - 1,
        nextSeen
      )
    ) {
      return true;
    }
    const withRec = withReceiver(masked, pair.open);
    if (
      withRec &&
      rangeIsPrefsSource(
        masked,
        pairs,
        withRec.receiverStart,
        withRec.receiverEnd,
        depth - 1,
        nextSeen
      )
    ) {
      return true;
    }
  }
  for (const receiver of [
    ...memberReceiversAt(masked, index),
    ...extensionPropertyReceiversAt(masked, index),
  ]) {
    if (isSharedPreferencesType(receiver.receiverType)) return true;
  }
  return false;
}

function extensionPropertyReceiversAt(masked, index) {
  const receivers = [];
  const propertyPattern = /\b(?:val|var)\s+/g;
  let match;
  while ((match = propertyPattern.exec(masked)) !== null) {
    if (match.index >= index) break;
    let cursor = match.index + match[0].length;
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
    const pathMatch = /^[A-Za-z_][A-Za-z0-9_]*(?:\s*\??\.\s*[A-Za-z_][A-Za-z0-9_]*)+/.exec(
      masked.slice(cursor)
    );
    if (!pathMatch) continue;
    const dot = pathMatch[0].lastIndexOf('.');
    if (dot <= 0) continue;
    const receiverType = pathMatch[0].slice(0, dot).replace(/\s+/g, ' ').trim();
    if (!isSharedPreferencesType(receiverType)) continue;
    cursor += pathMatch[0].length;
    while (cursor < masked.length && /[ \t\r]/.test(masked[cursor])) cursor++;
    if (masked[cursor] === ':') {
      cursor++;
      while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
      let angle = 0;
      let paren = 0;
      let bracket = 0;
      while (cursor < masked.length) {
        const char = masked[cursor];
        if (char === '<') angle++;
        else if (char === '>' && masked[cursor - 1] !== '-') angle = Math.max(0, angle - 1);
        else if (char === '(') paren++;
        else if (char === ')') {
          if (paren === 0) break;
          paren--;
        } else if (char === '[') bracket++;
        else if (char === ']') bracket = Math.max(0, bracket - 1);
        if (angle === 0 && paren === 0 && bracket === 0) {
          if (char === '=' || char === ';' || char === '{' || char === '}' || char === '\n') break;
          if (char === 'g' || char === 's') {
            const getter = /^(?:get|set)\s*\(\s*\)/.exec(masked.slice(cursor));
            if (getter && (cursor === 0 || !/[A-Za-z0-9_]/.test(masked[cursor - 1]))) break;
          }
        }
        cursor++;
      }
    }
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
    const getterMatch = /^get\s*\(\s*\)/.exec(masked.slice(cursor));
    if (!getterMatch) continue;
    cursor += getterMatch[0].length;
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
    let bodyStart = -1;
    let bodyEnd = -1;
    if (masked[cursor] === '=') {
      bodyStart = cursor + 1;
      bodyEnd = statementEnd(masked, bodyStart);
    } else if (masked[cursor] === '{') {
      const bodyClose = findMatchingClose(masked, cursor, '{', '}');
      if (bodyClose > cursor) {
        bodyStart = cursor + 1;
        bodyEnd = bodyClose;
      }
    }
    if (bodyStart < 0 || index < bodyStart || index > bodyEnd) continue;
    receivers.push({ receiverType, index: match.index });
  }
  return receivers;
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
  return { method, receiverStart, receiverEnd };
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
        const nextChar = text[next] ?? '';
        const nextPair = text.slice(next, next + 2);
        const continues =
          nextChar === '.' ||
          nextPair === '?.' ||
          nextPair === '?:' ||
          nextPair === '&&' ||
          nextPair === '||' ||
          nextPair === '..' ||
          nextPair === '==' ||
          nextPair === '!=' ||
          nextPair === '<=' ||
          nextPair === '>=' ||
          ['+', '-', '*', '/', '%', '<', '>'].includes(nextChar) ||
          /^(?:as|is|in)\b/.test(text.slice(next, next + 3));
        if (continues) continue;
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

function memberAccessIdentifiers(expression) {
  const result = [];
  const pattern = /(?:\?\.|\.)\s*([A-Za-z_][A-Za-z0-9_]*)/g;
  let match;
  while ((match = pattern.exec(expression)) !== null) {
    if (!kotlinKeywords.has(match[1])) result.push(match[1]);
  }
  return result;
}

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
  const declaration = /\b(?:val|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*([^=\n]*?))?\s*=\s*/g;
  let best = null;
  let match;
  while ((match = declaration.exec(prefix)) !== null) {
    if (match[1] !== name) continue;
    const rhsStart = match.index + match[0].length;
    const rhsEnd = statementEnd(masked, rhsStart);
    if (beforeIndex < rhsEnd) continue;
    if (beforeIndex >= scopeClose(pairs, match.index)) continue;
    if (!best || match.index > best.index) {
      const type = match[2] === undefined ? null : match[2].trim();
      best = { index: match.index, rhsStart, rhsEnd, type };
    }
  }
  return best;
}

function forLoopBinding(masked, braceOpen, name) {
  let index = braceOpen - 1;
  while (index >= 0 && /\s/.test(masked[index])) index--;
  if (masked[index] !== ')') return null;
  const open = findMatchingOpen(masked, index, '(', ')');
  if (open < 0) return null;
  let keywordEnd = open - 1;
  while (keywordEnd >= 0 && /\s/.test(masked[keywordEnd])) keywordEnd--;
  const keywordStart = keywordEnd;
  while (keywordEnd >= 0 && /[A-Za-z0-9_]/.test(masked[keywordEnd])) keywordEnd--;
  if (masked.slice(keywordEnd + 1, keywordStart + 1) !== 'for') return null;
  const header = masked.slice(open + 1, index);
  const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+in\s+/.exec(header);
  if (!match || match[1] !== name) return null;
  const exprStart = open + 1 + match[0].length;
  return { exprStart, exprEnd: index };
}

function nearestBinding(masked, pairs, name, beforeIndex) {
  let best = null;
  const consider = candidate => {
    if (candidate && (!best || candidate.index > best.index)) best = candidate;
  };
  const declaration = resolveDeclaration(masked, pairs, name, beforeIndex);
  if (declaration) {
    consider({
      kind: 'decl',
      index: declaration.index,
      rhsStart: declaration.rhsStart,
      rhsEnd: declaration.rhsEnd,
    });
  }
  for (const pair of enclosingBraces(pairs, beforeIndex)) {
    const receiver = lambdaReceiver(masked, pair.open);
    if (receiver && lambdaParam(masked, pair.open, receiver.method) === name) {
      consider({
        kind: 'lambda',
        index: pair.open,
        receiverStart: receiver.receiverStart,
        receiverEnd: receiver.receiverEnd,
      });
    }
    const loop = forLoopBinding(masked, pair.open, name);
    if (loop) {
      consider({ kind: 'for', index: pair.open, exprStart: loop.exprStart, exprEnd: loop.exprEnd });
    }
  }
  return best;
}

function rangeIsPrefsData(masked, pairs, start, end, beforeIndex, depth, seen) {
  if (hasPrefsDataSource(masked, pairs, start, end, depth, seen)) return true;
  if (depth <= 0) return false;
  const text = masked.slice(start, end);
  for (const name of expressionIdentifiers(text)) {
    if (identifierIsPrefsData(masked, pairs, name, beforeIndex, depth - 1, seen)) return true;
  }
  return false;
}

function identifierIsPrefsData(masked, pairs, name, beforeIndex, depth, seen) {
  if (kotlinKeywords.has(name)) return false;
  const binding = nearestBinding(masked, pairs, name, beforeIndex);
  if (!binding || depth <= 0) return false;
  const key =
    binding.kind === 'decl'
      ? `decl:${binding.index}:${name}`
      : binding.kind === 'lambda'
        ? `lambda:${binding.index}:${name}`
        : `for:${binding.index}:${name}`;
  if (seen.has(key)) return false;
  const nextSeen = new Set(seen);
  nextSeen.add(key);
  if (binding.kind === 'lambda') {
    return rangeIsPrefsData(
      masked,
      pairs,
      binding.receiverStart,
      binding.receiverEnd,
      binding.index,
      depth - 1,
      nextSeen
    );
  }
  if (binding.kind === 'for') {
    return rangeIsPrefsData(
      masked,
      pairs,
      binding.exprStart,
      binding.exprEnd,
      binding.exprStart,
      depth - 1,
      nextSeen
    );
  }
  return rangeIsPrefsData(
    masked,
    pairs,
    binding.rhsStart,
    binding.rhsEnd,
    binding.rhsStart,
    depth - 1,
    nextSeen
  );
}

function isPrefsDerived(masked, parseIndex, parseEnd, pairs) {
  if (masked.slice(parseIndex, parseEnd).trim() === '') return false;
  return rangeIsPrefsData(masked, pairs, parseIndex, parseEnd, parseIndex, 8, new Set());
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
  const tryPattern = /\btry\s*\{/g;
  let match;
  while ((match = tryPattern.exec(masked)) !== null) {
    const open = match.index + match[0].lastIndexOf('{');
    const close = braceClose.get(open);
    if (close === undefined) continue;
    if (!tryCatchesJsonException(masked, braceClose, close)) continue;
    ranges.push([open, close]);
  }
  const runCatchingPattern = /\brunCatching\b/g;
  while ((match = runCatchingPattern.exec(masked)) !== null) {
    let cursor = match.index + match[0].length;
    let probe = cursor;
    while (probe < masked.length && /\s/.test(masked[probe])) probe++;
    if (masked[probe] === '<') {
      let depth = 0;
      let index = probe;
      let complete = false;
      while (index < masked.length) {
        const char = masked[index];
        if (char === '<') depth++;
        else if (char === '>' && masked[index - 1] !== '-') {
          depth--;
          if (depth === 0) {
            probe = index + 1;
            complete = true;
            break;
          }
        }
        index++;
      }
      if (!complete) continue;
      cursor = probe;
    }
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor++;
    if (masked[cursor] !== '{') continue;
    const close = braceClose.get(cursor);
    if (close === undefined) continue;
    ranges.push([cursor, close]);
  }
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
