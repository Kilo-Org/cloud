import {
  INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS,
  type InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import {
  UNNAMED_COLUMN,
  sensitiveDerivedNames,
  type DerivedColumn,
  type ExpressionToken,
} from '../sensitive-aliases';
import { hasCredentialPrefix } from '../upstream';

type Dataset = (typeof INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS)[number];
type Token = { kind: 'string' | 'syntax'; text: string };
type GuardedApl = {
  status: 'ok';
  apl: string;
  target: Dataset;
  datasets: Dataset[];
  preview: string;
  /** Output names whose value derives from a sensitive source column. */
  sensitiveNames: ReadonlySet<string>;
};

const BLOCKED_OPERATOR = /(?:^|-)(?:externaldata|toscalar|make-series|mv-expand)(?:-|$)/i;
const SOURCE_FUNCTIONS = {
  table: true,
  database: true,
  cluster: true,
  materialize: true,
};
const SCALAR_STAGES = {
  count: true,
  distinct: true,
  extend: true,
  'extend-valid': true,
  getschema: true,
  limit: true,
  order: true,
  parse: true,
  'parse-kv': true,
  'parse-where': true,
  project: true,
  'project-away': true,
  'project-keep': true,
  'project-rename': true,
  'project-reorder': true,
  redact: true,
  sample: true,
  search: true,
  serialize: true,
  sort: true,
  summarize: true,
  take: true,
  top: true,
  where: true,
};
/** Stages whose items can give a value a new column name. */
const DERIVING_STAGES = {
  distinct: true,
  extend: true,
  'extend-valid': true,
  parse: true,
  'parse-kv': true,
  'parse-where': true,
  project: true,
  'project-rename': true,
  serialize: true,
  summarize: true,
};
const MAX_NESTING = 64;
const NUMBER = /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;
const COLUMN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function lex(apl: string): { tokens: Token[]; source: string; preview: string } | null {
  const lexer =
    /([ \t\r\n]+)|(\/\/[^\r\n]*)|([hH]?@(?:'(?:[^']|'')*'|"(?:[^"]|"")*")|[hH]?(?:'(?:[^'\\\r\n]|\\[^\r\n])*'|"(?:[^"\\\r\n]|\\[^\r\n])*"))|([a-zA-Z_$][a-zA-Z0-9_$-]*|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[-+*/%<>=!~:.,|(){}]|\[|\])/y;
  const tokens: Token[] = [];
  const source: string[] = [];
  const preview: string[] = [];
  while (lexer.lastIndex < apl.length) {
    const offset = lexer.lastIndex;
    if (apl.startsWith('/*', offset)) {
      // One-pass block-comment scan: a lazy regex rescans to end-of-input per opener.
      const close = apl.indexOf('*/', offset + 2);
      if (close === -1) return null;
      if (apl.slice(offset + 2, close).includes('/*')) return null;
      source.push(' ');
      preview.push(' ');
      lexer.lastIndex = close + 2;
      continue;
    }
    const match = lexer.exec(apl);
    if (!match) return null;
    const [text, whitespace, comment, string] = match;
    if (comment !== undefined) {
      source.push(' ');
      preview.push(' ');
      continue;
    }
    if (text === '/' && apl[offset + 1] === '*') return null;
    source.push(text);
    preview.push(string === undefined ? text : '?');
    if (whitespace === undefined) {
      tokens.push({ kind: string === undefined ? 'syntax' : 'string', text });
    }
  }
  return { tokens, source: source.join(''), preview: preview.join('') };
}

/** `escaped`: the field name was written with an escape, so its output spelling is uncertain. */
type AplToken = ExpressionToken & { escaped?: boolean };

/**
 * The field a quoted index names. Reading a name whose escape stands for another character
 * (`\u0061`, `\n`) counts as reading a sensitive one.
 */
function quotedField(text: string): AplToken {
  const open = text.search(/['"]/);
  const quote = text.charAt(open);
  const inner = text.slice(open + 1, -1);
  const escaped = inner.includes('\\') || inner.includes(quote);
  if (text.slice(0, open).includes('@')) {
    return { kind: 'name', text: inner.replaceAll(quote + quote, quote), escaped, literal: true };
  }
  const name = /\\[a-zA-Z0-9]/.test(inner) ? 'secret' : inner.replace(/\\(.)/g, '$1');
  return { kind: 'name', text: name, escaped, literal: true };
}

/** The columns an assignment or `parse` target names; an escaped name is `UNNAMED_COLUMN`. */
function targetNames(target: readonly AplToken[]): string[] {
  return target.flatMap(({ kind, text, escaped }) =>
    kind === 'name' ? [escaped ? UNNAMED_COLUMN : text] : []
  );
}

/** Tokens as expression names: identifiers, `['field']` indexes and `column_ifexists` fields. */
function expressionTokens(tokens: readonly Token[]): AplToken[] {
  return tokens.map(({ kind, text }, i) => {
    if (kind === 'syntax') {
      if (!/^[a-zA-Z_$]/.test(text)) return { kind: 'other', text };
      const before = tokens[i - 1]?.text;
      const dynamic = before === '[';
      return { kind: 'name', text, dynamic };
    }
    const before = tokens[i - 1]?.text;
    const isField =
      (before === '[' && tokens[i + 1]?.text === ']') ||
      (before === '(' && tokens[i - 2]?.text.toLowerCase() === 'column_ifexists');
    return isField ? quotedField(text) : { kind: 'other', text: '' };
  });
}

/** `a`, `a.b` or `['a']['b']`: the path parts, or null for any computed expression. */
function fieldPath(tokens: readonly ExpressionToken[]): string[] | null {
  const parts: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const { kind, text, literal, dynamic } = tokens[i];
    if (dynamic === true) return null;
    if (kind === 'name') {
      if (tokens[i - 1]?.text === '[' && literal !== true) return null;
      parts.push(text);
    } else if (text !== '.' && text !== '[' && text !== ']') return null;
  }
  return parts;
}

function depthChange(token: ExpressionToken): number {
  if (token.kind !== 'other') return 0;
  if (token.text === '(' || token.text === '[' || token.text === '{') return 1;
  return token.text === ')' || token.text === ']' || token.text === '}' ? -1 : 0;
}

/** The index of the first token outside every bracket that `matches`, or -1. */
function topLevelIndex(
  tokens: readonly ExpressionToken[],
  matches: (token: ExpressionToken, index: number) => boolean
): number {
  let depth = 0;
  return tokens.findIndex((token, index) => {
    const found = depth === 0 && matches(token, index);
    depth += depthChange(token);
    return found;
  });
}

function isAssignment(tokens: readonly ExpressionToken[], index: number): boolean {
  if (tokens[index]?.text !== '=') return false;
  const before = tokens[index - 1]?.text ?? '';
  const after = tokens[index + 1]?.text ?? '';
  return !['=', '!', '<', '>'].includes(before) && after !== '=' && after !== '~';
}

function derivedItem(item: readonly AplToken[], isAggregate: boolean): DerivedColumn | null {
  const assignment = topLevelIndex(item, (_token, index) => isAssignment(item, index));
  if (assignment !== -1) {
    const target = item.slice(0, assignment);
    const path = fieldPath(target);
    let names = targetNames(target);
    if (names.length === 0) names = [UNNAMED_COLUMN];
    // `(a, b) = f()` names several columns; a plain target names one, possibly dotted.
    else if (path !== null && !names.includes(UNNAMED_COLUMN)) names = [path.join('.')];
    return { names, expression: item.slice(assignment + 1) };
  }
  if (item.some(token => token.escaped)) return { names: [UNNAMED_COLUMN], expression: item };
  if (fieldPath(item) !== null) return null;
  // `max(field)` is output as `max_field`, which still names its source. Zero-argument calls
  // such as `pack_all()` read every column, so they cannot use this shortcut.
  const argumentPath =
    isAggregate && item[1]?.text === '(' && item.at(-1)?.text === ')'
      ? fieldPath(item.slice(2, -1))
      : null;
  const isNamedAggregate =
    item[0]?.kind === 'name' && argumentPath !== null && argumentPath.length > 0;
  return isNamedAggregate ? null : { names: [UNNAMED_COLUMN], expression: item };
}

/** Every column each pipeline stage derives, at any nesting depth. */
function derivedColumns(tokens: readonly AplToken[]): DerivedColumn[] {
  const columns: DerivedColumn[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].text !== '|') continue;
    const stage = tokens[i + 1]?.text.toLowerCase();
    if (stage === undefined || !Object.hasOwn(DERIVING_STAGES, stage)) continue;
    const args: AplToken[] = [];
    let depth = 0;
    for (let j = i + 2; j < tokens.length; j += 1) {
      const change = depthChange(tokens[j]);
      if (depth === 0 && (tokens[j].text === '|' || change === -1)) break;
      depth += change;
      args.push(tokens[j]);
    }
    if (stage.startsWith('parse')) {
      // `parse source with … name …` and `parse-kv source as (name: type, …)`.
      const separator = stage === 'parse-kv' ? 'as' : 'with';
      const at = topLevelIndex(args, ({ text }) => text.toLowerCase() === separator);
      columns.push(
        at === -1
          ? { names: [UNNAMED_COLUMN], expression: args }
          : {
              names: targetNames(args.slice(at + 1)),
              expression: args.slice(0, at),
            }
      );
      continue;
    }
    let item: AplToken[] = [];
    let isAggregate = stage === 'summarize';
    depth = 0;
    const endItem = (): void => {
      const column = item.length === 0 ? null : derivedItem(item, isAggregate);
      if (column !== null) columns.push(column);
      item = [];
    };
    for (const token of args) {
      const startsGroups = depth === 0 && isAggregate && token.text.toLowerCase() === 'by';
      if (startsGroups || (depth === 0 && token.text === ',')) {
        endItem();
        if (startsGroups) isAggregate = false;
        continue;
      }
      depth += depthChange(token);
      item.push(token);
    }
    endItem();
  }
  return columns;
}

// A source is either a literal allowed dataset or a nested pipeline that starts from one.
// Only these operator positions can introduce a source. Other stages accept scalar arguments,
// not tabular expressions, stored invocations, or additional statements.
function parsePipeline(
  tokens: Token[],
  markDatasetRefused: () => void
): { target: Dataset; datasets: Dataset[] } | null {
  const datasets = new Set<Dataset>();
  let i = 0;
  const peek = (offset = 0) => tokens[i + offset]?.text;
  const take = (token: string) => {
    if (peek() !== token) return false;
    i += 1;
    return true;
  };

  function dataset(): Dataset | null {
    let name = peek();
    if (take('[')) {
      const token = tokens[i++];
      if (token?.kind !== 'string' || !take(']')) return null;
      if (!token.text.startsWith("'") && !token.text.startsWith('"')) return null;
      name = token.text.slice(1, -1);
    } else {
      i += 1;
    }
    const allowed = INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS.find(
      candidate => candidate === name
    );
    if (allowed === undefined) {
      markDatasetRefused();
      return null;
    }
    datasets.add(allowed);
    return allowed;
  }

  function membership(): boolean {
    take('~');
    if (!take('(')) return false;
    do {
      if (tokens[i]?.kind === 'string') {
        i += 1;
        continue;
      }
      const signed = take('-') || take('+');
      const value = peek();
      if (
        value === undefined ||
        (!NUMBER.test(value) && (signed || !['true', 'false', 'null'].includes(value)))
      ) {
        return false;
      }
      i += 1;
    } while (take(','));
    return take(')');
  }

  function scalarArgs(stage: string): boolean {
    const closers: string[] = [];
    while (i < tokens.length) {
      const token = peek();
      if (token === '|') return closers.length === 0;
      if (token === ')' && closers.length === 0) return true;
      if (token === '(') closers.push(')');
      else if (token === '[') closers.push(']');
      else if (token === '{') closers.push('}');
      else if (token === ')' || token === ']' || token === '}') {
        if (closers.pop() !== token) return false;
      } else {
        const name = token?.toLowerCase();
        if (name === 'in') {
          if (stage === 'search') return false;
          i += 1;
          if (!membership()) return false;
          continue;
        }
        if (name !== undefined && Object.hasOwn(SOURCE_FUNCTIONS, name) && peek(1) === '(') {
          return false;
        }
      }
      i += 1;
    }
    return closers.length === 0;
  }

  // Only `mv-expand <column> [to typeof(string)]`: one plain column, no expression or subquery.
  function expandArgs(): boolean {
    const column = tokens[i++];
    if (column?.kind !== 'syntax' || !COLUMN.test(column.text)) return false;
    if (take('to') && !(take('typeof') && take('(') && take('string') && take(')'))) return false;
    return i === tokens.length || peek() === '|' || peek() === ')';
  }

  function source(depth: number): boolean {
    if (!take('(')) return dataset() !== null;
    return depth < MAX_NESTING && pipeline(depth + 1) !== null && take(')');
  }

  function pipeline(depth: number): Dataset | null {
    const primary = dataset();
    if (primary === null) return null;
    while (take('|')) {
      const stage = peek()?.toLowerCase();
      i += 1;
      if (stage === 'union' || stage === 'join') {
        while (
          peek(1) === '=' &&
          (peek() === 'kind' || (stage === 'union' && peek() === 'withsource'))
        ) {
          if (!/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(peek(2) ?? '')) return null;
          i += 3;
        }
        if (!source(depth)) return null;
        if (stage === 'union') {
          while (take(',')) {
            if (!source(depth)) return null;
          }
        } else if (peek()?.toLowerCase() !== 'on' || !scalarArgs(stage)) {
          return null;
        }
      } else if (stage === 'mv-expand') {
        if (!expandArgs()) return null;
      } else if (
        stage === undefined ||
        !Object.hasOwn(SCALAR_STAGES, stage) ||
        !scalarArgs(stage)
      ) {
        return null;
      }
    }
    return primary;
  }

  const target = pipeline(0);
  return target !== null && i === tokens.length ? { target, datasets: [...datasets].sort() } : null;
}

export function guardApl(apl: string, maxRows: number): GuardedApl | InternalReadProxyServiceError {
  if (hasCredentialPrefix(apl)) {
    return { status: 'invalid_request', message: 'APL must not contain credentials' };
  }
  const lexed = lex(apl);
  // `mv-expand` is allowed only as a pipeline stage, where `expandArgs` bounds its shape.
  if (
    lexed?.tokens.some(
      ({ kind, text }, i, tokens) =>
        kind === 'syntax' &&
        BLOCKED_OPERATOR.test(text) &&
        !(text === 'mv-expand' && tokens[i - 1]?.text === '|')
    )
  ) {
    return { status: 'invalid_request', message: 'APL contains an unsupported operator' };
  }
  if (
    lexed?.tokens.some(
      ({ text }, i, tokens) =>
        (text === "'*'" || text === '"*"') &&
        tokens[i - 1]?.text === '[' &&
        tokens[i + 1]?.text === ']'
    )
  ) {
    return { status: 'invalid_request', message: 'dataset wildcards are not allowed' };
  }
  let datasetRefused = false;
  const sources =
    lexed &&
    parsePipeline(lexed.tokens, () => {
      datasetRefused = true;
    });
  if (lexed === null || sources === null) {
    return {
      status: 'invalid_request',
      message: datasetRefused
        ? `dataset not allowed; allowed datasets: ${INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS.join(', ')}`
        : 'APL must be one pipeline over explicitly allowed datasets and supported operators',
    };
  }
  const sensitiveNames = sensitiveDerivedNames(derivedColumns(expressionTokens(lexed.tokens)));
  // Redaction matches output names, and only the upstream decides an unaliased expression's name.
  if (sensitiveNames.has(UNNAMED_COLUMN)) {
    return {
      status: 'invalid_request',
      message: 'APL must give every expression over a sensitive field an explicit alias',
    };
  }
  return {
    status: 'ok',
    apl: `${lexed.source}\n| take ${maxRows + 1}`,
    ...sources,
    preview: lexed.preview,
    sensitiveNames,
  };
}
