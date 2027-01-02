/* eslint-disable max-lines -- the memoized sanitizer and its single-pass streaming visibility precheck share one removal contract. */
import { CharacterBoundedCache } from './character-bounded-cache';
import { sanitizeHtmlRemovals } from './markdown-html-removal-run';

export { htmlRemovalPassesForTests, htmlSanitizedForTests } from './markdown-html-removal-run';

export const REMOVED_HTML_TAGS = [
  'script',
  'style',
  'link',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'audio',
  'video',
  'source',
  'track',
  'form',
  'input',
  'button',
  'select',
  'option',
  'optgroup',
  'textarea',
  'label',
  'fieldset',
  'legend',
  'datalist',
  'output',
  'meter',
  'progress',
  'svg',
  'canvas',
  'base',
  'head',
  'meta',
  'title',
  'template',
  'noscript',
] as const;

const REMOVED_TAG_SET: ReadonlySet<string> = new Set(REMOVED_HTML_TAGS);

/** A tag name run, matching the `\b` the old `<(?:names)\b` alternation implied. */
const TAG_NAME_RUN_RE = /[a-zA-Z_][a-zA-Z0-9_]*/y;
/** The `\s*>` tail of an end tag. */
const END_TAG_TAIL_RE = /\s*>/y;
/** A container name run: the `[a-zA-Z][a-zA-Z0-9-]*` of an emptied element. */
export const CONTAINER_NAME_RUN_RE = /[a-zA-Z][a-zA-Z0-9-]*/y;
/** The whitespace run inside an emptied container's `<name …>…</name>` tail. */
const WHITESPACE_RUN_RE = /\s*/y;

// Callers ask about the same part value on every transcript rebuild and on every
// remount, and the answer is pure, so it is memoized. The key is the value, so
// the budget is a bound on the source text a warm cache pins.
const HTML_EMPTINESS_CACHE_CHARACTERS = 1_000_000;
const emptinessCache = new CharacterBoundedCache<boolean>(HTML_EMPTINESS_CACHE_CHARACTERS);

const LESS_THAN = 60;
const GREATER_THAN = 62;
const BANG = 33;
const HYPHEN = 45;
const SLASH = 47;
const UNDERSCORE = 95;

/** A code unit of `value` at `at`, or `-1` past the end. */
function codeAt(value: string, at: number): number {
  return value.codePointAt(at) ?? -1;
}

/** Every ECMAScript whitespace or line-terminator character. */
const HTML_WHITESPACE_CHARS = new Set([
  '\t',
  '\n',
  '\v',
  '\f',
  '\r',
  ' ',
  '\u00A0',
  '\u1680',
  '\u2000',
  '\u2001',
  '\u2002',
  '\u2003',
  '\u2004',
  '\u2005',
  '\u2006',
  '\u2007',
  '\u2008',
  '\u2009',
  '\u200A',
  '\u2028',
  '\u2029',
  '\u202F',
  '\u205F',
  '\u3000',
  '\uFEFF',
]);

function isHtmlWhitespaceChar(char: string): boolean {
  return HTML_WHITESPACE_CHARS.has(char);
}

/** True for every ECMAScript whitespace or line-terminator code unit. */
function isHtmlWhitespaceCode(code: number): boolean {
  return (
    code === 32 ||
    (code >= 9 && code <= 13) ||
    code === 160 ||
    code === 5760 ||
    (code >= 8192 && code <= 8202) ||
    code === 8232 ||
    code === 8233 ||
    code === 8239 ||
    code === 8287 ||
    code === 12288 ||
    code === 65279
  );
}

function asciiLowerCode(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function isAsciiLetterCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameCode(code: number): boolean {
  return isAsciiLetterCode(code) || (code >= 48 && code <= 57) || code === UNDERSCORE;
}

/** The end of the `[a-zA-Z_][a-zA-Z0-9_]*` tag-name run starting at `at`. */
function tagNameRunEnd(value: string, at: number): number {
  const length = value.length;
  if (at >= length) {
    return at;
  }
  const first = codeAt(value, at);
  if (!isAsciiLetterCode(first) && first !== UNDERSCORE) {
    return at;
  }
  let end = at + 1;
  while (end < length && isTagNameCode(codeAt(value, end))) {
    end += 1;
  }
  return end;
}

/** Whether the tag-name run is a removed tag, folded without the locale. */
function isRemovedTagName(value: string, start: number, end: number): boolean {
  const runLength = end - start;
  if (runLength === 0) {
    return false;
  }
  for (const candidate of REMOVED_HTML_TAGS) {
    if (candidate.length === runLength) {
      let index = 0;
      while (
        index < runLength &&
        asciiLowerCode(codeAt(value, start + index)) === codeAt(candidate, index)
      ) {
        index += 1;
      }
      if (index === runLength) {
        return true;
      }
    }
  }
  return false;
}

/** Negative precheck step outcomes; non-negative values are the next offset. */
const PRECHECK_VISIBLE = -1;
const PRECHECK_DEFER = -2;

/** The offset after a comment's `-->` at `start`, or `PRECHECK_DEFER`. */
function commentEnd(value: string, start: number): number {
  const length = value.length;
  let scan = start;
  while (scan + 2 < length) {
    if (
      codeAt(value, scan) === HYPHEN &&
      codeAt(value, scan + 1) === HYPHEN &&
      codeAt(value, scan + 2) === GREATER_THAN
    ) {
      return scan + 3;
    }
    scan += 1;
  }
  return PRECHECK_DEFER;
}

/**
 * The offset after a tag's `>`, `PRECHECK_VISIBLE` when the tag is unterminated,
 * or `PRECHECK_DEFER` when another `<` appears before the `>`.
 */
function tagEnd(value: string, from: number): number {
  const length = value.length;
  let scan = from;
  while (scan < length) {
    const code = codeAt(value, scan);
    if (code === GREATER_THAN) {
      return scan + 1;
    }
    if (code === LESS_THAN) {
      return PRECHECK_DEFER;
    }
    scan += 1;
  }
  return PRECHECK_VISIBLE;
}

function stepOutcome(after: number): boolean | undefined {
  return after === PRECHECK_DEFER ? undefined : false;
}

/** The next offset after a `<!...` construct, or a negative precheck outcome. */
function bangStep(value: string, at: number, length: number): number {
  if (at + 3 < length && codeAt(value, at + 2) === HYPHEN && codeAt(value, at + 3) === HYPHEN) {
    return commentEnd(value, at + 4);
  }
  if (
    (at + 2 < length && codeAt(value, at + 2) === LESS_THAN) ||
    (at + 3 < length && codeAt(value, at + 3) === LESS_THAN)
  ) {
    // A removed tag or comment at +2 or +3 can synthesize `<!--` later.
    return PRECHECK_DEFER;
  }
  return PRECHECK_VISIBLE;
}

/**
 * A single character-code pass that proves emptiness or visible content before
 * the full removal pipeline runs. `false` means a non-whitespace character is
 * guaranteed to survive; `true` means only whitespace with no tag or comment
 * was seen; `undefined` defers to the full pipeline for anything a later pass
 * could rewrite (removed tags/containers, internal `<`, comments, or any
 * complete tag, so tag-only values still memoize).
 */
function htmlEmptinessPrecheck(value: string): boolean | undefined {
  const length = value.length;
  let at = 0;
  let sawTagOrComment = false;
  while (at < length) {
    const code = codeAt(value, at);
    if (isHtmlWhitespaceCode(code)) {
      at += 1;
    } else if (code !== LESS_THAN) {
      return false;
    } else {
      const next = at + 1 < length ? codeAt(value, at + 1) : -1;
      if (next === BANG) {
        const after = bangStep(value, at, length);
        if (after < 0) {
          return stepOutcome(after);
        }
        sawTagOrComment = true;
        at = after;
      } else if (next === SLASH) {
        const nameStart = at + 2;
        const nameEnd = tagNameRunEnd(value, nameStart);
        if (nameEnd === nameStart) {
          // A removed tag or comment at +2 can synthesize a removed end tag.
          return nameStart < length && codeAt(value, nameStart) === LESS_THAN ? undefined : false;
        }
        sawTagOrComment = true;
        const after = tagEnd(value, nameEnd);
        if (after < 0) {
          return stepOutcome(after);
        }
        at = after;
      } else if (isAsciiLetterCode(next) || next === UNDERSCORE) {
        const nameEnd = tagNameRunEnd(value, at + 1);
        if (isRemovedTagName(value, at + 1, nameEnd)) {
          return undefined;
        }
        sawTagOrComment = true;
        const after = tagEnd(value, nameEnd);
        if (after < 0) {
          return stepOutcome(after);
        }
        at = after;
      } else if (next === LESS_THAN) {
        // A removed tag or comment right after this '<' can join its text to
        // form a removed tag or comment on a later pass.
        return undefined;
      } else {
        // A '<' that starts no tag, comment, or closer stays as visible text.
        return false;
      }
    }
  }
  return sawTagOrComment ? undefined : true;
}

/**
 * True when the removal pipeline removes every non-whitespace character and
 * converges within its pass bound. The answer follows `sanitizeHtmlRemovals`
 * rather than the HTML renderer exactly: a known divergence is
 * `<input>hello</input>`, which answers empty here because the container
 * removal takes `hello` with the element while the renderer draws it. A run
 * that exhausts the pass bound with deeper nesting answers `false`, so
 * renderer-visible content is never hidden.
 */
export function htmlSanitizesToEmpty(value: string): boolean {
  // Streaming publishes ask about every growing prefix. A leading visible code
  // point (all HTML whitespace and '<' are BMP) can never be removed by a later
  // pass, so reject it in O(1) before the full-value cache lookup hashes the
  // whole key on every new prefix.
  const first = value[0];
  if (first !== undefined && first !== '<' && !isHtmlWhitespaceChar(first)) {
    return false;
  }
  // A repeated part value is pure, so a warm memo hit of a whitespace-, '<'-,
  // or empty-leading value must stay cheaper than any scan; check it before the
  // streaming visibility precheck.
  const cached = emptinessCache.get(value);
  if (cached !== undefined) {
    return cached;
  }
  // Streaming publishes ask about every prefix. A leading visible character
  // cannot be removed by any later pass, so answer from one character-code
  // pass before the multi-pass removal pipeline.
  const precheck = htmlEmptinessPrecheck(value);
  if (precheck !== undefined) {
    return precheck;
  }
  const run = sanitizeHtmlRemovals(value);
  // A value that still changes on its last allowed pass is reported as visible,
  // as it always was: the loop never proved the removals reached a fixpoint.
  const sanitizesToEmpty = run.outcome === 'converged' && run.sanitized.trim() === '';
  emptinessCache.set(value, sanitizesToEmpty);
  return sanitizesToEmpty;
}

/**
 * Drop every removed tag name that starts at `at`, else `undefined`. The name
 * compare is case-insensitive, as the old alternation's `i` flag was. A tag
 * name is an ASCII token, not display text, and the case fold must not consult
 * the device locale: `INPUT` lowercases to `ınput` under `tr`, which would stop
 * a removed tag matching on that device. The same locale-independent fold is
 * what `markdown-html.tsx` and `markdown-html-tree.ts` use for HTML tag names,
 * and the case guard lists this file for that reason.
 */
export function removedTagNameAt(value: string, at: number): string | undefined {
  TAG_NAME_RUN_RE.lastIndex = at;
  const match = TAG_NAME_RUN_RE.exec(value);
  if (match === null) {
    return undefined;
  }
  const name = match[0].toLowerCase();
  return REMOVED_TAG_SET.has(name) ? name : undefined;
}

/** The end of an end tag's `\s*>` tail at `at`, or `-1` when there is none. */
export function endTagTailAt(value: string, at: number): number {
  END_TAG_TAIL_RE.lastIndex = at;
  return END_TAG_TAIL_RE.exec(value) === null ? -1 : END_TAG_TAIL_RE.lastIndex;
}

/**
 * One index per removed tag name: the ascending offsets of every end tag of
 * that name (`</name\s*>`). One forward scan over the value builds the whole
 * index, so a start tag looks its closer up instead of walking the tail.
 */
export function indexRemovedEndTags(value: string): Map<string, number[]> {
  const endTags = new Map<string, number[]>();
  let at = 0;
  while (at < value.length) {
    const slash = value.indexOf('</', at);
    if (slash === -1) {
      break;
    }
    const name = removedTagNameAt(value, slash + 2);
    if (name !== undefined && endTagTailAt(value, slash + 2 + name.length) !== -1) {
      const offsets = endTags.get(name);
      if (offsets === undefined) {
        endTags.set(name, [slash]);
      } else {
        offsets.push(slash);
      }
    }
    at = slash + 2;
  }
  return endTags;
}

/** The first offset in an ascending list that is at or after `from`, if any. */
export function endTagAtOrAfter(offsets: readonly number[], from: number): number | undefined {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((offsets[middle] ?? 0) < from) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low < offsets.length ? offsets[low] : undefined;
}

/**
 * The closer that follows one open tag: the whitespace run after its `>`, then
 * `</`, that closer's name run, and the `\s*>` tail after it. Every field
 * depends only on the open tag's `>`, never on the open tag's name.
 */
export type EmptyContainerCloser = {
  /** Where the closer's name run starts, just past its `</`. */
  readonly nameAt: number;
  /** The length of the closer's name run. */
  readonly runLength: number;
  /** The end of the `\s*>` tail after that whole run, or `-1` for none. */
  readonly tailEnd: number;
};

/**
 * The closer at or after `tailAt`, which is just past an open tag's `>`, or
 * `undefined` when no `</name …>` follows it. One call answers every candidate
 * start tag that ends at that `>`.
 */
export function emptyContainerCloserAt(
  value: string,
  tailAt: number
): EmptyContainerCloser | undefined {
  WHITESPACE_RUN_RE.lastIndex = tailAt;
  WHITESPACE_RUN_RE.exec(value);
  const closerAt = WHITESPACE_RUN_RE.lastIndex;
  if (!value.startsWith('</', closerAt)) {
    return undefined;
  }
  const nameAt = closerAt + 2;
  CONTAINER_NAME_RUN_RE.lastIndex = nameAt;
  const run = CONTAINER_NAME_RUN_RE.exec(value);
  if (run === null) {
    return undefined;
  }
  const runLength = run[0].length;
  return { nameAt, runLength, tailEnd: endTagTailAt(value, nameAt + runLength) };
}

/**
 * The end of a `</name\s*>` closer for the open tag whose name run starts at
 * `nameAt`, or `-1`. `closer` is the scan of the text after that open tag's `>`,
 * which no candidate can change.
 *
 * The pattern's name group backtracks, so a prefix of the run that ends at a
 * `\b` matches too. Such a prefix can only reach the closer's own name run when
 * it is that whole run: a shorter prefix stops inside the run, at a name
 * character `\s*>` cannot match, so the tail is only reachable there and the
 * cached `tailEnd` answers every prefix length.
 */
export function emptyContainerEnd(
  value: string,
  nameAt: number,
  closer: EmptyContainerCloser | undefined
): number {
  if (closer === undefined) {
    return -1;
  }
  CONTAINER_NAME_RUN_RE.lastIndex = nameAt;
  const openRun = CONTAINER_NAME_RUN_RE.exec(value);
  if (openRun === null) {
    return -1;
  }
  // The longest name the backreference can satisfy is the common prefix of the
  // run and the closer's text. The open run bounds it: past that run the open
  // tag's own `>` cannot equal a name character.
  const openRunLength = openRun[0].length;
  let prefix = 0;
  while (
    prefix < openRunLength &&
    value.codePointAt(nameAt + prefix) === value.codePointAt(closer.nameAt + prefix)
  ) {
    prefix += 1;
  }
  if (prefix < closer.runLength) {
    return -1;
  }
  const length = closer.runLength;
  const before = isWordCode(value.codePointAt(nameAt + length - 1));
  const after = isWordCode(value.codePointAt(nameAt + length));
  return before === after ? -1 : closer.tailEnd;
}

/** True for the ASCII characters a `\b` treats as word characters. */
function isWordCode(code: number | undefined): boolean {
  if (code === undefined) {
    return false;
  }
  return (
    code === 95 ||
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

/** For tests: drop the memoized answers so a suite starts cold. */
export function clearHtmlEmptinessCacheForTests(): void {
  emptinessCache.clear();
}
