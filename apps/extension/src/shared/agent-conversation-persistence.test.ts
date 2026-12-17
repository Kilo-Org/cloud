import { describe, expect, it, vi } from 'vitest';
import { createAssistantMessage, createToolCall, createToolResult } from './agent-conversation';
import {
  invalidatePersistedConversationEventsCache,
  toPersistedConversationEvents,
} from './agent-conversation-persistence';

interface ReadCounter {
  count: number;
}

const createScreenshotValue = (reads: ReadCounter) => ({
  get dataUrl() {
    reads.count += 1;
    return 'data:image/png;base64,c2VjcmV0';
  },
  mediaType: 'image/png',
});

const createScreenshotEvents = (reads: ReadCounter) => {
  const toolCall = createToolCall({
    arguments: { scale: 'css' },
    name: 'kilo_browser_take_screenshot',
    tabId: 1,
  });
  const toolResult = createToolResult({
    ok: true,
    toolCallId: toolCall.id,
    value: createScreenshotValue(reads),
  });
  return [toolCall, toolResult];
};

describe('agent conversation persistence', () => {
  it('strips browser screenshot image data before storage', () => {
    const toolCall = createToolCall({
      arguments: { scale: 'css' },
      name: 'kilo_browser_take_screenshot',
      tabId: 1,
    });
    const toolResult = createToolResult({
      ok: true,
      toolCallId: toolCall.id,
      value: {
        dataUrl: 'data:image/png;base64,c2VjcmV0',
        mediaType: 'image/png',
      },
    });

    expect(toPersistedConversationEvents([toolCall, toolResult])).toStrictEqual([
      toolCall,
      {
        ...toolResult,
        value: {
          mediaType: 'image/png',
          note: 'Viewport screenshot omitted from persisted history.',
        },
      },
    ]);
  });

  it('returns the original events array when nothing needs stripping', () => {
    const toolCall = createToolCall({
      arguments: { query: 'kilo' },
      name: 'kilo_browser_snapshot',
      tabId: 1,
    });
    const toolResult = createToolResult({
      ok: true,
      toolCallId: toolCall.id,
      value: { snapshot: 'page' },
    });
    const events = [toolCall, toolResult];

    expect(toPersistedConversationEvents(events)).toBe(events);
  });

  it('keeps screenshot stripping edge cases intact', () => {
    const screenshotCall = {
      ...createToolCall({ arguments: {}, name: 'kilo_browser_take_screenshot', tabId: 1 }),
      id: 'reused-id',
    };
    const nonScreenshotCall = {
      ...createToolCall({ arguments: {}, name: 'kilo_browser_snapshot', tabId: 1 }),
      id: 'reused-id',
    };
    const failedResult = createToolResult({
      ok: false,
      toolCallId: screenshotCall.id,
      value: { dataUrl: 'data:image/png;base64,c2VjcmV0', mediaType: 'image/png' },
    });
    const nonImageResult = createToolResult({
      ok: true,
      toolCallId: screenshotCall.id,
      value: { dataUrl: 'data:text/plain,hello', mediaType: 'text/plain' },
    });
    const reusedIdResult = createToolResult({
      ok: true,
      toolCallId: nonScreenshotCall.id,
      value: { dataUrl: 'data:image/png;base64,c2VjcmV0', mediaType: 'image/png' },
    });
    const emptyValueResult = createToolResult({
      ok: true,
      toolCallId: screenshotCall.id,
      value: null,
    });

    const mixedEvents = [screenshotCall, failedResult, nonImageResult, emptyValueResult];
    expect(toPersistedConversationEvents(mixedEvents)).toStrictEqual(mixedEvents);

    const reusedIdEvents = [screenshotCall, nonScreenshotCall, reusedIdResult];
    expect(toPersistedConversationEvents(reusedIdEvents)).toStrictEqual(reusedIdEvents);
  });

  it('parses screenshot values once across repeated and streaming persistence updates', () => {
    const reads = { count: 0 };
    const events = createScreenshotEvents(reads);
    const persisted = toPersistedConversationEvents(events);

    expect(reads.count).toBeGreaterThan(0);
    const readsAfterFirst = reads.count;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(toPersistedConversationEvents(events)).toBe(persisted);
    }
    expect(reads.count).toBe(readsAfterFirst);

    for (let delta = 0; delta < 5; delta += 1) {
      const streamingEvents = [...events, createAssistantMessage(`delta ${delta}`)];
      const persistedStreaming = toPersistedConversationEvents(streamingEvents);
      expect(persistedStreaming[1]).toBe(persisted[1]);
    }
    expect(reads.count).toBe(readsAfterFirst);
  });

  it('recomputes when an event array grows in place', () => {
    const screenshotCall = createToolCall({
      arguments: { scale: 'css' },
      name: 'kilo_browser_take_screenshot',
      tabId: 1,
    });
    const reads = { count: 0 };
    const events = [screenshotCall];

    expect(toPersistedConversationEvents(events)).toBe(events);

    const toolResult = createToolResult({
      ok: true,
      toolCallId: screenshotCall.id,
      value: createScreenshotValue(reads),
    });
    events.push(toolResult);
    const persisted = toPersistedConversationEvents(events);

    expect(persisted).not.toBe(events);
    expect(persisted[1]).toStrictEqual({
      ...toolResult,
      value: {
        mediaType: 'image/png',
        note: 'Viewport screenshot omitted from persisted history.',
      },
    });
  });

  it('recomputes when a screenshot tool result value changes', () => {
    const screenshotCall = createToolCall({
      arguments: { scale: 'css' },
      name: 'kilo_browser_take_screenshot',
      tabId: 1,
    });
    const reads = { count: 0 };
    const toolResult = createToolResult({
      ok: true,
      toolCallId: screenshotCall.id,
      value: createScreenshotValue(reads),
    });
    const events = [screenshotCall, toolResult];
    toPersistedConversationEvents(events);
    const readsAfterFirst = reads.count;

    toolResult.value = createScreenshotValue(reads);
    const persisted = toPersistedConversationEvents([...events, createAssistantMessage('next')]);

    expect(persisted[1]).toStrictEqual({
      ...toolResult,
      value: {
        mediaType: 'image/png',
        note: 'Viewport screenshot omitted from persisted history.',
      },
    });
    expect(reads.count).toBeGreaterThan(readsAfterFirst);
  });

  it('expires cached entries after the TTL', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const reads = { count: 0 };
      const events = createScreenshotEvents(reads);
      toPersistedConversationEvents(events);
      const readsAfterFirst = reads.count;
      toPersistedConversationEvents(events);
      expect(reads.count).toBe(readsAfterFirst);

      vi.setSystemTime(new Date('2026-01-01T00:05:01.000Z'));
      const recomputed = toPersistedConversationEvents(events);
      expect(recomputed[1]).not.toBe(events[1]);
      expect(reads.count).toBeGreaterThan(readsAfterFirst);
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates cached arrays and screenshot results on demand', () => {
    const reads = { count: 0 };
    const events = createScreenshotEvents(reads);
    toPersistedConversationEvents(events);
    const readsAfterFirst = reads.count;

    invalidatePersistedConversationEventsCache(events);
    const recomputed = toPersistedConversationEvents(events);
    expect(recomputed[1]).not.toBe(events[1]);
    expect(reads.count).toBeGreaterThan(readsAfterFirst);

    const readsAfterSecond = reads.count;
    invalidatePersistedConversationEventsCache();
    toPersistedConversationEvents(events);
    expect(reads.count).toBeGreaterThan(readsAfterSecond);
  });

  it('retains recently used arrays and evicts the oldest beyond the bound', () => {
    invalidatePersistedConversationEventsCache();
    const reads: ReadCounter[] = Array.from({ length: 256 }, () => ({ count: 0 }));
    const eventArrays = reads.map(createCount => createScreenshotEvents(createCount));
    const persistedArrays = eventArrays.map(events => toPersistedConversationEvents(events));

    expect(toPersistedConversationEvents(eventArrays[0]!)).toBe(persistedArrays[0]);

    const extra = createScreenshotEvents({ count: 0 });
    toPersistedConversationEvents(extra);

    expect(toPersistedConversationEvents(eventArrays[0]!)).toBe(persistedArrays[0]);
    expect(toPersistedConversationEvents(eventArrays[1]!)).not.toBe(persistedArrays[1]);
  });

  it('evicts screenshot results beyond the tool-result cache bound', () => {
    invalidatePersistedConversationEventsCache();
    const reads: ReadCounter[] = Array.from({ length: 513 }, () => ({ count: 0 }));
    const eventArrays = reads.map(createCount => createScreenshotEvents(createCount));

    for (const events of eventArrays) {
      toPersistedConversationEvents(events);
    }

    const readsForFirst = reads[0]!.count;
    const reloaded = toPersistedConversationEvents([...eventArrays[0]!]);
    expect(reloaded[1]).not.toBe(eventArrays[0]![1]);
    expect(reads[0]!.count).toBeGreaterThan(readsForFirst);
  });
});
