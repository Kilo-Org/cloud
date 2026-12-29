import { INTERNAL_READ_PROXY_AE_ALLOWED_DATASETS } from '@kilocode/sts-contracts';
import {
  UNNAMED_COLUMN,
  sensitiveDerivedNames,
  type DerivedColumn,
  type ExpressionToken,
} from '../sensitive-aliases';
import { hasCredentialPrefix } from '../upstream';

type Dataset = (typeof INTERNAL_READ_PROXY_AE_ALLOWED_DATASETS)[number];
const ALLOWED_DATASETS = Object.fromEntries(
  INTERNAL_READ_PROXY_AE_ALLOWED_DATASETS.map(dataset => [dataset, true])
);
const FORBIDDEN_KEYWORD = /^(?:FORMAT|INTO|SETTINGS|WITH|UNION|INTERSECT|EXCEPT|SAMPLE|FINAL)$/;
const SINGLE_EXPRESSION_CLAUSE = /^(?:WHERE|PREWHERE|HAVING|LIMIT|OFFSET)$/;
const WORD = /[A-Za-z_]\w*/y;
const NUMBER =
  /(?:0[xX][0-9a-fA-F](?:_?[0-9a-fA-F])*|0[bB][01](?:_?[01])*|0[oO][0-7](?:_?[0-7])*|\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?(?:[eE][+-]?\d(?:_?\d)*)?)/y;
const IDENTIFIER_CHAR = /[A-Za-z_$]/;
export const MAX_AE_TOP_LEVEL_OFFSET = 10_000;

export function isAllowedAeDataset(value: unknown): value is Dataset {
  return typeof value === 'string' && Object.hasOwn(ALLOWED_DATASETS, value);
}

export type Token =
  | { kind: 'word' | 'identifier' | 'punctuation'; text: string }
  | { kind: 'literal'; numericText?: string; start?: number; end?: number };

function quotedEnd(sql: string, start: number, quote: string): number | undefined {
  for (let i = start + 1; i < sql.length; i++) {
    if (sql[i] === '\\') {
      return undefined;
    }
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) i++;
      else return i + 1;
    }
  }
  return undefined;
}

function lex(sql: string): { tokens: Token[]; previewSql: string } | null {
  const tokens: Token[] = [];
  const previewParts: string[] = [];
  let previewStart = 0;
  for (let i = 0; i < sql.length;) {
    const char = sql.charAt(i);
    if (' \t\r\n'.includes(char)) {
      i++;
      continue;
    }
    if (sql.startsWith('--', i) || sql.startsWith('/*', i) || sql.startsWith('//', i)) {
      return null;
    }
    if (char === "'" || char === '`' || char === '"') {
      const end = quotedEnd(sql, i, char);
      if (end === undefined) return null;
      // A doubled quote stands for one, as in the column name the upstream returns.
      tokens.push(
        char === "'"
          ? { kind: 'literal' }
          : { kind: 'identifier', text: sql.slice(i + 1, end - 1).replaceAll(char + char, char) }
      );
      previewParts.push(sql.slice(previewStart, i), '?');
      previewStart = end;
      i = end;
      continue;
    }
    NUMBER.lastIndex = i;
    if (NUMBER.test(sql)) {
      const end = NUMBER.lastIndex;
      if (IDENTIFIER_CHAR.test(sql.charAt(end))) return null;
      tokens.push({ kind: 'literal', numericText: sql.slice(i, end), start: i, end });
      previewParts.push(sql.slice(previewStart, i), '?');
      previewStart = end;
      i = end;
      continue;
    }
    if ('(),.;[]+-*/%<>=!|&^~?:'.includes(char)) {
      tokens.push({ kind: 'punctuation', text: char });
      i++;
      continue;
    }
    // Reject unknown token syntax rather than hiding potential clause boundaries from the walk.
    WORD.lastIndex = i;
    const word = WORD.exec(sql);
    if (word === null) return null;
    tokens.push({ kind: 'word', text: word[0] });
    i = WORD.lastIndex;
  }
  previewParts.push(sql.slice(previewStart));
  return { tokens, previewSql: previewParts.join('') };
}

function keyword(token: Token | undefined): string | undefined {
  return token?.kind === 'word' ? token.text.toUpperCase() : undefined;
}

function punctuation(token: Token | undefined): string | undefined {
  return token?.kind === 'punctuation' ? token.text : undefined;
}

function relation(tokens: Token[], index: number): Dataset | 'derived' | null {
  const token = tokens[index];
  const next = tokens[index + 1];
  if (punctuation(token) === '(') return keyword(next) === 'SELECT' ? 'derived' : null;
  if (token?.kind !== 'word' && token?.kind !== 'identifier') return null;
  if (!isAllowedAeDataset(token.text)) return null;
  const suffix = punctuation(next);
  return suffix === '(' || suffix === '.' ? null : token.text;
}

function columnName(token: Token | undefined): string | undefined {
  return token?.kind === 'word' || token?.kind === 'identifier' ? token.text : undefined;
}

/**
 * Every `expression AS name` at any depth, plus the implicit `expression name` form of a select
 * list. An alias that is not a plain name is `UNNAMED_COLUMN`. Table aliases are skipped.
 */
export function derivedColumns(tokens: readonly Token[]): DerivedColumn[] {
  type Level = { clause: 'select' | 'from' | 'other'; itemStart: number; bufferStart: number };
  const columns: DerivedColumn[] = [];
  const levels: Level[] = [];
  const buffer: ExpressionToken[] = [];
  const converted: (ExpressionToken | undefined)[] = [];
  const unnamedToken: ExpressionToken = { kind: 'name', text: UNNAMED_COLUMN };
  let level: Level = { clause: 'other', itemStart: 0, bufferStart: 0 };
  let skipIndex = -1;
  const tokenExpression = (index: number): ExpressionToken => {
    const cached = converted[index];
    if (cached !== undefined) return cached;
    const token = tokens[index];
    const mapped: ExpressionToken =
      token.kind === 'literal'
        ? { kind: 'other', text: '' }
        : { kind: token.kind === 'punctuation' ? 'other' : 'name', text: token.text };
    converted[index] = mapped;
    return mapped;
  };
  const appendToken = (index: number): void => {
    if (index !== skipIndex) buffer.push(tokenExpression(index));
  };
  const endItem = (end: number): void => {
    if (level.clause !== 'select' || end - level.itemStart < 2) return;
    const name = columnName(tokens[end - 1]);
    const before = punctuation(tokens[end - 2]);
    if (name === undefined || (before !== undefined && before !== ')' && before !== ']')) return;
    columns.push({
      names: [name],
      expression: buffer.slice(level.bufferStart, buffer.length - 1),
    });
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const word = keyword(tokens[i]);
    const symbol = punctuation(tokens[i]);
    if (symbol === '(' || symbol === '[') {
      appendToken(i);
      levels.push(level);
      level = { clause: 'other', itemStart: i + 1, bufferStart: buffer.length };
    } else if (symbol === ')' || symbol === ']') {
      endItem(i);
      appendToken(i);
      level = levels.pop() ?? level;
    } else if (symbol === ',') {
      endItem(i);
      appendToken(i);
      level.itemStart = i + 1;
      level.bufferStart = buffer.length;
    } else if (word === 'AS') {
      if (level.clause === 'from') {
        appendToken(i);
        continue;
      }
      const alias = columnName(tokens[i + 1]);
      columns.push({
        names: [alias ?? UNNAMED_COLUMN],
        expression: buffer.slice(level.bufferStart, buffer.length),
      });
      // Collapse the emitted expression to its alias so outer expressions stay linear and read
      // the derived column instead of rescanning every inner token.
      buffer.length = level.bufferStart;
      buffer.push(alias === undefined ? unnamedToken : tokenExpression(i + 1));
      level.itemStart = i + 1;
      skipIndex = alias === undefined ? -1 : i + 1;
    } else if (word === 'SELECT') {
      appendToken(i);
      level.clause = 'select';
      level.itemStart = i + 1;
      level.bufferStart = buffer.length;
    } else if (word === 'FROM' || word === 'JOIN') {
      endItem(i);
      appendToken(i);
      level.clause = 'from';
      level.itemStart = i + 1;
      level.bufferStart = buffer.length;
    } else if (
      word === 'GROUP' ||
      word === 'ORDER' ||
      (word !== undefined && SINGLE_EXPRESSION_CLAUSE.test(word))
    ) {
      endItem(i);
      appendToken(i);
      level.clause = 'other';
      level.itemStart = i + 1;
      level.bufferStart = buffer.length;
    } else {
      appendToken(i);
    }
  }
  endItem(tokens.length);
  return columns;
}

type TopLevelLimit =
  | { kind: 'simple'; value: number; start: number; end: number }
  | { kind: 'limitBy'; globalLimit?: { value: number; start: number; end: number } }
  | { kind: 'other' };

type GuardedSql = {
  normalizedSql: string;
  previewSql: string;
  /** Output names whose value derives from a sensitive source column. */
  sensitiveNames: ReadonlySet<string>;
} & (
  | { kind: 'select'; target?: Dataset; topLevelLimit?: TopLevelLimit }
  | { kind: 'catalog'; target: 'catalog' }
);

export function applyAeLimit(query: GuardedSql, maxRows: number): string {
  if (query.kind !== 'select') return query.normalizedSql;
  const limit = query.topLevelLimit;
  if (limit?.kind === 'simple') {
    return limit.value > maxRows + 1
      ? query.normalizedSql.slice(0, limit.start) +
          String(maxRows + 1) +
          query.normalizedSql.slice(limit.end)
      : query.normalizedSql;
  }
  if (limit?.kind === 'limitBy') {
    if (limit.globalLimit === undefined) return `${query.normalizedSql} LIMIT ${maxRows + 1}`;
    const { globalLimit } = limit;
    return globalLimit.value > maxRows + 1
      ? query.normalizedSql.slice(0, globalLimit.start) +
          String(maxRows + 1) +
          query.normalizedSql.slice(globalLimit.end)
      : query.normalizedSql;
  }
  return limit === undefined ? `${query.normalizedSql} LIMIT ${maxRows + 1}` : query.normalizedSql;
}

export function guardAeSql(sql: string): GuardedSql | null {
  if (hasCredentialPrefix(sql) || sql.includes('\0')) return null;
  const trailingSemicolon = sql.endsWith(';');
  const normalizedSql = trailingSemicolon ? sql.slice(0, -1).trimEnd() : sql;
  const lexed = lex(normalizedSql);
  if (lexed === null) return null;
  const { tokens } = lexed;
  const previewSql = trailingSemicolon ? `${lexed.previewSql};` : lexed.previewSql;
  const first = keyword(tokens[0]);
  if (first === 'SHOW' && tokens.length === 2 && keyword(tokens[1]) === 'TABLES') {
    return {
      kind: 'catalog',
      target: 'catalog',
      normalizedSql,
      previewSql,
      sensitiveNames: new Set(),
    };
  }
  if (first !== 'SELECT' || tokens.length === 1) return null;

  const frames: { close: ')' | ']' | null; clause: 'list' | 'from' | 'scalar' }[] = [];
  let frame: (typeof frames)[number] = { close: null, clause: 'list' };
  let target: Dataset | undefined;
  let topLevelLimit: TopLevelLimit | undefined;
  let consumedOffsetIndex = -1;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    const word = keyword(token);
    const symbol = punctuation(token);
    if (symbol === ';' || (word !== undefined && FORBIDDEN_KEYWORD.test(word))) return null;
    if (symbol === ',' && frame.clause === 'scalar') return null;
    // The documented IN operator takes a list, not an implicit table name.
    if (word === 'IN' && punctuation(tokens[i + 1]) !== '(') return null;
    if (word === 'FROM' || word === 'JOIN' || (symbol === ',' && frame.clause === 'from')) {
      const source = relation(tokens, i + 1);
      if (source === null) return null;
      if (source !== 'derived') target ??= source;
      frame.clause = 'from';
    } else if (word === 'GROUP' || word === 'ORDER') {
      if (keyword(tokens[i + 1]) !== 'BY' || keyword(tokens[i - 1]) === 'AS') return null;
      frame.clause = 'list';
    } else if (word !== undefined && SINGLE_EXPRESSION_CLAUSE.test(word)) {
      if (keyword(tokens[i - 1]) === 'AS') return null;
      if (word === 'LIMIT' && frames.length === 0) {
        const next = tokens[i + 1];
        const after = tokens[i + 2];
        const offsetVal = tokens[i + 3];
        const limitLiteral =
          next?.kind === 'literal' &&
          next.numericText !== undefined &&
          next.start !== undefined &&
          next.end !== undefined &&
          /^\d+$/.test(next.numericText)
            ? { value: Number(next.numericText), start: next.start, end: next.end }
            : undefined;
        const offsetValue =
          keyword(after) === 'OFFSET' &&
          offsetVal?.kind === 'literal' &&
          offsetVal.numericText !== undefined &&
          /^\d+$/.test(offsetVal.numericText)
            ? Number(offsetVal.numericText)
            : undefined;
        const endsAfterLimit = after === undefined;
        const endsAfterSimpleOffset = offsetValue !== undefined && tokens[i + 4] === undefined;
        const hasValidOffset = offsetValue === undefined || offsetValue <= MAX_AE_TOP_LEVEL_OFFSET;
        const isLimitBy =
          keyword(after) === 'BY' ||
          (keyword(after) === 'OFFSET' &&
            offsetValue !== undefined &&
            keyword(tokens[i + 4]) === 'BY');
        if (
          topLevelLimit === undefined &&
          limitLiteral !== undefined &&
          hasValidOffset &&
          (endsAfterLimit || endsAfterSimpleOffset)
        ) {
          if (endsAfterSimpleOffset) consumedOffsetIndex = i + 2;
          topLevelLimit = { kind: 'simple', ...limitLiteral };
        } else if (
          topLevelLimit === undefined &&
          limitLiteral !== undefined &&
          hasValidOffset &&
          isLimitBy
        ) {
          if (keyword(after) === 'OFFSET') consumedOffsetIndex = i + 2;
          topLevelLimit = { kind: 'limitBy' };
        } else if (
          topLevelLimit?.kind === 'limitBy' &&
          topLevelLimit.globalLimit === undefined &&
          limitLiteral !== undefined &&
          hasValidOffset &&
          (endsAfterLimit || endsAfterSimpleOffset)
        ) {
          if (endsAfterSimpleOffset) consumedOffsetIndex = i + 2;
          topLevelLimit = { kind: 'limitBy', globalLimit: limitLiteral };
        } else {
          topLevelLimit = { kind: 'other' };
        }
      } else if (word === 'OFFSET' && frames.length === 0 && i !== consumedOffsetIndex) {
        // Only OFFSET clauses parsed as part of a preceding LIMIT are valid. Standalone OFFSET
        // and stray OFFSET clauses (for example after `LIMIT n BY …`) cannot be capped safely.
        topLevelLimit = { kind: 'other' };
      }
      frame.clause = 'scalar';
    } else if (symbol === '(' || symbol === '[') {
      frames.push(frame);
      frame = { close: symbol === '(' ? ')' : ']', clause: 'list' };
    } else if (symbol === ')' || symbol === ']') {
      const parent = frames.pop();
      if (frame.close !== symbol || parent === undefined) return null;
      frame = parent;
    }
  }
  if (frames.length > 0) return null;
  // Non-simple top-level LIMIT forms (expressions, `LIMIT n,m`) and standalone OFFSET cannot
  // be clamped to the row cap, so they are rejected instead of reaching upstream uncapped.
  if (topLevelLimit?.kind === 'other') return null;
  const sensitiveNames = sensitiveDerivedNames(derivedColumns(tokens));
  // Redaction matches output names, so a sensitive value needs an alias this guard can read.
  if (sensitiveNames.has(UNNAMED_COLUMN)) return null;
  return {
    kind: 'select',
    normalizedSql,
    previewSql,
    sensitiveNames,
    ...(target === undefined ? {} : { target }),
    ...(topLevelLimit === undefined ? {} : { topLevelLimit }),
  };
}
