import { z } from 'zod';
import type { AgentConversationEvent } from './agent-conversation';

type ToolResultEvent = Extract<AgentConversationEvent, { readonly type: 'tool-result' }>;

const viewportScreenshotValueSchema = z.looseObject({
  dataUrl: z.string().startsWith('data:image/'),
  mediaType: z.string(),
});

// The persisted counterpart of a screenshot result: dataUrl stripped, mediaType + note kept.
const persistedScreenshotStubSchema = z
  .looseObject({
    mediaType: z.string(),
    note: z.string(),
  })
  .refine(value => !('dataUrl' in value));

export const isViewportScreenshotValue = (
  value: unknown
): value is { readonly mediaType: string; readonly dataUrl: string } =>
  viewportScreenshotValueSchema.safeParse(value).success;

export const isPersistedScreenshotStub = (
  value: unknown
): value is { readonly mediaType: string; readonly note: string } =>
  persistedScreenshotStubSchema.safeParse(value).success;

const cacheTtlMs = 5 * 60 * 1000;
const persistedEventsCacheMax = 256;
const persistedToolResultCacheMax = 512;

interface PersistedEventsCacheEntry {
  readonly expiresAt: number;
  readonly length: number;
  readonly result: AgentConversationEvent[];
}

interface PersistedToolResultCacheEntry {
  readonly expiresAt: number;
  readonly result: ToolResultEvent;
  readonly value: unknown;
}

class BoundedLruCache<Key, Value extends { readonly expiresAt: number }> {
  private readonly entries = new Map<Key, Value>();
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = maxEntries;
  }

  get(key: Key, now: number): Value | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: Key, value: Value): void {
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) {
        this.entries.delete(oldest.value);
      }
    }
    this.entries.set(key, value);
  }

  delete(key: Key): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

const persistedEventsCache = new BoundedLruCache<
  readonly AgentConversationEvent[],
  PersistedEventsCacheEntry
>(persistedEventsCacheMax);
const persistedToolResultCache = new BoundedLruCache<
  ToolResultEvent,
  PersistedToolResultCacheEntry
>(persistedToolResultCacheMax);

export const invalidatePersistedConversationEventsCache = (
  events?: readonly AgentConversationEvent[]
): void => {
  if (events === undefined) {
    persistedEventsCache.clear();
    persistedToolResultCache.clear();
    return;
  }
  persistedEventsCache.delete(events);
  for (const event of events) {
    if (event.type === 'tool-result') {
      persistedToolResultCache.delete(event);
    }
  }
};

const toPersistedToolResult = (event: ToolResultEvent, now: number): ToolResultEvent => {
  const cached = persistedToolResultCache.get(event, now);
  if (cached !== undefined && cached.value === event.value) {
    return cached.result;
  }

  const { value } = event;
  const result =
    value !== undefined && value !== null && isViewportScreenshotValue(value)
      ? {
          ...event,
          value: {
            mediaType: value.mediaType,
            note: 'Viewport screenshot omitted from persisted history.',
          },
        }
      : event;

  persistedToolResultCache.set(event, {
    expiresAt: now + cacheTtlMs,
    result,
    value,
  });
  return result;
};

export const toPersistedConversationEvents = (
  events: AgentConversationEvent[]
): AgentConversationEvent[] => {
  const now = Date.now();
  const cached = persistedEventsCache.get(events, now);
  if (cached !== undefined && cached.length === events.length) {
    return cached.result;
  }

  let screenshotToolCallIds: Set<string> | undefined = undefined;
  let persistedEvents: AgentConversationEvent[] | undefined = undefined;
  let index = 0;

  for (const event of events) {
    let persistedEvent = event;

    if (event.type === 'tool-call') {
      if (event.name === 'kilo_browser_take_screenshot') {
        screenshotToolCallIds ??= new Set();
        screenshotToolCallIds.add(event.id);
      } else {
        screenshotToolCallIds?.delete(event.id);
      }
    } else if (
      event.type === 'tool-result' &&
      event.ok &&
      screenshotToolCallIds?.has(event.toolCallId) === true
    ) {
      persistedEvent = toPersistedToolResult(event, now);
    }

    if (persistedEvent !== event) {
      persistedEvents ??= [...events];
      persistedEvents[index] = persistedEvent;
    }

    index += 1;
  }

  const result = persistedEvents ?? events;
  persistedEventsCache.set(events, {
    expiresAt: now + cacheTtlMs,
    length: events.length,
    result,
  });
  return result;
};
