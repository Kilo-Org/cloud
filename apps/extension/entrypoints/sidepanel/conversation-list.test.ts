/* eslint-disable id-length, jest/no-hooks, max-expects, max-lines, react/display-name, typescript/consistent-type-definitions, typescript/consistent-type-imports, unicorn/no-array-callback-reference, vitest/no-conditional-in-test, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title -- Structural render-count assertions need per-row checks. */
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { createElement } from 'react';
import {
  createAssistantMessage,
  createConversationErrorEvent,
  createToolResult,
  createUserMessage,
  createWorkflowToolCall,
} from '@/src/shared/agent-conversation';
import type {
  ConversationErrorEvent,
  GroupedConversationItem,
} from '@/src/shared/agent-conversation';
import {
  ConversationList,
  decideConversationScroll,
  isAtConversationBottom,
  isDifferentConversation,
} from './conversation-list';

type MockItemViewProps = {
  isStreaming?: boolean | undefined;
  item: GroupedConversationItem;
  onRetryError?: ((event: ConversationErrorEvent) => void) | undefined;
  tabLabel?: string | undefined;
};

const { childProps, childRenders, virtual } = vi.hoisted(() => ({
  childProps: new Map<string, MockItemViewProps>(),
  childRenders: new Map<string, number>(),
  virtual: { startOffset: 0 },
}));

vi.mock('@tanstack/react-virtual', () => {
  const measureElement = (): void => {
    /* No layout in jsdom. */
  };

  return {
    elementScroll: (): void => {
      /* No scroll container in jsdom. */
    },
    useVirtualizer: ({ count }: { count: number }) => ({
      getTotalSize: () => count * 100,
      getVirtualItems: () =>
        Array.from({ length: count }, (_, index) => ({
          index,
          key: index,
          start: index * 100 + virtual.startOffset,
        })),
      measureElement,
    }),
  };
});

vi.mock('./agent-conversation-events', async importOriginal => {
  const actual = await importOriginal<typeof import('./agent-conversation-events')>();
  const { createElement: createHostElement, memo } = await import('react');
  const MockItemView = memo((props: MockItemViewProps) => {
    const key = props.item.type === 'event' ? props.item.event.id : props.item.toolCall.id;
    childRenders.set(key, (childRenders.get(key) ?? 0) + 1);
    childProps.set(key, props);

    return createHostElement('div', { 'data-testid': `row-${key}` });
  });

  return { ...actual, AgentConversationItemView: MockItemView };
});

const getItemKey = (item: GroupedConversationItem): string =>
  item.type === 'event' ? item.event.id : item.toolCall.id;

const getRenderCount = (key: string): number => childRenders.get(key) ?? 0;

const cloneItem = (item: GroupedConversationItem): GroupedConversationItem => {
  if (item.type === 'event') {
    return { event: { ...item.event }, type: 'event' };
  }

  return item.result === undefined
    ? { toolCall: { ...item.toolCall }, type: 'tool-exchange' }
    : { result: { ...item.result }, toolCall: { ...item.toolCall }, type: 'tool-exchange' };
};

/*
 * The virtualizer renders no rows under jsdom (see agents-session-view.test.ts),
 * so these tests cover the scroll decision itself, not the DOM scroll.
 */

const atBottom = { clientHeight: 400, scrollHeight: 2000, scrollTop: 1600 };
const scrolledUp = { clientHeight: 400, scrollHeight: 2000, scrollTop: 400 };

describe('isAtConversationBottom()', () => {
  it('accepts the exact bottom', () => {
    expect(isAtConversationBottom(atBottom)).toBe(true);
  });

  it('accepts a correction inside the 100px band', () => {
    // A late row measurement moves the offset by tens of pixels; that is not the user leaving.
    expect(isAtConversationBottom({ ...atBottom, scrollTop: 1520 })).toBe(true);
  });

  it('rejects a position past the band', () => {
    expect(isAtConversationBottom({ ...atBottom, scrollTop: 1480 })).toBe(false);
  });

  it('treats a non-scrollable list as the bottom', () => {
    expect(isAtConversationBottom({ clientHeight: 400, scrollHeight: 400, scrollTop: 0 })).toBe(
      true
    );
  });
});

describe('decideConversationScroll()', () => {
  it('keeps following through a virtualizer correction at the bottom', () => {
    expect(
      decideConversationScroll({
        lastPinnedTop: 1600,
        position: { ...atBottom, scrollTop: 1540 },
        sawDownwardIntent: false,
      })
    ).toBe('keep');
  });

  it('releases when an offset we did not write sits away from the bottom', () => {
    // A scrollbar drag: nothing else moved the list, so this is the user leaving.
    expect(
      decideConversationScroll({
        lastPinnedTop: 1600,
        position: scrolledUp,
        sawDownwardIntent: false,
      })
    ).toBe('release');
  });

  it('releases on a drag away from the bottom even without a recorded gesture', () => {
    // The upward drag and our pin write coalesce into one scroll event, so direction is unusable.
    expect(
      decideConversationScroll({
        lastPinnedTop: 1600,
        position: { ...atBottom, scrollTop: 0 },
        sawDownwardIntent: false,
      })
    ).toBe('release');
  });

  it('keeps pinning when content grew below the offset we last wrote', () => {
    // Growth raises scrollHeight without moving scrollTop: the offset is still ours.
    expect(
      decideConversationScroll({
        lastPinnedTop: 1600,
        position: { ...atBottom, scrollHeight: 3000 },
        sawDownwardIntent: false,
      })
    ).toBe('keep');
  });

  it('tolerates the sub-pixel offset a fractional device ratio reports back', () => {
    expect(
      decideConversationScroll({
        lastPinnedTop: 1600,
        position: { ...atBottom, scrollHeight: 3000, scrollTop: 1600.5 },
        sawDownwardIntent: false,
      })
    ).toBe('keep');
  });

  it('does not re-follow when a programmatic scroll lands at the bottom', () => {
    expect(
      decideConversationScroll({
        lastPinnedTop: 400,
        position: atBottom,
        sawDownwardIntent: false,
      })
    ).toBe('keep');
  });

  it('re-follows when a downward gesture reaches the bottom', () => {
    expect(
      decideConversationScroll({
        lastPinnedTop: 400,
        position: atBottom,
        sawDownwardIntent: true,
      })
    ).toBe('follow');
  });

  it('does not re-follow on a downward gesture that has not reached the bottom yet', () => {
    // Away from the bottom the decision never re-arms following, whatever it does otherwise.
    expect(
      decideConversationScroll({
        lastPinnedTop: 400,
        position: { ...atBottom, scrollTop: 1000 },
        sawDownwardIntent: true,
      })
    ).not.toBe('follow');
  });
});

describe('ConversationList row memoization', () => {
  beforeEach(() => {
    childRenders.clear();
    childProps.clear();
    virtual.startOffset = 0;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        disconnect(): void {
          /* Nothing to clean up. */
        }
        observe(): void {
          /* No layout in jsdom. */
        }
        unobserve(): void {
          /* No layout in jsdom. */
        }
      }
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const buildConversation = () => {
    const user = createUserMessage('question');
    const assistant = createAssistantMessage('answer');
    const toolCall = createWorkflowToolCall({
      arguments: { workflowId: 'wf-1' },
      name: 'run_workflow',
      tabId: 7,
    });
    const toolResult = createToolResult({
      ok: true,
      toolCallId: toolCall.id,
      value: { count: 1 },
    });
    const retryableError = createConversationErrorEvent({ retry: 'turn', title: 'Retry me' });
    const finalError = createConversationErrorEvent({ title: 'No retry' });
    const assistantItem: GroupedConversationItem = { event: assistant, type: 'event' };
    const toolItem: GroupedConversationItem = {
      result: toolResult,
      toolCall,
      type: 'tool-exchange',
    };
    const retryableItem: GroupedConversationItem = { event: retryableError, type: 'event' };
    const finalItem: GroupedConversationItem = { event: finalError, type: 'event' };
    const items: GroupedConversationItem[] = [
      { event: user, type: 'event' },
      assistantItem,
      toolItem,
      retryableItem,
      finalItem,
    ];

    return { assistantItem, finalItem, items, retryableItem, toolItem };
  };

  it('skips unchanged rows across rebuilt wrappers, scroll ticks, and new retry closures', () => {
    const { items } = buildConversation();
    const tabLabels = new Map([[7, 'Kilo - Wikipedia']]);
    const { rerender } = render(
      createElement(ConversationList, {
        items,
        onRetryError: vi.fn(),
        tabLabels,
      })
    );
    const initialCounts = new Map(
      items.map(item => [getItemKey(item), getRenderCount(getItemKey(item))])
    );

    rerender(
      createElement(ConversationList, {
        items: items.map(cloneItem),
        onRetryError: vi.fn(),
        tabLabels: new Map(tabLabels),
      })
    );
    virtual.startOffset = 12;
    rerender(
      createElement(ConversationList, {
        items,
        onRetryError: vi.fn(),
        tabLabels: new Map(tabLabels),
      })
    );

    for (const item of items) {
      const key = getItemKey(item);
      expect(childRenders.get(key)).toBe(initialCounts.get(key));
    }
  });

  it('re-renders only the rows whose streaming, tab label, or retry eligibility changed', () => {
    const { assistantItem, finalItem, items, retryableItem, toolItem } = buildConversation();
    const assistantKey = getItemKey(assistantItem);
    const toolKey = getItemKey(toolItem);
    const retryableKey = getItemKey(retryableItem);
    const finalErrorKey = getItemKey(finalItem);
    const retryError = vi.fn();
    const tabLabels = new Map([[7, 'Old title']]);
    const { rerender } = render(
      createElement(ConversationList, {
        items,
        onRetryError: retryError,
        streamingMessageId: assistantItem.type === 'event' ? assistantItem.event.id : undefined,
        tabLabels,
      })
    );

    expect(childProps.get(assistantKey)?.isStreaming).toBe(true);
    expect(childProps.get(toolKey)?.tabLabel).toBe('Old title');
    expect(childProps.get(finalErrorKey)?.onRetryError).toBeUndefined();

    const beforeStream = getRenderCount(assistantKey);
    const beforeTool = getRenderCount(toolKey);
    const beforeRetryable = getRenderCount(retryableKey);
    const beforeFinal = getRenderCount(finalErrorKey);

    rerender(
      createElement(ConversationList, {
        items: items.map(cloneItem),
        onRetryError: vi.fn(),
        streamingMessageId: undefined,
        tabLabels: new Map(tabLabels),
      })
    );
    expect(getRenderCount(assistantKey)).toBe(beforeStream + 1);
    expect(childProps.get(assistantKey)?.isStreaming).toBe(false);
    expect(getRenderCount(toolKey)).toBe(beforeTool);
    expect(getRenderCount(retryableKey)).toBe(beforeRetryable);

    rerender(
      createElement(ConversationList, {
        items: items.map(cloneItem),
        onRetryError: vi.fn(),
        tabLabels: new Map([
          [7, 'New title'],
          [99, 'Unrelated tab'],
        ]),
      })
    );
    expect(getRenderCount(toolKey)).toBe(beforeTool + 1);
    expect(childProps.get(toolKey)?.tabLabel).toBe('New title');
    expect(getRenderCount(assistantKey)).toBe(beforeStream + 1);
    expect(getRenderCount(retryableKey)).toBe(beforeRetryable);

    rerender(
      createElement(ConversationList, {
        items: items.map(cloneItem),
        onRetryError: vi.fn(),
        tabLabels: new Map([
          [7, 'New title'],
          [99, 'Still unrelated'],
        ]),
      })
    );
    expect(getRenderCount(toolKey)).toBe(beforeTool + 1);

    rerender(
      createElement(ConversationList, {
        items: items.map(cloneItem),
        onRetryError: undefined,
        tabLabels: new Map([[7, 'New title']]),
      })
    );
    expect(getRenderCount(retryableKey)).toBe(beforeRetryable + 1);
    expect(childProps.get(retryableKey)?.onRetryError).toBeUndefined();
    expect(getRenderCount(finalErrorKey)).toBe(beforeFinal);

    const latestRetry = vi.fn();
    rerender(
      createElement(ConversationList, {
        items: items.map(cloneItem),
        onRetryError: latestRetry,
        tabLabels: new Map([[7, 'New title']]),
      })
    );
    expect(getRenderCount(retryableKey)).toBe(beforeRetryable + 2);
    expect(childProps.get(retryableKey)?.onRetryError).toBeTypeOf('function');

    const finalRetry = vi.fn();
    rerender(
      createElement(ConversationList, {
        items: items.map(cloneItem),
        onRetryError: finalRetry,
        tabLabels: new Map([[7, 'New title']]),
      })
    );
    expect(getRenderCount(retryableKey)).toBe(beforeRetryable + 2);
    const handler = childProps.get(retryableKey)?.onRetryError;
    const errorEvent =
      retryableItem.type === 'event' && retryableItem.event.type === 'error'
        ? retryableItem.event
        : undefined;
    expect(handler).toBeDefined();
    if (handler !== undefined && errorEvent !== undefined) {
      handler(errorEvent);
    }
    expect(finalRetry).toHaveBeenCalledWith(errorEvent);
    expect(latestRetry).not.toHaveBeenCalled();
  });
});

describe('isDifferentConversation()', () => {
  const ends = { firstKey: 'a', lastKey: 'z' };

  it('reports a swap when both ends change', () => {
    expect(isDifferentConversation(ends, { firstKey: 'p', lastKey: 'q' })).toBe(true);
  });

  it('does not report a swap when older messages are prepended', () => {
    expect(isDifferentConversation(ends, { firstKey: 'older', lastKey: 'z' })).toBe(false);
  });

  it('does not report a swap when a new message is appended', () => {
    expect(isDifferentConversation(ends, { firstKey: 'a', lastKey: 'newer' })).toBe(false);
  });

  it('does not report a swap when nothing changed', () => {
    expect(isDifferentConversation(ends, ends)).toBe(false);
  });
});
