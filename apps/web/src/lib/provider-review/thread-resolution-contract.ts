/**
 * Contract for the default-off "resolve fixed review threads" output.
 *
 * The model never calls a provider. It may only name prior Kilo review comment
 * ids from a bounded candidate list generated at dispatch, together with the
 * evidence the follow-up review used to conclude the reported problem is fixed.
 * The authenticated completion callback validates every reference against its
 * dispatch-time binding, rechecks live provider state and performs the write.
 */
import { createHmac } from 'crypto';
import { z } from 'zod';

export const THREAD_RESOLUTION_MARKER_PREFIX = '<!-- kilo-review-thread-resolution:v1';
export const THREAD_RESOLUTION_MARKER_SUFFIX = '-->';
export const THREAD_RESOLUTION_MAX_CANDIDATES = 10;
export const THREAD_RESOLUTION_MAX_EVIDENCE_CHARS = 600;
export const THREAD_RESOLUTION_MAX_MANIFEST_BYTES = 16 * 1024;

const ThreadResolutionEvidenceSchema = z
  .object({
    /** Prior Kilo review comment id the thread root carries. */
    commentId: z.number().int().positive(),
    /** What made the original finding fail, in the reviewer's words. */
    rootCause: z.string().trim().min(1).max(THREAD_RESOLUTION_MAX_EVIDENCE_CHARS),
    /** The concrete code change at the reviewed head that prevents it. */
    change: z.string().trim().min(1).max(THREAD_RESOLUTION_MAX_EVIDENCE_CHARS),
  })
  .strict();

export const ThreadResolutionManifestSchema = z
  .object({
    resolved: z.array(ThreadResolutionEvidenceSchema).max(THREAD_RESOLUTION_MAX_CANDIDATES),
  })
  .strict();

export type ThreadResolutionEvidence = z.infer<typeof ThreadResolutionEvidenceSchema>;
export type ThreadResolutionManifest = z.infer<typeof ThreadResolutionManifestSchema>;

export type ThreadResolutionManifestParseResult =
  | { status: 'parsed'; manifest: ThreadResolutionManifest }
  | { status: 'absent' | 'invalid' };

/**
 * Derives the deterministic per-review manifest nonce embedded in the review prompt's
 * marker header and required when parsing the completion callback. Uses HMAC-SHA256 keyed by
 * the callback token secret; refuses to derive a nonce without a configured secret.
 */
export function deriveThreadResolutionManifestNonce(
  reviewId: string,
  callbackTokenSecret: string
): string {
  if (!callbackTokenSecret) {
    throw new Error('CALLBACK_TOKEN_SECRET is not configured');
  }
  const material = `code-review-thread-resolution-manifest:v1:${reviewId}`;
  return createHmac('sha256', callbackTokenSecret).update(material).digest('hex');
}

type FenceDelimiter = { char: string; length: number };

function leadingIndentation(line: string): { columns: number; index: number } {
  let columns = 0;
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    if (char === ' ') {
      columns++;
    } else if (char === '\t') {
      columns += 4 - (columns % 4);
    } else {
      break;
    }
    index++;
  }
  return { columns, index };
}

function listItemAfterMarker(
  line: string,
  indent: { columns: number; index: number }
): { contentIndent: number; contentIndex: number } | null {
  const rest = line.slice(indent.index);
  const marker = /^(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)/.exec(rest);
  if (!marker) return null;

  const markerEnd = indent.index + marker[0].length;
  const markerEndColumn = indent.columns + marker[0].length;
  let index = markerEnd;
  let column = markerEndColumn;
  let paddingColumns = 0;
  while (index < line.length && (line[index] === ' ' || line[index] === '\t')) {
    const width = line[index] === '\t' ? 4 - (column % 4) : 1;
    column += width;
    paddingColumns += width;
    index++;
  }

  if (paddingColumns === 0) {
    return { contentIndent: markerEndColumn + 1, contentIndex: markerEnd };
  }
  if (paddingColumns <= 4) {
    return { contentIndent: column, contentIndex: index };
  }
  const width = line[markerEnd] === '\t' ? 4 - (markerEndColumn % 4) : 1;
  return { contentIndent: markerEndColumn + width, contentIndex: markerEnd + 1 };
}

function fenceOpener(line: string): FenceDelimiter | null {
  const match = /^(`{3,}|~{3,})/.exec(line);
  return match ? { char: match[1][0], length: match[1].length } : null;
}

function isFenceCloser(line: string, fence: FenceDelimiter): boolean {
  const match = /^(`{3,}|~{3,})[ \t]*$/.exec(line);
  return match !== null && match[1][0] === fence.char && match[1].length >= fence.length;
}

/**
 * Ranges of Markdown fenced code blocks (backtick or tilde fences), including fences nested
 * inside list items whose markers and content are indented past the top-level limit. Markers
 * inside these ranges are illustrative examples, not top-level review output, and are ignored.
 */
function fencedCodeRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const listIndents: number[] = [];
  let offset = 0;
  let open: { char: string; length: number; start: number; listDepth: number } | null = null;

  while (offset <= text.length) {
    const newline = text.indexOf('\n', offset);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(offset, lineEnd).replace(/\r$/, '');
    const indent = leadingIndentation(line);
    const blank = indent.index === line.length;

    if (open !== null) {
      const containerIndent = open.listDepth > 0 ? listIndents[open.listDepth - 1] : 0;
      const relativeIndent = blank ? 0 : indent.columns - containerIndent;
      if (!blank && relativeIndent < 0) {
        ranges.push({ start: open.start, end: offset });
        open = null;
      } else if (!blank && relativeIndent <= 3 && isFenceCloser(line.slice(indent.index), open)) {
        ranges.push({ start: open.start, end: lineEnd });
        open = null;
        if (newline === -1) break;
        offset = newline + 1;
        continue;
      } else {
        if (newline === -1) break;
        offset = newline + 1;
        continue;
      }
    }

    if (!blank) {
      while (listIndents.length > 0) {
        const top = listIndents[listIndents.length - 1];
        if (indent.columns >= top) break;
        listIndents.pop();
      }
      const containerIndent = listIndents.length > 0 ? listIndents[listIndents.length - 1] : 0;
      let fenceLine: string | null = null;
      if (indent.columns - containerIndent <= 3) {
        const item = listItemAfterMarker(line, indent);
        if (item !== null) {
          listIndents.push(item.contentIndent);
          fenceLine = line.slice(item.contentIndex);
        } else {
          fenceLine = line.slice(indent.index);
        }
      }
      if (fenceLine !== null) {
        const opener = fenceOpener(fenceLine);
        if (opener !== null) {
          open = {
            char: opener.char,
            length: opener.length,
            start: offset,
            listDepth: listIndents.length,
          };
        }
      }
    }

    if (newline === -1) break;
    offset = newline + 1;
  }

  if (open !== null) ranges.push({ start: open.start, end: text.length });
  return ranges;
}

function isInFencedCode(index: number, ranges: readonly { start: number; end: number }[]): boolean {
  return ranges.some(range => index >= range.start && index < range.end);
}

/** Constant-time string equality for fixed-shape provenance tokens. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function utf8ByteLengthExceeds(value: string, maxBytes: number): boolean {
  return Buffer.byteLength(value, 'utf8') > maxBytes;
}

/**
 * Balanced-brace scan from `open`, honoring JSON string literals and escapes, returning
 * the JSON object substring (inclusive of its braces) or null if never balanced. The scan
 * aborts once it has traversed more than `maxChars` characters so oversized untrusted
 * content cannot cause unbounded scanning or materialize an oversized slice.
 */
function scanBalancedJson(text: string, open: number, maxChars: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = open; i < text.length; i++) {
    if (i - open > maxChars) return null;
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return text.slice(open, i + 1);
  }
  return null;
}

type ThreadResolutionMarkerScan = {
  markerPresent: boolean;
  json: string | null;
  nonce: string | null;
};

/**
 * Extracts the single top-level marker (`<!-- PREFIX nonce=<token> {json} -->`) from free
 * text. "Top-level" = the marker starts its own line with at most 3 leading spaces (4+
 * columns is an indented code block) AND is outside Markdown fenced code blocks.
 *
 * Robustness properties:
 * - Anchors to real line breaks (`\n`/`\r`, or start-of-text), never `^m`, so U+2028/U+2029
 *   inside JSON text cannot start a marker.
 * - Ignores markers inside backtick/tilde fences, so quoted examples cannot contend with
 *   the real manifest.
 * - Requires whitespace immediately after the prefix so a longer version such as `:v10` is
 *   not matched as `:v1`.
 * - Rejects more than one top-level marker instead of letting a later marker override an
 *   earlier one.
 * - Requires a `nonce=<token>` header after horizontal whitespace and scans a balanced JSON
 *   object followed by optional whitespace and the closing `-->`.
 */
function extractThreadResolutionMarker(text: string): ThreadResolutionMarkerScan {
  const prefix = THREAD_RESOLUTION_MARKER_PREFIX;
  const fenced = fencedCodeRanges(text);
  const markers: Array<{ contentStart: number }> = [];

  let searchFrom = 0;
  while (searchFrom <= text.length) {
    const index = text.indexOf(prefix, searchFrom);
    if (index < 0) break;
    searchFrom = index + prefix.length;

    const afterPrefix = text[index + prefix.length];
    if (afterPrefix === undefined || !/[ \t\r\n]/.test(afterPrefix)) continue;

    let p = index - 1;
    let leadingSpaces = 0;
    while (leadingSpaces < 3 && p >= 0 && text[p] === ' ') {
      leadingSpaces++;
      p--;
    }
    if (p >= 0 && text[p] !== '\n' && text[p] !== '\r') continue;
    if (isInFencedCode(index, fenced)) continue;
    markers.push({ contentStart: index + prefix.length });
  }

  if (markers.length === 0) return { markerPresent: false, json: null, nonce: null };
  if (markers.length > 1) return { markerPresent: true, json: null, nonce: null };

  const { contentStart } = markers[0];
  const nonceMatch = /^[ \t]*nonce=([A-Za-z0-9_-]+)[ \t\r\n]+/.exec(text.slice(contentStart));
  if (!nonceMatch) return { markerPresent: true, json: null, nonce: null };
  const nonce = nonceMatch[1];
  const jsonStart = contentStart + nonceMatch[0].length;
  if (text[jsonStart] !== '{') return { markerPresent: true, json: null, nonce };

  const json = scanBalancedJson(text, jsonStart, THREAD_RESOLUTION_MAX_MANIFEST_BYTES);
  if (json === null) return { markerPresent: true, json: null, nonce };

  let after = jsonStart + json.length;
  while (after < text.length && /[ \t\r\n]/.test(text[after])) after++;
  if (
    text.slice(after, after + THREAD_RESOLUTION_MARKER_SUFFIX.length) !==
    THREAD_RESOLUTION_MARKER_SUFFIX
  ) {
    return { markerPresent: true, json: null, nonce };
  }

  return { markerPresent: true, json, nonce };
}

/**
 * Parse the single top-level marker in an assistant response. The marker may span lines so
 * a reviewer can write readable evidence, and must be bound to the run-scoped nonce header.
 * Any top-level marker with a missing/empty expected nonce, a missing `nonce=` header, a
 * mismatched nonce (constant-time compared), duplicate top-level markers, malformed or
 * oversized JSON, or a missing closing `-->` stays `invalid` (fail closed). Output is capped
 * in both characters during the scan and UTF-8 bytes before JSON parsing.
 */
export function parseThreadResolutionManifest(
  sourceText: string | null | undefined,
  options?: { expectedNonce?: string | null }
): ThreadResolutionManifestParseResult {
  if (!sourceText) return { status: 'absent' };

  const { markerPresent, json, nonce } = extractThreadResolutionMarker(sourceText);
  if (!markerPresent) return { status: 'absent' };
  if (json === null) return { status: 'invalid' };

  const expectedNonce = options?.expectedNonce;
  if (!expectedNonce) return { status: 'invalid' };
  if (nonce === null || !constantTimeEqual(nonce, expectedNonce)) return { status: 'invalid' };
  if (utf8ByteLengthExceeds(json, THREAD_RESOLUTION_MAX_MANIFEST_BYTES)) {
    return { status: 'invalid' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { status: 'invalid' };
  }

  const manifest = ThreadResolutionManifestSchema.safeParse(parsed);
  return manifest.success ? { status: 'parsed', manifest: manifest.data } : { status: 'invalid' };
}
