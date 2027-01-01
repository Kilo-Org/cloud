/**
 * The regular expressions a caller searches page text with. JavaScript cannot
 * stop a running match, and both the pattern and the text can be hostile, so a
 * pattern is accepted only when its shape bounds the work of one match, and the
 * text of each match is cut to the length that bound allows.
 */

const MAX_PATTERN_LENGTH = 500;
/** One more unbounded repeat leaves too little text to test at {@link MAX_STEPS_PER_LINE}. */
const MAX_UNBOUNDED_REPEATS = 3;
/** Largest finite repeat count: a bigger one only makes the compiled program huge. */
const MAX_REPEAT = 1000;
/** Matcher steps one line may cost in the worst case, which is well under a second. */
const MAX_STEPS_PER_LINE = 500_000_000;
/** A pattern too expensive for a line this long is refused, because an ordinary snapshot line would be cut. */
const MIN_TESTED_LENGTH = 320;
/** The time one search may spend matching, checked between lines. */
const SEARCH_BUDGET_MS = 1000;

export const UNSAFE_PATTERN_PROBLEM =
  'could take too long to run. Remove nested repeats and backreferences, use at most three unbounded repeats, or search for plain text.';
const SEARCH_BUDGET_ERROR =
  'The search took too long and was stopped. Use a simpler regular expression, or search for plain text.';

export type SearchPattern =
  | { readonly ok: true; readonly test: (text: string) => boolean }
  | {
      readonly ok: false;
      /** True when the pattern is valid but its worst case is too expensive. */
      readonly unsafe: boolean;
    };

interface QuantifierRange {
  readonly max: number;
  readonly min: number;
}

interface PatternGroup {
  alternatives: number;
  /** Atoms one pass through the group matches at most, with every finite repeat written out. */
  size: number;
  /** Whether the group can match one text in more than one way. */
  variable: boolean;
}

const QUANTIFIER = /^(?:[*+?]|\{(?<min>\d+)(?<range>,(?<max>\d*))?\})\??/u;
const GROUP_START = /^\((?:\?(?:[:=!]|<[=!]|<[^>]*>|[a-z-]*:))?/u;
const ATOM = /^(?:\\u[\da-fA-F]{4}|\\x[\da-fA-F]{2}|\\c[a-zA-Z]|\\.|\[(?:[^\]\\]|\\.)*\]|.)/su;
/** Only a unicode pattern has `\p{…}` and `\u{…}`; elsewhere they are a letter and its repeat. */
const UNICODE_ATOM =
  /^(?:\\[pPu]\{[^}]*\}|\\u[\da-fA-F]{4}|\\x[\da-fA-F]{2}|\\c[a-zA-Z]|\\.|\[(?:[^\]\\]|\\.)*\]|.)/su;
const BACKREFERENCE = /^\\[1-9k]/u;

const quantifierRange = (quantifier: RegExpExecArray): QuantifierRange => {
  const [text] = quantifier;

  if (text.startsWith('*')) {
    return { max: Infinity, min: 0 };
  }

  if (text.startsWith('+')) {
    return { max: Infinity, min: 1 };
  }

  if (text.startsWith('?')) {
    return { max: 1, min: 0 };
  }

  const min = Number(quantifier.groups?.['min']);
  const max = quantifier.groups?.['max'];

  if (quantifier.groups?.['range'] === undefined) {
    return { max: min, min };
  }

  return { max: max === undefined || max === '' ? Infinity : Number(max), min };
};

/**
 * The longest text the pattern can be tested against inside the step bound, or
 * `undefined` when no length is safe. With no repeat around anything that can
 * itself match in two ways, the paths through one match are the ways to place
 * each unbounded repeat's end in the text, times the finite choices. Exact
 * repeats add no paths, but nested ones multiply the length of each.
 */
const testedLength = (source: string, unicode: boolean): number | undefined => {
  const atom = unicode ? UNICODE_ATOM : ATOM;
  const groups: PatternGroup[] = [{ alternatives: 1, size: 0, variable: false }];
  let choices = 1;
  let unbounded = 0;
  let rest = source;

  while (rest !== '') {
    const group = groups.at(-1);

    if (group === undefined || BACKREFERENCE.test(rest)) {
      return undefined;
    }

    if (rest.startsWith('(')) {
      groups.push({ alternatives: 1, size: 0, variable: false });
      rest = rest.slice(GROUP_START.exec(rest)?.[0].length ?? 1);
    } else if (rest.startsWith('|')) {
      group.alternatives += 1;
      group.variable = true;
      rest = rest.slice(1);
    } else {
      const closes = rest.startsWith(')');
      const parent = closes ? groups.at(-2) : group;

      if (parent === undefined) {
        return undefined;
      }

      if (closes) {
        choices *= group.alternatives;
        groups.pop();
      }

      rest = rest.slice(atom.exec(rest)?.[0].length ?? 1);

      const quantifier = QUANTIFIER.exec(rest);
      const repeat = quantifier === null ? { max: 1, min: 1 } : quantifierRange(quantifier);
      const variableAtom = closes && group.variable;
      const finiteRepeat = repeat.max === Infinity ? repeat.min : repeat.max;
      const size = (closes ? group.size : 1) * Math.max(1, finiteRepeat);

      if ((variableAtom && repeat.max > 1) || finiteRepeat > MAX_REPEAT) {
        return undefined;
      }

      parent.size += size;

      // Room for the longest pattern and one largest repeat, not for repeats of repeats.
      if (parent.size > MAX_REPEAT + MAX_PATTERN_LENGTH) {
        return undefined;
      }

      parent.variable ||= variableAtom || repeat.max !== repeat.min;

      if (repeat.max === Infinity) {
        unbounded += 1;
      } else {
        choices *= Math.max(1, repeat.max - repeat.min + 1);
      }

      rest = rest.slice(quantifier?.[0].length ?? 0);
    }
  }

  if (unbounded > MAX_UNBOUNDED_REPEATS) {
    return undefined;
  }

  choices *= groups[0]?.alternatives ?? 1;

  // The match start is one more free position, so `n` repeats place `n + 1` ordered positions in the text.
  const positions = unbounded + 1;
  let orderings = 1;

  for (let position = 2; position <= positions; position += 1) {
    orderings *= position;
  }

  const length = Math.floor(((orderings * MAX_STEPS_PER_LINE) / choices) ** (1 / positions));

  return Number.isFinite(length) && length >= MIN_TESTED_LENGTH ? length : undefined;
};

/**
 * Compiles one caller pattern. `test` throws once the whole search has spent
 * its time budget, so a page of expensive lines ends as a tool error.
 */
export const compileSearchPattern = (source: string, flags: string): SearchPattern => {
  let pattern: RegExp | undefined = undefined;

  try {
    // A stateful flag would make each test start where the previous line's match ended.
    pattern = new RegExp(source, flags.replaceAll(/[gy]/gu, ''));
  } catch {
    return { ok: false, unsafe: false };
  }

  // A `v` class nests other classes, which the shape check does not read.
  const maxLength =
    source.length > MAX_PATTERN_LENGTH || pattern.unicodeSets
      ? undefined
      : testedLength(source, pattern.unicode);

  if (maxLength === undefined) {
    return { ok: false, unsafe: true };
  }

  const compiled = pattern;
  let deadline: number | undefined = undefined;

  return {
    ok: true,
    test: text => {
      deadline ??= performance.now() + SEARCH_BUDGET_MS;

      if (performance.now() > deadline) {
        throw new Error(SEARCH_BUDGET_ERROR);
      }

      return compiled.test(text.slice(0, maxLength));
    },
  };
};

/**
 * Accepts a plain pattern or Playwright's `/pattern/flags` form. A plain text
 * search is case-insensitive; a regex keeps its own flags (upstream semantics).
 */
export const compileFindPattern = (query: string): SearchPattern => {
  const slashWrapped = /^\/(.*)\/([dgimsuvy]*)$/su.exec(query);

  return slashWrapped === null
    ? compileSearchPattern(query, 'u')
    : compileSearchPattern(slashWrapped[1] ?? '', slashWrapped[2] ?? '');
};

export const literalPattern = (query: string): SearchPattern => {
  const pattern = new RegExp(query.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`), 'iu');

  return { ok: true, test: text => pattern.test(text) };
};
