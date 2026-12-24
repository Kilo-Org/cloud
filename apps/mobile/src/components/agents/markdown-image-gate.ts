/* eslint-disable max-lines -- the single-pass trie matcher, span mapping and post-rewrite neutralizer stay together so the gate's invariants are auditable in one file. */
import { type TFunction } from 'i18next';
import { marked, type Token, type Tokens, type TokensList } from 'marked';

import { formatTrustedImageHost } from '@/lib/hooks/use-trusted-image-hosts';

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

/** One character per edge; `raw` marks the end of the key spelled by the path. */
type TrieNode = { children: Map<string, TrieNode>; raw: string | null };

/** A half-open source span in the value being rewritten. */
type SourceSpan = { start: number; end: number };

/** Canonical text plus the source span each of its code units came from. */
type CanonicalText = { text: string; starts: number[]; ends: number[] };

function buildTrie(keys: readonly string[]): TrieNode {
  const root: TrieNode = { children: new Map(), raw: null };
  for (const key of keys) {
    let node = root;
    // Code units, not code points: the walk over the value reads single units.
    for (let index = 0; index < key.length; index += 1) {
      const char = key.charAt(index);
      let child = node.children.get(char);
      if (child === undefined) {
        child = { children: new Map(), raw: null };
        node.children.set(char, child);
      }
      node = child;
    }
    node.raw = key;
  }
  return root;
}

/**
 * Canonical form for comparing `marked` token source with the original markdown:
 * line endings become `\n`, table-escaped pipes become `|`, NUL becomes
 * U+FFFD, and container prefixes (indentation and blockquote markers) at line
 * starts are dropped. `starts`/`ends` map every canonical code unit back to the
 * exact source span it covers.
 */
function canonicalizeText(value: string): CanonicalText {
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let atLineStart = true;
  let at = 0;
  while (at < value.length) {
    let prefixEnd = at;
    if (atLineStart) {
      while (prefixEnd < value.length) {
        const char = value.charAt(prefixEnd);
        if (char === ' ' || char === '\t' || char === '>') {
          prefixEnd += 1;
        } else {
          break;
        }
      }
    }
    if (prefixEnd !== at) {
      at = prefixEnd;
    } else {
      const char = value.charAt(at);
      if (char === '\r' || char === '\n') {
        const end = char === '\r' && value.charAt(at + 1) === '\n' ? at + 2 : at + 1;
        chars.push('\n');
        starts.push(at);
        ends.push(end);
        at = end;
        atLineStart = true;
      } else if (char === '\\' && value.charAt(at + 1) === '|') {
        chars.push('|');
        starts.push(at);
        ends.push(at + 2);
        at += 2;
        atLineStart = false;
      } else if (char === '\u0000') {
        chars.push('\uFFFD');
        starts.push(at);
        ends.push(at + 1);
        at += 1;
        atLineStart = false;
      } else {
        chars.push(char);
        starts.push(at);
        ends.push(at + 1);
        at += 1;
        atLineStart = false;
      }
    }
  }
  return { text: chars.join(''), starts, ends };
}

function canonicalizeKey(key: string): string {
  return canonicalizeText(key).text;
}

/**
 * Every occurrence of every key in `value`, overlapping ones included, from one
 * left-to-right traversal: a bucket per key, ascending, with a restart per key
 * avoided. A key that ends inside a longer key's path still gets its own hits.
 * Matching runs over canonical text so container prefixes, line endings, and
 * table pipe escapes map back to exact source spans.
 */
function locateOccurrences(value: string, keys: readonly string[]): Map<string, SourceSpan[]> {
  const buckets = new Map<string, SourceSpan[]>();
  const rawsByCanonical = new Map<string, string[]>();
  for (const key of keys) {
    buckets.set(key, []);
    const canonical = canonicalizeKey(key);
    const raws = rawsByCanonical.get(canonical);
    if (raws) {
      raws.push(key);
    } else {
      rawsByCanonical.set(canonical, [key]);
    }
  }
  const root = buildTrie([...rawsByCanonical.keys()]);
  const source = canonicalizeText(value);
  for (let start = 0; start < source.text.length; start += 1) {
    let node = root.children.get(source.text.charAt(start));
    let last = start;
    while (node !== undefined) {
      if (node.raw !== null) {
        const span = {
          start: source.starts[start] ?? start,
          end: source.ends[last] ?? last + 1,
        };
        for (const raw of rawsByCanonical.get(node.raw) ?? []) {
          buckets.get(raw)?.push(span);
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
      if (node.raw !== null && (node.raw !== href || start > 0)) {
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
  while (node?.raw === null) {
    end += 1;
    node = node.children.get(value.charAt(end));
  }
  return node === undefined ? null : node.raw;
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

function collectImageSpans(value: string, raws: readonly string[]): SourceSpan[] {
  const buckets = locateOccurrences(value, raws);
  const spans: SourceSpan[] = [];
  for (const raw of raws) {
    const found = buckets.get(raw) ?? [];
    if (found.length > 0) {
      spans.push(...found);
    } else {
      let from = 0;
      while (from <= value.length - raw.length) {
        const at = value.indexOf(raw, from);
        if (at === -1) {
          break;
        }
        spans.push({ start: at, end: at + raw.length });
        from = at + raw.length;
      }
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

/**
 * Last line of defense after the targeted rewrite: if any image that was not
 * originally allowed still parses in `rewritten`, neutralize non-allowed `![`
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
  const remaining = findMarkdownImages(rewritten);
  if (remaining.length === 0) {
    return rewritten;
  }
  const blockedCounts = new Map<string, number>();
  for (const image of blocked) {
    const key = imageSignature(image);
    blockedCounts.set(key, (blockedCounts.get(key) ?? 0) + 1);
  }
  const allowedCounts = new Map<string, number>();
  for (const image of findMarkdownImages(original)) {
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
  let hasUnblockedReplacement = false;
  const protectedRaws = new Set<string>();
  const remainingAllowed = new Map(allowedCounts);
  for (const image of remaining) {
    const key = imageSignature(image);
    const count = remainingAllowed.get(key) ?? 0;
    if (count > 0) {
      remainingAllowed.set(key, count - 1);
      protectedRaws.add(image.raw);
    } else {
      hasUnblockedReplacement = true;
    }
  }
  if (!hasUnblockedReplacement) {
    return rewritten;
  }
  const protectedSpans = collectImageSpans(rewritten, [...protectedRaws]);
  const parts: string[] = [];
  let cursor = 0;
  let protectedIndex = 0;
  let currentSpan: SourceSpan | undefined = protectedSpans[protectedIndex];
  for (let at = 0; at + 1 < rewritten.length; at += 1) {
    while (currentSpan !== undefined && currentSpan.end <= at) {
      protectedIndex += 1;
      currentSpan = protectedSpans[protectedIndex];
    }
    if (
      rewritten.charAt(at) === '!' &&
      rewritten.charAt(at + 1) === '[' &&
      !isEscaped(rewritten, at) &&
      !(currentSpan !== undefined && at >= currentSpan.start && at < currentSpan.end)
    ) {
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
  const byRaw = new Map<string, { image: MarkdownImageRef; count: number }>();
  for (const image of blocked) {
    const entry = byRaw.get(image.raw);
    // A linked copy wins: plain text is safe both inside and outside a link.
    byRaw.set(image.raw, {
      image: entry && !image.inLink ? entry.image : image,
      count: (entry?.count ?? 0) + 1,
    });
  }
  const edits: { start: number; end: number; text: string }[] = [];
  const unfoundHrefs: string[] = [];
  const buckets = locateOccurrences(value, [...byRaw.keys()]);
  let probesLeft = MAX_IMAGE_PROBES;
  for (const [raw, { image, count }] of byRaw) {
    const all = occurrences(buckets.get(raw) ?? []);
    // With no more copies than images every copy is an image. Otherwise, while
    // the budget lasts, tell images from literal text with the lexer: swapping
    // a copy's `!` for a letter turns a real image into a link and changes
    // nothing else, so the image count drops only for a real copy. The probe
    // lexes uncached so it never evicts real values from the parse cache.
    // Without budget every copy is rewritten, which is safe.
    const probe = all.length > count && all.length <= probesLeft;
    if (probe) {
      probesLeft -= all.length;
    }
    const images = probe
      ? all.filter(span => {
          const probed = `${value.slice(0, span.start)}x${value.slice(span.start + 1)}`;
          const left = collectImages(marked.lexer(probed, { gfm: true }));
          return left.filter(other => other.raw === raw).length < count;
        })
      : all;
    const located = images.length >= count;
    if (!located) {
      unfoundHrefs.push(image.href);
    }
    const text = gatedImageMarkdown(image, t);
    for (const span of located ? images : all) {
      const escapedLeadingBang =
        text.startsWith('[') &&
        span.start > 0 &&
        value.charAt(span.start - 1) === '!' &&
        !isEscaped(value, span.start - 1);
      edits.push(
        escapedLeadingBang
          ? { start: span.start - 1, end: span.end, text: `\\!${text}` }
          : { start: span.start, end: span.end, text }
      );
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
