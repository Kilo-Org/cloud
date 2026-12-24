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
import { lexMarkdown } from './markdown-parse-cache';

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
  void marked.walkTokens([table], token => {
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
  void marked.walkTokens(lexMarkdown(value), token => {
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
  return [...htmlImageTagUses(rewritten).values()].some(use => use.hasHtml)
    ? rewritten.replaceAll(/<(?=img\b)/gi, '&lt;')
    : rewritten;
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

/**
 * The rewrite, once no blocked image is left in it. An image `marked` spells
 * differently from the source (a decoded escape in its URL) survives a textual
 * replacement, and then every image in the value is written out as text. An
 * image whose href is not one the original value held (nor a load scheme) is
 * also written out as text, since a replacement can reshape a URL into a new
 * fetchable one.
 */
function withoutBlockedImages(
  value: string,
  rewritten: string,
  blocked: readonly MarkdownImageRef[]
): string {
  if (!rewritten.includes('![')) {
    return rewritten;
  }
  const hrefs = new Set(blocked.map(image => image.href));
  const remaining = collectImages(marked.lexer(rewritten, { gfm: true }));
  if (remaining.some(image => hrefs.has(image.href))) {
    return rewritten.replaceAll('![', String.raw`!\[`);
  }
  const needsAllowCheck = remaining.some(image => !image.href.startsWith(IMAGE_LOAD_SCHEME));
  if (needsAllowCheck) {
    const allowed = new Set(collectImages(lexMarkdown(value)).map(image => image.href));
    if (
      remaining.some(image => !image.href.startsWith(IMAGE_LOAD_SCHEME) && !allowed.has(image.href))
    ) {
      return rewritten.replaceAll('![', String.raw`!\[`);
    }
  }
  return rewritten;
}

/**
 * Rewrites every image in `blocked` so the native markdown view never fetches
 * it: HTTPS images become a "Load" link (see `parseImageLoadUrl`), http and
 * data images an "HTTPS images only" note. A copy of the image syntax that
 * `marked` reads as literal text (code, an escaped `\!`) is left alone while the
 * probe budget lasts. If a copy cannot be located, every copy is rewritten and
 * its URL is replaced so it still never loads.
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
    const all = occurrences(buckets.get(raw) ?? [], raw.length);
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
      ? all.filter(at => {
          const probed = `${value.slice(0, at)}x${value.slice(at + 1)}`;
          const left = collectImages(marked.lexer(probed, { gfm: true }));
          return left.filter(other => other.raw === raw).length < count;
        })
      : all;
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
    return withoutBlockedImages(value, rewritten, blocked);
  }
  if (hrefsRewriteIndependently(hrefs)) {
    const onePass = substituteImageLoadLinks(rewritten, hrefs);
    if (onePass !== null) {
      return withoutBlockedImages(value, onePass, blocked);
    }
  }
  // The guarded path keeps one pass per report, duplicates included: an href
  // that overlaps the load scheme can be spelled out again by an earlier
  // replacement, so each reported copy gets the pass it had before.
  for (const href of unfoundHrefs) {
    rewritten = rewritten.replaceAll(href, IMAGE_LOAD_SCHEME);
  }
  return withoutBlockedImages(value, rewritten, blocked);
}
