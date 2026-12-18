import { z } from 'zod';
import {
  kilo2ConversationEventSchema,
  kilo2ConversationMessageSchema,
  kilo2PartId,
} from '@kilocode/session-ingest-contracts';
import { normalize, type NormalizedEvent } from './normalizer';
import { pruneExpiredEntries, setBounded } from './bounded-map';
import { deepEqual } from './deep-equal';
import type { CloudAgentEvent } from './cloud-conversation-schemas';
import {
  projectKilo2Message,
  readKilo2ContentLayout,
  isCompactionSummaryPart,
  kilo2ContentLayoutKey,
  kilo2PartPosition,
  type Kilo2ContentLayout,
} from './kilo2-source-messages';
import type { SessionSnapshot } from './types';

const MAX_TRACKED_MESSAGES = 2048;
const DEFAULT_EMITTED_TTL_MS = 5 * 60 * 1000;

type EmittedMessage = {
  info: SessionSnapshot['messages'][number]['info'];
  parts: Map<string, SessionSnapshot['messages'][number]['parts'][number]>;
  updatedAt: number;
};

export type ConversationSourceReaderOptions = {
  /** Injectable clock for deterministic TTL tests. */
  now?: () => number;
  /** How long an emitted message snapshot stays valid. */
  ttlMs?: number;
};

const conversationEnvelopeSchema = z.object({ type: z.string(), properties: z.unknown() });

const conversationTextEventDataSchema = z.object({
  assistantMessageID: z.string(),
  ordinal: z.number().int().nonnegative(),
  delta: z.string().optional(),
  text: z.string().optional(),
});

export type ConversationSource = { version: 'v1' } | { version: 'v2' };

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

export function createConversationSourceReader(options: ConversationSourceReaderOptions = {}) {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_EMITTED_TTL_MS;
  const completed = new Set<string>();
  // Native content order is array position; a text event names its part by ordinal.
  const layouts = new Map<string, Kilo2ContentLayout>();
  const reasoningStarts = new Map<string, Map<string, number>>();
  // Last emitted info and parts per message so an update that only appends or
  // changes one part does not re-emit the whole message. Entries are re-inserted
  // with their refresh time, so pruning from the oldest end keeps the cache
  // bounded without retaining payloads past the TTL.
  const emitted = new Map<string, EmittedMessage>();
  function readEmitted(messageId: string, nowMs: number): EmittedMessage | undefined {
    const entry = emitted.get(messageId);
    if (!entry) return undefined;
    if (nowMs - entry.updatedAt > ttlMs) {
      emitted.delete(messageId);
      return undefined;
    }
    return entry;
  }
  function invalidateEmittedPart(messageId: string, partId: string, nowMs: number): void {
    const entry = readEmitted(messageId, nowMs);
    if (entry) entry.parts.delete(partId);
  }
  function invalidateEmitted(events: NormalizedEvent[], nowMs: number): void {
    for (const event of events) {
      if (event.type === 'message.removed') {
        emitted.delete(event.messageId);
      } else if (event.type === 'message.part.removed') {
        invalidateEmittedPart(event.messageId, event.partId, nowMs);
      }
    }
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
  function positionOf(messageId: string, kind: string, ordinal: number): number {
    const layout = layouts.get(messageId) ?? {
      positions: new Map<string, number>(),
      next: 0,
    };
    let position = layout.positions.get(kilo2ContentLayoutKey(kind, ordinal));
    if (position === undefined) {
      // A started item is appended, as the native message appends it.
      position = layout.next++;
      layout.positions.set(kilo2ContentLayoutKey(kind, ordinal), position);
    }
    setBounded(layouts, messageId, layout, MAX_TRACKED_MESSAGES);
    return position;
  }
  function readV2(type: string, properties: unknown, nowMs: number): NormalizedEvent[] {
    if (type === 'conversation.message.updated') {
      const parsed = kilo2ConversationMessageSchema.safeParse(properties);
      if (!parsed.success) return [];
      const { source, message, parentID } = parsed.data;
      if (message.time.completed !== undefined) {
        completed.add(message.id);
        if (completed.size > MAX_TRACKED_MESSAGES) {
          const oldest = completed.values().next().value;
          if (oldest) completed.delete(oldest);
        }
      }
      setBounded(layouts, message.id, readKilo2ContentLayout(message), MAX_TRACKED_MESSAGES);
      // A live event must never throw into the socket handler: omit only the message
      // that cannot display and keep the rest of the event batch.
      const display = projectKilo2Message(source.session, message, parentID);
      if (!display) return [];
      observeReasoning(message.id, display.parts);
      const previous = readEmitted(message.id, nowMs);
      const events: NormalizedEvent[] = [];
      if (!previous || !deepEqual(previous.info, display.info)) {
        events.push({ type: 'message.updated', info: display.info });
      }
      const nextParts = new Map<string, SessionSnapshot['messages'][number]['parts'][number]>();
      for (const part of display.parts) {
        nextParts.set(part.id, part);
        const previousPart = previous?.parts.get(part.id);
        if (!previousPart || !deepEqual(previousPart, part)) {
          events.push({ type: 'message.part.updated', part });
        }
      }
      setBounded(
        emitted,
        message.id,
        { info: display.info, parts: nextParts, updatedAt: nowMs },
        MAX_TRACKED_MESSAGES
      );
      return events;
    }
    if (type !== 'conversation.event') return [];
    const parsed = kilo2ConversationEventSchema.safeParse(properties);
    if (!parsed.success) return [];
    const event = parsed.data.event;
    if (event.type === 'rpc.kilocode.board.changed') return [{ type: 'agent-board.invalidated' }];
    const kind = event.type.startsWith('session.text.')
      ? 'text'
      : event.type.startsWith('session.reasoning.')
        ? 'reasoning'
        : undefined;
    if (!kind) return [];
    const data = conversationTextEventDataSchema.safeParse(event.data);
    if (!data.success || completed.has(data.data.assistantMessageID)) return [];
    const id = kilo2PartId(
      data.data.assistantMessageID,
      positionOf(data.data.assistantMessageID, kind, data.data.ordinal)
    );
    invalidateEmittedPart(data.data.assistantMessageID, id, nowMs);
    if (event.type.endsWith('.delta'))
      return [
        {
          type: 'message.part.delta',
          sessionId: parsed.data.sessionID,
          messageId: data.data.assistantMessageID,
          partId: id,
          field: 'text',
          delta: data.data.delta ?? '',
        },
      ];
    let reasoningTime: { start: number; end?: number } | undefined;
    if (kind === 'reasoning') {
      const starts = reasoningStarts.get(data.data.assistantMessageID) ?? new Map<string, number>();
      const start = starts.get(id) ?? event.created ?? 0;
      starts.set(id, start);
      setBounded(reasoningStarts, data.data.assistantMessageID, starts, MAX_TRACKED_MESSAGES);
      reasoningTime = {
        start,
        ...(event.type.endsWith('.ended') ? { end: event.created ?? start } : {}),
      };
    }
    return [
      {
        type: 'message.part.updated',
        part: {
          id,
          sessionID: parsed.data.sessionID,
          messageID: data.data.assistantMessageID,
          text: data.data.text ?? '',
          ...(reasoningTime
            ? ({ type: 'reasoning', time: reasoningTime } as const)
            : ({ type: 'text' } as const)),
        },
      },
    ];
  }
  return {
    observeProjected(messages: SessionSnapshot['messages']): void {
      if (emitted.size) pruneExpiredEntries(emitted, now(), ttlMs);
      for (const message of messages) {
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
      const nowMs = now();
      if (emitted.size) pruneExpiredEntries(emitted, nowMs, ttlMs);
      if (raw.streamEventType === 'kilocode') {
        const envelope = conversationEnvelopeSchema.safeParse(raw.data);
        if (envelope.success && envelope.data.type.startsWith('conversation.'))
          return {
            source: { version: 'v2' },
            events: readV2(envelope.data.type, envelope.data.properties, nowMs),
          };
      }
      const event = normalize(raw);
      const events = event ? [event] : [];
      invalidateEmitted(events, nowMs);
      return { source: { version: 'v1' }, events };
    },
    reset(): void {
      emitted.clear();
      completed.clear();
      layouts.clear();
      reasoningStarts.clear();
    },
  };
}
