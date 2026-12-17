import {
  PYLON_ALLOWED_CUSTOM_FIELD_KEYS,
  PYLON_BODY_MAX_CHARS,
  PYLON_MESSAGE_MAX_CHARS,
  PYLON_TITLE_MAX_CHARS,
  type PylonAuthorRole,
  type PylonIssueProjection,
  type PylonMessageProjection,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import { projectText } from '../sentry/project';

// Pylon issues and messages are customer-authored support text, so the proxy is the PII
// boundary: every structured identity field (requester, assignee, account, team, email headers,
// links, attachment URLs, portal titles, free-form custom fields) is dropped by construction,
// and every forwarded free-text field is HTML-stripped, scrubbed, and length-capped. Every scan
// below is linear in its (already capped) input: no nested quantifiers, bounded repetitions,
// and indexOf-driven loops only.

/** Raw free text is capped before any scan; projections keep at most 4,000 chars of it. */
const RAW_TEXT_MAX_CHARS = 64 * 1024;
const MAX_TAGS = 50;
const TAG_MAX_CHARS = 100;
const CUSTOM_FIELD_MAX_CHARS = 200;
const META_MAX_CHARS = 64;

/** Block elements: a closing tag ends a line, an opening tag separates words. */
const BLOCK_TAGS: Readonly<Record<string, true>> = {
  p: true,
  div: true,
  li: true,
  ul: true,
  ol: true,
  tr: true,
  table: true,
  blockquote: true,
  pre: true,
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  h5: true,
  h6: true,
};
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};
const ENTITY_RE = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]{2,6}));/g;

/** Cuts `value` to `max` chars, then back to the last whitespace so no token is split. */
function capRaw(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const lastSpace = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('\n'), cut.lastIndexOf('\t'));
  return lastSpace === -1 ? '' : cut.slice(0, lastSpace);
}

/** Removes `<script>`/`<style>` blocks whole (an unclosed block drops the rest of the text). */
function stripRawTextBlocks(html: string): string {
  const lower = html.toLowerCase();
  if (lower.indexOf('<script') === -1 && lower.indexOf('<style') === -1) return html;
  const chunks: string[] = [];
  let copiedUntil = 0;
  let searchFrom = 0;
  for (;;) {
    const script = lower.indexOf('<script', searchFrom);
    const style = lower.indexOf('<style', searchFrom);
    const start = script === -1 ? style : style === -1 ? script : Math.min(script, style);
    if (start === -1) break;
    const closer = start === script ? '</script' : '</style';
    chunks.push(html.slice(copiedUntil, start));
    const close = lower.indexOf(closer, start);
    const closeEnd = close === -1 ? -1 : lower.indexOf('>', close);
    if (closeEnd === -1) {
      copiedUntil = html.length;
      break;
    }
    copiedUntil = closeEnd + 1;
    searchFrom = copiedUntil;
  }
  chunks.push(html.slice(copiedUntil));
  return chunks.join(' ');
}

function decodeEntities(text: string): string {
  if (text.indexOf('&') === -1) return text;
  return text.replace(ENTITY_RE, (match, dec?: string, hex?: string, name?: string) => {
    if (name !== undefined) {
      const lower = name.toLowerCase();
      return Object.hasOwn(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : match;
    }
    const code = dec !== undefined ? Number(dec) : Number.parseInt(hex ?? '', 16);
    if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return ' ';
    if (code >= 0xd800 && code <= 0xdfff) return ' ';
    // Control characters decode to a space so entity-encoded terminal escapes stay inert.
    if (code < 0x20 && code !== 0x0a) return ' ';
    return String.fromCodePoint(code);
  });
}

/**
 * Pure HTML to plain text: drops `<script>`/`<style>` blocks and every tag, turns block tags
 * into newlines, decodes the common named and numeric entities, and collapses whitespace.
 */
export function htmlToText(html: string): string {
  const source = stripRawTextBlocks(html);
  let out = '';
  let cursor = 0;
  while (cursor < source.length) {
    const open = source.indexOf('<', cursor);
    // No `<` left, or no tag can close past it: the rest is text (`<` stays a literal).
    const close = open === -1 ? -1 : source.indexOf('>', open + 1);
    if (close === -1) {
      out += source.slice(cursor);
      break;
    }
    out += source.slice(cursor, open);
    const closing = source[open + 1] === '/';
    const nameStart = closing ? open + 2 : open + 1;
    let nameEnd = nameStart;
    while (nameEnd < close && /[A-Za-z0-9]/.test(source[nameEnd])) nameEnd += 1;
    const name = source.slice(nameStart, nameEnd).toLowerCase();
    // Inline tags (`<b>`, `<a>`, `<span>`) vanish so `<b>x</b>,` stays `x,`.
    if (name === 'br' || name === 'hr') out += '\n';
    else if (Object.hasOwn(BLOCK_TAGS, name)) out += closing ? '\n' : ' ';
    cursor = close + 1;
  }
  return decodeEntities(out)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v\u00a0\u200b]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Every `usepylon.com` URL or host reference (app, portal, attachment links) whole. */
function redactPylonUrls(text: string): string {
  const lower = text.toLowerCase();
  if (lower.indexOf('usepylon.com') === -1) return text;
  const chunks: string[] = [];
  let copiedUntil = 0;
  let searchFrom = 0;
  for (;;) {
    const hit = lower.indexOf('usepylon.com', searchFrom);
    if (hit === -1) break;
    let start = hit;
    const floor = Math.max(copiedUntil, hit - 256);
    while (start > floor && /[A-Za-z0-9.:/_-]/.test(text[start - 1])) start -= 1;
    let end = hit + 'usepylon.com'.length;
    while (end < text.length && !/[\s<>"'`)\]}]/.test(text[end])) end += 1;
    chunks.push(text.slice(copiedUntil, start), '[pylon-url]');
    copiedUntil = end;
    searchFrom = end;
  }
  chunks.push(text.slice(copiedUntil));
  return chunks.join('');
}

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const KILO_SESSION_RE = /\bses_[A-Za-z0-9]{6,64}\b/g;
// Stripe object IDs; the body must contain a digit so prose like `in_progress` survives.
const STRIPE_ID_RE =
  /\b(?:cus|sub|pi|in|ch|pm|seti|cs|si|re|evt|acct|tok|card|src)_(?=[A-Za-z0-9_]{0,64}\d)[A-Za-z0-9_]{8,64}\b/g;
const RECEIPT_ID_RE = /#\d{3,6}-\d{3,6}(?:-\d{1,6})?\b/g;
const INVOICE_REF_RE =
  /\b(invoice|receipt|order)(?:[ \t]+(?:number|no\.?|id))?[ \t]*[#:]?[ \t]*#?(?=[A-Za-z0-9-]{0,40}\d)[A-Za-z0-9-]{4,40}/gi;
const CURRENCY_RE =
  /[$€£¥][ \t]?\d[\d,]{0,15}(?:\.\d{1,4})?|\b(?:USD|EUR|GBP|CAD|AUD)[ \t]?\d[\d,]{0,15}(?:\.\d{1,4})?|\b\d[\d,]{0,15}(?:\.\d{1,4})?[ \t]?(?:USD|EUR|GBP|CAD|AUD|usd|eur|gbp|dollars?|bucks|euros?)\b/g;
const PHONE_RE =
  /(?<![\w.])(?:\+\d{1,3}[ .-]?)?(?:\(\d{1,4}\)[ .-]?)?\d{2,4}[ .-]\d{3,4}[ .-]\d{3,5}(?![\w.])|(?<![\w.])\+\d{8,15}(?![\w.])|(?<![\w(])\(\d{3}\)[ \t]?\d{3}[ .-]\d{4}(?![\w.])/g;

/**
 * Scrubs credentials, secrets, emails, IPs, Pylon URLs, UUIDs, Kilo session IDs, Stripe IDs,
 * receipt and invoice references, currency amounts, and phone numbers from plain text.
 */
export function scrubPylonText(text: string): string {
  let out = projectText(redactPylonUrls(text));
  if (out.indexOf('-') !== -1) out = out.replace(UUID_RE, '[uuid]');
  if (out.indexOf('ses_') !== -1) out = out.replace(KILO_SESSION_RE, '[session]');
  if (out.indexOf('_') !== -1) out = out.replace(STRIPE_ID_RE, '[stripe-id]');
  if (out.indexOf('#') !== -1) out = out.replace(RECEIPT_ID_RE, '[receipt-id]');
  out = out.replace(INVOICE_REF_RE, '$1 [invoice-id]');
  out = out.replace(CURRENCY_RE, '[amount]');
  return out.replace(PHONE_RE, '[phone]');
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  // Never leave a lone high surrogate at the cut.
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/** HTML-stripped, scrubbed, and capped free text. */
export function projectPylonHtml(html: string, max: number): string {
  return truncate(scrubPylonText(htmlToText(capRaw(html, RAW_TEXT_MAX_CHARS))), max);
}

/** A short metadata value (state, source, tag): plain text, scrubbed, single line, capped. */
function projectMeta(value: string, max: number): string {
  return truncate(
    scrubPylonText(
      capRaw(value, 4 * max)
        .replace(/\s+/g, ' ')
        .trim()
    ),
    max
  );
}

const OptionalText = z.string().nullish();
// Structural identifiers and timestamps are forwarded verbatim (the scanner needs the real
// issue ID to read its messages), so their shape is pinned instead of scrubbed.
const PylonIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const TimestampSchema = z.string().regex(/^[0-9][0-9T:.+ Z-]{0,63}$/);

/**
 * The raw Pylon issue fields the projection reads. `z.object` strips every other key, and the
 * projection below builds its output field by field, so dropped fields can never pass through.
 */
const RawIssueSchema = z.object({
  id: PylonIdSchema,
  number: z.number().int().nonnegative(),
  created_at: TimestampSchema,
  updated_at: TimestampSchema.nullish(),
  latest_message_time: TimestampSchema.nullish(),
  state: OptionalText,
  source: OptionalText,
  type: OptionalText,
  title: OptionalText,
  body_html: OptionalText,
  tags: z.array(z.unknown()).nullish(),
  custom_fields: z.record(z.string(), z.unknown()).nullish(),
  number_of_touches: z.number().int().nonnegative().nullish(),
});

const RawCustomFieldSchema = z.object({
  value: z.unknown().optional(),
  values: z.array(z.unknown()).nullish(),
});

function customFieldText(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  const parsed = RawCustomFieldSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  if (typeof parsed.data.value === 'string' && parsed.data.value !== '') return parsed.data.value;
  if (typeof parsed.data.value === 'number' || typeof parsed.data.value === 'boolean') {
    return String(parsed.data.value);
  }
  const values = (parsed.data.values ?? []).filter(v => typeof v === 'string');
  return values.length === 0 ? undefined : values.join(', ');
}

function projectCustomFields(
  raw: Record<string, unknown> | null | undefined
): PylonIssueProjection['customFields'] {
  const out: PylonIssueProjection['customFields'] = {};
  if (raw === null || raw === undefined) return out;
  for (const key of PYLON_ALLOWED_CUSTOM_FIELD_KEYS) {
    if (!Object.hasOwn(raw, key)) continue;
    const text = customFieldText(raw[key]);
    if (text !== undefined) out[key] = projectMeta(text, CUSTOM_FIELD_MAX_CHARS);
  }
  return out;
}

/** Projects one raw Pylon issue; `null` when it lacks the required identity fields. */
export function projectPylonIssue(raw: unknown): PylonIssueProjection | null {
  const parsed = RawIssueSchema.safeParse(raw);
  if (!parsed.success) return null;
  const issue = parsed.data;
  const tags: string[] = [];
  for (const tag of issue.tags ?? []) {
    if (tags.length >= MAX_TAGS) break;
    if (typeof tag === 'string' && tag !== '') tags.push(projectMeta(tag, TAG_MAX_CHARS));
  }
  return {
    id: issue.id,
    number: issue.number,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at ?? issue.created_at,
    latestMessageTime: issue.latest_message_time ?? null,
    state: projectMeta(issue.state ?? 'unknown', META_MAX_CHARS),
    source: projectMeta(issue.source ?? 'unknown', META_MAX_CHARS),
    type: projectMeta(issue.type ?? 'unknown', META_MAX_CHARS),
    tags,
    customFields: projectCustomFields(issue.custom_fields),
    numberOfTouches: issue.number_of_touches ?? 0,
    title: projectPylonHtml(issue.title ?? '', PYLON_TITLE_MAX_CHARS),
    bodyText: projectPylonHtml(issue.body_html ?? '', PYLON_BODY_MAX_CHARS),
  };
}

const RawMessageSchema = z.object({
  id: PylonIdSchema,
  timestamp: TimestampSchema,
  is_private: z.boolean().nullish(),
  message_html: OptionalText,
  author: z
    .object({
      name: OptionalText,
      contact: z.unknown().optional(),
      user: z.unknown().optional(),
    })
    .nullish(),
  file_urls: z.unknown().optional(),
});

export function pylonAuthorRole(
  author: z.infer<typeof RawMessageSchema>['author']
): PylonAuthorRole {
  if (author === null || author === undefined) return 'unknown';
  if (author.contact !== null && author.contact !== undefined) return 'customer';
  if (author.user !== null && author.user !== undefined) return 'agent';
  if (typeof author.name === 'string' && /bot\b|^supportbot$/i.test(author.name.trim())) {
    return 'bot';
  }
  return 'unknown';
}

/** Projects one raw Pylon message; `null` when it lacks the required identity fields. */
export function projectPylonMessage(raw: unknown): PylonMessageProjection | null {
  const parsed = RawMessageSchema.safeParse(raw);
  if (!parsed.success) return null;
  const message = parsed.data;
  return {
    id: message.id,
    timestamp: message.timestamp,
    isPrivate: message.is_private === true,
    authorRole: pylonAuthorRole(message.author),
    hasAttachments: Array.isArray(message.file_urls) && message.file_urls.length > 0,
    text: projectPylonHtml(message.message_html ?? '', PYLON_MESSAGE_MAX_CHARS),
  };
}

/** Projects raw elements up to `limit`; a malformed element fails the whole page closed. */
function projectAll<T>(raw: unknown, limit: number, project: (value: unknown) => T | null) {
  if (!Array.isArray(raw)) return null;
  const out: T[] = [];
  for (const element of raw) {
    if (out.length >= limit) break;
    const projected = project(element);
    if (projected === null) return null;
    out.push(projected);
  }
  return out;
}

export function projectPylonIssues(raw: unknown, limit: number): PylonIssueProjection[] | null {
  return projectAll(raw, limit, projectPylonIssue);
}

export function projectPylonMessages(raw: unknown, limit: number): PylonMessageProjection[] | null {
  return projectAll(raw, limit, projectPylonMessage);
}
