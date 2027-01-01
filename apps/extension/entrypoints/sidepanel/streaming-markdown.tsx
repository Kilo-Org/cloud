/* eslint-disable max-lines, max-params, max-depth, no-continue, id-length, prefer-destructuring, prefer-ternary, unicorn/prefer-code-point, unicorn/no-useless-spread, react/jsx-no-useless-fragment, react/jsx-fragments, react/no-array-index-key, react-perf/jsx-no-new-object-as-prop, typescript/parameter-properties, typescript/prefer-string-starts-ends-with -- Incremental markdown layout, bounded cache, and streaming renderer share one module */
import { Fragment, createElement, useEffect, useRef } from 'react';
import type { JSX, ReactElement, ReactNode } from 'react';
import type { Components } from 'react-markdown';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

// Hoisted so the array reference is stable (react-perf) across renders.
const remarkPlugins = [remarkGfm];

const hasMarkdownDefinition = (text: string): boolean => /\[[^\]\n]+\]:/u.test(text);

let markdownInputWork = 0;

const trackMarkdownInput = (inputLength: number): void => {
  markdownInputWork += inputLength;
};

/** Resets the deterministic markdown input work counter used by structural tests. */
export const resetMarkdownWorkCount = (): void => {
  markdownInputWork = 0;
};

/** Number of markdown characters handed to the markdown parser since the last reset. */
export const getMarkdownWorkCount = (): number => markdownInputWork;

interface CacheEntry<T> {
  readonly value: T;
  readonly bytes: number;
  readonly expiresAt: number;
}

/**
 * Content-keyed render cache with entry-count, retained-byte, and TTL bounds.
 * Eviction or expiry only drops cached output; the next read recomputes it.
 */
export class BoundedMarkdownRenderCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private retainedBytes = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
    private readonly ttlMs: number
  ) {}

  get(key: string, now: number = Date.now()): T | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }

    if (entry.expiresAt <= now) {
      this.delete(key);
      return undefined;
    }

    // Refresh recency and expiry together on access.
    this.entries.delete(key);
    this.entries.set(key, { ...entry, expiresAt: now + this.ttlMs });
    return entry.value;
  }

  set(key: string, value: T, bytes: number, now: number = Date.now()): void {
    if (bytes > this.maxBytes || this.maxEntries <= 0) {
      return;
    }

    this.delete(key);
    this.entries.set(key, { bytes, expiresAt: now + this.ttlMs, value });
    this.retainedBytes += bytes;
    this.evictExpired(now);
    while (this.entries.size > this.maxEntries || this.retainedBytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.delete(oldestKey);
    }
  }

  delete(key: string): void {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return;
    }
    this.entries.delete(key);
    this.retainedBytes -= entry.bytes;
  }

  deletePrefix(prefix: string): void {
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
    this.retainedBytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.retainedBytes;
  }

  private evictExpired(now: number): void {
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.expiresAt <= now) {
        this.delete(key);
      }
    }
  }
}

const MAX_CACHE_ENTRIES = 1024;
const MAX_CACHE_BYTES = 8_000_000;
const CACHE_TTL_MS = 60_000;
const MAX_ROW_BLOCKS = 512;
const MAX_ROW_BYTES = 4_000_000;

export const markdownRenderCache = new BoundedMarkdownRenderCache<ReactNode>(
  MAX_CACHE_ENTRIES,
  MAX_CACHE_BYTES,
  CACHE_TTL_MS
);

/** Explicit cache invalidation hook for row teardown and stream resets. */
export const invalidateMarkdownRenderCache = (): void => {
  markdownRenderCache.clear();
};

const InlineParagraph: Components['p'] = ({ children }) => <Fragment>{children}</Fragment>;

const inlineComponentsByComponents = new WeakMap<Components, Components>();
const getInlineComponents = (components: Components): Components => {
  const existing = inlineComponentsByComponents.get(components);
  if (existing !== undefined) {
    return existing;
  }

  const inlineComponents: Components = { ...components, p: InlineParagraph };
  inlineComponentsByComponents.set(components, inlineComponents);
  return inlineComponents;
};

let nextComponentScopeId = 1;
const componentScopeIds = new WeakMap<Components, number>();
const getComponentScopeId = (components: Components): number => {
  const existing = componentScopeIds.get(components);
  if (existing !== undefined) {
    return existing;
  }
  const id = nextComponentScopeId;
  nextComponentScopeId += 1;
  componentScopeIds.set(components, id);
  return id;
};

interface TrackedMarkdownProps {
  readonly children: string;
  readonly components: Components;
  readonly inline: boolean;
}

const TrackedReactMarkdown = ({
  children,
  components,
  inline,
}: TrackedMarkdownProps): JSX.Element => {
  trackMarkdownInput(children.length);
  return (
    <ReactMarkdown
      components={inline ? getInlineComponents(components) : components}
      remarkPlugins={remarkPlugins}
    >
      {children}
    </ReactMarkdown>
  );
};

const getCachedNode = (cacheKey: string, bytes: number, render: () => ReactElement): ReactNode => {
  const cached = markdownRenderCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const node = render();
  markdownRenderCache.set(cacheKey, node, bytes);
  return node;
};

const renderInlineText = (
  text: string,
  components: Components,
  cacheKeyPrefix: string
): ReactNode =>
  getCachedNode(`${cacheKeyPrefix}inline|${text}`, Math.max(1, text.length * 2), () => (
    <TrackedReactMarkdown components={components} inline>
      {text}
    </TrackedReactMarkdown>
  ));

const renderParagraphText = (
  text: string,
  components: Components,
  cacheKeyPrefix: string
): ReactNode =>
  getCachedNode(`${cacheKeyPrefix}paragraph|${text}`, Math.max(1, text.length * 2), () => (
    <TrackedReactMarkdown components={components} inline>
      {text}
    </TrackedReactMarkdown>
  ));

const renderBlockText = (text: string, components: Components, cacheKeyPrefix: string): ReactNode =>
  getCachedNode(`${cacheKeyPrefix}block|${text}`, Math.max(1, text.length * 2), () => (
    <TrackedReactMarkdown components={components} inline={false}>
      {text}
    </TrackedReactMarkdown>
  ));

type BlockKind = 'paragraph' | 'block';

interface CompleteBlock {
  readonly kind: BlockKind;
  readonly text: string;
}

interface FenceOpenTail {
  readonly kind: 'fenceOpen';
  readonly start: number;
  readonly startLineEnd: number;
  readonly fenceChar: '`' | '~';
  readonly fenceLength: number;
  readonly info: string;
}

interface ParagraphOpenTail {
  readonly kind: 'paragraphOpen';
  readonly start: number;
  readonly text: string;
}

interface GenericTail {
  readonly kind: 'generic';
  readonly start: number;
  readonly text: string;
  readonly commitAtBlank: boolean;
}

interface BlankTail {
  readonly kind: 'blank';
  readonly start: number;
  readonly text: string;
}

type OpenTail = FenceOpenTail | GenericTail | ParagraphOpenTail | BlankTail;

type ScanResult =
  | {
      readonly kind: 'complete';
      readonly nextCursor: number;
      readonly block: CompleteBlock;
    }
  | {
      readonly kind: 'tail';
      readonly tail: OpenTail;
    };

interface LineInfo {
  readonly start: number;
  readonly contentEnd: number;
  readonly next: number;
  readonly hasNewline: boolean;
}

const readLine = (text: string, start: number): LineInfo => {
  let index = start;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === 10 || code === 13) {
      break;
    }
    index += 1;
  }

  let next = index;
  if (index < text.length) {
    if (
      text.charCodeAt(index) === 13 &&
      index + 1 < text.length &&
      text.charCodeAt(index + 1) === 10
    ) {
      next = index + 2;
    } else {
      next = index + 1;
    }
  }

  return { contentEnd: index, hasNewline: next > index, next, start };
};

const isBlankLine = (line: string): boolean => /^[ \t]*$/u.test(line);

const skipBlankLines = (text: string, cursor: number, finalized: boolean): number => {
  let index = cursor;
  while (index < text.length) {
    const line = readLine(text, index);
    const content = text.slice(line.start, line.contentEnd);
    if (!isBlankLine(content)) {
      break;
    }
    if (!line.hasNewline && !finalized) {
      break;
    }
    index = line.next;
  }
  return index;
};

interface FenceOpenInfo {
  readonly char: '`' | '~';
  readonly length: number;
  readonly info: string;
}

const matchFenceOpen = (line: string): FenceOpenInfo | undefined => {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
  if (match === null) {
    return undefined;
  }
  const marker = match[1] ?? '';
  const info = match[2] ?? '';
  if (marker[0] === '`' && info.includes('`')) {
    return undefined;
  }
  return { char: marker[0] === '`' ? '`' : '~', info, length: marker.length };
};

const isFenceClose = (line: string, fence: FenceOpenInfo): boolean => {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line);
  if (match === null) {
    return false;
  }
  const marker = match[1] ?? '';
  return marker[0] === fence.char && marker.length >= fence.length;
};

const isAtxHeading = (line: string): boolean => /^ {0,3}#{1,6}(?:[ \t]|$)/u.test(line);
const isThematicBreak = (line: string): boolean =>
  /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/u.test(line);
const isBlockquote = (line: string): boolean => /^ {0,3}>/u.test(line);
const isIndentedCode = (line: string): boolean => /^(?: {4}|\t)/u.test(line);
const isSetextUnderline = (line: string): boolean => /^ {0,3}(?:=+|-+)[ \t]*$/u.test(line);
const isTableDelimiter = (line: string): boolean =>
  line.includes('|') &&
  /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/u.test(line);
const isHtmlLine = (line: string): boolean => /^ {0,3}</u.test(line);
const looksLikePotentialBlockStart = (line: string): boolean =>
  isAtxHeading(line) ||
  isThematicBreak(line) ||
  matchFenceOpen(line) !== undefined ||
  isBlockquote(line) ||
  isListBlockStart(line) ||
  isIndentedCode(line) ||
  isSetextUnderline(line) ||
  isTableDelimiter(line) ||
  /^ {0,3}[|=>_`~<]/u.test(line);

interface ListMarkerMatch {
  readonly ordered: boolean;
  readonly number: number;
  readonly afterMarker: string;
}

const matchListMarker = (line: string): ListMarkerMatch | undefined => {
  const match = /^ {0,3}([-+*]|\d{1,9}[.)])([ \t]+|$)/u.exec(line);
  if (match === null) {
    return undefined;
  }
  const marker = match[1] ?? '';
  const ordered = /^\d/u.test(marker);
  return {
    afterMarker: line.slice(match[0].length),
    number: ordered ? Number.parseInt(marker, 10) : 0,
    ordered,
  };
};

const isListBlockStart = (line: string): boolean => matchListMarker(line) !== undefined;

const isListParagraphInterrupt = (line: string): boolean => {
  const match = matchListMarker(line);
  if (match === undefined) {
    return false;
  }
  // An empty item cannot interrupt a paragraph, and ordered lists only interrupt when starting at 1.
  if (match.afterMarker === '') {
    return false;
  }
  return !match.ordered || match.number === 1;
};

const isListContinuationLine = (line: string): boolean => {
  if (isListBlockStart(line)) {
    return true;
  }
  return /^[ \t]/u.test(line);
};

const completeBlock = (
  text: string,
  start: number,
  end: number,
  nextCursor: number,
  kind: BlockKind
): ScanResult => ({
  block: { kind, text: text.slice(start, end) },
  kind: 'complete',
  nextCursor,
});

const genericTailFrom = (text: string, start: number, commitAtBlank: boolean): ScanResult => ({
  kind: 'tail',
  tail: { commitAtBlank, kind: 'generic', start, text: text.slice(start) },
});

const scanGenericBlock = (
  text: string,
  start: number,
  finalized: boolean,
  commitAtBlank: boolean
): ScanResult => {
  let cursor = start;
  let lastContentEnd = start;
  while (cursor < text.length) {
    const line = readLine(text, cursor);
    const content = text.slice(line.start, line.contentEnd);
    if (isBlankLine(content)) {
      if (!line.hasNewline && !finalized) {
        return genericTailFrom(text, start, commitAtBlank);
      }
      if (!commitAtBlank) {
        return genericTailFrom(text, start, commitAtBlank);
      }
      return completeBlock(text, start, lastContentEnd, line.start, 'block');
    }
    lastContentEnd = line.contentEnd;
    if (!line.hasNewline && !finalized) {
      return genericTailFrom(text, start, commitAtBlank);
    }
    cursor = line.next;
  }
  if (finalized) {
    return completeBlock(text, start, lastContentEnd, text.length, 'block');
  }
  return genericTailFrom(text, start, commitAtBlank);
};

const scanParagraph = (text: string, start: number, finalized: boolean): ScanResult => {
  let line = readLine(text, start);
  let cursor = line.next;
  while (true) {
    if (!line.hasNewline) {
      if (finalized) {
        return completeBlock(text, start, line.contentEnd, text.length, 'paragraph');
      }
      return {
        kind: 'tail',
        tail: { kind: 'paragraphOpen', start, text: text.slice(start) },
      };
    }

    if (cursor >= text.length) {
      if (finalized) {
        return completeBlock(text, start, line.contentEnd, text.length, 'paragraph');
      }
      return {
        kind: 'tail',
        tail: { kind: 'paragraphOpen', start, text: text.slice(start) },
      };
    }

    const nextLine = readLine(text, cursor);
    const nextContent = text.slice(nextLine.start, nextLine.contentEnd);

    if (!nextLine.hasNewline && !finalized) {
      if (isBlankLine(nextContent)) {
        return {
          kind: 'tail',
          tail: { kind: 'paragraphOpen', start, text: text.slice(start) },
        };
      }
      if (looksLikePotentialBlockStart(nextContent)) {
        return genericTailFrom(text, start, false);
      }
      return {
        kind: 'tail',
        tail: { kind: 'paragraphOpen', start, text: text.slice(start) },
      };
    }

    if (isBlankLine(nextContent)) {
      return completeBlock(text, start, line.contentEnd, nextLine.start, 'paragraph');
    }

    if (isSetextUnderline(nextContent)) {
      return scanGenericBlock(text, start, finalized, true);
    }

    if (isTableDelimiter(nextContent)) {
      return scanGenericBlock(text, start, finalized, true);
    }

    if (isHtmlLine(nextContent)) {
      return genericTailFrom(text, start, false);
    }

    const interrupts =
      isAtxHeading(nextContent) ||
      isThematicBreak(nextContent) ||
      matchFenceOpen(nextContent) !== undefined ||
      isBlockquote(nextContent) ||
      isListParagraphInterrupt(nextContent);

    if (interrupts) {
      return completeBlock(text, start, line.contentEnd, nextLine.start, 'paragraph');
    }

    line = nextLine;
    cursor = nextLine.next;
  }
};

const scanFence = (text: string, start: number, finalized: boolean): ScanResult => {
  const openLine = readLine(text, start);
  const openInfo = matchFenceOpen(text.slice(openLine.start, openLine.contentEnd));
  if (openInfo === undefined) {
    return scanParagraph(text, start, finalized);
  }

  let cursor = openLine.next;
  while (cursor < text.length) {
    const line = readLine(text, cursor);
    const content = text.slice(line.start, line.contentEnd);
    if (isFenceClose(content, openInfo)) {
      if (line.hasNewline || finalized) {
        return completeBlock(text, start, line.contentEnd, line.next, 'block');
      }
      return genericTailFrom(text, start, false);
    }
    if (!line.hasNewline) {
      break;
    }
    cursor = line.next;
  }

  if (finalized) {
    return completeBlock(text, start, text.length, text.length, 'block');
  }

  return {
    kind: 'tail',
    tail: {
      fenceChar: openInfo.char,
      fenceLength: openInfo.length,
      info: openInfo.info,
      kind: 'fenceOpen',
      start,
      startLineEnd: openLine.next,
    },
  };
};

const scanBlockquote = (text: string, start: number, finalized: boolean): ScanResult => {
  let cursor = start;
  let lastContentEnd = start;
  while (cursor < text.length) {
    const line = readLine(text, cursor);
    const content = text.slice(line.start, line.contentEnd);
    if (isBlankLine(content)) {
      if (!line.hasNewline && !finalized) {
        return genericTailFrom(text, start, false);
      }
      return completeBlock(text, start, lastContentEnd, line.start, 'block');
    }
    lastContentEnd = line.contentEnd;
    if (!line.hasNewline && !finalized) {
      return genericTailFrom(text, start, false);
    }
    cursor = line.next;
  }
  if (finalized) {
    return completeBlock(text, start, lastContentEnd, text.length, 'block');
  }
  return genericTailFrom(text, start, false);
};

const scanList = (text: string, start: number, finalized: boolean): ScanResult => {
  let cursor = start;
  let lastContentEnd = start;
  while (cursor < text.length) {
    const line = readLine(text, cursor);
    const content = text.slice(line.start, line.contentEnd);
    if (isBlankLine(content)) {
      if (!line.hasNewline && !finalized) {
        return genericTailFrom(text, start, false);
      }
      let lookahead = line.next;
      while (lookahead < text.length) {
        const nextLine = readLine(text, lookahead);
        const nextContent = text.slice(nextLine.start, nextLine.contentEnd);
        if (!isBlankLine(nextContent)) {
          if (isListContinuationLine(nextContent)) {
            cursor = lookahead;
            break;
          }
          if (!nextLine.hasNewline && !finalized) {
            return genericTailFrom(text, start, false);
          }
          return completeBlock(text, start, lastContentEnd, line.start, 'block');
        }
        if (!nextLine.hasNewline) {
          if (finalized) {
            break;
          }
          return genericTailFrom(text, start, false);
        }
        lookahead = nextLine.next;
      }
      if (lookahead >= text.length) {
        if (finalized) {
          return completeBlock(text, start, lastContentEnd, text.length, 'block');
        }
        return genericTailFrom(text, start, false);
      }
      continue;
    }
    lastContentEnd = line.contentEnd;
    if (!line.hasNewline && !finalized) {
      return genericTailFrom(text, start, false);
    }
    cursor = line.next;
  }
  if (finalized) {
    return completeBlock(text, start, lastContentEnd, text.length, 'block');
  }
  return genericTailFrom(text, start, false);
};

const scanIndentedCode = (text: string, start: number, finalized: boolean): ScanResult => {
  let cursor = start;
  let lastContentEnd = start;
  while (cursor < text.length) {
    const line = readLine(text, cursor);
    const content = text.slice(line.start, line.contentEnd);
    if (!isBlankLine(content) && !isIndentedCode(content)) {
      if (lastContentEnd === start) {
        return scanParagraph(text, start, finalized);
      }
      return completeBlock(text, start, lastContentEnd, line.start, 'block');
    }
    if (!isBlankLine(content)) {
      lastContentEnd = line.contentEnd;
    }
    if (!line.hasNewline && !finalized) {
      return genericTailFrom(text, start, false);
    }
    cursor = line.next;
  }
  if (finalized) {
    return completeBlock(text, start, lastContentEnd, text.length, 'block');
  }
  return genericTailFrom(text, start, false);
};

const scanBlock = (text: string, start: number, finalized: boolean): ScanResult => {
  const line = readLine(text, start);
  const content = text.slice(line.start, line.contentEnd);

  const fence = matchFenceOpen(content);
  if (fence !== undefined) {
    return scanFence(text, start, finalized);
  }

  if (isAtxHeading(content) || isThematicBreak(content)) {
    if (!line.hasNewline && !finalized) {
      return genericTailFrom(text, start, false);
    }
    return completeBlock(text, start, line.contentEnd, line.next, 'block');
  }

  if (isBlockquote(content)) {
    return scanBlockquote(text, start, finalized);
  }

  if (isListBlockStart(content)) {
    return scanList(text, start, finalized);
  }

  if (isIndentedCode(content)) {
    return scanIndentedCode(text, start, finalized);
  }

  if (isHtmlLine(content)) {
    if (finalized) {
      return completeBlock(text, start, text.length, text.length, 'block');
    }
    return genericTailFrom(text, start, false);
  }

  return scanParagraph(text, start, finalized);
};

interface LayoutPlan {
  readonly blocks: CompleteBlock[];
  readonly tail: OpenTail | undefined;
  readonly committedEnd: number;
}

const buildLayout = (text: string, finalized: boolean): LayoutPlan => {
  const blocks: CompleteBlock[] = [];
  let cursor = 0;

  while (true) {
    const nextCursor = skipBlankLines(text, cursor, finalized);
    cursor = nextCursor;
    if (cursor >= text.length) {
      return { blocks, committedEnd: cursor, tail: undefined };
    }

    const line = readLine(text, cursor);
    const content = text.slice(line.start, line.contentEnd);
    if (isBlankLine(content) && !line.hasNewline && !finalized) {
      return {
        blocks,
        committedEnd: cursor,
        tail: { kind: 'blank', start: cursor, text: text.slice(cursor) },
      };
    }

    const result = scanBlock(text, cursor, finalized);
    if (result.kind === 'complete') {
      blocks.push(result.block);
      cursor = result.nextCursor;
      continue;
    }

    return { blocks, committedEnd: cursor, tail: result.tail };
  }
};

interface ParagraphPiece {
  readonly kind: 'raw' | 'markdown';
  readonly text: string;
}

interface OpenParagraphState {
  readonly start: number;
  readonly pieces: ParagraphPiece[];
  pieceEnd: number;
  fallback: boolean;
}

interface RowState {
  readonly rowKey: string;
  readonly scopeId: number;
  source: string;
  lastUsed: number;
  committedEnd: number;
  readonly blocks: CompleteBlock[];
  openParagraph: OpenParagraphState | undefined;
}

const cacheKeyPrefixFor = (scopeId: number, rowKey: string): string => `${scopeId}|${rowKey}|`;

interface InlineScanState {
  codeTicks: number | undefined;
  delimiters: { readonly char: string; readonly count: number }[];
  bracketDepth: number;
  parenDepth: number;
  pendingAngle: boolean;
  pendingAmp: boolean;
}

const createInlineScanState = (): InlineScanState => ({
  bracketDepth: 0,
  codeTicks: undefined,
  delimiters: [],
  parenDepth: 0,
  pendingAmp: false,
  pendingAngle: false,
});

const isInlineClosed = (state: InlineScanState): boolean =>
  state.codeTicks === undefined &&
  state.delimiters.length === 0 &&
  state.bracketDepth === 0 &&
  state.parenDepth === 0 &&
  !state.pendingAngle &&
  !state.pendingAmp;

const isMarkdownWhitespace = (char: string | undefined): boolean =>
  char === ' ' || char === '\t' || char === '\n' || char === '\r';

const countRun = (text: string, index: number, char: string): number => {
  let end = index;
  while (end < text.length && text[end] === char) {
    end += 1;
  }
  return end - index;
};

interface InlineScanStep {
  readonly nextIndex: number;
  readonly safe: boolean;
}

const advanceInlineScanner = (
  text: string,
  index: number,
  state: InlineScanState
): InlineScanStep => {
  const char = text.charAt(index);

  if (state.codeTicks !== undefined) {
    if (char === '`') {
      const run = countRun(text, index, '`');
      if (run === state.codeTicks) {
        state.codeTicks = undefined;
      }
      return { nextIndex: index + run, safe: false };
    }
    return { nextIndex: index + 1, safe: false };
  }

  if (char === '\\') {
    if (index + 1 >= text.length) {
      return { nextIndex: index + 1, safe: false };
    }
    return { nextIndex: index + 2, safe: false };
  }

  if (char === '`') {
    const run = countRun(text, index, '`');
    state.codeTicks = run;
    return { nextIndex: index + run, safe: false };
  }

  if (char === '*' || char === '_' || char === '~') {
    const run = countRun(text, index, char);
    const previous = index > 0 ? text[index - 1] : undefined;
    const next = text[index + run];
    const canOpen = next !== undefined && !isMarkdownWhitespace(next);
    const canClose = previous !== undefined && !isMarkdownWhitespace(previous);
    if (canClose && state.delimiters.length > 0) {
      const top = state.delimiters.at(-1);
      if (top !== undefined && top.char === char && top.count === run) {
        state.delimiters.pop();
        return { nextIndex: index + run, safe: false };
      }
    }
    if (canOpen) {
      state.delimiters.push({ char, count: run });
    } else if (canClose && state.delimiters.at(-1)?.char === char) {
      state.delimiters.pop();
    }
    return { nextIndex: index + run, safe: false };
  }

  if (char === '[') {
    state.bracketDepth += 1;
    return { nextIndex: index + 1, safe: false };
  }

  if (char === ']') {
    if (state.bracketDepth > 0) {
      state.bracketDepth -= 1;
    }
    return { nextIndex: index + 1, safe: false };
  }

  if (char === '(') {
    if (state.bracketDepth > 0 || state.parenDepth > 0 || text[index - 1] === ']') {
      state.parenDepth += 1;
    }
    return { nextIndex: index + 1, safe: false };
  }

  if (char === ')') {
    if (state.parenDepth > 0) {
      state.parenDepth -= 1;
    }
    return { nextIndex: index + 1, safe: false };
  }

  if (char === '<') {
    const next = text[index + 1];
    if (next !== undefined && /[A-Za-z!/?]/u.test(next)) {
      state.pendingAngle = true;
    }
    return { nextIndex: index + 1, safe: false };
  }

  if (char === '>' && state.pendingAngle) {
    state.pendingAngle = false;
    return { nextIndex: index + 1, safe: false };
  }

  if (char === '&') {
    state.pendingAmp = true;
    return { nextIndex: index + 1, safe: false };
  }

  if (state.pendingAmp) {
    if (char === ';') {
      state.pendingAmp = false;
    } else if (isMarkdownWhitespace(char) || !/[#A-Za-z0-9]/u.test(char)) {
      state.pendingAmp = false;
    }
    return { nextIndex: index + 1, safe: false };
  }

  return { nextIndex: index + 1, safe: false };
};

interface WhitespaceClassification {
  readonly safe: boolean;
  readonly normalized: string;
}

const classifyWhitespaceRun = (run: string): WhitespaceClassification => {
  const normalized = run.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  if (normalized.includes('\t')) {
    return { normalized, safe: false };
  }
  if (normalized.includes('\n') && normalized.replaceAll('\n', '').length > 0) {
    return { normalized, safe: false };
  }
  return { normalized, safe: true };
};

const isMarkdownBlockStartLine = (line: string): boolean =>
  isAtxHeading(line) ||
  isThematicBreak(line) ||
  matchFenceOpen(line) !== undefined ||
  isBlockquote(line) ||
  isListBlockStart(line) ||
  isIndentedCode(line) ||
  isHtmlLine(line) ||
  isSetextUnderline(line) ||
  isTableDelimiter(line);

// Standalone inline fragments can be reinterpreted by the block parser.
// A lone `*` or `-`, for example, becomes an empty list, so fall back to
// Parsing the whole open paragraph.
// This keeps fragments from producing block nodes inside a <p>.
const startsMarkdownBlock = (text: string): boolean => {
  const newline = text.indexOf('\n');
  const firstLine = newline === -1 ? text : text.slice(0, newline);
  if (isMarkdownBlockStartLine(firstLine)) {
    return true;
  }
  if (newline === -1) {
    return false;
  }
  let cursor = newline + 1;
  while (cursor <= text.length) {
    const nextNewline = text.indexOf('\n', cursor);
    const line = nextNewline === -1 ? text.slice(cursor) : text.slice(cursor, nextNewline);
    if (isMarkdownBlockStartLine(line)) {
      return true;
    }
    if (nextNewline === -1) {
      break;
    }
    cursor = nextNewline + 1;
  }
  return false;
};

interface ParagraphAdvanceResult {
  readonly fallback: boolean;
  readonly fallbackText: string;
  readonly pieceEnd: number;
  readonly pieces: ParagraphPiece[];
  readonly tailText: string;
}

const advanceParagraphPieces = (
  paragraphText: string,
  previous: OpenParagraphState | undefined,
  start: number
): ParagraphAdvanceResult => {
  if (previous !== undefined && previous.start === start && previous.fallback) {
    return {
      fallback: true,
      fallbackText: paragraphText,
      pieceEnd: 0,
      pieces: [],
      tailText: '',
    };
  }

  if (paragraphText.startsWith(' ') || paragraphText.startsWith('\t')) {
    return {
      fallback: true,
      fallbackText: paragraphText,
      pieceEnd: 0,
      pieces: [],
      tailText: '',
    };
  }

  const usablePrevious =
    previous !== undefined && previous.start === start && !previous.fallback ? previous : undefined;
  let cursor = usablePrevious?.pieceEnd ?? 0;
  const pieces: ParagraphPiece[] = usablePrevious === undefined ? [] : [...usablePrevious.pieces];
  const partialResult = (pieceEnd: number, tailText: string): ParagraphAdvanceResult => {
    if (tailText.length > 0 && startsMarkdownBlock(tailText)) {
      return {
        fallback: true,
        fallbackText: paragraphText,
        pieceEnd: 0,
        pieces: [],
        tailText: '',
      };
    }
    return { fallback: false, fallbackText: '', pieceEnd, pieces, tailText };
  };
  while (cursor < paragraphText.length) {
    if (isMarkdownWhitespace(paragraphText[cursor])) {
      // Whitespace belongs to the following token piece; if it reaches EOF keep it in the tail.
      return partialResult(cursor, paragraphText.slice(cursor));
    }

    const scanState = createInlineScanState();
    let index = cursor;
    let contentEnd = -1;
    let whitespaceEnd = -1;

    while (index < paragraphText.length) {
      const char = paragraphText.charAt(index);
      if (isMarkdownWhitespace(char) && isInlineClosed(scanState)) {
        contentEnd = index;
        let runEnd = index;
        while (runEnd < paragraphText.length && isMarkdownWhitespace(paragraphText[runEnd])) {
          runEnd += 1;
        }
        if (runEnd < paragraphText.length) {
          whitespaceEnd = runEnd;
        }
        break;
      }
      const step = advanceInlineScanner(paragraphText, index, scanState);
      index = step.nextIndex;
    }

    if (contentEnd === -1 || whitespaceEnd === -1) {
      return partialResult(cursor, paragraphText.slice(cursor));
    }

    const content = paragraphText.slice(cursor, contentEnd);
    const whitespace = paragraphText.slice(contentEnd, whitespaceEnd);
    const classified = classifyWhitespaceRun(whitespace);
    if (!classified.safe) {
      return {
        fallback: true,
        fallbackText: paragraphText,
        pieceEnd: 0,
        pieces: [],
        tailText: '',
      };
    }

    const needsMarkdownParse =
      /[\\`*_~[\]<>&]/u.test(content) || /(?:https?:\/\/|www\.|@)/iu.test(content);
    if (content.length > 0 && needsMarkdownParse && startsMarkdownBlock(content)) {
      return {
        fallback: true,
        fallbackText: paragraphText,
        pieceEnd: 0,
        pieces: [],
        tailText: '',
      };
    }
    if (content.length > 0) {
      pieces.push({ kind: needsMarkdownParse ? 'markdown' : 'raw', text: content });
    }
    if (classified.normalized.length > 0) {
      pieces.push({ kind: 'raw', text: classified.normalized });
    }

    cursor = whitespaceEnd;
  }

  return partialResult(cursor, paragraphText.slice(cursor));
};

const normalizeFenceCode = (raw: string): string => {
  const normalized = raw.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const withoutTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return withoutTrailing.length === 0 ? '' : `${withoutTrailing}\n`;
};

const decodeFenceLanguage = (info: string): string | undefined => {
  const trimmed = info.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const first = /^[^ \t]+/u.exec(trimmed)?.[0];
  if (first === undefined || first.length === 0) {
    return undefined;
  }
  return first.replaceAll(/\\(.)/gu, '$1');
};

const OpenFenceView = ({
  components,
  text,
  tail,
}: {
  readonly components: Components;
  readonly text: string;
  readonly tail: FenceOpenTail;
}): JSX.Element => {
  const raw = text.slice(tail.startLineEnd);
  const code = normalizeFenceCode(raw);
  const language = decodeFenceLanguage(tail.info);
  const className = language === undefined ? undefined : `language-${language}`;
  const codeElement =
    code.length === 0 ? <code className={className} /> : <code className={className}>{code}</code>;
  const PreComponent = components.pre;
  if (PreComponent !== undefined) {
    return createElement(PreComponent, null, codeElement);
  }
  return <pre>{codeElement}</pre>;
};

interface ParagraphViewProps {
  readonly cacheKeyPrefix: string;
  readonly components: Components;
  readonly fullText?: string | undefined;
  readonly partial?: ParagraphAdvanceResult | undefined;
}

const ParagraphView = ({
  cacheKeyPrefix,
  components,
  fullText,
  partial,
}: ParagraphViewProps): JSX.Element => {
  if (partial !== undefined) {
    if (partial.fallback) {
      return <p>{renderParagraphText(partial.fallbackText, components, cacheKeyPrefix)}</p>;
    }

    const children: ReactNode[] = [];
    partial.pieces.forEach((piece, index) => {
      children.push(
        <Fragment key={`piece-${index}`}>
          {piece.kind === 'raw'
            ? piece.text
            : renderInlineText(piece.text, components, cacheKeyPrefix)}
        </Fragment>
      );
    });
    if (partial.tailText.length > 0) {
      children.push(
        <Fragment key="tail">
          {renderInlineText(partial.tailText, components, cacheKeyPrefix)}
        </Fragment>
      );
    }
    return <p>{children}</p>;
  }

  const text = fullText ?? '';
  return <p>{renderParagraphText(text, components, cacheKeyPrefix)}</p>;
};

const estimateRowBytes = (state: RowState, text: string): number => {
  let bytes = text.length * 2 + state.blocks.length * 64;
  for (const block of state.blocks) {
    bytes += block.text.length * 2;
  }
  const paragraph = state.openParagraph;
  if (paragraph !== undefined) {
    bytes += paragraph.pieces.length * 64;
    for (const piece of paragraph.pieces) {
      bytes += piece.text.length * 2;
    }
  }
  return bytes;
};

const rowStateFits = (state: RowState, text: string, now: number): boolean => {
  if (now - state.lastUsed > CACHE_TTL_MS) {
    return false;
  }
  if (!text.startsWith(state.source)) {
    return false;
  }
  return state.blocks.length <= MAX_ROW_BLOCKS && estimateRowBytes(state, text) <= MAX_ROW_BYTES;
};

const invalidateRowState = (state: RowState): void => {
  markdownRenderCache.deletePrefix(cacheKeyPrefixFor(state.scopeId, state.rowKey));
};

interface RowAdvanceResult {
  readonly paragraph: ParagraphAdvanceResult | undefined;
  readonly tail: OpenTail | undefined;
}

const advanceRowState = (state: RowState, text: string, now: number): RowAdvanceResult => {
  state.source = text;
  state.lastUsed = now;

  let cursor = state.committedEnd;
  while (true) {
    cursor = skipBlankLines(text, cursor, false);
    if (cursor >= text.length) {
      state.committedEnd = cursor;
      state.openParagraph = undefined;
      return { paragraph: undefined, tail: undefined };
    }

    const line = readLine(text, cursor);
    const content = text.slice(line.start, line.contentEnd);
    if (isBlankLine(content) && !line.hasNewline) {
      state.committedEnd = cursor;
      state.openParagraph = undefined;
      return {
        paragraph: undefined,
        tail: { kind: 'blank', start: cursor, text: text.slice(cursor) },
      };
    }

    const result = scanBlock(text, cursor, false);
    if (result.kind === 'complete') {
      state.blocks.push(result.block);
      cursor = result.nextCursor;
      state.committedEnd = cursor;
      if (state.blocks.length > MAX_ROW_BLOCKS) {
        return { paragraph: undefined, tail: undefined };
      }
      continue;
    }

    state.committedEnd = cursor;
    if (result.tail.kind !== 'paragraphOpen') {
      state.openParagraph = undefined;
      return { paragraph: undefined, tail: result.tail };
    }

    const paragraphText = result.tail.text;
    const advanced = advanceParagraphPieces(paragraphText, state.openParagraph, result.tail.start);
    state.openParagraph = advanced.fallback
      ? { fallback: true, pieceEnd: 0, pieces: [], start: result.tail.start }
      : {
          fallback: false,
          pieceEnd: advanced.pieceEnd,
          pieces: advanced.pieces,
          start: result.tail.start,
        };
    return { paragraph: advanced, tail: result.tail };
  }
};

interface StreamingMarkdownProps {
  readonly components: Components;
  readonly rowKey: string;
  readonly streaming: boolean;
  readonly text: string;
}

const renderPlanBlocks = (
  plan: LayoutPlan,
  components: Components,
  cacheKeyPrefix: string,
  paragraphResult: ParagraphAdvanceResult | undefined,
  sourceText: string
): JSX.Element[] => {
  const nodes: JSX.Element[] = [];
  let nodeIndex = 0;
  const appendNode = (node: JSX.Element): void => {
    if (nodeIndex > 0) {
      nodes.push(<Fragment key={`separator-${nodeIndex}`}>{'\n'}</Fragment>);
    }
    nodes.push(node);
    nodeIndex += 1;
  };

  plan.blocks.forEach((block, index) => {
    const key = `block-${index}`;
    if (block.kind === 'paragraph') {
      appendNode(
        <ParagraphView
          cacheKeyPrefix={cacheKeyPrefix}
          components={components}
          fullText={block.text}
          key={key}
        />
      );
    } else {
      appendNode(
        <Fragment key={key}>{renderBlockText(block.text, components, cacheKeyPrefix)}</Fragment>
      );
    }
  });

  const { tail } = plan;
  if (tail === undefined) {
    return nodes;
  }

  const tailKey = `block-${plan.blocks.length}`;
  if (tail.kind === 'blank') {
    return nodes;
  }

  if (tail.kind === 'paragraphOpen') {
    appendNode(
      <ParagraphView
        cacheKeyPrefix={cacheKeyPrefix}
        components={components}
        key={tailKey}
        partial={
          paragraphResult ?? {
            fallback: true,
            fallbackText: tail.text,
            pieceEnd: 0,
            pieces: [],
            tailText: '',
          }
        }
      />
    );
    return nodes;
  }

  if (tail.kind === 'fenceOpen') {
    appendNode(
      <Fragment key={tailKey}>
        <OpenFenceView components={components} tail={tail} text={sourceText} />
      </Fragment>
    );
    return nodes;
  }

  appendNode(
    <Fragment key={tailKey}>{renderBlockText(tail.text, components, cacheKeyPrefix)}</Fragment>
  );
  return nodes;
};

export const StreamingMarkdown = ({
  components,
  rowKey,
  streaming,
  text,
}: StreamingMarkdownProps): JSX.Element => {
  const stateRef = useRef<RowState | undefined>(undefined);
  // oxlint-disable-next-line react/purity -- Row cache freshness needs the wall clock while rendering.
  const now = Date.now();
  const scopeId = getComponentScopeId(components);
  const cacheKeyPrefix = cacheKeyPrefixFor(scopeId, rowKey);

  useEffect(
    () => () => {
      const state = stateRef.current;
      if (state !== undefined) {
        invalidateRowState(state);
        stateRef.current = undefined;
      }
    },
    []
  );

  if (!streaming) {
    const state = stateRef.current;
    if (state !== undefined) {
      invalidateRowState(state);
      stateRef.current = undefined;
    }

    if (hasMarkdownDefinition(text)) {
      return (
        <>
          <TrackedReactMarkdown components={components} inline={false}>
            {text}
          </TrackedReactMarkdown>
        </>
      );
    }

    const plan = buildLayout(text, true);
    const nodes = renderPlanBlocks(plan, components, cacheKeyPrefix, undefined, text);
    return <Fragment>{nodes}</Fragment>;
  }

  if (hasMarkdownDefinition(text)) {
    const state = stateRef.current;
    if (state !== undefined) {
      invalidateRowState(state);
      stateRef.current = undefined;
    }
    return (
      <>
        <TrackedReactMarkdown components={components} inline={false}>
          {text}
        </TrackedReactMarkdown>
      </>
    );
  }

  let state = stateRef.current;
  if (
    state === undefined ||
    state.rowKey !== rowKey ||
    state.scopeId !== scopeId ||
    !rowStateFits(state, text, now)
  ) {
    if (state !== undefined) {
      invalidateRowState(state);
    }
    state = {
      blocks: [],
      committedEnd: 0,
      lastUsed: now,
      openParagraph: undefined,
      rowKey,
      scopeId,
      source: text,
    };
  }

  const advanced = advanceRowState(state, text, now);
  const { tail } = advanced;
  if (state.blocks.length > MAX_ROW_BLOCKS || estimateRowBytes(state, text) > MAX_ROW_BYTES) {
    invalidateRowState(state);
    stateRef.current = undefined;
    const plan = buildLayout(text, true);
    return (
      <Fragment>{renderPlanBlocks(plan, components, cacheKeyPrefix, undefined, text)}</Fragment>
    );
  }
  stateRef.current = state;

  const plan: LayoutPlan = {
    blocks: state.blocks,
    committedEnd: state.committedEnd,
    tail,
  };

  const paragraphResult = advanced.paragraph;
  const nodes = renderPlanBlocks(plan, components, cacheKeyPrefix, paragraphResult, text);
  return <Fragment>{nodes}</Fragment>;
};

export { advanceInlineScanner };
