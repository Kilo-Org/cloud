/**
 * Display projection for completed tool calls.
 *
 * History pages and stream replay can ask for bounded previews instead of
 * complete tool bodies. The stored row is never changed: the projection runs
 * on read, and the complete row stays available through the separately
 * authorized tool-detail read. A projected tool carries a `cloudDetail` marker
 * so clients can tell a preview from complete data. Omitted bytes are never
 * represented as empty output or deletion.
 *
 * Only completed tools are projected. Running tools keep their live progress
 * and failed tools keep their complete error context.
 */

export const TOOL_DISPLAY_PROJECTION_VERSION = 1;
/** Complete tool outputs up to this many UTF-8 bytes are kept whole. */
export const TOOL_OUTPUT_PREVIEW_BYTES = 1024;
/** Every other string inside tool input or metadata is bounded separately. */
export const TOOL_FIELD_PREVIEW_BYTES = 1024;
export const TOOL_DETAIL_MARKER_FIELD = 'cloudDetail';

const MAX_OMITTED_PATHS = 32;
const MAX_SUMMARY_PATHS = 200;
const MAX_SUMMARY_PATH_LENGTH = 512;
const MAX_DEPTH = 8;

export type ToolDisplayMode = 'full' | 'preview';

export type ToolDetailMarker = {
  version: typeof TOOL_DISPLAY_PROJECTION_VERSION;
  /** The stored row's mutation cursor; a newer revision invalidates fetched details. */
  revision: number;
  /** Bounded list of shortened fields, as dotted paths such as `output` or `input.content`. */
  omitted: string[];
  /** Total number of shortened fields, which can exceed `omitted.length`. */
  omittedCount: number;
  /** Complete UTF-8 size of the shortened values. */
  omittedBytes: number;
  /** Small values derived from shortened fields that collapsed tool rows need. */
  summary?: { paths?: string[] };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const NON_ASCII = /[\u0080-\uffff]/;
const HAS_BUFFER = typeof Buffer !== 'undefined';

function isAscii(text: string): boolean {
  const sample = Math.min(text.length, 32);
  for (let index = 0; index < sample; index++) {
    if (text.charCodeAt(index) > 0x7f) return false;
  }
  if (HAS_BUFFER) return Buffer.byteLength(text, 'utf8') === text.length;
  return !NON_ASCII.test(text);
}

function utf8Bytes(text: string): number {
  if (isAscii(text)) return text.length;
  let total = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      total += 1;
    } else if (code < 0x800) {
      total += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        total += 4;
        index++;
      } else {
        total += 3;
      }
    } else {
      // Three-byte code points and lone surrogates (encoded as U+FFFD by TextEncoder).
      total += 3;
    }
  }
  return total;
}

/**
 * Returns the longest prefix of `text` that fits in `maxBytes` UTF-8 bytes,
 * or `undefined` when the whole string fits. Never splits a code point.
 */
export function utf8Preview(text: string, maxBytes: number): string | undefined {
  if (text.length === 0) return undefined;
  // A UTF-16 code unit encodes to at most 3 UTF-8 bytes.
  if (text.length * 3 <= maxBytes) return undefined;
  const limit = Math.floor(maxBytes);
  if (!(limit > 0)) return '';
  const scan = Math.min(text.length, limit);
  let index = 0;
  while (index < scan && text.charCodeAt(index) <= 0x7f) index++;
  if (index === scan) return scan === text.length ? undefined : text.slice(0, scan);
  // Everything before `index` was ASCII (one byte per code unit); keep counting from there.
  let total = index;
  for (; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      if (total + 1 > limit) return text.slice(0, index);
      total += 1;
    } else if (code < 0x800) {
      if (total + 2 > limit) return text.slice(0, index);
      total += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (total + 4 > limit) return text.slice(0, index);
        total += 4;
        index++;
      } else {
        if (total + 3 > limit) return text.slice(0, index);
        total += 3;
      }
    } else {
      // Three-byte code points and lone surrogates (encoded as U+FFFD by TextEncoder).
      if (total + 3 > limit) return text.slice(0, index);
      total += 3;
    }
  }
  return undefined;
}

type Omissions = { paths: string[]; count: number; bytes: number };

function recordOmission(omissions: Omissions, path: string, original: string) {
  omissions.count += 1;
  omissions.bytes += utf8Bytes(original);
  if (omissions.paths.length < MAX_OMITTED_PATHS) omissions.paths.push(path);
}

/** Bounds every string in a JSON value. Returns the same reference when nothing changed. */
function boundStrings(
  value: unknown,
  path: string,
  omissions: Omissions,
  maxBytes: number,
  depth = 0
): unknown {
  if (typeof value === 'string') {
    const preview = utf8Preview(value, maxBytes);
    if (preview === undefined) return value;
    recordOmission(omissions, path, value);
    return preview;
  }
  if (depth >= MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    let next: unknown[] | undefined;
    for (let index = 0; index < value.length; index++) {
      const item: unknown = value[index];
      const bounded = boundStrings(item, `${path}.${index}`, omissions, maxBytes, depth + 1);
      if (bounded !== item) {
        if (next === undefined) next = value.slice();
        next[index] = bounded;
      }
    }
    return next ?? value;
  }
  if (isRecord(value)) {
    let next: Record<string, unknown> | undefined;
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const item = value[key];
      const bounded = boundStrings(item, `${path}.${key}`, omissions, maxBytes, depth + 1);
      if (bounded !== item) {
        if (next === undefined) next = { ...value };
        next[key] = bounded;
      }
    }
    return next ?? value;
  }
  return value;
}

const APPLY_PATCH_HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)\r?$/gm;

function applyPatchPaths(patchText: string): string[] {
  const paths = new Set<string>();
  for (const match of patchText.matchAll(APPLY_PATCH_HEADER)) {
    const path = match[1]?.trim();
    if (!path || path.length > MAX_SUMMARY_PATH_LENGTH) continue;
    paths.add(path);
    if (paths.size >= MAX_SUMMARY_PATHS) break;
  }
  return [...paths];
}

function marker(
  revision: number,
  omissions: Omissions,
  summary: ToolDetailMarker['summary']
): ToolDetailMarker {
  return {
    version: TOOL_DISPLAY_PROJECTION_VERSION,
    revision,
    omitted: omissions.paths,
    omittedCount: omissions.count,
    omittedBytes: omissions.bytes,
    ...(summary === undefined ? {} : { summary }),
  };
}

function patchSummary(
  tool: unknown,
  input: unknown,
  boundedInput: unknown
): ToolDetailMarker['summary'] {
  if (tool !== 'apply_patch' || !isRecord(input) || !isRecord(boundedInput)) return undefined;
  const patchText = input.patchText;
  if (typeof patchText !== 'string' || boundedInput.patchText === patchText) return undefined;
  return { paths: applyPatchPaths(patchText) };
}

/** Projects one v1 Kilo part. Non-tool and non-completed parts are returned unchanged. */
export function projectToolPartForDisplay(part: unknown, revision: number): unknown {
  if (!isRecord(part) || part.type !== 'tool' || !isRecord(part.state)) return part;
  const state = part.state;
  if (state.status !== 'completed') return part;
  const omissions: Omissions = { paths: [], count: 0, bytes: 0 };
  const output =
    typeof state.output === 'string'
      ? boundStrings(state.output, 'output', omissions, TOOL_OUTPUT_PREVIEW_BYTES)
      : state.output;
  const input = boundStrings(state.input, 'input', omissions, TOOL_FIELD_PREVIEW_BYTES);
  const metadata = boundStrings(state.metadata, 'metadata', omissions, TOOL_FIELD_PREVIEW_BYTES);
  if (omissions.count === 0) return part;
  return {
    ...part,
    state: {
      ...state,
      ...(state.output === undefined ? {} : { output }),
      ...(state.input === undefined ? {} : { input }),
      ...(state.metadata === undefined ? {} : { metadata }),
    },
    [TOOL_DETAIL_MARKER_FIELD]: marker(
      revision,
      omissions,
      patchSummary(part.tool, state.input, input)
    ),
  };
}

function projectKilo2ToolItem(item: Record<string, unknown>, revision: number) {
  if (item.type !== 'tool' || !isRecord(item.state) || item.state.status !== 'completed')
    return item;
  const state = item.state;
  const omissions: Omissions = { paths: [], count: 0, bytes: 0 };
  let content = state.content;
  if (Array.isArray(state.content)) {
    // The display output joins every text entry, so the entries share one budget.
    let remaining = TOOL_OUTPUT_PREVIEW_BYTES;
    let next: unknown[] | undefined;
    for (let index = 0; index < state.content.length; index++) {
      const entry: unknown = state.content[index];
      if (!isRecord(entry) || typeof entry.text !== 'string') {
        if (next !== undefined) next.push(entry);
        continue;
      }
      const preview = utf8Preview(entry.text, remaining);
      if (preview === undefined) {
        remaining -= utf8Bytes(entry.text);
        if (next !== undefined) next.push(entry);
        continue;
      }
      if (next === undefined) next = state.content.slice(0, index);
      remaining = 0;
      recordOmission(omissions, `content.${index}.text`, entry.text);
      next.push({ ...entry, text: preview });
    }
    content = next ?? state.content;
  }
  const input = boundStrings(state.input, 'input', omissions, TOOL_FIELD_PREVIEW_BYTES);
  const metadata = boundStrings(state.metadata, 'metadata', omissions, TOOL_FIELD_PREVIEW_BYTES);
  if (omissions.count === 0) return item;
  return {
    ...item,
    state: {
      ...state,
      ...(state.content === undefined ? {} : { content }),
      ...(state.input === undefined ? {} : { input }),
      ...(state.metadata === undefined ? {} : { metadata }),
    },
    [TOOL_DETAIL_MARKER_FIELD]: marker(
      revision,
      omissions,
      patchSummary(item.name, state.input, input)
    ),
  };
}

/** Projects the completed tool entries of one native v2 message. */
export function projectKilo2MessageForDisplay(message: unknown, revision: number): unknown {
  if (!isRecord(message) || !Array.isArray(message.content)) return message;
  let next: unknown[] | undefined;
  for (let index = 0; index < message.content.length; index++) {
    const item: unknown = message.content[index];
    if (!isRecord(item)) {
      if (next !== undefined) next.push(item);
      continue;
    }
    const projected = projectKilo2ToolItem(item, revision);
    if (projected === item) {
      if (next !== undefined) next.push(item);
      continue;
    }
    if (next === undefined) next = message.content.slice(0, index);
    next.push(projected);
  }
  return next === undefined ? message : { ...message, content: next };
}

/** Projects a persisted or replayed `kilocode` event payload. */
export function projectKilocodeEventForDisplay(data: unknown, revision: number): unknown {
  if (!isRecord(data) || !isRecord(data.properties)) return data;
  const name = data.event ?? data.type;
  const properties = data.properties;
  if (name === 'message.part.updated') {
    const part = projectToolPartForDisplay(properties.part, revision);
    return part === properties.part ? data : { ...data, properties: { ...properties, part } };
  }
  if (name === 'conversation.message.updated') {
    const message = projectKilo2MessageForDisplay(properties.message, revision);
    return message === properties.message
      ? data
      : { ...data, properties: { ...properties, message } };
  }
  return data;
}
