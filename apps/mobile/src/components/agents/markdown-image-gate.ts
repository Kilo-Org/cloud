/* oxlint-disable max-lines -- image discovery, bounded caching, incremental tail state, and gating share one module */
import { type TFunction } from 'i18next';
import { marked, type Token, type Tokens, type TokensList } from 'marked';

import { formatTrustedImageHost } from '@/lib/hooks/use-trusted-image-hosts';

import { isMarkdownImageLoadAllowed } from './markdown-image-confirm';
import {
  hrefsRewriteIndependently,
  IMAGE_LOAD_SCHEME,
  locateOccurrences,
  occurrences,
  substituteImageLoadLinks,
} from './markdown-image-occurrences';
import { classifyMarkdownImageUri } from './markdown-image-src';
import { lexMarkdown, registerMarkdownParseCacheClearer } from './markdown-parse-cache';

export type MarkdownImageRef = {
  href: string;
  alt: string;
  /** The image syntax exactly as the source spells it. */
  raw: string;
  /** Inside a link: a nested "Load" link would break the outer one. */
  inLink: boolean;
};

// Discovery attaches each real image's source offset without widening the
// public image shape. The gate uses it to tell a real image from literal
// copies without probing the whole value per occurrence; a reference without
// an offset keeps the bounded probe fallback.
const IMAGE_SOURCE_OFFSET = Symbol('markdownImageSourceOffset');

type PositionedMarkdownImageRef = MarkdownImageRef & {
  [IMAGE_SOURCE_OFFSET]?: number;
};

function imageSourceOffset(image: MarkdownImageRef): number | undefined {
  return (image as PositionedMarkdownImageRef)[IMAGE_SOURCE_OFFSET];
}

function setImageSourceOffset(image: MarkdownImageRef, offset: number): void {
  Object.defineProperty(image, IMAGE_SOURCE_OFFSET, { value: offset, enumerable: false });
}

/** Bounded module-level cache for whole-value image discovery. */
export const MARKDOWN_IMAGE_CACHE_MAX_ENTRIES = 64;
export const MARKDOWN_IMAGE_CACHE_MAX_CHARACTERS = 500_000;
export const MARKDOWN_IMAGE_CACHE_TTL_MS = 60_000;

type CachedMarkdownImages = { images: MarkdownImageRef[]; storedAt: number };

const imageDiscoveryCache = new Map<string, CachedMarkdownImages>();
let imageDiscoveryWeight = 0;

/** Drop every cached image discovery, for tests and explicit invalidation. */
export function clearMarkdownImageDiscoveryCache(): void {
  imageDiscoveryCache.clear();
  imageDiscoveryWeight = 0;
}

registerMarkdownParseCacheClearer(clearMarkdownImageDiscoveryCache);

function cachedMarkdownImages(value: string): MarkdownImageRef[] | undefined {
  const entry = imageDiscoveryCache.get(value);
  if (entry === undefined) {
    return undefined;
  }
  if (Date.now() - entry.storedAt > MARKDOWN_IMAGE_CACHE_TTL_MS) {
    imageDiscoveryCache.delete(value);
    imageDiscoveryWeight -= value.length;
    return undefined;
  }
  // Refresh LRU order.
  imageDiscoveryCache.delete(value);
  imageDiscoveryCache.set(value, entry);
  return entry.images;
}

function cacheMarkdownImages(value: string, images: MarkdownImageRef[]): void {
  if (value.length > MARKDOWN_IMAGE_CACHE_MAX_CHARACTERS) {
    return;
  }
  const existing = imageDiscoveryCache.get(value);
  if (existing !== undefined) {
    imageDiscoveryCache.delete(value);
    imageDiscoveryWeight -= value.length;
  }
  imageDiscoveryCache.set(value, { images, storedAt: Date.now() });
  imageDiscoveryWeight += value.length;
  while (
    imageDiscoveryCache.size > MARKDOWN_IMAGE_CACHE_MAX_ENTRIES ||
    imageDiscoveryWeight > MARKDOWN_IMAGE_CACHE_MAX_CHARACTERS
  ) {
    const oldest = imageDiscoveryCache.keys().next();
    if (oldest.done === true) {
      break;
    }
    imageDiscoveryCache.delete(oldest.value);
    imageDiscoveryWeight -= oldest.value.length;
  }
}

/**
 * Every image in `value` (GFM, as `marked` lexes it), in document order,
 * including images in lists, quotes, links, and table cells. A value with no
 * `![` cannot hold an image, so streaming text skips the lex. Results are
 * memoized in a bounded, TTL-expiring cache.
 */
export function findMarkdownImages(value: string): MarkdownImageRef[] {
  const cached = cachedMarkdownImages(value);
  if (cached !== undefined) {
    return [...cached];
  }
  let images: MarkdownImageRef[] = [];
  if (value.includes('![')) {
    const tokens = marked.lexer(value, { gfm: true });
    const offsets = collectImageTokenOffsets(value, tokens);
    images = collectImagesFromTokens(tokens, imageOffsetCursor(offsets));
  }
  cacheMarkdownImages(value, images);
  return [...images];
}

/**
 * The prefix state `findMarkdownImagesIncremental` reuses on a streaming
 * append. `tailStart` is the source offset where re-lexing begins: tokens
 * before it are committed in `headImages`, and the last unstable block run
 * stays in the tail because an append can still change it.
 */
export type MarkdownImagesSnapshot = {
  value: string;
  tailStart: number;
  headImages: MarkdownImageRef[];
  images: MarkdownImageRef[];
  hasDefinition: boolean;
  hasCarriageReturn: boolean;
  tailSyntax: boolean;
};

type MarkdownImagesIncrementalResult = MarkdownImageRef[] & {
  readonly images: MarkdownImageRef[];
  readonly snapshot: MarkdownImagesSnapshot;
};

// Every image or link reference definition needs a `[`, including definitions
// inside list items and blockquotes whose marker precedes the bracket. Treating
// any bracket as syntax keeps the fast path sound without parsing the suffix.
function hasImageOrDefinitionSyntax(raw: string): boolean {
  return raw.includes('[');
}

function appendedIntroducesSyntax(appended: string): boolean {
  return appended.includes('[');
}

function incrementalImageResult(
  images: readonly MarkdownImageRef[],
  snapshot: MarkdownImagesSnapshot
): MarkdownImagesIncrementalResult {
  const result = [...images];
  Object.defineProperty(result, 'images', { value: result, enumerable: false });
  Object.defineProperty(result, 'snapshot', { value: snapshot, enumerable: false });
  return result as MarkdownImagesIncrementalResult;
}

type MarkdownImagesDiscovery = {
  images: MarkdownImageRef[];
  snapshot: MarkdownImagesSnapshot;
};

// Block types that absorb a following block across a blank line. A stable head
// cannot include one that the next append might still pull into the tail.
const ABSORBING_BLOCK_TYPES = new Set(['list', 'blockquote']);

// A space token ends the block before it only when it holds nothing but spaces
// and newlines; a tab can still be pulled back into the preceding paragraph.
const STABLE_SEPARATOR = /^ *\n+$/;

function isStableSeparator(token: Token | undefined): boolean {
  return token?.type === 'space' && STABLE_SEPARATOR.test(token.raw);
}

/**
 * The index of the first token a later append can still change. The last block
 * run stays in the tail, and so does a list or blockquote that only a stable
 * separator divides from that run, because it can absorb the run once more
 * text arrives. The returned boundary is 0 or directly preceded by a stable
 * separator.
 */
function tailBoundaryIndex(tokens: readonly Token[]): number {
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
  let backedUp = true;
  while (backedUp) {
    while (start > 0 && !isStableSeparator(tokens[start - 1])) {
      start -= 1;
    }
    const absorbed =
      start >= 2 &&
      isStableSeparator(tokens[start - 1]) &&
      ABSORBING_BLOCK_TYPES.has(tokens[start - 2]?.type ?? '');
    backedUp = absorbed;
    if (absorbed) {
      start -= 2;
    }
  }
  return Math.min(start, lastNonSpace);
}

/**
 * Source offset after committing the first `boundary` tokens, or null when
 * their raws do not tile the source at `from` (marked may drop text for a
 * duplicate definition, so a raw-length sum is only usable after verification).
 */
function tiledTailStart(value: string, committed: readonly Token[], from: number): number | null {
  let offset = from;
  for (const token of committed) {
    if (offset > value.length || !value.startsWith(token.raw, offset)) {
      return null;
    }
    offset += token.raw.length;
  }
  return offset;
}

function imagesSnapshotFromTokens(
  value: string,
  tokens: TokensList,
  hasCarriageReturn: boolean
): MarkdownImagesDiscovery {
  const imageOffsets = collectImageTokenOffsets(value, tokens);
  const hasDefinition = tokensHaveDefinitions(tokens);
  if (hasDefinition || hasCarriageReturn) {
    const images = collectImagesFromTokens(tokens, imageOffsetCursor(imageOffsets));
    return {
      images,
      snapshot: {
        value,
        tailStart: value.length,
        headImages: images,
        images,
        hasDefinition,
        hasCarriageReturn,
        tailSyntax: hasImageOrDefinitionSyntax(value),
      },
    };
  }

  const boundary = tailBoundaryIndex(tokens);
  const committed = boundary === 0 ? [] : tokens.slice(0, boundary);
  const tailStart = tiledTailStart(value, committed, 0);
  if (tailStart === null) {
    // Tokens did not tile the source as expected; fall back to a full tail.
    const images = collectImagesFromTokens(tokens, imageOffsetCursor(imageOffsets));
    return {
      images,
      snapshot: {
        value,
        tailStart: 0,
        headImages: [],
        images,
        hasDefinition: false,
        hasCarriageReturn: false,
        tailSyntax: hasImageOrDefinitionSyntax(value),
      },
    };
  }
  const tail = tokens.slice(boundary);
  const offsetCursor = imageOffsetCursor(imageOffsets);
  const committedImages = collectImagesFromTokens(committed, offsetCursor);
  const tailImages = collectImagesFromTokens(tail, offsetCursor);
  const headImages = committedImages;
  const images = [...headImages, ...tailImages];
  return {
    images,
    snapshot: {
      value,
      tailStart,
      headImages,
      images,
      hasDefinition: false,
      hasCarriageReturn: false,
      tailSyntax: hasImageOrDefinitionSyntax(value.slice(tailStart)),
    },
  };
}

function fullImagesSnapshot(
  value: string,
  forceLex = false,
  hasCarriageReturn = value.includes('\r')
): MarkdownImagesDiscovery {
  if (!forceLex && !hasImageOrDefinitionSyntax(value)) {
    const images: MarkdownImageRef[] = [];
    return {
      images,
      snapshot: {
        value,
        tailStart: 0,
        headImages: [],
        images,
        hasDefinition: false,
        hasCarriageReturn,
        tailSyntax: false,
      },
    };
  }
  return imagesSnapshotFromTokens(value, lexMarkdown(value), hasCarriageReturn);
}

/**
 * The streaming form of `findMarkdownImages`. Results are identical to a full
 * marked lex of `value`, while a streaming append re-lexes only the tail from
 * the previous stable block boundary. When the tail holds no image or
 * definition syntax, a cheap scan of the appended text skips lexing altogether.
 */
export function findMarkdownImagesIncremental(
  value: string,
  previous?: MarkdownImagesSnapshot
): MarkdownImagesIncrementalResult {
  if (previous?.value === value) {
    return incrementalImageResult(previous.images, previous);
  }
  const canAppend =
    previous !== undefined &&
    value.length > previous.value.length &&
    value.startsWith(previous.value);
  const appended = canAppend ? value.slice(previous.value.length) : null;
  const appendedHasCarriageReturn = appended?.includes('\r') ?? false;

  if (canAppend && !previous.hasDefinition && appended !== null) {
    if (!previous.tailSyntax && !appendedIntroducesSyntax(appended)) {
      return incrementalImageResult(previous.images, {
        ...previous,
        value,
        hasCarriageReturn: previous.hasCarriageReturn || appendedHasCarriageReturn,
      });
    }
    if (
      !previous.hasCarriageReturn &&
      !appendedHasCarriageReturn &&
      previous.tailStart <= previous.value.length &&
      previous.tailStart >= 0
    ) {
      const suffix = value.slice(previous.tailStart);
      const tokens = lexMarkdown(suffix);
      if (!tokensHaveDefinitions(tokens)) {
        const boundary = tailBoundaryIndex(tokens);
        const committed = boundary === 0 ? [] : tokens.slice(0, boundary);
        const tailStart = tiledTailStart(value, committed, previous.tailStart);
        if (tailStart !== null) {
          const tail = tokens.slice(boundary);
          const imageOffsets = collectImageTokenOffsets(suffix, tokens, previous.tailStart);
          const offsetCursor = imageOffsetCursor(imageOffsets);
          const committedImages = collectImagesFromTokens(committed, offsetCursor);
          const tailImages = collectImagesFromTokens(tail, offsetCursor);
          const headImages = [...previous.headImages, ...committedImages];
          const images = [...headImages, ...tailImages];
          return incrementalImageResult(images, {
            value,
            tailStart,
            headImages,
            images,
            hasDefinition: false,
            hasCarriageReturn: false,
            tailSyntax: hasImageOrDefinitionSyntax(value.slice(tailStart)),
          });
        }
      }
    }
  }

  const knownCarriageReturn = canAppend
    ? previous.hasCarriageReturn || appendedHasCarriageReturn
    : undefined;
  const forceLex = canAppend && (previous.hasDefinition || previous.hasCarriageReturn);
  const full = fullImagesSnapshot(value, forceLex, knownCarriageReturn);
  return incrementalImageResult(full.images, full.snapshot);
}

/** One whole HTML image tag, or an unfinished one that runs to the end. */
const HTML_IMAGE_TAG = /<img\b(?:[^>"']|"[^"]*"|'[^']*')*(?:>|$)/gi;

/** An HTTPS URL that a markdown destination holds with no escaping. */
const PLAIN_HTTPS_URL = /^https:\/\/[^\s()<>\\|]+$/;

/** One complete HTML image tag on one line, the most a table cell can hold. */
const TABLE_IMAGE_TAG = /<img\b(?:[^>"'\n]|"[^"\n]*"|'[^'\n]*')*>/gi;

function htmlAttribute(tag: string, name: 'alt' | 'src'): string {
  const match = new RegExp(
    String.raw`\s${name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))`,
    'i'
  ).exec(tag);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? '';
}

/** The uses of one tag in source order, true where it is HTML and false in code. */
type TagUses = { inOrder: boolean[]; hasHtml: boolean };

/**
 * The image tags of a table that hold a `|`, and whether each is HTML. A table
 * escapes every `|` in its source, code included, so a code span is found by that
 * spelling, and a tag inside one is a copy in code.
 */
function pipedTableTags(table: Token): { tag: string; isHtml: boolean }[] {
  const tags = [...table.raw.matchAll(TABLE_IMAGE_TAG)].filter(([tag]) => tag.includes('|'));
  if (tags.length === 0) {
    return [];
  }
  const spans: { start: number; end: number }[] = [];
  let from = 0;
  walkTokenTree([table], token => {
    if (token.type === 'codespan') {
      const spelled = token.raw.replaceAll('|', String.raw`\|`);
      const start = table.raw.indexOf(spelled, from);
      if (start !== -1) {
        from = start + spelled.length;
        spans.push({ start, end: from });
      }
    }
  });
  // Both lists run in source order, so one walk over each is enough.
  let next = 0;
  return tags.map(match => {
    while ((spans[next]?.end ?? Number.POSITIVE_INFINITY) <= match.index) {
      next += 1;
    }
    const start = spans[next]?.start ?? Number.POSITIVE_INFINITY;
    return { tag: match[0], isHtml: start > match.index };
  });
}

/**
 * How `marked` reads every `<img>` it meets, by the tag's own text. `marked` ends
 * a table cell at a `|` inside a tag and reads the halves as text, while another
 * parser can read the tag whole, so such a tag counts as HTML too.
 */
function htmlImageTagUses(value: string): Map<string, TagUses> {
  const uses = new Map<string, TagUses>();
  const note = (tag: string, isHtml: boolean): void => {
    const known = uses.get(tag) ?? { inOrder: [], hasHtml: false };
    known.inOrder.push(isHtml);
    known.hasHtml ||= isHtml;
    uses.set(tag, known);
  };
  walkTokenTree(lexMarkdown(value), token => {
    if (token.type === 'html' || token.type === 'code' || token.type === 'codespan') {
      for (const [tag] of token.raw.matchAll(HTML_IMAGE_TAG)) {
        note(tag, token.type === 'html');
      }
    }
    if (token.type === 'table') {
      for (const { tag, isHtml } of pipedTableTags(token)) {
        note(tag, isHtml);
      }
    }
  });
  return uses;
}

/** The markdown image an HTML tag names, or its alt text without a plain HTTPS source. */
function markdownForHtmlImage(tag: string): string {
  // A `|` would end a table cell here too, so the alt text goes without it.
  const alt = escapeMarkdownText(htmlAttribute(tag, 'alt').replaceAll(/\\?\|/g, ' '));
  const src = htmlAttribute(tag, 'src');
  return PLAIN_HTTPS_URL.test(src) ? `![${alt}](${src})` : alt;
}

/**
 * Rewrites the HTML images left in a markdown run as markdown images, so the
 * gate below sees them. A table or a plain list keeps its HTML on this path, and
 * the native view gets no chance to fetch an image the reader never allowed. An
 * image with no plain HTTPS source leaves its alt text. A copy in code stays as
 * it is, and when an image cannot be told from its copies or cannot be located in
 * the source, every tag is rewritten or escaped.
 */
export function htmlImagesToMarkdown(value: string): string {
  if (!/<img\b/i.test(value)) {
    return value;
  }
  const uses = htmlImageTagUses(value);
  const copies = new Map<string, number>();
  for (const [tag] of value.matchAll(HTML_IMAGE_TAG)) {
    copies.set(tag, (copies.get(tag) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  // One pass over the source, however many tags it holds.
  const rewritten = value.replaceAll(HTML_IMAGE_TAG, tag => {
    const use = uses.get(tag);
    if (use?.hasHtml !== true) {
      return tag;
    }
    const index = seen.get(tag) ?? 0;
    seen.set(tag, index + 1);
    const isCode = copies.get(tag) === use.inOrder.length && use.inOrder[index] === false;
    return isCode ? tag : markdownForHtmlImage(tag);
  });
  if (!/<img\b/i.test(rewritten)) {
    return rewritten;
  }
  return [...htmlImageTagUses(rewritten).values()].some(use => use.hasHtml)
    ? rewritten.replaceAll(/<(?=img\b)/gi, '&lt;')
    : rewritten;
}

/**
 * One recursive pass over marked's token tree. It visits a token before its
 * children, in source order, and carries whether an ancestor link wraps the
 * current token so an image inside a link is marked without a second walk or a
 * per-token Set.
 */
function walkTokenTree(
  tokens: readonly Token[] | undefined,
  visit: (token: Token, inLink: boolean) => void,
  inLink = false
): void {
  if (tokens === undefined) {
    return;
  }
  for (const token of tokens) {
    visit(token, inLink);
    const childInLink = inLink || token.type === 'link';
    if (token.type === 'list') {
      for (const item of (token as Tokens.List).items) {
        walkTokenTree([item], visit, childInLink);
      }
    } else if (token.type === 'table') {
      const table = token as Tokens.Table;
      for (const cell of table.header) {
        walkTokenTree(cell.tokens, visit, childInLink);
      }
      for (const row of table.rows) {
        for (const cell of row) {
          walkTokenTree(cell.tokens, visit, childInLink);
        }
      }
    } else {
      const childTokens = (token as { tokens?: Token[] }).tokens;
      if (Array.isArray(childTokens)) {
        walkTokenTree(childTokens, visit, childInLink);
      }
    }
  }
}

function tokensHaveDefinitions(tokens: TokensList): boolean {
  if (Object.keys(tokens.links).length > 0) {
    return true;
  }
  return tokens.some(token => token.type === 'def');
}

type ImageOffsetCursor = {
  positions: Map<string, number[]>;
  used: Map<string, number>;
};

function imageOffsetCursor(positions: Map<string, number[]> | null): ImageOffsetCursor | undefined {
  return positions === null ? undefined : { positions, used: new Map() };
}

type TokenSourceSlice = { text: string; offset: number };

/**
 * Walks the token tree in source order, locating each token's raw slice in its
 * parent's raw slice. Every image token then carries its exact source offset,
 * so the gate can tell real images from literal copies without probing the
 * document once per occurrence. Returns null when the tree does not expose a
 * source slice it can map (for example, a multiline quoted image whose raw
 * drops the quote markers), leaving the bounded probe fallback intact.
 */
type ImageOffsetWalk = {
  slice: TokenSourceSlice;
  cursor: { at: number };
  offsets: Map<string, number[]>;
  contiguous: boolean;
};

function collectImageTokenOffsetsFromSiblings(
  tokens: readonly Token[],
  walk: ImageOffsetWalk
): boolean {
  const { slice: parent, cursor, offsets, contiguous } = walk;
  for (const token of tokens) {
    const raw = token.raw;
    let found = cursor.at;
    if (raw.length > 0) {
      if (contiguous) {
        found = parent.text.startsWith(raw, cursor.at) ? cursor.at : -1;
      } else {
        found = parent.text.indexOf(raw, cursor.at);
      }
      if (found === -1) {
        return false;
      }
      cursor.at = found + raw.length;
    }
    const slice: TokenSourceSlice = { text: raw, offset: parent.offset + found };
    if (token.type === 'image') {
      const positions = offsets.get(raw) ?? [];
      positions.push(slice.offset);
      offsets.set(raw, positions);
    }
    if (
      !collectImageTokenOffsetsFromChildren(token, {
        slice,
        cursor: { at: 0 },
        offsets,
        contiguous: false,
      })
    ) {
      return false;
    }
  }
  return true;
}

function collectImageTokenOffsetsFromChildren(token: Token, walk: ImageOffsetWalk): boolean {
  if (token.type === 'list') {
    return collectImageTokenOffsetsFromSiblings((token as Tokens.List).items, walk);
  }
  if (token.type === 'table') {
    const table = token as Tokens.Table;
    for (const cell of table.header) {
      if (!collectImageTokenOffsetsFromSiblings(cell.tokens, walk)) {
        return false;
      }
    }
    for (const row of table.rows) {
      for (const cell of row) {
        if (!collectImageTokenOffsetsFromSiblings(cell.tokens, walk)) {
          return false;
        }
      }
    }
    return true;
  }
  const childTokens = (token as { tokens?: Token[] }).tokens;
  if (Array.isArray(childTokens)) {
    return collectImageTokenOffsetsFromSiblings(childTokens, walk);
  }
  return true;
}

function collectImageTokenOffsets(
  value: string,
  tokens: readonly Token[],
  baseOffset = 0
): Map<string, number[]> | null {
  const offsets = new Map<string, number[]>();
  if (!value.includes('![')) {
    return offsets;
  }
  const mapped = collectImageTokenOffsetsFromSiblings(tokens, {
    slice: { text: value, offset: baseOffset },
    cursor: { at: 0 },
    offsets,
    contiguous: true,
  });
  return mapped ? offsets : null;
}

function collectImagesFromTokens(
  tokens: readonly Token[],
  offsetCursor?: ImageOffsetCursor
): MarkdownImageRef[] {
  const images: MarkdownImageRef[] = [];
  walkTokenTree(tokens, (token, inLink) => {
    if (token.type === 'image') {
      const image = token as Tokens.Image;
      const ref: MarkdownImageRef = { href: image.href, alt: image.text, raw: image.raw, inLink };
      if (offsetCursor !== undefined) {
        const positions = offsetCursor.positions.get(image.raw);
        const index = offsetCursor.used.get(image.raw) ?? 0;
        const offset = positions?.[index];
        if (offset !== undefined) {
          setImageSourceOffset(ref, offset);
        }
        if (positions !== undefined) {
          offsetCursor.used.set(image.raw, index + 1);
        }
      }
      images.push(ref);
    }
  });
  return images;
}

function collectImages(tokens: TokensList): MarkdownImageRef[] {
  return collectImagesFromTokens(tokens);
}

/**
 * Whether the native view may fetch the image: HTTPS only, and only once the
 * reader confirmed this URI or trusts its host (`markdown-image-confirm`).
 */
export function isMarkdownImageDisplayable(href: string): boolean {
  return classifyMarkdownImageUri(href) === 'https' && isMarkdownImageLoadAllowed(href);
}

/** The image URI behind a gated image's "Load" link, or null for any other link. */
export function parseImageLoadUrl(url: string): string | null {
  if (!url.startsWith(IMAGE_LOAD_SCHEME)) {
    return null;
  }
  try {
    return decodeURIComponent(url.slice(IMAGE_LOAD_SCHEME.length));
  } catch {
    return null;
  }
}

function escapeMarkdownText(text: string): string {
  return text.replaceAll(/\s+/g, ' ').replaceAll(/[\\`*_[\]<>!#~|()&]/g, String.raw`\$&`);
}

/**
 * Percent-encoded link destination for an image URL, or null when the URL holds
 * a lone surrogate and cannot be encoded. `image.href` comes from rendered
 * markdown, so encoding it must not raise.
 */
function imageLoadDestination(href: string): string | null {
  try {
    return encodeURIComponent(href).replaceAll('(', '%28').replaceAll(')', '%29');
  } catch {
    return null;
  }
}

function gatedImageMarkdown(image: MarkdownImageRef, t: TFunction): string {
  const host = formatTrustedImageHost(image.href);
  const prefix = image.alt.trim() ? `${image.alt.trim()} · ` : '';
  if (classifyMarkdownImageUri(image.href) !== 'https') {
    // http and data URIs never load, matching the HTML image chip.
    const label = host
      ? `${host} · ${t('agentChat.markdownImage.httpsOnly')}`
      : t('agentChat.markdownImage.httpsOnly');
    return escapeMarkdownText(prefix + label);
  }
  const load = host
    ? t('agentChat.markdownImage.loadWithHost', { host })
    : t('agentChat.markdownImage.load');
  if (image.inLink) {
    // The outer link keeps working; a nested link would split it.
    return escapeMarkdownText(prefix + (host ?? t('agentChat.markdownImage.httpsOnly')));
  }
  const destination = imageLoadDestination(image.href);
  if (destination === null) {
    // A URL that cannot be percent-encoded has no load link to offer.
    return escapeMarkdownText(prefix + (host ?? t('agentChat.markdownImage.httpsOnly')));
  }
  return `[${escapeMarkdownText(prefix + load)}](${IMAGE_LOAD_SCHEME}${destination})`;
}

/**
 * Whole-value lexes one gate pass may spend telling images from literal copies.
 * Past it every copy is rewritten, and every other pass over the value is a
 * single traversal, so crafted repetition cannot stall a render.
 */
const MAX_IMAGE_PROBES = 8;

/** The complete original image discovery, for the exact source value it names. */
type MarkdownImageDiscovery = {
  value: string;
  images: readonly MarkdownImageRef[];
};

type MarkdownImageVerificationState = {
  sourceValue: string;
  candidate: string;
  result: string;
  snapshot: MarkdownImagesSnapshot;
  blocked: readonly MarkdownImageRef[];
};

/**
 * Per-message holder for streaming verification. The mounted markdown view
 * owns one and drops it when it unmounts; the module keeps no streaming state.
 */
export type MarkdownImageGateVerification = {
  previous?: MarkdownImageVerificationState;
};

type MarkdownImageGateOptions = {
  /** The caller's complete discovery of `value`, when it belongs to that value. */
  discovery?: MarkdownImageDiscovery;
  /** Local streaming state this call may reuse and update. */
  verification?: MarkdownImageGateVerification;
};

function sameBlockedImages(
  previous: readonly MarkdownImageRef[],
  current: readonly MarkdownImageRef[]
): boolean {
  if (previous.length !== current.length) {
    return false;
  }
  for (let index = 0; index < previous.length; index += 1) {
    const before = previous[index];
    const after = current[index];
    if (
      before !== after &&
      (before === undefined ||
        after === undefined ||
        before.raw !== after.raw ||
        before.href !== after.href ||
        before.alt !== after.alt ||
        before.inLink !== after.inLink)
    ) {
      return false;
    }
  }
  return true;
}

function originalImageHrefs(value: string, options?: MarkdownImageGateOptions): Set<string> {
  const discovery = options?.discovery;
  const images = discovery?.value === value ? discovery.images : collectImages(lexMarkdown(value));
  return new Set(images.map(image => image.href));
}

/**
 * The rewrite, once no blocked image is left in it. An image `marked` spells
 * differently from the source (a decoded escape in its URL) survives a textual
 * replacement, and then every image in the value is written out as text. An
 * image whose href is not one the original value held (nor a load scheme) is
 * also written out as text, since a replacement can reshape a URL into a new
 * fetchable one.
 */
// eslint-disable-next-line max-params -- mirrors the gate's value, rewrite, blocked-image and local-state inputs
function withoutBlockedImages(
  value: string,
  rewritten: string,
  blocked: readonly MarkdownImageRef[],
  options?: MarkdownImageGateOptions
): string {
  const verification = options?.verification;
  if (!rewritten.includes('![')) {
    if (verification !== undefined) {
      verification.previous = undefined;
    }
    return rewritten;
  }
  const previous = verification?.previous;
  const reuse =
    previous !== undefined &&
    previous.result === previous.candidate &&
    value.length > previous.sourceValue.length &&
    value.startsWith(previous.sourceValue) &&
    rewritten.length > previous.candidate.length &&
    rewritten.startsWith(previous.candidate) &&
    !previous.snapshot.hasDefinition &&
    !previous.snapshot.hasCarriageReturn &&
    !value.includes('\r', previous.sourceValue.length) &&
    !rewritten.includes('\r', previous.candidate.length) &&
    sameBlockedImages(previous.blocked, blocked);
  const discovery = reuse
    ? findMarkdownImagesIncremental(rewritten, previous.snapshot)
    : findMarkdownImagesIncremental(rewritten);
  const remaining = discovery.images;
  const escape = (): string => {
    if (verification !== undefined) {
      verification.previous = undefined;
    }
    return rewritten.replaceAll('![', String.raw`!\[`);
  };
  const hrefs = new Set(blocked.map(image => image.href));
  if (remaining.some(image => hrefs.has(image.href))) {
    return escape();
  }
  const needsAllowCheck = remaining.some(image => !image.href.startsWith(IMAGE_LOAD_SCHEME));
  if (needsAllowCheck) {
    const allowed = originalImageHrefs(value, options);
    if (
      remaining.some(image => !image.href.startsWith(IMAGE_LOAD_SCHEME) && !allowed.has(image.href))
    ) {
      return escape();
    }
  }
  if (verification !== undefined) {
    verification.previous = {
      sourceValue: value,
      candidate: rewritten,
      result: rewritten,
      snapshot: discovery.snapshot,
      blocked,
    };
  }
  return rewritten;
}

function positionsMatchOccurrences(all: readonly number[], positions: readonly number[]): boolean {
  let index = 0;
  let previous = -1;
  for (const at of positions) {
    if (at <= previous) {
      return false;
    }
    while (index < all.length && (all[index] ?? -1) < at) {
      index += 1;
    }
    if (all[index] !== at) {
      return false;
    }
    previous = at;
    index += 1;
  }
  return true;
}

/**
 * Rewrites every image in `blocked` so the native markdown view never fetches
 * it: HTTPS images become a "Load" link (see `parseImageLoadUrl`), http and
 * data images an "HTTPS images only" note. A copy of the image syntax that
 * `marked` reads as literal text (code, an escaped `\!`) is left alone while the
 * probe budget lasts. If a copy cannot be located, every copy is rewritten and
 * its URL is replaced so it still never loads.
 */
// eslint-disable-next-line max-params -- preserves the public gate API with optional per-message verification state
export function gateMarkdownImages(
  value: string,
  blocked: readonly MarkdownImageRef[],
  t: TFunction,
  options?: MarkdownImageGateOptions
): string {
  if (blocked.length === 0) {
    if (options?.verification !== undefined) {
      options.verification.previous = undefined;
    }
    return value;
  }
  const byRaw = new Map<
    string,
    { image: MarkdownImageRef; count: number; positions: number[]; positioned: boolean }
  >();
  for (const image of blocked) {
    const entry = byRaw.get(image.raw);
    const offset = imageSourceOffset(image);
    // A linked copy wins: plain text is safe both inside and outside a link.
    if (entry === undefined) {
      byRaw.set(image.raw, {
        image,
        count: 1,
        positions: offset === undefined ? [] : [offset],
        positioned: offset !== undefined,
      });
    } else {
      entry.image = !image.inLink ? entry.image : image;
      entry.count += 1;
      if (entry.positioned && offset !== undefined) {
        entry.positions.push(offset);
      } else {
        entry.positioned = false;
      }
    }
  }
  const edits: { start: number; end: number; text: string }[] = [];
  const unfoundHrefs: string[] = [];
  const buckets = locateOccurrences(value, [...byRaw.keys()]);
  let probesLeft = MAX_IMAGE_PROBES;
  for (const [raw, { image, count, positions, positioned }] of byRaw) {
    const all = occurrences(buckets.get(raw) ?? [], raw.length);
    // With no more copies than images every copy is an image. Otherwise, while
    // the budget lasts, tell images from literal text: a real image's discovery
    // offset identifies it directly, and without one the bounded lexer probe
    // swaps the copy's `!` for a letter (which turns a real image into a link
    // and changes nothing else, so the image count drops only for a real copy).
    // The probe lexes uncached so it never evicts real values from the parse
    // cache. Without budget every copy is rewritten, as before.
    const withinProbeWindow = all.length > count && all.length <= probesLeft;
    const known =
      withinProbeWindow &&
      positioned &&
      positions.length === count &&
      positionsMatchOccurrences(all, positions);
    const probe = withinProbeWindow && !known;
    let images = all;
    if (known) {
      images = positions;
    } else if (probe) {
      probesLeft -= all.length;
      images = all.filter(at => {
        const probed = `${value.slice(0, at)}x${value.slice(at + 1)}`;
        const left = collectImages(marked.lexer(probed, { gfm: true }));
        return left.filter(other => other.raw === raw).length < count;
      });
    }
    const located = images.length >= count;
    if (!located) {
      unfoundHrefs.push(image.href);
    }
    const text = gatedImageMarkdown(image, t);
    for (const at of located ? images : all) {
      edits.push({ start: at, end: at + raw.length, text });
    }
  }
  edits.sort((a, b) => a.start - b.start);
  let rewritten = '';
  let cursor = 0;
  for (const edit of edits) {
    // An overlapping edit sits inside an earlier image's escaped alt text.
    if (edit.start >= cursor) {
      rewritten += value.slice(cursor, edit.start) + edit.text;
      cursor = edit.end;
    }
  }
  rewritten += value.slice(cursor);
  // One href can go unfound many times; its first appearance decides its place.
  const hrefs = [...new Set(unfoundHrefs)];
  if (hrefs.length === 0) {
    return withoutBlockedImages(value, rewritten, blocked, options);
  }
  if (hrefsRewriteIndependently(hrefs)) {
    const onePass = substituteImageLoadLinks(rewritten, hrefs);
    if (onePass !== null) {
      return withoutBlockedImages(value, onePass, blocked, options);
    }
  }
  // The guarded path keeps one pass per report, duplicates included: an href
  // that overlaps the load scheme can be spelled out again by an earlier
  // replacement, so each reported copy gets the pass it had before.
  for (const href of unfoundHrefs) {
    rewritten = rewritten.replaceAll(href, IMAGE_LOAD_SCHEME);
  }
  return withoutBlockedImages(value, rewritten, blocked, options);
}
