import { isSensitiveFieldKey } from './upstream';

/** One token of a query expression: a column or function name, or anything else. */
export type ExpressionToken = {
  kind: 'name' | 'other';
  text: string;
  literal?: boolean;
  dynamic?: boolean;
  /** An SQL array literal opener, not a subscript on a preceding expression. */
  array?: boolean;
};

/**
 * A column a query derives: every name its value can appear under, and the expression it reads.
 * `UNNAMED_COLUMN` stands for a column whose output name only the upstream decides.
 */
export type DerivedColumn = {
  names: readonly string[];
  expression: readonly ExpressionToken[];
};
export const UNNAMED_COLUMN = '';

/**
 * `counting` functions only count or test their arguments, so the result carries no source value.
 * `numeric` functions accept numbers only: a `tokens` column inside one is a measurement.
 */
const CALL_KINDS: Record<string, 'counting' | 'numeric'> = {
  count: 'counting',
  countif: 'counting',
  dcount: 'counting',
  dcountif: 'counting',
  isempty: 'counting',
  isnotempty: 'counting',
  isnotnull: 'counting',
  isnull: 'counting',
  avg: 'numeric',
  avgif: 'numeric',
  histogram: 'numeric',
  percentile: 'numeric',
  percentileif: 'numeric',
  percentiles_array: 'numeric',
  quantileexactweighted: 'numeric',
  quantileweighted: 'numeric',
  rate: 'numeric',
  stdev: 'numeric',
  stdevif: 'numeric',
  sum: 'numeric',
  sumif: 'numeric',
  variance: 'numeric',
  varianceif: 'numeric',
};
/** LLM usage columns (`inputTokens`, `usage.total_tokens`) are measurements, not credentials. */
const USAGE_MEASURE_RE =
  /^(?:usage[_.]?)?(?:(?:total_?)?(?:(?:input|output|prompt|completion|total|cached?|reasoning|(?:cache_?(?:read|write|hit|creation)|(?:un)?cached)(?:_?(?:input|output))?)|usage)_?tokens)$/i;
const TOKENS_SUFFIX_RE = /tokens$/i;

type CallKind = 'counting' | 'numeric' | null;

/** Matching is quadratic in a name's segments, so a longer name counts as sensitive. */
const MAX_NAME_LENGTH = 256;
/** Boundary pairs are enumerated below, so names with more segments are treated as sensitive. */
const MAX_NAME_SEGMENTS = 32;

function isAlnumCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

/**
 * Every column a reference to `name` can read, or null when the name is too long or segmented to
 * judge: each run of whole segments (`b`, `x.y` and `set_b` in `make_set_b` or `max_x.y`), because
 * the upstream names an unaliased `max(b)` as `max_b`. A join can also suffix a repeated column
 * with a number. A generated `count_b` or `dcount_b` holds no value of `b`, so it matches only
 * itself.
 */
function readableNames(name: string): string[] | null {
  const length = name.length;
  if (length > MAX_NAME_LENGTH) return null;
  const countPrefixed = /^d?count(?:if)?_/i.test(name);
  const starts: number[] = countPrefixed ? [0] : [];
  const ends: number[] = [];
  for (let i = 0; i < length; i += 1) {
    if (!countPrefixed && (i === 0 || !isAlnumCode(name.charCodeAt(i - 1)))) {
      starts.push(i);
    }
    if (i + 1 === length || !isAlnumCode(name.charCodeAt(i + 1))) {
      ends.push(i + 1);
    }
  }
  if (!countPrefixed && (starts.length > MAX_NAME_SEGMENTS || ends.length > MAX_NAME_SEGMENTS)) {
    return null;
  }
  const names: string[] = [];
  for (const start of starts) {
    for (const end of ends) {
      if (end <= start) continue;
      const run = name.slice(start, end);
      names.push(run);
      let strippedEnd = end;
      while (strippedEnd > start && isDigitCode(name.charCodeAt(strippedEnd - 1))) {
        strippedEnd -= 1;
      }
      if (strippedEnd > start) names.push(name.slice(start, strippedEnd));
    }
  }
  return names;
}

/**
 * A bracketed index that reads a fixed field literal or integer position, with the index of its
 * closing bracket. Any other bracketed expression is a computed key.
 */
function bracketIndex(
  expression: readonly ExpressionToken[],
  open: number
): { literal?: string; close: number } | null {
  let depth = 0;
  let close = -1;
  for (let i = open; i < expression.length; i += 1) {
    if (expression[i].text === '[') depth += 1;
    else if (expression[i].text === ']') {
      depth -= 1;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return null;
  const inner = expression.slice(open + 1, close);
  if (inner.some(token => token.dynamic === true)) return null;
  if (inner.length === 1 && inner[0].kind === 'name' && inner[0].literal === true) {
    return { literal: inner[0].text, close };
  }
  if (inner.length === 1 && inner[0].kind === 'other' && /^\d+$/.test(inner[0].text)) {
    return { close };
  }
  if (
    inner.length === 2 &&
    inner[0].kind === 'other' &&
    (inner[0].text === '-' || inner[0].text === '+') &&
    inner[1].kind === 'other' &&
    /^\d+$/.test(inner[1].text)
  ) {
    return { close };
  }
  // SQL producers mark every token non-dynamic. Numeric and slice positions are safe; any other
  // computed subscript is a Map key lookup that can select a sensitive field.
  if (
    inner.length > 0 &&
    inner.every(token => token.dynamic === false) &&
    isPositionExpression(inner)
  ) {
    return { close };
  }
  return null;
}

function isPositionExpression(inner: readonly ExpressionToken[]): boolean {
  let hasNumber = false;
  for (const token of inner) {
    if (token.kind === 'name') {
      if (token.literal === true || isSensitiveFieldKey(token.text)) return false;
      continue;
    }
    if (/^\d/.test(token.text)) {
      hasNumber = true;
      continue;
    }
    if ('+-*/%:'.includes(token.text) && token.text.length === 1) continue;
    return false;
  }
  return hasNumber;
}

/** The path `a.b`, `a['b']` or `a[0].b` that starts at `start`, and the index of its last token. */
function readPath(
  expression: readonly ExpressionToken[],
  start: number
): { parts: string[]; last: number; computed: boolean } {
  const parts = [expression[start].text];
  let last = start;
  while (true) {
    // A literal field token inside brackets is followed by their closing bracket.
    const cursor = expression[last + 1]?.text === ']' ? last + 2 : last + 1;
    const next = expression[cursor];
    if (next?.text === '.') {
      const field = expression[cursor + 1];
      if (field?.kind !== 'name') return { parts, last, computed: false };
      parts.push(field.text);
      last = cursor + 1;
      continue;
    }
    if (next?.text === '[') {
      if (expression[cursor].array === true) return { parts, last, computed: false };
      const index = bracketIndex(expression, cursor);
      if (index === null) return { parts, last, computed: true };
      if (index.literal !== undefined) parts.push(index.literal);
      last = index.close;
      continue;
    }
    return { parts, last, computed: false };
  }
}

/** The column names an expression's value can come from, or null when one is itself sensitive. */
function readNames(expression: readonly ExpressionToken[]): ReadonlySet<string> | null {
  const reads = new Set<string>();
  const calls: CallKind[] = [];
  let call: CallKind = null;
  let closedCall: CallKind = null;
  for (let i = 0; i < expression.length; i += 1) {
    const { kind, text } = expression[i];
    const previous = expression[i - 1];
    if (kind === 'other') {
      if (text === '(') {
        calls.push(call);
        // A nested call keeps its caller's kind; `quantileWeighted(0.5)(x, w)` keeps its own.
        if (previous?.kind === 'name') {
          const name = previous.text.toLowerCase();
          if (Object.hasOwn(CALL_KINDS, name)) call = CALL_KINDS[name];
        } else if (previous?.text === ')') call = closedCall ?? call;
      } else if (text === ')') {
        closedCall = call;
        call = calls.pop() ?? null;
      } else if (
        text === '[' &&
        expression[i].array !== true &&
        call !== 'counting' &&
        (previous?.kind === 'name' || previous?.text === ']' || previous?.text === ')') &&
        bracketIndex(expression, i) === null
      ) {
        return null;
      }
      continue;
    }
    if (call === 'counting') continue;
    if (text.toLowerCase() === 'column_ifexists' && expression[i + 1]?.text === '(') {
      let comma = -1;
      let depth = 0;
      for (let j = i + 1; j < expression.length; j += 1) {
        const token = expression[j];
        if (token.text === '(' || token.text === '[') depth += 1;
        else if (token.text === ')' || token.text === ']') {
          depth -= 1;
          if (depth === 0) {
            if (comma === -1) comma = j;
            break;
          }
        } else if (depth === 1 && token.text === ',') {
          comma = j;
          break;
        }
      }
      if (comma === -1) return null;
      const first = expression.slice(i + 2, comma);
      if (first.length !== 1 || first[0].kind !== 'name' || first[0].literal !== true) {
        return null;
      }
    }
    const { parts, last, computed } = readPath(expression, i);
    if (computed) return null;
    const next = expression[last + 1];
    // Resume right after the path; a call's `(` then still follows the name it calls.
    i = last;
    if (next?.kind === 'other' && next.text === '(') {
      const called = parts.pop();
      if (called?.toLowerCase() === 'pack_all') return null;
      if (parts.length === 0) continue;
    }
    // APL lexes `a-b` as one word, so test each side of the hyphen too.
    const pieces = parts.flatMap(part =>
      part.includes('-') ? [part, ...part.split('-')] : [part]
    );
    for (const piece of pieces) {
      if (!isSensitiveFieldKey(piece) || USAGE_MEASURE_RE.test(piece)) continue;
      if (call === 'numeric' && TOKENS_SUFFIX_RE.test(piece)) continue;
      return null;
    }
    for (const name of new Set([parts.join('.'), ...pieces])) {
      const readable = readableNames(name);
      if (readable === null) return null;
      for (const read of readable) reads.add(read);
    }
  }
  return reads;
}

/** The names, across every query level, whose value derives from a sensitive source column. */
export function sensitiveDerivedNames(columns: readonly DerivedColumn[]): ReadonlySet<string> {
  // A set visits the names added while it is iterated, so each derived name is followed once.
  const derived = new Set<string>();
  const readers = new Map<string, DerivedColumn[]>();
  for (const column of columns) {
    const reads = readNames(column.expression);
    if (reads === null) {
      for (const name of column.names) derived.add(name);
      continue;
    }
    for (const read of reads) {
      const known = readers.get(read);
      if (known === undefined) readers.set(read, [column]);
      else known.push(column);
    }
  }
  for (const name of derived) {
    // Reading `a` also reads a derived `a.b`. No key in `readers` is longer than the bound.
    const read = [name];
    let dot = name.indexOf('.');
    while (dot !== -1 && dot <= MAX_NAME_LENGTH) {
      read.push(name.slice(0, dot));
      dot = name.indexOf('.', dot + 1);
    }
    for (const key of read) {
      for (const column of readers.get(key) ?? []) {
        for (const reader of column.names) derived.add(reader);
      }
      readers.delete(key);
    }
  }
  return derived;
}

/** Whether an upstream output column must be redacted, by its own name or by what it derives from. */
export function isSensitiveOutputColumn(name: string, derived: ReadonlySet<string>): boolean {
  if (isSensitiveFieldKey(name)) return true;
  if (derived.size === 0) return false;
  const readable = readableNames(name);
  if (readable === null || readable.some(read => derived.has(read))) return true;
  return [...derived].some(source => source.startsWith(`${name}.`));
}
