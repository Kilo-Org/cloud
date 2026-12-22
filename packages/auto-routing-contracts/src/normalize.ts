import { isCredentialKeyName } from '@kilocode/app-shared/credential-keys';
import type { JsonValue, NormalizedClassifierInput } from './input';

// Reduces a full gateway request body to the compact classifier input. Lives
// in the shared contracts package so the Next.js gateway can normalize before
// mirroring (the full body averages hundreds of kilobytes; the normalized
// input is ~2KB) while the worker keeps using the same shapes.

const TEXT_PREFIX_MAX_LENGTH = 1000;
const REDACTED_VALUE = '[REDACTED]';
const TRUNCATED_VALUE = '[TRUNCATED]';
const TRUNCATED_KEY = '[truncated]';
// Provider hints are client-supplied JSON of unbounded size; cap how much
// work the redacting copy does so a pathological payload cannot turn the
// snapshot into an O(body) walk on the gateway request path. The budget is
// consumed per visited node and per object property, and traversal stops
// (with a truncation sentinel) the moment it runs out.
const PROVIDER_HINTS_MAX_NODES = 512;
// The node budget limits how many values a snapshot holds. This limit caps how
// long each kept string value and each kept property name may be, so the
// serialized snapshot stays within the node budget times this length. Routing
// hints are short identifiers, so ordinary hints are copied unchanged.
const PROVIDER_HINTS_MAX_STRING_LENGTH = 256;
// Message content, and the Responses input, are client-supplied JSON of
// unbounded depth: no schema below `content: z.unknown()` constrains their
// shape. Every walk this module does over them stays inside a fixed amount of
// work on the synchronous request path, the way the provider-hint copy does. A
// walk that reaches its limit keeps what it gathered and answers with the
// documented null or partial result.
//
// The node and length budgets cover the text walk, which runs per message and
// stops as soon as it has the prefix. The two body-wide walks (modalities and
// the token estimate) run over the whole body, which the request size already
// bounds, so they are bounded by depth alone and keep reporting every message.
const PROMPT_WALK_MAX_NODES = 1024;
/** Bounds every walk this module does over client-supplied content. */
export const PROMPT_WALK_MAX_DEPTH = 64;
// Cleaning runs before the stored prefix is taken and is linear in the text it
// receives, so text is gathered up to this window and no further. The window has
// to be larger than any single block the cleaning passes strip, because a block
// whose closer falls outside the gathered text is kept as ordinary text: real
// agent prompts carry environment_details and file blocks of hundreds of
// kilobytes, and a window of 1,024,000 characters (1000 * 1024) covers them
// while still bounding one message's cleaning to a few tens of milliseconds. A
// block larger than the window keeps its opening text: the gathered prefix ends
// before the block's closer, so the closer is never stripped.
const PROMPT_TEXT_MAX_LENGTH = TEXT_PREFIX_MAX_LENGTH * 1024;
// Content-part `type` values that carry a tool/function result rather than text.
const TOOL_RESULT_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'function_call_output',
  'tool_call_output',
  'tool_result',
]);
// The subset whose result text lives under `output`; the rest use `content`.
const OUTPUT_KEYED_RESULT_TYPES: ReadonlySet<string> = new Set([
  'function_call_output',
  'tool_call_output',
]);
function isToolResultContentType(type: string): boolean {
  return TOOL_RESULT_CONTENT_TYPES.has(type);
}
function isOutputKeyedResultType(type: string): boolean {
  return OUTPUT_KEYED_RESULT_TYPES.has(type);
}

export type ClassifierApiKind = NormalizedClassifierInput['apiKind'];

type ProviderHintSource = {
  provider?: unknown;
  providerOptions?: unknown;
};
type CommonBody = {
  model: string;
  stream?: boolean | undefined;
  provider?: unknown;
  providerOptions?: unknown;
  tools?: unknown[] | undefined;
};

// Values the caller captured before the body was mutated (the gateway
// rewrites `model` and provider fields in place during routing). When
// provided they are used verbatim and the body's own values are ignored.
export type NormalizeOverrides = {
  requestedModel: string;
  providerHints: NormalizedClassifierInput['providerHints'];
};

function parseCommonBody(body: unknown): CommonBody | null {
  if (!isRecord(body)) return null;
  const model = body.model;
  if (typeof model !== 'string') return null;
  const trimmedModel = model.trim();
  if (trimmedModel.length === 0) return null;
  const stream = body.stream;
  if (stream !== undefined && typeof stream !== 'boolean') return null;
  const tools = body.tools;
  if (tools !== undefined && !Array.isArray(tools)) return null;
  return {
    model: trimmedModel,
    stream,
    provider: body.provider,
    providerOptions: body.providerOptions,
    tools,
  };
}

function isValidMessage(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value.role === 'string';
}

function parseMessages(value: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(value)) return null;
  for (const message of value) {
    if (!isValidMessage(message)) return null;
  }
  return value as Record<string, unknown>[];
}

export function normalizeClassifierInput(
  apiKind: ClassifierApiKind,
  body: unknown,
  overrides?: NormalizeOverrides
): NormalizedClassifierInput | null {
  const common = parseCommonBody(body);
  if (!common) return null;

  if (apiKind === 'chat_completions') {
    const messages = parseMessages((body as Record<string, unknown>).messages);
    if (!messages) return null;

    const userPrompts = firstAndLatestPromptPrefix(messages, 'user');
    return {
      apiKind,
      systemPromptPrefix: firstPromptPrefix(messages, 'system'),
      userPromptPrefix: userPrompts.first,
      latestUserPromptPrefix: userPrompts.latest,
      messageCount: messages.length,
      ...commonFields(common, overrides),
    };
  }

  if (apiKind === 'responses') {
    const data = body as Record<string, unknown>;
    const input = data.input;
    const inputMessages = Array.isArray(input) ? input : [];
    const userPrompts = firstAndLatestPromptPrefixWith(
      inputMessages,
      'user',
      inputMessageRole,
      inputMessageContent
    );
    return {
      apiKind,
      systemPromptPrefix:
        textPrefix(data.instructions) ??
        firstPromptPrefixWith(inputMessages, 'system', inputMessageRole, inputMessageContent),
      userPromptPrefix: userPrompts.first ?? textPrefix(input),
      latestUserPromptPrefix: userPrompts.latest,
      messageCount: messageCount(input),
      ...commonFields(common, overrides),
    };
  }

  if (apiKind === 'messages') {
    const data = body as Record<string, unknown>;
    const messages = parseMessages(data.messages);
    if (!messages) return null;

    const userPrompts = firstAndLatestPromptPrefix(messages, 'user');
    return {
      apiKind,
      systemPromptPrefix: textPrefix(data.system) ?? firstPromptPrefix(messages, 'system'),
      userPromptPrefix: userPrompts.first,
      latestUserPromptPrefix: userPrompts.latest,
      messageCount: messages.length,
      ...commonFields(common, overrides),
    };
  }

  if (apiKind === 'generate_content') {
    const data = body as Record<string, unknown>;
    const systemInstruction = data.systemInstruction;
    if (systemInstruction !== undefined && !isRecord(systemInstruction)) return null;
    const contents = parseContents(data.contents);
    if (!contents) return null;

    const userPrompts = firstAndLatestPromptPrefixWith(contents, 'user', contentRole, contentParts);
    return {
      apiKind,
      systemPromptPrefix: textPrefix(
        isRecord(systemInstruction) ? systemInstruction.parts : undefined
      ),
      userPromptPrefix: userPrompts.first,
      latestUserPromptPrefix: userPrompts.latest,
      messageCount: contents.length,
      ...commonFields(common, overrides),
    };
  }

  return unhandledApiKind(apiKind);
}

function parseContents(value: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(value)) return null;
  for (const content of value) {
    if (!isRecord(content)) return null;
    if (content.role !== undefined && typeof content.role !== 'string') return null;
  }
  return value as Record<string, unknown>[];
}

function inputMessageRole(item: unknown): string {
  return isRecord(item) && typeof item.role === 'string' ? item.role : '';
}

function inputMessageContent(item: unknown): unknown {
  return isRecord(item) ? item.content : undefined;
}

function contentRole(content: Record<string, unknown>): string {
  return content.role === 'model' ? 'assistant' : ((content.role as string | undefined) ?? 'user');
}

function contentParts(content: Record<string, unknown>): unknown {
  return content.parts;
}

// Exhaustive dispatch: a new ClassifierApiKind without a branch above is a type
// error at this call, instead of being parsed as `messages` and returned with a
// kind the body does not match.
function unhandledApiKind(_apiKind: never): null {
  return null;
}

function commonFields(data: CommonBody, overrides: NormalizeOverrides | undefined) {
  return {
    requestedModel: overrides?.requestedModel ?? data.model,
    hasTools: hasTools(data.tools),
    stream: data.stream === true,
    providerHints: overrides?.providerHints ?? redactProviderHints(data),
  };
}

// Snapshots provider hints into a redacted JSON value. Exported so the
// gateway can capture them before provider transforms mutate the body.
export function redactProviderHints(source: ProviderHintSource): {
  provider: JsonValue;
  providerOptions: JsonValue;
} {
  const budget = { remaining: PROVIDER_HINTS_MAX_NODES };
  return {
    provider: toJsonValue(source.provider, budget),
    providerOptions: toJsonValue(source.providerOptions, budget),
  };
}

function messageCount(input: unknown) {
  if (Array.isArray(input)) {
    return input.length;
  }

  if (typeof input === 'string') {
    return 1;
  }

  return null;
}

// Prefix extraction scans stop at the first usable message from each end:
// running the clean-text regexes over every message of a multi-hundred-turn
// agent conversation would dominate normalization cost for no extra signal.
function firstPromptPrefix(
  messages: readonly Record<string, unknown>[],
  role: string
): string | null {
  for (const message of messages) {
    if (message.role !== role) continue;
    const prefix = textPrefix(message.content);
    if (prefix) return prefix;
  }
  return null;
}

function lastPromptPrefix(
  messages: readonly Record<string, unknown>[],
  role: string
): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== role) continue;
    const prefix = textPrefix(message.content);
    if (prefix) return prefix;
  }
  return null;
}

function firstAndLatestPromptPrefix(
  messages: readonly Record<string, unknown>[],
  role: string
): { first: string | null; latest: string | null } {
  const first = firstPromptPrefix(messages, role);
  const latest = lastPromptPrefix(messages, role);
  // A latest prefix equal to the first is reported as `null`: the state only
  // carries a distinct later turn.
  return { first, latest: latest && latest !== first ? latest : null };
}

function firstPromptPrefixWith<T>(
  messages: readonly T[],
  role: string,
  getRole: (message: T) => string,
  getContent: (message: T) => unknown
): string | null {
  for (const message of messages) {
    if (getRole(message) !== role) continue;
    const prefix = textPrefix(getContent(message));
    if (prefix) return prefix;
  }
  return null;
}

function lastPromptPrefixWith<T>(
  messages: readonly T[],
  role: string,
  getRole: (message: T) => string,
  getContent: (message: T) => unknown
): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (getRole(message) !== role) continue;
    const prefix = textPrefix(getContent(message));
    if (prefix) return prefix;
  }
  return null;
}

function firstAndLatestPromptPrefixWith<T>(
  messages: readonly T[],
  role: string,
  getRole: (message: T) => string,
  getContent: (message: T) => unknown
): { first: string | null; latest: string | null } {
  const first = firstPromptPrefixWith(messages, role, getRole, getContent);
  const latest = lastPromptPrefixWith(messages, role, getRole, getContent);
  return { first, latest: latest && latest !== first ? latest : null };
}

function textPrefix(value: unknown): string | null {
  const text = cleanPromptText(textFromValue(value));

  if (text.length === 0) {
    return null;
  }

  return text.slice(0, TEXT_PREFIX_MAX_LENGTH);
}

// Message content is client-supplied and this runs synchronously on the
// gateway request path, so extraction walks the text with forward-only
// cursors: the opener search and the closer search cover ranges no earlier
// search covered, and the cost stays linear in the length of the text. A
// missing closing tag leaves the remaining text untouched and ends the pass.
type BlockPass = {
  // Opener scan. A literal opener includes the `>`; an attribute opener stops
  // at the tag name and is completed by the `>` search in `nextOpener`.
  open: RegExp;
  close: RegExp;
  attributes: boolean;
};

const BLOCK_PASSES: BlockPass[] = [
  { open: /<thinking>/gi, close: /<\/thinking>/gi, attributes: false },
  { open: /<environment_details>/gi, close: /<\/environment_details>/gi, attributes: false },
  { open: /<file/gi, close: /<\/file>/gi, attributes: true },
  { open: /<file_content/gi, close: /<\/file_content>/gi, attributes: true },
  { open: /<read_file>/gi, close: /<\/read_file>/gi, attributes: false },
  { open: /<search_files>/gi, close: /<\/search_files>/gi, attributes: false },
];

const TASK_OPEN = /<task>/i;
const TASK_CLOSE = /<\/task>/gi;
// Same character set as `\s`, and as the set `String.prototype.trim` strips.
const WHITESPACE = /\s/;
const LEADING_RESULT = /^\[[^\]]+\]\s+Result:\s*/i;
// Conservative detector for a tag opener that could appear before the bounded
// output window in any later block pass.
const OPENER_FRAGMENT =
  /<\/?(?:thinking|environment_details|file_content|file|read_file|search_files)/i;
// Longest block tag literal is shorter than this, so a bounded opener search
// can include this much lookahead without scanning the whole message.
const OPENER_LOOKAHEAD = 32;

type OpenerMatch = { start: number; end: number };

// Next opener at or after `from`, or null when none can match. An attribute
// opener is the tag name, then `>`, or one whitespace character and the next
// `>` anywhere after it.
function nextOpener(pass: BlockPass, text: string, from: number): OpenerMatch | null {
  pass.open.lastIndex = from;
  for (;;) {
    const open = pass.open.exec(text);
    if (!open) return null;

    const end = open.index + open[0].length;
    if (!pass.attributes) return { start: open.index, end };

    const following = text[end];
    if (following === '>') return { start: open.index, end: end + 1 };
    if (following !== undefined && WHITESPACE.test(following)) {
      const bracket = text.indexOf('>', end + 1);
      // No `>` left in the text: this opener fails, so every later one does.
      return bracket < 0 ? null : { start: open.index, end: bracket + 1 };
    }

    pass.open.lastIndex = end;
  }
}

// Bounded opener search: only openers that start before `stopBefore` can affect
// the retained prefix. The small slice keeps a no-op pass from scanning a
// multi-hundred-kilobyte message just to discover there is no tag at all.
function openerBefore(
  pass: BlockPass,
  text: string,
  from: number,
  stopBefore: number
): OpenerMatch | null {
  if (from >= stopBefore || from >= text.length) return null;
  const sliceEnd = Math.min(text.length, stopBefore + OPENER_LOOKAHEAD);
  const slice = text.slice(from, sliceEnd);
  pass.open.lastIndex = 0;
  for (;;) {
    const open = pass.open.exec(slice);
    if (!open) return null;

    const start = from + open.index;
    if (start >= stopBefore) return null;
    const end = start + open[0].length;
    if (!pass.attributes) return { start, end };

    const following = text[end];
    if (following === '>') return { start, end: end + 1 };
    if (following !== undefined && WHITESPACE.test(following)) {
      const bracket = text.indexOf('>', end + 1);
      return bracket < 0 ? null : { start, end: bracket + 1 };
    }

    pass.open.lastIndex = open.index + open[0].length;
  }
}

// Replaces every `open ... close` block with a single space: left to right,
// non-overlapping, nearest closer. A block whose closer is missing, and the
// text before the first opener, are kept as they are.
function stripBlocks(text: string, pass: BlockPass): string {
  let stripped = '';
  let cursor = 0;
  for (;;) {
    const open = nextOpener(pass, text, cursor);
    if (!open) break;

    pass.close.lastIndex = open.end;
    const close = pass.close.exec(text);
    if (!close) break;

    stripped += text.slice(cursor, open.start) + ' ';
    cursor = close.index + close[0].length;
  }

  return stripped + text.slice(cursor);
}

type BoundedStrip = { text: string; truncated: boolean };

// Same result as `stripBlocks` for the first `limit` output characters. Large
// blocks are skipped by their closer without materializing the stripped body.
function stripBlocksBounded(text: string, pass: BlockPass, limit: number): BoundedStrip {
  const parts: string[] = [];
  let length = 0;
  let cursor = 0;
  let truncated = false;

  const append = (piece: string): boolean => {
    if (piece.length === 0) return false;
    const remaining = limit - length;
    if (piece.length >= remaining) {
      if (piece.length > remaining) truncated = true;
      if (remaining > 0) parts.push(remaining === piece.length ? piece : piece.slice(0, remaining));
      length = limit;
      return true;
    }
    parts.push(piece);
    length += piece.length;
    return false;
  };

  for (;;) {
    if (length >= limit) {
      if (cursor < text.length) truncated = true;
      break;
    }
    const needed = limit - length;
    const stopBefore = cursor + needed;
    const open = openerBefore(pass, text, cursor, stopBefore);
    if (!open) {
      const takeEnd = Math.min(text.length, stopBefore);
      const piece = text.slice(cursor, takeEnd);
      append(piece);
      if (takeEnd < text.length) truncated = true;
      break;
    }

    const before = text.slice(cursor, open.start);
    if (append(before)) {
      truncated = true;
      break;
    }
    pass.close.lastIndex = open.end;
    const close = pass.close.exec(text);
    if (!close) {
      const beforeLength = length;
      const tail = text.slice(open.start);
      if (append(tail) && open.start + (limit - beforeLength) < text.length) {
        truncated = true;
      }
      return { text: parts.join(''), truncated };
    }
    if (append(' ')) {
      const closeEnd = close.index + close[0].length;
      truncated = closeEnd < text.length;
      break;
    }
    cursor = close.index + close[0].length;
  }

  return { text: parts.join(''), truncated };
}

function hasRemainingOpener(text: string): boolean {
  OPENER_FRAGMENT.lastIndex = 0;
  if (OPENER_FRAGMENT.test(text)) return true;
  // The retained prefix can end in the middle of a tag name, in which case the
  // full opener only becomes visible in the unretained suffix.
  const partialStart = Math.max(0, text.length - OPENER_LOOKAHEAD);
  const lastAngle = text.lastIndexOf('<');
  return lastAngle >= partialStart;
}

function applyFullBlockPasses(text: string): string {
  let cleaned = text;
  for (const pass of BLOCK_PASSES) {
    cleaned = stripBlocks(cleaned, pass);
  }
  return cleaned;
}

function applyBoundedBlockPasses(
  text: string,
  limit: number
): { text: string; truncated: boolean; conflict: boolean } {
  let current = text;
  let truncated = false;
  for (let index = 0; index < BLOCK_PASSES.length; index++) {
    const result = stripBlocksBounded(current, BLOCK_PASSES[index], limit);
    current = result.text;
    if (result.truncated) {
      truncated = true;
      if (index + 1 < BLOCK_PASSES.length && hasRemainingOpener(current)) {
        return { text: current, truncated, conflict: true };
      }
      break;
    }
  }
  return { text: current, truncated, conflict: false };
}

function extractTaskText(text: string): string {
  const open = TASK_OPEN.exec(text);
  if (!open) return text;

  TASK_CLOSE.lastIndex = open.index + open[0].length;
  const close = TASK_CLOSE.exec(text);
  if (!close) return text;

  return text.slice(open.index + open[0].length, close.index).trim();
}

function isWhitespaceCode(code: number): boolean {
  if (code === 32 || (code >= 9 && code <= 13)) return true;
  if (code < 128) return false;
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

const ERROR_TAG_CODES = [101, 114, 114, 111, 114];

function isErrorTagAt(text: string, index: number): boolean {
  if (index + 7 > text.length) return false;
  if (text.charCodeAt(index) !== 91 || text.charCodeAt(index + 6) !== 93) return false;
  for (let offset = 0; offset < ERROR_TAG_CODES.length; offset++) {
    let code = text.charCodeAt(index + 1 + offset);
    if (code >= 65 && code <= 90) code += 32;
    if (code !== ERROR_TAG_CODES[offset]) return false;
  }
  return true;
}

// Applies the trailing Result/ERROR/whitespace pipeline in one pass, retaining
// only the first TEXT_PREFIX_MAX_LENGTH normalized characters.
function normalizePromptPrefix(text: string, truncated = false): string {
  let cursor = 0;
  if (text.charCodeAt(0) === 91) {
    const leading = LEADING_RESULT.exec(text);
    if (leading) cursor = leading[0].length;
  }

  let result = '';
  let pendingSpace = false;
  for (let index = cursor; index < text.length; index++) {
    if (result.length >= TEXT_PREFIX_MAX_LENGTH) break;
    // A truncated text can end inside an `[ERROR]` tag. Stop before any `[`
    // whose tag cannot be checked in the retained text, so the caller expands
    // the prefix window instead of emitting a partial tag.
    if (truncated && index + 7 > text.length && text.charCodeAt(index) === 91) break;
    if (isErrorTagAt(text, index)) break;
    const code = text.charCodeAt(index);
    if (isWhitespaceCode(code)) {
      if (result.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      result += ' ';
      pendingSpace = false;
      if (result.length >= TEXT_PREFIX_MAX_LENGTH) break;
    }
    result += text[index];
  }
  return result;
}

function cleanPromptText(text: string): string {
  const extracted = extractTaskText(text);
  let limit = TEXT_PREFIX_MAX_LENGTH * 4;
  for (;;) {
    const bounded = applyBoundedBlockPasses(extracted, limit);
    if (bounded.conflict) {
      return normalizePromptPrefix(applyFullBlockPasses(extracted));
    }
    if (!bounded.truncated || extracted.charCodeAt(0) !== 91) {
      const prefix = normalizePromptPrefix(bounded.text, bounded.truncated);
      if (!bounded.truncated || prefix.length >= TEXT_PREFIX_MAX_LENGTH) return prefix;
    }
    if (limit >= Math.max(extracted.length, TEXT_PREFIX_MAX_LENGTH)) {
      return normalizePromptPrefix(applyFullBlockPasses(extracted));
    }
    limit = Math.min(PROMPT_TEXT_MAX_LENGTH, limit * 4);
  }
}

// Explicit-stack walk over a client-supplied content value: an array
// contributes the non-empty text of its children joined by `\n`, an object
// contributes `text`, then a string `content`, then the text of its own
// `content`, and a redundant tool-result part contributes nothing. The walk
// keeps its own stack because a content value can nest arbitrarily deep; the
// node and depth budgets end it, and the length budget stops it at the window
// the cleaning passes receive.
type TextWalkFrame =
  // `children` is how many child values were pushed, in document order.
  { kind: 'join'; children: number } | { kind: 'value'; value: unknown; depth: number };

function textFromValue(value: unknown): string {
  const work: TextWalkFrame[] = [{ kind: 'value', value, depth: 0 }];
  // Text of the completed frames; a frame pops what its children pushed.
  const results: string[] = [];
  let remainingNodes = PROMPT_WALK_MAX_NODES;
  let remainingChars = PROMPT_TEXT_MAX_LENGTH;

  // Keeps at most the remaining window of one text value.
  const keep = (text: string) => {
    const kept = text.slice(0, remainingChars);
    remainingChars -= kept.length;
    results.push(kept);
  };

  for (let frame = work.pop(); frame; frame = work.pop()) {
    if (frame.kind === 'join') {
      const parts: string[] = [];
      // Results were pushed in document order, so pop back-to-front.
      for (let index = 0; index < frame.children; index++) {
        parts.push(results.pop() ?? '');
      }
      results.push(parts.filter(Boolean).reverse().join('\n'));
      continue;
    }

    if (remainingNodes <= 0 || frame.depth > PROMPT_WALK_MAX_DEPTH) {
      results.push('');
      continue;
    }
    remainingNodes -= 1;

    const node = frame.value;

    if (typeof node === 'string') {
      keep(node);
      continue;
    }

    if (Array.isArray(node)) {
      // Push children back-to-front so they are visited in document order, and
      // only as many as the node budget still allows.
      const pushed = Math.min(node.length, remainingNodes);
      if (pushed === 0) {
        results.push('');
        continue;
      }
      work.push({ kind: 'join', children: pushed });
      for (let index = pushed - 1; index >= 0; index--) {
        work.push({ kind: 'value', value: node[index], depth: frame.depth + 1 });
      }
      continue;
    }

    if (!isRecord(node)) {
      results.push('');
      continue;
    }

    if (typeof node.type === 'string' && isToolResultContentType(node.type)) {
      results.push('');
      continue;
    }

    if (typeof node.text === 'string') {
      keep(node.text);
      continue;
    }

    if (typeof node.content === 'string') {
      keep(node.content);
      continue;
    }

    work.push({ kind: 'value', value: node.content, depth: frame.depth + 1 });
  }

  return results.pop() ?? '';
}

function hasTools(tools: unknown[] | undefined) {
  return Array.isArray(tools) && tools.length > 0;
}

function toJsonValue(value: unknown, budget: { remaining: number }): JsonValue {
  if (budget.remaining <= 0) {
    return TRUNCATED_VALUE;
  }
  budget.remaining -= 1;

  if (value === null || typeof value === 'undefined') {
    return null;
  }

  if (typeof value === 'string') {
    return value.length > PROVIDER_HINTS_MAX_STRING_LENGTH
      ? value.slice(0, PROVIDER_HINTS_MAX_STRING_LENGTH) + TRUNCATED_VALUE
      : value;
  }

  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  if (Array.isArray(value)) {
    const result: JsonValue[] = [];
    for (const item of value) {
      if (budget.remaining <= 0) {
        result.push(TRUNCATED_VALUE);
        break;
      }
      result.push(toJsonValue(item, budget));
    }
    return result;
  }

  if (!isRecord(value)) {
    return null;
  }

  const result: { [key: string]: JsonValue } = {};
  // for-in (not Object.entries) so a huge object does not materialize every
  // entry up front; the loop breaks as soon as the budget runs out.
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (budget.remaining <= 0) {
      result[TRUNCATED_KEY] = TRUNCATED_VALUE;
      break;
    }
    budget.remaining -= 1;
    result[keptKey(key)] = isCredentialKeyName(key)
      ? REDACTED_VALUE
      : toJsonValue(value[key], budget);
  }

  return result;
}

// Property names reach the snapshot too, so the same cap applies to them. The
// sensitive-key check above still reads the caller's original name. Names that
// share their first characters keep distinct entries through the fingerprint.
function keptKey(key: string) {
  return key.length > PROVIDER_HINTS_MAX_STRING_LENGTH
    ? `${key.slice(0, PROVIDER_HINTS_MAX_STRING_LENGTH)}[truncated:${keyFingerprint(key)}]`
    : key;
}

// FNV-1a over the whole name: synchronous, dependency-free, and stable across
// the gateway and the worker.
function keyFingerprint(key: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

// True only for a non-array object, so the narrowed type matches what the
// predicate promises: an array is not a string-keyed record.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Exact JSON.stringify string length for a string, without allocating the
// quoted/escaped copy. Matches JS well-formed JSON.stringify: control
// characters use short escapes where available, lone surrogates are escaped,
// and valid surrogate pairs stay as two units.
function estimateJsonStringLength(value: string): number {
  let length = 2;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 34 || code === 92) {
      length += 2;
    } else if (code === 8 || code === 9 || code === 10 || code === 12 || code === 13) {
      length += 2;
    } else if (code < 0x20) {
      length += 6;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 2;
        index += 1;
      } else {
        length += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      length += 6;
    } else {
      length += 1;
    }
  }
  return length;
}

// Serialized JSON length without materializing the JSON string. Used for
// tool-call payloads, which can be the largest part of a request; skipping
// the temporary copy keeps those payloads from doubling heap traffic.
function estimateJsonLength(value: unknown, depth = 0): number {
  if (depth > PROMPT_WALK_MAX_DEPTH) return 0;
  if (value === null) return 4;
  if (typeof value === 'string') return estimateJsonStringLength(value);
  if (typeof value === 'boolean') return value ? 4 : 5;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value).length : 4;
  }
  if (typeof value !== 'object') return 0;

  if (Array.isArray(value)) {
    let length = 2;
    for (let index = 0; index < value.length; index++) {
      if (index > 0) length += 1;
      const item: unknown = value[index];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        length += 4;
      } else {
        length += estimateJsonLength(item, depth + 1);
      }
    }
    return length;
  }

  const record = value as Record<string, unknown>;
  let length = 2;
  let first = true;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const property = record[key];
    if (property === undefined || typeof property === 'function' || typeof property === 'symbol') {
      continue;
    }
    if (!first) length += 1;
    first = false;
    length += estimateJsonStringLength(key) + 1 + estimateJsonLength(property, depth + 1);
  }
  return length;
}

// ---------- Capability-aware routing helpers ----------

export type MediaPartModality = 'image' | 'file';

// Modalities the routing worker actively enforces against
// `model_stats.input_modalities`. Required modalities outside this set are
// intentionally ignored: they pass the filter today even though we have no way
// to confirm candidate support. The web pool-coverage warning reads this same
// list so it claims fallback behavior only for modalities the worker enforces.
export const ENFORCED_INPUT_MODALITIES: ReadonlyArray<MediaPartModality> = ['image', 'file'];

// Walks OpenAI chat completions, OpenAI Responses, Anthropic Messages, and Gemini generateContent
// bodies looking for multimodal content parts. Returns the deduped, sorted
// set of capability tokens the request demands. This is independent of
// `normalizeClassifierInput` because (a) it inspects the raw gateway body
// before the request is mutated, and (b) it does not care about text —
// only which modalities a model must support. Malformed/unknown shapes
// are silently ignored; the caller treats an empty result as "text only".
export function detectRequiredInputModalities(body: unknown): MediaPartModality[] {
  const found = new Set<MediaPartModality>();
  collectModalities(body, found, 0, 'body');

  if (found.size === 0) {
    return [];
  }

  return [...found].sort();
}

// The role of a record in a request body. A key name means different things at
// different levels, and the role picks the meaning.
type ModalityRole = 'body' | 'message' | 'part';

// Child keys per role, with the role of the records each key holds.
const MODALITY_CHILD_ROLES: Record<ModalityRole, Record<string, ModalityRole>> = {
  body: {
    messages: 'message',
    input: 'message',
    system: 'part',
    contents: 'message',
    systemInstruction: 'message',
  },
  message: { content: 'part', parts: 'part' },
  part: { parts: 'part' },
};

// Content-part `type` values that carry media rather than text, and the input
// modality each one requires. The modality walk and the routing token
// estimator both read this one map, so the estimate excludes exactly the types
// the capability gate recognizes.
const MEDIA_PART_MODALITY: Record<string, MediaPartModality | undefined> = {
  image_url: 'image',
  image: 'image',
  input_image: 'image',
  file: 'file',
  input_file: 'file',
  document: 'file',
};

// The same body reaches this walk as reaches the text walk, with the same
// unbounded nesting. Its work is already linear in the parsed body, which the
// request size bounds, and every level costs one node per message, so the
// walk is bounded by depth alone: a node count would stop it inside a long
// conversation and silently drop a modality from the newest turn. A value
// nested past the depth limit keeps what was found before it, which is the
// documented "malformed shapes are ignored" result.
function collectModalities(
  value: unknown,
  out: Set<MediaPartModality>,
  depth: number,
  role: ModalityRole
): void {
  if (value === null || value === undefined) return;
  if (depth > PROMPT_WALK_MAX_DEPTH) return;

  if (Array.isArray(value)) {
    for (const item of value) {
      collectModalities(item, out, depth + 1, role);
    }
    return;
  }

  if (!isRecord(value)) return;

  // The walk follows the request structure by role, instead of visiting the
  // same key names at every level. A body holds its messages under `messages`
  // or `input`, and its system prompt under `system`. A message holds its
  // content parts under `content` or `parts`. A part holds nested parts under
  // `parts`. `input` is a message list only on a body. On a `tool_use` record
  // it holds tool arguments. `content` is a part list only on a message. On a
  // `tool_result` record it usually holds tool output. Keying the walk by role
  // keeps it out of tool payloads, which reuse these names.
  const childRoles = MODALITY_CHILD_ROLES[role];
  for (const key of Object.keys(childRoles)) {
    collectModalities(value[key], out, depth + 1, childRoles[key]);
  }

  // A tool record can list content blocks that the model receives, and those
  // blocks can be images. An Anthropic `tool_result` part holds them under
  // `content`; an OpenAI Responses `function_call_output` item holds them
  // under `output`. Only an array is such a list. A string or an object is
  // tool payload, so the walk leaves it alone.
  if (role === 'part' && Array.isArray(value.content)) {
    collectModalities(value.content, out, depth + 1, 'part');
  }
  if (role === 'message' && Array.isArray(value.output)) {
    collectModalities(value.output, out, depth + 1, 'part');
  }

  // Media detection runs only on a content part. Nothing else in the body
  // describes what the model must accept.
  if (role !== 'part') return;

  // Typed content parts: OpenAI Responses `input_image` / `input_file`,
  // OpenAI chat `image_url`, Anthropic `image` / `document`. `type` is
  // client-supplied, so the lookup takes an own key only: an index read would
  // also answer for inherited keys such as `constructor` or `toString`.
  const type = value.type;
  if (typeof type === 'string') {
    const modality = Object.hasOwn(MEDIA_PART_MODALITY, type)
      ? MEDIA_PART_MODALITY[type]
      : undefined;
    if (modality !== undefined) {
      out.add(modality);
    }
  }

  // Guards against callers that omit the `type` discriminator on a part. The
  // presence of a known media field on that part is itself sufficient signal.
  // A bare `image_url` / `input_image` / `input_file` key counts only on a
  // part, because tool arguments and tool output use those names for ordinary
  // payloads. We do NOT treat a bare `file` key as a signal: it collides with
  // ordinary tool output (e.g. a `read_file` result whose `content` is
  // `{ file: ... }`), and the typed `file`/`input_file`/`document` cases above
  // already cover the real Responses/Anthropic file shapes.
  if ('image_url' in value || 'input_image' in value) {
    out.add('image');
  }
  if ('input_file' in value) {
    out.add('file');
  }

  // Gemini parts carry media as `inlineData` or `fileData`, typed by their MIME type.
  for (const media of [value.inlineData, value.fileData]) {
    if (!isRecord(media)) continue;
    out.add(
      typeof media.mimeType === 'string' && media.mimeType.startsWith('image/') ? 'image' : 'file'
    );
  }
}

export type RoutingRequestAnalysis = {
  input: NormalizedClassifierInput;
  requiredInputModalities: MediaPartModality[];
  promptTokensEstimate: number;
};

// Normalizes the classifier input and computes the capability hints in one
// request analysis. The body is validated directly (without schema cloning),
// and modalities plus token text are collected in a shared walk over the body.
export function analyzeRoutingRequest(
  apiKind: ClassifierApiKind,
  body: unknown,
  overrides?: NormalizeOverrides
): RoutingRequestAnalysis | null {
  const input = normalizeClassifierInput(apiKind, body, overrides);
  if (!input) return null;

  const found = new Set<MediaPartModality>();
  const textChars = walkRoutingBody(body as Record<string, unknown>, found);
  const reservation = readOutputReservation(body as Record<string, unknown>);
  const raw = textChars / 4 + reservation;
  const rounded = Math.round(raw);
  const promptTokensEstimate = rounded <= 0 && raw > 0 ? 1 : rounded;

  return {
    input,
    requiredInputModalities: found.size === 0 ? [] : [...found].sort(),
    promptTokensEstimate,
  };
}

function collectPartMedia(value: Record<string, unknown>, out: Set<MediaPartModality>): void {
  const type = value.type;
  if (typeof type === 'string') {
    const modality = Object.hasOwn(MEDIA_PART_MODALITY, type)
      ? MEDIA_PART_MODALITY[type]
      : undefined;
    if (modality !== undefined) out.add(modality);
  }
  if ('image_url' in value || 'input_image' in value) out.add('image');
  if ('input_file' in value) out.add('file');

  const inlineData = value.inlineData;
  if (isRecord(inlineData)) {
    out.add(
      typeof inlineData.mimeType === 'string' && inlineData.mimeType.startsWith('image/')
        ? 'image'
        : 'file'
    );
  }
  const fileData = value.fileData;
  if (isRecord(fileData)) {
    out.add(
      typeof fileData.mimeType === 'string' && fileData.mimeType.startsWith('image/')
        ? 'image'
        : 'file'
    );
  }
}

function walkRoutingBody(body: Record<string, unknown>, out: Set<MediaPartModality>): number {
  let total = 0;

  const messages = body.messages;
  if (Array.isArray(messages)) {
    for (const message of messages) {
      total += walkMessageDual(message, 2, 1, out);
    }
  } else if (messages !== undefined) {
    collectModalities(messages, out, 1, 'message');
  }

  const system = body.system;
  if (typeof system === 'string') {
    total += system.length;
  } else if (Array.isArray(system)) {
    for (const part of system) {
      total += walkPartDual(part, 2, 1, out);
    }
  } else if (system !== undefined) {
    collectModalities(system, out, 1, 'part');
  }

  const contents = body.contents;
  if (Array.isArray(contents)) {
    for (const content of contents) {
      total += walkMessageDual(content, 2, 1, out);
    }
  } else if (contents !== undefined) {
    collectModalities(contents, out, 1, 'message');
  }

  const systemInstruction = body.systemInstruction;
  if (isRecord(systemInstruction)) {
    total += walkMessageDual(systemInstruction, 1, 1, out);
  } else if (systemInstruction !== undefined) {
    collectModalities(systemInstruction, out, 1, 'message');
  }

  if (typeof body.instructions === 'string') {
    total += body.instructions.length;
  }

  if ('input' in body) {
    total += walkResponsesInputDual(body.input, 1, 1, out);
  }

  return total;
}

function walkMessageDual(
  value: unknown,
  mDepth: number,
  tDepth: number,
  out: Set<MediaPartModality>
): number {
  if (Array.isArray(value)) {
    if (mDepth <= PROMPT_WALK_MAX_DEPTH) {
      collectModalities(value, out, mDepth, 'message');
    }
    return 0;
  }
  if (!isRecord(value)) return 0;

  let total = 0;
  const modalityActive = mDepth <= PROMPT_WALK_MAX_DEPTH;
  const tokenActive = tDepth <= PROMPT_WALK_MAX_DEPTH;

  const content = value.content;
  if (typeof content === 'string') {
    if (tokenActive) total += content.length;
  } else if (Array.isArray(content)) {
    if (tokenActive) {
      for (const part of content) {
        total += walkPartDual(part, mDepth + 2, tDepth + 1, out);
      }
    } else if (modalityActive) {
      collectModalities(content, out, mDepth + 1, 'part');
    }
  } else if (isRecord(content)) {
    if (tokenActive) {
      total += walkPartDual(content, mDepth + 1, tDepth + 1, out);
    } else if (modalityActive) {
      collectModalities(content, out, mDepth + 1, 'part');
    }
  }

  const parts = value.parts;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (modalityActive) collectModalities(part, out, mDepth + 2, 'part');
      if (tokenActive && isRecord(part)) {
        if (typeof part.text === 'string') total += part.text.length;
        if (isRecord(part.functionCall)) {
          total += estimateJsonLength(part.functionCall.args ?? {});
        }
        if (isRecord(part.functionResponse)) {
          total += estimateJsonLength(part.functionResponse.response ?? {});
        }
      }
    }
  } else if (parts !== undefined && modalityActive) {
    collectModalities(parts, out, mDepth + 1, 'part');
  }

  const output = value.output;
  if (modalityActive && Array.isArray(output)) {
    collectModalities(output, out, mDepth + 1, 'part');
  }

  const toolCalls = value.tool_calls;
  if (tokenActive && Array.isArray(toolCalls)) {
    for (const toolCall of toolCalls) {
      if (
        isRecord(toolCall) &&
        isRecord(toolCall.function) &&
        typeof toolCall.function.arguments === 'string'
      ) {
        total += toolCall.function.arguments.length;
      }
    }
  }

  return total;
}

function walkPartDual(
  value: unknown,
  mDepth: number,
  tDepth: number,
  out: Set<MediaPartModality>
): number {
  if (typeof value === 'string') return value.length;
  if (!isRecord(value)) {
    if (Array.isArray(value) && mDepth <= PROMPT_WALK_MAX_DEPTH) {
      collectModalities(value, out, mDepth, 'part');
    }
    return 0;
  }

  const modalityActive = mDepth <= PROMPT_WALK_MAX_DEPTH;
  if (modalityActive) {
    const parts = value.parts;
    if (parts !== undefined) collectModalities(parts, out, mDepth + 1, 'part');
    const content = value.content;
    if (Array.isArray(content)) collectModalities(content, out, mDepth + 1, 'part');
    collectPartMedia(value, out);
  }

  if (tDepth > PROMPT_WALK_MAX_DEPTH) return 0;

  const type = value.type;
  if (typeof type === 'string') {
    if (Object.hasOwn(MEDIA_PART_MODALITY, type)) {
      return 0;
    }
    if (type === 'text' || type === 'input_text') {
      return typeof value.text === 'string' ? value.text.length : 0;
    }
    if (type === 'tool_use') {
      return value.input !== undefined && value.input !== null
        ? estimateJsonLength(value.input)
        : 0;
    }
    if (isToolResultContentType(type)) {
      const text = isOutputKeyedResultType(type) ? (value.output ?? value.content) : value.content;
      if (typeof text === 'string') return text.length;
      if (Array.isArray(text)) {
        let total = 0;
        for (const item of text) total += sumContentPartTextChars(item, tDepth + 1);
        return total;
      }
      return 0;
    }
  }

  if (typeof value.text === 'string') return value.text.length;
  if (typeof value.content === 'string') return value.content.length;
  if (Array.isArray(value.content)) {
    let total = 0;
    for (const item of value.content) total += sumContentPartTextChars(item, tDepth + 1);
    return total;
  }
  return 0;
}

function walkResponsesInputDual(
  input: unknown,
  mDepth: number,
  tDepth: number,
  out: Set<MediaPartModality>
): number {
  if (typeof input === 'string') return input.length;
  if (Array.isArray(input)) {
    const modalityActive = mDepth <= PROMPT_WALK_MAX_DEPTH;
    const tokenActive = tDepth <= PROMPT_WALK_MAX_DEPTH;
    let total = 0;
    for (const item of input) {
      if (typeof item === 'string') {
        if (tokenActive) total += item.length;
        continue;
      }
      if (Array.isArray(item)) {
        if (modalityActive) collectModalities(item, out, mDepth + 1, 'message');
        continue;
      }
      if (!isRecord(item)) continue;

      if (tokenActive) {
        const type = item.type;
        if (typeof type === 'string' && isOutputKeyedResultType(type)) {
          if (modalityActive) collectModalities(item, out, mDepth + 1, 'message');
          total += sumContentPartTextChars(item, tDepth + 1);
          continue;
        }
        if (typeof type === 'string' && type === 'function_call') {
          if (modalityActive) collectModalities(item, out, mDepth + 1, 'message');
          if (typeof item.arguments === 'string') total += item.arguments.length;
          continue;
        }
      }
      total += walkMessageDual(item, mDepth + 1, tDepth + 1, out);
    }
    return total;
  }
  if (isRecord(input)) {
    return walkMessageDual(input, mDepth, tDepth + 1, out);
  }
  return 0;
}

// Routing-only token estimator. Deliberately distinct from the gateway's
// per-request `estimateTokenCount`, which mis-counts base64 image payloads
// as text. This estimator is a *capability gate* — its sole job is to
// produce a positive-integer hint that the worker can compare against
// model context limits. It must:
//   * include only textual content (plain `content` strings, `text` /
//     `input_text` part text, system strings, and tool-call payload
//     strings — which dominate agentic traffic),
//   * exclude media payload strings (image URLs, base64/data URLs,
//     file/document data) regardless of their length,
//   * add the body's output-token reservation when present,
//   * never return 0 when there is any text at all, and
//   * never return a fractional value (downstream schema is int).
export function estimateRoutingTokens(body: unknown): number {
  if (!isRecord(body)) return 0;

  const textChars = sumBodyTextChars(body, 0);
  const reservation = readOutputReservation(body);
  const raw = textChars / 4 + reservation;

  const rounded = Math.round(raw);
  if (rounded <= 0 && raw > 0) return 1;
  return rounded;
}

// Walks known container structures (messages, input, system, instructions)
// and extracts text from content parts. Does NOT recurse into arbitrary
// object fields — that would count `model`, `role`, tool definitions, etc.
// The nesting it follows is client-supplied, so it is bounded by depth like
// the modality walk: a node count would stop counting partway through a long
// conversation and under-report the context the request needs.
function sumBodyTextChars(body: Record<string, unknown>, depth: number): number {
  if (depth > PROMPT_WALK_MAX_DEPTH) return 0;

  let total = 0;

  // OpenAI chat completions / Anthropic messages: messages[]
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      total += sumMessageTextChars(msg, depth + 1);
    }
  }

  // Anthropic: top-level system field (string or parts array)
  const system = body.system;
  if (typeof system === 'string') {
    total += system.length;
  } else if (Array.isArray(system)) {
    for (const part of system) {
      total += sumContentPartTextChars(part, depth + 1);
    }
  }

  // Gemini generateContent: contents[] and systemInstruction, whose content is in `parts`
  if (Array.isArray(body.contents)) {
    for (const content of body.contents) {
      total += sumMessageTextChars(content, depth + 1);
    }
  }
  if (isRecord(body.systemInstruction)) {
    total += sumMessageTextChars(body.systemInstruction, depth + 1);
  }

  // Responses API: instructions (string) and input (string or array)
  if (typeof body.instructions === 'string') {
    total += body.instructions.length;
  }
  if ('input' in body) {
    total += sumResponsesInputChars(body.input, depth + 1);
  }

  return total;
}

function sumMessageTextChars(msg: unknown, depth: number): number {
  if (!isRecord(msg)) return 0;
  if (depth > PROMPT_WALK_MAX_DEPTH) return 0;

  let total = 0;

  // Content: string, parts array, or part object
  const content = msg.content;
  if (typeof content === 'string') {
    total += content.length;
  } else if (Array.isArray(content)) {
    for (const part of content) {
      total += sumContentPartTextChars(part, depth + 1);
    }
  } else if (isRecord(content)) {
    total += sumContentPartTextChars(content, depth + 1);
  }

  // Gemini parts: text, and function call arguments and results as JSON
  if (Array.isArray(msg.parts)) {
    for (const part of msg.parts) {
      if (!isRecord(part)) continue;
      if (typeof part.text === 'string') total += part.text.length;
      if (isRecord(part.functionCall)) {
        total += estimateJsonLength(part.functionCall.args ?? {});
      }
      if (isRecord(part.functionResponse)) {
        total += estimateJsonLength(part.functionResponse.response ?? {});
      }
    }
  }

  // OpenAI assistant tool_calls: count function.arguments strings
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (isRecord(tc) && isRecord(tc.function) && typeof tc.function.arguments === 'string') {
        total += tc.function.arguments.length;
      }
    }
  }

  return total;
}

function sumContentPartTextChars(part: unknown, depth: number): number {
  if (typeof part === 'string') return part.length;
  if (!isRecord(part)) return 0;
  if (depth > PROMPT_WALK_MAX_DEPTH) return 0;

  const type = part.type;

  // Media parts: zero contribution regardless of payload size. The own-key
  // check keeps an inherited key such as `constructor` from reading as media.
  if (typeof type === 'string') {
    if (Object.hasOwn(MEDIA_PART_MODALITY, type)) {
      return 0;
    }

    // Text parts
    if (type === 'text' || type === 'input_text') {
      return typeof part.text === 'string' ? part.text.length : 0;
    }

    // Anthropic tool_use: count serialized input (can dominate agentic traffic)
    if (type === 'tool_use') {
      if (part.input !== undefined && part.input !== null) {
        return estimateJsonLength(part.input);
      }
      return 0;
    }

    // Tool/function result content strings.
    // Anthropic/Chat Completions tool results use `content`; OpenAI Responses
    // `function_call_output` and `tool_call_output` items use `output`.
    if (isToolResultContentType(type)) {
      const text = isOutputKeyedResultType(type) ? (part.output ?? part.content) : part.content;
      if (typeof text === 'string') return text.length;
      if (Array.isArray(text)) {
        return text.reduce(
          (sum: number, p: unknown) => sum + sumContentPartTextChars(p, depth + 1),
          0
        );
      }
      return 0;
    }
  }

  // Untyped part: try to extract text from common fields
  if (typeof part.text === 'string') return part.text.length;
  if (typeof part.content === 'string') return part.content.length;
  if (Array.isArray(part.content)) {
    return part.content.reduce(
      (sum: number, p: unknown) => sum + sumContentPartTextChars(p, depth + 1),
      0
    );
  }

  return 0;
}

// Responses API input: string, array of messages/parts, or object
function sumResponsesInputChars(input: unknown, depth: number): number {
  if (typeof input === 'string') return input.length;
  if (depth > PROMPT_WALK_MAX_DEPTH) return 0;

  if (Array.isArray(input)) {
    let total = 0;
    for (const item of input) {
      if (typeof item === 'string') {
        total += item.length;
      } else if (isRecord(item)) {
        const type = item.type;
        // Responses API typed parts
        if (typeof type === 'string' && isOutputKeyedResultType(type)) {
          total += sumContentPartTextChars(item, depth + 1);
        } else if (typeof type === 'string' && type === 'function_call') {
          // Responses API function_call: count arguments string
          if (typeof item.arguments === 'string') {
            total += item.arguments.length;
          }
        } else {
          // Message-like object with role and content
          total += sumMessageTextChars(item, depth + 1);
        }
      }
    }
    return total;
  }
  if (isRecord(input)) {
    // Single message-like object
    return sumMessageTextChars(input, depth + 1);
  }
  return 0;
}

function readOutputReservation(body: Record<string, unknown>): number {
  const generationConfig = isRecord(body.generationConfig) ? body.generationConfig : undefined;
  const candidates = [
    body.max_tokens,
    body.max_completion_tokens,
    body.max_output_tokens,
    generationConfig?.maxOutputTokens,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return candidate;
    }
  }
  return 0;
}
