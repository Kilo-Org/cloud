import { z } from 'zod';
import {
  kilo2ConversationEventSchema,
  kilo2ConversationMessageSchema,
  kilo2PartId,
} from '@kilocode/session-ingest-contracts';
import { normalize, type ChatEvent, type NormalizedEvent } from './normalizer';
import { setBounded } from './bounded-map';
import type { CloudAgentEvent } from './cloud-conversation-schemas';
import {
  projectKilo2Message,
  readKilo2ContentLayout,
  isCompactionSummaryPart,
  kilo2ContentLayoutKey,
  kilo2PartPosition,
  type Kilo2ContentLayout,
} from './kilo2-source-messages';
import { structuralEqual } from './storage/helpers';
import type { Part, SessionSnapshot } from './types';

const MAX_TRACKED_MESSAGES = 2048;
const EMITTED_STATE_TTL_MS = 5 * 60 * 1000;

type EmittedMessageState = {
  info: SessionSnapshot['messages'][number]['info'];
  parts: Map<string, Part>;
  touchedAt: number;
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

export function createConversationSourceReader(options?: { now?: () => number }) {
  const now = options?.now ?? Date.now;
  const completed = new Set<string>();
  // Last emitted projection per message, bounded and short-lived so a long
  // session cannot retain stale transcript state. Entries are refreshed on
  // access and invalidated explicitly when another path mutates a part.
  const emittedStates = new Map<string, EmittedMessageState>();
  // Native content order is array position; a text event names its part by ordinal.
  const layouts = new Map<string, Kilo2ContentLayout>();
  const reasoningStarts = new Map<string, Map<string, number>>();
  // `emittedStates` is kept in recency order: an access re-inserts the entry at
  // the tail, so expired entries are always at the front and a sweep on write
  // drops them without scanning live entries.
  function sweepExpiredEmittedStates(nowMs: number): void {
    for (const [messageId, state] of emittedStates) {
      if (nowMs - state.touchedAt < EMITTED_STATE_TTL_MS) break;
      emittedStates.delete(messageId);
    }
  }
  function storeEmittedState(messageId: string, state: EmittedMessageState): void {
    sweepExpiredEmittedStates(state.touchedAt);
    emittedStates.delete(messageId);
    emittedStates.set(messageId, state);
    while (emittedStates.size > MAX_TRACKED_MESSAGES) {
      const oldest = emittedStates.keys().next().value;
      if (oldest === undefined) break;
      emittedStates.delete(oldest);
    }
  }
  function getEmittedState(messageId: string): EmittedMessageState | undefined {
    const state = emittedStates.get(messageId);
    if (!state) return undefined;
    const nowMs = now();
    if (nowMs - state.touchedAt >= EMITTED_STATE_TTL_MS) {
      emittedStates.delete(messageId);
      return undefined;
    }
    state.touchedAt = nowMs;
    emittedStates.delete(messageId);
    emittedStates.set(messageId, state);
    return state;
  }
  function invalidateEmittedPart(messageId: string, partId: string): void {
    getEmittedState(messageId)?.parts.delete(partId);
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
  function readV2(type: string, properties: unknown): NormalizedEvent[] {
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
      const cached = getEmittedState(message.id);
      const nextParts = new Map<string, Part>();
      const events: NormalizedEvent[] = [];
      if (!cached || !structuralEqual(cached.info, display.info)) {
        events.push({ type: 'message.updated', info: display.info });
      }
      for (const part of display.parts) {
        nextParts.set(part.id, part);
        const previous = cached?.parts.get(part.id);
        if (!cached || previous === undefined || !structuralEqual(previous, part)) {
          events.push({ type: 'message.part.updated', part } satisfies ChatEvent);
        }
      }
      storeEmittedState(message.id, {
        info: display.info,
        parts: nextParts,
        touchedAt: now(),
      });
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
    // A live text/reasoning event mutates its part outside the projection
    // path, so a later message snapshot must re-emit it even if it matches an
    // earlier snapshot.
    invalidateEmittedPart(data.data.assistantMessageID, id);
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
      emittedStates.clear();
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
    invalidate(): void {
      emittedStates.clear();
    },
    /** Select the native reader at the SDK boundary. Renderers receive display events. */
    read(raw: CloudAgentEvent): { source: ConversationSource; events: NormalizedEvent[] } {
      if (raw.streamEventType === 'kilocode') {
        const envelope = conversationEnvelopeSchema.safeParse(raw.data);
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
