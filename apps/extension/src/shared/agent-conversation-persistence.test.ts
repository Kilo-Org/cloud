import { describe, expect, it } from 'vitest';
import { createToolCall, createToolResult } from './agent-conversation';
import {
  isPersistedScreenshotStub,
  isViewportScreenshotValue,
  toPersistedConversationEvents,
} from './agent-conversation-persistence';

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

  it('returns the input events array reference when no screenshot needs stripping', () => {
    const screenshotCall = createToolCall({
      arguments: { scale: 'css' },
      name: 'kilo_browser_take_screenshot',
      tabId: 1,
    });
    const failedResult = createToolResult({
      ok: false,
      toolCallId: screenshotCall.id,
      value: { dataUrl: 'data:image/png;base64,c2VjcmV0', mediaType: 'image/png' },
    });
    const otherCall = createToolCall({ arguments: {}, name: 'kilo_browser_navigate', tabId: 1 });
    const persistedStubResult = createToolResult({
      ok: true,
      toolCallId: otherCall.id,
      value: {
        mediaType: 'image/png',
        note: 'Viewport screenshot omitted from persisted history.',
      },
    });
    const nonScreenshotCall = createToolCall({
      arguments: { scale: 'css' },
      name: 'kilo_browser_take_screenshot',
      tabId: 1,
    });
    const nonImageResult = createToolResult({
      ok: true,
      toolCallId: nonScreenshotCall.id,
      value: { text: 'not an image' },
    });
    const events = [
      screenshotCall,
      failedResult,
      otherCall,
      persistedStubResult,
      nonScreenshotCall,
      nonImageResult,
    ];

    expect(toPersistedConversationEvents(events)).toBe(events);
  });

  it('stops screenshot tracking when a later non-screenshot call reuses the id', () => {
    const screenshotCall = createToolCall({
      arguments: { scale: 'css' },
      name: 'kilo_browser_take_screenshot',
      tabId: 1,
    });
    const shadowingCall = { ...screenshotCall, name: 'kilo_browser_navigate' as const };
    const result = createToolResult({
      ok: true,
      toolCallId: screenshotCall.id,
      value: { dataUrl: 'data:image/png;base64,c2VjcmV0', mediaType: 'image/png' },
    });
    const events = [screenshotCall, shadowingCall, result];

    expect(toPersistedConversationEvents(events)).toBe(events);
  });

  it('validates loose viewport screenshot values without narrowing object shape', () => {
    expect(isViewportScreenshotValue(null)).toBe(false);
    expect(isViewportScreenshotValue([])).toBe(false);
    expect(isViewportScreenshotValue({ dataUrl: 'data:image/png;base64,abc' })).toBe(false);
    expect(isViewportScreenshotValue({ dataUrl: 'https://x', mediaType: 'image/png' })).toBe(false);
    expect(
      isViewportScreenshotValue({
        dataUrl: 'data:image/png;base64,abc',
        extra: true,
        mediaType: 'image/png',
      })
    ).toBe(true);
  });

  it('rejects non-allowlisted screenshot media types', () => {
    expect(
      isViewportScreenshotValue({
        dataUrl: 'data:image/png;base64,abc',
        mediaType: 'image/gif',
      })
    ).toBe(false);
  });

  it('validates loose persisted screenshot stubs', () => {
    expect(isPersistedScreenshotStub({ mediaType: 'image/png', note: 'n' })).toBe(true);
    expect(isPersistedScreenshotStub({ mediaType: 'image/gif', note: 'n' })).toBe(false);
    expect(
      isPersistedScreenshotStub({ dataUrl: undefined, mediaType: 'image/png', note: 'n' })
    ).toBe(false);
    expect(isPersistedScreenshotStub({ mediaType: 'image/png' })).toBe(false);
    expect(isPersistedScreenshotStub([])).toBe(false);
  });
});
