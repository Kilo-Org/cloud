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

type Message = { role: string; content?: unknown };
type GenerateContentItem = { role?: string; parts?: unknown };
type ProviderHintSource = {
  provider?: unknown;
  providerOptions?: unknown;
};
type ValidatedCommon = {
  record: Record<string, unknown>;
  model: string;
  stream: boolean;
  provider: unknown;
  providerOptions: unknown;
  tools: unknown[] | undefined;
};

// Values the caller captured before the body was mutated (the gateway
// rewrites `model` and provider fields in place during routing). When
// provided they are used verbatim and the body's own values are ignored.
export type NormalizeOverrides = {
  requestedModel: string;
  providerHints: NormalizedClassifierInput['providerHints'];
};

function validateCommon(body: unknown): ValidatedCommon | null {
  if (!isRecord(body)) return null;

  const rawModel = body['model'];
  if (typeof rawModel !== 'string') return null;
  // Matches `z.string().trim().min(1)`: trim first, then require non-empty.
  const model = rawModel.trim();
  if (model.length === 0) return null;

  const stream = body['stream'];
  if (stream !== undefined && typeof stream !== 'boolean') return null;

  const tools = body['tools'];
  if (tools !== undefined && !Array.isArray(tools)) return null;

  return {
    record: body,
    model,
    stream: stream === true,
    provider: body['provider'],
    providerOptions: body['providerOptions'],
    tools,
  };
}

function isMessageArray(value: unknown): value is Message[] {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index++) {
    const item: unknown = value[index];
    if (!isRecord(item) || typeof item['role'] !== 'string') return false;
  }
  return true;
}

function isGenerateContentArray(value: unknown): value is GenerateContentItem[] {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index++) {
    const item: unknown = value[index];
    if (!isRecord(item)) return false;
    const role = item['role'];
    if (role !== undefined && typeof role !== 'string') return false;
  }
  return true;
}

export function normalizeClassifierInput(
  apiKind: ClassifierApiKind,
  body: unknown,
  overrides?: NormalizeOverrides
): NormalizedClassifierInput | null {
  if (apiKind === 'chat_completions') {
    const common = validateCommon(body);
    if (!common) return null;
    const messages = common.record['messages'];
    if (!isMessageArray(messages)) return null;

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
    const common = validateCommon(body);
    if (!common) return null;
    const input = common.record['input'];

    const userPrompts = firstAndLatestResponsesPromptPrefix(input, 'user');
    return {
      apiKind,
      systemPromptPrefix:
        textPrefix(common.record['instructions']) ?? firstResponsesPromptPrefix(input, 'system'),
      userPromptPrefix: userPrompts.first ?? textPrefix(input),
      latestUserPromptPrefix: userPrompts.latest,
      messageCount: messageCount(input),
      ...commonFields(common, overrides),
    };
  }

  if (apiKind === 'messages') {
    const common = validateCommon(body);
    if (!common) return null;
    const messages = common.record['messages'];
    if (!isMessageArray(messages)) return null;

    const userPrompts = firstAndLatestPromptPrefix(messages, 'user');
    return {
      apiKind,
      systemPromptPrefix:
        textPrefix(common.record['system']) ?? firstPromptPrefix(messages, 'system'),
      userPromptPrefix: userPrompts.first,
      latestUserPromptPrefix: userPrompts.latest,
      messageCount: messages.length,
      ...commonFields(common, overrides),
    };
  }

  if (apiKind === 'generate_content') {
    const common = validateCommon(body);
    if (!common) return null;
    const record = common.record;
    const systemInstruction = record['systemInstruction'];
    if (systemInstruction !== undefined && !isRecord(systemInstruction)) return null;
    const contents = record['contents'];
    if (!isGenerateContentArray(contents)) return null;

    // Gemini names the assistant `model` and holds a turn's content in `parts`.
    const userPrompts = firstAndLatestGeneratedPromptPrefix(contents, 'user');
    return {
      apiKind,
      systemPromptPrefix: textPrefix(
        isRecord(systemInstruction) ? systemInstruction['parts'] : undefined
      ),
      userPromptPrefix: userPrompts.first,
      latestUserPromptPrefix: userPrompts.latest,
      messageCount: contents.length,
      ...commonFields(common, overrides),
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

function commonFields(data: ValidatedCommon, overrides: NormalizeOverrides | undefined) {
  return {
    requestedModel: overrides?.requestedModel ?? data.model,
    hasTools: hasTools(data.tools),
    stream: data.stream,
    providerHints: overrides?.providerHints ?? redactProviderHints(data),
  };
}

export type NormalizedRoutingRequest = {
  input: NormalizedClassifierInput;
  requiredInputModalities: MediaPartModality[];
  promptTokensEstimate: number;
};

export function normalizeRoutingRequest(
  apiKind: ClassifierApiKind,
  body: unknown,
  overrides?: NormalizeOverrides
): NormalizedRoutingRequest | null {
  const input = normalizeClassifierInput(apiKind, body, overrides);
  if (!input || !isRecord(body)) return null;

  const metrics = { modalities: new Set<MediaPartModality>(), textChars: 0 };
  walkBodyMetrics(body, 0, 0, metrics);

  const requiredInputModalities =
    metrics.modalities.size === 0 ? [] : [...metrics.modalities].sort();
  const reservation = readOutputReservation(body);
  const raw = metrics.textChars / 4 + reservation;
  const rounded = Math.round(raw);
  const promptTokensEstimate = rounded <= 0 && raw > 0 ? 1 : rounded;

  return { input, requiredInputModalities, promptTokensEstimate };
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

function firstResponsesPromptPrefix(input: unknown, role: string): string | null {
  if (!Array.isArray(input)) return null;
  for (let index = 0; index < input.length; index++) {
    const item: unknown = input[index];
    if (!isRecord(item) || item['role'] !== role) continue;
    const prefix = textPrefix(item['content']);
    if (prefix) return prefix;
  }
  return null;
}

function lastResponsesPromptPrefix(input: unknown, role: string): string | null {
  if (!Array.isArray(input)) return null;
  for (let index = input.length - 1; index >= 0; index--) {
    const item: unknown = input[index];
    if (!isRecord(item) || item['role'] !== role) continue;
    const prefix = textPrefix(item['content']);
    if (prefix) return prefix;
  }
  return null;
}

function firstAndLatestResponsesPromptPrefix(
  input: unknown,
  role: string
): { first: string | null; latest: string | null } {
  const first = firstResponsesPromptPrefix(input, role);
  const latest = lastResponsesPromptPrefix(input, role);
  return { first, latest: latest && latest !== first ? latest : null };
}

function generatedContentRole(content: GenerateContentItem): string {
  return content.role === 'model' ? 'assistant' : (content.role ?? 'user');
}

function firstGeneratedPromptPrefix(contents: GenerateContentItem[], role: string): string | null {
  for (let index = 0; index < contents.length; index++) {
    const content = contents[index];
    if (content === undefined || generatedContentRole(content) !== role) continue;
    const prefix = textPrefix(content.parts);
    if (prefix) return prefix;
  }
  return null;
}

function lastGeneratedPromptPrefix(contents: GenerateContentItem[], role: string): string | null {
  for (let index = contents.length - 1; index >= 0; index--) {
    const content = contents[index];
    if (content === undefined || generatedContentRole(content) !== role) continue;
    const prefix = textPrefix(content.parts);
    if (prefix) return prefix;
  }
  return null;
}

function firstAndLatestGeneratedPromptPrefix(
  contents: GenerateContentItem[],
  role: string
): { first: string | null; latest: string | null } {
  const first = firstGeneratedPromptPrefix(contents, role);
  const latest = lastGeneratedPromptPrefix(contents, role);
  return { first, latest: latest && latest !== first ? latest : null };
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
    if (message === undefined || message.role !== role) continue;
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
  openLiteral: string;
  closeLiteral: string;
};

const BLOCK_PASSES: BlockPass[] = [
  {
    open: /<thinking>/gi,
    close: /<\/thinking>/gi,
    attributes: false,
    openLiteral: '<thinking>',
    closeLiteral: '</thinking>',
  },
  {
    open: /<environment_details>/gi,
    close: /<\/environment_details>/gi,
    attributes: false,
    openLiteral: '<environment_details>',
    closeLiteral: '</environment_details>',
  },
  {
    open: /<file/gi,
    close: /<\/file>/gi,
    attributes: true,
    openLiteral: '<file',
    closeLiteral: '</file>',
  },
  {
    open: /<file_content/gi,
    close: /<\/file_content>/gi,
    attributes: true,
    openLiteral: '<file_content',
    closeLiteral: '</file_content>',
  },
  {
    open: /<read_file>/gi,
    close: /<\/read_file>/gi,
    attributes: false,
    openLiteral: '<read_file>',
    closeLiteral: '</read_file>',
  },
  {
    open: /<search_files>/gi,
    close: /<\/search_files>/gi,
    attributes: false,
    openLiteral: '<search_files>',
    closeLiteral: '</search_files>',
  },
];

const TASK_OPEN = /<task>/i;
const TASK_CLOSE = /<\/task>/gi;
// Same character set as `\s`, and as the set `String.prototype.trim` strips.
const WHITESPACE = /\s/;

type OpenerMatch = { start: number; end: number };

// State carried across pulls of an incomplete open scan, so every character is
// scanned once even when upstream yields it a character at a time. Without it,
// an attribute opener waiting for its `>` rescans the whole buffer on every
// pull, which amplifies client prompt text into quadratic CPU.
type OpenScanState = {
  // Next index to resume the opener regex search from.
  scanFrom: number;
  // Start and tag-name end of an attribute opener awaiting its following
  // character or its `>`, or -1 when none is pending.
  pendingStart: number;
  pendingTagEnd: number;
  awaitingFollowing: boolean;
  // Next index to resume the `>` search from while awaiting a bracket.
  bracketFrom: number;
  // Absolute index of a `>` found in a newly pulled chunk, or -1. Checking
  // appended chunks directly avoids flattening the growing buffer on every
  // pull while an attribute opener waits for its `>`.
  bracketFound: number;
};

function createOpenScanState(): OpenScanState {
  return {
    scanFrom: 0,
    pendingStart: -1,
    pendingTagEnd: -1,
    awaitingFollowing: false,
    bracketFrom: -1,
    bracketFound: -1,
  };
}

function clearPendingOpener(state: OpenScanState): void {
  state.pendingStart = -1;
  state.pendingTagEnd = -1;
  state.awaitingFollowing = false;
  state.bracketFrom = -1;
  state.bracketFound = -1;
}

function resetOpenScanState(state: OpenScanState): void {
  state.scanFrom = 0;
  clearPendingOpener(state);
}

// Next opener in `text`, or null when none can match yet. An attribute opener
// is the tag name, then `>`, or one whitespace character and the next `>`
// anywhere after it. The state lets the scan continue on newly appended input
// instead of starting over; callers reset it after consuming a match.
function nextOpener(pass: BlockPass, text: string, state: OpenScanState): OpenerMatch | null {
  for (;;) {
    if (state.pendingStart >= 0) {
      if (state.awaitingFollowing) {
        if (state.pendingTagEnd >= text.length) return null;
        const following = text.charAt(state.pendingTagEnd);
        if (following === '>') {
          const match = { start: state.pendingStart, end: state.pendingTagEnd + 1 };
          clearPendingOpener(state);
          return match;
        }
        if (!WHITESPACE.test(following)) {
          // Not an attribute opener: continue searching after the tag name.
          state.scanFrom = state.pendingTagEnd;
          clearPendingOpener(state);
          continue;
        }
        state.awaitingFollowing = false;
        state.bracketFrom = state.pendingTagEnd + 1;
      }

      let bracket: number;
      if (state.bracketFound >= 0) {
        bracket = state.bracketFound;
      } else if (state.bracketFrom >= text.length) {
        return null;
      } else {
        bracket = text.indexOf('>', state.bracketFrom);
        if (bracket < 0) {
          // No `>` left in the text: this opener fails, so every later one does.
          state.bracketFrom = text.length;
          return null;
        }
      }
      const match = { start: state.pendingStart, end: bracket + 1 };
      clearPendingOpener(state);
      return match;
    }

    pass.open.lastIndex = state.scanFrom;
    const open = pass.open.exec(text);
    if (!open) {
      // A future match can only start within the last literal-length-1
      // characters of the text, so keep the cursor near the tail.
      const tail = text.length - (pass.openLiteral.length - 1);
      if (tail > state.scanFrom) state.scanFrom = tail;
      return null;
    }

    const start = open.index;
    const end = start + open[0].length;
    if (!pass.attributes) return { start, end };

    if (end >= text.length) {
      state.pendingStart = start;
      state.pendingTagEnd = end;
      state.awaitingFollowing = true;
      return null;
    }
    const following = text.charAt(end);
    if (following === '>') return { start, end: end + 1 };
    if (WHITESPACE.test(following)) {
      state.pendingStart = start;
      state.pendingTagEnd = end;
      state.awaitingFollowing = false;
      state.bracketFrom = end + 1;
      continue;
    }
    state.scanFrom = end;
  }
}

// The source is consumed in bounded chunks so the pipeline can stop as soon as
// the normalized prefix is fixed, without scanning the rest of a long message.
const PROMPT_SCAN_CHUNK_SIZE = 16_384;

function* chunkedText(text: string): Generator<string, void, void> {
  for (let offset = 0; offset < text.length; offset += PROMPT_SCAN_CHUNK_SIZE) {
    yield text.slice(offset, offset + PROMPT_SCAN_CHUNK_SIZE);
  }
}

function asciiLowerCode(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

// Earliest index in `text` from which a suffix could still grow into the
// opener literal once more input arrives. `text.length` when none.
function incompleteLiteralStart(pass: BlockPass, text: string): number {
  const literal = pass.openLiteral;
  const length = text.length;
  const maxSuffix = Math.min(length, literal.length - 1);
  for (let suffixLength = maxSuffix; suffixLength >= 1; suffixLength--) {
    const start = length - suffixLength;
    let matches = true;
    for (let index = 0; index < suffixLength; index++) {
      const textCode = asciiLowerCode(text.charCodeAt(start + index));
      const literalCode = asciiLowerCode(literal.charCodeAt(index));
      if (textCode !== literalCode) {
        matches = false;
        break;
      }
    }
    if (matches) return start;
  }
  return length;
}

// Lazy equivalent of stripBlocks: replaces every `open ... close` block with a
// single space, left to right, nearest closer, but only pulls as much input as
// its consumer needs. A block whose closer never arrives, and the text before
// the first opener, are kept as they are.
function* stripBlocksLazy(
  source: Iterator<string>,
  pass: BlockPass
): Generator<string, void, void> {
  let buffer = '';
  let eof = false;
  let awaitingClose = false;
  // Window of the buffer still eligible for a close match, and its start
  // offset in the buffer. Searching the window instead of the whole growing
  // buffer keeps close matching linear when input arrives in small chunks.
  let closeWindow = '';
  let closeOffset = 0;
  const openState = createOpenScanState();

  const pull = (): string | null => {
    while (!eof) {
      const next = source.next();
      if (next.done) {
        eof = true;
        return null;
      }
      if (next.value.length > 0) {
        buffer += next.value;
        return next.value;
      }
    }
    return null;
  };

  for (;;) {
    if (awaitingClose) {
      pass.close.lastIndex = 0;
      const close = pass.close.exec(closeWindow);
      if (close) {
        buffer = buffer.slice(closeOffset + close.index + close[0].length);
        awaitingClose = false;
        closeWindow = '';
        yield ' ';
        continue;
      }
      if (eof) {
        if (buffer.length > 0) {
          const kept = buffer;
          buffer = '';
          yield kept;
        }
        return;
      }
      const overlap = pass.closeLiteral.length - 1;
      if (closeWindow.length > overlap) {
        closeWindow = closeWindow.slice(closeWindow.length - overlap);
      }
      closeOffset = buffer.length - closeWindow.length;
      const appended = pull();
      if (appended !== null) closeWindow += appended;
      continue;
    }

    const open = nextOpener(pass, buffer, openState);
    if (open) {
      const start = open.start;
      const end = open.end - start;
      resetOpenScanState(openState);
      if (start > 0) {
        const before = buffer.slice(0, start);
        buffer = buffer.slice(start);
        yield before;
      }
      awaitingClose = true;
      closeWindow = buffer.slice(end);
      closeOffset = end;
      continue;
    }

    if (eof) {
      if (buffer.length > 0) {
        const remaining = buffer;
        buffer = '';
        yield remaining;
      }
      return;
    }

    // An attribute opener waiting for its `>` keeps its whole buffer; keep only
    // the pending opener or a possible partial literal suffix.
    const keepFrom =
      openState.pendingStart >= 0 ? openState.pendingStart : incompleteLiteralStart(pass, buffer);
    if (keepFrom > 0) {
      const safe = buffer.slice(0, keepFrom);
      buffer = buffer.slice(keepFrom);
      if (openState.pendingStart >= 0) {
        openState.pendingStart -= keepFrom;
        openState.pendingTagEnd -= keepFrom;
        if (openState.bracketFrom >= 0) openState.bracketFrom -= keepFrom;
      }
      openState.scanFrom = 0;
      yield safe;
      continue;
    }
    const beforeLength = buffer.length;
    const appended = pull();
    if (appended !== null && openState.pendingStart >= 0 && !openState.awaitingFollowing) {
      const bracketOffset = appended.indexOf('>');
      if (bracketOffset >= 0) {
        openState.bracketFound = beforeLength + bracketOffset;
      } else {
        openState.bracketFrom = buffer.length;
      }
    }
  }
}

function extractTaskText(text: string): string {
  const open = TASK_OPEN.exec(text);
  if (!open) return text;

  TASK_CLOSE.lastIndex = open.index + open[0].length;
  const close = TASK_CLOSE.exec(text);
  if (!close) return text;

  return text.slice(open.index + open[0].length, close.index).trim();
}

const LEADING_RESULT_LITERAL = 'result:';

type LeadingResultPhase = 'labelStart' | 'label' | 'afterLabel' | 'whitespace' | 'literal';

// Matches the `[label] Result:` prefix at the start of the stream and drops it
// when present. Parsing walks input chunks forward-only: each appended
// character is inspected once, and the growing prefix is never re-scanned or
// flattened on repeated pulls.
function* stripLeadingResultLazy(source: Iterator<string>): Generator<string, void, void> {
  const pullChunk = (): string | null => {
    for (;;) {
      const next = source.next();
      if (next.done) return null;
      if (next.value.length > 0) return next.value;
    }
  };

  const drain = function* (): Generator<string, void, void> {
    for (;;) {
      const next = pullChunk();
      if (next === null) return;
      yield next;
    }
  };

  const first = pullChunk();
  if (first === null) return;
  if (first.charCodeAt(0) !== 91) {
    yield first;
    yield* drain();
    return;
  }

  const chunks: string[] = [first];
  let chunkIndex = 0;
  let offset = 1;
  let phase: LeadingResultPhase = 'labelStart';
  let literalOffset = 0;
  // Characters up to and including the last inspected one (the leading `[` is
  // already consumed).
  let consumed = 1;

  for (;;) {
    let chunk = chunks[chunkIndex];
    if (chunk === undefined) {
      const next = pullChunk();
      if (next === null) {
        // The prefix never matched: keep the input as it was.
        for (const part of chunks) yield part;
        return;
      }
      chunks.push(next);
      chunk = next;
    }
    let failed = false;
    let matched = false;
    for (; offset < chunk.length; offset++) {
      const char = chunk.charAt(offset);
      consumed++;
      switch (phase) {
        case 'labelStart':
          if (char === ']') {
            failed = true;
          } else {
            phase = 'label';
          }
          break;
        case 'label':
          if (char === ']') phase = 'afterLabel';
          break;
        case 'afterLabel':
          if (!WHITESPACE.test(char)) {
            failed = true;
          } else {
            phase = 'whitespace';
          }
          break;
        case 'whitespace':
          if (WHITESPACE.test(char)) break;
          if (asciiLowerCode(char.charCodeAt(0)) !== LEADING_RESULT_LITERAL.charCodeAt(0)) {
            failed = true;
          } else {
            phase = 'literal';
            literalOffset = 1;
          }
          break;
        case 'literal':
          if (
            asciiLowerCode(char.charCodeAt(0)) !== LEADING_RESULT_LITERAL.charCodeAt(literalOffset)
          ) {
            failed = true;
          } else {
            literalOffset++;
            if (literalOffset === LEADING_RESULT_LITERAL.length) matched = true;
          }
          break;
      }
      if (failed || matched) break;
    }

    if (failed) {
      for (const part of chunks) yield part;
      yield* drain();
      return;
    }
    if (matched) {
      let skip = consumed;
      for (const part of chunks) {
        if (skip >= part.length) {
          skip -= part.length;
          continue;
        }
        if (skip > 0) {
          yield part.slice(skip);
          skip = 0;
        } else {
          yield part;
        }
      }
      yield* drain();
      return;
    }

    chunkIndex++;
    offset = 0;
  }
}

const ERROR_MARKER = /\[ERROR\]/i;

// Applies [ERROR] truncation, whitespace collapsing, trimming, and the final
// prefix cap in one streaming pass. Stops reading upstream once the prefix is
// complete.
function* finalizePromptLazy(source: Iterator<string>): Generator<string, void, void> {
  let pending = '';
  let eof = false;
  let errorFound = false;
  let started = false;
  let pendingSpace = false;
  let emitted = 0;

  for (;;) {
    while (!eof && !errorFound && pending.length <= 6) {
      const next = source.next();
      if (next.done) {
        eof = true;
        break;
      }
      if (next.value.length > 0) pending += next.value;
    }

    if (pending.length === 0 && eof) return;

    if (!errorFound) {
      const errorIndex = pending.search(ERROR_MARKER);
      if (errorIndex >= 0) {
        errorFound = true;
        pending = pending.slice(0, errorIndex);
        eof = true;
      }
    }

    const safeCount = errorFound || eof ? pending.length : Math.max(0, pending.length - 6);
    const slice = pending.slice(0, safeCount);
    pending = pending.slice(safeCount);

    let output = '';
    for (let index = 0; index < slice.length; index++) {
      const char = slice.charAt(index);
      if (WHITESPACE.test(char)) {
        if (started) pendingSpace = true;
        continue;
      }
      if (!started) {
        started = true;
        output += char;
      } else {
        if (pendingSpace) {
          output += ' ';
          pendingSpace = false;
        }
        output += char;
      }
      if (emitted + output.length >= TEXT_PREFIX_MAX_LENGTH) {
        const remaining = TEXT_PREFIX_MAX_LENGTH - emitted;
        const capped = output.slice(0, remaining);
        if (capped.length > 0) yield capped;
        return;
      }
    }

    if (output.length > 0) {
      emitted += output.length;
      yield output;
    }

    if (errorFound || eof) return;
  }
}

function cleanPromptText(text: string): string {
  const taskText = extractTaskText(text);
  let stream: Iterator<string> = chunkedText(taskText);
  for (const pass of BLOCK_PASSES) {
    stream = stripBlocksLazy(stream, pass);
  }
  stream = stripLeadingResultLazy(stream);
  stream = finalizePromptLazy(stream);

  let result = '';
  for (let next = stream.next(); !next.done; next = stream.next()) {
    result += next.value;
    if (result.length >= TEXT_PREFIX_MAX_LENGTH) {
      return result.slice(0, TEXT_PREFIX_MAX_LENGTH);
    }
  }
  return result;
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

    if (typeof node['type'] === 'string' && isToolResultContentType(node['type'])) {
      results.push('');
      continue;
    }

    if (typeof node['text'] === 'string') {
      keep(node['text']);
      continue;
    }

    if (typeof node['content'] === 'string') {
      keep(node['content']);
      continue;
    }

    work.push({ kind: 'value', value: node['content'], depth: frame.depth + 1 });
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

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

// ---------- Capability-aware routing helpers ----------

export const INPUT_MODALITY_VOCABULARY = ['text', 'image', 'file', 'audio', 'video'] as const;

export type InputModality = (typeof INPUT_MODALITY_VOCABULARY)[number];

const INPUT_MODALITY_SYNONYMS: Readonly<Record<string, InputModality>> = {
  text: 'text',
  image: 'image',
  image_url: 'image',
  file: 'file',
  audio: 'audio',
  video: 'video',
};

// Maps a raw catalog modality value to its canonical input modality, or
// undefined when the value is outside the shared vocabulary.
export function canonicalInputModality(value: string): InputModality | undefined {
  return Object.hasOwn(INPUT_MODALITY_SYNONYMS, value) ? INPUT_MODALITY_SYNONYMS[value] : undefined;
}

// Folds raw modality values into the canonical vocabulary, ignoring unknown
// values. Both the routing worker and web coverage use this helper so a
// catalog synonym (for example image_url) cannot be recognized on one side and
// dropped on the other.
export function foldInputModalities(
  raw: ReadonlyArray<string> | null | undefined
): Set<InputModality> {
  const out = new Set<InputModality>();
  if (!raw) return out;
  for (const value of raw) {
    const canonical = canonicalInputModality(value);
    if (canonical !== undefined) {
      out.add(canonical);
    }
  }
  return out;
}

export type MediaPartModality = Extract<InputModality, 'image' | 'file'>;

// Modalities the routing worker actively enforces against
// `model_stats.input_modalities`. Required modalities outside this set are
// intentionally ignored: they pass the filter today even though we have no way
// to confirm candidate support. The web pool-coverage warning reads this same
// list so it claims fallback behavior only for modalities the worker enforces.
export const ENFORCED_INPUT_MODALITIES: ReadonlyArray<InputModality> = ['image', 'file'];

// Walks OpenAI chat completions, OpenAI Responses, Anthropic Messages, and Gemini generateContent
// bodies looking for multimodal content parts. Returns the deduped, sorted
// set of capability tokens the request demands. This is independent of
// `normalizeClassifierInput` because (a) it inspects the raw gateway body
// before the request is mutated, and (b) it does not care about text —
// only which modalities a model must support. Malformed/unknown shapes
// are silently ignored; the caller treats an empty result as "text only".
export function detectRequiredInputModalities(body: unknown): MediaPartModality[] {
  const found = new Set<MediaPartModality>();
  walkModalityOnly(body, 0, 'body', found);

  if (found.size === 0) {
    return [];
  }

  return [...found].sort();
}

// The role of a record in a request body. A key name means different things at
// different levels, and the role picks the meaning.
type ModalityRole = 'body' | 'message' | 'part';

type ModalityChildEntry = readonly [key: string, role: ModalityRole];

// Child keys per role, with the role of the records each key holds. Stored as
// fixed entries so each visited node does not allocate an Object.keys array.
const MODALITY_CHILDREN: Record<ModalityRole, ReadonlyArray<ModalityChildEntry>> = {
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

function collectPartModalities(part: Record<string, unknown>, out: Set<MediaPartModality>): void {
  // Typed content parts: OpenAI Responses `input_image` / `input_file`,
  // OpenAI chat `image_url`, Anthropic `image` / `document`. `type` is
  // client-supplied, so the lookup takes an own key only: an index read would
  // also answer for inherited keys such as `constructor` or `toString`.
  const type = part['type'];
  if (typeof type === 'string' && Object.hasOwn(MEDIA_PART_MODALITY, type)) {
    const modality = MEDIA_PART_MODALITY[type];
    if (modality !== undefined) out.add(modality);
  }

  // Guards against callers that omit the `type` discriminator on a part. The
  // presence of a known media field on that part is itself sufficient signal.
  // A bare `image_url` / `input_image` / `input_file` key counts only on a
  // part, because tool arguments and tool output use those names for ordinary
  // payloads. We do NOT treat a bare `file` key as a signal: it collides with
  // ordinary tool output (e.g. a `read_file` result whose `content` is
  // `{ file: ... }`), and the typed `file`/`input_file`/`document` cases above
  // already cover the real Responses/Anthropic file shapes.
  if ('image_url' in part || 'input_image' in part) {
    out.add('image');
  }
  if ('input_file' in part) {
    out.add('file');
  }

  // Gemini parts carry media as `inlineData` or `fileData`, typed by their MIME type.
  const inlineData = part['inlineData'];
  if (isRecord(inlineData)) {
    out.add(
      typeof inlineData['mimeType'] === 'string' && inlineData['mimeType'].startsWith('image/')
        ? 'image'
        : 'file'
    );
  }
  const fileData = part['fileData'];
  if (isRecord(fileData)) {
    out.add(
      typeof fileData['mimeType'] === 'string' && fileData['mimeType'].startsWith('image/')
        ? 'image'
        : 'file'
    );
  }
}

// The same body reaches this walk as reaches the text walk, with the same
// unbounded nesting. Its work is already linear in the parsed body, which the
// request size bounds, and every level costs one node per message, so the
// walk is bounded by depth alone: a node count would stop it inside a long
// conversation and silently drop a modality from the newest turn. A value
// nested past the depth limit keeps what was found before it, which is the
// documented "malformed shapes are ignored" result.
function walkModalityOnly(
  value: unknown,
  depth: number,
  role: ModalityRole,
  out: Set<MediaPartModality>
): void {
  if (value === null || value === undefined) return;
  if (depth > PROMPT_WALK_MAX_DEPTH) return;

  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      walkModalityOnly(value[index], depth + 1, role, out);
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
  const children = MODALITY_CHILDREN[role];
  for (let index = 0; index < children.length; index++) {
    const entry = children[index];
    if (entry === undefined) continue;
    walkModalityOnly(value[entry[0]], depth + 1, entry[1], out);
  }

  // A tool record can list content blocks that the model receives, and those
  // blocks can be images. An Anthropic `tool_result` part holds them under
  // `content`; an OpenAI Responses `function_call_output` item holds them
  // under `output`. Only an array is such a list. A string or an object is
  // tool payload, so the walk leaves it alone.
  if (role === 'part' && Array.isArray(value['content'])) {
    walkModalityOnly(value['content'], depth + 1, 'part', out);
  }
  if (role === 'message' && Array.isArray(value['output'])) {
    walkModalityOnly(value['output'], depth + 1, 'part', out);
  }

  // Media detection runs only on a content part. Nothing else in the body
  // describes what the model must accept.
  if (role === 'part') collectPartModalities(value, out);
}

// Exact JSON.stringify(value).length without allocating the serialized string.
// Strings count JSON escapes (control characters, quotes, backslashes, and
// lone surrogates), non-finite numbers serialize as `null`, array holes and
// undefined elements serialize as `null`, and object properties whose value is
// undefined are skipped. Bounded by PROMPT_WALK_MAX_DEPTH so pathological
// payloads cannot drive unbounded recursion.
export function estimateJsonLength(value: unknown, depth = 0): number {
  if (depth > PROMPT_WALK_MAX_DEPTH) return 0;

  if (value === null) return 4;
  if (typeof value === 'string') return jsonStringLength(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value).length : 4;
  if (typeof value === 'boolean') return value ? 4 : 5;
  if (typeof value !== 'object') return 0;

  if (Array.isArray(value)) {
    let total = 2;
    for (let index = 0; index < value.length; index++) {
      if (index > 0) total += 1;
      const item: unknown = value[index];
      total += estimateJsonArrayItemLength(item, depth + 1);
    }
    return total;
  }

  if (!isRecord(value)) return 0;
  const record = value;
  let total = 2;
  let entries = 0;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const entry = record[key];
    if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') {
      continue;
    }
    if (entries > 0) total += 1;
    entries += 1;
    total += jsonStringLength(key) + 1 + estimateJsonLength(entry, depth + 1);
  }
  return total;
}

function estimateJsonArrayItemLength(value: unknown, depth: number): number {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return 4;
  }
  return estimateJsonLength(value, depth);
}

// oxlint-disable-next-line no-control-regex -- JSON must escape control characters and lone surrogates
const JSON_SPECIAL_CHAR = /["\\\u0000-\u001f\ud800-\udfff]/g;

function jsonStringLength(value: string): number {
  let length = 2;
  let copiedUntil = 0;
  JSON_SPECIAL_CHAR.lastIndex = 0;
  for (;;) {
    const match = JSON_SPECIAL_CHAR.exec(value);
    if (match === null) {
      length += value.length - copiedUntil;
      break;
    }
    const index = match.index;
    length += index - copiedUntil;
    const code = value.charCodeAt(index);
    if (
      code === 34 ||
      code === 92 ||
      code === 8 ||
      code === 9 ||
      code === 10 ||
      code === 12 ||
      code === 13
    ) {
      length += 2;
      copiedUntil = index + 1;
    } else if (code < 0x20) {
      length += 6;
      copiedUntil = index + 1;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 2;
        copiedUntil = index + 2;
        JSON_SPECIAL_CHAR.lastIndex = index + 2;
      } else {
        length += 6;
        copiedUntil = index + 1;
      }
    } else {
      length += 6;
      copiedUntil = index + 1;
    }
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
  if (Array.isArray(body['messages'])) {
    for (let index = 0; index < body['messages'].length; index++) {
      total += sumMessageTextChars(body['messages'][index], depth + 1);
    }
  }

  // Anthropic: top-level system field (string or parts array)
  const system = body['system'];
  if (typeof system === 'string') {
    total += system.length;
  } else if (Array.isArray(system)) {
    for (let index = 0; index < system.length; index++) {
      total += sumContentPartTextChars(system[index], depth + 1);
    }
  }

  // Gemini generateContent: contents[] and systemInstruction, whose content is in `parts`
  if (Array.isArray(body['contents'])) {
    for (let index = 0; index < body['contents'].length; index++) {
      total += sumMessageTextChars(body['contents'][index], depth + 1);
    }
  }
  if (isRecord(body['systemInstruction'])) {
    total += sumMessageTextChars(body['systemInstruction'], depth + 1);
  }

  // Responses API: instructions (string) and input (string or array)
  if (typeof body['instructions'] === 'string') {
    total += body['instructions'].length;
  }
  if ('input' in body) {
    total += sumResponsesInputChars(body['input'], depth + 1);
  }

  return total;
}

function sumMessageTextChars(msg: unknown, depth: number): number {
  if (!isRecord(msg)) return 0;
  if (depth > PROMPT_WALK_MAX_DEPTH) return 0;

  let total = 0;

  // Content: string, parts array, or part object
  const content = msg['content'];
  if (typeof content === 'string') {
    total += content.length;
  } else if (Array.isArray(content)) {
    for (let index = 0; index < content.length; index++) {
      total += sumContentPartTextChars(content[index], depth + 1);
    }
  } else if (isRecord(content)) {
    total += sumContentPartTextChars(content, depth + 1);
  }

  // Gemini parts: text, and function call arguments and results as JSON
  const parts = msg['parts'];
  if (Array.isArray(parts)) {
    for (let index = 0; index < parts.length; index++) {
      const part: unknown = parts[index];
      if (!isRecord(part)) continue;
      if (typeof part['text'] === 'string') total += part['text'].length;
      if (isRecord(part['functionCall'])) {
        total += estimateJsonLength(part['functionCall']['args'] ?? {});
      }
      if (isRecord(part['functionResponse'])) {
        total += estimateJsonLength(part['functionResponse']['response'] ?? {});
      }
    }
  }

  // OpenAI assistant tool_calls: count function.arguments strings
  const toolCalls = msg['tool_calls'];
  if (Array.isArray(toolCalls)) {
    for (let index = 0; index < toolCalls.length; index++) {
      const tc: unknown = toolCalls[index];
      if (
        isRecord(tc) &&
        isRecord(tc['function']) &&
        typeof tc['function']['arguments'] === 'string'
      ) {
        total += tc['function']['arguments'].length;
      }
    }
  }

  return total;
}

function sumContentPartTextChars(part: unknown, depth: number): number {
  if (typeof part === 'string') return part.length;
  if (!isRecord(part)) return 0;
  if (depth > PROMPT_WALK_MAX_DEPTH) return 0;

  const type = part['type'];

  // Media parts: zero contribution regardless of payload size. The own-key
  // check keeps an inherited key such as `constructor` from reading as media.
  if (typeof type === 'string') {
    if (Object.hasOwn(MEDIA_PART_MODALITY, type)) {
      return 0;
    }

    // Text parts
    if (type === 'text' || type === 'input_text') {
      return typeof part['text'] === 'string' ? part['text'].length : 0;
    }

    // Anthropic tool_use: count serialized input (can dominate agentic traffic)
    if (type === 'tool_use') {
      if (part['input'] !== undefined && part['input'] !== null) {
        return estimateJsonLength(part['input']);
      }
      return 0;
    }

    // Tool/function result content strings.
    // Anthropic/Chat Completions tool results use `content`; OpenAI Responses
    // `function_call_output` and `tool_call_output` items use `output`.
    if (isToolResultContentType(type)) {
      const text = isOutputKeyedResultType(type)
        ? (part['output'] ?? part['content'])
        : part['content'];
      if (typeof text === 'string') return text.length;
      if (Array.isArray(text)) {
        let total = 0;
        for (let index = 0; index < text.length; index++) {
          total += sumContentPartTextChars(text[index], depth + 1);
        }
        return total;
      }
      return 0;
    }
  }

  // Untyped part: try to extract text from common fields
  if (typeof part['text'] === 'string') return part['text'].length;
  if (typeof part['content'] === 'string') return part['content'].length;
  if (Array.isArray(part['content'])) {
    let total = 0;
    for (let index = 0; index < part['content'].length; index++) {
      total += sumContentPartTextChars(part['content'][index], depth + 1);
    }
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
    for (let index = 0; index < input.length; index++) {
      const item: unknown = input[index];
      if (typeof item === 'string') {
        total += item.length;
      } else if (isRecord(item)) {
        const type = item['type'];
        // Responses API typed parts
        if (typeof type === 'string' && isOutputKeyedResultType(type)) {
          total += sumContentPartTextChars(item, depth + 1);
        } else if (typeof type === 'string' && type === 'function_call') {
          // Responses API function_call: count arguments string
          if (typeof item['arguments'] === 'string') {
            total += item['arguments'].length;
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

type MetricsCollector = {
  modalities: Set<MediaPartModality>;
  textChars: number;
};

const MODALITY_DISABLED_DEPTH = PROMPT_WALK_MAX_DEPTH + 1;

// Single traversal that collects required input modalities and text character
// counts together. The depth arithmetic mirrors walkModalityOnly and the
// sum*TextChars helpers so the consolidated result is identical to calling
// detectRequiredInputModalities and estimateRoutingTokens separately.
function walkBodyMetrics(
  body: Record<string, unknown>,
  modalDepth: number,
  textDepth: number | null,
  out: MetricsCollector
): void {
  const modalEnabled = modalDepth <= PROMPT_WALK_MAX_DEPTH;
  const textEnabled = textDepth !== null && textDepth <= PROMPT_WALK_MAX_DEPTH;
  const childTextDepth =
    textDepth !== null && textDepth <= PROMPT_WALK_MAX_DEPTH ? textDepth + 1 : null;

  const messages = body['messages'];
  if (Array.isArray(messages)) {
    if (modalEnabled || textEnabled) {
      for (let index = 0; index < messages.length; index++) {
        walkMessageMetrics(
          messages[index],
          modalEnabled ? modalDepth + 2 : MODALITY_DISABLED_DEPTH,
          childTextDepth,
          out
        );
      }
    }
  } else if (modalEnabled && messages !== undefined && messages !== null) {
    walkModalityOnly(messages, modalDepth + 1, 'message', out.modalities);
  }

  const system = body['system'];
  if (typeof system === 'string') {
    if (textEnabled) out.textChars += system.length;
  } else if (Array.isArray(system)) {
    if (modalEnabled || textEnabled) {
      for (let index = 0; index < system.length; index++) {
        walkPartMetrics(
          system[index],
          modalEnabled ? modalDepth + 2 : MODALITY_DISABLED_DEPTH,
          childTextDepth,
          out
        );
      }
    }
  } else if (isRecord(system) && modalEnabled) {
    walkPartMetrics(system, modalDepth + 1, null, out);
  }

  const contents = body['contents'];
  if (Array.isArray(contents)) {
    if (modalEnabled || textEnabled) {
      for (let index = 0; index < contents.length; index++) {
        walkMessageMetrics(
          contents[index],
          modalEnabled ? modalDepth + 2 : MODALITY_DISABLED_DEPTH,
          childTextDepth,
          out
        );
      }
    }
  } else if (isRecord(contents) && modalEnabled) {
    walkModalityOnly(contents, modalDepth + 1, 'message', out.modalities);
  }

  const systemInstruction = body['systemInstruction'];
  if (Array.isArray(systemInstruction)) {
    if (modalEnabled) {
      for (let index = 0; index < systemInstruction.length; index++) {
        walkModalityOnly(systemInstruction[index], modalDepth + 2, 'message', out.modalities);
      }
    }
  } else if (isRecord(systemInstruction)) {
    if (modalEnabled || textEnabled) {
      walkMessageMetrics(
        systemInstruction,
        modalEnabled ? modalDepth + 1 : MODALITY_DISABLED_DEPTH,
        childTextDepth,
        out
      );
    }
  }

  const instructions = body['instructions'];
  if (typeof instructions === 'string' && textEnabled) {
    out.textChars += instructions.length;
  }

  const input = body['input'];
  if (input !== undefined && input !== null) {
    walkInputMetrics(
      input,
      modalEnabled ? modalDepth + 1 : MODALITY_DISABLED_DEPTH,
      childTextDepth,
      textEnabled,
      out
    );
  }
}

function walkMessageMetrics(
  msg: unknown,
  modalDepth: number,
  textDepth: number | null,
  out: MetricsCollector
): void {
  if (Array.isArray(msg)) {
    if (modalDepth <= PROMPT_WALK_MAX_DEPTH) {
      for (let index = 0; index < msg.length; index++) {
        walkModalityOnly(msg[index], modalDepth + 1, 'message', out.modalities);
      }
    }
    return;
  }
  if (!isRecord(msg)) return;

  const modalEnabled = modalDepth <= PROMPT_WALK_MAX_DEPTH;
  const textEnabled = textDepth !== null && textDepth <= PROMPT_WALK_MAX_DEPTH;
  const childTextDepth =
    textDepth !== null && textDepth <= PROMPT_WALK_MAX_DEPTH ? textDepth + 1 : null;

  const content = msg['content'];
  if (Array.isArray(content)) {
    if (modalEnabled || textEnabled) {
      const childModal = modalEnabled ? modalDepth + 2 : MODALITY_DISABLED_DEPTH;
      for (let index = 0; index < content.length; index++) {
        walkPartMetrics(content[index], childModal, childTextDepth, out);
      }
    }
  } else if (isRecord(content)) {
    if (modalEnabled || textEnabled) {
      walkPartMetrics(
        content,
        modalEnabled ? modalDepth + 1 : MODALITY_DISABLED_DEPTH,
        childTextDepth,
        out
      );
    }
  } else if (typeof content === 'string' && textEnabled) {
    out.textChars += content.length;
  }

  const parts = msg['parts'];
  if (Array.isArray(parts)) {
    if (modalEnabled || textEnabled) {
      for (let index = 0; index < parts.length; index++) {
        const part: unknown = parts[index];
        if (textEnabled && isRecord(part)) {
          if (typeof part['text'] === 'string') out.textChars += part['text'].length;
          if (isRecord(part['functionCall'])) {
            out.textChars += estimateJsonLength(part['functionCall']['args'] ?? {});
          }
          if (isRecord(part['functionResponse'])) {
            out.textChars += estimateJsonLength(part['functionResponse']['response'] ?? {});
          }
        }
        if (modalEnabled) {
          walkPartMetrics(part, modalDepth + 2, null, out);
        }
      }
    }
  } else if (modalEnabled) {
    walkModalityOnly(parts, modalDepth + 1, 'part', out.modalities);
  }

  if (modalEnabled && Array.isArray(msg['output'])) {
    walkModalityOnly(msg['output'], modalDepth + 1, 'part', out.modalities);
  }

  const toolCalls = msg['tool_calls'];
  if (textEnabled && Array.isArray(toolCalls)) {
    for (let index = 0; index < toolCalls.length; index++) {
      const toolCall: unknown = toolCalls[index];
      if (
        isRecord(toolCall) &&
        isRecord(toolCall['function']) &&
        typeof toolCall['function']['arguments'] === 'string'
      ) {
        out.textChars += toolCall['function']['arguments'].length;
      }
    }
  }
}

function walkPartMetrics(
  part: unknown,
  modalDepth: number,
  textDepth: number | null,
  out: MetricsCollector
): void {
  if (typeof part === 'string') {
    if (textDepth !== null) out.textChars += part.length;
    return;
  }
  if (Array.isArray(part)) {
    if (modalDepth <= PROMPT_WALK_MAX_DEPTH) {
      for (let index = 0; index < part.length; index++) {
        walkModalityOnly(part[index], modalDepth + 1, 'part', out.modalities);
      }
    }
    return;
  }
  if (!isRecord(part)) return;

  const modalEnabled = modalDepth <= PROMPT_WALK_MAX_DEPTH;
  const textAtDepth = textDepth !== null && textDepth <= PROMPT_WALK_MAX_DEPTH;
  const childTextDepth =
    textDepth !== null && textDepth <= PROMPT_WALK_MAX_DEPTH ? textDepth + 1 : null;

  if (modalEnabled) {
    walkModalityOnly(part['parts'], modalDepth + 1, 'part', out.modalities);
    collectPartModalities(part, out.modalities);
  }

  let textArray: unknown[] | undefined;
  if (textAtDepth) {
    const type = part['type'];
    if (typeof type === 'string' && Object.hasOwn(MEDIA_PART_MODALITY, type)) {
      // Media parts contribute no text.
    } else if (typeof type === 'string' && (type === 'text' || type === 'input_text')) {
      if (typeof part['text'] === 'string') out.textChars += part['text'].length;
    } else if (typeof type === 'string' && type === 'tool_use') {
      if (part['input'] !== undefined && part['input'] !== null) {
        out.textChars += estimateJsonLength(part['input']);
      }
    } else if (typeof type === 'string' && isToolResultContentType(type)) {
      const value = isOutputKeyedResultType(type)
        ? (part['output'] ?? part['content'])
        : part['content'];
      if (typeof value === 'string') out.textChars += value.length;
      else if (isUnknownArray(value)) textArray = value;
    } else if (typeof part['text'] === 'string') {
      out.textChars += part['text'].length;
    } else if (typeof part['content'] === 'string') {
      out.textChars += part['content'].length;
    } else if (isUnknownArray(part['content'])) {
      textArray = part['content'];
    }
  }

  const partContent = part['content'];
  const modalContent = modalEnabled && isUnknownArray(partContent) ? partContent : undefined;
  if (textArray !== undefined && modalContent !== undefined && textArray === modalContent) {
    for (let index = 0; index < textArray.length; index++) {
      walkPartMetrics(textArray[index], modalDepth + 2, childTextDepth, out);
    }
    return;
  }

  if (modalContent !== undefined) {
    walkModalityOnly(modalContent, modalDepth + 1, 'part', out.modalities);
  }
  if (textArray !== undefined) {
    for (let index = 0; index < textArray.length; index++) {
      walkPartMetrics(textArray[index], MODALITY_DISABLED_DEPTH, childTextDepth, out);
    }
  }
}

function walkInputMetrics(
  input: unknown,
  modalDepth: number,
  textDepth: number | null,
  textEnabled: boolean,
  out: MetricsCollector
): void {
  if (typeof input === 'string') {
    if (textEnabled) out.textChars += input.length;
    return;
  }
  if (input === null || input === undefined) return;

  if (Array.isArray(input)) {
    const arrayModal = modalDepth <= PROMPT_WALK_MAX_DEPTH;
    const arrayTextEnabled =
      textEnabled && textDepth !== null && textDepth <= PROMPT_WALK_MAX_DEPTH;
    if (!arrayModal && !arrayTextEnabled) return;
    for (let index = 0; index < input.length; index++) {
      walkInputArrayItemMetrics(
        input[index],
        arrayModal ? modalDepth + 1 : MODALITY_DISABLED_DEPTH,
        textDepth,
        arrayTextEnabled,
        out
      );
    }
    return;
  }

  if (!isRecord(input)) return;
  const modalEnabled = modalDepth <= PROMPT_WALK_MAX_DEPTH;
  const recordTextEnabled = textEnabled && textDepth !== null && textDepth <= PROMPT_WALK_MAX_DEPTH;
  if (recordTextEnabled && textDepth !== null) {
    walkMessageMetrics(
      input,
      modalEnabled ? modalDepth : MODALITY_DISABLED_DEPTH,
      textDepth + 1,
      out
    );
  } else if (modalEnabled) {
    walkModalityOnly(input, modalDepth, 'message', out.modalities);
  }
}

function walkInputArrayItemMetrics(
  item: unknown,
  modalDepth: number,
  textDepth: number | null,
  textEnabled: boolean,
  out: MetricsCollector
): void {
  if (typeof item === 'string') {
    if (textEnabled) out.textChars += item.length;
    return;
  }
  if (Array.isArray(item)) {
    if (modalDepth <= PROMPT_WALK_MAX_DEPTH) {
      for (let index = 0; index < item.length; index++) {
        walkModalityOnly(item[index], modalDepth + 1, 'message', out.modalities);
      }
    }
    return;
  }
  if (!isRecord(item)) return;

  const modalEnabled = modalDepth <= PROMPT_WALK_MAX_DEPTH;
  const type = item['type'];
  if (typeof type === 'string' && isOutputKeyedResultType(type)) {
    const partTextDepth = textEnabled && textDepth !== null ? textDepth + 1 : null;
    walkOutputKeyedInputItemMetrics(
      item,
      modalEnabled ? modalDepth : MODALITY_DISABLED_DEPTH,
      partTextDepth,
      out
    );
    return;
  }
  if (typeof type === 'string' && type === 'function_call') {
    if (textEnabled && typeof item['arguments'] === 'string') {
      out.textChars += item['arguments'].length;
    }
    if (modalEnabled) walkModalityOnly(item, modalDepth, 'message', out.modalities);
    return;
  }

  walkMessageMetrics(
    item,
    modalEnabled ? modalDepth : MODALITY_DISABLED_DEPTH,
    textEnabled && textDepth !== null ? textDepth + 1 : null,
    out
  );
}

function walkOutputKeyedInputItemMetrics(
  item: Record<string, unknown>,
  modalDepth: number,
  textDepth: number | null,
  out: MetricsCollector
): void {
  const modalEnabled = modalDepth <= PROMPT_WALK_MAX_DEPTH;
  const textActive = textDepth !== null && textDepth <= PROMPT_WALK_MAX_DEPTH;

  let textArray: unknown[] | undefined;
  if (textActive) {
    const value = item['output'] ?? item['content'];
    if (typeof value === 'string') out.textChars += value.length;
    else if (isUnknownArray(value)) textArray = value;
  }

  const content = item['content'];
  const output = item['output'];
  const outputIsArray = Array.isArray(output);
  const fusedContent = textArray !== undefined && textArray === content;
  const fusedOutput = textArray !== undefined && outputIsArray && textArray === output;

  if (textArray !== undefined) {
    const childModal = modalEnabled ? modalDepth + 2 : MODALITY_DISABLED_DEPTH;
    const childText = textDepth !== null ? textDepth + 1 : null;
    for (let index = 0; index < textArray.length; index++) {
      walkPartMetrics(textArray[index], childModal, childText, out);
    }
  }

  if (!modalEnabled) return;
  if (!fusedContent) {
    walkPartMetrics(content, modalDepth + 1, null, out);
  }
  walkPartMetrics(item['parts'], modalDepth + 1, null, out);
  if (outputIsArray && !fusedOutput) {
    walkPartMetrics(output, modalDepth + 1, null, out);
  }
}

function readOutputReservation(body: Record<string, unknown>): number {
  const generationConfig = isRecord(body['generationConfig'])
    ? body['generationConfig']
    : undefined;

  const maxTokens = body['max_tokens'];
  if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0) {
    return maxTokens;
  }
  const maxCompletionTokens = body['max_completion_tokens'];
  if (
    typeof maxCompletionTokens === 'number' &&
    Number.isFinite(maxCompletionTokens) &&
    maxCompletionTokens > 0
  ) {
    return maxCompletionTokens;
  }
  const maxOutputTokens = body['max_output_tokens'];
  if (
    typeof maxOutputTokens === 'number' &&
    Number.isFinite(maxOutputTokens) &&
    maxOutputTokens > 0
  ) {
    return maxOutputTokens;
  }
  const maxGeminiOutputTokens = generationConfig?.['maxOutputTokens'];
  if (
    typeof maxGeminiOutputTokens === 'number' &&
    Number.isFinite(maxGeminiOutputTokens) &&
    maxGeminiOutputTokens > 0
  ) {
    return maxGeminiOutputTokens;
  }
  return 0;
}
