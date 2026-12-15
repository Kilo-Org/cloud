import { isDeepStrictEqual } from 'node:util';

type TokenKind =
  | 'lbrace'
  | 'rbrace'
  | 'lbracket'
  | 'rbracket'
  | 'colon'
  | 'comma'
  | 'string'
  | 'primitive';

type Token = {
  kind: TokenKind;
  start: number;
  end: number;
  raw: string;
};

type ObjectProperty = {
  key: string;
  keyToken: Token;
  valueStart: number;
  valueEnd: number;
  valueStartTokenIdx: number;
  valueEndTokenIdx: number;
  trailingCommaEnd?: number;
};

type ParsedObject = {
  openToken: Token;
  closeToken: Token;
  properties: ObjectProperty[];
};

function tokenizeJsonc(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      if (i >= len) throw new Error('Unterminated block comment in JSONC');
      i += 2;
      continue;
    }
    if (ch === '{') {
      tokens.push({ kind: 'lbrace', start: i, end: i + 1, raw: '{' });
      i++;
      continue;
    }
    if (ch === '}') {
      tokens.push({ kind: 'rbrace', start: i, end: i + 1, raw: '}' });
      i++;
      continue;
    }
    if (ch === '[') {
      tokens.push({ kind: 'lbracket', start: i, end: i + 1, raw: '[' });
      i++;
      continue;
    }
    if (ch === ']') {
      tokens.push({ kind: 'rbracket', start: i, end: i + 1, raw: ']' });
      i++;
      continue;
    }
    if (ch === ':') {
      tokens.push({ kind: 'colon', start: i, end: i + 1, raw: ':' });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', start: i, end: i + 1, raw: ',' });
      i++;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      tokens.push({ kind: 'string', start, end: i, raw: source.slice(start, i) });
      continue;
    }

    const start = i;
    while (i < len && !' \t\r\n{}[],:"/'.includes(source[i] ?? '')) {
      i++;
    }
    if (i === start) {
      throw new Error(`Unexpected character '${ch}' at offset ${String(i)} in JSONC`);
    }
    tokens.push({ kind: 'primitive', start, end: i, raw: source.slice(start, i) });
  }

  return tokens;
}

/**
 * Strips comments and trailing commas from JSONC (respecting string literals) and parses JSON.
 */
export function parseJsonc(source: string): unknown {
  const tokens = tokenizeJsonc(source);
  const parts: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const next = tokens[i + 1];
    if (token.kind === 'comma' && (next?.kind === 'rbrace' || next?.kind === 'rbracket')) {
      continue;
    }
    parts.push(token.raw);
  }
  return JSON.parse(parts.join(' ')) as unknown;
}

function skipValue(tokens: Token[], startIdx: number): number {
  const token = tokens[startIdx];
  if (!token) throw new Error('Unexpected end of JSONC value');
  if (token.kind === 'lbrace' || token.kind === 'lbracket') {
    const closeKind = token.kind === 'lbrace' ? 'rbrace' : 'rbracket';
    let depth = 0;
    for (let i = startIdx; i < tokens.length; i++) {
      const current = tokens[i];
      if (!current) break;
      if (current.kind === token.kind) depth++;
      else if (current.kind === closeKind) {
        depth--;
        if (depth === 0) return i;
      }
    }
    throw new Error(`Unterminated ${token.kind} in JSONC`);
  }
  return startIdx;
}

function parseObjectAt(tokens: Token[], openIdx: number): ParsedObject {
  const openToken = tokens[openIdx];
  if (!openToken || openToken.kind !== 'lbrace') {
    throw new Error('Expected JSONC object');
  }
  const properties: ObjectProperty[] = [];
  let i = openIdx + 1;

  while (i < tokens.length) {
    const token = tokens[i];
    if (!token) break;
    if (token.kind === 'rbrace') {
      return { openToken, closeToken: token, properties };
    }
    if (token.kind !== 'string') {
      throw new Error(`Expected object key string at offset ${String(token.start)}`);
    }
    const key = JSON.parse(token.raw) as string;
    const colon = tokens[i + 1];
    if (!colon || colon.kind !== 'colon') {
      throw new Error(`Expected ':' after key '${key}'`);
    }
    const valueStartIdx = i + 2;
    const valueEndIdx = skipValue(tokens, valueStartIdx);
    const valueStartToken = tokens[valueStartIdx];
    const valueEndToken = tokens[valueEndIdx];
    if (!valueStartToken || !valueEndToken) {
      throw new Error(`Incomplete value for key '${key}'`);
    }

    let nextIdx = valueEndIdx + 1;
    let trailingCommaEnd: number | undefined;
    if (tokens[nextIdx]?.kind === 'comma') {
      trailingCommaEnd = tokens[nextIdx]?.end;
      nextIdx++;
    }

    properties.push({
      key,
      keyToken: token,
      valueStart: valueStartToken.start,
      valueEnd: valueEndToken.end,
      valueStartTokenIdx: valueStartIdx,
      valueEndTokenIdx: valueEndIdx,
      trailingCommaEnd,
    });
    i = nextIdx;
  }

  throw new Error('Unterminated JSONC object');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Extracts stringified `vars` from a `wrangler.jsonc` source string.
 */
export function readWranglerVars(source: string, wranglerEnv?: string): Map<string, string> {
  const parsed = parseJsonc(source);
  if (!isPlainRecord(parsed)) {
    throw new Error('wrangler.jsonc root must be a JSON object');
  }

  let container: Record<string, unknown> = parsed;
  if (wranglerEnv !== undefined) {
    const envBlock = parsed.env;
    if (!isPlainRecord(envBlock) || !isPlainRecord(envBlock[wranglerEnv])) {
      return new Map();
    }
    container = envBlock[wranglerEnv];
  }

  const varsBlock = container.vars;
  if (!isPlainRecord(varsBlock)) {
    return new Map();
  }

  const result = new Map<string, string>();
  for (const [key, value] of Object.entries(varsBlock)) {
    if (typeof value === 'string') {
      result.set(key, value);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      result.set(key, String(value));
    } else {
      result.set(key, JSON.stringify(value));
    }
  }
  return result;
}

function detectLineIndent(source: string, offset: number): string {
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
  let end = lineStart;
  while (end < source.length && (source[end] === ' ' || source[end] === '\t')) {
    end++;
  }
  return source.slice(lineStart, end);
}

function stripNonVars(obj: unknown, wranglerEnv?: string): unknown {
  if (!isPlainRecord(obj)) return obj;
  const clone: Record<string, unknown> = { ...obj };
  if (wranglerEnv === undefined) {
    delete clone.vars;
    return clone;
  }
  if (isPlainRecord(clone.env)) {
    const envClone: Record<string, unknown> = { ...clone.env };
    if (isPlainRecord(envClone[wranglerEnv])) {
      const targetClone: Record<string, unknown> = { ...envClone[wranglerEnv] };
      delete targetClone.vars;
      envClone[wranglerEnv] = targetClone;
    }
    clone.env = envClone;
  }
  return clone;
}

function findContainerObject(tokens: Token[], wranglerEnv?: string): ParsedObject | undefined {
  const root = parseObjectAt(tokens, 0);
  if (wranglerEnv === undefined) return root;

  const envProp = root.properties.find(prop => prop.key === 'env');
  if (!envProp) return undefined;
  const envObj = parseObjectAt(tokens, envProp.valueStartTokenIdx);
  const namedEnvProp = envObj.properties.find(prop => prop.key === wranglerEnv);
  if (!namedEnvProp) return undefined;
  return parseObjectAt(tokens, namedEnvProp.valueStartTokenIdx);
}

type TextEdit = {
  start: number;
  end: number;
  replacement: string;
};

function applyTextEdits(source: string, edits: TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let output = source;
  for (const edit of sorted) {
    output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
  }
  return output;
}

/**
 * Updates the `"vars"` block inside a `wrangler.jsonc` file in-place while preserving all JSONC
 * comments, key ordering, and non-`vars` bindings.
 *
 * Verifies post-edit that the resulting JSONC parses cleanly, every non-`vars` field is deep-equal
 * to the original, and the parsed `"vars"` map matches `desired` exactly.
 */
export function updateWranglerVars(
  source: string,
  desired: ReadonlyMap<string, string>,
  wranglerEnv?: string
): string {
  const beforeParsed = parseJsonc(source);
  const tokens = tokenizeJsonc(source);
  const container = findContainerObject(tokens, wranglerEnv);
  if (!container) {
    throw new Error(
      wranglerEnv === undefined
        ? 'wrangler.jsonc root object not found'
        : `wrangler.jsonc env.${wranglerEnv} block not found`
    );
  }

  const varsProp = container.properties.find(prop => prop.key === 'vars');
  let updated: string;

  if (!varsProp) {
    if (desired.size === 0) {
      return source;
    }
    const containerIndent = detectLineIndent(source, container.openToken.start);
    const propIndent =
      container.properties.length > 0
        ? detectLineIndent(source, container.properties[0]?.keyToken.start ?? 0)
        : `${containerIndent}  `;
    const innerIndent = `${propIndent}  `;
    const sortedEntries = [...desired.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const varsLines = sortedEntries.map(
      ([key, value]) => `${innerIndent}${JSON.stringify(key)}: ${JSON.stringify(value)},`
    );
    const varsBlock = `${propIndent}"vars": {\n${varsLines.join('\n')}\n${propIndent}},`;

    const edits: TextEdit[] = [];
    const lastProp = container.properties[container.properties.length - 1];
    if (lastProp && lastProp.trailingCommaEnd === undefined) {
      edits.push({ start: lastProp.valueEnd, end: lastProp.valueEnd, replacement: ',' });
    }
    const closeLineStart = source.lastIndexOf('\n', container.closeToken.start - 1) + 1;
    edits.push({
      start: closeLineStart,
      end: closeLineStart,
      replacement: `${varsBlock}\n`,
    });
    updated = applyTextEdits(source, edits);
  } else {
    const varsObj = parseObjectAt(tokens, varsProp.valueStartTokenIdx);
    const edits: TextEdit[] = [];
    const existingKeys = new Set<string>();

    const keptProperties: ObjectProperty[] = [];
    for (const prop of varsObj.properties) {
      existingKeys.add(prop.key);
      const nextValue = desired.get(prop.key);
      if (nextValue === undefined) {
        // Delete property span (whole line if standalone on its line).
        const lineStart = source.lastIndexOf('\n', prop.keyToken.start - 1) + 1;
        const propEnd = prop.trailingCommaEnd ?? prop.valueEnd;
        const afterPropEnd = source.indexOf('\n', propEnd);
        const beforeKey = source.slice(lineStart, prop.keyToken.start).trim();
        const afterEnd =
          afterPropEnd === -1
            ? source.slice(propEnd).trim()
            : source.slice(propEnd, afterPropEnd).trim();
        if (beforeKey === '' && afterEnd === '') {
          const removeEnd = afterPropEnd === -1 ? source.length : afterPropEnd + 1;
          edits.push({ start: lineStart, end: removeEnd, replacement: '' });
        } else {
          edits.push({ start: prop.keyToken.start, end: propEnd, replacement: '' });
        }
        continue;
      }

      keptProperties.push(prop);
      const currentRaw = source.slice(prop.valueStart, prop.valueEnd);
      const currentVal = JSON.parse(currentRaw) as unknown;
      const currentStr =
        typeof currentVal === 'string'
          ? currentVal
          : typeof currentVal === 'number' || typeof currentVal === 'boolean'
            ? String(currentVal)
            : JSON.stringify(currentVal);
      if (currentStr !== nextValue || typeof currentVal !== 'string') {
        edits.push({
          start: prop.valueStart,
          end: prop.valueEnd,
          replacement: JSON.stringify(nextValue),
        });
      }
    }

    const newKeys = [...desired.keys()]
      .filter(key => !existingKeys.has(key))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    if (newKeys.length > 0) {
      const varsIndent = detectLineIndent(source, varsProp.keyToken.start);
      const entryIndent =
        varsObj.properties.length > 0
          ? detectLineIndent(source, varsObj.properties[0]?.keyToken.start ?? 0)
          : `${varsIndent}  `;

      const lastKept = keptProperties[keptProperties.length - 1];
      if (lastKept && lastKept.trailingCommaEnd === undefined) {
        edits.push({ start: lastKept.valueEnd, end: lastKept.valueEnd, replacement: ',' });
      }

      const insertionLines = newKeys.map(key => {
        const val = desired.get(key) ?? '';
        return `${entryIndent}${JSON.stringify(key)}: ${JSON.stringify(val)},`;
      });

      const isSingleLineVars = !source
        .slice(varsObj.openToken.start, varsObj.closeToken.end)
        .includes('\n');
      if (isSingleLineVars) {
        edits.push({
          start: varsObj.closeToken.start,
          end: varsObj.closeToken.start,
          replacement: `\n${insertionLines.join('\n')}\n${varsIndent}`,
        });
      } else {
        const closeLineStart = source.lastIndexOf('\n', varsObj.closeToken.start - 1) + 1;
        edits.push({
          start: closeLineStart,
          end: closeLineStart,
          replacement: `${insertionLines.join('\n')}\n`,
        });
      }
    }

    if (edits.length === 0) {
      return source;
    }
    updated = applyTextEdits(source, edits);
  }

  // Post-edit safety invariant: verify JSONC validity, untouched non-vars fields, and exact vars match.
  const afterParsed = parseJsonc(updated);
  if (
    !isDeepStrictEqual(
      stripNonVars(beforeParsed, wranglerEnv),
      stripNonVars(afterParsed, wranglerEnv)
    )
  ) {
    throw new Error('wrangler.jsonc safety check failed: non-vars fields changed unexpectedly');
  }
  const afterVars = readWranglerVars(updated, wranglerEnv);
  if (!isDeepStrictEqual(afterVars, new Map(desired))) {
    throw new Error(
      'wrangler.jsonc safety check failed: resulting vars do not match desired manifest'
    );
  }

  return updated;
}
