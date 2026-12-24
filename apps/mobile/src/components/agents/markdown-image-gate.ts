/* eslint-disable max-lines -- the single-pass trie matcher, span mapping and post-rewrite neutralizer stay together so the gate's invariants are auditable in one file. */
import { type TFunction } from 'i18next';
import { marked, type Token, type Tokens, type TokensList } from 'marked';

import { formatTrustedImageHost } from '@/lib/hooks/use-trusted-image-hosts';

import { scanMarkdownCode } from './markdown-html-scan';
import { isMarkdownImageLoadAllowed } from './markdown-image-confirm';
import { lexMarkdown } from './markdown-parse-cache';

/**
 * Destination of the "Load" link that stands in for a gated image. The native
 * markdown view never fetches it; `MarkdownEnriched` turns a press on it into
 * the image-trust dialog.
 */
const IMAGE_LOAD_SCHEME = 'kilo-image-load:';

export type MarkdownImageRef = {
  href: string;
  alt: string;
  /** The image syntax exactly as the source spells it. */
  raw: string;
  /** Inside a link: a nested "Load" link would break the outer one. */
  inLink: boolean;
};

/**
 * Every image in `value` (GFM, as `marked` lexes it), in document order,
 * including images in lists, quotes, links, and table cells. A value with no
 * `![` cannot hold an image, so streaming text skips the lex.
 */
export function findMarkdownImages(value: string): MarkdownImageRef[] {
  return value.includes('![') ? collectImages(lexMarkdown(value)) : [];
}

function collectImages(tokens: TokensList): MarkdownImageRef[] {
  const linked = new Set<Token>();
  const images: MarkdownImageRef[] = [];
  // `walkTokens` returns the async-extension promises; none are registered.
  void marked.walkTokens(tokens, token => {
    if (token.type === 'link') {
      void marked.walkTokens((token as Tokens.Link).tokens, child => {
        linked.add(child);
      });
    }
    if (token.type === 'image') {
      const image = token as Tokens.Image;
      images.push({ href: image.href, alt: image.text, raw: image.raw, inLink: linked.has(token) });
    }
  });
  return images;
}

/**
 * Whether the native view may fetch the image: HTTPS only, and only once the
 * reader confirmed this URI or trusts its host (`markdown-image-confirm`).
 */
export function isMarkdownImageDisplayable(href: string): boolean {
  return href.startsWith('https://') && isMarkdownImageLoadAllowed(href);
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

/** Whether the character at `at` is preceded by an odd run of backslashes. */
function isEscaped(value: string, at: number): boolean {
  let backslashes = 0;
  for (let index = at - 1; index >= 0 && value.charAt(index) === '\\'; index -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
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
  if (!image.href.startsWith('https://')) {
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

/** One character per edge; `key` marks the end of the key spelled by the path. */
type TrieNode = { children: Map<string, TrieNode>; key: string | null };

/** A half-open source span in the value being rewritten. */
type SourceSpan = { start: number; end: number };

/** Canonical text plus the source span each of its code units came from. */
type CanonicalText = { text: string; starts: number[]; ends: number[] };

function buildTrie(keys: readonly string[]): TrieNode {
  const root: TrieNode = { children: new Map(), key: null };
  for (const key of keys) {
    let node = root;
    // Code units, not code points: the walk over the value reads single units.
    for (let index = 0; index < key.length; index += 1) {
      const char = key.charAt(index);
      let child = node.children.get(char);
      if (child === undefined) {
        child = { children: new Map(), key: null };
        node.children.set(char, child);
      }
      node = child;
    }
    node.key = key;
  }
  return root;
}

type CanonicalMode = 'canonical' | 'literal';

type CanonicalWriter = {
  mode: CanonicalMode;
  chars: string[];
  starts: number[];
  ends: number[];
  push(char: string, start: number, end: number): void;
};

function appendBackslashRun(writer: CanonicalWriter, value: string, at: number): number {
  let runEnd = at;
  while (value.charAt(runEnd) === '\\') {
    runEnd += 1;
  }
  const runLength = runEnd - at;
  // A table row's odd pipe escape loses its escaping backslash before the cell
  // is lexed, so fold only that pair; the remaining run is even and
  // canonicalizing it again leaves it unchanged.
  const foldPipe =
    writer.mode === 'canonical' && runLength % 2 === 1 && value.charAt(runEnd) === '|';
  const slashEnd = foldPipe ? runEnd - 1 : runEnd;
  for (let index = at; index < slashEnd; index += 1) {
    writer.push('\\', index, index + 1);
  }
  if (foldPipe) {
    writer.push('|', runEnd - 1, runEnd + 1);
    return runEnd + 1;
  }
  return runEnd;
}

function isContainerPrefix(char: string): boolean {
  return char === ' ' || char === '\t' || char === '>';
}

/**
 * Normalized form for comparing `marked` token source with the original
 * markdown: line endings become `\n`, NUL becomes U+FFFD in canonical mode, and
 * container prefixes (indentation and blockquote markers) at line starts are
 * dropped. Canonical mode also folds a pipe escape into its even backslash run
 * so a table row and its lexed token agree; literal mode keeps the escape
 * spelling so coincident raw spellings can still be told apart. `starts`/`ends`
 * map every canonical code unit back to the exact source span it covers.
 */
function canonicalizeText(value: string, mode: CanonicalMode = 'canonical'): CanonicalText {
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  const writer: CanonicalWriter = {
    mode,
    chars,
    starts,
    ends,
    push(char: string, start: number, end: number): void {
      chars.push(char);
      starts.push(start);
      ends.push(end);
    },
  };
  let atLineStart = true;
  let at = 0;
  while (at < value.length) {
    const char = value.charAt(at);
    if (atLineStart && isContainerPrefix(char)) {
      at += 1;
    } else if (char === '\r' || char === '\n') {
      const end = char === '\r' && value.charAt(at + 1) === '\n' ? at + 2 : at + 1;
      writer.push('\n', at, end);
      at = end;
      atLineStart = true;
    } else if (char === '\\') {
      at = appendBackslashRun(writer, value, at);
      atLineStart = false;
    } else if (char === '\u0000') {
      writer.push(mode === 'canonical' ? '\uFFFD' : char, at, at + 1);
      at += 1;
      atLineStart = false;
    } else {
      writer.push(char, at, at + 1);
      at += 1;
      atLineStart = false;
    }
  }
  return { text: chars.join(''), starts, ends };
}

function canonicalizeKey(key: string): string {
  return canonicalizeText(key).text;
}

function literalizeKey(key: string): string {
  return canonicalizeText(key, 'literal').text;
}

function appendToKeyMap(map: Map<string, string[]>, key: string, value: string): void {
  const values = map.get(key);
  if (values) {
    values.push(value);
  } else {
    map.set(key, [value]);
  }
}

type OccurrenceLookup = {
  value: string;
  exactRaws: ReadonlySet<string>;
  rawByLiteral: ReadonlyMap<string, string[]>;
  rawsByCanonical: ReadonlyMap<string, string[]>;
};

/**
 * The raw key whose spelling best matches the source copy a canonical match
 * covers. Exact spellings win, then spellings equal once prefixes and line
 * endings are normalized, then the unescaped table form, so coincident canonical
 * groups stay split without expanding every match across every raw.
 */
function resolveOccurrenceRaw(
  lookup: OccurrenceLookup,
  span: SourceSpan,
  canonical: string
): string | null {
  const exact = lookup.value.slice(span.start, span.end);
  if (lookup.exactRaws.has(exact)) {
    return exact;
  }
  const literalMatches = lookup.rawByLiteral.get(literalizeKey(exact));
  if (literalMatches?.[0] !== undefined) {
    return literalMatches[0];
  }
  const tableMatches = lookup.rawByLiteral.get(canonical);
  if (tableMatches?.[0] !== undefined) {
    return tableMatches[0];
  }
  return lookup.rawsByCanonical.get(canonical)?.[0] ?? null;
}

/**
 * Every occurrence of every raw in `value`, overlapping ones included, from one
 * left-to-right traversal: a bucket per raw, ascending, with a restart per raw
 * avoided. A key that ends inside a longer key's path still gets its own hits.
 * Matching runs over canonical text so container prefixes, line endings, and
 * table pipe escapes map back to exact source spans, while each match is
 * assigned to at most one raw spelling.
 */
function locateOccurrences(value: string, raws: readonly string[]): Map<string, SourceSpan[]> {
  const buckets = new Map<string, SourceSpan[]>();
  const exactRaws = new Set<string>();
  const rawByLiteral = new Map<string, string[]>();
  const rawsByCanonical = new Map<string, string[]>();
  for (const raw of raws) {
    if (!buckets.has(raw)) {
      buckets.set(raw, []);
      exactRaws.add(raw);
      appendToKeyMap(rawsByCanonical, canonicalizeKey(raw), raw);
      appendToKeyMap(rawByLiteral, literalizeKey(raw), raw);
    }
  }
  if (rawsByCanonical.size === 0) {
    return buckets;
  }
  const root = buildTrie([...rawsByCanonical.keys()]);
  const source = canonicalizeText(value);
  const lookup: OccurrenceLookup = { value, exactRaws, rawByLiteral, rawsByCanonical };
  for (let start = 0; start < source.text.length; start += 1) {
    let node = root.children.get(source.text.charAt(start));
    let last = start;
    while (node !== undefined) {
      if (node.key !== null) {
        const span = {
          start: source.starts[start] ?? start,
          end: source.ends[last] ?? last + 1,
        };
        const chosen = resolveOccurrenceRaw(lookup, span, node.key);
        if (chosen !== null) {
          buckets.get(chosen)?.push(span);
        }
      }
      last += 1;
      node = node.children.get(source.text.charAt(last));
    }
  }
  return buckets;
}

/**
 * `indexOf` restarts at the end of the copy it just kept, so a candidate that
 * overlaps it is skipped: keep only the hits at or past the previous copy's end.
 */
function occurrences(candidates: readonly SourceSpan[]): SourceSpan[] {
  const found: SourceSpan[] = [];
  let cursor = 0;
  for (const span of candidates) {
    if (span.start >= cursor) {
      found.push(span);
      cursor = span.end;
    }
  }
  return found;
}

/**
 * Whether a match of `href` can only exist across an emitted load scheme: its
 * last characters are the scheme's first ones, or its first characters are the
 * scheme's last ones, so the copy spans the seam the replacement makes.
 */
function crossesImageLoadScheme(href: string): boolean {
  for (let length = 1; length < href.length && length <= IMAGE_LOAD_SCHEME.length; length += 1) {
    if (IMAGE_LOAD_SCHEME.startsWith(href.slice(href.length - length))) {
      return true;
    }
    if (IMAGE_LOAD_SCHEME.endsWith(href.slice(0, length))) {
      return true;
    }
  }
  return false;
}

/**
 * Whether the hrefs can share one left-to-right pass. Replacing them one at a
 * time differs whenever a pass changes what a later href still sees: one href
 * occurring inside another, a copy that only exists across an emitted scheme,
 * or two hrefs matching the same characters. Those keep the sequential loop;
 * everything else is independent of the order.
 *
 * A copy that only exists across an emitted scheme is any href that overlaps
 * the scheme text: inside it, crossing either end of it, or spanning the whole
 * of it — two adjacent replacements can spell out a href that holds the scheme
 * twice.
 */
function hrefsRewriteIndependently(hrefs: readonly string[]): boolean {
  if (
    hrefs.some(
      href =>
        IMAGE_LOAD_SCHEME.includes(href) ||
        href.includes(IMAGE_LOAD_SCHEME) ||
        crossesImageLoadScheme(href)
    )
  ) {
    return false;
  }
  // One href inside another is a trie walk, not a rescan per pair: the trie
  // holds every href, so walking an href from each of its starts meets a
  // terminal only where another href begins inside it.
  const root = buildTrie(hrefs);
  return !hrefs.some(href => holdsAnotherHref(href, root));
}

/** Whether `href` spells a different href starting at any of its characters. */
function holdsAnotherHref(href: string, root: TrieNode): boolean {
  for (let start = 0; start < href.length; start += 1) {
    let node = root.children.get(href.charAt(start));
    let end = start;
    while (node !== undefined) {
      // At the walk's first character only a shorter prefix href closes here;
      // from any later character, every terminal is another href inside this one.
      if (node.key !== null && (node.key !== href || start > 0)) {
        return true;
      }
      end += 1;
      node = node.children.get(href.charAt(end));
    }
  }
  return false;
}

/** The href spelled at `at`, or null; independent hrefs allow no other choice. */
function hrefAt(value: string, at: number, root: TrieNode): string | null {
  let node = root.children.get(value.charAt(at));
  let end = at;
  while (node?.key === null) {
    end += 1;
    node = node.children.get(value.charAt(end));
  }
  return node === undefined ? null : node.key;
}

/**
 * One pass that stands in for a `replaceAll` per href: where an href starts,
 * emit the load scheme in its place. Null when a copy of another href overlaps
 * one already taken, which only the order of the sequential loop can settle.
 */
function substituteImageLoadLinks(value: string, hrefs: readonly string[]): string | null {
  const root = buildTrie(hrefs);
  const parts: string[] = [];
  let copied = 0;
  let at = 0;
  let covered = 0;
  let covering: string | null = null;
  while (at < value.length) {
    const match = hrefAt(value, at, root);
    // `replaceAll` skips a copy overlapping the one it already replaced, but a
    // copy of another href leaves the outcome to the order of the sequential
    // loop.
    if (match !== null && at < covered && match !== covering) {
      return null;
    }
    if (match !== null && at >= covered) {
      parts.push(value.slice(copied, at), IMAGE_LOAD_SCHEME);
      covered = at + match.length;
      copied = covered;
      covering = match;
    }
    // One character at a time: another href may start inside the copy just taken.
    at += 1;
  }
  parts.push(value.slice(copied));
  return parts.join('');
}

function imageSignature(image: MarkdownImageRef): string {
  return `${image.inLink ? '1' : '0'}\u0000${image.raw}\u0000${image.href}`;
}

type RemainingImageToken = { image: MarkdownImageRef; allowed: boolean };

type ImageProbe = { value: string; raw: string; needed: number };

/**
 * Whether swapping this candidate's `!` for a letter removes a parsed image of
 * `raw` from the value. A literal copy leaves the parsed image count unchanged.
 */
function probeImageCandidate(probe: ImageProbe, span: SourceSpan): boolean {
  const probed = `${probe.value.slice(0, span.start)}x${probe.value.slice(span.start + 1)}`;
  const left = collectImages(marked.lexer(probed, { gfm: true }));
  let remaining = 0;
  for (const image of left) {
    if (image.raw === probe.raw) {
      remaining += 1;
    }
  }
  return remaining < probe.needed;
}

function containsPosition(spans: readonly SourceSpan[], at: number): boolean {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const span = spans[middle];
    if (span === undefined) {
      return false;
    }
    if (at < span.start) {
      high = middle - 1;
    } else if (at >= span.end) {
      low = middle + 1;
    } else {
      return true;
    }
  }
  return false;
}

/**
 * Exact source spans for the images still parsed in a rewritten value, paired
 * with their tokens in document order. Copies that are escaped or read as code
 * are filtered without probing; when a raw occurs more often than its tokens,
 * the bounded probe still tells the parsed images from literal copies.
 */
function locateRemainingTokenSpans(
  value: string,
  tokens: readonly RemainingImageToken[]
): (SourceSpan | null)[] {
  const spans: (SourceSpan | null)[] = tokens.map(() => null);
  const indicesByRaw = new Map<string, number[]>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token !== undefined) {
      const indices = indicesByRaw.get(token.image.raw);
      if (indices) {
        indices.push(index);
      } else {
        indicesByRaw.set(token.image.raw, [index]);
      }
    }
  }
  const buckets = locateOccurrences(value, [...indicesByRaw.keys()]);
  let probesLeft = MAX_IMAGE_PROBES;
  for (const [raw, indices] of indicesByRaw) {
    const needed = indices.length;
    const candidates = occurrences(buckets.get(raw) ?? []).filter(
      span => !isEscaped(value, span.start)
    );
    if (candidates.length === needed) {
      for (let index = 0; index < needed; index += 1) {
        const tokenIndex = indices[index];
        const span = candidates[index];
        if (tokenIndex !== undefined && span !== undefined) {
          spans[tokenIndex] = span;
        }
      }
    } else if (candidates.length > needed) {
      const chosen: SourceSpan[] = [];
      const probe: ImageProbe = { value, raw, needed };
      for (const span of candidates) {
        if (chosen.length >= needed || probesLeft <= 0) {
          break;
        }
        probesLeft -= 1;
        if (probeImageCandidate(probe, span)) {
          chosen.push(span);
        }
      }
      for (let index = 0; index < chosen.length; index += 1) {
        const tokenIndex = indices[index];
        const span = chosen[index];
        if (tokenIndex !== undefined && span !== undefined) {
          spans[tokenIndex] = span;
        }
      }
    } else {
      for (let index = 0; index < candidates.length; index += 1) {
        const tokenIndex = indices[index];
        const span = candidates[index];
        if (tokenIndex !== undefined && span !== undefined) {
          spans[tokenIndex] = span;
        }
      }
    }
  }
  return spans;
}

function keepsAllowedImages(
  images: readonly MarkdownImageRef[],
  allowed: ReadonlyMap<string, number>
): boolean {
  if (allowed.size === 0) {
    return true;
  }
  const counts = new Map<string, number>();
  for (const image of images) {
    const key = imageSignature(image);
    if (allowed.has(key)) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  for (const [key, expected] of allowed) {
    if ((counts.get(key) ?? 0) < expected) {
      return false;
    }
  }
  return true;
}

type FallbackOpenerScan = {
  value: string;
  claimedSpans: readonly SourceSpan[];
  allowed: ReadonlyMap<string, number>;
  totalImages: number;
};

/**
 * Whether replacing the `!` at `at` removes a non-allowed image while leaving
 * every allowed image parsed.
 */
function isFallbackOpener(scan: FallbackOpenerScan, at: number): boolean {
  const probed = `${scan.value.slice(0, at)}x${scan.value.slice(at + 1)}`;
  const left = collectImages(marked.lexer(probed, { gfm: true }));
  return left.length < scan.totalImages && keepsAllowedImages(left, scan.allowed);
}

/**
 * Openers left when a residual image could not be tied to a token span: prefer
 * candidates outside protected and code ranges, and probe each candidate when
 * the budget allows so literal copies in text, links, or HTML stay untouched.
 */
function findFallbackOpeners(scan: FallbackOpenerScan): number[] {
  const { value, claimedSpans } = scan;
  const claimedRanges = [...claimedSpans].sort((a, b) => a.start - b.start);
  const codeRanges = scanMarkdownCode(value);
  const positions: number[] = [];
  let probesLeft = MAX_IMAGE_PROBES;
  let at = value.indexOf('![');
  while (at !== -1) {
    if (
      !containsPosition(claimedRanges, at) &&
      !containsPosition(codeRanges, at + 1) &&
      !isEscaped(value, at)
    ) {
      if (probesLeft > 0) {
        probesLeft -= 1;
        if (isFallbackOpener(scan, at)) {
          positions.push(at);
        }
      } else {
        positions.push(at);
      }
    }
    at = value.indexOf('![', at + 2);
  }
  return positions;
}

/**
 * Last line of defense after the targeted rewrite: if any image that was not
 * originally allowed still parses in `rewritten`, neutralize only those parsed
 * openers so no fetchable gated image reaches the native renderer. Allowed
 * images keep their exact source spans and stay displayable.
 */
function neutralizeRemainingImages(
  original: string,
  rewritten: string,
  blocked: readonly MarkdownImageRef[]
): string {
  if (!rewritten.includes('![')) {
    return rewritten;
  }
  // Derived text stays out of the shared parse cache so gate passes do not
  // evict the source values the cache keeps.
  const remaining = collectImages(marked.lexer(rewritten, { gfm: true }));
  if (remaining.length === 0) {
    return rewritten;
  }
  const blockedCounts = new Map<string, number>();
  for (const image of blocked) {
    const key = imageSignature(image);
    blockedCounts.set(key, (blockedCounts.get(key) ?? 0) + 1);
  }
  const allowedCounts = new Map<string, number>();
  for (const image of collectImages(lexMarkdown(original))) {
    const key = imageSignature(image);
    const blockedCount = blockedCounts.get(key) ?? 0;
    if (blockedCount > 0) {
      if (blockedCount === 1) {
        blockedCounts.delete(key);
      } else {
        blockedCounts.set(key, blockedCount - 1);
      }
    } else {
      allowedCounts.set(key, (allowedCounts.get(key) ?? 0) + 1);
    }
  }
  const remainingAllowed = new Map(allowedCounts);
  const tokens: RemainingImageToken[] = [];
  let hasUnblockedReplacement = false;
  for (const image of remaining) {
    const key = imageSignature(image);
    const count = remainingAllowed.get(key) ?? 0;
    if (count > 0) {
      remainingAllowed.set(key, count - 1);
      tokens.push({ image, allowed: true });
    } else {
      hasUnblockedReplacement = true;
      tokens.push({ image, allowed: false });
    }
  }
  if (!hasUnblockedReplacement) {
    return rewritten;
  }
  const tokenSpans = locateRemainingTokenSpans(rewritten, tokens);
  const escapePositions: number[] = [];
  const claimedSpans: SourceSpan[] = [];
  const allowedInRemaining = new Map<string, number>();
  let unmatchedUnblocked = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const span = tokenSpans[index];
    if (token !== undefined) {
      if (token.allowed) {
        if (span !== null && span !== undefined) {
          claimedSpans.push(span);
        }
        const key = imageSignature(token.image);
        allowedInRemaining.set(key, (allowedInRemaining.get(key) ?? 0) + 1);
      } else if (span !== null && span !== undefined) {
        escapePositions.push(span.start);
        claimedSpans.push(span);
      } else {
        unmatchedUnblocked = true;
      }
    }
  }
  if (unmatchedUnblocked) {
    const fallback = findFallbackOpeners({
      value: rewritten,
      claimedSpans,
      allowed: allowedInRemaining,
      totalImages: remaining.length,
    });
    for (const position of fallback) {
      escapePositions.push(position);
    }
  }
  escapePositions.sort((a, b) => a - b);
  const parts: string[] = [];
  let cursor = 0;
  for (const at of escapePositions) {
    if (at >= cursor && rewritten.charAt(at) === '!' && rewritten.charAt(at + 1) === '[') {
      parts.push(rewritten.slice(cursor, at + 1), String.raw`\[`);
      cursor = at + 2;
    }
  }
  parts.push(rewritten.slice(cursor));
  return parts.join('');
}

/**
 * Rewrites every image in `blocked` so the native markdown view never fetches
 * it: HTTPS images become a "Load" link (see `parseImageLoadUrl`), http and
 * data images an "HTTPS images only" note. A copy of the image syntax that
 * `marked` reads as literal text (code, an escaped `\!`) is left alone while the
 * probe budget lasts. If a copy cannot be located, every copy is rewritten and
 * its URL is replaced so it still never loads. Any non-allowed image that still
 * parses after that is neutralized before returning.
 */
export function gateMarkdownImages(
  value: string,
  blocked: readonly MarkdownImageRef[],
  t: TFunction
): string {
  if (blocked.length === 0) {
    return value;
  }
  const imagesByRaw = new Map<string, MarkdownImageRef[]>();
  for (const image of blocked) {
    const images = imagesByRaw.get(image.raw);
    if (images) {
      images.push(image);
    } else {
      imagesByRaw.set(image.raw, [image]);
    }
  }
  const edits: { start: number; end: number; text: string }[] = [];
  const unfoundHrefs: string[] = [];
  const buckets = locateOccurrences(value, [...imagesByRaw.keys()]);
  let probesLeft = MAX_IMAGE_PROBES;
  for (const [raw, images] of imagesByRaw) {
    const count = images.length;
    const all = occurrences(buckets.get(raw) ?? []);
    // With no more copies than images every copy is an image. Otherwise, while
    // the budget lasts, tell images from literal text with the lexer: swapping
    // a copy's `!` for a letter turns a real image into a link and changes
    // nothing else, so the image count drops only for a real copy. The probe
    // lexes uncached so it never evicts real values from the parse cache.
    // Without budget every copy is rewritten, which is safe.
    const shouldProbe = all.length > count && all.length <= probesLeft;
    if (shouldProbe) {
      probesLeft -= all.length;
    }
    const probe: ImageProbe = { value, raw, needed: count };
    const matched = shouldProbe ? all.filter(span => probeImageCandidate(probe, span)) : all;
    const located = matched.length >= count;
    if (!located) {
      for (let index = matched.length; index < images.length; index += 1) {
        const image = images[index];
        if (image !== undefined) {
          unfoundHrefs.push(image.href);
        }
      }
    }
    const gatedTexts = images.map(image => gatedImageMarkdown(image, t));
    const selected = located ? matched : all;
    // With extra literal copies and no probe budget to tell them apart, use one
    // representative (a linked copy wins so plain text cannot nest a link) as
    // the old grouped path did; exact one-to-one matches keep each copy's
    // metadata.
    const uniformImage =
      selected.length === count ? undefined : (images.find(image => image.inLink) ?? images[0]);
    const uniformText =
      uniformImage === undefined ? undefined : gatedImageMarkdown(uniformImage, t);
    for (let index = 0; index < selected.length; index += 1) {
      const span = selected[index];
      const text = uniformText ?? gatedTexts[Math.min(index, gatedTexts.length - 1)];
      if (span !== undefined && text !== undefined) {
        const escapedLeadingBang =
          text.startsWith('[') &&
          span.start > 0 &&
          value.charAt(span.start - 1) === '!' &&
          !isEscaped(value, span.start - 1);
        if (escapedLeadingBang) {
          edits.push({ start: span.start - 1, end: span.end, text: `\\!${text}` });
        } else {
          edits.push({ start: span.start, end: span.end, text });
        }
      }
    }
  }
  // Longer edits at the same start win: a shortcut image raw can be a prefix
  // of an inline image raw, and only the longer copy covers the whole syntax.
  edits.sort((a, b) => a.start - b.start || b.end - a.end);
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
  if (hrefs.length > 0) {
    const onePass = hrefsRewriteIndependently(hrefs)
      ? substituteImageLoadLinks(rewritten, hrefs)
      : null;
    if (onePass !== null) {
      rewritten = onePass;
    } else {
      // The guarded path keeps one pass per report, duplicates included: an
      // href that overlaps the load scheme can be spelled out again by an
      // earlier replacement, so each reported copy gets the pass it had before.
      for (const href of unfoundHrefs) {
        rewritten = rewritten.replaceAll(href, IMAGE_LOAD_SCHEME);
      }
    }
  }
  return neutralizeRemainingImages(value, rewritten, blocked);
}
