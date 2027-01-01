import {
  kilo2ConversationEventSchema,
  kilo2ConversationMessageSchema,
  kilo2PartId,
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
  countKilo2MessageItems,
  hasUnresolvedKilo2Assets,
  kilo2MessageHeaderKey,
  nativeContentOffset,
  projectKilo2MessageHeaderParts,
  projectKilo2MessageInfo,
  projectKilo2MessageItem,
  readKilo2ContentLayout,
  readKilo2MessageItem,
  isCompactionSummaryPart,
  kilo2ContentLayoutKey,
  kilo2PartPosition,
  type Kilo2ContentLayout,
  type Kilo2ProjectionOptions,
} from './kilo2-source-messages';
import { projectKilo2Notification } from './kilo2-notification';
import { NATIVE_MESSAGE_MAX_PARTS } from './limits';
import type { SessionSnapshot } from './types';
import { structurallyEqual } from './storage/helpers';

const MAX_TRACKED_MESSAGES = 2048;
const EMISSION_CACHE_TTL_MS = 60_000;
const liveProjectionOptions: Kilo2ProjectionOptions = {};

type ProjectedMessage = SessionSnapshot['messages'][number];
type ProjectedPart = ProjectedMessage['parts'][number];
type CachedItem = {
  native: unknown;
  parts: ProjectedPart[];
};
type CachedHeader = {
  key: unknown;
  parts: ProjectedPart[];
};
type ProjectionContext = {
  sessionID: string;
  messageID: string;
  type: string;
  offset: 0 | 1;
  timeCreated: number;
  options: Kilo2ProjectionOptions;
};
type EmittedMessage = {
  info: ProjectedMessage['info'];
  parts: Map<string, ProjectedPart>;
  expiresAt: number;
  context: ProjectionContext;
  header: CachedHeader;
  items: CachedItem[];
  invalidated: Set<string>;
  hasReasoning: boolean;
};

function sameProjectionContext(a: ProjectionContext, b: ProjectionContext): boolean {
  return (
    a.sessionID === b.sessionID &&
    a.messageID === b.messageID &&
    a.type === b.type &&
    a.offset === b.offset &&
    a.timeCreated === b.timeCreated &&
    a.options === b.options
  );
}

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
  function markCompleted(messageId: string): void {
    completed.add(messageId);
    if (completed.size > MAX_TRACKED_MESSAGES) {
      const oldest = completed.values().next().value;
      if (oldest) completed.delete(oldest);
    }
  }
  function invalidateEmittedPart(messageId: string, partId: string): void {
    const entry = emittedMessages.get(messageId);
    if (!entry) return;
    entry.parts.delete(partId);
    entry.invalidated.add(partId);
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
  function observeReasoningIfPresent(
    messageId: string,
    parts: SessionSnapshot['messages'][number]['parts']
  ) {
    if (parts.some(part => part.type === 'reasoning')) observeReasoning(messageId, parts);
  }
  function observeAllReasoning(messageId: string, entry: EmittedMessage) {
    const reasoningParts: ProjectedPart[] = [];
    for (const item of entry.items)
      for (const part of item.parts) if (part.type === 'reasoning') reasoningParts.push(part);
    if (reasoningParts.length) observeReasoning(messageId, reasoningParts);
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
      const { source, message: rawMessage, parentID } = parsed.data;
      if (rawMessage.time.completed !== undefined) markCompleted(rawMessage.id);
      setBounded(layouts, rawMessage.id, readKilo2ContentLayout(rawMessage), MAX_TRACKED_MESSAGES);
      const now = Date.now();
      const previous = emittedMessages.get(rawMessage.id);
      const cached = previous !== undefined && now < previous.expiresAt ? previous : undefined;
      const message = projectKilo2Notification(rawMessage);
      // Item projection gates assistant/compaction content, but user/synthetic items
      // only cover files; any content references they carry need the whole-message gate.
      if (
        (message !== rawMessage || message.type === 'user' || message.type === 'synthetic') &&
        hasUnresolvedKilo2Assets(
          rawMessage,
          liveProjectionOptions.assetURLs,
          liveProjectionOptions.unavailable
        )
      )
        return [];
      // A live event must never throw into the socket handler: omit only the message
      // that cannot display and keep the rest of the event batch.
      let info: ProjectedMessage['info'] | undefined;
      try {
        info = projectKilo2MessageInfo(source.session, message, parentID ?? '');
      } catch (error) {
        console.error(
          `[ConversationSource] Native message ${rawMessage.id} projection failed:`,
          error
        );
        return [];
      }
      if (!info) return [];
      if (info.role === 'assistant' && parentID !== undefined) info.parentID = parentID;
      const context: ProjectionContext = {
        sessionID: source.session.id,
        messageID: message.id,
        type: message.type,
        offset: nativeContentOffset(message),
        timeCreated: message.time.created,
        options: liveProjectionOptions,
      };
      const itemCount = countKilo2MessageItems(message);
      if (!cached || !sameProjectionContext(cached.context, context)) {
        try {
          const headerKey = kilo2MessageHeaderKey(message, info);
          const headerParts = projectKilo2MessageHeaderParts(source.session, message, info);
          const items: CachedItem[] = [];
          for (let index = 0; index < itemCount; index += 1) {
            const native = readKilo2MessageItem(message, index);
            const projected = projectKilo2MessageItem(
              source.session,
              message,
              index,
              liveProjectionOptions,
              true
            );
            if (!projected || projected.unresolved) return [];
            items.push({ native, parts: projected.parts });
          }
          const events: NormalizedEvent[] = [{ type: 'message.updated', info }];
          const emittedParts = new Map<string, ProjectedPart>();
          for (const part of headerParts) {
            emittedParts.set(part.id, part);
            events.push({ type: 'message.part.updated', part });
          }
          for (const item of items)
            for (const part of item.parts) {
              emittedParts.set(part.id, part);
              events.push({ type: 'message.part.updated', part });
            }
          const entry: EmittedMessage = {
            info,
            parts: emittedParts,
            expiresAt: now + EMISSION_CACHE_TTL_MS,
            context,
            header: { key: headerKey, parts: headerParts },
            items,
            invalidated: new Set(),
            hasReasoning: false,
          };
          for (const item of items)
            if (item.parts.some(part => part.type === 'reasoning')) {
              entry.hasReasoning = true;
              observeReasoning(message.id, item.parts);
            }
          setBoundedExpiring(emittedMessages, message.id, entry, MAX_TRACKED_MESSAGES, now);
          return events;
        } catch (error) {
          console.error(
            `[ConversationSource] Native message ${rawMessage.id} projection failed:`,
            error
          );
          return [];
        }
      }
      const headerKey = kilo2MessageHeaderKey(message, info);
      const headerChanged = !structurallyEqual(cached.header.key, headerKey);
      const changed: { index: number; item: CachedItem }[] = [];
      let changedHasReasoning = false;
      let headerParts: ProjectedPart[] | undefined;
      try {
        if (headerChanged)
          headerParts = projectKilo2MessageHeaderParts(source.session, message, info);
        for (let index = 0; index < itemCount; index += 1) {
          const native = readKilo2MessageItem(message, index);
          const previousItem = cached.items[index];
          if (previousItem && structurallyEqual(previousItem.native, native)) continue;
          const projected = projectKilo2MessageItem(
            source.session,
            message,
            index,
            liveProjectionOptions,
            true
          );
          if (!projected || projected.unresolved) return [];
          changed.push({ index, item: { native, parts: projected.parts } });
          if (!changedHasReasoning && projected.parts.some(part => part.type === 'reasoning'))
            changedHasReasoning = true;
        }
      } catch (error) {
        console.error(
          `[ConversationSource] Native message ${rawMessage.id} projection failed:`,
          error
        );
        return [];
      }
      const events: NormalizedEvent[] = [];
      if (!structurallyEqual(cached.info, info)) events.push({ type: 'message.updated', info });
      cached.info = info;
      const invalidated = cached.invalidated;
      const headerInvalidated =
        !headerChanged && cached.header.parts.some(part => invalidated.has(part.id));
      const invalidatedItemIndexes =
        invalidated.size > 0 && itemCount > 0 ? new Set<number>() : undefined;
      if (invalidatedItemIndexes) {
        const limit = Math.min(cached.items.length, itemCount);
        for (let index = 0; index < limit; index += 1) {
          const item = cached.items[index];
          if (item && item.parts.some(part => invalidated.has(part.id)))
            invalidatedItemIndexes.add(index);
        }
      }
      if (headerChanged && headerParts) {
        for (const part of cached.header.parts)
          if (!headerParts.some(next => next.id === part.id)) cached.parts.delete(part.id);
        cached.header = { key: headerKey, parts: headerParts };
      }
      for (const change of changed) {
        const previousItem = cached.items[change.index];
        if (previousItem)
          for (const part of previousItem.parts)
            if (!change.item.parts.some(next => next.id === part.id)) cached.parts.delete(part.id);
        cached.items[change.index] = change.item;
      }
      for (let index = itemCount; index < cached.items.length; index += 1) {
        const removed = cached.items[index];
        if (!removed) continue;
        for (const part of removed.parts) cached.parts.delete(part.id);
      }
      cached.items.length = itemCount;
      if (headerChanged && headerParts) {
        for (const part of headerParts) {
          const prior = cached.parts.get(part.id);
          if (!prior || !structurallyEqual(prior, part))
            events.push({ type: 'message.part.updated', part });
          cached.parts.set(part.id, part);
        }
      } else if (headerInvalidated) {
        for (const part of cached.header.parts)
          if (invalidated.has(part.id) && !cached.parts.has(part.id)) {
            events.push({ type: 'message.part.updated', part });
            cached.parts.set(part.id, part);
          }
      }
      let changePosition = 0;
      for (let index = 0; index < itemCount; index += 1) {
        const isChanged =
          changePosition < changed.length && changed[changePosition]?.index === index;
        if (isChanged) changePosition += 1;
        const item = cached.items[index];
        if (!item) continue;
        if (isChanged) {
          for (const part of item.parts) {
            const prior = cached.parts.get(part.id);
            if (!prior || !structurallyEqual(prior, part))
              events.push({ type: 'message.part.updated', part });
            cached.parts.set(part.id, part);
          }
        } else if (invalidatedItemIndexes?.has(index)) {
          for (const part of item.parts)
            if (invalidated.has(part.id) && !cached.parts.has(part.id)) {
              events.push({ type: 'message.part.updated', part });
              cached.parts.set(part.id, part);
            }
        }
      }
      invalidated.clear();
      if (cached.hasReasoning && !reasoningStarts.has(message.id))
        observeAllReasoning(message.id, cached);
      else {
        if (headerChanged && headerParts) observeReasoningIfPresent(message.id, headerParts);
        for (const change of changed) observeReasoningIfPresent(message.id, change.item.parts);
      }
      if (changedHasReasoning) cached.hasReasoning = true;
      cached.expiresAt = now + EMISSION_CACHE_TTL_MS;
      setBoundedExpiring(emittedMessages, message.id, cached, MAX_TRACKED_MESSAGES, now);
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
