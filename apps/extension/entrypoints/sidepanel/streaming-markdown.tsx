/* eslint-disable max-lines, max-params, max-depth, no-continue, id-length, prefer-destructuring, prefer-ternary, unicorn/prefer-code-point, unicorn/no-useless-spread, react/jsx-no-useless-fragment, react/jsx-fragments, react/no-array-index-key, react-perf/jsx-no-new-object-as-prop, typescript/parameter-properties, typescript/prefer-string-starts-ends-with -- Incremental markdown layout, bounded cache, and streaming renderer share one module */
import { Fragment, createElement, useEffect, useRef } from 'react';
import type { JSX, ReactElement, ReactNode } from 'react';
import type { Components } from 'react-markdown';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

// Hoisted so the array reference is stable (react-perf) across renders.
const remarkPlugins = [remarkGfm];

const hasMarkdownDefinition = (text: string): boolean =>
  /\[(?:[^\]\\\n]|\\.|\n(?![ \t]*(?:\n|$)))+\]:/u.test(text);

let markdownInputWork = 0;

const trackMarkdownInput = (inputLength: number): void => {
  markdownInputWork += inputLength;
};

/** Resets the deterministic markdown input work counter used by structural tests. */
export const resetMarkdownWorkCount = (): void => {
  markdownInputWork = 0;
};

/** Number of markdown characters processed by the streaming renderer since the last reset. */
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

  deleteWhere(predicate: (key: string) => boolean): void {
    for (const key of [...this.entries.keys()]) {
      if (predicate(key)) {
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

/** Drops cached rows for one conversation when its atoms are evicted. */
export const invalidateConversationMarkdownCache = (conversationId: string): void => {
  const marker = `|${conversationId}:`;
  markdownRenderCache.deleteWhere(key => key.includes(marker));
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
  cacheKeyPrefix: string,
  cache = true
): ReactNode => {
  const render = (): ReactElement => (
    <TrackedReactMarkdown components={components} inline>
      {text}
    </TrackedReactMarkdown>
  );
  return cache
    ? getCachedNode(`${cacheKeyPrefix}inline|${text}`, Math.max(1, text.length * 2), render)
    : render();
};

const renderParagraphText = (
  text: string,
  components: Components,
  cacheKeyPrefix: string,
  cache = true
): ReactNode => {
  const render = (): ReactElement => (
    <TrackedReactMarkdown components={components} inline>
      {text}
    </TrackedReactMarkdown>
  );
  return cache
    ? getCachedNode(`${cacheKeyPrefix}paragraph|${text}`, Math.max(1, text.length * 2), render)
    : render();
};

const renderBlockText = (
  text: string,
  components: Components,
  cacheKeyPrefix: string,
  cache = true
): ReactNode => {
  const render = (): ReactElement => (
    <TrackedReactMarkdown components={components} inline={false}>
      {text}
    </TrackedReactMarkdown>
  );
  return cache
    ? getCachedNode(`${cacheKeyPrefix}block|${text}`, Math.max(1, text.length * 2), render)
    : render();
};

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
  readonly indent: number;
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
  readonly indent: number;
  readonly info: string;
}

const matchFenceOpen = (line: string): FenceOpenInfo | undefined => {
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/u.exec(line);
  if (match === null) {
    return undefined;
  }
  const indent = match[1] ?? '';
  const marker = match[2] ?? '';
  const info = match[3] ?? '';
  if (marker[0] === '`' && info.includes('`')) {
    return undefined;
  }
  return {
    char: marker[0] === '`' ? '`' : '~',
    indent: indent.length,
    info,
    length: marker.length,
  };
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
const leadingIndentColumns = (line: string): number => {
  let columns = 0;
  let index = 0;
  while (index < line.length) {
    const char = line.charAt(index);
    if (char === ' ') {
      columns += 1;
    } else if (char === '\t') {
      columns += 4 - (columns % 4);
    } else {
      break;
    }
    index += 1;
  }
  return columns;
};
const isIndentedCode = (line: string): boolean => leadingIndentColumns(line) >= 4;
const isSetextUnderline = (line: string): boolean => /^ {0,3}(?:=+|-+)[ \t]*$/u.test(line);
const isTableDelimiter = (line: string): boolean =>
  line.includes('|') &&
  /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/u.test(line);
const isHtmlLine = (line: string): boolean => /^ {0,3}</u.test(line);
const HTML_BLOCK_TAG_NAMES =
  'address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul';
const htmlBlockTagPattern = new RegExp(
  `^ {0,3}</?(?:${HTML_BLOCK_TAG_NAMES})(?:[ \\t>]|/?>|$)`,
  'iu'
);
const isHtmlBlockStartLine = (line: string): boolean =>
  /^ {0,3}<(?:pre|script|style|textarea)(?:[ \t>]|$)/iu.test(line) ||
  /^ {0,3}<!--/u.test(line) ||
  /^ {0,3}<\?/u.test(line) ||
  /^ {0,3}<![A-Z]/u.test(line) ||
  /^ {0,3}<!\[CDATA\[/u.test(line) ||
  htmlBlockTagPattern.test(line);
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

// Block starts that can interrupt a paragraph in CommonMark. HTML block types
// 1-6 can interrupt, but autolinks and inline HTML lines cannot.
const isParagraphInterruptingBlockStart = (line: string): boolean =>
  isAtxHeading(line) ||
  isThematicBreak(line) ||
  matchFenceOpen(line) !== undefined ||
  isBlockquote(line) ||
  isListParagraphInterrupt(line) ||
  isHtmlBlockStartLine(line);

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

type QuoteContainer =
  | { readonly kind: 'quote' }
  | { readonly kind: 'list'; readonly indent: number };

interface QuoteFenceState {
  readonly containers: readonly QuoteContainer[];
  readonly info: FenceOpenInfo;
}

interface QuoteLeafResult {
  readonly fence: QuoteFenceState | undefined;
  readonly paragraphOpen: boolean;
}

interface QuoteLeafInfo {
  readonly containers: readonly QuoteContainer[];
  readonly hasListMarker: boolean;
  readonly leaf: string;
}

const stripOneQuoteMarker = (line: string): string | undefined => {
  const quote = /^ {0,3}> ?/u.exec(line);
  return quote === null ? undefined : line.slice(quote[0].length);
};

const measureColumns = (text: string, startColumns: number): number => {
  let columns = startColumns;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === '\t') {
      columns += 4 - (columns % 4);
    } else {
      columns += 1;
    }
  }
  return columns - startColumns;
};

const removeLeadingIndentColumns = (line: string, maxColumns: number): string => {
  let columns = 0;
  let index = 0;
  while (index < line.length && columns < maxColumns) {
    const char = line.charAt(index);
    if (char === ' ') {
      columns += 1;
    } else if (char === '\t') {
      columns += 4 - (columns % 4);
    } else {
      break;
    }
    index += 1;
  }
  return line.slice(index);
};

const parseQuoteLeaf = (line: string): QuoteLeafInfo => {
  let current = line;
  let column = 0;
  const containers: QuoteContainer[] = [];
  let hasListMarker = false;
  for (let guard = 0; guard < 64; guard += 1) {
    const afterQuote = stripOneQuoteMarker(current);
    if (afterQuote !== undefined) {
      const markerWidth = measureColumns(
        current.slice(0, current.length - afterQuote.length),
        column
      );
      column += markerWidth;
      containers.push({ kind: 'quote' });
      current = afterQuote;
      continue;
    }
    if (isThematicBreak(current)) {
      break;
    }
    const list = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/u.exec(current);
    if (list !== null) {
      const indent = measureColumns(list[0], column);
      column += indent;
      containers.push({ indent, kind: 'list' });
      hasListMarker = true;
      current = current.slice(list[0].length);
      continue;
    }
    break;
  }
  return { containers, hasListMarker, leaf: current };
};

interface FenceContainerMatch {
  readonly allMatched: boolean;
  readonly leaf: string;
  readonly matched: readonly QuoteContainer[];
}

const matchFenceContainers = (
  line: string,
  containers: readonly QuoteContainer[]
): FenceContainerMatch => {
  let current = line;
  const matched: QuoteContainer[] = [];
  for (const container of containers) {
    if (container.kind === 'quote') {
      const afterQuote = stripOneQuoteMarker(current);
      if (afterQuote === undefined) {
        return { allMatched: false, leaf: current, matched };
      }
      current = afterQuote;
      matched.push(container);
      continue;
    }
    if (!isBlankLine(current) && leadingIndentColumns(current) < container.indent) {
      return { allMatched: false, leaf: current, matched };
    }
    current = removeLeadingIndentColumns(current, container.indent);
    matched.push(container);
  }
  return { allMatched: true, leaf: current, matched };
};

const advanceQuoteLeaf = (
  line: string,
  previousContainers: readonly QuoteContainer[]
): QuoteLeafInfo => {
  const match = matchFenceContainers(line, previousContainers);
  const inner = parseQuoteLeaf(match.leaf);
  return {
    containers: [...match.matched, ...inner.containers],
    hasListMarker: inner.hasListMarker,
    leaf: inner.leaf,
  };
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
  let sawTableDelimiter = false;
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
    if (sawTableDelimiter && !isTableDelimiter(content) && isMarkdownBlockStartLine(content)) {
      return completeBlock(text, start, lastContentEnd, line.start, 'block');
    }
    if (!sawTableDelimiter && isTableDelimiter(content) && line.start !== start) {
      sawTableDelimiter = true;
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
      return completeBlock(text, start, nextLine.contentEnd, nextLine.next, 'block');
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
      indent: openInfo.indent,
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
  let quoteContainers: readonly QuoteContainer[] = [];
  let quoteParagraphOpen = false;
  let quoteFence: QuoteFenceState | undefined = undefined;
  const applyQuoteLeaf = (info: QuoteLeafInfo, paragraphOpen: boolean): QuoteLeafResult => {
    const fence = matchFenceOpen(info.leaf);
    if (fence !== undefined) {
      return { fence: { containers: info.containers, info: fence }, paragraphOpen: false };
    }
    if (paragraphOpen) {
      if (isBlankLine(info.leaf)) {
        // An empty list item cannot interrupt an open paragraph; it is paragraph text.
        return { fence: undefined, paragraphOpen: info.hasListMarker };
      }
      if (
        isSetextUnderline(info.leaf) ||
        isTableDelimiter(info.leaf) ||
        isParagraphInterruptingBlockStart(info.leaf)
      ) {
        return { fence: undefined, paragraphOpen: false };
      }
      return { fence: undefined, paragraphOpen: true };
    }
    return {
      fence: undefined,
      paragraphOpen:
        info.leaf.length > 0 &&
        !isBlankLine(info.leaf) &&
        !isThematicBreak(info.leaf) &&
        !isAtxHeading(info.leaf) &&
        !isIndentedCode(info.leaf) &&
        !isHtmlBlockStartLine(info.leaf) &&
        !isSetextUnderline(info.leaf) &&
        !isTableDelimiter(info.leaf),
    };
  };
  while (cursor < text.length) {
    const line = readLine(text, cursor);
    const content = text.slice(line.start, line.contentEnd);
    if (isBlankLine(content)) {
      if (!line.hasNewline && !finalized) {
        return genericTailFrom(text, start, false);
      }
      return completeBlock(text, start, lastContentEnd, line.start, 'block');
    }
    if (!isBlockquote(content)) {
      if (
        !quoteParagraphOpen ||
        isParagraphInterruptingBlockStart(content) ||
        isSetextUnderline(content) ||
        isTableDelimiter(content)
      ) {
        return completeBlock(text, start, lastContentEnd, line.start, 'block');
      }
    } else if (quoteFence === undefined) {
      const info = advanceQuoteLeaf(content, quoteContainers);
      quoteContainers = info.containers;
      const next = applyQuoteLeaf(info, quoteParagraphOpen);
      quoteFence = next.fence;
      quoteParagraphOpen = next.paragraphOpen;
    } else {
      const match = matchFenceContainers(content, quoteFence.containers);
      if (match.allMatched) {
        quoteContainers = quoteFence.containers;
        if (isFenceClose(match.leaf, quoteFence.info)) {
          quoteFence = undefined;
        }
        quoteParagraphOpen = false;
      } else {
        // The fence's container closed on this line; re-evaluate the line in the surviving outer containers.
        quoteFence = undefined;
        const inner = parseQuoteLeaf(match.leaf);
        const info: QuoteLeafInfo = {
          containers: [...match.matched, ...inner.containers],
          hasListMarker: inner.hasListMarker,
          leaf: inner.leaf,
        };
        quoteContainers = info.containers;
        const next = applyQuoteLeaf(info, quoteParagraphOpen);
        quoteFence = next.fence;
        quoteParagraphOpen = next.paragraphOpen;
      }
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
      let continuation = -1;
      for (let lookahead = line.next; lookahead < text.length;) {
        const nextLine = readLine(text, lookahead);
        const nextContent = text.slice(nextLine.start, nextLine.contentEnd);
        if (!isBlankLine(nextContent)) {
          if (isListContinuationLine(nextContent)) {
            continuation = lookahead;
            break;
          }
          if (!nextLine.hasNewline && !finalized) {
            return genericTailFrom(text, start, false);
          }
          return completeBlock(text, start, lastContentEnd, line.start, 'block');
        }
        if (!nextLine.hasNewline) {
          return finalized
            ? completeBlock(text, start, lastContentEnd, text.length, 'block')
            : genericTailFrom(text, start, false);
        }
        lookahead = nextLine.next;
      }
      if (continuation <= cursor) {
        return finalized
          ? completeBlock(text, start, lastContentEnd, text.length, 'block')
          : genericTailFrom(text, start, false);
      }
      cursor = continuation;
      continue;
    }
    if (
      !isListContinuationLine(content) &&
      isParagraphInterruptingBlockStart(content) &&
      line.start !== start
    ) {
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
      if (result.nextCursor <= cursor) {
        return {
          blocks,
          committedEnd: cursor,
          tail: { commitAtBlank: true, kind: 'generic', start: cursor, text: text.slice(cursor) },
        };
      }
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

interface LongUnclosedRecord {
  readonly openerStart: number;
  readonly pieceIndex: number;
  readonly start: number;
  readonly triggerChar: string;
  checkedLength: number;
}

interface OpenParagraphState {
  readonly start: number;
  readonly pieces: ParagraphPiece[];
  readonly longUnclosed: LongUnclosedRecord[];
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
  overLimit: boolean;
  trackedFenceChars: number;
}

const cacheKeyPrefixFor = (scopeId: number, rowKey: string): string => `${scopeId}|${rowKey}|`;

interface InlineDelimiter {
  readonly char: string;
  readonly start: number;
  count: number;
}

interface InlineScanState {
  codeTicks: number | undefined;
  delimiters: InlineDelimiter[];
  bracketDepth: number;
  parenDepth: number;
  parenQuote: '"' | "'" | undefined;
  parenAngle: boolean;
  pendingAngle: boolean;
  pendingAmp: boolean;
}

const createInlineScanState = (): InlineScanState => ({
  bracketDepth: 0,
  codeTicks: undefined,
  delimiters: [],
  parenAngle: false,
  parenDepth: 0,
  parenQuote: undefined,
  pendingAmp: false,
  pendingAngle: false,
});

const isInlineClosed = (state: InlineScanState): boolean =>
  state.codeTicks === undefined &&
  state.delimiters.length === 0 &&
  state.bracketDepth === 0 &&
  state.parenDepth === 0 &&
  state.parenQuote === undefined &&
  !state.parenAngle &&
  !state.pendingAngle &&
  !state.pendingAmp;

const isMarkdownWhitespace = (char: string | undefined): boolean =>
  char === ' ' || char === '\t' || char === '\n' || char === '\r';

const isDelimiterPunctuation = (char: string | undefined): boolean =>
  char !== undefined && /[!-/:-@[-`{-~]|\p{P}|\p{S}/u.test(char);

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

  if (state.parenQuote !== undefined) {
    if (char === state.parenQuote) {
      state.parenQuote = undefined;
    }
    return { nextIndex: index + 1, safe: false };
  }

  if (state.parenAngle) {
    if (char === '>') {
      state.parenAngle = false;
    }
    return { nextIndex: index + 1, safe: false };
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
    const previousWhitespace = previous === undefined || isMarkdownWhitespace(previous);
    const nextWhitespace = next === undefined || isMarkdownWhitespace(next);
    const previousPunctuation = isDelimiterPunctuation(previous);
    const nextPunctuation = isDelimiterPunctuation(next);
    const leftFlanking =
      !nextWhitespace && (!nextPunctuation || previousWhitespace || previousPunctuation);
    const rightFlanking =
      !previousWhitespace && (!previousPunctuation || nextWhitespace || nextPunctuation);
    let canOpen = leftFlanking;
    let canClose = rightFlanking;
    if (char === '_') {
      canOpen = leftFlanking && (!rightFlanking || previousPunctuation);
      canClose = rightFlanking && (!leftFlanking || nextPunctuation);
    }
    if (canClose && state.delimiters.length > 0) {
      let remaining = run;
      let matched = false;
      while (remaining > 0) {
        const top = state.delimiters.at(-1);
        if (top === undefined || top.char !== char) {
          break;
        }
        const use = top.count >= 2 && remaining >= 2 ? 2 : 1;
        if (top.count > use) {
          top.count -= use;
        } else {
          state.delimiters.pop();
        }
        remaining -= use;
        matched = true;
      }
      if (matched) {
        if (remaining > 0 && canOpen) {
          state.delimiters.push({ char, count: remaining, start: index });
        }
        return { nextIndex: index + run, safe: false };
      }
      if (canOpen) {
        state.delimiters.push({ char, count: run, start: index });
      }
      return { nextIndex: index + run, safe: false };
    }
    if (canOpen) {
      state.delimiters.push({ char, count: run, start: index });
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

  if ((char === '"' || char === "'") && state.parenDepth > 0 && state.parenQuote === undefined) {
    const previous = index > 0 ? text[index - 1] : undefined;
    if (previous === '(' || isMarkdownWhitespace(previous)) {
      state.parenQuote = char;
    }
    return { nextIndex: index + 1, safe: false };
  }

  if (char === '<') {
    const previous = index > 0 ? text[index - 1] : undefined;
    if (state.parenDepth > 0 && (previous === '(' || isMarkdownWhitespace(previous))) {
      state.parenAngle = true;
      return { nextIndex: index + 1, safe: false };
    }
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

const MAX_UNCLOSED_INLINE_CHARS = 128;

interface ParagraphAdvanceResult {
  readonly fallback: boolean;
  readonly fallbackText: string;
  readonly longUnclosed: LongUnclosedRecord[];
  readonly pieceEnd: number;
  readonly pieces: ParagraphPiece[];
  readonly tailText: string;
}

const needsMarkdownParseFor = (content: string): boolean =>
  /[\\`*_~[\]<>&]/u.test(content) || /(?:https?:\/\/|www\.|@)/iu.test(content);

interface OpenerInfo {
  readonly end: number;
  readonly triggerChar: string;
}

const openerInfoAt = (text: string, index: number): OpenerInfo => {
  const char = text.charAt(index);
  if (char === '*' || char === '_' || char === '~' || char === '`') {
    return { end: index + countRun(text, index, char), triggerChar: char };
  }
  if (char === '[') {
    return { end: index + 1, triggerChar: ']' };
  }
  if (char === '<') {
    return { end: index + 1, triggerChar: '>' };
  }
  if (char === '&') {
    return { end: index + 1, triggerChar: ';' };
  }
  if (char === '(') {
    return { end: index + 1, triggerChar: ')' };
  }
  return { end: index + 1, triggerChar: char };
};

const findRelaxedWhitespaceBoundary = (
  text: string,
  scanStart: number
): { readonly contentEnd: number; readonly whitespaceEnd: number } | undefined => {
  const state = createInlineScanState();
  let index = scanStart;
  while (index < text.length) {
    const char = text.charAt(index);
    if (isMarkdownWhitespace(char) && isInlineClosed(state)) {
      const contentEnd = index;
      let runEnd = index;
      while (runEnd < text.length && isMarkdownWhitespace(text.charAt(runEnd))) {
        runEnd += 1;
      }
      if (runEnd < text.length) {
        return { contentEnd, whitespaceEnd: runEnd };
      }
      return undefined;
    }
    const step = advanceInlineScanner(text, index, state);
    index = step.nextIndex;
  }
  return undefined;
};

const constructClosesInText = (text: string, start: number): boolean => {
  if (start >= text.length) {
    return false;
  }
  const opener = text.charAt(start);
  const state = createInlineScanState();

  if (opener === '*' || opener === '_' || opener === '~') {
    let index = start;
    let tracked: InlineDelimiter | undefined = undefined;
    while (index < text.length) {
      const step = advanceInlineScanner(text, index, state);
      index = step.nextIndex;
      if (tracked === undefined) {
        tracked = state.delimiters.at(-1);
        if (tracked === undefined) {
          return false;
        }
        continue;
      }
      if (state.delimiters[0] !== tracked) {
        return true;
      }
    }
    return false;
  }

  if (opener === '`') {
    let index = start;
    let opened = false;
    while (index < text.length) {
      const step = advanceInlineScanner(text, index, state);
      index = step.nextIndex;
      if (!opened) {
        if (state.codeTicks === undefined) {
          return false;
        }
        opened = true;
        continue;
      }
      if (state.codeTicks === undefined) {
        return true;
      }
    }
    return false;
  }

  if (opener === '[') {
    let index = start;
    let opened = false;
    while (index < text.length) {
      const step = advanceInlineScanner(text, index, state);
      index = step.nextIndex;
      if (!opened) {
        if (state.bracketDepth === 0) {
          return false;
        }
        opened = true;
        continue;
      }
      if (state.bracketDepth === 0) {
        return true;
      }
    }
    return false;
  }

  if (opener === '(') {
    let index = start;
    let opened = false;
    while (index < text.length) {
      const step = advanceInlineScanner(text, index, state);
      index = step.nextIndex;
      if (!opened) {
        if (state.parenDepth === 0) {
          return false;
        }
        opened = true;
        continue;
      }
      if (state.parenDepth === 0) {
        return true;
      }
    }
    return false;
  }

  if (opener === '<') {
    let index = start;
    let opened = false;
    while (index < text.length) {
      const stepChar = text.charAt(index);
      const step = advanceInlineScanner(text, index, state);
      index = step.nextIndex;
      if (!opened) {
        if (!state.pendingAngle) {
          return false;
        }
        opened = true;
        continue;
      }
      if (!state.pendingAngle) {
        return stepChar === '>';
      }
    }
    return false;
  }

  if (opener === '&') {
    let index = start;
    let opened = false;
    while (index < text.length) {
      const stepChar = text.charAt(index);
      const step = advanceInlineScanner(text, index, state);
      index = step.nextIndex;
      if (!opened) {
        if (!state.pendingAmp) {
          return false;
        }
        opened = true;
        continue;
      }
      if (!state.pendingAmp) {
        return stepChar === ';';
      }
    }
    return false;
  }

  return false;
};

const advanceParagraphPieces = (
  paragraphText: string,
  previous: OpenParagraphState | undefined,
  start: number
): ParagraphAdvanceResult => {
  const fallbackResult = (): ParagraphAdvanceResult => ({
    fallback: true,
    fallbackText: paragraphText,
    longUnclosed: [],
    pieceEnd: 0,
    pieces: [],
    tailText: '',
  });

  if (previous !== undefined && previous.start === start && previous.fallback) {
    return fallbackResult();
  }

  if (paragraphText.startsWith(' ') || paragraphText.startsWith('\t')) {
    return fallbackResult();
  }

  const usablePrevious =
    previous !== undefined && previous.start === start && !previous.fallback ? previous : undefined;
  let cursor = usablePrevious?.pieceEnd ?? 0;
  const pieces: ParagraphPiece[] = usablePrevious === undefined ? [] : [...usablePrevious.pieces];
  let records: LongUnclosedRecord[] =
    usablePrevious === undefined
      ? []
      : usablePrevious.longUnclosed.map(
          ({ checkedLength, openerStart, pieceIndex, start: recordStart, triggerChar }) => ({
            checkedLength,
            openerStart,
            pieceIndex,
            start: recordStart,
            triggerChar,
          })
        );

  for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
    const record = records[recordIndex];
    if (record === undefined) {
      continue;
    }
    const newText = paragraphText.slice(record.checkedLength);
    record.checkedLength = paragraphText.length;
    if (!newText.includes(record.triggerChar)) {
      continue;
    }
    if (!constructClosesInText(paragraphText, record.openerStart)) {
      continue;
    }
    // A construct we split while unclosed has now closed: reparse its pieces as valid markdown.
    pieces.splice(record.pieceIndex);
    records = records.slice(0, recordIndex);
    cursor = record.start;
    break;
  }

  const partialResult = (pieceEnd: number, tailText: string): ParagraphAdvanceResult => {
    if (tailText.length > 0 && startsMarkdownBlock(tailText)) {
      return fallbackResult();
    }
    return {
      fallback: false,
      fallbackText: '',
      longUnclosed: records,
      pieceEnd,
      pieces,
      tailText,
    };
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
    let unclosedSince = -1;
    const bracketStarts: number[] = [];
    const parenStarts: number[] = [];
    let codeStart: number | undefined = undefined;
    let angleStart: number | undefined = undefined;
    let ampStart: number | undefined = undefined;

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
      const oldBracketDepth = scanState.bracketDepth;
      const oldParenDepth = scanState.parenDepth;
      const hadCode = scanState.codeTicks !== undefined;
      const hadPendingAngle = scanState.pendingAngle;
      const hadPendingAmp = scanState.pendingAmp;
      const step = advanceInlineScanner(paragraphText, index, scanState);

      if (scanState.bracketDepth > oldBracketDepth) {
        bracketStarts.push(index);
      } else if (scanState.bracketDepth < oldBracketDepth) {
        bracketStarts.pop();
      }
      if (scanState.parenDepth > oldParenDepth) {
        parenStarts.push(index);
      } else if (scanState.parenDepth < oldParenDepth) {
        parenStarts.pop();
      }
      if (!hadCode && scanState.codeTicks !== undefined) {
        codeStart = index;
      } else if (hadCode && scanState.codeTicks === undefined) {
        codeStart = undefined;
      }
      if (!hadPendingAngle && scanState.pendingAngle) {
        angleStart = index;
      } else if (hadPendingAngle && !scanState.pendingAngle) {
        angleStart = undefined;
      }
      if (!hadPendingAmp && scanState.pendingAmp) {
        ampStart = index;
      } else if (hadPendingAmp && !scanState.pendingAmp) {
        ampStart = undefined;
      }

      if (isInlineClosed(scanState)) {
        unclosedSince = -1;
      } else {
        let earliestOpen: number | undefined = scanState.delimiters[0]?.start;
        const bracketOpen = bracketStarts[0];
        if (
          bracketOpen !== undefined &&
          (earliestOpen === undefined || bracketOpen < earliestOpen)
        ) {
          earliestOpen = bracketOpen;
        }
        const parenOpen = parenStarts[0];
        if (parenOpen !== undefined && (earliestOpen === undefined || parenOpen < earliestOpen)) {
          earliestOpen = parenOpen;
        }
        if (codeStart !== undefined && (earliestOpen === undefined || codeStart < earliestOpen)) {
          earliestOpen = codeStart;
        }
        if (angleStart !== undefined && (earliestOpen === undefined || angleStart < earliestOpen)) {
          earliestOpen = angleStart;
        }
        if (ampStart !== undefined && (earliestOpen === undefined || ampStart < earliestOpen)) {
          earliestOpen = ampStart;
        }
        unclosedSince = earliestOpen ?? -1;
      }
      index = step.nextIndex;
    }

    if (contentEnd === -1 || whitespaceEnd === -1) {
      if (
        unclosedSince !== -1 &&
        paragraphText.length - unclosedSince > MAX_UNCLOSED_INLINE_CHARS
      ) {
        const opener = openerInfoAt(paragraphText, unclosedSince);
        const boundary = findRelaxedWhitespaceBoundary(paragraphText, opener.end);
        if (boundary !== undefined) {
          const degradedContent = paragraphText.slice(cursor, boundary.contentEnd);
          const degradedWhitespace = paragraphText.slice(
            boundary.contentEnd,
            boundary.whitespaceEnd
          );
          const classified = classifyWhitespaceRun(degradedWhitespace);
          if (!classified.safe) {
            return fallbackResult();
          }
          const needsMarkdownParse = needsMarkdownParseFor(degradedContent);
          if (
            degradedContent.length > 0 &&
            needsMarkdownParse &&
            startsMarkdownBlock(degradedContent)
          ) {
            return fallbackResult();
          }
          records = [
            ...records,
            {
              checkedLength: paragraphText.length,
              openerStart: unclosedSince,
              pieceIndex: pieces.length,
              start: cursor,
              triggerChar: opener.triggerChar,
            },
          ];
          pieces.push({
            kind: needsMarkdownParse ? 'markdown' : 'raw',
            text: degradedContent,
          });
          if (classified.normalized.length > 0) {
            pieces.push({ kind: 'raw', text: classified.normalized });
          }
          cursor = boundary.whitespaceEnd;
          continue;
        }
      }
      return partialResult(cursor, paragraphText.slice(cursor));
    }

    const content = paragraphText.slice(cursor, contentEnd);
    const whitespace = paragraphText.slice(contentEnd, whitespaceEnd);
    const classified = classifyWhitespaceRun(whitespace);
    if (!classified.safe) {
      return fallbackResult();
    }

    const needsMarkdownParse = needsMarkdownParseFor(content);
    if (content.length > 0 && needsMarkdownParse && startsMarkdownBlock(content)) {
      return fallbackResult();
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

const normalizeFenceCode = (raw: string, indent = 0): string => {
  const normalized = raw.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const lines = normalized.split('\n');
  if (normalized.endsWith('\n')) {
    lines.pop();
  }
  const stripped = lines.map(line => {
    let removed = 0;
    while (removed < indent && line.charAt(removed) === ' ') {
      removed += 1;
    }
    return line.slice(removed);
  });
  // A trailing whitespace-only line without a newline is partial indentation, not code content.
  if (!normalized.endsWith('\n') && stripped.length > 0 && isBlankLine(stripped.at(-1) ?? '')) {
    stripped.pop();
  }
  const withoutTrailing = stripped.join('\n');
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
  const code = normalizeFenceCode(raw, tail.indent);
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
  readonly cache?: boolean | undefined;
  readonly cacheKeyPrefix: string;
  readonly components: Components;
  readonly fullText?: string | undefined;
  readonly partial?: ParagraphAdvanceResult | undefined;
}

const ParagraphView = ({
  cache = true,
  cacheKeyPrefix,
  components,
  fullText,
  partial,
}: ParagraphViewProps): JSX.Element => {
  if (partial !== undefined) {
    if (partial.fallback) {
      return <p>{renderParagraphText(partial.fallbackText, components, cacheKeyPrefix, cache)}</p>;
    }

    const children: ReactNode[] = [];
    partial.pieces.forEach((piece, index) => {
      children.push(
        <Fragment key={`piece-${index}`}>
          {piece.kind === 'raw'
            ? piece.text
            : renderInlineText(piece.text, components, cacheKeyPrefix, cache)}
        </Fragment>
      );
    });
    if (partial.tailText.length > 0) {
      children.push(
        <Fragment key="tail">
          {renderInlineText(partial.tailText, components, cacheKeyPrefix, cache)}
        </Fragment>
      );
    }
    return <p>{children}</p>;
  }

  const text = fullText ?? '';
  return <p>{renderParagraphText(text, components, cacheKeyPrefix, cache)}</p>;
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
  if (state.overLimit) {
    return true;
  }
  return state.blocks.length <= MAX_ROW_BLOCKS && estimateRowBytes(state, text) <= MAX_ROW_BYTES;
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
      if (result.nextCursor <= cursor) {
        state.committedEnd = cursor;
        state.openParagraph = undefined;
        return {
          paragraph: undefined,
          tail: { commitAtBlank: true, kind: 'generic', start: cursor, text: text.slice(cursor) },
        };
      }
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
      ? {
          fallback: true,
          longUnclosed: [],
          pieceEnd: 0,
          pieces: [],
          start: result.tail.start,
        }
      : {
          fallback: false,
          longUnclosed: advanced.longUnclosed,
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
  sourceText: string,
  cache = true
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
          cache={cache}
          cacheKeyPrefix={cacheKeyPrefix}
          components={components}
          fullText={block.text}
          key={key}
        />
      );
    } else {
      appendNode(
        <Fragment key={key}>
          {renderBlockText(block.text, components, cacheKeyPrefix, cache)}
        </Fragment>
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
        cache={cache}
        cacheKeyPrefix={cacheKeyPrefix}
        components={components}
        key={tailKey}
        partial={
          paragraphResult ?? {
            fallback: true,
            fallbackText: tail.text,
            longUnclosed: [],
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
    <Fragment key={tailKey}>
      {renderBlockText(tail.text, components, cacheKeyPrefix, cache)}
    </Fragment>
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
  let pendingState: RowState | undefined = undefined;
  let content: JSX.Element = <Fragment />;

  useEffect(
    () => () => {
      markdownRenderCache.deletePrefix(cacheKeyPrefixFor(scopeId, rowKey));
    },
    [scopeId, rowKey]
  );

  if (!streaming) {
    if (hasMarkdownDefinition(text)) {
      content = (
        <>
          <TrackedReactMarkdown components={components} inline={false}>
            {text}
          </TrackedReactMarkdown>
        </>
      );
    } else {
      const plan = buildLayout(text, true);
      content = (
        <Fragment>{renderPlanBlocks(plan, components, cacheKeyPrefix, undefined, text)}</Fragment>
      );
    }
  } else if (hasMarkdownDefinition(text)) {
    content = (
      <>
        <TrackedReactMarkdown components={components} inline={false}>
          {text}
        </TrackedReactMarkdown>
      </>
    );
  } else {
    let state = stateRef.current;
    if (
      state === undefined ||
      state.rowKey !== rowKey ||
      state.scopeId !== scopeId ||
      !rowStateFits(state, text, now)
    ) {
      state = {
        blocks: [],
        committedEnd: 0,
        lastUsed: now,
        openParagraph: undefined,
        overLimit: false,
        rowKey,
        scopeId,
        source: text,
        trackedFenceChars: 0,
      };
    } else if (state.overLimit) {
      state = { ...state, lastUsed: now, source: text };
    } else {
      state = { ...state, blocks: [...state.blocks] };
    }

    let advanced: RowAdvanceResult = { paragraph: undefined, tail: undefined };
    if (!state.overLimit) {
      advanced = advanceRowState(state, text, now);
      if (state.blocks.length > MAX_ROW_BLOCKS || estimateRowBytes(state, text) > MAX_ROW_BYTES) {
        state.overLimit = true;
        advanced = { paragraph: undefined, tail: undefined };
      }
    }

    if (state.overLimit) {
      const plan = buildLayout(text, true);
      content = (
        <Fragment>
          {renderPlanBlocks(plan, components, cacheKeyPrefix, undefined, text, false)}
        </Fragment>
      );
    } else {
      if (advanced.tail?.kind === 'fenceOpen') {
        const fenceChars = text.length - advanced.tail.startLineEnd;
        if (fenceChars > state.trackedFenceChars) {
          trackMarkdownInput(fenceChars - state.trackedFenceChars);
          state.trackedFenceChars = fenceChars;
        }
      } else {
        state.trackedFenceChars = 0;
      }
      const plan: LayoutPlan = {
        blocks: state.blocks,
        committedEnd: state.committedEnd,
        tail: advanced.tail,
      };
      const nodes = renderPlanBlocks(plan, components, cacheKeyPrefix, advanced.paragraph, text);
      content = <Fragment>{nodes}</Fragment>;
    }
    pendingState = state;
  }

  // Row state is committed after render so discarded or StrictMode renders cannot corrupt it.
  useEffect(() => {
    stateRef.current = pendingState;
  });

  return content;
};

export { advanceInlineScanner };
