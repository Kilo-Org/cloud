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

export type WranglerVarEntry = {
  value: string;
  isStringLiteral: boolean;
};

export type WranglerVarSnapshot = {
  entries: Map<string, WranglerVarEntry>;
  rawVars: Map<string, unknown>;
};

function tokenizeJsonc(source: string): Token[] {
  const tokens: Token[] = [];
  let i = source.startsWith('\uFEFF') ? 1 : 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i++;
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

function isValueEndToken(kind: TokenKind | undefined): boolean {
  return kind === 'string' || kind === 'primitive' || kind === 'rbrace' || kind === 'rbracket';
}

function assertNoDuplicateKeys(tokens: Token[]): void {
  let index = 0;

  const parseValue = (): void => {
    const token = tokens[index];
    if (!token) throw new Error('Unexpected end of JSONC value');
    if (token.kind === 'lbrace') {
      index++;
      const seenKeys = new Set<string>();
      while (tokens[index]?.kind !== 'rbrace') {
        const keyToken = tokens[index];
        if (!keyToken || keyToken.kind !== 'string') {
          throw new Error('Expected JSONC object key string');
        }
        const key = JSON.parse(keyToken.raw) as string;
        if (seenKeys.has(key)) {
          throw new Error(`Duplicate JSONC object key '${key}'`);
        }
        seenKeys.add(key);
        index++;
        if (tokens[index]?.kind !== 'colon') {
          throw new Error(`Expected ':' after key '${key}'`);
        }
        index++;
        parseValue();
        if (tokens[index]?.kind === 'comma') {
          index++;
        } else if (tokens[index]?.kind !== 'rbrace') {
          throw new Error('Expected "," or "}" in JSONC object');
        }
      }
      index++;
      return;
    }
    if (token.kind === 'lbracket') {
      index++;
      while (tokens[index]?.kind !== 'rbracket') {
        parseValue();
        if (tokens[index]?.kind === 'comma') {
          index++;
        } else if (tokens[index]?.kind !== 'rbracket') {
          throw new Error('Expected "," or "]" in JSONC array');
        }
      }
      index++;
      return;
    }
    if (token.kind === 'string' || token.kind === 'primitive') {
      index++;
      return;
    }
    throw new Error(`Unexpected token '${token.raw}' in JSONC value`);
  };

  parseValue();
  if (index !== tokens.length) {
    throw new Error(`Unexpected trailing token '${tokens[index]?.raw ?? ''}' in JSONC`);
  }
}

/**
 * Strips comments and valid trailing commas (only after an actual value/property, never leading
 * commas like `{,}`) from JSONC and parses JSON strictly.
 */
export function parseJsonc(source: string): unknown {
  const tokens = tokenizeJsonc(source);
  const parts: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    if (
      token.kind === 'comma' &&
      isValueEndToken(prev?.kind) &&
      (next?.kind === 'rbrace' || next?.kind === 'rbracket')
    ) {
      continue;
    }
    parts.push(token.raw);
  }
  const parsed = JSON.parse(parts.join(' ')) as unknown;
  assertNoDuplicateKeys(tokens);
  return parsed;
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
  const seenKeys = new Set<string>();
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
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate JSONC object key '${key}'`);
    }
    seenKeys.add(key);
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

export type ReadWranglerVarsOptions = {
  fallbackToTopLevel?: boolean;
};

function extractRawVarsBlock(
  parsed: unknown,
  wranglerEnv?: string,
  fallbackToTopLevel = false
): Record<string, unknown> | undefined {
  if (!isPlainRecord(parsed)) {
    throw new Error('wrangler.jsonc root must be a JSON object');
  }
  if (wranglerEnv === undefined) {
    return isPlainRecord(parsed.vars) ? parsed.vars : undefined;
  }
  const envBlock = parsed.env;
  const envConfig =
    isPlainRecord(envBlock) && Object.hasOwn(envBlock, wranglerEnv)
      ? envBlock[wranglerEnv]
      : undefined;
  if (!isPlainRecord(envConfig)) {
    if (!fallbackToTopLevel) {
      throw new Error(`wrangler.jsonc does not define env.${wranglerEnv}`);
    }
    return isPlainRecord(parsed.vars) ? parsed.vars : undefined;
  }
  if (Object.hasOwn(envConfig, 'vars')) {
    return isPlainRecord(envConfig.vars) ? envConfig.vars : undefined;
  }
  return fallbackToTopLevel && isPlainRecord(parsed.vars) ? parsed.vars : undefined;
}

function toWranglerVarEntry(value: unknown): WranglerVarEntry {
  if (typeof value === 'string') {
    return { value, isStringLiteral: true };
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return { value: String(value), isStringLiteral: false };
  }
  return { value: JSON.stringify(value), isStringLiteral: false };
}

/**
 * Parses the source once and extracts both typed `vars` entries and raw parsed `vars` values.
 */
export function readWranglerVarSnapshot(
  source: string,
  wranglerEnv?: string,
  options: ReadWranglerVarsOptions = {}
): WranglerVarSnapshot {
  const varsBlock = extractRawVarsBlock(
    parseJsonc(source),
    wranglerEnv,
    options.fallbackToTopLevel ?? false
  );
  const entries = new Map<string, WranglerVarEntry>();
  const rawVars = new Map<string, unknown>();
  if (varsBlock) {
    for (const [key, value] of Object.entries(varsBlock)) {
      entries.set(key, toWranglerVarEntry(value));
      rawVars.set(key, value);
    }
  }
  return { entries, rawVars };
}

/**
 * Extracts `vars` with literal type metadata (`isStringLiteral`) so `check-files` detects type
 * drift (e.g. boolean `true` vs manifest string `"true"`).
 */
export function readWranglerVarEntries(
  source: string,
  wranglerEnv?: string,
  options: ReadWranglerVarsOptions = {}
): Map<string, WranglerVarEntry> {
  return readWranglerVarSnapshot(source, wranglerEnv, options).entries;
}

/** Extracts parsed `vars` values (preserving JSON types) from a `wrangler.jsonc` source string. */
export function readWranglerRawVars(source: string, wranglerEnv?: string): Map<string, unknown> {
  return readWranglerVarSnapshot(source, wranglerEnv).rawVars;
}

/** Extracts stringified `vars` from a `wrangler.jsonc` source string. */
export function readWranglerVars(
  source: string,
  wranglerEnv?: string,
  options: ReadWranglerVarsOptions = {}
): Map<string, string> {
  const entries = readWranglerVarEntries(source, wranglerEnv, options);
  const result = new Map<string, string>();
  for (const [key, entry] of entries.entries()) {
    result.set(key, entry.value);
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

/** Formats a desired variable value as its exact JSONC literal. */
function formatWranglerVarValue(key: string, value: string, jsonKeys: ReadonlySet<string>): string {
  if (!jsonKeys.has(key)) return JSON.stringify(value);
  return JSON.stringify(JSON.parse(value));
}

/**
 * Updates the `"vars"` block inside a `wrangler.jsonc` file in-place while preserving all JSONC
 * comments, key ordering, untouched values' exact spans/types when unchanged, and non-`vars` bindings.
 *
 * Keys in `jsonKeys` are written as native JSON literals and compared via parsed JSON deep-equality.
 *
 * Verifies post-edit that:
 * 1. The resulting JSONC parses strictly with zero syntax errors.
 * 2. Every non-`vars` field is deep-equal to the original.
 * 3. Every key matches `desired` exactly (`jsonKeys` by parsed JSON deep-equality, others as strings).
 */
export function updateWranglerVars(
  source: string,
  desired: ReadonlyMap<string, string>,
  wranglerEnv?: string,
  jsonKeys: ReadonlySet<string> = new Set()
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

  if (!varsProp && desired.size === 0) {
    updated = source;
  } else if (!varsProp) {
    const closeLineStart = source.lastIndexOf('\n', container.closeToken.start - 1) + 1;
    const isCloseOnOwnLine = source.slice(closeLineStart, container.closeToken.start).trim() === '';
    const sortedEntries = [...desired.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const edits: TextEdit[] = [];
    const lastProp = container.properties[container.properties.length - 1];
    const needsComma = lastProp !== undefined && lastProp.trailingCommaEnd === undefined;

    if (isCloseOnOwnLine) {
      if (needsComma) {
        edits.push({ start: lastProp.valueEnd, end: lastProp.valueEnd, replacement: ',' });
      }
      const containerIndent = detectLineIndent(source, container.closeToken.start);
      const propIndent =
        container.properties.length > 0
          ? detectLineIndent(source, container.properties[0]?.keyToken.start ?? 0)
          : `${containerIndent}  `;
      const innerIndent = `${propIndent}  `;
      const varsLines = sortedEntries.map(
        ([key, value]) =>
          `${innerIndent}${JSON.stringify(key)}: ${formatWranglerVarValue(key, value, jsonKeys)},`
      );
      const varsBlock = `${propIndent}"vars": {\n${varsLines.join('\n')}\n${propIndent}},`;
      edits.push({
        start: closeLineStart,
        end: closeLineStart,
        replacement: `${varsBlock}\n`,
      });
    } else {
      // Compact single-line object (e.g. `{"name":"demo"}`). Combine comma and vars in one edit
      // so `lastProp.valueEnd === container.closeToken.start` cannot invert their order.
      const inlineEntries = sortedEntries
        .map(
          ([key, value]) => `${JSON.stringify(key)}:${formatWranglerVarValue(key, value, jsonKeys)}`
        )
        .join(',');
      edits.push({
        start: container.closeToken.start,
        end: container.closeToken.start,
        replacement: `${needsComma ? ',' : ''}"vars":{${inlineEntries}}`,
      });
    }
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
      const currentVal = parseJsonc(currentRaw);
      if (jsonKeys.has(prop.key)) {
        const desiredVal: unknown = JSON.parse(nextValue);
        if (!isDeepStrictEqual(currentVal, desiredVal)) {
          edits.push({
            start: prop.valueStart,
            end: prop.valueEnd,
            replacement: JSON.stringify(desiredVal),
          });
        }
      } else if (typeof currentVal !== 'string' || currentVal !== nextValue) {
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
      const needsComma = lastKept !== undefined && lastKept.trailingCommaEnd === undefined;

      const insertionLines = newKeys.map(key => {
        const val = desired.get(key) ?? '';
        return `${entryIndent}${JSON.stringify(key)}: ${formatWranglerVarValue(key, val, jsonKeys)},`;
      });

      const closeLineStart = source.lastIndexOf('\n', varsObj.closeToken.start - 1) + 1;
      const isCloseOnOwnLine = source.slice(closeLineStart, varsObj.closeToken.start).trim() === '';
      if (!isCloseOnOwnLine) {
        // Combine comma and new entries into one edit when closing brace is inline (e.g. `{"OLD":"x"}`).
        if (needsComma && lastKept.valueEnd < varsObj.closeToken.start) {
          edits.push({ start: lastKept.valueEnd, end: lastKept.valueEnd, replacement: ',' });
          edits.push({
            start: varsObj.closeToken.start,
            end: varsObj.closeToken.start,
            replacement: `\n${insertionLines.join('\n')}\n${varsIndent}`,
          });
        } else {
          const inlineEntries = newKeys
            .map(
              key =>
                `${JSON.stringify(key)}:${formatWranglerVarValue(key, desired.get(key) ?? '', jsonKeys)}`
            )
            .join(',');
          edits.push({
            start: varsObj.closeToken.start,
            end: varsObj.closeToken.start,
            replacement: `${needsComma ? ',' : ''}${inlineEntries}`,
          });
        }
      } else {
        if (needsComma) {
          edits.push({ start: lastKept.valueEnd, end: lastKept.valueEnd, replacement: ',' });
        }
        edits.push({
          start: closeLineStart,
          end: closeLineStart,
          replacement: `${insertionLines.join('\n')}\n`,
        });
      }
    }

    updated = edits.length === 0 ? source : applyTextEdits(source, edits);
  }

  // Post-edit safety invariants.
  const afterParsed = parseJsonc(updated);
  if (
    !isDeepStrictEqual(
      stripNonVars(beforeParsed, wranglerEnv),
      stripNonVars(afterParsed, wranglerEnv)
    )
  ) {
    throw new Error('wrangler.jsonc safety check failed: non-vars fields changed unexpectedly');
  }
  const afterRawVars = extractRawVarsBlock(afterParsed, wranglerEnv) ?? {};

  const matchesDesired = (key: string, afterVal: unknown, desiredVal: string): boolean => {
    if (jsonKeys.has(key)) {
      return isDeepStrictEqual(afterVal, JSON.parse(desiredVal));
    }
    return afterVal === desiredVal;
  };

  // Verify every key matches desired exactly, and no stray key remains.
  for (const [key, val] of Object.entries(afterRawVars)) {
    const desiredVal = desired.get(key);
    if (desiredVal === undefined || !matchesDesired(key, val, desiredVal)) {
      throw new Error(
        `wrangler.jsonc safety check failed: managed key '${key}' does not match manifest`
      );
    }
  }
  for (const [key, val] of desired.entries()) {
    if (!Object.hasOwn(afterRawVars, key) || !matchesDesired(key, afterRawVars[key], val)) {
      throw new Error(
        `wrangler.jsonc safety check failed: missing or mismatched managed key '${key}'`
      );
    }
  }

  return updated;
}
