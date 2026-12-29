import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import {
  computeV1TraceMessageWindow,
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

function installDom() {
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  Object.assign(globalThis as unknown as Record<string, unknown>, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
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
