import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import {
  buildV1TraceRowOffsets,
  computeV1TraceMessageWindow,
  computeV1TraceMessageWindowFromOffsets,
  V1TraceRowHeightCache,
  V1_TRACE_OVERSCAN,
  V1_TRACE_ROW_STRIDE,
  V1_TRACE_VIEWPORT_HEIGHT,
} from './SessionTraceV1MessagesWindow';
import type {
  SessionTraceV1Message,
  SessionTraceV1Messages as SessionTraceV1MessagesComponent,
} from './SessionTraceV1Messages';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

type MockResizeObserverEntry = {
  target: Element;
  contentRect: { height: number };
};

const activeResizeObservers = new Set<MockResizeObserver>();

class MockResizeObserver {
  readonly targets = new Set<Element>();

  constructor(readonly callback: ResizeObserverCallback) {
    activeResizeObservers.add(this);
  }

  observe(target: Element) {
    this.targets.add(target);
  }

  unobserve(target: Element) {
    this.targets.delete(target);
  }

  disconnect() {
    this.targets.clear();
    activeResizeObservers.delete(this);
  }
}

function triggerRowResize(container: HTMLElement, text: string, height: number) {
  const row = Array.from(container.querySelectorAll('[data-testid="v1-trace-row"]')).find(
    node => node.textContent === text
  );
  if (!row) throw new Error(`Missing mounted row ${text}`);
  const entry: MockResizeObserverEntry = { target: row, contentRect: { height } };
  for (const observer of activeResizeObservers) {
    if (!observer.targets.has(row)) continue;
    observer.callback(
      [entry as unknown as ResizeObserverEntry],
      observer as unknown as ResizeObserver
    );
  }
}

function installDom() {
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  Object.assign(globalThis as unknown as Record<string, unknown>, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    ResizeObserver: MockResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return { container: container as HTMLElement, window };
}

const dom = installDom();

let mockBubbleRenderCount = 0;

jest.mock('@/components/cloud-agent/MessageBubble', () => ({
  MessageBubble: ({ message }: { message: { content?: string } }) => {
    mockBubbleRenderCount += 1;
    return createElement('div', { 'data-testid': 'v1-message' }, message.content);
  },
}));

jest.mock('@/components/cloud-agent-next/MessageErrorBoundary', () => ({
  MessageErrorBoundary: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', { 'data-testid': 'v1-error-boundary' }, children),
}));

function makeMessages(count: number, prefix = 'message'): SessionTraceV1Message[] {
  return Array.from({ length: count }, (_, index) => ({
    role: 'assistant' as const,
    timestamp: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
    content: `${prefix}-${index}`,
  }));
}

const MAX_MOUNTED_ROWS =
  Math.ceil(V1_TRACE_VIEWPORT_HEIGHT / V1_TRACE_ROW_STRIDE) + 2 * V1_TRACE_OVERSCAN;

describe('computeV1TraceMessageWindow', () => {
  it('returns an empty window for empty transcripts', () => {
    expect(computeV1TraceMessageWindow(0, 500, V1_TRACE_VIEWPORT_HEIGHT)).toEqual({
      start: 0,
      end: 0,
    });
  });

  it('keeps zero spacer height for a single message', () => {
    const window = computeV1TraceMessageWindow(1, 100, V1_TRACE_VIEWPORT_HEIGHT);
    expect(window).toEqual({ start: 0, end: 1 });
    expect(window.start * V1_TRACE_ROW_STRIDE).toBe(0);
    expect((1 - window.end) * V1_TRACE_ROW_STRIDE).toBe(0);
  });

  it('clamps scroll, viewport, and overscan safely', () => {
    const atStart = computeV1TraceMessageWindow(1000, -50, V1_TRACE_VIEWPORT_HEIGHT, undefined, -3);
    expect(atStart).toEqual({
      start: 0,
      end: Math.ceil(V1_TRACE_VIEWPORT_HEIGHT / V1_TRACE_ROW_STRIDE),
    });

    const invalid = computeV1TraceMessageWindow(
      1000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      undefined,
      Number.NaN
    );
    expect(invalid.start).toBe(0);
    expect(invalid.end).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);

    const atEnd = computeV1TraceMessageWindow(1000, 10_000_000, V1_TRACE_VIEWPORT_HEIGHT);
    expect(atEnd.end).toBe(1000);
    expect(atEnd.end - atEnd.start).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);
  });

  it('shifts the window with scroll position while staying viewport-bounded', () => {
    const window = computeV1TraceMessageWindow(
      1000,
      500 * V1_TRACE_ROW_STRIDE,
      V1_TRACE_VIEWPORT_HEIGHT
    );
    expect(window.start).toBe(500 - V1_TRACE_OVERSCAN);
    expect(window.end - window.start).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);
  });
});

describe('V1TraceRowHeightCache', () => {
  it('evicts least recently used entries beyond the maximum size', () => {
    const cache = new V1TraceRowHeightCache(2, 1000);
    cache.set('a', 100, 0);
    cache.set('b', 200, 0);
    expect(cache.get('a', 0)).toBe(100);
    cache.set('c', 300, 0);

    expect(cache.size).toBe(2);
    expect(cache.get('a', 0)).toBe(100);
    expect(cache.get('b', 0)).toBeUndefined();
    expect(cache.get('c', 0)).toBe(300);
  });

  it('expires entries after the ttl and supports explicit invalidation', () => {
    const cache = new V1TraceRowHeightCache(10, 100);
    cache.set('a', 120, 0);
    expect(cache.get('a', 100)).toBe(120);
    expect(cache.get('a', 201)).toBeUndefined();

    cache.set('b', 140, 300);
    cache.clear();
    expect(cache.size).toBe(0);
  });
});

describe('computeV1TraceMessageWindowFromOffsets', () => {
  it('uses variable row heights for spacers and visible indices', () => {
    const offsets = buildV1TraceRowOffsets(1000, index => (index === 0 ? 500 : undefined));
    expect(offsets[1]).toBe(500);
    expect(offsets[2]).toBe(500 + V1_TRACE_ROW_STRIDE);

    const layout = computeV1TraceMessageWindowFromOffsets(
      offsets,
      500 + V1_TRACE_ROW_STRIDE * 3,
      V1_TRACE_VIEWPORT_HEIGHT,
      1
    );
    expect(layout.start).toBe(3);
    expect(layout.topOffset).toBe(500 + V1_TRACE_ROW_STRIDE * 2);
    expect(layout.totalHeight).toBe(offsets[offsets.length - 1]);
    expect(layout.bottomOffset).toBe(layout.totalHeight - offsets[layout.end]!);
  });

  it('returns an empty layout for no rows', () => {
    expect(computeV1TraceMessageWindowFromOffsets([0], 100, 640)).toEqual({
      start: 0,
      end: 0,
      topOffset: 0,
      bottomOffset: 0,
      totalHeight: 0,
    });
  });
});

describe('SessionTraceV1Messages', () => {
  let SessionTraceV1Messages: typeof SessionTraceV1MessagesComponent;
  let root: Root;

  beforeEach(async () => {
    mockBubbleRenderCount = 0;
    const [{ createRoot }, messagesModule] = await Promise.all([
      import('react-dom/client'),
      import('./SessionTraceV1Messages'),
    ]);
    SessionTraceV1Messages = messagesModule.SessionTraceV1Messages;
    root = createRoot(dom.container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    dom.container.innerHTML = '';
    activeResizeObservers.clear();
    jest.clearAllMocks();
  });

  it('mounts a viewport-bounded number of rows for a large transcript', async () => {
    const messages = makeMessages(1000);

    await act(async () => {
      root.render(createElement(SessionTraceV1Messages, { messages }));
    });

    const mounted = dom.container.querySelectorAll('[data-testid="v1-message"]');
    expect(mounted.length).toBeGreaterThan(0);
    expect(mounted.length).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);
    expect(mounted.length).toBeLessThan(messages.length);
    expect(mockBubbleRenderCount).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);
  });

  it('updates the mounted window on scroll and wraps each row in an error boundary', async () => {
    const messages = makeMessages(1000);

    await act(async () => {
      root.render(createElement(SessionTraceV1Messages, { messages }));
    });

    const viewport = dom.container.querySelector(
      '[data-testid="v1-trace-messages-viewport"]'
    ) as HTMLElement;
    expect(viewport).not.toBeNull();

    await act(async () => {
      viewport.scrollTop = 500 * V1_TRACE_ROW_STRIDE;
      viewport.dispatchEvent(new dom.window.Event('scroll'));
    });

    const mountedText = Array.from(
      dom.container.querySelectorAll('[data-testid="v1-message"]')
    ).map(node => node.textContent);
    expect(mountedText).toContain(`message-${500 - V1_TRACE_OVERSCAN}`);
    expect(mountedText.length).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);
    expect(dom.container.querySelectorAll('[data-testid="v1-error-boundary"]').length).toBe(
      mountedText.length
    );
  });

  it('resets scroll position when the messages reference changes', async () => {
    const firstMessages = makeMessages(1000, 'first');
    const secondMessages = makeMessages(1000, 'second');

    await act(async () => {
      root.render(createElement(SessionTraceV1Messages, { messages: firstMessages }));
    });

    const viewport = dom.container.querySelector(
      '[data-testid="v1-trace-messages-viewport"]'
    ) as HTMLElement;
    await act(async () => {
      viewport.scrollTop = 500 * V1_TRACE_ROW_STRIDE;
      viewport.dispatchEvent(new dom.window.Event('scroll'));
    });

    await act(async () => {
      root.render(createElement(SessionTraceV1Messages, { messages: secondMessages }));
    });

    expect(viewport.scrollTop).toBe(0);
    const mountedText = Array.from(
      dom.container.querySelectorAll('[data-testid="v1-message"]')
    ).map(node => node.textContent);
    expect(mountedText).toContain('second-0');
  });

  it('keeps measured row heights and spacer offsets after the row unmounts', async () => {
    const messages = makeMessages(1000);

    await act(async () => {
      root.render(createElement(SessionTraceV1Messages, { messages }));
    });

    const viewport = dom.container.querySelector(
      '[data-testid="v1-trace-messages-viewport"]'
    ) as HTMLElement;
    await act(async () => {
      viewport.scrollTop = 500 * V1_TRACE_ROW_STRIDE;
      viewport.dispatchEvent(new dom.window.Event('scroll'));
    });

    await act(async () => {
      triggerRowResize(dom.container, 'message-500', 2000);
    });

    await act(async () => {
      viewport.scrollTop = 128000;
      viewport.dispatchEvent(new dom.window.Event('scroll'));
    });

    const expectedOffsets = buildV1TraceRowOffsets(1000, index =>
      index === 500 ? 2000 : undefined
    );
    const expectedLayout = computeV1TraceMessageWindowFromOffsets(
      expectedOffsets,
      viewport.scrollTop,
      V1_TRACE_VIEWPORT_HEIGHT
    );
    expect(
      Array.from(dom.container.querySelectorAll('[data-testid="v1-message"]')).some(
        node => node.textContent === 'message-500'
      )
    ).toBe(false);

    const topSpacer = dom.container.querySelector(
      '[data-testid="v1-trace-top-spacer"]'
    ) as HTMLElement;
    const bottomSpacer = dom.container.querySelector(
      '[data-testid="v1-trace-bottom-spacer"]'
    ) as HTMLElement;
    expect(parseFloat(topSpacer.style.height)).toBe(expectedLayout.topOffset);
    expect(parseFloat(bottomSpacer.style.height)).toBe(expectedLayout.bottomOffset);
    expect(parseFloat(topSpacer.style.height)).toBeGreaterThan(
      expectedLayout.start * V1_TRACE_ROW_STRIDE
    );
  });

  it('re-measures mounted rows when cached heights expire', async () => {
    const messages = makeMessages(1000);
    const now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);

    try {
      await act(async () => {
        root.render(createElement(SessionTraceV1Messages, { messages }));
      });

      const rowByText = (text: string) => {
        const node = Array.from(
          dom.container.querySelectorAll('[data-testid="v1-trace-row"]')
        ).find(row => row.textContent === text) as HTMLElement | undefined;
        if (!node) throw new Error(`Missing mounted row ${text}`);
        return node;
      };

      const row0 = rowByText('message-0');
      const row1 = rowByText('message-1');
      const row2 = rowByText('message-2');
      row0.getBoundingClientRect = () => ({ height: 500 }) as DOMRect;
      row1.getBoundingClientRect = () => ({ height: 200 }) as DOMRect;
      row2.getBoundingClientRect = () => ({ height: 180 }) as DOMRect;

      await act(async () => {
        triggerRowResize(dom.container, 'message-0', 500);
      });
      await act(async () => {
        triggerRowResize(dom.container, 'message-1', 200);
      });

      nowSpy.mockReturnValue(now + 6 * 60 * 1000);

      await act(async () => {
        triggerRowResize(dom.container, 'message-2', 180);
      });

      const expectedOffsets = buildV1TraceRowOffsets(1000, index => {
        if (index === 0) return 500;
        if (index === 1) return 200;
        if (index === 2) return 180;
        return undefined;
      });
      const expectedLayout = computeV1TraceMessageWindowFromOffsets(
        expectedOffsets,
        0,
        V1_TRACE_VIEWPORT_HEIGHT
      );
      const bottomSpacer = dom.container.querySelector(
        '[data-testid="v1-trace-bottom-spacer"]'
      ) as HTMLElement;
      expect(parseFloat(bottomSpacer.style.height)).toBe(expectedLayout.bottomOffset);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('preserves the visible anchor when an overscan row above it changes height', async () => {
    const messages = makeMessages(1000);

    await act(async () => {
      root.render(createElement(SessionTraceV1Messages, { messages }));
    });

    const viewport = dom.container.querySelector(
      '[data-testid="v1-trace-messages-viewport"]'
    ) as HTMLElement;
    await act(async () => {
      viewport.scrollTop = 500 * V1_TRACE_ROW_STRIDE;
      viewport.dispatchEvent(new dom.window.Event('scroll'));
    });

    await act(async () => {
      triggerRowResize(dom.container, `message-${500 - V1_TRACE_OVERSCAN}`, 500);
    });

    expect(viewport.scrollTop).toBe(500 * V1_TRACE_ROW_STRIDE + (500 - V1_TRACE_ROW_STRIDE));
  });

  it('does not recompute or re-render rows when parent re-renders with same messages', async () => {
    const messages = makeMessages(1000);

    await act(async () => {
      root.render(createElement(SessionTraceV1Messages, { messages }));
    });

    const rendersAfterMount = mockBubbleRenderCount;
    expect(rendersAfterMount).toBeGreaterThan(0);
    mockBubbleRenderCount = 0;

    await act(async () => {
      root.render(createElement(SessionTraceV1Messages, { messages }));
    });

    expect(mockBubbleRenderCount).toBe(0);
  });
});
