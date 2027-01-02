import {
  kilo2ConversationEventSchema,
  kilo2ConversationMessageSchema,
  kilo2PartId,
  type Kilo2Message,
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
  classifyKilo2FileReferences,
  parseKilo2ContentItemFileReferences,
  prepareKilo2ContentItemProjection,
  projectKilo2ContentItem,
  projectKilo2Message,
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
type ProjectedPart = ProjectedMessage['parts'][number];
type CachedContentItem = {
  item: Kilo2ContentItem;
  parts: ProjectedPart[];
};
type CachedContentItems = {
  messageType: Kilo2Message['type'];
  sessionID: string;
  timeCreated: number;
  offset: 0 | 1;
  leadingPartIds: string[];
  items: CachedContentItem[];
};
type EmittedMessage = {
  info: ProjectedMessage['info'];
  parts: Map<string, ProjectedPart>;
  expiresAt: number;
  contentItems?: CachedContentItems;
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
      // A live event must never throw into the socket handler: omit only the message
      // that cannot display and keep the rest of the event batch.
      const now = Date.now();
      const previous = emittedMessages.get(message.id);
      const cached = previous !== undefined && now < previous.expiresAt ? previous : undefined;
      const shell = prepareKilo2ContentItemProjection(source.session, message, parentID);
      if (!shell) {
        // Non-content-item shapes keep the full projection path.
        const display = projectKilo2Message(source.session, message, parentID);
        if (!display) return [];
        observeReasoning(message.id, display.parts);
        const events: NormalizedEvent[] = [];
        if (!cached || !structurallyEqual(cached.info, display.info)) {
          events.push({ type: 'message.updated', info: display.info });
        }
        const emittedParts = new Map<string, ProjectedPart>();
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
          { info: display.info, parts: emittedParts, expiresAt: now + EMISSION_CACHE_TTL_MS },
          MAX_TRACKED_MESSAGES,
          now
        );
        return events;
      }
      const incremental = cached?.contentItems;
      const reusableCache =
        cached !== undefined &&
        incremental !== undefined &&
        incremental.messageType === shell.message.type &&
        incremental.offset === shell.offset &&
        incremental.sessionID === source.session.id &&
        incremental.timeCreated === shell.message.time.created
          ? { cached, contentItems: incremental }
          : undefined;
      const cachedItems = reusableCache?.contentItems.items;
      const contentItems = shell.message.content ?? [];
      const nextItems = new Array<CachedContentItem>(contentItems.length);
      const changed: {
        index: number;
        item: Kilo2ContentItem;
        references: ReturnType<typeof parseKilo2ContentItemFileReferences>;
      }[] = [];
      for (const [index, item] of contentItems.entries()) {
        const prior = cachedItems?.[index];
        if (prior !== undefined && structurallyEqual(prior.item, item)) {
          nextItems[index] = prior;
          continue;
        }
        const references = parseKilo2ContentItemFileReferences(
          message.id,
          index,
          item,
          shell.offset
        );
        if (classifyKilo2FileReferences(references).unresolved) return [];
        changed.push({ index, item, references });
      }
      if (changed.length > 0) {
        try {
          for (const change of changed) {
            const parts = projectKilo2ContentItem(
              shell.base,
              shell.message,
              change.item,
              change.index,
              shell.offset,
              {},
              change.references
            );
            nextItems[change.index] = { item: change.item, parts };
          }
        } catch (error) {
          console.error(
            `[ConversationSource] Native message ${message.id} projection failed:`,
            error
          );
          return [];
        }
      }
      const allParts: ProjectedPart[] = [...shell.leadingParts];
      for (const nextItem of nextItems) allParts.push(...nextItem.parts);
      observeReasoning(message.id, allParts);
      const events: NormalizedEvent[] = [];
      if (!cached || !structurallyEqual(cached.info, shell.info)) {
        events.push({ type: 'message.updated', info: shell.info });
      }
      if (reusableCache !== undefined) {
        const emittedParts = reusableCache.cached.parts;
        const leadingPartIds: string[] = [];
        for (const part of shell.leadingParts) {
          leadingPartIds.push(part.id);
          const priorPart = emittedParts.get(part.id);
          if (!priorPart || !structurallyEqual(priorPart, part)) {
            events.push({ type: 'message.part.updated', part });
          }
          emittedParts.set(part.id, part);
        }
        for (const id of reusableCache.contentItems.leadingPartIds) {
          if (!leadingPartIds.includes(id)) emittedParts.delete(id);
        }
        for (const [index, nextItem] of nextItems.entries()) {
          const priorItem = reusableCache.contentItems.items[index];
          if (priorItem !== undefined && nextItem === priorItem) {
            for (const part of nextItem.parts) {
              if (!emittedParts.has(part.id)) {
                events.push({ type: 'message.part.updated', part });
              }
              emittedParts.set(part.id, part);
            }
            continue;
          }
          for (const part of nextItem.parts) {
            const priorPart = emittedParts.get(part.id);
            if (!priorPart || !structurallyEqual(priorPart, part)) {
              events.push({ type: 'message.part.updated', part });
            }
            emittedParts.set(part.id, part);
          }
          if (priorItem !== undefined) {
            const currentIds = new Set(nextItem.parts.map(part => part.id));
            for (const part of priorItem.parts)
              if (!currentIds.has(part.id)) emittedParts.delete(part.id);
          }
        }
        for (const [index, removed] of reusableCache.contentItems.items.entries()) {
          if (index < nextItems.length) continue;
          for (const part of removed.parts) emittedParts.delete(part.id);
        }
        setBoundedExpiring(
          emittedMessages,
          message.id,
          {
            info: shell.info,
            parts: emittedParts,
            expiresAt: now + EMISSION_CACHE_TTL_MS,
            contentItems: {
              messageType: shell.message.type,
              sessionID: source.session.id,
              timeCreated: shell.message.time.created,
              offset: shell.offset,
              leadingPartIds,
              items: nextItems,
            },
          },
          MAX_TRACKED_MESSAGES,
          now
        );
        return events;
      }
      const emittedParts = new Map<string, ProjectedPart>();
      const leadingPartIds: string[] = [];
      for (const part of shell.leadingParts) {
        leadingPartIds.push(part.id);
        emittedParts.set(part.id, part);
        const priorPart = cached?.parts.get(part.id);
        if (!priorPart || !structurallyEqual(priorPart, part)) {
          events.push({ type: 'message.part.updated', part });
        }
      }
      for (const nextItem of nextItems) {
        for (const part of nextItem.parts) {
          emittedParts.set(part.id, part);
          const priorPart = cached?.parts.get(part.id);
          if (!priorPart || !structurallyEqual(priorPart, part)) {
            events.push({ type: 'message.part.updated', part });
          }
        }
      }
      setBoundedExpiring(
        emittedMessages,
        message.id,
        {
          info: shell.info,
          parts: emittedParts,
          expiresAt: now + EMISSION_CACHE_TTL_MS,
          contentItems: {
            messageType: shell.message.type,
            sessionID: source.session.id,
            timeCreated: shell.message.time.created,
            offset: shell.offset,
            leadingPartIds,
            items: nextItems,
          },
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
