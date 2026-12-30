/* oxlint-disable max-lines -- cohesive HTML segmentation, sanitization, and image/link wiring share one renderer */
import { memo, useCallback, useMemo, useState } from 'react';
import { marked, type Token } from 'marked';
import {
  type AccessibilityActionEvent,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  Platform,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import RenderHTML, {
  type CustomBlockRenderer,
  type CustomMixedRenderer,
  type CustomTagRendererRecord,
  defaultHTMLElementModels,
  type DomVisitorCallbacks,
  HTMLContentModel,
  type RenderersProps,
  type TNode,
} from '@native-html/render';

import { withRtlWritingDirection } from '@/lib/rtl-text';

import {
  type MarkdownLinkLongPressHandler,
  type MarkdownLinkPressHandler,
} from './markdown-handlers';
import { HtmlDetails } from './markdown-html-details';
import { resolveHtmlImageAspectRatio } from './markdown-html-image';
import { REMOVED_HTML_TAGS } from './markdown-html-sanitization';
import { MarkdownImage } from './markdown-image';
import { classifyMarkdownImageUri } from './markdown-image-src';
import { confirmAndOpenMarkdownLink } from './markdown-link-confirm';
import { getLinkAccessibilityActions, resolveLinkAccessibilityLabel } from './markdown-link';
import {
  getMarkdownHeadingStyles,
  getMarkdownHtmlTagStyles,
  type MarkdownPalette,
} from './markdown-palette';
import { lexMarkdown } from './markdown-parse-cache';

const REMOVED_HTML_TAG_SET = new Set<string>(REMOVED_HTML_TAGS);

// Ignore only void tags here: the engine drops an ignored tag's whole subtree.
// The visitor below handles containers — clearing the contents of removed ones,
// hoisting the children of `picture` so its fallback `<img>` still renders, and
// reading an unknown tag as a `span`, as a browser does: the engine renders a
// tag it has no model for as nothing, dropping its text.
const IGNORED_HTML_TAGS = ['link', 'frame', 'embed', 'source', 'track', 'input', 'base', 'meta'];
const HTML_DOM_VISITORS: DomVisitorCallbacks = {
  onElement(element) {
    if (REMOVED_HTML_TAG_SET.has(element.name)) {
      element.children.splice(0);
    } else if (element.name === 'picture' && element.parent !== null) {
      // Dropping the `<picture>` wrapper must not drop its fallback `<img>`:
      // replace the wrapper with its children (`<source>` candidates never
      // reach the tree; removed children are already cleared above).
      const index = element.parent.children.indexOf(element);
      if (index !== -1) {
        element.parent.children.splice(index, 1, ...element.children);
      }
    } else if (!Object.hasOwn(defaultHTMLElementModels, element.name)) {
      element.name = 'span';
    }
  },
};

export type MarkdownHtmlSegment = {
  type: 'html' | 'markdown';
  raw: string;
};

// How a segment connects to the previous publish: `continuity` is inherited
// only when the segment's raw is produced by appending to the previous
// segment's raw, and `sourceOffset` is where the segment's token span starts in
// the segmented source. Kept out of the segment object so the public shape
// stays unchanged.
type MarkdownSegmentInfo = {
  continuity: object;
  sourceOffset: number | undefined;
};

const segmentInfo = new WeakMap<MarkdownHtmlSegment, MarkdownSegmentInfo>();

export function markdownSegmentContinuity(segment: MarkdownHtmlSegment): object | undefined {
  return segmentInfo.get(segment)?.continuity;
}

function freshContinuity() {
  return {};
}

/**
 * The reusable head of a previous `splitMarkdownHtmlIncremental` call: `value`
 * is the exact string it segmented, `headSegments` the segments of the stable
 * tokens before the tail boundary, and `tailStart` the source offset where the
 * tail begins. A longer value that extends `value` re-lexes only from
 * `tailStart`, which keeps the last block run and any list or blockquote that
 * can still absorb it out of the frozen head. `hasDefinition` records that the
 * value contains a top-level link reference definition, whose duplicate-raw
 * handling stops marked's tokens from tiling the source; such a value disables
 * head reuse entirely. `hasCarriageReturn` and `hasLessThan` record whether the
 * value contains `\r` and `<`; snapshots built without them fall back to
 * scanning the whole value.
 */
export type MarkdownHtmlSnapshot = {
  value: string;
  tailStart: number;
  headSegments: readonly MarkdownHtmlSegment[];
  hasDefinition: boolean;
  hasCarriageReturn?: boolean;
  hasLessThan?: boolean;
};

// The output segments a snapshot renders, kept out of the snapshot shape so
// the next publish can match a rebuilt tail segment to its previous source span
// without rescanning either raw string.
const snapshotOutputs = new WeakMap<MarkdownHtmlSnapshot, readonly MarkdownHtmlSegment[]>();

function pushSegment(segments: MarkdownHtmlSegment[], segment: MarkdownHtmlSegment) {
  if (segment.raw.length === 0) {
    return;
  }
  const previous = segments.at(-1);
  if (previous?.type === segment.type) {
    previous.raw += segment.raw;
  } else {
    segments.push(segment);
  }
}

// The incremental path shares the snapshot's `headSegments` array with the
// caller, so it must never mutate the last element in place: replace it.
// `inheritContinuity` is true only when the merge extends a frozen head
// segment: a tail token merged into an output head can be rewritten on the
// next publish, so it must not claim the frozen head's continuity.
function pushSegmentCopyOnWrite(
  segments: MarkdownHtmlSegment[],
  segment: MarkdownHtmlSegment,
  inheritContinuity: boolean
) {
  if (segment.raw.length === 0) {
    return;
  }
  const previous = segments.at(-1);
  if (previous?.type === segment.type) {
    const previousInfo = segmentInfo.get(previous);
    const merged = { ...previous, raw: previous.raw + segment.raw };
    segmentInfo.set(merged, {
      continuity:
        inheritContinuity && previousInfo !== undefined
          ? previousInfo.continuity
          : freshContinuity(),
      sourceOffset: previousInfo?.sourceOffset,
    });
    segments[segments.length - 1] = merged;
  } else {
    if (segmentInfo.get(segment) === undefined) {
      segmentInfo.set(segment, { continuity: freshContinuity(), sourceOffset: undefined });
    }
    segments.push(segment);
  }
}

function wholeMarkdownSegment(value: string): MarkdownHtmlSegment {
  const segment: MarkdownHtmlSegment = { type: 'markdown', raw: value };
  segmentInfo.set(segment, { continuity: freshContinuity(), sourceOffset: 0 });
  return segment;
}

function hasDirectHtml(token: Token): boolean {
  if (token.type !== 'paragraph' && token.type !== 'heading') {
    return false;
  }
  return (token.tokens ?? []).some(inlineToken => inlineToken.type === 'html');
}

// The Markdown renderer does not style inline HTML tokens: a link, heading, or
// emphasis tag nested inside a list item or blockquote loses the styling its
// Markdown equivalent keeps.
// Those tags are the ones the HTML engine styles; containers holding only
// unstyled tags (div, span, …) stay on the Markdown path by design.
const STYLED_HTML_TAGS = new Set([
  'a',
  'b',
  'strong',
  'em',
  'i',
  'u',
  's',
  'del',
  'ins',
  'mark',
  'small',
  'sub',
  'sup',
  'code',
  'kbd',
  'samp',
  'var',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'br',
  'hr',
]);

// Containers whose nested HTML the Markdown renderer cannot style. Code and
// table descendants are excluded from routing so fenced code and tables stay on
// the Markdown renderer's native blocks.
const NESTED_HTML_CONTAINERS = new Set(['list', 'blockquote']);

function tokenChildren(token: Token): Token[] {
  const container = token as { tokens?: Token[]; items?: Token[] };
  return [...(container.tokens ?? []), ...(container.items ?? [])];
}

function htmlRawHasStyledTag(raw: string): boolean {
  for (const match of raw.matchAll(/<\s*\/?\s*([a-zA-Z][a-zA-Z0-9-]*)/g)) {
    const tagName = match[1];
    if (tagName !== undefined && STYLED_HTML_TAGS.has(tagName.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function containsStyledHtml(token: Token): boolean {
  if (token.type === 'html') {
    return htmlRawHasStyledTag(token.raw);
  }
  return tokenChildren(token).some(child => containsStyledHtml(child));
}

function containsRichBlock(token: Token): boolean {
  if (token.type === 'code' || token.type === 'table') {
    return true;
  }
  return tokenChildren(token).some(child => containsRichBlock(child));
}

function routesNestedHtml(token: Token): boolean {
  return (
    NESTED_HTML_CONTAINERS.has(token.type) && containsStyledHtml(token) && !containsRichBlock(token)
  );
}

function tokenSegment(token: Token, inDetails: boolean): MarkdownHtmlSegment {
  if (token.type === 'html') {
    return { type: 'html', raw: token.raw };
  }
  if (inDetails || hasDirectHtml(token) || routesNestedHtml(token)) {
    return {
      type: 'html',
      raw: marked.parse(token.raw, { async: false, gfm: true }),
    };
  }
  return { type: 'markdown', raw: token.raw };
}

const DETAILS_TAG = /<(\/?)details\b[^>]*>/gi;

function detailsDepthChange(token: Token): number {
  const html =
    token.type === 'paragraph' ? (token.tokens ?? []).filter(inline => inline.type === 'html') : [];
  let change = 0;
  for (const part of token.type === 'html' ? [token] : html) {
    for (const match of part.raw.matchAll(DETAILS_TAG)) {
      change += match[1] === '/' ? -1 : 1;
    }
  }
  return change;
}

/**
 * For each token, the index of the token that opened the `<details>` element
 * it belongs to, or -1 outside one. GitHub-style details put a blank line
 * around a markdown body, so the element spans several block tokens; they all
 * render as one HTML segment so the body collapses with its summary.
 */
function detailsGroupStarts(tokens: readonly Token[]): number[] {
  const starts: number[] = [];
  let depth = 0;
  let opener = -1;
  for (const [index, token] of tokens.entries()) {
    const change = detailsDepthChange(token);
    if (depth === 0 && change > 0) {
      opener = index;
    }
    starts.push(depth > 0 || change > 0 ? opener : -1);
    depth = Math.max(0, depth + change);
  }
  return starts;
}

export function splitMarkdownHtml(value: string): MarkdownHtmlSegment[] {
  const tokens = lexMarkdown(value);
  const groupStarts = detailsGroupStarts(tokens);
  const segments: MarkdownHtmlSegment[] = [];
  for (const [index, token] of tokens.entries()) {
    pushSegment(segments, tokenSegment(token, (groupStarts[index] ?? -1) !== -1));
  }
  return segments.some(segment => segment.type === 'html')
    ? segments
    : [{ type: 'markdown', raw: value }];
}

// A top-level link reference definition makes marked drop a duplicate
// definition's raw text, so its block tokens no longer tile the source and a
// raw-length offset is no longer a source offset. A definition in the re-lexed
// region therefore disables head reuse; the value still renders through the
// whole-value path.
function hasDefinitionToken(tokens: readonly Token[]): boolean {
  return tokens.some(token => token.type === 'def');
}

/** A head plus the tail that the next incremental parse re-lexes. */
type MarkdownHtmlAppend = {
  segments: MarkdownHtmlSegment[];
  tailStart: number;
  headSegments: readonly MarkdownHtmlSegment[];
};

/** A segmentation of a value together with the snapshot the next call reuses. */
export type MarkdownHtmlSplit = {
  segments: MarkdownHtmlSegment[];
  snapshot: MarkdownHtmlSnapshot;
};

/**
 * The source text the splitter should segment, plus how it connects to the
 * previous publish. Without `snapshot` or `previous` the whole `value` is
 * segmented. With `snapshot` the value is the same source shape as that
 * snapshot's value. With `previous` the publish must say how the new source
 * connects: `appended` extends the previous raw value by that region and only
 * it is folded through `previous.convert`, or `wholeConverted` replaces the
 * previous converted source with a conversion of the whole raw value while
 * the previous snapshot still verifies the head. A publish that sets
 * `previous` without either field would silently drop its `value`, so the
 * union forbids it.
 *
 * The intersection keeps the discriminant open for call sites that build the
 * object in one expression; the function narrows with `previous !== undefined`.
 */
export type MarkdownHtmlIncrementalInput =
  | { value: string; previous?: undefined; snapshot?: MarkdownHtmlSnapshot }
  | ({
      value: string;
      previous: MarkdownHtmlIncrementalConverted;
      snapshot?: undefined;
    } & (
      | { appended: string; wholeConverted?: undefined }
      | { appended?: undefined; wholeConverted: string }
    ));

/**
 * Where a publish's conversion stops being final for the next publish, and that
 * region's conversion: `converted` is the conversion of `rawValue.slice(start)`,
 * and `start` is 0 when nothing is final.
 */
export type MarkdownHtmlConversionTail = { start: number; converted: string };

/**
 * What the previous publish turned into segments, kept so the next publish can
 * reuse it: `tail` is that publish's snapshot, `conversion` the tail its own
 * publish carried, and `convert` folds raw source into the markdown the
 * splitter segments, joining the previous converted source it is given:
 * `(suffix, previous) => previous + converted(suffix)`. A publish that extends
 * the previous raw value passes the appended region, so `convert` returns the
 * previous converted source joined with the appended region's conversion; a
 * publish the gate declines passes the whole converted value and `convert`
 * returns it alone.
 */
export type MarkdownHtmlIncrementalConverted = {
  tail: MarkdownHtmlSnapshot;
  /** The raw source the previous publish saw, for the extends-previous guard. */
  rawValue?: string;
  /**
   * Where the previous publish's conversion stops being final, with that
   * region's conversion: the next publish proves its composition against it
   * instead of converting the region a second time.
   */
  conversion?: MarkdownHtmlConversionTail;
  convert: (suffix: string, previous: string) => string;
};

// Block types that absorb a following block across a blank line: a list takes
// the next item and a blockquote keeps a quoted paragraph, so one of these must
// stay in the tail while only a blank line separates it from text the next
// publish can still change.
const ABSORBING_BLOCK_TYPES = new Set(['list', 'blockquote']);

// A `space` token permanently ends the block before it only when it holds
// nothing but spaces and newlines. Marked's paragraph tokenizer treats a line
// of spaces as blank but lets a line containing a tab continue the paragraph, so
// a `space` token with a tab is provisional: `x\n\t\n` lexes as a paragraph plus
// a space token, while `x\n\t\n- a` pulls the tab line back into the paragraph.
// A boundary drawn after a provisional separator would freeze a paragraph the
// next append can still extend.
const STABLE_SEPARATOR = /^ *\n+$/;
function isStableSeparator(token: Token | undefined): boolean {
  return token?.type === 'space' && STABLE_SEPARATOR.test(token.raw);
}

/**
 * The index of the first token a later append can still change; every earlier
 * token is a stable head. Three rules keep the boundary safe:
 *
 * - The last block run — the tokens after the final stable separator — is never
 *   frozen. Marked's block tokenizer decides inside a run whether a line
 *   interrupts a paragraph or continues it, and that decision flips when a
 *   later line arrives: `1. a\n\n2` lexes as a list plus a paragraph, but
 *   appending `.` turns the paragraph into the list's second item, so the list
 *   token's raw grows retroactively.
 * - A list or blockquote that only a stable separator separates from that run
 *   is not frozen either, for the same reason: it absorbs the run once the run's
 *   text becomes a list item or a quoted paragraph.
 * - An absorbing block pulled into the tail brings its whole run with it: a
 *   block earlier in that run (a paragraph a list item merges into) can absorb
 *   the block too, so the boundary walks back to the run's first token and then
 *   repeats the previous rule.
 * - A provisional separator carries its run back with it: the scan walks past it
 *   to the last separator the next append cannot eat.
 *
 * The last non-space token always stays in the tail so the next publish has a
 * non-empty suffix to re-lex; a head that ends at `value.length` would disable
 * reuse. A `<details>` element never straddles the boundary: the tail starts at
 * its opener, because a token's grouping depends on the tags before it. The
 * returned boundary is always 0 or directly preceded by a stable separator.
 */
function tailBoundaryIndex(tokens: readonly Token[], groupStarts: readonly number[]): number {
  let lastNonSpace = -1;
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    if (tokens[index]?.type !== 'space') {
      lastNonSpace = index;
      break;
    }
  }
  if (lastNonSpace === -1) {
    return 0;
  }
  let start = 0;
  for (let index = lastNonSpace - 1; index >= 0; index -= 1) {
    if (isStableSeparator(tokens[index])) {
      start = index + 1;
      break;
    }
  }
  // The boundary must never land inside a block run. Pulling an absorbing list
  // or blockquote into the tail is not enough on its own: the run that holds it
  // can start earlier, and a block earlier in that run (a paragraph a list item
  // merges into, as in `<b>x</b>\n2. b \n-`) can absorb the absorbing block and
  // everything after it. Walk back to the run's first token every time the
  // boundary moves, then repeat the absorbing-block and details checks, because
  // that run can itself begin with an absorbing block behind a stable separator
  // or sit inside a details element. The result is always 0 or a boundary
  // directly preceded by a stable separator.
  let backedUp = true;
  while (backedUp) {
    while (start > 0 && !isStableSeparator(tokens[start - 1])) {
      start -= 1;
    }
    const groupStart = groupStarts[start] ?? -1;
    const absorbed =
      start >= 2 &&
      isStableSeparator(tokens[start - 1]) &&
      ABSORBING_BLOCK_TYPES.has(tokens[start - 2]?.type ?? '');
    backedUp = absorbed || (groupStart !== -1 && groupStart < start);
    if (absorbed) {
      start -= 2;
    } else if (backedUp) {
      start = groupStart;
    }
  }
  return Math.min(start, lastNonSpace);
}

/**
 * Append a token list to a head, splitting at `tailBoundaryIndex`: every earlier
 * token becomes part of the head (shared with the caller's snapshot, so every
 * push is copy-on-write), the boundary token and everything after it stay in the
 * returned tail for the next publish to re-lex. `segments` starts as a copy of
 * the head and shares its element objects, which is safe only because nothing is
 * mutated in place. The head array is copied only when a token joins the head,
 * so a publish that keeps every new token in the tail reuses it unchanged.
 */
function appendTokens(
  tokens: readonly Token[],
  previousHeadSegments: readonly MarkdownHtmlSegment[],
  tailStart: number
): MarkdownHtmlAppend {
  const segments = [...previousHeadSegments];
  let headSegments: MarkdownHtmlSegment[] | undefined = undefined;
  const tailSegments: MarkdownHtmlSegment[] = [];
  let nextTailStart = tailStart;
  let sourceOffset = tailStart;
  const groupStarts = detailsGroupStarts(tokens);
  const boundary = tailBoundaryIndex(tokens, groupStarts);
  for (const [index, token] of tokens.entries()) {
    const segment = tokenSegment(token, (groupStarts[index] ?? -1) !== -1);
    segmentInfo.set(segment, { continuity: freshContinuity(), sourceOffset });
    sourceOffset += token.raw.length;
    if (index < boundary) {
      const ownedHead = headSegments ?? (headSegments = [...previousHeadSegments]);
      pushSegmentCopyOnWrite(ownedHead, segment, true);
      pushSegmentCopyOnWrite(segments, segment, true);
      nextTailStart += token.raw.length;
    } else {
      pushSegmentCopyOnWrite(tailSegments, segment, true);
    }
  }
  for (const segment of tailSegments) {
    pushSegmentCopyOnWrite(segments, segment, false);
  }
  return {
    segments,
    tailStart: nextTailStart,
    headSegments: headSegments ?? previousHeadSegments,
  };
}

/**
 * Streaming-aware `splitMarkdownHtml`: when the input keeps the previous
 * snapshot's head it re-lexes only the text from that snapshot's tail boundary
 * — the last block run and any list or blockquote that can still absorb it (see
 * `tailBoundaryIndex`) — and reuses the head segments unchanged, so a message
 * that grows one publish at a time stays proportional to the last block instead
 * of the whole value. The result is identical to `splitMarkdownHtml(value)` for
 * every value that keeps the head.
 *
 * The three input shapes make the same reuse available to a source that is
 * produced, not stored, as HTML: the converted markdown of an HTML message is
 * rebuilt on every publish, so a publish whose value extends the previous
 * publish's converted source passes that source back through `previous` and
 * only its appended region is converted again before this function sees a
 * whole string that extends `previous.tail.value`.
 */
export function splitMarkdownHtmlIncremental(
  input: MarkdownHtmlIncrementalInput
): MarkdownHtmlSplit {
  // The three forms reuse the same body over one string. A plain value and a
  // snapshot value segment as stored; the previous form folds only the
  // appended region through the previous publish's conversion and joins the
  // result after that publish's source, so the body sees one string whose
  // head is still the previous publish's exact value.
  const previous = input.previous;
  if (previous !== undefined) {
    // The closure joins the previous converted source itself; joining here a
    // second time would duplicate that source in every reuse. A gated publish
    // passes only the appended region and the closure returns the previous
    // converted source joined with the appended region's conversion; a
    // declined publish passes the whole converted value, which replaces the
    // previous source entirely.
    if (input.wholeConverted !== undefined) {
      return splitFromSnapshot(input.wholeConverted, previous.tail);
    }
    const effective = previous.convert(input.appended, previous.tail.value);
    // The closure contract appends the converted region after `previous.tail.value`,
    // so the previous value is a verified prefix and only the text after it
    // needs to be checked for `<` and `\r`.
    return splitFromSnapshot(effective, previous.tail, previous.tail.value.length);
  }
  return splitFromSnapshot(input.value, input.snapshot);
}

/** Whether the suffix starting at `from` contains `search` without reading the prefix. */
function containsFrom(value: string, search: '<' | '\r', from: number): boolean {
  return value.includes(search, from);
}

type FrozenHeadMatch = { kind: 'none' } | { kind: 'full' } | { kind: 'head'; previousHead: string };

/**
 * Whether `value` keeps `previous`'s frozen head. `full` means the whole
 * previous value is a prefix; `head` means only the frozen head matches after
 * the tail was rewritten in place. The rewritten-tail path compares the head
 * with one bounded native `startsWith` instead of walking it code point by code
 * point, so a publish stays linear in the head rather than quadratic.
 */
function matchFrozenHead(value: string, previous: MarkdownHtmlSnapshot): FrozenHeadMatch {
  if (value.startsWith(previous.value)) {
    return { kind: 'full' };
  }
  if (value.length <= previous.tailStart || previous.tailStart === previous.value.length) {
    return { kind: 'none' };
  }
  const previousHead = previous.value.slice(0, previous.tailStart);
  if (!value.startsWith(previousHead)) {
    return { kind: 'none' };
  }
  return { kind: 'head', previousHead };
}

/**
 * Whether the head matched by `previousHead` holds `search`. The previous
 * whole-value flag is enough in both decisive cases: a previous value without
 * `search` cannot hold one in its head, and one whose tail also lacks it must
 * hold one in its head. Only a previous tail that holds `search` scans the
 * head.
 */
function headHasSearch(
  previous: MarkdownHtmlSnapshot,
  previousHead: string,
  search: '<' | '\r'
): boolean {
  const previousFlag = search === '<' ? previous.hasLessThan : previous.hasCarriageReturn;
  if (previousFlag === false) {
    return false;
  }
  if (previousFlag === true && !containsFrom(previous.value, search, previous.tailStart)) {
    return true;
  }
  return previousHead.includes(search);
}

/**
 * The snapshot-path body of `splitMarkdownHtmlIncremental`, over one string.
 * `extendedFrom` is set when the caller built `value` by appending to
 * `previous.value`: the previous value is then a verified prefix, so no head
 * comparison or head scan runs.
 */
function splitFromSnapshot(
  value: string,
  previous?: MarkdownHtmlSnapshot,
  extendedFrom?: number
): MarkdownHtmlSplit {
  let hasLessThan = false;
  let hasCarriageReturn = false;
  let headMatches = false;
  let sourceExtendsPrevious = false;

  if (extendedFrom !== undefined && previous !== undefined) {
    hasCarriageReturn =
      previous.hasCarriageReturn === undefined
        ? value.includes('\r')
        : previous.hasCarriageReturn || containsFrom(value, '\r', extendedFrom);
    hasLessThan =
      previous.hasLessThan === undefined
        ? value.includes('<')
        : previous.hasLessThan || containsFrom(value, '<', extendedFrom);
    headMatches = true;
    sourceExtendsPrevious = true;
  } else if (previous === undefined) {
    hasCarriageReturn = value.includes('\r');
    hasLessThan = value.includes('<');
  } else {
    const match = matchFrozenHead(value, previous);
    if (match.kind === 'none') {
      hasCarriageReturn = value.includes('\r');
      hasLessThan = value.includes('<');
    } else if (match.kind === 'full') {
      hasCarriageReturn =
        previous.hasCarriageReturn === undefined
          ? value.includes('\r')
          : previous.hasCarriageReturn || containsFrom(value, '\r', previous.value.length);
      hasLessThan =
        previous.hasLessThan === undefined
          ? value.includes('<')
          : previous.hasLessThan || containsFrom(value, '<', previous.value.length);
      headMatches = true;
      sourceExtendsPrevious = true;
    } else {
      const from = previous.tailStart;
      hasCarriageReturn =
        containsFrom(value, '\r', from) || headHasSearch(previous, match.previousHead, '\r');
      hasLessThan =
        containsFrom(value, '<', from) || headHasSearch(previous, match.previousHead, '<');
      headMatches = true;
    }
  }

  // Fast path: `hasDirectHtml` and `routesNestedHtml` both need a `<` in the
  // raw token text, so a `<`-free value can never produce an html segment and
  // needs no lex at all. The snapshot keeps `tailStart === value.length`, which
  // the reuse guard rejects, so the first publish that adds HTML re-lexes the
  // whole value once to establish a token boundary; later publishes reuse it.
  if (!hasLessThan) {
    const segment = wholeMarkdownSegment(value);
    const output = [segment] as const;
    continueFromPreviousOutput(output, previous, sourceExtendsPrevious);
    const snapshot: MarkdownHtmlSnapshot = {
      value,
      tailStart: value.length,
      headSegments: output,
      hasDefinition: false,
      hasCarriageReturn,
      hasLessThan: false,
    };
    snapshotOutputs.set(snapshot, output);
    return { segments: [...output], snapshot };
  }

  // Reuse the head only when the previous value ended at a real token boundary.
  // The `<`-free fast path keeps the whole value as an unstripped head
  // (`tailStart === value.length`), so if the appended text turns out to
  // continue that last block with inline HTML (an inline tag after text, a list
  // item, an unterminated fence) the head would not match what a whole-value
  // lex produces; lex the whole value once to re-establish the boundary, then
  // every later publish reuses the snapshot again. A value with a carriage
  // return never reuses a head either: marked normalizes `\r\n` out of token
  // raws, so a raw-length offset is not a source offset (see the snapshot
  // below).
  //
  // Only the head has to match, not the whole previous value: the head's tokens
  // do not depend on the text after the tail boundary, so a tail rewritten in
  // place (HTML converted to markdown re-closes an open `<b>` at the new end,
  // turning `**wor**` into `**word**`) still reuses the head.
  if (
    previous !== undefined &&
    headMatches &&
    value.length > previous.tailStart &&
    previous.tailStart !== previous.value.length &&
    !previous.hasDefinition &&
    !hasCarriageReturn
  ) {
    const suffix = value.slice(previous.tailStart);
    const tokens = lexMarkdown(suffix);
    // A definition in the appended suffix can duplicate one already in the
    // head: the suffix lex emits it, the whole-value lex drops it, so the two
    // no longer agree. Fall through and re-lex the whole value in that case.
    if (!hasDefinitionToken(tokens)) {
      const appended = appendTokens(tokens, previous.headSegments, previous.tailStart);
      if (tokens.length === 0 && suffix.length > 0) {
        // The lexer dropped a whitespace-only suffix; keep it on the markdown
        // path and re-lex it together with the next append.
        const suffixSegment: MarkdownHtmlSegment = { type: 'markdown', raw: suffix };
        segmentInfo.set(suffixSegment, {
          continuity: freshContinuity(),
          sourceOffset: previous.tailStart,
        });
        pushSegmentCopyOnWrite(appended.segments, suffixSegment, false);
      }
      const headHasHtml = appended.headSegments.some(segment => segment.type === 'html');
      const hasHtml = headHasHtml || appended.segments.some(segment => segment.type === 'html');
      const output = hasHtml ? appended.segments : [wholeMarkdownSegment(value)];
      continueFromPreviousOutput(output, previous, sourceExtendsPrevious);
      const snapshot: MarkdownHtmlSnapshot = {
        value,
        tailStart: appended.tailStart,
        headSegments: appended.headSegments,
        hasDefinition: false,
        hasCarriageReturn,
        hasLessThan,
      };
      snapshotOutputs.set(snapshot, output);
      return { segments: output, snapshot };
    }
  }

  // No reusable prefix: lex the whole value once and keep every token before
  // the boundary as the head, so the next publish starts from a token boundary.
  const tokens = lexMarkdown(value);
  const definition = hasDefinitionToken(tokens);
  const { segments, tailStart, headSegments } = appendTokens(tokens, [], 0);
  const output = segments.some(segment => segment.type === 'html')
    ? segments
    : [wholeMarkdownSegment(value)];
  continueFromPreviousOutput(output, previous, sourceExtendsPrevious);
  const snapshot: MarkdownHtmlSnapshot = {
    value,
    // Marked normalizes `\r\n` to `\n` inside token raws, so a raw-length
    // offset is not a source offset once the value holds a carriage return.
    // A head that ends at `value.length` is never reused, so the next publish
    // re-lexes the whole value instead of slicing at the wrong offset.
    tailStart: hasCarriageReturn ? value.length : tailStart,
    headSegments,
    hasDefinition: definition,
    hasCarriageReturn,
    hasLessThan,
  };
  snapshotOutputs.set(snapshot, output);
  return { segments: output, snapshot };
}

/**
 * Carry a rebuilt segment's continuity from the previous output's same source
 * span when the segmented source extends the previous one. The fence splitter's
 * bounded fingerprint still rejects a rewritten tail (marked normalizes a
 * trailing space into a newline inside a list token), so returning the previous
 * continuity token avoids a full-prefix scan without trusting byte equality.
 */
function continueFromPreviousOutput(
  output: readonly MarkdownHtmlSegment[],
  previous: MarkdownHtmlSnapshot | undefined,
  sourceExtendsPrevious: boolean
): void {
  if (!sourceExtendsPrevious || previous === undefined) {
    return;
  }
  const previousOutput = snapshotOutputs.get(previous);
  if (previousOutput === undefined) {
    return;
  }
  for (const [index, segment] of output.entries()) {
    const prior = previousOutput[index];
    if (prior !== undefined && prior.type === segment.type && segment.type === 'markdown') {
      const info = segmentInfo.get(segment);
      const priorInfo = segmentInfo.get(prior);
      if (
        info !== undefined &&
        priorInfo !== undefined &&
        info.sourceOffset !== undefined &&
        info.sourceOffset === priorInfo.sourceOffset &&
        segment.raw.length >= prior.raw.length
      ) {
        segmentInfo.set(segment, { ...info, continuity: priorInfo.continuity });
      }
    }
  }
}

function parentAnchor(tnode: TNode): TNode | null {
  let current = tnode.parent;
  while (current !== null) {
    if (current.tagName === 'a') {
      return current;
    }
    current = current.parent;
  }
  return null;
}

// The engine models `details` and `summary` as interactive tags with no
// content, so it renders neither; give them block content for `HtmlDetails`.
const HTML_ELEMENT_MODELS = {
  details: defaultHTMLElementModels.details.extend({ contentModel: HTMLContentModel.block }),
  summary: defaultHTMLElementModels.summary.extend({ contentModel: HTMLContentModel.block }),
};

const CODE_FONT = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

// The engine's base style is CSS-like: `direction` names a block's base
// direction, and its `MixedStyleDeclaration` has no `writingDirection` (that is
// the native `Text` spelling, `LTR_TEXT_DIRECTION`).
const LTR_BASE_DIRECTION = { direction: 'ltr' } as const;

type MarkdownHtmlProps = {
  html: string;
  palette: MarkdownPalette;
  /** Base direction of the document body; see `MarkdownTextProps`. */
  documentDirection?: 'ltr';
  selectable: boolean;
  onLongPressLink?: MarkdownLinkLongPressHandler;
  onPressLink?: MarkdownLinkPressHandler;
};

export const MarkdownHtml = memo(function MarkdownHtml({
  html,
  palette,
  documentDirection,
  selectable,
  onLongPressLink,
  onPressLink,
}: Readonly<MarkdownHtmlProps>) {
  const { width: windowWidth } = useWindowDimensions();
  // The engine sizes the blocks it lays out from one number, and the app
  // overrides every renderer that reads it today. Hosts still insets this
  // renderer — a chat bubble keeps 82 % of the row and pads its content, a card
  // pads its body — so the window is the wrong box to report: measuring the
  // container gives the engine the width it actually lays out in, on every
  // host, without each one passing its own inset. The window width answers for
  // the first frame, before any layout has been reported.
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout.width;
    setMeasuredWidth(previous =>
      previous !== null && Math.abs(previous - next) < 0.5 ? previous : next
    );
  }, []);
  const source = useMemo(() => ({ html }), [html]);
  const defaultTextProps = useMemo(() => ({ selectable }), [selectable]);
  const baseStyle = useMemo(
    () => ({
      color: palette.textColor,
      fontSize: 16,
      lineHeight: 24,
      // Naming the body's own direction makes the engine resolve every block
      // left to right and left aligned; a content body (chat, a PR description)
      // omits it and the engine resolves each paragraph from its own first
      // strong character.
      ...(documentDirection === 'ltr' ? LTR_BASE_DIRECTION : {}),
    }),
    [palette, documentDirection]
  );
  // Most keys, subscripts and superscripts become markdown before they reach
  // this renderer (`markdown-html-inline.ts`). What is left draws as smaller
  // or code-colored text on the line's own baseline: an offset inline view is
  // clipped by the paragraph on iOS.
  const tagsStyles = useMemo(
    () => ({
      ...getMarkdownHeadingStyles(palette),
      ...getMarkdownHtmlTagStyles(palette),
      kbd: {
        fontFamily: CODE_FONT,
        fontSize: 13,
        lineHeight: 20,
        backgroundColor: palette.codeBackground,
      },
      sub: { fontSize: 11, lineHeight: 16 },
      sup: { fontSize: 11, lineHeight: 16 },
    }),
    [palette]
  );
  const renderersProps = useMemo<Partial<RenderersProps>>(
    () => ({
      a: {
        onPress: (_event, href, attributes) => {
          if (!onPressLink?.(href)) {
            confirmAndOpenMarkdownLink(href, { label: attributes.title });
          }
        },
      },
    }),
    [onPressLink]
  );
  const renderers = useMemo<CustomTagRendererRecord>(() => {
    const showLinkActions = (href: string, label?: string, event?: GestureResponderEvent) => {
      if (onLongPressLink) {
        onLongPressLink(href, event);
      } else {
        confirmAndOpenMarkdownLink(href, { label });
      }
    };
    const HtmlAnchor: CustomMixedRenderer = ({ InternalRenderer, ...props }) => {
      const href = props.tnode.attributes.href ?? '';
      const label = props.tnode.attributes.title;
      return (
        <InternalRenderer
          {...props}
          textProps={{
            ...props.textProps,
            accessibilityActions: getLinkAccessibilityActions(onLongPressLink !== undefined),
            onAccessibilityAction: (event: AccessibilityActionEvent) => {
              if (event.nativeEvent.actionName === 'showLinkActions') {
                onLongPressLink?.(href);
              }
            },
            onLongPress: (event: GestureResponderEvent) => {
              showLinkActions(href, label, event);
            },
          }}
        />
      );
    };
    const HtmlImage: CustomBlockRenderer = ({ tnode }) => {
      const src = tnode.attributes.src ?? '';
      if (classifyMarkdownImageUri(src) === null) {
        // Alt text is document content: a body with its own direction names
        // both halves of the direction — the interface mark would keep it
        // mirrored on iOS, where `writingDirection` is the paragraph's base.
        const altStyle =
          documentDirection === 'ltr'
            ? { ...baseStyle, writingDirection: 'ltr' as const }
            : withRtlWritingDirection(baseStyle);
        return (
          <Text selectable={selectable} style={altStyle}>
            {tnode.attributes.alt ?? ''}
          </Text>
        );
      }
      const anchor = parentAnchor(tnode);
      const href = anchor?.attributes.href;
      const linkLabel = href
        ? resolveLinkAccessibilityLabel(tnode.attributes.alt ?? '', href, anchor.attributes.title)
        : undefined;
      return (
        <MarkdownImage
          uri={src}
          alt={tnode.attributes.alt ?? ''}
          aspectRatio={resolveHtmlImageAspectRatio(tnode.attributes.width, tnode.attributes.height)}
          accessibilityLabel={linkLabel}
          onPress={
            href
              ? () => {
                  if (!onPressLink?.(href)) {
                    confirmAndOpenMarkdownLink(href, { label: linkLabel });
                  }
                }
              : undefined
          }
          onShowLinkActions={
            href
              ? () => {
                  showLinkActions(href, anchor.attributes.title);
                }
              : undefined
          }
        />
      );
    };
    return {
      a: HtmlAnchor,
      img: HtmlImage,
      details: HtmlDetails,
    };
  }, [baseStyle, documentDirection, onLongPressLink, onPressLink, selectable]);

  return (
    <View onLayout={handleLayout}>
      <RenderHTML
        baseStyle={baseStyle}
        contentWidth={measuredWidth ?? windowWidth}
        customHTMLElementModels={HTML_ELEMENT_MODELS}
        defaultTextProps={defaultTextProps}
        domVisitors={HTML_DOM_VISITORS}
        enableCSSInlineProcessing={false}
        ignoredDomTags={IGNORED_HTML_TAGS}
        renderers={renderers}
        renderersProps={renderersProps}
        source={source}
        tagsStyles={tagsStyles}
      />
    </View>
  );
});
