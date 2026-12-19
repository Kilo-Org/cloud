import * as z from 'zod';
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
// Credential keys are matched on token boundaries: key names split at
// separators, digits, and camelCase humps into tokens, and a credential token
// matches exactly, so ordinary words that merely contain those letters stay
// intact. A credential word joined to a credential qualifier without any
// boundary counts as a credential key.
const SENSITIVE_KEY_WORDS = [
  'apikey',
  'authorization',
  'cookie',
  'credential',
  'key',
  'pass',
  'passkey',
  'passphrase',
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
];
// A vendor name joined directly to a short password word (`dbpass`, `pgpass`,
// `mongopass`) is a credential key only when the vendor is listed here, because a
// broader rule would also classify ordinary words that end in `pass`, such as
// `compass`. The list holds the products whose clients ship such a key name.
const SENSITIVE_KEY_QUALIFIERS = [
  'access',
  'account',
  'api',
  'app',
  'auth',
  'client',
  'db',
  'encryption',
  'master',
  'mongo',
  'mssql',
  'mysql',
  'oracle',
  'pg',
  'postgres',
  'postgresql',
  'private',
  'public',
  'redis',
  'root',
  'secret',
  'service',
  'session',
  'signing',
  'sql',
  'subscription',
];
// A qualifier only counts when it ends immediately before a credential word, so
// the scan before each occurrence never needs more than the longest qualifier.
const MAX_QUALIFIER_LENGTH = Math.max(...SENSITIVE_KEY_QUALIFIERS.map(q => q.length));
// These words also begin common English words, so they count only as an exact
// token or a qualified occurrence, not at any token start.
const TOKEN_START_EXCLUDED_WORDS: Record<string, true> = { pass: true };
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

const modelSchema = z.string().trim().min(1);
const messageSchema = z.looseObject({
  role: z.string(),
  content: z.unknown().optional(),
});

const commonBodySchema = {
  model: modelSchema,
  stream: z.boolean().optional(),
  provider: z.unknown().optional(),
  providerOptions: z.unknown().optional(),
  tools: z.array(z.unknown()).optional(),
};

const chatCompletionBodySchema = z.looseObject({
  ...commonBodySchema,
  messages: z.array(messageSchema),
});

const responsesBodySchema = z.looseObject({
  ...commonBodySchema,
  input: z.unknown().optional(),
  instructions: z.unknown().optional(),
});

const messagesBodySchema = z.looseObject({
  ...commonBodySchema,
  system: z.unknown().optional(),
  messages: z.array(messageSchema),
});

const generateContentBodySchema = z.looseObject({
  ...commonBodySchema,
  tools: z.array(z.unknown()).optional(),
  systemInstruction: z.looseObject({ parts: z.unknown().optional() }).optional(),
  contents: z.array(z.looseObject({ role: z.string().optional(), parts: z.unknown().optional() })),
});

type Message = z.infer<typeof messageSchema>;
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

export function normalizeClassifierInput(
  apiKind: ClassifierApiKind,
  body: unknown,
  overrides?: NormalizeOverrides
): NormalizedClassifierInput | null {
  if (apiKind === 'chat_completions') {
    const parsed = chatCompletionBodySchema.safeParse(body);
    if (!parsed.success) return null;

    const userPrompts = firstAndLatestPromptPrefix(parsed.data.messages, 'user');
    return {
      apiKind,
      systemPromptPrefix: firstPromptPrefix(parsed.data.messages, 'system'),
      userPromptPrefix: userPrompts.first,
      latestUserPromptPrefix: userPrompts.latest,
      messageCount: parsed.data.messages.length,
      ...commonFields(parsed.data, overrides),
    };
  }

  if (apiKind === 'responses') {
    const parsed = responsesBodySchema.safeParse(body);
    if (!parsed.success) return null;

    const inputMessages = inputToMessages(parsed.data.input);
    const userPrompts = firstAndLatestPromptPrefix(inputMessages, 'user');
    return {
      apiKind,
      systemPromptPrefix:
        textPrefix(parsed.data.instructions) ?? firstPromptPrefix(inputMessages, 'system'),
      userPromptPrefix: userPrompts.first ?? textPrefix(parsed.data.input),
      latestUserPromptPrefix: userPrompts.latest,
      messageCount: messageCount(parsed.data.input),
      ...commonFields(parsed.data, overrides),
    };
  }

  if (apiKind === 'messages') {
    const parsed = messagesBodySchema.safeParse(body);
    if (!parsed.success) return null;

    const userPrompts = firstAndLatestPromptPrefix(parsed.data.messages, 'user');
    return {
      apiKind,
      systemPromptPrefix:
        textPrefix(parsed.data.system) ?? firstPromptPrefix(parsed.data.messages, 'system'),
      userPromptPrefix: userPrompts.first,
      latestUserPromptPrefix: userPrompts.latest,
      messageCount: parsed.data.messages.length,
      ...commonFields(parsed.data, overrides),
    };
  }

  if (apiKind === 'generate_content') {
    const parsed = generateContentBodySchema.safeParse(body);
    if (!parsed.success) return null;

    // Gemini names the assistant `model` and holds a turn's content in `parts`.
    const messages = parsed.data.contents.map(content => ({
      role: content.role === 'model' ? 'assistant' : (content.role ?? 'user'),
      content: content.parts,
    }));
    const userPrompts = firstAndLatestPromptPrefix(messages, 'user');
    return {
      apiKind,
      systemPromptPrefix: textPrefix(parsed.data.systemInstruction?.parts),
      userPromptPrefix: userPrompts.first,
      latestUserPromptPrefix: userPrompts.latest,
      messageCount: messages.length,
      ...commonFields(parsed.data, overrides),
    };
  }

  return unhandledApiKind(apiKind);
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
    provider: toJsonValue(Object.hasOwn(source, 'provider') ? source.provider : undefined, budget),
    providerOptions: toJsonValue(
      Object.hasOwn(source, 'providerOptions') ? source.providerOptions : undefined,
      budget
    ),
  };
}

function inputToMessages(input: unknown): Message[] {
  if (!Array.isArray(input)) {
    return [];
  }

  return input.flatMap(item => {
    if (!isRecord(item) || typeof item.role !== 'string') {
      return [];
    }

    return [{ role: item.role, content: item.content }];
  });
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
function firstPromptPrefix(messages: Message[], role: string): string | null {
  for (const message of messages) {
    if (message.role !== role) continue;
    const prefix = textPrefix(message.content);
    if (prefix) return prefix;
  }
  return null;
}

function lastPromptPrefix(messages: Message[], role: string): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== role) continue;
    const prefix = textPrefix(message.content);
    if (prefix) return prefix;
  }
  return null;
}

function firstAndLatestPromptPrefix(
  messages: Message[],
  role: string
): { first: string | null; latest: string | null } {
  const first = firstPromptPrefix(messages, role);
  const latest = lastPromptPrefix(messages, role);
  // A latest prefix equal to the first is reported as `null`: the state only
  // carries a distinct later turn.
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

// Replaces every `open ... close` block with a single space: left to right,
// non-overlapping, nearest closer. A block whose closer is missing, and the
// text before the first opener, are kept as they are.
function stripBlocks(text: string, pass: BlockPass): string {
  let stripped: string | undefined;
  let cursor = 0;
  for (;;) {
    const open = nextOpener(pass, text, cursor);
    if (!open) break;

    pass.close.lastIndex = open.end;
    const close = pass.close.exec(text);
    if (!close) break;

    stripped = (stripped ?? '') + text.slice(cursor, open.start) + ' ';
    cursor = close.index + close[0].length;
  }

  if (stripped === undefined) return text;
  return stripped + text.slice(cursor);
}

function extractTaskText(text: string): string {
  const open = TASK_OPEN.exec(text);
  if (!open) return text;

  TASK_CLOSE.lastIndex = open.index + open[0].length;
  const close = TASK_CLOSE.exec(text);
  if (!close) return text;

  return text.slice(open.index + open[0].length, close.index).trim();
}

const RESULT_PREFIX = /^\[[^\]]+\]\s+Result:\s*/i;
const ERROR_MARKER = /\[ERROR\]/gi;
// Matches the first opener of any pass from the given index onwards. Used to
// prove that truncating the working text cannot change the retained prefix.
const OPENERS_FROM_PASS = BLOCK_PASSES.map(
  (_, index) =>
    new RegExp(
      BLOCK_PASSES.slice(index)
        .map(pass => pass.open.source)
        .join('|'),
      'gi'
    )
);

// Same character set as `\s` and `String.prototype.trim`.
function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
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

// Finds the input index past which the trailing Result/ERROR/whitespace
// cleaning cannot contribute to the first TEXT_PREFIX_MAX_LENGTH output
// characters. `complete` is false when the whole text is needed to reach the
// limit (or the text ends first).
function cleanedPrefixWindow(text: string): { needed: number; complete: boolean } {
  let start = 0;
  if (text.charCodeAt(0) === 0x5b /* [ */) {
    const result = RESULT_PREFIX.exec(text);
    if (result) start = result[0].length;
  }

  let end = text.length;
  let errorBoundary = false;
  ERROR_MARKER.lastIndex = start;
  const error = ERROR_MARKER.exec(text);
  if (error) {
    end = error.index;
    errorBoundary = true;
  }

  let count = 0;
  let pendingSpace = false;
  let started = false;
  for (let index = start; index < end; index++) {
    if (isWhitespaceCode(text.charCodeAt(index))) {
      if (started) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      count += 1;
      pendingSpace = false;
    }
    count += 1;
    if (count >= TEXT_PREFIX_MAX_LENGTH) return { needed: index + 1, complete: true };
    started = true;
  }

  return { needed: end, complete: errorBoundary };
}

const RESULT_PREFIX_LITERAL = 'result:';

// Whether a later block strip (which can only alter text at or after
// `needed`) could make RESULT_PREFIX match from the start. An anchored match
// can consume characters past the retained window, so only a proof that the
// immutable prefix is incompatible makes cutting safe.
function resultPrefixCouldMatch(text: string, needed: number): boolean {
  if (text.charCodeAt(0) !== 0x5b /* [ */) return false;

  let close = 1;
  while (close < needed && text.charCodeAt(close) !== 0x5d /* ] */) close++;
  if (close >= needed) return true;
  // `[^\]]+` needs at least one character between `[` and `]`.
  if (close === 1) return false;

  let index = close + 1;
  if (index >= needed) return true;
  if (!isWhitespaceCode(text.charCodeAt(index))) return false;
  while (index < needed && isWhitespaceCode(text.charCodeAt(index))) index++;
  if (index >= needed) return true;

  for (let offset = 0; index + offset < needed && offset < RESULT_PREFIX_LITERAL.length; offset++) {
    if ((text.charCodeAt(index + offset) | 0x20) !== RESULT_PREFIX_LITERAL.charCodeAt(offset)) {
      return false;
    }
  }
  return true;
}

// Returns a prefix end that is safe to cut at, or null when the remaining
// block passes could still change the retained prefix.
function safeCleanPrefixEnd(text: string, startPassIndex: number): number | null {
  const window = cleanedPrefixWindow(text);
  if (!window.complete || window.needed >= text.length) return null;

  const opener = OPENERS_FROM_PASS[startPassIndex];
  opener.lastIndex = 0;
  const match = opener.exec(text);
  if (match && match.index < window.needed) return null;

  if (
    text.charCodeAt(0) === 0x5b /* [ */ &&
    !RESULT_PREFIX.test(text) &&
    resultPrefixCouldMatch(text, window.needed)
  ) {
    return null;
  }

  return window.needed;
}

// Applies the trailing Result/ERROR/whitespace cleaning and stops once the
// retained prefix is full.
function finalizeCleanedPrefix(text: string): string {
  let start = 0;
  if (text.charCodeAt(0) === 0x5b /* [ */) {
    const result = RESULT_PREFIX.exec(text);
    if (result) start = result[0].length;
  }

  let end = text.length;
  ERROR_MARKER.lastIndex = start;
  const error = ERROR_MARKER.exec(text);
  if (error) end = error.index;

  let output = '';
  let pendingSpace = false;
  let started = false;
  for (let index = start; index < end; index++) {
    if (isWhitespaceCode(text.charCodeAt(index))) {
      if (started) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      output += ' ';
      pendingSpace = false;
      if (output.length === TEXT_PREFIX_MAX_LENGTH) break;
    }
    output += text[index];
    if (output.length === TEXT_PREFIX_MAX_LENGTH) break;
    started = true;
  }

  return output;
}

function cleanPromptText(text: string): string {
  let cleaned = extractTaskText(text);
  for (let index = 0; index < BLOCK_PASSES.length; index++) {
    const cut = safeCleanPrefixEnd(cleaned, index);
    if (cut !== null) {
      return finalizeCleanedPrefix(cleaned.slice(0, cut));
    }
    cleaned = stripBlocks(cleaned, BLOCK_PASSES[index]);
  }

  return finalizeCleanedPrefix(cleaned);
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
    result[keptKey(key)] = isSensitiveKey(key) ? REDACTED_VALUE : toJsonValue(value[key], budget);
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

function isSensitiveKey(key: string) {
  return splitKeyTokens(key).some(isSensitiveToken);
}

function splitKeyTokens(key: string) {
  return key
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(token => token.length > 0);
}

function isSensitiveToken(token: string) {
  const singular = token.endsWith('s') ? token.slice(0, -1) : token;
  if (SENSITIVE_KEY_WORDS.some(word => word === token || word === singular)) return true;
  for (const word of SENSITIVE_KEY_WORDS) {
    for (let index = token.indexOf(word); index !== -1; index = token.indexOf(word, index + 1)) {
      // A token that starts with a credential word is a credential key, unless
      // the word is one that also begins ordinary words.
      if (index === 0 && !TOKEN_START_EXCLUDED_WORDS[word]) return true;
      const window = token.slice(Math.max(0, index - MAX_QUALIFIER_LENGTH), index);
      if (SENSITIVE_KEY_QUALIFIERS.some(qualifier => window.endsWith(qualifier))) return true;
    }
  }
  return false;
}

// True only for a non-array object, so the narrowed type matches what the
// predicate promises: an array is not a string-keyed record.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------- Capability-aware routing helpers ----------

export type MediaPartModality = 'image' | 'file';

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
const MODALITY_CHILD_ENTRIES: Record<
  ModalityRole,
  ReadonlyArray<readonly [string, ModalityRole]>
> = {
  body: [
    ['messages', 'message'],
    ['input', 'message'],
    ['system', 'part'],
    ['contents', 'message'],
    ['systemInstruction', 'message'],
  ],
  message: [
    ['content', 'part'],
    ['parts', 'part'],
  ],
  part: [['parts', 'part']],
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
  for (const [key, childRole] of MODALITY_CHILD_ENTRIES[role]) {
    collectModalities(ownField(value, key), out, depth + 1, childRole);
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
  const type = ownField(value, 'type');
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
  if (Object.hasOwn(value, 'image_url') || Object.hasOwn(value, 'input_image')) {
    out.add('image');
  }
  if (Object.hasOwn(value, 'input_file')) {
    out.add('file');
  }

  // Gemini parts carry media as `inlineData` or `fileData`, typed by their MIME type.
  const inlineData = ownField(value, 'inlineData');
  if (isRecord(inlineData)) {
    const mimeType = ownField(inlineData, 'mimeType');
    out.add(typeof mimeType === 'string' && mimeType.startsWith('image/') ? 'image' : 'file');
  }
  const fileData = ownField(value, 'fileData');
  if (isRecord(fileData)) {
    const mimeType = ownField(fileData, 'mimeType');
    out.add(typeof mimeType === 'string' && mimeType.startsWith('image/') ? 'image' : 'file');
  }
}

// Estimates the UTF-16 length JSON.stringify would produce for a parsed JSON
// value without allocating the serialized string. Depth is bounded so an
// arbitrarily nested or cyclic value cannot overflow the stack.
// eslint-disable-next-line no-control-regex -- JSON strings escape control characters and lone surrogates
const JSON_STRING_SPECIAL = /[\u0000-\u001f\ud800-\udfff]/g;

function estimateJsonStringLength(value: string): number {
  let length = value.length + 2;
  // Short strings (keys and identifiers) are cheaper to scan directly than to
  // pay regex setup per call.
  if (value.length <= 16) {
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code === 0x22 || code === 0x5c) {
        length += 1;
      } else if (code < 0x20) {
        const isShortEscape =
          code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
        length += isShortEscape ? 1 : 5;
      } else if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          index += 1;
        } else {
          length += 5;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        length += 5;
      }
    }
    return length;
  }

  // Quotes and backslashes are common in tool payloads; indexOf scans them in
  // native code faster than a per-character loop.
  for (let at = value.indexOf('"'); at >= 0; at = value.indexOf('"', at + 1)) length += 1;
  for (let at = value.indexOf('\\'); at >= 0; at = value.indexOf('\\', at + 1)) length += 1;

  JSON_STRING_SPECIAL.lastIndex = 0;
  for (
    let match = JSON_STRING_SPECIAL.exec(value);
    match;
    match = JSON_STRING_SPECIAL.exec(value)
  ) {
    const code = match[0].charCodeAt(0);
    if (code < 0x20) {
      const isShortEscape =
        code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
      length += isShortEscape ? 1 : 5;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(match.index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        // A valid surrogate pair is emitted verbatim (two code units).
        JSON_STRING_SPECIAL.lastIndex = match.index + 2;
      } else {
        length += 5;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      length += 5;
    }
  }
  return length;
}

function estimateJsonLength(value: unknown, depth = 0): number {
  if (value === null) return 4;
  if (typeof value === 'string') return estimateJsonStringLength(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value).length : 4;
  if (typeof value === 'boolean') return value ? 4 : 5;
  if (typeof value === 'bigint') return String(value).length;
  if (typeof value !== 'object') return 0;
  if (depth > PROMPT_WALK_MAX_DEPTH) return 0;

  if (Array.isArray(value)) {
    let length = 2;
    for (let index = 0; index < value.length; index++) {
      if (index > 0) length += 1;
      const item: unknown = (value as unknown[])[index];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        length += 4;
      } else {
        length += estimateJsonLength(item, depth + 1);
      }
    }
    return length;
  }

  let length = 2;
  let first = true;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const item = (value as Record<string, unknown>)[key];
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
      continue;
    }
    if (!first) length += 1;
    first = false;
    length += estimateJsonStringLength(key) + 1 + estimateJsonLength(item, depth + 1);
  }
  return length;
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
  return withOutputReservation(textChars, body);
}

function withOutputReservation(textChars: number, body: Record<string, unknown>): number {
  const raw = textChars / 4 + readOutputReservation(body);
  const rounded = Math.round(raw);
  if (rounded <= 0 && raw > 0) return 1;
  return rounded;
}

export type RoutingRequestAnalysis = {
  input: NormalizedClassifierInput;
  requiredInputModalities: MediaPartModality[];
  promptTokensEstimate: number;
};

// Single-pass request analysis for the auto-routing hot path. Validates the
// same shapes as `normalizeClassifierInput`, then computes the classifier
// input, required input modalities, and routing token estimate without
// cloning the request body and without traversing the body once per output.
export function analyzeRoutingRequest(
  apiKind: ClassifierApiKind,
  body: unknown,
  overrides?: NormalizeOverrides
): RoutingRequestAnalysis | null {
  if (!isRecord(body)) return null;

  const model = ownField(body, 'model');
  if (typeof model !== 'string') return null;
  const trimmedModel = model.trim();
  if (trimmedModel.length === 0) return null;

  const stream = ownField(body, 'stream');
  if (stream !== undefined && typeof stream !== 'boolean') return null;
  const tools = ownField(body, 'tools');
  if (tools !== undefined && !Array.isArray(tools)) return null;

  if (apiKind === 'chat_completions' || apiKind === 'messages') {
    const messages = ownField(body, 'messages');
    if (!Array.isArray(messages)) return null;
    for (const message of messages) {
      if (!isRecord(message) || typeof ownField(message, 'role') !== 'string') return null;
    }
  } else if (apiKind === 'generate_content') {
    const systemInstruction = ownField(body, 'systemInstruction');
    if (systemInstruction !== undefined && !isRecord(systemInstruction)) return null;
    const contents = ownField(body, 'contents');
    if (!Array.isArray(contents)) return null;
    for (const content of contents) {
      if (!isRecord(content)) return null;
      const role = ownField(content, 'role');
      if (role !== undefined && typeof role !== 'string') return null;
    }
  } else if (apiKind !== 'responses') {
    return null;
  }

  const analysis = { modalities: new Set<MediaPartModality>(), textChars: 0 };
  traverseBodyForAnalysis(body, analysis);

  const input = buildNormalizedInput(apiKind, body, trimmedModel, overrides);
  const requiredInputModalities =
    analysis.modalities.size === 0 ? [] : [...analysis.modalities].sort();
  return {
    input,
    requiredInputModalities,
    promptTokensEstimate: withOutputReservation(analysis.textChars, body),
  };
}

function ownField(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

type AnalysisAccumulator = {
  modalities: Set<MediaPartModality>;
  textChars: number;
};

function buildNormalizedInput(
  apiKind: ClassifierApiKind,
  body: Record<string, unknown>,
  model: string,
  overrides: NormalizeOverrides | undefined
): NormalizedClassifierInput {
  const common = {
    requestedModel: overrides?.requestedModel ?? model,
    hasTools: hasTools(ownField(body, 'tools') as unknown[] | undefined),
    stream: ownField(body, 'stream') === true,
    providerHints: overrides?.providerHints ?? redactProviderHints(body),
  };

  if (apiKind === 'chat_completions') {
    const messages = ownField(body, 'messages') as unknown[];
    const userPrompts = firstAndLatestPromptPrefixFrom(
      messages,
      rawMessageRole,
      rawMessageContent,
      'user'
    );
    return {
      apiKind,
      systemPromptPrefix: firstPromptPrefixFrom(
        messages,
        rawMessageRole,
        rawMessageContent,
        'system'
      ),
      userPromptPrefix: userPrompts.first,
      latestUserPromptPrefix: userPrompts.latest,
      messageCount: messages.length,
      ...common,
    };
  }

  if (apiKind === 'responses') {
    const input = ownField(body, 'input');
    const messages = Array.isArray(input) ? input : [];
    const userPrompts = firstAndLatestPromptPrefixFrom(
      messages,
      responsesMessageRole,
      rawMessageContent,
      'user'
    );
    const instructions = ownField(body, 'instructions');
    const systemFromMessages = firstPromptPrefixFrom(
      messages,
      responsesMessageRole,
      rawMessageContent,
      'system'
    );
    return {
      apiKind,
      systemPromptPrefix: textPrefix(instructions) ?? systemFromMessages,
      userPromptPrefix: userPrompts.first ?? textPrefix(input),
      latestUserPromptPrefix: userPrompts.latest,
      messageCount: Array.isArray(input) ? input.length : typeof input === 'string' ? 1 : null,
      ...common,
    };
  }

  if (apiKind === 'messages') {
    const messages = ownField(body, 'messages') as unknown[];
    const userPrompts = firstAndLatestPromptPrefixFrom(
      messages,
      rawMessageRole,
      rawMessageContent,
      'user'
    );
    return {
      apiKind,
      systemPromptPrefix:
        textPrefix(ownField(body, 'system')) ??
        firstPromptPrefixFrom(messages, rawMessageRole, rawMessageContent, 'system'),
      userPromptPrefix: userPrompts.first,
      latestUserPromptPrefix: userPrompts.latest,
      messageCount: messages.length,
      ...common,
    };
  }

  const contents = ownField(body, 'contents') as unknown[];
  const userPrompts = firstAndLatestPromptPrefixFrom(
    contents,
    generateContentRole,
    generateContentContent,
    'user'
  );
  const systemInstruction = ownField(body, 'systemInstruction');
  return {
    apiKind: 'generate_content',
    systemPromptPrefix: isRecord(systemInstruction)
      ? textPrefix(ownField(systemInstruction, 'parts'))
      : null,
    userPromptPrefix: userPrompts.first,
    latestUserPromptPrefix: userPrompts.latest,
    messageCount: contents.length,
    ...common,
  };
}

function rawMessageRole(item: Record<string, unknown>): string | null {
  const role = ownField(item, 'role');
  return typeof role === 'string' ? role : null;
}

function rawMessageContent(item: Record<string, unknown>): unknown {
  return ownField(item, 'content');
}

function responsesMessageRole(item: Record<string, unknown>): string | null {
  const role = ownField(item, 'role');
  return typeof role === 'string' ? role : null;
}

function generateContentRole(item: Record<string, unknown>): string | null {
  const role = ownField(item, 'role');
  if (typeof role !== 'string') return 'user';
  return role === 'model' ? 'assistant' : role;
}

function generateContentContent(item: Record<string, unknown>): unknown {
  return ownField(item, 'parts');
}

function firstPromptPrefixFrom(
  items: unknown[],
  roleOf: (item: Record<string, unknown>) => string | null,
  contentOf: (item: Record<string, unknown>) => unknown,
  role: string
): string | null {
  for (const item of items) {
    if (!isRecord(item) || roleOf(item) !== role) continue;
    const prefix = textPrefix(contentOf(item));
    if (prefix) return prefix;
  }
  return null;
}

function lastPromptPrefixFrom(
  items: unknown[],
  roleOf: (item: Record<string, unknown>) => string | null,
  contentOf: (item: Record<string, unknown>) => unknown,
  role: string
): string | null {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (!isRecord(item) || roleOf(item) !== role) continue;
    const prefix = textPrefix(contentOf(item));
    if (prefix) return prefix;
  }
  return null;
}

function firstAndLatestPromptPrefixFrom(
  items: unknown[],
  roleOf: (item: Record<string, unknown>) => string | null,
  contentOf: (item: Record<string, unknown>) => unknown,
  role: string
): { first: string | null; latest: string | null } {
  const first = firstPromptPrefixFrom(items, roleOf, contentOf, role);
  const latest = lastPromptPrefixFrom(items, roleOf, contentOf, role);
  return { first, latest: latest && latest !== first ? latest : null };
}

function traverseBodyForAnalysis(body: Record<string, unknown>, out: AnalysisAccumulator): void {
  const messages = ownField(body, 'messages');
  if (Array.isArray(messages)) {
    for (const message of messages) analyzeMessage(message, 2, 1, out);
  } else if (messages !== undefined) {
    visitMessageModality(messages, 1, out);
  }

  const contents = ownField(body, 'contents');
  if (Array.isArray(contents)) {
    for (const content of contents) analyzeMessage(content, 2, 1, out);
  } else if (contents !== undefined) {
    visitMessageModality(contents, 1, out);
  }

  const system = ownField(body, 'system');
  if (typeof system === 'string') {
    out.textChars += system.length;
  } else if (Array.isArray(system)) {
    for (const part of system) {
      visitPartModality(part, 2, out);
      out.textChars += sumContentPartTextChars(part, 1);
    }
  } else if (system !== undefined) {
    visitPartModality(system, 1, out);
  }

  const systemInstruction = ownField(body, 'systemInstruction');
  if (isRecord(systemInstruction)) {
    analyzeMessage(systemInstruction, 1, 1, out);
  } else if (systemInstruction !== undefined) {
    visitMessageModality(systemInstruction, 1, out);
  }

  const instructions = ownField(body, 'instructions');
  if (typeof instructions === 'string') out.textChars += instructions.length;

  if (Object.hasOwn(body, 'input')) {
    analyzeResponsesInput(ownField(body, 'input'), 1, 1, out);
  }
}

function analyzeResponsesInput(
  value: unknown,
  modDepth: number,
  tokDepth: number | null,
  out: AnalysisAccumulator
): void {
  if (typeof value === 'string') {
    if (tokDepth !== null) out.textChars += value.length;
    return;
  }

  if (Array.isArray(value)) {
    const modActive = modDepth <= PROMPT_WALK_MAX_DEPTH;
    const tokActive = tokDepth !== null && tokDepth <= PROMPT_WALK_MAX_DEPTH;
    for (const item of value) {
      if (typeof item === 'string') {
        if (tokActive) out.textChars += item.length;
        continue;
      }
      if (isRecord(item)) {
        const type = ownField(item, 'type');
        if (typeof type === 'string' && isOutputKeyedResultType(type)) {
          if (modActive) visitMessageModality(item, modDepth + 1, out);
          if (tokActive) out.textChars += sumContentPartTextChars(item, tokDepth + 1);
        } else if (type === 'function_call') {
          if (modActive) visitMessageModality(item, modDepth + 1, out);
          if (tokActive) {
            const args = ownField(item, 'arguments');
            if (typeof args === 'string') out.textChars += args.length;
          }
        } else {
          analyzeMessage(item, modDepth + 1, tokActive ? tokDepth + 1 : null, out);
        }
        continue;
      }
      if (modActive) visitMessageModality(item, modDepth + 1, out);
    }
    return;
  }

  if (isRecord(value)) {
    analyzeMessage(value, modDepth, tokDepth !== null ? tokDepth + 1 : null, out);
  }
}

function analyzeMessage(
  value: unknown,
  modDepth: number,
  tokDepth: number | null,
  out: AnalysisAccumulator
): void {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    if (modDepth <= PROMPT_WALK_MAX_DEPTH) {
      for (const item of value) visitMessageModality(item, modDepth + 1, out);
    }
    return;
  }
  if (!isRecord(value)) return;

  const modActive = modDepth <= PROMPT_WALK_MAX_DEPTH;
  const tokActive = tokDepth !== null && tokDepth <= PROMPT_WALK_MAX_DEPTH;

  const content = ownField(value, 'content');
  if (typeof content === 'string') {
    if (tokActive) out.textChars += content.length;
  } else if (Array.isArray(content)) {
    for (const item of content) {
      if (modActive) visitPartModality(item, modDepth + 2, out);
      if (tokActive) out.textChars += sumContentPartTextChars(item, tokDepth + 1);
    }
  } else if (isRecord(content)) {
    if (modActive) visitPartModality(content, modDepth + 1, out);
    if (tokActive) out.textChars += sumContentPartTextChars(content, tokDepth + 1);
  }

  const parts = ownField(value, 'parts');
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (modActive) visitPartModality(part, modDepth + 2, out);
      if (tokActive && isRecord(part)) {
        const text = ownField(part, 'text');
        if (typeof text === 'string') out.textChars += text.length;
        const functionCall = ownField(part, 'functionCall');
        if (isRecord(functionCall)) {
          out.textChars += estimateJsonLength(ownField(functionCall, 'args') ?? {});
        }
        const functionResponse = ownField(part, 'functionResponse');
        if (isRecord(functionResponse)) {
          out.textChars += estimateJsonLength(ownField(functionResponse, 'response') ?? {});
        }
      }
    }
  } else if (parts !== undefined) {
    if (modActive) visitPartModality(parts, modDepth + 1, out);
  }

  if (modActive) {
    const output = ownField(value, 'output');
    if (Array.isArray(output)) visitPartModality(output, modDepth + 1, out);
  }

  if (tokActive) {
    const toolCalls = ownField(value, 'tool_calls');
    if (Array.isArray(toolCalls)) {
      for (const toolCall of toolCalls) {
        if (!isRecord(toolCall)) continue;
        const fn = ownField(toolCall, 'function');
        if (!isRecord(fn)) continue;
        const args = ownField(fn, 'arguments');
        if (typeof args === 'string') out.textChars += args.length;
      }
    }
  }
}

function visitMessageModality(value: unknown, depth: number, out: AnalysisAccumulator): void {
  if (value === null || value === undefined || depth > PROMPT_WALK_MAX_DEPTH) return;
  if (Array.isArray(value)) {
    for (const item of value) visitMessageModality(item, depth + 1, out);
    return;
  }
  if (!isRecord(value)) return;

  const content = ownField(value, 'content');
  if (content !== undefined) visitPartModality(content, depth + 1, out);
  const parts = ownField(value, 'parts');
  if (parts !== undefined) visitPartModality(parts, depth + 1, out);
  const output = ownField(value, 'output');
  if (Array.isArray(output)) visitPartModality(output, depth + 1, out);
}

function visitPartModality(value: unknown, depth: number, out: AnalysisAccumulator): void {
  if (value === null || value === undefined || depth > PROMPT_WALK_MAX_DEPTH) return;
  if (Array.isArray(value)) {
    for (const item of value) visitPartModality(item, depth + 1, out);
    return;
  }
  if (!isRecord(value)) return;

  const parts = ownField(value, 'parts');
  if (parts !== undefined) visitPartModality(parts, depth + 1, out);
  const content = ownField(value, 'content');
  if (Array.isArray(content)) visitPartModality(content, depth + 1, out);

  const type = ownField(value, 'type');
  if (typeof type === 'string' && Object.hasOwn(MEDIA_PART_MODALITY, type)) {
    const modality = MEDIA_PART_MODALITY[type];
    if (modality !== undefined) out.modalities.add(modality);
  }

  if (Object.hasOwn(value, 'image_url') || Object.hasOwn(value, 'input_image')) {
    out.modalities.add('image');
  }
  if (Object.hasOwn(value, 'input_file')) {
    out.modalities.add('file');
  }

  const inlineData = ownField(value, 'inlineData');
  if (isRecord(inlineData)) {
    const mimeType = ownField(inlineData, 'mimeType');
    out.modalities.add(
      typeof mimeType === 'string' && mimeType.startsWith('image/') ? 'image' : 'file'
    );
  }
  const fileData = ownField(value, 'fileData');
  if (isRecord(fileData)) {
    const mimeType = ownField(fileData, 'mimeType');
    out.modalities.add(
      typeof mimeType === 'string' && mimeType.startsWith('image/') ? 'image' : 'file'
    );
  }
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
  const instructions = ownField(body, 'instructions');
  if (typeof instructions === 'string') {
    total += instructions.length;
  }
  if (Object.hasOwn(body, 'input')) {
    total += sumResponsesInputChars(ownField(body, 'input'), depth + 1);
  }

  return total;
}

function sumMessageTextChars(msg: unknown, depth: number): number {
  if (!isRecord(msg)) return 0;
  if (depth > PROMPT_WALK_MAX_DEPTH) return 0;

  let total = 0;

  // Content: string, parts array, or part object
  const content = ownField(msg, 'content');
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
  const parts = ownField(msg, 'parts');
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (!isRecord(part)) continue;
      const text = ownField(part, 'text');
      if (typeof text === 'string') total += text.length;
      const functionCall = ownField(part, 'functionCall');
      if (isRecord(functionCall)) {
        total += estimateJsonLength(ownField(functionCall, 'args') ?? {});
      }
      const functionResponse = ownField(part, 'functionResponse');
      if (isRecord(functionResponse)) {
        total += estimateJsonLength(ownField(functionResponse, 'response') ?? {});
      }
    }
  }

  // OpenAI assistant tool_calls: count function.arguments strings
  const toolCalls = ownField(msg, 'tool_calls');
  if (Array.isArray(toolCalls)) {
    for (const tc of toolCalls) {
      if (!isRecord(tc)) continue;
      const fn = ownField(tc, 'function');
      if (!isRecord(fn)) continue;
      const args = ownField(fn, 'arguments');
      if (typeof args === 'string') total += args.length;
    }
  }

  return total;
}

function sumContentPartTextChars(part: unknown, depth: number): number {
  if (typeof part === 'string') return part.length;
  if (!isRecord(part)) return 0;
  if (depth > PROMPT_WALK_MAX_DEPTH) return 0;

  const type = ownField(part, 'type');

  // Media parts: zero contribution regardless of payload size. The own-key
  // check keeps an inherited key such as `constructor` from reading as media.
  if (typeof type === 'string') {
    if (Object.hasOwn(MEDIA_PART_MODALITY, type)) {
      return 0;
    }

    // Text parts
    if (type === 'text' || type === 'input_text') {
      const text = ownField(part, 'text');
      return typeof text === 'string' ? text.length : 0;
    }

    // Anthropic tool_use: count serialized input (can dominate agentic traffic)
    if (type === 'tool_use') {
      const input = ownField(part, 'input');
      if (input !== undefined && input !== null) {
        return estimateJsonLength(input);
      }
      return 0;
    }

    // Tool/function result content strings.
    // Anthropic/Chat Completions tool results use `content`; OpenAI Responses
    // `function_call_output` and `tool_call_output` items use `output`.
    if (isToolResultContentType(type)) {
      const text = isOutputKeyedResultType(type)
        ? (ownField(part, 'output') ?? ownField(part, 'content'))
        : ownField(part, 'content');
      if (typeof text === 'string') return text.length;
      if (Array.isArray(text)) {
        let total = 0;
        for (const item of text) total += sumContentPartTextChars(item, depth + 1);
        return total;
      }
      return 0;
    }
  }

  // Untyped part: try to extract text from common fields
  const text = ownField(part, 'text');
  if (typeof text === 'string') return text.length;
  const content = ownField(part, 'content');
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    let total = 0;
    for (const item of content) total += sumContentPartTextChars(item, depth + 1);
    return total;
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
