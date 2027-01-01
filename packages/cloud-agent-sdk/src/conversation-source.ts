import {
  kilo2ConversationEventSchema,
  kilo2ConversationMessageSchema,
  kilo2PartId,
  type Kilo2Message,
  type Kilo2Session,
} from '@kilocode/session-ingest-contracts';
import { normalize, type NormalizedEvent } from './normalizer';
import { setBounded, setBoundedExpiring } from './bounded-map';
import type { CloudAgentEvent } from './cloud-conversation-schemas';
import { kilocodePayloadSchema } from './schemas';
import {
  isNativeTextReasoningEventType,
  nativeTextReasoningEventDataSchemas,
  type NativeTextReasoningEventType,
} from './native-conversation-reducer';
import {
  hasUnresolvedKilo2Assets,
  kilo2Projection,
  projectKilo2MessageHeader,
  readKilo2ContentLayout,
  isCompactionSummaryPart,
  kilo2ContentLayoutKey,
  kilo2PartPosition,
  type Kilo2ContentItem,
  type Kilo2ContentLayout,
} from './kilo2-source-messages';
import { NATIVE_MESSAGE_MAX_PARTS } from './limits';
import type { SessionSnapshot } from './types';
import { structurallyEqual } from './storage/helpers';

const MAX_TRACKED_MESSAGES = 2048;
const EMISSION_CACHE_TTL_MS = 60_000;

type ProjectedMessage = SessionSnapshot['messages'][number];
type CachedContentItem = {
  fingerprint: string;
  parts: ProjectedMessage['parts'];
};
type ContentProjectionContext = {
  sessionID: string;
  messageID: string;
  messageType: string;
  created: number;
};
type CachedProjection = {
  context: ContentProjectionContext;
  headerParts: ProjectedMessage['parts'];
  offset: 0 | 1;
  type: string;
  items: CachedContentItem[];
};

// Four parallel 32-bit FNV-1a lanes over a canonical serialization of the item.
// Only the digest is cached: retaining the native item would keep full tool
// output, inline attachment bytes and provider replay fields alive in the
// emission cache. Key order is normalized like `structurallyEqual` so an
// otherwise identical item still reuses its projection.
const FINGERPRINT_SEEDS = [0x811c9dc5, 0x9e3779b9, 0x7f4a7c15, 0x165667b1] as const;
const FINGERPRINT_PRIMES = [0x01000193, 0x0100019d, 0x010001a3, 0x010001ad] as const;

function fingerprintContentItem(item: Kilo2ContentItem): string {
  let h0 = FINGERPRINT_SEEDS[0];
  let h1 = FINGERPRINT_SEEDS[1];
  let h2 = FINGERPRINT_SEEDS[2];
  let h3 = FINGERPRINT_SEEDS[3];
  const update = (text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      h0 = Math.imul(h0 ^ code, FINGERPRINT_PRIMES[0]) >>> 0;
      h1 = Math.imul(h1 ^ code, FINGERPRINT_PRIMES[1]) >>> 0;
      h2 = Math.imul(h2 ^ code, FINGERPRINT_PRIMES[2]) >>> 0;
      h3 = Math.imul(h3 ^ code, FINGERPRINT_PRIMES[3]) >>> 0;
    }
  };
  const write = (value: unknown): void => {
    if (value === null) {
      update('n;');
      return;
    }
    if (typeof value === 'string') {
      update(`s${value.length}:`);
      update(value);
      update(';');
      return;
    }
    if (typeof value === 'number') {
      const token = Number.isNaN(value) ? 'd:NaN;' : Object.is(value, -0) ? 'd:-0;' : `d:${value};`;
      update(token);
      return;
    }
    if (typeof value === 'boolean') {
      update(value ? 't;' : 'f;');
      return;
    }
    if (typeof value === 'undefined') {
      update('u;');
      return;
    }
    if (typeof value === 'bigint') {
      update(`b:${value};`);
      return;
    }
    if (Array.isArray(value)) {
      update(`a${value.length}[`);
      for (const entry of value) write(entry);
      update(']');
      return;
    }
    if (value instanceof Date) {
      update(`D${value.getTime()};`);
      return;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    update(`o${keys.length}{`);
    for (const key of keys) {
      update(`k${key.length}:`);
      update(key);
      write(record[key]);
    }
    update('}');
  };
  write(item);
  const finalize = (hash: number): string => {
    hash ^= hash >>> 16;
    hash = Math.imul(hash, 0x85ebca6b);
    hash ^= hash >>> 13;
    hash = Math.imul(hash, 0xc2b2ae35);
    hash ^= hash >>> 16;
    return (hash >>> 0).toString(16).padStart(8, '0');
  };
  return `${finalize(h0)}${finalize(h1)}${finalize(h2)}${finalize(h3)}`;
}

function sameProjectionContext(
  cached: ContentProjectionContext,
  current: ContentProjectionContext
): boolean {
  return (
    cached.sessionID === current.sessionID &&
    cached.messageID === current.messageID &&
    cached.messageType === current.messageType &&
    cached.created === current.created
  );
}
type EmittedMessage = {
  info: ProjectedMessage['info'];
  parts: Map<string, ProjectedMessage['parts'][number]>;
  expiresAt: number;
  projection?: CachedProjection;
};

export type ConversationSource = { version: 'v1' } | { version: 'v2' };

function textEventStringField(data: object, key: 'delta' | 'text'): string | undefined {
  const value = (data as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

// Older live feeds terminate text and reasoning items with `.done`; it carries the
// same payload as `.ended` and must keep producing the final part update.
const nativeTextReasoningEventAliases = new Map<string, NativeTextReasoningEventType>([
  ['session.text.done', 'session.text.ended'],
  ['session.reasoning.done', 'session.reasoning.ended'],
]);

function resolveNativeTextReasoningEventType(
  type: string
): NativeTextReasoningEventType | undefined {
  if (isNativeTextReasoningEventType(type)) return type;
  return nativeTextReasoningEventAliases.get(type);
}

function layoutFromProjected(
  message: SessionSnapshot['messages'][number]
): Kilo2ContentLayout | undefined {
  const parts = message.parts.filter(part => !isCompactionSummaryPart(part));
  const located = parts.map(part => kilo2PartPosition(message.info.id, part.id));
  if (located.some(position => position === undefined)) return undefined;
  const summary = message.info.role === 'assistant' && message.info.summary === true;
  const ordinals = new Map<string, number>();
  const positions = new Map<string, number>();
  let next = 0;
  for (const [index, part] of parts.entries()) {
    const position = located[index];
    if (position === undefined) return undefined;
    next = Math.max(next, position + 1);
    if (summary && position === 0 && part.type === 'text') continue;
    if (part.type !== 'text' && part.type !== 'reasoning') continue;
    const ordinal = ordinals.get(part.type) ?? 0;
    ordinals.set(part.type, ordinal + 1);
    positions.set(kilo2ContentLayoutKey(part.type, ordinal), position);
  }
  return { positions, next };
}

export function createConversationSourceReader() {
  const completed = new Set<string>();
  // Native content order is array position; a text event names its part by ordinal.
  const layouts = new Map<string, Kilo2ContentLayout>();
  const reasoningStarts = new Map<string, Map<string, number>>();
  // Last projected message info and parts emitted per message, so a live
  // update re-emits only what changed. Bounded and TTL-expiring to match the
  // other reader caches; a miss or expiry falls back to full emission.
  const emittedMessages = new Map<string, EmittedMessage>();
  function projectLiveMessage(
    session: Kilo2Session,
    message: Kilo2Message,
    parentID: string | undefined,
    cached: EmittedMessage | undefined
  ): { display: ProjectedMessage; projection: CachedProjection | undefined } | undefined {
    if (hasUnresolvedKilo2Assets(message)) return undefined;
    try {
      const header = projectKilo2MessageHeader(session, message, parentID ?? '');
      if (!header) return undefined;
      if (!header.incremental) {
        return { display: { info: header.info, parts: header.parts }, projection: undefined };
      }
      const content = header.message.content ?? [];
      const reusable = cached?.projection;
      if (content.length > NATIVE_MESSAGE_MAX_PARTS) {
        const parts: ProjectedMessage['parts'] = [...header.parts];
        for (const [index, item] of content.entries()) {
          const itemParts = kilo2Projection.projectContentItem(
            session,
            header.message,
            index,
            item
          );
          for (const part of itemParts) parts.push(part);
        }
        return { display: { info: header.info, parts }, projection: undefined };
      }
      const context: ContentProjectionContext = {
        sessionID: session.id,
        messageID: header.message.id,
        messageType: header.message.type,
        created: header.message.time.created,
      };
      const reusableProjection =
        reusable !== undefined &&
        reusable.offset === header.offset &&
        reusable.type === header.type &&
        sameProjectionContext(reusable.context, context) &&
        structurallyEqual(reusable.headerParts, header.parts)
          ? reusable
          : undefined;
      const headerParts = reusableProjection?.headerParts ?? header.parts;
      const parts: ProjectedMessage['parts'] = [...headerParts];
      const items: CachedContentItem[] = [];
      for (const [index, item] of content.entries()) {
        const previous = reusableProjection?.items[index];
        const fingerprint = fingerprintContentItem(item);
        if (previous !== undefined && previous.fingerprint === fingerprint) {
          items.push(previous);
          for (const part of previous.parts) parts.push(part);
          continue;
        }
        const itemParts = kilo2Projection.projectContentItem(session, header.message, index, item);
        const entry = { fingerprint, parts: itemParts };
        items.push(entry);
        for (const part of itemParts) parts.push(part);
      }
      return {
        display: { info: header.info, parts },
        projection: {
          context,
          headerParts,
          offset: header.offset,
          type: header.type,
          items,
        },
      };
    } catch (error) {
      console.error(`[ConversationSource] Native message ${message.id} projection failed:`, error);
      return undefined;
    }
  }
  function markCompleted(messageId: string): void {
    completed.add(messageId);
    if (completed.size > MAX_TRACKED_MESSAGES) {
      const oldest = completed.values().next().value;
      if (oldest) completed.delete(oldest);
    }
  }
  function invalidateEmittedPart(messageId: string, partId: string): void {
    emittedMessages.get(messageId)?.parts.delete(partId);
  }
  function observeReasoning(
    messageId: string,
    parts: SessionSnapshot['messages'][number]['parts']
  ) {
    const starts = reasoningStarts.get(messageId) ?? new Map<string, number>();
    for (const part of parts)
      if (part.type === 'reasoning' && !starts.has(part.id)) starts.set(part.id, part.time.start);
    if (starts.size) setBounded(reasoningStarts, messageId, starts, MAX_TRACKED_MESSAGES);
  }
  /** The content position of one item, or `undefined` once the message holds too many. */
  function positionOf(messageId: string, kind: string, ordinal: number): number | undefined {
    const layout = layouts.get(messageId) ?? {
      positions: new Map<string, number>(),
      next: 0,
    };
    let position = layout.positions.get(kilo2ContentLayoutKey(kind, ordinal));
    if (position === undefined) {
      if (layout.positions.size >= NATIVE_MESSAGE_MAX_PARTS) return undefined;
      // A started item is appended, as the native message appends it.
      position = layout.next++;
      layout.positions.set(kilo2ContentLayoutKey(kind, ordinal), position);
    }
    setBounded(layouts, messageId, layout, MAX_TRACKED_MESSAGES);
    return position;
  }
  function readV2(type: string, properties: unknown): NormalizedEvent[] {
    if (type === 'conversation.message.updated') {
      const parsed = kilo2ConversationMessageSchema.safeParse(properties);
      if (!parsed.success) return [];
      const { source, message, parentID } = parsed.data;
      if (message.time.completed !== undefined) markCompleted(message.id);
      setBounded(layouts, message.id, readKilo2ContentLayout(message), MAX_TRACKED_MESSAGES);
      const now = Date.now();
      const previous = emittedMessages.get(message.id);
      const cached = previous !== undefined && now < previous.expiresAt ? previous : undefined;
      // A live event must never throw into the socket handler: omit only the message
      // that cannot display and keep the rest of the event batch.
      const projected = projectLiveMessage(source.session, message, parentID, cached);
      if (!projected) return [];
      const display = projected.display;
      observeReasoning(message.id, display.parts);
      const events: NormalizedEvent[] = [];
      if (!cached || !structurallyEqual(cached.info, display.info)) {
        events.push({ type: 'message.updated', info: display.info });
      }
      const emittedParts = new Map<string, ProjectedMessage['parts'][number]>();
      for (const part of display.parts) {
        emittedParts.set(part.id, part);
        const priorPart = cached?.parts.get(part.id);
        if (!priorPart || !structurallyEqual(priorPart, part)) {
          events.push({ type: 'message.part.updated', part });
        }
      }
      setBoundedExpiring(
        emittedMessages,
        message.id,
        {
          info: display.info,
          parts: emittedParts,
          expiresAt: now + EMISSION_CACHE_TTL_MS,
          ...(projected.projection === undefined ? {} : { projection: projected.projection }),
        },
        MAX_TRACKED_MESSAGES,
        now
      );
      return events;
    }
    if (type !== 'conversation.event') return [];
    const parsed = kilo2ConversationEventSchema.safeParse(properties);
    if (!parsed.success) return [];
    const event = parsed.data.event;
    if (event.type === 'rpc.kilocode.board.changed') return [{ type: 'agent-board.invalidated' }];
    const eventType = resolveNativeTextReasoningEventType(event.type);
    if (!eventType) return [];
    const kind = eventType.startsWith('session.reasoning.') ? 'reasoning' : 'text';
    const data = nativeTextReasoningEventDataSchemas[eventType].safeParse(event.data);
    if (!data.success) return [];
    if (eventType.endsWith('.delta') && completed.has(data.data.assistantMessageID)) return [];
    const position = positionOf(data.data.assistantMessageID, kind, data.data.ordinal);
    if (position === undefined) return [];
    const id = kilo2PartId(data.data.assistantMessageID, position);
    invalidateEmittedPart(data.data.assistantMessageID, id);
    if (eventType.endsWith('.delta'))
      return [
        {
          type: 'message.part.delta',
          sessionId: parsed.data.sessionID,
          messageId: data.data.assistantMessageID,
          partId: id,
          field: 'text',
          delta: textEventStringField(data.data, 'delta') ?? '',
        },
      ];
    let reasoningTime: { start: number; end?: number } | undefined;
    if (kind === 'reasoning') {
      const starts = reasoningStarts.get(data.data.assistantMessageID) ?? new Map<string, number>();
      const start = starts.get(id) ?? event.created ?? 0;
      if (starts.size < NATIVE_MESSAGE_MAX_PARTS || starts.has(id)) starts.set(id, start);
      setBounded(reasoningStarts, data.data.assistantMessageID, starts, MAX_TRACKED_MESSAGES);
      reasoningTime = {
        start,
        ...(eventType.endsWith('.ended') ? { end: event.created ?? start } : {}),
      };
    }
    return [
      {
        type: 'message.part.updated',
        part: {
          id,
          sessionID: parsed.data.sessionID,
          messageID: data.data.assistantMessageID,
          text: textEventStringField(data.data, 'text') ?? '',
          ...(reasoningTime
            ? ({ type: 'reasoning', time: reasoningTime } as const)
            : ({ type: 'text' } as const)),
        },
      },
    ];
  }
  return {
    observeProjected(messages: SessionSnapshot['messages']): void {
      for (const message of messages) {
        if (message.info.role === 'assistant' && message.info.time.completed !== undefined) {
          markCompleted(message.info.id);
        }
        observeReasoning(message.info.id, message.parts);
        const layout = layoutFromProjected(message);
        if (!layout) continue;
        // A page read while the message streams can be older than the live layout.
        const live = layouts.get(message.info.id);
        if (live) {
          for (const [item, position] of live.positions)
            if (!layout.positions.has(item)) layout.positions.set(item, position);
          layout.next = Math.max(layout.next, live.next);
        }
        setBounded(layouts, message.info.id, layout, MAX_TRACKED_MESSAGES);
      }
    },
    /** Select the native reader at the SDK boundary. Renderers receive display events. */
    read(raw: CloudAgentEvent): { source: ConversationSource; events: NormalizedEvent[] } {
      if (raw.streamEventType === 'kilocode') {
        const envelope = kilocodePayloadSchema.safeParse(raw.data);
        if (envelope.success && envelope.data.type.startsWith('conversation.'))
          return {
            source: { version: 'v2' },
            events: readV2(envelope.data.type, envelope.data.properties),
          };
      }
      const event = normalize(raw);
      return { source: { version: 'v1' }, events: event ? [event] : [] };
    },
  };
}
