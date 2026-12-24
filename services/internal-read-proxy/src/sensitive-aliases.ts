import { isSensitiveFieldKey } from './upstream';

/** One token of a query expression: a column or function name, or anything else. */
export type ExpressionToken = { kind: 'name' | 'other'; text: string };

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
  /(?:input|output|prompt|completion|total|cached?|reasoning|usage)[a-z_.]*tokens$/i;
const TOKENS_SUFFIX_RE = /tokens$/i;

type CallKind = 'counting' | 'numeric' | null;

function carriesSensitiveValue(
  expression: readonly ExpressionToken[],
  derived: ReadonlySet<string>
): boolean {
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
      }
      continue;
    }
    if (call === 'counting') continue;
    const next = expression[i + 1];
    if (next?.kind === 'other' && next.text === '(') {
      // `pack_all()` copies every column of the row, derived ones included.
      if (text.toLowerCase() === 'pack_all' && derived.size > 0) return true;
      continue;
    }
    // APL lexes `a-b` as one word, so test each side of the hyphen too.
    for (const name of text.includes('-') ? [text, ...text.split('-')] : [text]) {
      if (name === '') continue;
      if (derived.has(name)) return true;
      if (!isSensitiveFieldKey(name) || USAGE_MEASURE_RE.test(name)) continue;
      if (call === 'numeric' && TOKENS_SUFFIX_RE.test(name)) continue;
      return true;
    }
  }
  return false;
}

/** The names, across every query level, whose value derives from a sensitive source column. */
export function sensitiveDerivedNames(columns: readonly DerivedColumn[]): ReadonlySet<string> {
  const derived = new Set<string>();
  let pending = columns;
  while (true) {
    const rest = pending.filter(({ names, expression }) => {
      if (!carriesSensitiveValue(expression, derived)) return true;
      for (const name of names) derived.add(name);
      return false;
    });
    if (rest.length === pending.length) return derived;
    pending = rest;
  }
}

/** Whether an upstream output column must be redacted, by its own name or by what it derives from. */
export function isSensitiveOutputColumn(name: string, derived: ReadonlySet<string>): boolean {
  if (isSensitiveFieldKey(name)) return true;
  if (derived.size === 0) return false;
  // A join can suffix a repeated column with a number (`c` and `c1`).
  if (derived.has(name) || derived.has(name.replace(/\d+$/, ''))) return true;
  if (/^d?count(?:if)?_/i.test(name)) return false;
  // The upstream names an unaliased expression after its source: `lower(c)` or `max_c`.
  return name.split(/[^A-Za-z0-9_]+/).some(part => {
    if (part === '') return false;
    const argument = part.slice(part.indexOf('_') + 1);
    return derived.has(part) || (argument !== '' && derived.has(argument));
  });
}
