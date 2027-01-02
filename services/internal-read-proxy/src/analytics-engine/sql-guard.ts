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
const SINGLE_EXPRESSION_CLAUSE = /^(?:WHERE|PREWHERE|HAVING|QUALIFY|LIMIT|OFFSET)$/;
// Keywords that start an expression after a completed value. Identifiers whose names match
// these words are still allowed in expression-start position.
const CLAUSE_EXPRESSION_KEYWORD = new Set([
  'FROM',
  'JOIN',
  'WHERE',
  'PREWHERE',
  'HAVING',
  'QUALIFY',
  'LIMIT',
  'OFFSET',
  'BY',
  'AND',
  'OR',
  'NOT',
  'IN',
  'BETWEEN',
  'LIKE',
  'ILIKE',
  'IS',
  'THEN',
  'ELSE',
  'WHEN',
  'ON',
  'USING',
  'SETTINGS',
  'WITH',
]);
const COMPOUND_OPERATOR_KEYWORD = new Set(['NOT', 'IN', 'BETWEEN', 'LIKE', 'ILIKE']);
const WORD = /[A-Za-z_]\w*/y;
const NUMBER =
  /(?:0[xX][0-9a-fA-F](?:_?[0-9a-fA-F])*|0[bB][01](?:_?[01])*|0[oO][0-7](?:_?[0-7])*|\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?(?:[eE][+-]?\d(?:_?\d)*)?)/y;
const IDENTIFIER_CHAR = /[A-Za-z_$]/;
export const MAX_AE_TOP_LEVEL_OFFSET = 10_000;
export const AE_TIMESTAMP_COLUMN = 'timestamp';
export const DEFAULT_AE_TIMESTAMP_BOUND = ">= NOW() - INTERVAL '7' DAY";

export function aeTimestampPredicate(qualifierSql?: string): string {
  const column =
    qualifierSql === undefined ? AE_TIMESTAMP_COLUMN : `${qualifierSql}.${AE_TIMESTAMP_COLUMN}`;
  return `${column} ${DEFAULT_AE_TIMESTAMP_BOUND}`;
}

export const DEFAULT_AE_TIMESTAMP_PREDICATE = aeTimestampPredicate();

export function isAllowedAeDataset(value: unknown): value is Dataset {
  return typeof value === 'string' && Object.hasOwn(ALLOWED_DATASETS, value);
}

export type Token =
  | { kind: 'word' | 'identifier' | 'punctuation'; text: string; start?: number; end?: number }
  | { kind: 'literal'; text?: string; numericText?: string; start?: number; end?: number };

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
          ? {
              kind: 'literal',
              text: sql.slice(i + 1, end - 1).replaceAll("''", "'"),
              start: i,
              end,
            }
          : {
              kind: 'identifier',
              text: sql.slice(i + 1, end - 1).replaceAll(char + char, char),
              start: i,
              end,
            }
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
      tokens.push({ kind: 'punctuation', text: char, start: i, end: i + 1 });
      i++;
      continue;
    }
    // Reject unknown token syntax rather than hiding potential clause boundaries from the walk.
    WORD.lastIndex = i;
    const word = WORD.exec(sql);
    if (word === null) return null;
    tokens.push({ kind: 'word', text: word[0], start: i, end: WORD.lastIndex });
    i = WORD.lastIndex;
  }
  previewParts.push(sql.slice(previewStart));
  return { tokens, previewSql: previewParts.join('') };
}

function keyword(token: Token | undefined): string | undefined {
  return token?.kind === 'word' ? token.text.toUpperCase() : undefined;
}

type TokenAnalysis = {
  subscriptOpen: Uint8Array;
  qualifiedOrAlias: Uint8Array;
};

/**
 * A keyword token that is not the final segment of a qualified identifier such as `x.case` or an
 * alias introduced by `AS`.
 */
function unqualifiedKeyword(
  tokens: readonly Token[],
  index: number,
  analysis: TokenAnalysis
): string | undefined {
  if (analysis.qualifiedOrAlias[index] === 1) return undefined;
  return keyword(tokens[index]);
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
 * Mark each `[` that opens a subscript. A `[` can start an array literal only where an
 * expression may begin; after any completed value, including keyword-shaped identifiers and
 * value-ending keywords, it is a subscript. Also mark word tokens that appear in a qualified
 * member position (`x.case`) or as the alias introduced by an `AS` keyword (`... AS window`).
 */
function analyzeTokens(tokens: readonly Token[]): TokenAnalysis {
  const subscriptOpen = new Uint8Array(tokens.length);
  const qualifiedOrAlias = new Uint8Array(tokens.length);
  const parenStack: Array<{ expectAfterClose: boolean }> = [];
  let expectExpression = true;
  let expectStatement = true;
  let expectSelectList = false;
  let expectBy = false;
  let expectDistinctOn = false;
  let openDistinctOnParen = false;
  let pendingOperator = false;
  let afterDot = false;
  let afterAs = false;
  let caseDepth = 0;

  const clearExpressionPrefix = (): void => {
    expectStatement = false;
    expectSelectList = false;
    expectBy = false;
    expectDistinctOn = false;
    openDistinctOnParen = false;
    pendingOperator = false;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const symbol = punctuation(token);
    if (symbol === '[') {
      subscriptOpen[i] = expectExpression ? 0 : 1;
      expectExpression = true;
      clearExpressionPrefix();
      afterDot = false;
      afterAs = false;
      continue;
    }
    if (symbol === ']' || symbol === ')') {
      if (symbol === ')') {
        const paren = parenStack.pop();
        expectExpression = paren?.expectAfterClose ?? false;
      } else {
        expectExpression = false;
      }
      clearExpressionPrefix();
      afterDot = false;
      afterAs = false;
      continue;
    }
    if (symbol === '(') {
      // Only parentheses that do not follow a completed value can open a subquery. A call like
      // `func(select['password'])` takes an identifier, not a SELECT keyword.
      const canStartSubquery = expectExpression;
      parenStack.push({ expectAfterClose: openDistinctOnParen });
      expectExpression = true;
      clearExpressionPrefix();
      expectStatement = canStartSubquery;
      afterDot = false;
      afterAs = false;
      continue;
    }
    if (symbol === ',' || symbol === ';') {
      expectExpression = true;
      clearExpressionPrefix();
      expectStatement = symbol === ';';
      afterDot = false;
      afterAs = false;
      continue;
    }
    if (symbol === '.') {
      expectExpression = false;
      clearExpressionPrefix();
      afterDot = true;
      afterAs = false;
      continue;
    }
    if (symbol === '*') {
      // A bare wildcard is a completed select-list value; otherwise `*` is a binary operator.
      expectExpression = !(expectExpression || afterDot);
      clearExpressionPrefix();
      afterDot = false;
      afterAs = false;
      continue;
    }
    if (symbol !== undefined) {
      expectExpression = true;
      clearExpressionPrefix();
      afterDot = false;
      afterAs = false;
      continue;
    }
    if (token.kind === 'literal' || token.kind === 'identifier') {
      expectExpression = false;
      clearExpressionPrefix();
      afterDot = false;
      afterAs = false;
      continue;
    }
    const word = token.text.toUpperCase();
    if (afterDot || afterAs) {
      qualifiedOrAlias[i] = 1;
      expectExpression = false;
      clearExpressionPrefix();
      afterDot = false;
      afterAs = false;
      continue;
    }
    if (caseDepth > 0) {
      const previousIsCase = keyword(tokens[i - 1]) === 'CASE';
      if (
        (word === 'WHEN' && (!expectExpression || previousIsCase)) ||
        ((word === 'THEN' || word === 'ELSE') && !expectExpression)
      ) {
        expectExpression = true;
        clearExpressionPrefix();
        continue;
      }
      if (word === 'END' && !expectExpression) {
        caseDepth -= 1;
        expectExpression = false;
        clearExpressionPrefix();
        continue;
      }
    }
    if (word === 'EXISTS' && expectExpression && punctuation(tokens[i + 1]) === '(') {
      expectExpression = true;
      clearExpressionPrefix();
      continue;
    }
    if (word === 'SELECT' && expectStatement) {
      expectExpression = true;
      clearExpressionPrefix();
      expectSelectList = true;
      continue;
    }
    if (expectSelectList && expectExpression && (word === 'DISTINCT' || word === 'ALL')) {
      expectDistinctOn = word === 'DISTINCT';
      expectExpression = true;
      expectStatement = false;
      expectSelectList = false;
      expectBy = false;
      openDistinctOnParen = false;
      pendingOperator = false;
      continue;
    }
    if (word === 'ON' && expectDistinctOn && expectExpression) {
      expectExpression = true;
      expectStatement = false;
      expectSelectList = false;
      expectBy = false;
      expectDistinctOn = false;
      openDistinctOnParen = true;
      pendingOperator = false;
      continue;
    }
    expectDistinctOn = false;
    if (!expectExpression && (word === 'UNION' || word === 'INTERSECT' || word === 'EXCEPT')) {
      expectExpression = true;
      clearExpressionPrefix();
      expectStatement = true;
      continue;
    }
    if (word === 'ALL' && expectStatement) continue;
    if (!expectExpression && (word === 'GROUP' || word === 'ORDER')) {
      expectExpression = true;
      clearExpressionPrefix();
      expectBy = true;
      continue;
    }
    if (word === 'BY' && expectBy) {
      expectExpression = true;
      clearExpressionPrefix();
      continue;
    }
    expectBy = false;
    if (word === 'CASE' && expectExpression) {
      caseDepth += 1;
      expectExpression = true;
      clearExpressionPrefix();
      continue;
    }
    if (word === 'AS' && !expectExpression) {
      afterAs = true;
      expectExpression = true;
      clearExpressionPrefix();
      continue;
    }
    if (pendingOperator && COMPOUND_OPERATOR_KEYWORD.has(word)) {
      pendingOperator = word === 'NOT';
      expectExpression = true;
      expectStatement = false;
      expectSelectList = false;
      expectBy = false;
      openDistinctOnParen = false;
      continue;
    }
    if (!expectExpression && CLAUSE_EXPRESSION_KEYWORD.has(word)) {
      expectExpression = true;
      clearExpressionPrefix();
      pendingOperator = word === 'NOT' || word === 'IS';
      continue;
    }
    if (word === 'NOT') {
      expectExpression = true;
      clearExpressionPrefix();
      continue;
    }
    expectExpression = false;
    clearExpressionPrefix();
  }
  return { subscriptOpen, qualifiedOrAlias };
}

/**
 * Every `expression AS name` at any depth, plus the implicit `expression name` form of a select
 * list. An alias that is not a plain name is `UNNAMED_COLUMN`. Table aliases are skipped.
 */
export function derivedColumns(
  tokens: readonly Token[],
  analysis: TokenAnalysis = analyzeTokens(tokens)
): DerivedColumn[] {
  type Level = {
    clause: 'select' | 'from' | 'cast' | 'other';
    itemStart: number;
    bufferStart: number;
  };
  const columns: DerivedColumn[] = [];
  const levels: Level[] = [];
  const buffer: ExpressionToken[] = [];
  const converted: (ExpressionToken | undefined)[] = [];
  const subscriptContext = new Uint8Array(tokens.length);
  const bracketStack: boolean[] = [];
  const { subscriptOpen } = analysis;
  for (let i = 0; i < tokens.length; i += 1) {
    const symbol = punctuation(tokens[i]);
    if (symbol === ']' && bracketStack.length > 0) bracketStack.pop();
    subscriptContext[i] = bracketStack[bracketStack.length - 1] === true ? 1 : 0;
    if (symbol === '[') bracketStack.push(subscriptOpen[i] === 1);
  }
  const unnamedToken: ExpressionToken = { kind: 'name', text: UNNAMED_COLUMN };
  let level: Level = { clause: 'other', itemStart: 0, bufferStart: 0 };
  let skipIndex = -1;
  const startsSelectClause = (index: number): boolean => {
    if (index === 0) return true;
    const previous = punctuation(tokens[index - 1]);
    if (previous === '(' || previous === ';') return true;
    const previousWord = keyword(tokens[index - 1]);
    if (previousWord === 'UNION' || previousWord === 'INTERSECT' || previousWord === 'EXCEPT') {
      return true;
    }
    if (previousWord !== 'ALL' && previousWord !== 'DISTINCT') return false;
    const setOperator = keyword(tokens[index - 2]);
    return setOperator === 'UNION' || setOperator === 'INTERSECT' || setOperator === 'EXCEPT';
  };
  const tokenExpression = (index: number): ExpressionToken => {
    const cached = converted[index];
    if (cached !== undefined) return cached;
    const token = tokens[index];
    // SQL brackets are subscripts, not runtime field-name lookups, so they must not opt into
    // the dynamic-field fallback shared with APL expressions.
    let mapped: ExpressionToken;
    if (token.kind === 'literal') {
      if (token.numericText !== undefined) {
        mapped = { kind: 'other', text: token.numericText, dynamic: false };
      } else {
        const inSubscript = subscriptContext[index] === 1;
        const firstColumnIfExistsArg =
          punctuation(tokens[index - 1]) === '(' &&
          keyword(tokens[index - 2]) === 'COLUMN_IFEXISTS';
        mapped =
          inSubscript || firstColumnIfExistsArg
            ? { kind: 'name', text: token.text ?? '', literal: true, dynamic: false }
            : { kind: 'other', text: '', dynamic: false };
      }
    } else if (token.kind === 'punctuation') {
      mapped = {
        kind: 'other',
        text: token.text,
        dynamic: false,
        ...(token.text === '[' && subscriptOpen[index] !== 1 ? { array: true } : {}),
      };
    } else {
      mapped = {
        kind: 'name',
        text: token.text,
        dynamic: false,
      };
    }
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
    const word = unqualifiedKeyword(tokens, i, analysis);
    const symbol = punctuation(tokens[i]);
    if (symbol === '(' || symbol === '[') {
      appendToken(i);
      const parentClause =
        symbol === '(' && unqualifiedKeyword(tokens, i - 1, analysis) === 'CAST' ? 'cast' : 'other';
      levels.push(level);
      level = { clause: parentClause, itemStart: i + 1, bufferStart: buffer.length };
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
      if (level.clause === 'from' || level.clause === 'cast') {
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
    } else if (word === 'SELECT' && startsSelectClause(i)) {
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
      word === 'WINDOW' ||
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

type SqlEdit = { start: number; end: number; text: string };

type GuardedSql = {
  normalizedSql: string;
  previewSql: string;
  /** Output names whose value derives from a sensitive source column. */
  sensitiveNames: ReadonlySet<string>;
} & (
  | {
      kind: 'select';
      target?: Dataset;
      topLevelLimit?: TopLevelLimit;
      timestampEdits: readonly SqlEdit[];
    }
  | { kind: 'catalog'; target: 'catalog' }
);

type TimestampClause = { exprStart: number; exprEnd?: number };

type TimestampRelation = { qualifier: string; qualifierSql: string };

type TimestampScope = {
  endIndex: number;
  relations: TimestampRelation[];
  tableCount: number;
  where?: TimestampClause;
  prewhere?: TimestampClause;
  firstPostFromClauseIndex?: number;
};

type TimestampGroup = {
  close: ')' | ']' | null;
  scope: TimestampScope | null;
  clause: 'other' | 'from' | 'where' | 'prewhere' | 'boundary';
  expectRelation: boolean;
};

const TABLE_ALIAS_STOP = new Set([
  'AS',
  'WHERE',
  'PREWHERE',
  'GROUP',
  'HAVING',
  'QUALIFY',
  'WINDOW',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'JOIN',
  'LEFT',
  'RIGHT',
  'INNER',
  'OUTER',
  'CROSS',
  'FULL',
  'ANY',
  'ALL',
  'SEMI',
  'ANTI',
  'ON',
  'USING',
  'UNION',
  'SETTINGS',
  'FORMAT',
  'FINAL',
  'SAMPLE',
  'GLOBAL',
  'ARRAY',
  'ASOF',
  'NATURAL',
  'PASTE',
]);

function stripOuterParens(tokens: readonly Token[], start: number, end: number): [number, number] {
  let leading = 0;
  while (start + leading < end && punctuation(tokens[start + leading]) === '(') {
    leading += 1;
  }
  if (leading === 0) return [start, end];
  const closes = new Int32Array(leading).fill(-1);
  const stack: number[] = [];
  for (let i = start; i < end; i += 1) {
    const symbol = punctuation(tokens[i]);
    if (symbol === '(') {
      stack.push(i);
    } else if (symbol === ')' && stack.length > 0) {
      const open = stack.pop() as number;
      if (open < start + leading) closes[open - start] = i;
    }
  }
  let left = start;
  let right = end;
  while (left < right && punctuation(tokens[left]) === '(' && closes[left - start] === right - 1) {
    left += 1;
    right -= 1;
  }
  return [left, right];
}

function hasTopLevelOr(
  tokens: readonly Token[],
  start: number,
  end: number,
  analysis: TokenAnalysis
): boolean {
  let depth = 0;
  let caseDepth = 0;
  for (let i = start; i < end; i += 1) {
    const symbol = punctuation(tokens[i]);
    if (symbol === '(' || symbol === '[') {
      depth += 1;
      continue;
    }
    if (symbol === ')' || symbol === ']') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    const word = unqualifiedKeyword(tokens, i, analysis);
    if (word === 'CASE') {
      caseDepth += 1;
      continue;
    }
    if (word === 'END' && caseDepth > 0) {
      caseDepth -= 1;
      continue;
    }
    if (caseDepth === 0 && word === 'OR') return true;
  }
  return false;
}

function splitTopLevelConjuncts(
  tokens: readonly Token[],
  start: number,
  end: number,
  analysis: TokenAnalysis
): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let depth = 0;
  let caseDepth = 0;
  let betweenPending = 0;
  let itemStart = start;
  for (let i = start; i < end; i += 1) {
    const symbol = punctuation(tokens[i]);
    if (symbol === '(' || symbol === '[') {
      depth += 1;
      continue;
    }
    if (symbol === ')' || symbol === ']') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    const word = unqualifiedKeyword(tokens, i, analysis);
    if (word === 'CASE') {
      caseDepth += 1;
      continue;
    }
    if (word === 'END' && caseDepth > 0) {
      caseDepth -= 1;
      continue;
    }
    if (caseDepth !== 0) continue;
    if (word === 'BETWEEN') {
      betweenPending += 1;
      continue;
    }
    if (word === 'AND') {
      if (betweenPending > 0) {
        betweenPending -= 1;
        continue;
      }
      ranges.push([itemStart, i]);
      itemStart = i + 1;
    }
  }
  ranges.push([itemStart, end]);
  return ranges.filter(([itemStartIndex, itemEndIndex]) => itemStartIndex < itemEndIndex);
}

function parseTimestampRef(
  tokens: readonly Token[],
  start: number,
  end: number
): { next: number; qualifier?: string } | undefined {
  let openCount = 0;
  let i = start;
  while (i < end && punctuation(tokens[i]) === '(') {
    openCount += 1;
    i += 1;
  }
  let qualifier: string | undefined;
  let next = i;
  if (i < end && columnName(tokens[i])?.toLowerCase() === AE_TIMESTAMP_COLUMN) {
    next = i + 1;
  } else if (
    i + 2 < end &&
    punctuation(tokens[i + 1]) === '.' &&
    columnName(tokens[i]) !== undefined &&
    columnName(tokens[i + 2])?.toLowerCase() === AE_TIMESTAMP_COLUMN
  ) {
    qualifier = columnName(tokens[i]);
    next = i + 3;
  } else {
    return undefined;
  }
  for (let wrapped = 0; wrapped < openCount; wrapped += 1) {
    if (next >= end || punctuation(tokens[next]) !== ')') return undefined;
    next += 1;
  }
  return { next, ...(qualifier === undefined ? {} : { qualifier }) };
}

function timestampDerivedNames(columns: readonly DerivedColumn[]): ReadonlySet<string> {
  const derived = new Set<string>();
  const readers = new Map<string, DerivedColumn[]>();
  const queue: DerivedColumn[] = [];
  const queued = new Set<DerivedColumn>();
  for (const column of columns) {
    let readsTimestamp = false;
    const seen = new Set<string>();
    for (const token of column.expression) {
      if (token.kind !== 'name') continue;
      const name = token.text.toLowerCase();
      if (name === AE_TIMESTAMP_COLUMN) {
        readsTimestamp = true;
        continue;
      }
      if (seen.has(name)) continue;
      seen.add(name);
      const list = readers.get(name);
      if (list === undefined) readers.set(name, [column]);
      else list.push(column);
    }
    if (readsTimestamp) {
      queue.push(column);
      queued.add(column);
    }
  }
  while (queue.length > 0) {
    const column = queue.pop();
    if (column === undefined) break;
    for (const name of column.names) {
      if (name === UNNAMED_COLUMN) continue;
      const normalized = name.toLowerCase();
      if (derived.has(normalized)) continue;
      derived.add(normalized);
      const dependents = readers.get(normalized);
      if (dependents === undefined) continue;
      for (const dependent of dependents) {
        if (queued.has(dependent)) continue;
        queued.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return derived;
}

function containsTimestampRef(
  tokens: readonly Token[],
  start: number,
  end: number,
  timestampAliases: ReadonlySet<string>
): boolean {
  for (let i = start; i < end; i += 1) {
    const name = columnName(tokens[i])?.toLowerCase();
    if (name === AE_TIMESTAMP_COLUMN || (name !== undefined && timestampAliases.has(name)))
      return true;
  }
  return false;
}

const BOUND_OPERAND_STOP = new Set([
  'AND',
  'OR',
  'IS',
  'NOT',
  'IN',
  'LIKE',
  'ILIKE',
  'BETWEEN',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'AS',
  'SELECT',
  'FROM',
  'WHERE',
  'PREWHERE',
  'GROUP',
  'HAVING',
  'QUALIFY',
  'WINDOW',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'JOIN',
  'UNION',
]);

function hasInvalidBoundOperand(
  tokens: readonly Token[],
  start: number,
  end: number,
  analysis: TokenAnalysis
): boolean {
  let depth = 0;
  for (let i = start; i < end; i += 1) {
    const symbol = punctuation(tokens[i]);
    if (symbol === '(' || symbol === '[') {
      depth += 1;
      continue;
    }
    if (symbol === ')' || symbol === ']') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    const word = unqualifiedKeyword(tokens, i, analysis);
    if (word !== undefined && BOUND_OPERAND_STOP.has(word)) return true;
    if (symbol === '<' || symbol === '>' || symbol === '=' || symbol === '!') return true;
  }
  return depth !== 0;
}

function qualifierMatches(
  qualifier: string | undefined,
  relation: TimestampRelation,
  multiTable: boolean
): boolean {
  if (qualifier === undefined) return !multiTable;
  return qualifier === relation.qualifier;
}

function comparisonOperator(
  tokens: readonly Token[],
  index: number,
  end: number
): { op: string; next: number } | undefined {
  const symbol = punctuation(tokens[index]);
  if (symbol !== '<' && symbol !== '>' && symbol !== '=' && symbol !== '!') {
    return undefined;
  }
  const following = tokens[index + 1];
  const adjacent =
    index + 1 < end &&
    punctuation(following) === '=' &&
    tokens[index].end !== undefined &&
    following.start === tokens[index].end;
  if (symbol === '!') {
    return adjacent ? { op: '!=', next: index + 2 } : { op: '!', next: index + 1 };
  }
  if (adjacent) return { op: `${symbol}=`, next: index + 2 };
  return { op: symbol, next: index + 1 };
}

function findTopLevelComparison(
  tokens: readonly Token[],
  start: number,
  end: number,
  analysis: TokenAnalysis
): { index: number; op: string; next: number } | undefined {
  let depth = 0;
  let caseDepth = 0;
  for (let i = start; i < end; i += 1) {
    const symbol = punctuation(tokens[i]);
    if (symbol === '(' || symbol === '[') {
      depth += 1;
      continue;
    }
    if (symbol === ')' || symbol === ']') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    const word = unqualifiedKeyword(tokens, i, analysis);
    if (word === 'CASE') {
      caseDepth += 1;
      continue;
    }
    if (word === 'END' && caseDepth > 0) {
      caseDepth -= 1;
      continue;
    }
    if (caseDepth !== 0) continue;
    const operator = comparisonOperator(tokens, i, end);
    if (operator !== undefined) return { index: i, ...operator };
  }
  return undefined;
}

function isBoundedConjunct(
  tokens: readonly Token[],
  rawStart: number,
  rawEnd: number,
  relation: TimestampRelation,
  multiTable: boolean,
  timestampAliases: ReadonlySet<string>,
  analysis: TokenAnalysis
): boolean {
  const [start, end] = stripOuterParens(tokens, rawStart, rawEnd);
  if (start >= end) return false;
  if (hasTopLevelOr(tokens, start, end, analysis)) return false;
  const first = keyword(tokens[start]);
  if (first === 'NOT' || punctuation(tokens[start]) === '!') return false;

  const tsRef = parseTimestampRef(tokens, start, end);
  if (tsRef !== undefined) {
    const opIndex = tsRef.next;
    if (opIndex >= end) return false;
    if (!qualifierMatches(tsRef.qualifier, relation, multiTable)) return false;
    if (keyword(tokens[opIndex]) === 'NOT') return false;
    if (keyword(tokens[opIndex]) === 'BETWEEN') {
      const lowStart = opIndex + 1;
      let depth = 0;
      let caseDepth = 0;
      for (let i = lowStart; i < end; i += 1) {
        const symbol = punctuation(tokens[i]);
        if (symbol === '(' || symbol === '[') {
          depth += 1;
          continue;
        }
        if (symbol === ')' || symbol === ']') {
          depth = Math.max(0, depth - 1);
          continue;
        }
        if (depth !== 0) continue;
        const word = unqualifiedKeyword(tokens, i, analysis);
        if (word === 'CASE') {
          caseDepth += 1;
          continue;
        }
        if (word === 'END' && caseDepth > 0) {
          caseDepth -= 1;
          continue;
        }
        if (caseDepth !== 0) continue;
        if (word === 'AND') {
          const lowEnd = i;
          const highStart = i + 1;
          if (lowStart >= lowEnd || highStart >= end) return false;
          if (containsTimestampRef(tokens, lowStart, lowEnd, timestampAliases)) return false;
          if (containsTimestampRef(tokens, highStart, end, timestampAliases)) return false;
          if (hasInvalidBoundOperand(tokens, lowStart, lowEnd, analysis)) return false;
          if (hasInvalidBoundOperand(tokens, highStart, end, analysis)) return false;
          return true;
        }
      }
      return false;
    }
    const operator = comparisonOperator(tokens, opIndex, end);
    if (operator === undefined) return false;
    const rhsStart = operator.next;
    if (rhsStart >= end) return false;
    if (containsTimestampRef(tokens, rhsStart, end, timestampAliases)) return false;
    if (hasInvalidBoundOperand(tokens, rhsStart, end, analysis)) return false;
    return (
      operator.op === '>' || operator.op === '>=' || operator.op === '=' || operator.op === '=='
    );
  }

  const comparison = findTopLevelComparison(tokens, start, end, analysis);
  if (comparison === undefined || comparison.index === start) return false;
  const rhsStart = comparison.next;
  if (rhsStart >= end) return false;
  const bare = parseTimestampRef(tokens, rhsStart, end);
  if (bare === undefined || bare.next !== end) return false;
  if (!qualifierMatches(bare.qualifier, relation, multiTable)) return false;
  if (containsTimestampRef(tokens, start, comparison.index, timestampAliases)) return false;
  if (hasInvalidBoundOperand(tokens, start, comparison.index, analysis)) return false;
  return (
    comparison.op === '<' ||
    comparison.op === '<=' ||
    comparison.op === '=' ||
    comparison.op === '=='
  );
}

function whereHasTimestampLowerBound(
  tokens: readonly Token[],
  start: number,
  end: number,
  relation: TimestampRelation,
  multiTable: boolean,
  timestampAliases: ReadonlySet<string>,
  analysis: TokenAnalysis
): boolean {
  if (hasTopLevelOr(tokens, start, end, analysis)) return false;
  return splitTopLevelConjuncts(tokens, start, end, analysis).some(([itemStart, itemEnd]) =>
    isBoundedConjunct(tokens, itemStart, itemEnd, relation, multiTable, timestampAliases, analysis)
  );
}

function collectTimestampEdits(
  sql: string,
  tokens: readonly Token[],
  analysis: TokenAnalysis
): SqlEdit[] | null {
  const root: TimestampGroup = {
    close: null,
    scope: null,
    clause: 'other',
    expectRelation: false,
  };
  const groups: TimestampGroup[] = [root];
  const scopes: TimestampScope[] = [];
  const timestampAliases = timestampDerivedNames(derivedColumns(tokens, analysis));
  let invalidRelation = false;
  const rawTokenText = (token: Token | undefined): string | null =>
    token?.start === undefined || token?.end === undefined
      ? null
      : sql.slice(token.start, token.end);

  const finalizeScope = (scope: TimestampScope, endIndex: number): void => {
    scope.endIndex = endIndex;
    if (scope.where !== undefined && scope.where.exprEnd === undefined) {
      scope.where.exprEnd = endIndex;
    }
    if (scope.prewhere !== undefined && scope.prewhere.exprEnd === undefined) {
      scope.prewhere.exprEnd = endIndex;
    }
  };
  const closeActiveClauses = (group: TimestampGroup, endIndex: number): void => {
    const scope = group.scope;
    if (scope === null) return;
    const active =
      group.clause === 'where'
        ? scope.where
        : group.clause === 'prewhere'
          ? scope.prewhere
          : undefined;
    if (active !== undefined && active.exprEnd === undefined) active.exprEnd = endIndex;
  };

  const implicitAliasToken = (tokens: readonly Token[], index: number): Token | undefined => {
    const next = tokens[index];
    if (next === undefined) return undefined;
    if (next.kind !== 'word' && next.kind !== 'identifier') return undefined;
    if (next.kind === 'word' && TABLE_ALIAS_STOP.has(next.text.toUpperCase())) return undefined;
    return next;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const group = groups[groups.length - 1];
    const token = tokens[i];
    const word = unqualifiedKeyword(tokens, i, analysis);
    const symbol = punctuation(token);

    if (symbol === '(' || symbol === '[') {
      if (symbol === '(' && group.expectRelation) {
        const scope = group.scope;
        if (scope !== null) scope.tableCount += 1;
        group.expectRelation = false;
      }
      groups.push({
        close: symbol === '(' ? ')' : ']',
        scope: null,
        clause: 'other',
        expectRelation: false,
      });
      continue;
    }
    if (symbol === ')' || symbol === ']') {
      if (group.close === symbol) {
        if (group.scope !== null) finalizeScope(group.scope, i);
        groups.pop();
      }
      continue;
    }
    if (symbol === ',') {
      if (group.clause === 'from') group.expectRelation = true;
      continue;
    }
    if (word === 'SELECT') {
      if (group.scope === null) {
        const scope: TimestampScope = {
          endIndex: tokens.length,
          relations: [],
          tableCount: 0,
        };
        group.scope = scope;
        scopes.push(scope);
      }
      group.clause = 'other';
      continue;
    }
    if (group.scope === null) continue;
    const scope = group.scope;

    if (group.expectRelation) {
      if (token.kind === 'word' || token.kind === 'identifier') {
        group.expectRelation = false;
        scope.tableCount += 1;
        if (isAllowedAeDataset(token.text)) {
          const nextToken = tokens[i + 1];
          const qualifierToken =
            keyword(nextToken) === 'AS' && columnName(tokens[i + 2]) !== undefined
              ? tokens[i + 2]
              : (implicitAliasToken(tokens, i + 1) ?? token);
          const qualifier = columnName(qualifierToken);
          const qualifierSql = rawTokenText(qualifierToken);
          if (qualifier === undefined || qualifierSql === null) invalidRelation = true;
          else scope.relations.push({ qualifier, qualifierSql });
        }
      } else {
        group.expectRelation = false;
      }
      continue;
    }

    if (word === 'FROM' || word === 'JOIN') {
      group.clause = 'from';
      group.expectRelation = true;
      continue;
    }
    if (word === 'WHERE') {
      closeActiveClauses(group, i);
      if (scope.where === undefined) scope.where = { exprStart: i + 1 };
      group.clause = 'where';
      continue;
    }
    if (word === 'PREWHERE') {
      closeActiveClauses(group, i);
      if (scope.prewhere === undefined) scope.prewhere = { exprStart: i + 1 };
      group.clause = 'prewhere';
      continue;
    }
    if (
      word === 'GROUP' ||
      word === 'HAVING' ||
      word === 'QUALIFY' ||
      word === 'WINDOW' ||
      word === 'ORDER' ||
      word === 'LIMIT' ||
      word === 'OFFSET'
    ) {
      closeActiveClauses(group, i);
      scope.firstPostFromClauseIndex ??= i;
      group.clause = 'boundary';
    }
  }
  if (root.scope !== null) finalizeScope(root.scope, tokens.length);
  if (invalidRelation) return null;

  const edits: SqlEdit[] = [];
  for (const scope of scopes) {
    const whereEnd = scope.where?.exprEnd;
    if (scope.where !== undefined && whereEnd !== undefined && whereEnd === scope.where.exprStart) {
      return null;
    }
    const prewhereEnd = scope.prewhere?.exprEnd;
    if (
      scope.prewhere !== undefined &&
      prewhereEnd !== undefined &&
      prewhereEnd === scope.prewhere.exprStart
    ) {
      return null;
    }
    if (scope.relations.length === 0) continue;

    const multiTable = scope.tableCount > 1;
    const clauseHasLowerBound = (
      clause: TimestampClause | undefined,
      relation: TimestampRelation
    ): boolean => {
      if (clause === undefined || clause.exprEnd === undefined) return false;
      return whereHasTimestampLowerBound(
        tokens,
        clause.exprStart,
        clause.exprEnd,
        relation,
        multiTable,
        timestampAliases,
        analysis
      );
    };
    const missingRelations = scope.relations.filter(
      relation =>
        !clauseHasLowerBound(scope.where, relation) &&
        !clauseHasLowerBound(scope.prewhere, relation)
    );
    if (missingRelations.length === 0) continue;
    const predicate = missingRelations
      .map(relation => aeTimestampPredicate(multiTable ? relation.qualifierSql : undefined))
      .join(' AND ');

    if (scope.where !== undefined) {
      const { exprStart, exprEnd } = scope.where;
      if (exprEnd === undefined) return null;
      const expressionStartOffset = tokens[exprStart].start;
      const lastTokenEnd = tokens[exprEnd - 1].end;
      if (expressionStartOffset === undefined || lastTokenEnd === undefined) return null;
      edits.push({
        start: expressionStartOffset,
        end: expressionStartOffset,
        text: `${predicate} AND (`,
      });
      edits.push({ start: lastTokenEnd, end: lastTokenEnd, text: ')' });
      continue;
    }

    const insertionTokenIndex =
      scope.prewhere !== undefined
        ? (scope.prewhere.exprEnd ?? scope.endIndex)
        : (scope.firstPostFromClauseIndex ?? scope.endIndex);
    const offset =
      insertionTokenIndex < tokens.length ? tokens[insertionTokenIndex]?.start : sql.length;
    if (offset === undefined) return null;
    const leading = offset > 0 && !/\s/.test(sql.charAt(offset - 1)) ? ' ' : '';
    const trailing = offset < sql.length && !/\s/.test(sql.charAt(offset)) ? ' ' : '';
    edits.push({
      start: offset,
      end: offset,
      text: `${leading}WHERE ${predicate}${trailing}`,
    });
  }
  return edits;
}

export function applyAeLimit(query: GuardedSql, maxRows: number): string {
  if (query.kind !== 'select') return query.normalizedSql;
  const sql = query.normalizedSql;
  const edits: SqlEdit[] = [];
  const limit = query.topLevelLimit;
  let appendLimit = false;
  if (limit?.kind === 'simple') {
    if (limit.value > maxRows + 1) {
      edits.push({ start: limit.start, end: limit.end, text: String(maxRows + 1) });
    }
  } else if (limit?.kind === 'limitBy') {
    if (limit.globalLimit === undefined) {
      appendLimit = true;
    } else if (limit.globalLimit.value > maxRows + 1) {
      edits.push({
        start: limit.globalLimit.start,
        end: limit.globalLimit.end,
        text: String(maxRows + 1),
      });
    }
  } else if (limit === undefined) {
    appendLimit = true;
  }
  if (appendLimit) {
    edits.push({ start: sql.length, end: sql.length, text: ` LIMIT ${maxRows + 1}` });
  }
  edits.push(...query.timestampEdits);
  edits.sort((left, right) => right.start - left.start);
  let result = sql;
  for (const edit of edits) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  return result;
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
  const analysis = analyzeTokens(tokens);
  const timestampEdits = collectTimestampEdits(normalizedSql, tokens, analysis);
  if (timestampEdits === null) return null;

  const frames: { close: ')' | ']' | null; clause: 'list' | 'from' | 'scalar' }[] = [];
  let frame: (typeof frames)[number] = { close: null, clause: 'list' };
  let target: Dataset | undefined;
  let topLevelLimit: TopLevelLimit | undefined;
  let consumedOffsetIndex = -1;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    const word = unqualifiedKeyword(tokens, i, analysis);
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
      if (unqualifiedKeyword(tokens, i + 1, analysis) !== 'BY') return null;
      frame.clause = 'list';
    } else if (word === 'WINDOW') {
      frame.clause = 'list';
    } else if (word !== undefined && SINGLE_EXPRESSION_CLAUSE.test(word)) {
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
          unqualifiedKeyword(tokens, i + 2, analysis) === 'OFFSET' &&
          offsetVal?.kind === 'literal' &&
          offsetVal.numericText !== undefined &&
          /^\d+$/.test(offsetVal.numericText)
            ? Number(offsetVal.numericText)
            : undefined;
        const endsAfterLimit = after === undefined;
        const endsAfterSimpleOffset = offsetValue !== undefined && tokens[i + 4] === undefined;
        const hasValidOffset = offsetValue === undefined || offsetValue <= MAX_AE_TOP_LEVEL_OFFSET;
        const isLimitBy =
          unqualifiedKeyword(tokens, i + 2, analysis) === 'BY' ||
          (unqualifiedKeyword(tokens, i + 2, analysis) === 'OFFSET' &&
            offsetValue !== undefined &&
            unqualifiedKeyword(tokens, i + 4, analysis) === 'BY');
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
          if (unqualifiedKeyword(tokens, i + 2, analysis) === 'OFFSET') consumedOffsetIndex = i + 2;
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
  const sensitiveNames = sensitiveDerivedNames(derivedColumns(tokens, analysis));
  // Redaction matches output names, so a sensitive value needs an alias this guard can read.
  if (sensitiveNames.has(UNNAMED_COLUMN)) return null;
  return {
    kind: 'select',
    normalizedSql,
    previewSql,
    sensitiveNames,
    timestampEdits,
    ...(target === undefined ? {} : { target }),
    ...(topLevelLimit === undefined ? {} : { topLevelLimit }),
  };
}
