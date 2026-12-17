/* eslint-disable import/no-namespace, max-lines, vitest/prefer-called-once, vitest/prefer-called-times, vitest/prefer-import-in-mock -- module namespace type for mock factory and explicit call counts */
// @vitest-environment jsdom

import { createElement } from 'react';
import type { JSX } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ReactVirtualModule from '@tanstack/react-virtual';
import type * as AgentConversationModule from '@/src/shared/agent-conversation';
import { getConversationScrollKey } from '@/src/shared/agent-conversation';
import type { GroupedConversationItem } from '@/src/shared/agent-conversation';
import {
  ConversationList,
  decideConversationScroll,
  isAtConversationBottom,
  isDifferentConversation,
} from './conversation-list';

const markdownMock = vi.hoisted(() => ({ renders: 0 }));
const virtualizerMock = vi.hoisted(() => ({
  measureElement: (_element: HTMLElement): void => {
    /* No-op */
  },
  starts: [] as number[],
}));

// eslint-disable-next-line typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type
type MarkdownMockProps = {
  children?: string;
  components?: {
    pre?: (props: { children?: unknown }) => JSX.Element;
  };
};

vi.mock('react-markdown', async () => {
  const { createElement: createMockElement } = await import('react');
  return {
    default: (props: MarkdownMockProps): JSX.Element | string => {
      markdownMock.renders += 1;
      const text = props.children ?? '';
      const match = /```(\w*)\n([\s\S]*?)```/.exec(text);

      if (match !== null && props.components?.pre !== undefined) {
        return props.components.pre({
          children: createMockElement('code', { className: match[1] ?? '' }, match[2] ?? ''),
        });
      }

      return text;
    },
  };
});

vi.mock('@tanstack/react-virtual', async importOriginal => {
  const actual = await importOriginal<typeof ReactVirtualModule>();
  return {
    ...actual,
    useVirtualizer: ({ count }: { count: number }) => ({
      getTotalSize: () => count * 52,
      getVirtualItems: () =>
        Array.from({ length: count }, (_value, index) => ({
          index,
          start: virtualizerMock.starts[index] ?? index * 52,
        })),
      measureElement: virtualizerMock.measureElement,
    }),
  };
});

vi.mock(import('@/src/shared/agent-conversation'), async importOriginal => {
  const actual = await importOriginal<typeof AgentConversationModule>();
  return { ...actual, getConversationScrollKey: vi.fn(actual.getConversationScrollKey) };
});

vi.stubGlobal(
  'ResizeObserver',
  class {
    disconnect(): void {
      /* No-op */
    }
    observe(): void {
      /* No-op */
    }
    unobserve(): void {
      /* No-op */
    }
  }
);

// eslint-disable-next-line vitest/no-hooks, vitest/require-top-level-describe -- global RTL cleanup runs after each test
afterEach(() => {
  cleanup();
  markdownMock.renders = 0;
  virtualizerMock.starts = [];
});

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

describe('conversation list scroll key memoization', () => {
  it('does not recompute the scroll key when re-rendered with the same items', () => {
    const getScrollKey = vi.mocked(getConversationScrollKey);
    getScrollKey.mockClear();
    const items: GroupedConversationItem[] = [];
    const { rerender } = render(createElement(ConversationList, { items }));

    expect(getScrollKey).toHaveBeenCalledOnce();

    rerender(createElement(ConversationList, { items }));

    expect(getScrollKey).toHaveBeenCalledOnce();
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

const toolExchange = (
  toolCallId: string,
  tabId: number,
  value: unknown
): GroupedConversationItem => ({
  result: {
    id: `${toolCallId}-result`,
    ok: true,
    toolCallId,
    type: 'tool-result',
    value,
  },
  toolCall: {
    arguments: { workflowId: 'wf-1' },
    id: toolCallId,
    name: 'run_workflow',
    tabId,
    type: 'tool-call',
  },
  type: 'tool-exchange',
});

const measureWork = (run: () => void): { markdownCalls: number; stringifyCalls: number } => {
  const markdownBefore = markdownMock.renders;
  const stringifySpy = vi.spyOn(JSON, 'stringify');
  stringifySpy.mockClear();

  try {
    run();
    const stringifyCalls = stringifySpy.mock.calls.filter(call => call[2] === 2).length;
    return { markdownCalls: markdownMock.renders - markdownBefore, stringifyCalls };
  } finally {
    stringifySpy.mockRestore();
  }
};

describe('mounted conversation row memoization', () => {
  it('skips row work when stream chunks reuse event inputs but row offsets shift', () => {
    const event = {
      id: 'msg-1',
      role: 'assistant' as const,
      text: 'Hello **world**',
      type: 'message' as const,
    };
    const message: GroupedConversationItem = { event, type: 'event' };
    const toolCall = {
      arguments: { workflowId: 'wf-1' },
      id: 'tool-1',
      name: 'run_workflow' as const,
      tabId: 7,
      type: 'tool-call' as const,
    };
    const result = {
      id: 'tool-1-result',
      ok: true,
      toolCallId: 'tool-1',
      type: 'tool-result' as const,
      value: { done: true },
    };
    const items: GroupedConversationItem[] = [message, { result, toolCall, type: 'tool-exchange' }];
    const { container, rerender } = render(
      createElement(ConversationList, { items, onRetryError: vi.fn() })
    );

    const streamChunk = measureWork(() => {
      rerender(
        createElement(ConversationList, {
          items: [
            { event, type: 'event' },
            { result, toolCall, type: 'tool-exchange' },
          ],
          onRetryError: vi.fn(),
        })
      );
    });

    expect(streamChunk).toStrictEqual({ markdownCalls: 0, stringifyCalls: 0 });

    const scrollTick = measureWork(() => {
      virtualizerMock.starts = [0, 64];
      rerender(createElement(ConversationList, { items, onRetryError: vi.fn() }));
    });

    expect(scrollTick).toStrictEqual({ markdownCalls: 0, stringifyCalls: 0 });
    expect(container.querySelectorAll('[data-index]')[1]?.getAttribute('style')).toContain(
      'translateY(64px)'
    );
  });

  it('compares reconstructed event and tool-exchange items shallowly', () => {
    const items: GroupedConversationItem[] = [
      {
        event: { id: 'msg-1', role: 'assistant', text: 'Reconstructed', type: 'message' },
        type: 'event',
      },
      toolExchange('tool-1', 7, { done: true }),
    ];
    const { rerender } = render(createElement(ConversationList, { items }));

    const work = measureWork(() => {
      rerender(
        createElement(ConversationList, {
          items: [
            {
              event: { id: 'msg-1', role: 'assistant', text: 'Reconstructed', type: 'message' },
              type: 'event',
            },
            toolExchange('tool-1', 7, { done: true }),
          ],
        })
      );
    });

    expect(work).toStrictEqual({ markdownCalls: 0, stringifyCalls: 0 });
  });

  it('rerenders only the tool row whose tab label changed', () => {
    const items = [
      toolExchange('tool-1', 1, { done: true }),
      toolExchange('tool-2', 2, { done: true }),
    ];
    const { rerender } = render(
      createElement(ConversationList, {
        items,
        tabLabels: new Map([
          [1, 'Tab one'],
          [2, 'Tab two'],
        ]),
      })
    );

    const work = measureWork(() => {
      rerender(
        createElement(ConversationList, {
          items,
          tabLabels: new Map([
            [1, 'Tab one'],
            [2, 'Tab two renamed'],
          ]),
        })
      );
    });

    expect(work).toStrictEqual({ markdownCalls: 0, stringifyCalls: 2 });
  });

  it('rerenders only the streaming message row and updates its code-block expansion', () => {
    const longCode = Array.from({ length: 20 }, (_value, index) => `line ${index + 1}`).join('\n');
    const messageText = `\`\`\`ts\n${longCode}\n\`\`\``;
    const items: GroupedConversationItem[] = [
      {
        event: { id: 'msg-a', role: 'assistant', text: messageText, type: 'message' },
        type: 'event',
      },
      {
        event: { id: 'msg-b', role: 'assistant', text: 'Second message', type: 'message' },
        type: 'event',
      },
    ];
    const { container, rerender } = render(createElement(ConversationList, { items }));
    expect(container.textContent).toContain('Show more');

    const started = measureWork(() => {
      rerender(createElement(ConversationList, { items, streamingMessageId: 'msg-a' }));
    });
    expect(started).toStrictEqual({ markdownCalls: 1, stringifyCalls: 0 });
    expect(container.textContent).not.toContain('Show more');

    const ended = measureWork(() => {
      rerender(createElement(ConversationList, { items }));
    });
    expect(ended).toStrictEqual({ markdownCalls: 1, stringifyCalls: 0 });
    expect(container.textContent).toContain('Show more');
  });

  it('forwards Retry to the latest handler without invalidating unchanged rows', () => {
    const errorEvent = {
      id: 'err-1',
      retry: 'turn' as const,
      title: 'Failed.',
      type: 'error' as const,
    };
    const items: GroupedConversationItem[] = [{ event: errorEvent, type: 'event' }];
    const firstHandler = vi.fn();
    const latestHandler = vi.fn();
    const { getByRole, rerender } = render(
      createElement(ConversationList, { items, onRetryError: firstHandler })
    );

    const work = measureWork(() => {
      rerender(createElement(ConversationList, { items, onRetryError: latestHandler }));
    });
    expect(work).toStrictEqual({ markdownCalls: 0, stringifyCalls: 0 });

    fireEvent.click(getByRole('button', { name: 'Retry' }));
    expect(firstHandler).not.toHaveBeenCalled();
    expect(latestHandler).toHaveBeenCalledWith(errorEvent);
  });

  it('does not offer Retry when no retry handler is provided', () => {
    const errorEvent = {
      id: 'err-1',
      retry: 'turn' as const,
      title: 'Failed.',
      type: 'error' as const,
    };
    const items: GroupedConversationItem[] = [{ event: errorEvent, type: 'event' }];
    const { queryByRole } = render(createElement(ConversationList, { items }));

    expect(queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});
