import { z } from 'zod';
import {
  KILO2_ERROR_BODY_MAX_LENGTH,
  KILO_SESSION_ID_PREFIX,
  kilo2EventSchema,
  kilo2MessageSchema,
} from '@kilocode/session-ingest-contracts';
import {
  NATIVE_MESSAGE_CONTENT_MAX_LENGTH,
  NATIVE_MESSAGE_MAX_PARTS,
  NATIVE_PART_TEXT_MAX_LENGTH,
  NATIVE_TRANSCRIPT_MAX_LENGTH,
} from './limits';
import type { NativeEvent } from './native-sync';
import { messageIDFromEventID } from './message-id';
import {
  nativeSnapshotSessionSchema,
  type NativeSnapshotMessage,
  type NativeSnapshotSession,
} from './native-sync-snapshot';

const recordSchema = z.record(z.string(), z.unknown());
const optionalRecordSchema = recordSchema.optional().default({});
const modelSchema = kilo2MessageSchema.shape.model.unwrap().passthrough();
const errorResponseSchema = z
  .object({ body: z.string().max(KILO2_ERROR_BODY_MAX_LENGTH) })
  .passthrough()
  .optional()
  .catch(() => undefined);
const errorSchema = kilo2MessageSchema.shape.error
  .unwrap()
  .extend({ response: errorResponseSchema })
  .passthrough();
const tokensBaseSchema = kilo2MessageSchema.shape.tokens.unwrap();
const tokenCacheSchema = tokensBaseSchema.shape.cache.passthrough();
const tokensSchema = tokensBaseSchema.extend({ cache: tokenCacheSchema }).passthrough();
const messageContentElement = kilo2MessageSchema.shape.content.unwrap().element;
const toolStateBaseSchema = messageContentElement.shape.state.unwrap();
const toolStateSchema = toolStateBaseSchema.extend({ error: errorSchema.optional() }).passthrough();
const contentPartTimeSchema = messageContentElement.shape.time.unwrap().passthrough();
const contentPartSchema = messageContentElement
  .extend({ state: toolStateSchema.optional(), time: contentPartTimeSchema.optional() })
  .passthrough();
const contentSchema = z.array(contentPartSchema);
const retryBaseSchema = kilo2MessageSchema.shape.retry.unwrap();
const retrySchema = retryBaseSchema.extend({ error: errorSchema }).passthrough();
const userFileBaseSchema = kilo2MessageSchema.shape.files.unwrap().element;
const fileSourceSchema = z.union(
  userFileBaseSchema.options[0].shape.source.options.map(option => option.passthrough())
);
const filesSchema = z.array(
  z.union(
    userFileBaseSchema.options.map(option =>
      option.extend({ source: fileSourceSchema }).passthrough()
    )
  )
);
const messageSchema = kilo2MessageSchema
  .extend({
    content: contentSchema.optional(),
    files: filesSchema.optional(),
    model: modelSchema.optional(),
    tokens: tokensSchema.optional(),
    error: errorSchema.optional(),
    retry: retrySchema.optional(),
  })
  .passthrough();
const baseDataSchema = z
  .object({ sessionID: z.string().startsWith(KILO_SESSION_ID_PREFIX) })
  .passthrough();
const assistantDataSchema = baseDataSchema.extend({
  assistantMessageID: kilo2MessageSchema.shape.id,
});
const ordinalDataSchema = assistantDataSchema.extend({ ordinal: z.number().int().nonnegative() });
const toolDataSchema = assistantDataSchema.extend({ id: z.string() });
const inboxDataSchema = baseDataSchema.extend({ inboxID: kilo2MessageSchema.shape.id });
const shellSchema = z
  .object({
    id: z.string(),
    command: z.string(),
    status: z.enum(['running', 'exited', 'timeout', 'killed']),
    metadata: recordSchema,
    exit: z.number().optional(),
  })
  .passthrough();
const terminalStepFields = {
  rawFinish: z.string().optional(),
  native: recordSchema.optional(),
  snapshot: z.string().optional(),
  files: z.array(z.string()).optional(),
};
const terminalToolFields = {
  executed: z.boolean(),
  metadata: recordSchema.optional(),
  native: recordSchema.optional(),
};
const toolContentSchema = kilo2MessageSchema.shape.content
  .unwrap()
  .element.shape.state.unwrap()
  .shape.content.unwrap();

/**
 * Native text and reasoning event payloads, declared once so live conversation
 * reads validate the same fields as native conversation reduction.
 */
export const nativeTextReasoningEventDataSchemas = {
  'session.text.started': ordinalDataSchema,
  'session.reasoning.started': ordinalDataSchema.extend({ native: recordSchema.optional() }),
  'session.text.delta': ordinalDataSchema.extend({ delta: z.string() }),
  'session.reasoning.delta': ordinalDataSchema.extend({ delta: z.string() }),
  'session.text.ended': ordinalDataSchema.extend({
    text: z.string(),
    native: recordSchema.optional(),
  }),
  'session.reasoning.ended': ordinalDataSchema.extend({
    text: z.string(),
    native: recordSchema.optional(),
  }),
} as const;
export type NativeTextReasoningEventType = keyof typeof nativeTextReasoningEventDataSchemas;

export function isNativeTextReasoningEventType(type: string): type is NativeTextReasoningEventType {
  return Object.hasOwn(nativeTextReasoningEventDataSchemas, type);
}

const nativeDataSchemas = {
  'session.inbox.enqueued': inboxDataSchema.extend({
    item: z.object({ type: z.string(), payload: recordSchema.optional() }).passthrough(),
  }),
  'session.inbox.cancelled': inboxDataSchema,
  'session.inbox.delivered': inboxDataSchema,
  'session.agent.selected': baseDataSchema.extend({
    agent: z.string(),
    previous: z.string().optional(),
  }),
  'session.model.selected': baseDataSchema.extend({
    model: modelSchema,
    previous: modelSchema.optional(),
  }),
  'session.renamed': baseDataSchema.extend({ title: z.string() }),
  'session.message.content.updated': baseDataSchema.extend({
    messageID: kilo2MessageSchema.shape.id,
    content: contentSchema,
  }),
  'session.metadata.updated': baseDataSchema.extend({ metadata: recordSchema }),
  'session.instructions.updated': baseDataSchema.extend({
    delta: recordSchema,
    text: z.string().optional(),
  }),
  'session.skill.activated': baseDataSchema.extend({
    id: z.string(),
    name: z.string(),
    text: z.string(),
  }),
  'session.shell.started': baseDataSchema.extend({ shell: shellSchema }),
  'session.shell.ended': baseDataSchema.extend({ shell: shellSchema, output: recordSchema }),
  'session.execution.succeeded': baseDataSchema,
  'session.execution.failed': baseDataSchema.extend({ error: errorSchema }),
  'session.execution.interrupted': baseDataSchema.extend({ reason: z.string() }),
  'session.synthetic': baseDataSchema.extend({
    text: z.string(),
    description: z.string().optional(),
    metadata: recordSchema.optional(),
  }),
  'session.compaction.started': baseDataSchema.extend({
    inputID: kilo2MessageSchema.shape.id.optional(),
    reason: z.enum(['auto', 'manual']),
  }),
  'session.compaction.ended': baseDataSchema.extend({
    reason: z.enum(['auto', 'manual']),
    text: z.string(),
    model: modelSchema.optional(),
    cost: z.number().optional(),
    tokens: tokensSchema.optional(),
    native: recordSchema.optional(),
  }),
  'session.compaction.failed': baseDataSchema.extend({
    inputID: kilo2MessageSchema.shape.id.optional(),
    reason: z.enum(['auto', 'manual']),
    error: errorSchema,
    cost: z.number().optional(),
    tokens: tokensSchema.optional(),
  }),
  'session.step.started': assistantDataSchema.extend({
    started: z.number().finite().nonnegative(),
    agent: z.string(),
    model: modelSchema,
    snapshot: z.string().optional(),
  }),
  'session.step.streamed': assistantDataSchema,
  'session.step.ended': assistantDataSchema.extend({
    ...terminalStepFields,
    finish: z.string(),
    cost: z.number(),
    tokens: tokensSchema,
  }),
  'session.step.failed': assistantDataSchema.extend({
    ...terminalStepFields,
    finish: z.string().optional(),
    error: errorSchema,
    cost: z.number().optional(),
    tokens: tokensSchema.optional(),
  }),
  'session.retry.scheduled': assistantDataSchema.extend({
    attempt: z.number().int().positive(),
    at: z.number().finite(),
    error: errorSchema,
  }),
  ...nativeTextReasoningEventDataSchemas,
  'session.tool.input.started': toolDataSchema.extend({ name: z.string() }),
  'session.tool.input.delta': toolDataSchema.extend({ delta: z.string() }),
  'session.tool.input.ended': toolDataSchema.extend({ text: z.string() }),
  'session.tool.called': toolDataSchema.extend({
    input: recordSchema,
    executed: z.boolean(),
    native: recordSchema.optional(),
  }),
  'session.tool.progress': toolDataSchema.extend({ metadata: recordSchema }),
  'session.tool.success': toolDataSchema.extend({
    ...terminalToolFields,
    content: toolContentSchema,
  }),
  'session.tool.failed': toolDataSchema.extend({
    ...terminalToolFields,
    error: errorSchema,
    content: toolContentSchema.optional(),
  }),
} as const satisfies Record<string, z.ZodType>;
const nativeEventSchema = kilo2EventSchema
  .omit({ data: true })
  .extend({
    data: z.unknown(),
    location: kilo2EventSchema.shape.location.unwrap().passthrough().optional(),
    metadata: recordSchema.optional(),
  })
  .passthrough();
const nativeBodySchema = z.object({ data: nativeEventSchema });
type NativeEventType = keyof typeof nativeDataSchemas;
type NativeEventData<T extends NativeEventType> = z.infer<(typeof nativeDataSchemas)[T]>;
type NativeEventEnvelope = z.infer<typeof nativeEventSchema>;
type NativeEventOf<T extends NativeEventType> = NativeEventEnvelope & {
  type: T;
  data: NativeEventData<T>;
};
type NativeEventPayload = {
  [T in NativeEventType]: NativeEventOf<T>;
}[NativeEventType];
function isNativeEventType(type: string): type is NativeEventType {
  return Object.hasOwn(nativeDataSchemas, type);
}
function readNativeEvent<T extends NativeEventType>(
  frame: NativeEvent,
  expected: T
): NativeEventOf<T>;
function readNativeEvent(frame: NativeEvent): NativeEventPayload;
function readNativeEvent<T extends NativeEventType>(
  frame: NativeEvent,
  expected?: T
): NativeEventPayload | NativeEventOf<T> {
  const event = nativeBodySchema.parse(frame.body).data;
  if (event.type !== frame.type) throw new Error('Native event type mismatch');
  if (!isNativeEventType(event.type)) throw new Error('Unsupported native conversation event');
  if (expected !== undefined && event.type !== expected)
    throw new Error('Unsupported native conversation event');
  const schema: z.ZodType = nativeDataSchemas[event.type];
  const data = schema.parse(event.data);
  return { ...event, type: event.type, data } as NativeEventPayload;
}

/** Validate top-level message fields without re-reading the accumulated content parts. */
function validateMessageWithoutContent(
  value: Record<string, unknown>,
  content: NativeSnapshotMessage['message']['content']
): NativeSnapshotMessage['message'] {
  const topLevel = { ...value };
  delete topLevel['content'];
  const parsed = messageSchema.parse(topLevel);
  return content === undefined ? parsed : { ...parsed, content };
}
function requireCreated(value: number | undefined): number {
  return value ?? z.number().finite().parse(value);
}
function readEventField(value: object, key: string): unknown {
  return key in value ? (value as Record<string, unknown>)[key] : undefined;
}

/** Characters a stored value holds in its strings and keys. */
function valueLength(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (typeof value !== 'object' || value === null) return 0;
  let length = 0;
  for (const [key, item] of Object.entries(value)) length += key.length + valueLength(item);
  return length;
}

type StoredMessage = NativeSnapshotMessage['message'];
type StoredContentPart = NonNullable<StoredMessage['content']>[number];

/**
 * Characters live frames added to each message. A frame adjusts the count by what it replaced,
 * so stored parts it does not touch are never read. A snapshot message starts without a count.
 */
const liveLengths = new WeakMap<StoredMessage, number>();

/** Characters live frames added to one entry; entries from outside projection carry none. */
const entryLengths = new WeakMap<NativeSnapshotMessage, number>();

/** Live characters held by one transcript array, tracked as projection results pass through. */
const transcriptLengths = new WeakMap<readonly NativeSnapshotMessage[], number>();

/** Copies an entry with its new message, recording the live length without reading the message. */
function withLiveMessage(
  entry: NativeSnapshotMessage,
  message: StoredMessage
): NativeSnapshotMessage {
  const next = { ...entry, message };
  entryLengths.set(next, liveLengths.get(message) ?? 0);
  return next;
}

/** Copies an entry marked incomplete, keeping its live length tracked. */
function withIncomplete(entry: NativeSnapshotMessage): NativeSnapshotMessage {
  const next = { ...entry, incomplete: true };
  entryLengths.set(next, liveLengths.get(entry.message) ?? 0);
  return next;
}

/** Carries the count to a message whose fields, but not its content parts, were replaced. */
function carryLiveLength(previous: StoredMessage, next: StoredMessage): StoredMessage {
  const growth =
    valueLength({ ...next, content: undefined }) - valueLength({ ...previous, content: undefined });
  liveLengths.set(next, Math.max(0, (liveLengths.get(previous) ?? 0) + growth));
  return next;
}

/** Live characters held by a transcript array; scans entries once when it was built externally. */
function transcriptLength(messages: readonly NativeSnapshotMessage[]): number {
  const known = transcriptLengths.get(messages);
  if (known !== undefined) return known;
  let total = 0;
  for (const entry of messages) total += entryLengths.get(entry) ?? 0;
  transcriptLengths.set(messages, total);
  return total;
}

/** Appends one entry, dropping the oldest entries that no longer fit the transcript budget. */
function appendEntry(
  messages: NativeSnapshotMessage[],
  entry: NativeSnapshotMessage
): NativeSnapshotMessage[] {
  const length = valueLength(entry.message);
  liveLengths.set(entry.message, length);
  entryLengths.set(entry, length);
  const total = transcriptLength(messages) + length;
  if (total <= NATIVE_TRANSCRIPT_MAX_LENGTH) {
    const next = [...messages, entry];
    transcriptLengths.set(next, total);
    return next;
  }
  const trimmed = trimTranscript(messages, entry);
  const next = [...messages.slice(trimmed.start), entry];
  transcriptLengths.set(next, trimmed.total);
  return next;
}

/**
 * The oldest entry that still fits the transcript budget, and the kept entries' live characters.
 * The newest entry always stays.
 */
function trimTranscript(
  messages: readonly NativeSnapshotMessage[],
  newest?: NativeSnapshotMessage
): { start: number; total: number } {
  const count = messages.length + (newest === undefined ? 0 : 1);
  let total = 0;
  let start = count;
  while (start > 0) {
    const index = start - 1;
    const entry = newest !== undefined && index === messages.length ? newest : messages[index];
    if (!entry) break;
    const length = entryLengths.get(entry) ?? liveLengths.get(entry.message) ?? 0;
    if (start < count && total + length > NATIVE_TRANSCRIPT_MAX_LENGTH) break;
    total += length;
    start--;
  }
  return { start, total };
}

/** Drops the oldest entries when the transcript exceeds its budget, without scanning under it. */
function fitTranscript(
  messages: NativeSnapshotMessage[],
  total: number
): { messages: NativeSnapshotMessage[]; total: number } {
  if (total <= NATIVE_TRANSCRIPT_MAX_LENGTH) {
    transcriptLengths.set(messages, total);
    return { messages, total };
  }
  const trimmed = trimTranscript(messages);
  if (trimmed.start === 0) {
    transcriptLengths.set(messages, trimmed.total);
    return { messages, total: trimmed.total };
  }
  const fitted = messages.slice(trimmed.start);
  transcriptLengths.set(fitted, trimmed.total);
  return { messages: fitted, total: trimmed.total };
}

/** Fits a transcript after retained entries changed, given their net live-length growth. */
function fitTranscriptUpdate(
  previous: readonly NativeSnapshotMessage[],
  next: NativeSnapshotMessage[],
  growth: number
): NativeSnapshotMessage[] {
  return fitTranscript(next, Math.max(0, transcriptLength(previous) + growth)).messages;
}

/** Characters one part may still grow by and its message may still hold. */
function partRoom(message: StoredMessage, previousLength: number): number {
  return Math.min(
    NATIVE_PART_TEXT_MAX_LENGTH - previousLength,
    NATIVE_MESSAGE_CONTENT_MAX_LENGTH - (liveLengths.get(message) ?? 0)
  );
}

/** Characters one replacement part may hold, capped by the part and message limits. */
function allowedPartLength(message: StoredMessage, previousLength: number): number {
  return previousLength + Math.max(0, partRoom(message, previousLength));
}

/** Appends live text up to what the part and its message may still hold. */
function appendPartText(message: StoredMessage, previous: string, delta: string): string {
  const room = partRoom(message, previous.length);
  if (room >= delta.length) return previous + delta;
  return room <= 0 ? previous : previous + delta.slice(0, room);
}

/** Replaces part text with what fits the part and its message limits. */
function replacePartText(message: StoredMessage, previous: string, text: string): string {
  const room = partRoom(message, previous.length);
  if (room >= text.length - previous.length) return text;
  return text.slice(0, Math.max(0, previous.length + Math.max(0, room)));
}

/** Copies a JSON value within a character budget, cutting strings and dropping entries past it. */
function boundJson(value: unknown, budget: number): { value: unknown; length: number } {
  if (budget <= 0) {
    if (typeof value === 'string') return { value: '', length: 0 };
    if (Array.isArray(value)) return { value: [], length: 0 };
    if (typeof value === 'object' && value !== null) return { value: {}, length: 0 };
    return { value, length: 0 };
  }
  const held = valueLength(value);
  if (held <= budget) return { value, length: held };
  if (typeof value === 'string') return { value: value.slice(0, budget), length: budget };
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    let used = 0;
    for (const item of value) {
      const keyLength = String(items.length).length;
      if (used + keyLength > budget) break;
      const bounded = boundJson(item, budget - used - keyLength);
      items.push(bounded.value);
      used += keyLength + bounded.length;
    }
    return { value: items, length: used };
  }
  if (typeof value === 'object' && value !== null) {
    const entries: [string, unknown][] = [];
    let used = 0;
    for (const [key, item] of Object.entries(value)) {
      if (used + key.length > budget) break;
      const bounded = boundJson(item, budget - used - key.length);
      entries.push([key, bounded.value]);
      used += key.length + bounded.length;
    }
    return { value: Object.fromEntries(entries), length: used };
  }
  return { value, length: 0 };
}

/** Copies a JSON record within a character budget, cutting strings and dropping entries past it. */
function boundRecord(
  value: Record<string, unknown>,
  budget: number
): { value: Record<string, unknown>; length: number } {
  if (budget <= 0) return { value: {}, length: 0 };
  const held = valueLength(value);
  if (held <= budget) return { value, length: held };
  const entries: [string, unknown][] = [];
  let used = 0;
  for (const [key, item] of Object.entries(value)) {
    if (used + key.length > budget) break;
    const bounded = boundJson(item, budget - used - key.length);
    entries.push([key, bounded.value]);
    used += key.length + bounded.length;
  }
  return { value: Object.fromEntries(entries), length: used };
}

type ToolContent = z.infer<typeof toolContentSchema>[number];

/**
 * Keeps tool result entries within a character budget. Text entries are trimmed to the
 * remaining room; an oversized file entry is dropped whole because a truncated URI is useless.
 */
function boundToolContent(
  content: readonly ToolContent[],
  room: number
): { value: ToolContent[]; length: number } {
  let remaining = Math.max(0, room);
  const entries: ToolContent[] = [];
  let used = 0;
  for (const entry of content) {
    if (remaining <= 0) break;
    const keyLength = String(entries.length).length;
    const held = valueLength(entry);
    if (keyLength + held <= remaining) {
      entries.push(entry);
      remaining -= keyLength + held;
      used += keyLength + held;
      continue;
    }
    if (entry.type !== 'text' || typeof entry.text !== 'string') continue;
    const overhead = held - entry.text.length;
    const allowance = remaining - keyLength - overhead;
    if (allowance <= 0) continue;
    const text = entry.text.slice(0, allowance);
    if (text.length === 0) continue;
    entries.push({ ...entry, text });
    const length = keyLength + overhead + text.length;
    remaining -= length;
    used += length;
  }
  return { value: entries, length: used };
}

/** Copies one tool content part within a character budget, keeping it schema-valid. */
function boundToolPart(
  part: StoredContentPart,
  room: number
): { part: StoredContentPart; length: number } | undefined {
  const state = part.state;
  if (!state) return undefined;
  const partBase = Object.fromEntries(Object.entries(part).filter(([key]) => key !== 'native'));
  const stateBase = Object.fromEntries(
    Object.entries(state).filter(
      ([key]) => key !== 'content' && key !== 'metadata' && key !== 'error'
    )
  );
  stateBase['input'] = typeof state.input === 'string' ? '' : {};
  const budgetBase = {
    ...partBase,
    native: undefined,
    state: { ...stateBase, content: undefined, metadata: undefined, error: undefined },
  };
  let budget = room - valueLength(budgetBase);
  if (budget < 0) return undefined;
  let error: unknown;
  if (state.error !== undefined) {
    const bounded = boundRecord(state.error, budget);
    const parsed = errorSchema.safeParse(bounded.value);
    if (parsed.success) {
      error = parsed.data;
      budget -= bounded.length;
    }
  }
  const input =
    typeof state.input === 'string'
      ? state.input.slice(0, budget)
      : boundRecord(state.input, budget).value;
  budget -= typeof input === 'string' ? input.length : valueLength(input);
  let content: ToolContent[] | undefined;
  if (state.content !== undefined) {
    const bounded = boundToolContent(state.content, budget);
    content = bounded.value;
    budget -= bounded.length;
  }
  let metadata: Record<string, unknown> | undefined;
  if (state.metadata !== undefined) {
    const bounded = boundRecord(state.metadata, budget);
    metadata = bounded.value;
    budget -= bounded.length;
  }
  const rawNative = part['native'];
  let native: unknown;
  if (rawNative !== undefined) {
    const bounded =
      typeof rawNative === 'object' && rawNative !== null && !Array.isArray(rawNative)
        ? boundRecord(rawNative as Record<string, unknown>, budget)
        : boundJson(rawNative, budget);
    native = bounded.value;
    budget -= bounded.length;
  }
  const parsed = contentPartSchema.safeParse({
    ...partBase,
    ...(rawNative === undefined ? {} : { native }),
    state: {
      ...stateBase,
      input,
      ...(error === undefined ? {} : { error }),
      ...(content === undefined ? {} : { content }),
      ...(metadata === undefined ? {} : { metadata }),
    },
  });
  if (!parsed.success) return undefined;
  const length = valueLength(parsed.data);
  if (length > room) return undefined;
  return { part: parsed.data, length };
}

/** Copies content parts within the part and message character limits. */
function boundContentParts(content: StoredContentPart[]): StoredContentPart[] {
  let remaining = NATIVE_MESSAGE_CONTENT_MAX_LENGTH;
  const parts: StoredContentPart[] = [];
  let changed = false;
  for (const part of content) {
    if (parts.length >= NATIVE_MESSAGE_MAX_PARTS || remaining <= 0) {
      changed = true;
      break;
    }
    const limit = Math.min(NATIVE_PART_TEXT_MAX_LENGTH, remaining);
    const held = valueLength(part);
    if (held <= limit) {
      parts.push(part);
      remaining -= held;
      continue;
    }
    changed = true;
    if (part.type === 'tool' && part.state !== undefined) {
      const bounded = boundToolPart(part, limit);
      if (bounded === undefined) continue;
      parts.push(bounded.part);
      remaining -= bounded.length;
      continue;
    }
    const bounded = boundJson(part, limit);
    const parsed = contentPartSchema.safeParse(bounded.value);
    if (!parsed.success) continue;
    parts.push(parsed.data);
    remaining -= bounded.length;
  }
  return !changed && parts.length === content.length ? content : parts;
}

/**
 * Bounded, expiring lookup caches for projected versions. Entries are weakly keyed by the exposed
 * immutable array (or an owned mutable array), so versions from cleared or closed conversations
 * are released with their arrays, and entries are invalidated when structure changes or a caller
 * mutates it. Evicted or expired entries only cost a rescan, never correctness.
 */
const VERSION_INDEX_CACHE_MAX = 128;
const VERSION_INDEX_CACHE_TTL_MS = 30_000;

type VersionIndexCacheEntry<T> = { value: T; expiresAt: number };

type ContentPartIndex = {
  length: number;
  scannedThrough: number;
  text: number[];
  reasoning: number[];
  tools: Map<string, number>;
};

type TranscriptIndex = {
  length: number;
  assistants: Map<string, number>;
};

class VersionIndexCache<T> {
  private readonly entries = new WeakMap<object, VersionIndexCacheEntry<T>>();
  private refs: WeakRef<object>[] = [];

  read(key: object): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  write(key: object, value: T): void {
    const now = Date.now();
    const existing = this.entries.get(key);
    if (existing && now < existing.expiresAt) {
      existing.value = value;
      existing.expiresAt = now + VERSION_INDEX_CACHE_TTL_MS;
      return;
    }
    this.entries.set(key, { value, expiresAt: now + VERSION_INDEX_CACHE_TTL_MS });
    const live: WeakRef<object>[] = [];
    let tracked = false;
    for (const ref of this.refs) {
      const refKey = ref.deref();
      if (!refKey) continue;
      const entry = this.entries.get(refKey);
      if (!entry) continue;
      if (now >= entry.expiresAt) {
        this.entries.delete(refKey);
        continue;
      }
      if (refKey === key) tracked = true;
      live.push(ref);
    }
    if (!tracked) live.push(new WeakRef(key));
    while (live.length > VERSION_INDEX_CACHE_MAX) {
      const oldest = live.shift();
      const oldestKey = oldest?.deref();
      if (oldestKey) this.entries.delete(oldestKey);
    }
    this.refs = live;
  }

  delete(key: object): void {
    this.entries.delete(key);
  }
}

const contentPartIndexes = new VersionIndexCache<ContentPartIndex>();
const transcriptIndexes = new VersionIndexCache<TranscriptIndex>();

function readVersionIndex<T>(cache: VersionIndexCache<T>, key: object): T | undefined {
  return cache.read(key);
}

function writeVersionIndex<T>(cache: VersionIndexCache<T>, key: object, value: T): void {
  cache.write(key, value);
}

function invalidateContentPartIndex(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  contentPartIndexes.delete(value);
}

function invalidateTranscriptIndex(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  transcriptIndexes.delete(value);
}

function invalidateVersionIndexes(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  contentPartIndexes.delete(value);
  transcriptIndexes.delete(value);
  transcriptLengths.delete(value as readonly NativeSnapshotMessage[]);
}

function createContentPartIndex(length: number): ContentPartIndex {
  return { length, scannedThrough: 0, text: [], reasoning: [], tools: new Map() };
}

function createTranscriptIndex(length: number): TranscriptIndex {
  return { length, assistants: new Map() };
}

/**
 * Immutable sequence tree exposed as an ordinary array through a Proxy. Updating one entry or
 * appending copies only a bounded path of small nodes, so retained versions stay unchanged.
 */
const SEQ_BRANCH = 16;
const SEQ_LEAF = 32;

type SeqLeaf<T> = { leaf: true; items: T[]; size: number };
type SeqBranch<T> = { leaf: false; children: SeqNode<T>[]; size: number };
type SeqNode<T> = SeqLeaf<T> | SeqBranch<T>;

function seqLeaf<T>(items: T[]): SeqLeaf<T> {
  return { leaf: true, items, size: items.length };
}

function seqBranch<T>(children: SeqNode<T>[]): SeqBranch<T> {
  let size = 0;
  for (const child of children) size += child.size;
  return { leaf: false, children, size };
}

function seqNodeFromArray<T>(items: readonly T[]): SeqNode<T> | undefined {
  if (items.length === 0) return undefined;
  let level: SeqNode<T>[] = [];
  for (let start = 0; start < items.length; start += SEQ_LEAF)
    level.push(seqLeaf(items.slice(start, Math.min(items.length, start + SEQ_LEAF))));
  while (level.length > SEQ_BRANCH) {
    const next: SeqNode<T>[] = [];
    for (let start = 0; start < level.length; start += SEQ_BRANCH)
      next.push(seqBranch(level.slice(start, Math.min(level.length, start + SEQ_BRANCH))));
    level = next;
  }
  return level.length === 1 ? level[0] : seqBranch(level);
}

function seqGet<T>(node: SeqNode<T> | undefined, index: number): T | undefined {
  let current = node;
  let offset = index;
  while (current && !current.leaf) {
    let child: SeqNode<T> | undefined;
    for (const candidate of current.children) {
      if (offset < candidate.size) {
        child = candidate;
        break;
      }
      offset -= candidate.size;
    }
    if (!child) return undefined;
    current = child;
  }
  return current?.leaf ? current.items[offset] : undefined;
}

function seqSetNode<T>(node: SeqNode<T>, index: number, value: T): SeqNode<T> {
  if (node.leaf) {
    if (index < 0 || index >= node.items.length) return node;
    const items = node.items.slice();
    items[index] = value;
    return seqLeaf(items);
  }
  let offset = index;
  for (let position = 0; position < node.children.length; position++) {
    const child = node.children[position];
    if (!child || offset >= child.size) {
      offset -= child?.size ?? 0;
      continue;
    }
    const children = node.children.slice();
    children[position] = seqSetNode(child, offset, value);
    return seqBranch(children);
  }
  return node;
}

function seqAppendNode<T>(node: SeqNode<T>, value: T): { first: SeqNode<T>; second?: SeqNode<T> } {
  if (node.leaf) {
    if (node.items.length < SEQ_LEAF) {
      const items = node.items.slice();
      items.push(value);
      return { first: seqLeaf(items) };
    }
    return { first: node, second: seqLeaf([value]) };
  }
  const lastPosition = node.children.length - 1;
  const last = node.children[lastPosition];
  if (!last) return { first: node };
  const appended = seqAppendNode(last, value);
  const children = node.children.slice();
  children[lastPosition] = appended.first;
  if (!appended.second) return { first: seqBranch(children) };
  children.push(appended.second);
  if (children.length <= SEQ_BRANCH) return { first: seqBranch(children) };
  const middle = Math.floor(children.length / 2);
  return {
    first: seqBranch(children.slice(0, middle)),
    second: seqBranch(children.slice(middle)),
  };
}

function seqAppend<T>(node: SeqNode<T> | undefined, value: T): SeqNode<T> {
  if (!node) return seqLeaf([value]);
  const appended = seqAppendNode(node, value);
  return appended.second ? seqBranch([appended.first, appended.second]) : appended.first;
}

function seqToArray<T>(node: SeqNode<T> | undefined): T[] {
  const items: T[] = [];
  const visit = (current: SeqNode<T>) => {
    if (current.leaf) {
      for (const item of current.items) items.push(item);
      return;
    }
    for (const child of current.children) visit(child);
  };
  if (node) visit(node);
  return items;
}

type PersistentHandle<T> = {
  node: SeqNode<T> | undefined;
  size: number;
  plain?: T[];
};

const persistentHandles = new WeakMap<object, PersistentHandle<unknown>>();

let projectedArrayReads = 0;

/** Resets the deterministic structural-work counter used by reducer projection tests. */
export function resetNativeProjectionReads(): void {
  projectedArrayReads = 0;
}

/** Element reads performed through projected persistent arrays since the last reset. */
export function nativeProjectionReads(): number {
  return projectedArrayReads;
}

function persistentHandle<T>(value: unknown): PersistentHandle<T> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  return persistentHandles.get(value) as PersistentHandle<T> | undefined;
}

function arrayIndex(property: string): number | undefined {
  if (property.length === 0) return undefined;
  if (property.length > 1 && property.charCodeAt(0) === 48) return undefined;
  const index = Number(property);
  return Number.isInteger(index) && index >= 0 && index < 0xffffffff ? index : undefined;
}

function handleSize<T>(handle: PersistentHandle<T>): number {
  return handle.plain ? handle.plain.length : handle.size;
}

function handleGet<T>(handle: PersistentHandle<T>, index: number): T | undefined {
  return handle.plain ? handle.plain[index] : seqGet(handle.node, index);
}

function ensurePlain<T>(handle: PersistentHandle<T>): T[] {
  if (handle.plain) return handle.plain;
  const plain = seqToArray(handle.node);
  handle.plain = plain;
  handle.node = undefined;
  handle.size = plain.length;
  return plain;
}

function* iteratePersistentHandle<T>(handle: PersistentHandle<T>): Generator<T> {
  if (handle.plain) {
    for (const item of handle.plain) {
      projectedArrayReads++;
      yield item;
    }
    return;
  }
  const visit = function* (node: SeqNode<T>): Generator<T> {
    if (node.leaf) {
      for (const item of node.items) {
        projectedArrayReads++;
        yield item;
      }
      return;
    }
    for (const child of node.children) yield* visit(child);
  };
  if (handle.node) yield* visit(handle.node);
}

function persistentArray<T>(node: SeqNode<T> | undefined, size: number): T[] {
  const target: T[] = [];
  const handle: PersistentHandle<T> = { node, size };
  const proxy = new Proxy(target, {
    get(_target, property, receiver) {
      if (property === 'length') return handleSize(handle);
      if (typeof property === 'string') {
        const index = arrayIndex(property);
        if (index !== undefined) {
          if (index >= handleSize(handle)) return undefined;
          projectedArrayReads++;
          return handleGet(handle, index);
        }
      }
      if (property === Symbol.iterator) return () => iteratePersistentHandle(handle);
      return handle.plain
        ? Reflect.get(handle.plain, property, receiver)
        : Reflect.get(target, property, receiver);
    },
    has(target, property) {
      if (typeof property === 'string') {
        const index = arrayIndex(property);
        if (index !== undefined) {
          if (handle.plain) return index < handle.plain.length && index in handle.plain;
          return index < handle.size;
        }
        if (handle.plain && Object.hasOwn(handle.plain, property)) return true;
      }
      return property in target;
    },
    ownKeys() {
      const size = handleSize(handle);
      const keys: string[] = [];
      for (let index = 0; index < size; index++) keys.push(String(index));
      if (handle.plain) {
        for (const key of Object.keys(handle.plain))
          if (arrayIndex(key) === undefined) keys.push(key);
      }
      keys.push('length');
      return keys;
    },
    getOwnPropertyDescriptor(target, property) {
      if (property === 'length')
        return {
          value: handleSize(handle),
          writable: true,
          enumerable: false,
          configurable: false,
        };
      if (typeof property === 'string') {
        const index = arrayIndex(property);
        if (index !== undefined) {
          if (handle.plain) {
            if (index >= handle.plain.length || !(index in handle.plain)) return undefined;
            return {
              value: handle.plain[index],
              writable: true,
              enumerable: true,
              configurable: true,
            };
          }
          if (index < handle.size)
            return {
              value: handleGet(handle, index),
              writable: true,
              enumerable: true,
              configurable: true,
            };
          return undefined;
        }
        if (handle.plain && Object.hasOwn(handle.plain, property))
          return {
            value: (handle.plain as unknown as Record<string, unknown>)[property],
            writable: true,
            enumerable: true,
            configurable: true,
          };
      }
      return Reflect.getOwnPropertyDescriptor(target, property);
    },
    set(_target, property, value) {
      const plain = ensurePlain(handle);
      invalidateVersionIndexes(proxy);
      if (property === 'length') {
        plain.length = typeof value === 'number' ? value : Number(value);
        return true;
      }
      if (typeof property === 'string') {
        const index = arrayIndex(property);
        if (index !== undefined) {
          plain[index] = value as T;
          return true;
        }
      }
      return Reflect.set(plain, property, value, plain);
    },
    deleteProperty(_target, property) {
      const plain = ensurePlain(handle);
      invalidateVersionIndexes(proxy);
      if (typeof property === 'string') {
        const index = arrayIndex(property);
        if (index !== undefined) {
          delete plain[index];
          return true;
        }
      }
      return Reflect.deleteProperty(plain, property);
    },
    defineProperty(_target, property, descriptor) {
      const plain = ensurePlain(handle);
      invalidateVersionIndexes(proxy);
      return Reflect.defineProperty(plain, property, descriptor);
    },
  });
  persistentHandles.set(proxy, handle);
  return proxy;
}

function immutableReplace<T>(source: readonly T[], index: number, value: T): T[] {
  const handle = persistentHandle<T>(source);
  if (handle && !handle.plain && handle.node) {
    return persistentArray(seqSetNode(handle.node, index, value), handle.size);
  }
  const items = handle?.plain ?? source;
  const node = seqNodeFromArray(items);
  return persistentArray(node ? seqSetNode(node, index, value) : undefined, items.length);
}

function immutableAppend<T>(source: readonly T[] | undefined, value: T): T[] {
  const handle = source ? persistentHandle<T>(source) : undefined;
  if (handle && !handle.plain) {
    return persistentArray(seqAppend(handle.node, value), handle.size + 1);
  }
  const items = handle?.plain ?? source ?? [];
  return persistentArray(seqAppend(seqNodeFromArray(items), value), items.length + 1);
}

function persistentFromParts(parts: readonly StoredContentPart[]): StoredContentPart[] {
  return persistentArray(seqNodeFromArray(parts), parts.length);
}

function setOwnedElement<T>(array: T[], index: number, value: T): void {
  const handle = persistentHandle<T>(array);
  if (!handle) {
    array[index] = value;
    return;
  }
  if (handle.plain) {
    handle.plain[index] = value;
    invalidateVersionIndexes(array);
    return;
  }
  if (handle.node) {
    handle.node = seqSetNode(handle.node, index, value);
    return;
  }
  const plain = ensurePlain(handle);
  plain[index] = value;
  invalidateVersionIndexes(array);
}

const EMPTY_CONTENT_PARTS: readonly StoredContentPart[] = [];

function contentIndexFor(
  content: readonly StoredContentPart[] | undefined
): ContentPartIndex | undefined {
  if (!content || !persistentHandle(content)) return undefined;
  const cached = readVersionIndex(contentPartIndexes, content);
  if (!cached) return undefined;
  if (cached.length !== content.length) {
    invalidateContentPartIndex(content);
    return undefined;
  }
  return cached;
}

function contentIndexForUpdate(
  content: readonly StoredContentPart[] | undefined
): ContentPartIndex {
  return contentIndexFor(content) ?? createContentPartIndex(content?.length ?? 0);
}

function rememberContentIndex(
  content: readonly StoredContentPart[] | undefined,
  index: ContentPartIndex
): void {
  const handle = persistentHandle(content);
  if (!handle || handle.plain || index.length !== content?.length) return;
  if (content) writeVersionIndex(contentPartIndexes, content, index);
}

function resetContentPartIndex(index: ContentPartIndex, length: number): void {
  index.length = length;
  index.scannedThrough = 0;
  index.text.length = 0;
  index.reasoning.length = 0;
  index.tools.clear();
}

function findPartOrdinal(
  content: readonly StoredContentPart[],
  kind: 'text' | 'reasoning',
  ordinal: number,
  index: ContentPartIndex
): { found?: number; seen: number } {
  if (index.length !== content.length || index.scannedThrough > content.length)
    resetContentPartIndex(index, content.length);
  const list = kind === 'text' ? index.text : index.reasoning;
  if (ordinal < list.length) {
    const cached = list[ordinal];
    if (cached !== undefined && cached < content.length && content[cached]?.type === kind)
      return { found: cached, seen: list.length };
    resetContentPartIndex(index, content.length);
  }
  let position = index.scannedThrough;
  while (position < content.length && list.length <= ordinal) {
    const part = content[position];
    if (part?.type === 'text') index.text.push(position);
    else if (part?.type === 'reasoning') index.reasoning.push(position);
    position++;
  }
  index.scannedThrough = position;
  if (ordinal < list.length) {
    const found = list[ordinal];
    if (found !== undefined) return { found, seen: list.length };
  }
  return { seen: list.length };
}

function findToolPart(
  content: readonly StoredContentPart[],
  id: string,
  index: ContentPartIndex
): number {
  if (index.length !== content.length || index.scannedThrough > content.length)
    resetContentPartIndex(index, content.length);
  const cached = index.tools.get(id);
  if (cached !== undefined) {
    if (cached === -1) return -1;
    if (cached < content.length) {
      const part = content[cached];
      if (part?.type === 'tool' && part.id === id) return cached;
    }
    index.tools.delete(id);
  }
  for (let position = content.length - 1; position >= 0; position--) {
    const part = content[position];
    if (part?.type === 'tool' && part.id === id) {
      index.tools.set(id, position);
      return position;
    }
  }
  index.tools.set(id, -1);
  return -1;
}

function contentIndexAfterAppend(
  index: ContentPartIndex | undefined,
  part: StoredContentPart,
  oldLength: number
): ContentPartIndex | undefined {
  if (!index) return undefined;
  const next: ContentPartIndex = {
    length: oldLength + 1,
    scannedThrough: index.scannedThrough,
    text: index.text.slice(),
    reasoning: index.reasoning.slice(),
    tools: new Map(index.tools),
  };
  if (part.type === 'tool' && typeof part.id === 'string') next.tools.set(part.id, oldLength);
  if (next.scannedThrough === oldLength) {
    if (part.type === 'text') next.text.push(oldLength);
    else if (part.type === 'reasoning') next.reasoning.push(oldLength);
    next.scannedThrough = oldLength + 1;
  }
  return next;
}

function replaceContentPart(
  source: readonly StoredContentPart[],
  index: number,
  part: StoredContentPart,
  contentIndex: ContentPartIndex
): StoredContentPart[] {
  const next = immutableReplace(source, index, part);
  contentIndex.length = next.length;
  writeVersionIndex(contentPartIndexes, next, contentIndex);
  return next;
}

function appendContentPart(
  source: readonly StoredContentPart[] | undefined,
  part: StoredContentPart,
  contentIndex: ContentPartIndex
): StoredContentPart[] {
  const oldLength = source?.length ?? 0;
  const next = immutableAppend(source, part);
  const derived = contentIndexAfterAppend(contentIndex, part, oldLength);
  if (derived) writeVersionIndex(contentPartIndexes, next, derived);
  return next;
}

function transcriptIndexFor(
  messages: readonly NativeSnapshotMessage[],
  allowed: boolean
): TranscriptIndex | undefined {
  if (!allowed) return undefined;
  const cached = readVersionIndex(transcriptIndexes, messages);
  if (!cached) return undefined;
  if (cached.length !== messages.length) {
    invalidateTranscriptIndex(messages);
    return undefined;
  }
  return cached;
}

/** The entries one frame replaced, or `undefined` when it may have touched untracked ones. */
export type NativeEventProjection = {
  messages: NativeSnapshotMessage[];
  /**
   * Entries the frame replaced, in messages order; `[]` when the frame provably returns its
   * input unchanged. `undefined` means the frame may have touched entries it does not report,
   * so a caller that tracks per-entry work must re-examine the whole transcript.
   */
  changed: NativeSnapshotMessage[] | undefined;
};

export type NativeEventProjectionOptions = {
  /**
   * Mutate a caller-owned `messages` array in place after validation instead of copying it.
   * Defaults to false, preserving immutable projection.
   */
  mutable?: boolean;
};

/**
 * Project one native frame, reporting the entries a common frame touched so a caller pays for
 * the delta instead of the transcript.
 */
export function projectNativeEvent(
  messages: NativeSnapshotMessage[],
  frame: NativeEvent,
  session?: NativeSnapshotSession,
  options?: NativeEventProjectionOptions
): NativeEventProjection {
  if (!isNativeEventType(frame.type)) return { messages, changed: [] };
  const event = readNativeEvent(frame);
  const created =
    event.type.endsWith('.delta') || event.type === 'session.tool.progress'
      ? event.created
      : requireCreated(event.created);
  const append = (value: unknown): NativeEventProjection => {
    const message = messageSchema.parse(value);
    if (messages.some(item => item.message.id === message.id))
      return { messages, changed: undefined };
    return { messages: appendEntry(messages, { message, seq: frame.seq }), changed: undefined };
  };
  if (event.type === 'session.inbox.enqueued') {
    const { data } = event;
    const { item } = data;
    if (item.type !== 'user' && item.type !== 'synthetic') return { messages, changed: [] };
    const message = messageSchema.parse({
      ...(item.payload ?? recordSchema.parse(item.payload)),
      id: data.inboxID,
      type: item.type,
      time: { created },
    });
    if (messages.some(entry => entry.message.id === message.id)) {
      let growth = 0;
      const next = messages.map(entry => {
        if (entry.message.id !== message.id) return entry;
        const updated = withLiveMessage(entry, carryLiveLength(entry.message, message));
        growth +=
          (entryLengths.get(updated) ?? 0) -
          (entryLengths.get(entry) ?? liveLengths.get(entry.message) ?? 0);
        return updated;
      });
      return { messages: fitTranscriptUpdate(messages, next, growth), changed: undefined };
    }
    return { messages: appendEntry(messages, { message, seq: frame.seq }), changed: undefined };
  }
  if (event.type === 'session.inbox.cancelled') {
    const { data } = event;
    return {
      messages: messages.filter(item => item.message.id !== data.inboxID),
      changed: undefined,
    };
  }
  if (event.type === 'session.inbox.delivered') {
    const { data } = event;
    const current = messages.find(item => item.message.id === data.inboxID);
    if (!current) return { messages, changed: undefined };
    return {
      messages: [
        ...messages.filter(item => item !== current),
        withLiveMessage(
          current,
          carryLiveLength(current.message, {
            ...current.message,
            time: { ...current.message.time, created: requireCreated(created) },
          })
        ),
      ],
      changed: undefined,
    };
  }
  if (event.type === 'session.agent.selected') {
    const { data } = event;
    return append({
      id: messageIDFromEventID(event.id),
      type: 'agent-switched',
      metadata: event.metadata,
      time: { created },
      agent: data.agent,
      previous: data.previous ?? session?.agent,
    });
  }
  if (event.type === 'session.model.selected') {
    const { data } = event;
    return append({
      id: messageIDFromEventID(event.id),
      type: 'model-switched',
      metadata: event.metadata,
      time: { created },
      model: data.model,
      previous: data.previous ?? session?.model,
    });
  }
  if (event.type === 'session.instructions.updated' && event.data.text !== undefined) {
    const { data } = event;
    const instructionSources = Object.keys(data.delta);
    return append({
      id: messageIDFromEventID(event.id),
      type: 'system',
      text: data.text,
      description: `Instructions updated: ${instructionSources.join(', ')}`,
      metadata: {
        ...(event.metadata ?? {}),
        notice: 'instructions',
        instructionSources,
      },
      time: { created },
    });
  }
  if (event.type === 'session.skill.activated') {
    const { data } = event;
    return append({
      id: messageIDFromEventID(event.id),
      type: 'skill',
      skill: data.id,
      name: data.name,
      text: data.text,
      metadata: event.metadata,
      time: { created },
    });
  }
  if (event.type === 'session.shell.started') {
    const { shell } = event.data;
    return append({
      id: messageIDFromEventID(event.id),
      type: 'shell',
      shellID: shell.id,
      command: shell.command,
      status: shell.status,
      metadata:
        shell.metadata['background'] === true
          ? { ...(event.metadata ?? {}), background: true }
          : event.metadata,
      time: { created },
    });
  }
  if (event.type === 'session.shell.ended') {
    const { data } = event;
    const { shell } = data;
    let growth = 0;
    const next = messages.map(item => {
      if (item.message.type !== 'shell' || item.message['shellID'] !== shell.id) return item;
      const updated = withLiveMessage(
        item,
        carryLiveLength(
          item.message,
          messageSchema.parse({
            ...item.message,
            status: shell.status,
            exit: shell.exit,
            output: data.output,
            time: { ...item.message.time, completed: created },
          })
        )
      );
      growth +=
        (entryLengths.get(updated) ?? 0) -
        (entryLengths.get(item) ?? liveLengths.get(item.message) ?? 0);
      return updated;
    });
    return { messages: fitTranscriptUpdate(messages, next, growth), changed: undefined };
  }
  if (
    event.type === 'session.execution.succeeded' ||
    event.type === 'session.execution.failed' ||
    event.type === 'session.execution.interrupted'
  ) {
    let currentAssistant = -1;
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index]?.message.type === 'assistant') {
        currentAssistant = index;
        break;
      }
    }
    const settled = messages.map((item, index) =>
      index === currentAssistant && item.message.retry
        ? withLiveMessage(
            item,
            carryLiveLength(item.message, { ...item.message, retry: undefined })
          )
        : item
    );
    if (event.type === 'session.execution.interrupted' && event.data.reason === 'shutdown')
      return { messages: settled, changed: undefined };
    const message = messageSchema.parse({
      id: messageIDFromEventID(event.id),
      type: 'idle',
      outcome:
        event.type === 'session.execution.succeeded'
          ? 'succeeded'
          : event.type === 'session.execution.failed'
            ? 'failed'
            : 'interrupted',
      ...(event.type === 'session.execution.failed' ? { error: event.data.error } : {}),
      metadata: event.metadata,
      time: { created },
    });
    return { messages: appendEntry(settled, { message, seq: frame.seq }), changed: undefined };
  }
  if (event.type === 'session.synthetic') {
    const { data } = event;
    return append({
      text: data.text,
      description: data.description,
      metadata: data.metadata,
      id: messageIDFromEventID(event.id),
      type: 'synthetic',
      time: { created },
    });
  }
  if (event.type === 'session.compaction.started') {
    const { data } = event;
    return append({
      id: data.inputID ?? messageIDFromEventID(event.id),
      type: 'compaction',
      status: 'running',
      reason: data.reason,
      metadata: event.metadata,
      summary: '',
      time: { created },
    });
  }
  if (event.type === 'session.compaction.ended' || event.type === 'session.compaction.failed') {
    let current: NativeSnapshotMessage | undefined;
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index]?.message.type === 'compaction') {
        current = messages[index];
        break;
      }
    }
    const failed = event.type === 'session.compaction.failed';
    const inputID = readEventField(event.data, 'inputID');
    const value = {
      ...(current?.message.status === 'running' ? current.message : {}),
      id:
        current?.message.status === 'running'
          ? current.message.id
          : (inputID ?? messageIDFromEventID(event.id)),
      type: 'compaction',
      status: failed ? 'failed' : 'completed',
      reason: event.data.reason,
      cost: event.data.cost,
      tokens: event.data.tokens,
      metadata: failed
        ? (current?.message['metadata'] ?? event.metadata)
        : event.metadata
          ? {
              ...optionalRecordSchema.parse(current?.message['metadata']),
              ...event.metadata,
            }
          : current?.message['metadata'],
      ...(event.type === 'session.compaction.failed'
        ? { error: event.data.error }
        : {
            model: event.data.model,
            native: event.data.native,
            summary: event.data.text,
          }),
      time: current?.message.status === 'running' ? current.message.time : { created },
    };
    if (current?.message.status !== 'running') return append(value);
    let growth = 0;
    const next = messages.map(item => {
      if (item !== current) return item;
      const updated = withLiveMessage(
        item,
        carryLiveLength(item.message, messageSchema.parse(value))
      );
      growth +=
        (entryLengths.get(updated) ?? 0) -
        (entryLengths.get(item) ?? liveLengths.get(item.message) ?? 0);
      return updated;
    });
    return { messages: fitTranscriptUpdate(messages, next, growth), changed: undefined };
  }
  const messageID =
    readEventField(event.data, 'assistantMessageID') ?? readEventField(event.data, 'messageID');
  if (typeof messageID !== 'string') return { messages, changed: [] };
  if (
    event.type === 'session.step.started' &&
    !messages.some(item => item.message.id === messageID)
  ) {
    let priorAssistant = -1;
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index]?.message.type === 'assistant') {
        priorAssistant = index;
        break;
      }
    }
    const prior = messages.map((item, index) =>
      index === priorAssistant
        ? withLiveMessage(
            item,
            carryLiveLength(
              item.message,
              validateMessageWithoutContent(
                {
                  ...item.message,
                  retry: undefined,
                  time: { ...item.message.time, completed: created },
                },
                item.message.content
              )
            )
          )
        : item
    );
    const { data } = event;
    return {
      messages: appendEntry(prior, {
        seq: frame.seq,
        message: messageSchema.parse({
          id: messageID,
          type: 'assistant',
          agent: data.agent,
          model: data.model,
          metadata: event.metadata,
          time: { created: data.started },
          content: [],
          ...(data.snapshot ? { snapshot: { start: data.snapshot } } : {}),
        }),
      }),
      changed: undefined,
    };
  }
  const mutable = options?.mutable === true;
  const update = (item: NativeSnapshotMessage): NativeSnapshotMessage => {
    if (item.message.id !== messageID || item.message.type !== 'assistant') return item;
    const message = item.message;
    if (
      message.time.completed !== undefined &&
      (event.type.endsWith('.delta') || event.type === 'session.tool.progress')
    )
      return item;
    let contentToKeep = message.content;
    let contentReplacement: NativeSnapshotMessage['message']['content'];
    // The one part a content-only frame replaces or adds.
    let touched = -1;
    let next: Record<string, unknown> = { ...message };
    if (event.type === 'session.step.started') {
      const { data } = event;
      next = {
        ...next,
        agent: data.agent,
        model: data.model,
        retry: undefined,
        error: undefined,
        finish: undefined,
        rawFinish: undefined,
        native: undefined,
        time: {
          ...message.time,
          created: data.started,
          streamed: undefined,
          completed: undefined,
        },
        ...(data.snapshot
          ? {
              snapshot: {
                ...optionalRecordSchema.parse(message['snapshot']),
                start: data.snapshot,
              },
            }
          : {}),
      };
    } else if (event.type === 'session.step.streamed') {
      next['time'] = { ...message.time, streamed: created };
    } else if (event.type === 'session.step.ended' || event.type === 'session.step.failed') {
      const { data } = event;
      next = {
        ...next,
        time: { ...message.time, completed: created },
        finish: data.finish ?? 'error',
        rawFinish: data.rawFinish,
        native: data.native,
        ...(event.type === 'session.step.failed'
          ? { error: event.data.error, retry: undefined }
          : {}),
        ...(data.cost !== undefined && data.tokens !== undefined
          ? { cost: data.cost, tokens: data.tokens }
          : {}),
        ...(data.snapshot || data.files
          ? {
              snapshot: {
                ...optionalRecordSchema.parse(message['snapshot']),
                end: data.snapshot,
                files: data.files,
              },
            }
          : {}),
      };
    } else if (event.type === 'session.retry.scheduled') {
      const { data } = event;
      next['retry'] = { attempt: data.attempt, at: data.at, error: data.error };
    } else if (event.type === 'session.message.content.updated') {
      const { data } = event;
      if (data.content.length > NATIVE_MESSAGE_MAX_PARTS) return item;
      invalidateContentPartIndex(message.content);
      const content = persistentFromParts(boundContentParts(data.content));
      next['content'] = content;
      contentToKeep = content;
    } else {
      const sourceContent = message.content ?? EMPTY_CONTENT_PARTS;
      const contentIndex = contentIndexForUpdate(sourceContent);
      const kind = event.type.startsWith('session.reasoning.') ? 'reasoning' : 'text';
      let replacedIndex = -1;
      let replacedPart: StoredContentPart | undefined;
      let appendedPart: StoredContentPart | undefined;
      const setContentPart = (index: number, part: StoredContentPart) => {
        touched = index;
        if (index >= sourceContent.length) appendedPart = part;
        else {
          replacedIndex = index;
          replacedPart = part;
        }
      };
      if (
        event.type === 'session.text.started' ||
        event.type === 'session.text.delta' ||
        event.type === 'session.text.ended' ||
        event.type === 'session.reasoning.started' ||
        event.type === 'session.reasoning.delta' ||
        event.type === 'session.reasoning.ended'
      ) {
        const ordinal = event.data.ordinal;
        const located = findPartOrdinal(sourceContent, kind, ordinal, contentIndex);
        rememberContentIndex(sourceContent, contentIndex);
        let partIndex = located.found;
        let previous: StoredContentPart;
        if (partIndex === undefined) {
          if (sourceContent.length >= NATIVE_MESSAGE_MAX_PARTS) return item;
          // A replay may start with an ephemeral delta at the durable snapshot frontier.
          // Missing preceding parts stay incomplete until native snapshot recovery succeeds.
          if (ordinal !== located.seen) return withIncomplete(item);
          partIndex = sourceContent.length;
          const basePart: StoredContentPart = {
            type: kind,
            text: '',
            ...(kind === 'reasoning'
              ? {
                  time: { created: typeof created === 'number' ? created : message.time.created },
                }
              : {}),
          };
          const frontierNative =
            event.type === 'session.reasoning.ended' || event.type === 'session.text.ended'
              ? undefined
              : readEventField(event.data, 'native');
          if (frontierNative === undefined) {
            previous = basePart;
          } else {
            const delta = readEventField(event.data, 'delta');
            const reserved =
              typeof delta === 'string' ? Math.min(delta.length, NATIVE_PART_TEXT_MAX_LENGTH) : 0;
            const budget = Math.max(
              0,
              allowedPartLength(message, 0) -
                valueLength({ ...basePart, native: undefined }) -
                reserved
            );
            const bounded =
              typeof frontierNative === 'object' &&
              frontierNative !== null &&
              !Array.isArray(frontierNative)
                ? boundRecord(frontierNative as Record<string, unknown>, budget)
                : boundJson(frontierNative, budget);
            previous = { ...basePart, native: bounded.value };
          }
        } else {
          const existing = sourceContent[partIndex];
          if (!existing) return item;
          previous = existing;
        }
        let updatedPart: StoredContentPart;
        if (event.type === 'session.text.delta' || event.type === 'session.reasoning.delta') {
          // The stored part was validated when it entered the projection; a delta only appends
          // to its text, so re-validating the accumulated part would cost what it grew to.
          updatedPart = {
            ...previous,
            text: appendPartText(message, previous.text ?? '', event.data.delta),
          };
        } else if (
          event.type === 'session.text.started' ||
          event.type === 'session.reasoning.started'
        ) {
          updatedPart = contentPartSchema.parse({
            ...previous,
            text: '',
          });
        } else {
          const ended = event.data;
          const reasoningTime =
            kind === 'reasoning'
              ? {
                  ...previous.time,
                  created: previous.time?.created ?? created,
                  completed: created,
                }
              : undefined;
          const text = replacePartText(message, previous.text ?? '', ended.text);
          let native: Record<string, unknown> | undefined;
          if (ended.native !== undefined) {
            const allowed = allowedPartLength(message, valueLength(previous));
            const budget = Math.max(
              0,
              allowed -
                valueLength({
                  ...previous,
                  text,
                  native: undefined,
                  ...(reasoningTime === undefined ? {} : { time: reasoningTime }),
                })
            );
            native = boundRecord(ended.native, budget).value;
          }
          updatedPart = contentPartSchema.parse({
            ...previous,
            text,
            ...(native === undefined ? {} : { native }),
            ...(reasoningTime === undefined ? {} : { time: reasoningTime }),
          });
        }
        setContentPart(partIndex, updatedPart);
      } else if (
        event.type === 'session.tool.input.started' ||
        event.type === 'session.tool.input.delta' ||
        event.type === 'session.tool.input.ended' ||
        event.type === 'session.tool.called' ||
        event.type === 'session.tool.progress' ||
        event.type === 'session.tool.success' ||
        event.type === 'session.tool.failed'
      ) {
        if (event.type === 'session.tool.input.started') {
          if (sourceContent.length >= NATIVE_MESSAGE_MAX_PARTS) return item;
          const started = event.data;
          setContentPart(sourceContent.length, {
            type: 'tool',
            id: started.id,
            name: started.name,
            time: { created: requireCreated(created) },
            state: { status: 'streaming', input: '' },
          });
        } else {
          const partIndex = findToolPart(sourceContent, event.data.id, contentIndex);
          rememberContentIndex(sourceContent, contentIndex);
          // A tool whose start was dropped at the part limit has no part to update.
          if (sourceContent.length >= NATIVE_MESSAGE_MAX_PARTS && partIndex === -1) return item;
          const previous = partIndex >= 0 ? sourceContent[partIndex] : undefined;
          if (!previous?.state) return withIncomplete(item);
          touched = partIndex;
          const part = { ...previous };
          const state = previous.state;
          if (event.type === 'session.tool.input.delta' && state.status === 'streaming')
            part.state = {
              ...state,
              input: appendPartText(message, z.string().parse(state.input), event.data.delta),
            };
          else if (event.type === 'session.tool.input.ended' && state.status === 'streaming')
            part.state = {
              ...state,
              input: replacePartText(message, z.string().parse(state.input), event.data.text),
            };
          else if (event.type === 'session.tool.called') {
            const toolData = event.data;
            const previousLength = valueLength(previous);
            const allowed = allowedPartLength(message, previousLength);
            const time = {
              ...part.time,
              created: part.time?.created ?? requireCreated(created),
              ran: requireCreated(created),
            };
            const base = {
              ...previous,
              native: undefined,
              executed: toolData.executed,
              time,
              state: { status: 'running', input: {}, metadata: {} },
            };
            let budget = Math.max(0, allowed - valueLength(base));
            const input = boundRecord(toolData.input, budget);
            budget -= input.length;
            const native =
              toolData.native === undefined
                ? undefined
                : boundRecord(toolData.native, Math.max(0, budget));
            part['executed'] = toolData.executed;
            part['native'] = native?.value;
            part.time = time;
            part.state = { status: 'running', input: input.value, metadata: {} };
          } else if (event.type === 'session.tool.progress' && state.status === 'running') {
            const allowed = allowedPartLength(message, valueLength(previous));
            const base = { ...previous, state: { ...state, metadata: {} } };
            const budget = Math.max(0, allowed - valueLength(base));
            part.state = { ...state, metadata: boundRecord(event.data.metadata, budget).value };
          } else if (
            (event.type === 'session.tool.success' && state.status === 'running') ||
            (event.type === 'session.tool.failed' &&
              (state.status === 'streaming' || state.status === 'running'))
          ) {
            const allowed = allowedPartLength(message, valueLength(previous));
            const status = event.type === 'session.tool.success' ? 'completed' : 'error';
            const input = typeof state.input === 'string' ? {} : state.input;
            const time = {
              ...part.time,
              created: part.time?.created ?? requireCreated(created),
              completed: requireCreated(created),
            };
            const executed = event.data.executed === true || part['executed'] === true;
            const base = {
              ...previous,
              executed,
              native: undefined,
              time,
              state: { status, input, content: undefined, metadata: undefined, error: undefined },
            };
            let budget = Math.max(0, allowed - valueLength(base));
            let error: unknown;
            if (event.type === 'session.tool.failed') {
              const bounded = boundRecord(event.data.error, budget);
              const parsed = errorSchema.safeParse(bounded.value);
              if (parsed.success) {
                error = parsed.data;
                budget -= bounded.length;
              }
            }
            let metadata: Record<string, unknown> | undefined;
            if (event.data.metadata !== undefined) {
              const bounded = boundRecord(event.data.metadata, budget);
              metadata = bounded.value;
              budget -= bounded.length;
            }
            let content: ToolContent[] | undefined;
            if (event.data.content !== undefined) {
              const bounded = boundToolContent(event.data.content, budget);
              content = bounded.value;
              budget -= bounded.length;
            }
            const rawNative =
              event.data.native === undefined
                ? previous['native']
                : { ...optionalRecordSchema.parse(part['native']), ...event.data.native };
            part['executed'] = executed;
            part.time = time;
            if (rawNative !== undefined) {
              const bounded =
                typeof rawNative === 'object' && rawNative !== null && !Array.isArray(rawNative)
                  ? boundRecord(rawNative as Record<string, unknown>, budget)
                  : boundJson(rawNative, budget);
              part['native'] = bounded.value;
              budget -= bounded.length;
            }
            // Terminal events are self-contained: do not retain ephemeral progress metadata.
            part.state = toolStateSchema.parse({
              status,
              input,
              ...(metadata === undefined ? {} : { metadata }),
              ...(content === undefined ? {} : { content }),
              ...(error === undefined ? {} : { error }),
            });
          }
          setContentPart(partIndex, part);
        }
      } else return item;
      if (appendedPart !== undefined) {
        const content = appendContentPart(message.content, appendedPart, contentIndex);
        next['content'] = content;
        contentToKeep = content;
        contentReplacement = content;
      } else if (replacedPart !== undefined) {
        const content = replaceContentPart(
          sourceContent,
          replacedIndex,
          replacedPart,
          contentIndex
        );
        next['content'] = content;
        contentToKeep = content;
        contentReplacement = content;
      } else return item;
    }
    const validated =
      contentReplacement !== undefined
        ? // Content-only frames mutate one part of an already validated message. Untouched
          // parts and top-level fields were validated when they entered the projection.
          { ...message, content: contentReplacement }
        : validateMessageWithoutContent(next, contentToKeep);
    if (contentReplacement !== undefined) {
      const growth =
        valueLength(contentReplacement[touched]) - valueLength(message.content?.[touched]);
      liveLengths.set(validated, Math.max(0, (liveLengths.get(message) ?? 0) + growth));
    } else if (event.type === 'session.message.content.updated') {
      liveLengths.set(validated, valueLength(validated));
    } else carryLiveLength(message, validated);
    const updated: NativeSnapshotMessage = {
      ...item,
      message: validated,
    };
    if (event.type === 'session.message.content.updated') delete updated.partOrdinals;
    entryLengths.set(updated, liveLengths.get(validated) ?? 0);
    return updated;
  };
  const cacheableTranscript = mutable || persistentHandle(messages) !== undefined;
  let transcriptIndex = transcriptIndexFor(messages, cacheableTranscript);
  let targetIndex = -1;
  if (transcriptIndex) {
    const cached = transcriptIndex.assistants.get(messageID);
    if (cached !== undefined && cached >= 0 && cached < messages.length) {
      const item = messages[cached];
      if (item && item.message.id === messageID && item.message.type === 'assistant')
        targetIndex = cached;
      else transcriptIndex.assistants.delete(messageID);
    }
  }
  if (targetIndex === -1) {
    for (let index = messages.length - 1; index >= 0; index--) {
      const item = messages[index];
      if (!item || item.message.id !== messageID || item.message.type !== 'assistant') continue;
      targetIndex = index;
      if (!transcriptIndex) transcriptIndex = createTranscriptIndex(messages.length);
      transcriptIndex.assistants.set(messageID, targetIndex);
      break;
    }
  }
  if (targetIndex === -1) return { messages, changed: [] };
  const item = messages[targetIndex];
  if (!item) return { messages, changed: [] };
  const updated = update(item);
  if (updated === item) return { messages, changed: [] };
  const oldLength = liveLengths.get(item.message) ?? 0;
  const newLength = liveLengths.get(updated.message) ?? 0;
  const baseTotal = transcriptLength(messages);
  const total = Math.max(0, baseTotal - (entryLengths.get(item) ?? oldLength) + newLength);
  const targetTranscriptIndex = transcriptIndex ?? createTranscriptIndex(messages.length);
  if (mutable) {
    setOwnedElement(messages, targetIndex, updated);
    transcriptLengths.set(messages, total);
    if (newLength <= oldLength) {
      writeVersionIndex(transcriptIndexes, messages, targetTranscriptIndex);
      return { messages, changed: [updated] };
    }
    const fitted = fitTranscript(messages, total);
    if (fitted.messages === messages) {
      writeVersionIndex(transcriptIndexes, messages, targetTranscriptIndex);
      return { messages, changed: [updated] };
    }
    messages.splice(0, messages.length - fitted.messages.length);
    transcriptLengths.set(messages, fitted.total);
    invalidateTranscriptIndex(messages);
    return { messages, changed: undefined };
  }
  const replaced = immutableReplace(messages, targetIndex, updated);
  transcriptLengths.set(replaced, total);
  if (newLength <= oldLength) {
    writeVersionIndex(transcriptIndexes, replaced, targetTranscriptIndex);
    return { messages: replaced, changed: [updated] };
  }
  const fitted = fitTranscript(replaced, total);
  if (fitted.messages === replaced) {
    writeVersionIndex(transcriptIndexes, replaced, targetTranscriptIndex);
    return { messages: replaced, changed: [updated] };
  }
  invalidateTranscriptIndex(replaced);
  return { messages: fitted.messages, changed: undefined };
}

/** Native public events use the runtime's message-updater semantics, not Cloud cursors. */
export function applyNativeEvent(
  messages: NativeSnapshotMessage[],
  frame: NativeEvent,
  session?: NativeSnapshotSession
): NativeSnapshotMessage[] {
  return projectNativeEvent(messages, frame, session).messages;
}

/** Session identity remains the portable snapshot identity, never a runtime root grant. */
export function applyNativeSessionEvent(
  session: NativeSnapshotSession | undefined,
  frame: NativeEvent
): NativeSnapshotSession | undefined {
  switch (frame.type) {
    case 'session.agent.selected': {
      const { data } = readNativeEvent(frame, 'session.agent.selected');
      if (!session) return session;
      return nativeSnapshotSessionSchema.parse({
        ...session,
        agent: data.agent,
      });
    }
    case 'session.model.selected': {
      const { data } = readNativeEvent(frame, 'session.model.selected');
      if (!session) return session;
      return nativeSnapshotSessionSchema.parse({ ...session, model: data.model });
    }
    case 'session.renamed': {
      const { data } = readNativeEvent(frame, 'session.renamed');
      if (!session) return session;
      return nativeSnapshotSessionSchema.parse({
        ...session,
        title: data.title,
      });
    }
    case 'session.metadata.updated': {
      const { data } = readNativeEvent(frame, 'session.metadata.updated');
      if (!session) return session;
      return nativeSnapshotSessionSchema.parse({
        ...session,
        metadata: z.record(z.string(), z.json()).parse(data['metadata']),
      });
    }
    default:
      return session;
  }
}
