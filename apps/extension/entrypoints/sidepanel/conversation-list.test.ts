/* eslint-disable import/no-namespace, max-lines, vitest/max-expects, vitest/no-conditional-in-test, vitest/prefer-called-once, vitest/prefer-called-times -- module namespace type for mock factory, explicit call counts, layout stubs, and the shared-observer assertions in one layout test */
// @vitest-environment jsdom

import { createElement } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as AgentConversationModule from '@/src/shared/agent-conversation';
import { getConversationScrollKey } from '@/src/shared/agent-conversation';
import type { GroupedConversationItem } from '@/src/shared/agent-conversation';
import {
  ConversationList,
  decideConversationScroll,
  isAtConversationBottom,
  isDifferentConversation,
} from './conversation-list';

vi.mock(import('@/src/shared/agent-conversation'), async importOriginal => {
  const actual = await importOriginal<typeof AgentConversationModule>();
  return { ...actual, getConversationScrollKey: vi.fn(actual.getConversationScrollKey) };
});

// eslint-disable-next-line vitest/no-hooks, vitest/require-top-level-describe -- global RTL cleanup runs after each test
afterEach(cleanup);

/*
 * The pure scroll tests below do not need real row layout. The virtual row
 * measurement test stubs element sizing and ResizeObserver so the real
 * virtualizer mounts rows under jsdom.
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

describe('conversation virtual row measurement', () => {
  interface FakeResizeObserverRecord {
    callback: ResizeObserverCallback;
    observed: Set<Element>;
    observer: ResizeObserver;
  }

  let observerRecords: FakeResizeObserverRecord[] = [];
  let rowHeightReads = 0;
  const originalGlobalResizeObserver = Object.getOwnPropertyDescriptor(
    globalThis,
    'ResizeObserver'
  );

  class FakeResizeObserver implements ResizeObserver {
    private readonly record: FakeResizeObserverRecord;

    constructor(onResize: ResizeObserverCallback) {
      this.record = { callback: onResize, observed: new Set(), observer: this };
      observerRecords.push(this.record);
    }

    observe(target: Element): void {
      this.record.observed.add(target);
    }

    unobserve(target: Element): void {
      this.record.observed.delete(target);
    }

    disconnect(): void {
      this.record.observed.clear();
    }
  }

  const originalOffsetHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'offsetHeight'
  );

  const createMessageItem = (id: string): GroupedConversationItem => ({
    event: { id, role: 'assistant', text: `message ${id}`, type: 'message' },
    type: 'event',
  });

  // eslint-disable-next-line vitest/no-hooks -- stubs isolate each layout test
  afterEach(() => {
    cleanup();
    observerRecords = [];
    rowHeightReads = 0;

    if (originalGlobalResizeObserver === undefined) {
      Reflect.deleteProperty(globalThis, 'ResizeObserver');
    } else {
      Object.defineProperty(globalThis, 'ResizeObserver', originalGlobalResizeObserver);
    }

    if (originalOffsetHeight !== undefined) {
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
    }
  });

  it('uses one shared item observer and updates row height without synchronous layout reads', () => {
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      value: FakeResizeObserver,
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.tagName === 'SECTION') {
          return 400;
        }

        if (this.dataset['index'] !== undefined) {
          rowHeightReads += 1;
          return 52;
        }

        return 0;
      },
    });

    const items = [createMessageItem('m1'), createMessageItem('m2'), createMessageItem('m3')];
    const view = render(createElement(ConversationList, { items }));
    const rows = [...view.container.querySelectorAll<HTMLElement>('[data-index]')];

    expect(rows).toHaveLength(3);
    // One observer for the scroll viewport and one shared observer for every row.
    expect(observerRecords.length).toBeLessThanOrEqual(2);
    for (const row of rows) {
      expect(observerRecords.filter(record => record.observed.has(row))).toHaveLength(1);
    }

    const readsBeforeResize = rowHeightReads;
    act(() => {
      for (const record of observerRecords) {
        const entries: ResizeObserverEntry[] = rows
          .filter(row => record.observed.has(row))
          .map(target => ({
            borderBoxSize: [{ blockSize: 80, inlineSize: 320 }],
            contentBoxSize: [{ blockSize: 80, inlineSize: 320 }],
            contentRect: target.getBoundingClientRect(),
            devicePixelContentBoxSize: [],
            target,
          }));

        if (entries.length > 0) {
          record.callback(entries, record.observer);
        }
      }
    });

    expect(view.container.querySelector<HTMLElement>('.relative.w-full')?.style.height).toBe(
      '240px'
    );
    expect(rowHeightReads).toBe(readsBeforeResize);

    // Unmount releases every row from the shared observer with no per-row disconnect.
    act(() => {
      view.unmount();
    });

    for (const row of rows) {
      expect(observerRecords.filter(record => record.observed.has(row))).toHaveLength(0);
    }
  });
});
