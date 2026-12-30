import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type * as ReactNamespace from 'react';
import type { Root } from 'react-dom/client';
import type * as CloudPresentationContextNamespace from '@/components/cloud-agent-next/assistant-ui/cloud-presentation-context';
import type { CloudMessagePresentation } from '@/components/cloud-agent-next/assistant-ui/presentation-types';
import type { StoredMessage } from '@/components/cloud-agent-next/types';
import {
  buildV1TraceRowOffsets,
  computeV1TraceMessageWindowFromOffsets,
  V1_TRACE_OVERSCAN,
  V1_TRACE_ROW_STRIDE,
  V1_TRACE_VIEWPORT_HEIGHT,
} from './SessionTraceV1MessagesWindow';
import type { SessionTraceV2Messages as SessionTraceV2MessagesComponent } from './SessionTraceV2Messages';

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

function triggerRowResize(container: HTMLElement, messageId: string, height: number) {
  const row = findRowByMessage(container, messageId);
  const entry: MockResizeObserverEntry = { target: row, contentRect: { height } };
  for (const observer of activeResizeObservers) {
    if (!observer.targets.has(row)) continue;
    observer.callback(
      [entry as unknown as ResizeObserverEntry],
      observer as unknown as ResizeObserver
    );
  }
}

function findRowByMessage(container: HTMLElement, messageId: string): HTMLElement {
  const row = Array.from(container.querySelectorAll('[data-testid="v2-trace-row"]')).find(
    node => node.querySelector(`[data-message-id="${messageId}"]`) !== null
  ) as HTMLElement | undefined;
  if (!row) throw new Error(`Missing mounted row ${messageId}`);
  return row;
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

let mockThreadRenderCount = 0;
let mockMessageRenderCount = 0;
let mockThreadMessageCounts: number[] = [];
let mockThreadGroupCounts: number[] = [];
let mockForceEmptyPresentation = false;
let mockPresentationCache = new WeakMap<StoredMessage, CloudMessagePresentation>();
const mockEmptyPresentation = { sources: [] } as unknown as CloudMessagePresentation;

function mockGetPresentation(message: StoredMessage): CloudMessagePresentation {
  if (mockForceEmptyPresentation) return mockEmptyPresentation;
  let presentation = mockPresentationCache.get(message);
  if (!presentation) {
    presentation = { sources: [message] } as unknown as CloudMessagePresentation;
    mockPresentationCache.set(message, presentation);
  }
  return presentation;
}

jest.mock('@/components/cloud-agent-next/assistant-ui/cloud-presentation-context', () => {
  const ReactModule = jest.requireActual('react') as typeof ReactNamespace;
  const CloudMessagePresentationContext = ReactModule.createContext({ sources: [] });
  return {
    CloudMessagePresentationContext,
    useCloudMessagePresentation: () => ReactModule.useContext(CloudMessagePresentationContext),
  };
});

jest.mock('@/components/cloud-agent-next/assistant-ui/CloudThread', () => {
  const ReactModule = jest.requireActual('react') as typeof ReactNamespace;
  const { CloudMessagePresentationContext } = jest.requireMock(
    '@/components/cloud-agent-next/assistant-ui/cloud-presentation-context'
  ) as typeof CloudPresentationContextNamespace;
  return {
    CloudReadOnlyThread: ({
      messages,
      messageGroups,
      messageComponent: MessageComponent,
    }: {
      messages: StoredMessage[];
      messageGroups?: StoredMessage[][];
      messageComponent?: React.ComponentType;
    }) => {
      mockThreadRenderCount += 1;
      mockThreadMessageCounts.push(messages.length);
      mockThreadGroupCounts.push(messageGroups?.length ?? 0);
      return ReactModule.createElement(
        'div',
        { 'data-testid': 'cloud-readonly-thread' },
        messages.map((message, index) =>
          ReactModule.createElement(
            CloudMessagePresentationContext.Provider,
            {
              key: message.info.id ?? `missing-${index}`,
              value: mockGetPresentation(message),
            },
            MessageComponent ? ReactModule.createElement(MessageComponent) : null
          )
        )
      );
    },
  };
});

jest.mock('@/components/cloud-agent-next/assistant-ui/CloudMessage', () => {
  const ReactModule = jest.requireActual('react') as typeof ReactNamespace;
  const { useCloudMessagePresentation } = jest.requireMock(
    '@/components/cloud-agent-next/assistant-ui/cloud-presentation-context'
  ) as typeof CloudPresentationContextNamespace;
  return {
    CloudMessage: () => {
      mockMessageRenderCount += 1;
      const presentation = useCloudMessagePresentation();
      const id = presentation.sources[0]?.info?.id ?? 'none';
      return ReactModule.createElement(
        'div',
        { 'data-testid': 'v2-message', 'data-message-id': id },
        id
      );
    },
  };
});

jest.mock('@/components/cloud-agent-next/MessageErrorBoundary', () => ({
  MessageErrorBoundary: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', { 'data-testid': 'v2-error-boundary' }, children),
}));

function makeMessages(count: number, prefix = 'message'): StoredMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    info: {
      id: `${prefix}-${index}`,
      role: 'assistant',
      providerID: 'provider',
      modelID: 'model',
    },
    parts: [],
  })) as unknown as StoredMessage[];
}

function makeUserMessage(id: string): StoredMessage {
  return {
    info: {
      id,
      role: 'user',
      model: { providerID: 'acme', modelID: 'pro' },
    },
    parts: [],
  } as unknown as StoredMessage;
}

const MAX_MOUNTED_ROWS =
  Math.ceil(V1_TRACE_VIEWPORT_HEIGHT / V1_TRACE_ROW_STRIDE) + 2 * V1_TRACE_OVERSCAN;

describe('SessionTraceV2Messages', () => {
  let SessionTraceV2Messages: typeof SessionTraceV2MessagesComponent;
  let root: Root;
  const getModelLabel = (message: StoredMessage) =>
    message.info.role === 'user' ? 'acme/pro' : null;

  beforeEach(async () => {
    mockThreadRenderCount = 0;
    mockMessageRenderCount = 0;
    mockThreadMessageCounts = [];
    mockThreadGroupCounts = [];
    mockForceEmptyPresentation = false;
    mockPresentationCache = new WeakMap<StoredMessage, CloudMessagePresentation>();
    const [{ createRoot }, messagesModule] = await Promise.all([
      import('react-dom/client'),
      import('./SessionTraceV2Messages'),
    ]);
    SessionTraceV2Messages = messagesModule.SessionTraceV2Messages;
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

  it('projects and mounts a viewport-bounded number of rows for a large transcript', async () => {
    const messages = makeMessages(1000);

    await act(async () => {
      root.render(createElement(SessionTraceV2Messages, { messages, getModelLabel }));
    });

    expect(mockThreadMessageCounts.at(-1)).toBeGreaterThan(0);
    expect(mockThreadMessageCounts.at(-1)).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);
    expect(mockThreadGroupCounts.at(-1)).toBe(mockThreadMessageCounts.at(-1));
    expect(mockThreadMessageCounts.at(-1)).toBeLessThan(messages.length);

    const mounted = dom.container.querySelectorAll('[data-testid="v2-message"]');
    expect(mounted.length).toBeGreaterThan(0);
    expect(mounted.length).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);
    expect(mounted.length).toBeLessThan(messages.length);
    expect(mockMessageRenderCount).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);
  });

  it('only reads message info for the mounted window when indexing rows', async () => {
    const messages = makeMessages(1000);
    const readsById = new Map<string, number>();
    for (const message of messages) {
      const id = message.info.id;
      Object.defineProperty(message.info, 'id', {
        configurable: true,
        enumerable: true,
        get() {
          readsById.set(id, (readsById.get(id) ?? 0) + 1);
          return id;
        },
      });
    }

    await act(async () => {
      root.render(createElement(SessionTraceV2Messages, { messages, getModelLabel }));
    });

    const offsets = buildV1TraceRowOffsets(messages.length, () => undefined);
    const layout = computeV1TraceMessageWindowFromOffsets(offsets, 0, V1_TRACE_VIEWPORT_HEIGHT);
    let nonWindowReads = 0;
    for (let index = 0; index < messages.length; index += 1) {
      if (index >= layout.start && index < layout.end) continue;
      nonWindowReads += readsById.get(`message-${index}`) ?? 0;
    }
    expect(layout.end - layout.start).toBeGreaterThan(0);
    expect(layout.end - layout.start).toBeLessThan(messages.length);
    expect(nonWindowReads).toBe(0);
    expect(Array.from(readsById.values()).length).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);
  });

  it('updates the mounted window on scroll and wraps each row in an error boundary', async () => {
    const messages = makeMessages(1000);

    await act(async () => {
      root.render(createElement(SessionTraceV2Messages, { messages, getModelLabel }));
    });

    const viewport = dom.container.querySelector(
      '[data-testid="v2-trace-messages-viewport"]'
    ) as HTMLElement;
    expect(viewport).not.toBeNull();

    await act(async () => {
      viewport.scrollTop = 500 * V1_TRACE_ROW_STRIDE;
      viewport.dispatchEvent(new dom.window.Event('scroll'));
    });

    const mountedIds = Array.from(dom.container.querySelectorAll('[data-testid="v2-message"]')).map(
      node => node.getAttribute('data-message-id')
    );
    expect(mountedIds).toContain(`message-${500 - V1_TRACE_OVERSCAN}`);
    expect(mountedIds.length).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);
    expect(mockThreadMessageCounts.at(-1)).toBeLessThanOrEqual(MAX_MOUNTED_ROWS);
    expect(dom.container.querySelectorAll('[data-testid="v2-error-boundary"]').length).toBe(
      mountedIds.length
    );
  });

  it('renders no thread when the transcript is empty', async () => {
    await act(async () => {
      root.render(createElement(SessionTraceV2Messages, { messages: [], getModelLabel }));
    });

    expect(mockThreadRenderCount).toBe(0);
    expect(dom.container.querySelector('[data-testid="cloud-readonly-thread"]')).toBeNull();
    expect(dom.container.querySelectorAll('[data-testid="v2-message"]').length).toBe(0);
  });

  it('renders the user Model label and tolerates missing presentation sources or ids', async () => {
    const userMessage = makeUserMessage('user-0');
    const missingIdMessage = makeUserMessage('unused');
    delete (missingIdMessage.info as { id?: string }).id;

    await act(async () => {
      root.render(
        createElement(SessionTraceV2Messages, {
          messages: [userMessage, missingIdMessage],
          getModelLabel,
        })
      );
    });

    const firstRow = findRowByMessage(dom.container, 'user-0');
    expect(firstRow.textContent).toContain('Model:');
    expect(firstRow.textContent).toContain('acme/pro');

    mockForceEmptyPresentation = true;
    await act(async () => {
      root.render(
        createElement(SessionTraceV2Messages, {
          messages: [makeMessages(1, 'empty-presentation')[0]!],
          getModelLabel,
        })
      );
    });
    expect(dom.container.querySelectorAll('[data-testid="v2-error-boundary"]').length).toBe(1);
    expect(dom.container.querySelectorAll('[data-testid="v2-message"]').length).toBe(1);
  });

  it('does not re-render on unchanged parent re-render and updates model labels in place', async () => {
    const messages = [makeUserMessage('user-0')];

    await act(async () => {
      root.render(createElement(SessionTraceV2Messages, { messages, getModelLabel }));
    });

    expect(SessionTraceV2Messages).toHaveProperty('$$typeof', Symbol.for('react.memo'));
    const threadRendersAfterMount = mockThreadRenderCount;
    const messageRendersAfterMount = mockMessageRenderCount;
    const firstRow = findRowByMessage(dom.container, 'user-0');
    mockThreadRenderCount = 0;
    mockMessageRenderCount = 0;

    await act(async () => {
      root.render(createElement(SessionTraceV2Messages, { messages, getModelLabel }));
    });

    expect(mockThreadRenderCount).toBe(0);
    expect(mockMessageRenderCount).toBe(0);
    expect(threadRendersAfterMount).toBeGreaterThan(0);
    expect(messageRendersAfterMount).toBeGreaterThan(0);

    const updatedGetModelLabel = () => 'acme/updated';
    await act(async () => {
      root.render(
        createElement(SessionTraceV2Messages, {
          messages,
          getModelLabel: updatedGetModelLabel,
        })
      );
    });

    const updatedRow = findRowByMessage(dom.container, 'user-0');
    expect(updatedRow.textContent).toContain('acme/updated');
    expect(updatedRow).toBe(firstRow);
    expect(mockThreadRenderCount).toBe(0);
  });

  it('keeps measured row heights and spacer offsets after the row unmounts', async () => {
    const messages = makeMessages(1000);

    await act(async () => {
      root.render(createElement(SessionTraceV2Messages, { messages, getModelLabel }));
    });

    const viewport = dom.container.querySelector(
      '[data-testid="v2-trace-messages-viewport"]'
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
      Array.from(dom.container.querySelectorAll('[data-testid="v2-message"]')).some(
        node => node.getAttribute('data-message-id') === 'message-500'
      )
    ).toBe(false);

    const topSpacer = dom.container.querySelector(
      '[data-testid="v2-trace-top-spacer"]'
    ) as HTMLElement;
    const bottomSpacer = dom.container.querySelector(
      '[data-testid="v2-trace-bottom-spacer"]'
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
        root.render(createElement(SessionTraceV2Messages, { messages, getModelLabel }));
      });

      const row0 = findRowByMessage(dom.container, 'message-0');
      const row1 = findRowByMessage(dom.container, 'message-1');
      const row2 = findRowByMessage(dom.container, 'message-2');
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
        '[data-testid="v2-trace-bottom-spacer"]'
      ) as HTMLElement;
      expect(parseFloat(bottomSpacer.style.height)).toBe(expectedLayout.bottomOffset);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('preserves the visible anchor when an overscan row above it changes height', async () => {
    const messages = makeMessages(1000);

    await act(async () => {
      root.render(createElement(SessionTraceV2Messages, { messages, getModelLabel }));
    });

    const viewport = dom.container.querySelector(
      '[data-testid="v2-trace-messages-viewport"]'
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

  it('resets scroll position and clears cached heights when the messages reference changes', async () => {
    const firstMessages = makeMessages(1000, 'message');
    const secondMessages = makeMessages(1000, 'message');

    await act(async () => {
      root.render(
        createElement(SessionTraceV2Messages, { messages: firstMessages, getModelLabel })
      );
    });

    await act(async () => {
      triggerRowResize(dom.container, 'message-0', 500);
    });

    const viewport = dom.container.querySelector(
      '[data-testid="v2-trace-messages-viewport"]'
    ) as HTMLElement;
    await act(async () => {
      viewport.scrollTop = 500 * V1_TRACE_ROW_STRIDE;
      viewport.dispatchEvent(new dom.window.Event('scroll'));
    });

    await act(async () => {
      root.render(
        createElement(SessionTraceV2Messages, { messages: secondMessages, getModelLabel })
      );
    });

    expect(viewport.scrollTop).toBe(0);
    const topSpacer = dom.container.querySelector(
      '[data-testid="v2-trace-top-spacer"]'
    ) as HTMLElement;
    const bottomSpacer = dom.container.querySelector(
      '[data-testid="v2-trace-bottom-spacer"]'
    ) as HTMLElement;
    const expectedOffsets = buildV1TraceRowOffsets(1000, () => undefined);
    const expectedLayout = computeV1TraceMessageWindowFromOffsets(
      expectedOffsets,
      0,
      V1_TRACE_VIEWPORT_HEIGHT
    );
    expect(parseFloat(topSpacer.style.height)).toBe(expectedLayout.topOffset);
    expect(parseFloat(bottomSpacer.style.height)).toBe(expectedLayout.bottomOffset);
  });

  it('re-registers retained rows under shifted index keys when messages changes', async () => {
    const messages = makeMessages(20);

    await act(async () => {
      root.render(createElement(SessionTraceV2Messages, { messages, getModelLabel }));
    });

    const prepended = makeMessages(1, 'prepended')[0]!;
    const nextMessages = [prepended, ...messages];
    await act(async () => {
      root.render(createElement(SessionTraceV2Messages, { messages: nextMessages, getModelLabel }));
    });

    await act(async () => {
      triggerRowResize(dom.container, 'message-5', 500);
    });

    const expectedOffsets = buildV1TraceRowOffsets(nextMessages.length, index =>
      index === 6 ? 500 : undefined
    );
    const viewport = dom.container.querySelector(
      '[data-testid="v2-trace-messages-viewport"]'
    ) as HTMLElement;
    await act(async () => {
      viewport.scrollTop = expectedOffsets[11] ?? 0;
      viewport.dispatchEvent(new dom.window.Event('scroll'));
    });

    // Scrolling to the row-11 window places its overscan boundary at index 7,
    // so the top spacer includes the measured height registered for shifted
    // index 6 rather than falling back to the default stride.
    const expectedLayout = computeV1TraceMessageWindowFromOffsets(
      expectedOffsets,
      viewport.scrollTop,
      V1_TRACE_VIEWPORT_HEIGHT
    );
    expect(expectedLayout.start).toBe(7);
    const topSpacer = dom.container.querySelector(
      '[data-testid="v2-trace-top-spacer"]'
    ) as HTMLElement;
    expect(parseFloat(topSpacer.style.height)).toBe(expectedLayout.topOffset);
    expect(parseFloat(topSpacer.style.height)).toBe(6 * V1_TRACE_ROW_STRIDE + 500);
  });

  it('keeps row padding stable and only removes it for the final transcript message', async () => {
    const messages = makeMessages(1000);

    await act(async () => {
      root.render(createElement(SessionTraceV2Messages, { messages, getModelLabel }));
    });

    const initialRows = Array.from(
      dom.container.querySelectorAll('[data-testid="v2-trace-row"]')
    ) as HTMLElement[];
    expect(initialRows.length).toBeGreaterThan(0);
    for (const row of initialRows) {
      expect(row.className).toContain('pb-2');
    }

    const viewport = dom.container.querySelector(
      '[data-testid="v2-trace-messages-viewport"]'
    ) as HTMLElement;
    await act(async () => {
      viewport.scrollTop = messages.length * V1_TRACE_ROW_STRIDE;
      viewport.dispatchEvent(new dom.window.Event('scroll'));
    });

    const finalRow = findRowByMessage(dom.container, 'message-999');
    expect(finalRow.className).not.toContain('pb-2');
    const otherRows = Array.from(
      dom.container.querySelectorAll('[data-testid="v2-trace-row"]')
    ).filter(row => row !== finalRow);
    expect(otherRows.length).toBeGreaterThan(0);
    for (const row of otherRows) {
      expect(row.className).toContain('pb-2');
    }
  });

  it('does not re-render retained rows when the scroll window shifts', async () => {
    const messages = makeMessages(1000);

    await act(async () => {
      root.render(createElement(SessionTraceV2Messages, { messages, getModelLabel }));
    });

    const offsets = buildV1TraceRowOffsets(messages.length, () => undefined);
    const initialLayout = computeV1TraceMessageWindowFromOffsets(
      offsets,
      0,
      V1_TRACE_VIEWPORT_HEIGHT
    );
    const viewport = dom.container.querySelector(
      '[data-testid="v2-trace-messages-viewport"]'
    ) as HTMLElement;
    mockMessageRenderCount = 0;

    await act(async () => {
      viewport.scrollTop = 2 * V1_TRACE_ROW_STRIDE;
      viewport.dispatchEvent(new dom.window.Event('scroll'));
    });

    const nextLayout = computeV1TraceMessageWindowFromOffsets(
      offsets,
      viewport.scrollTop,
      V1_TRACE_VIEWPORT_HEIGHT
    );
    const retained = Math.max(
      0,
      Math.min(initialLayout.end, nextLayout.end) - Math.max(initialLayout.start, nextLayout.start)
    );
    const newlyMounted = nextLayout.end - nextLayout.start - retained;
    expect(retained).toBeGreaterThan(0);
    expect(newlyMounted).toBeGreaterThan(0);
    expect(mockMessageRenderCount).toBe(newlyMounted);
  });

  it('registers rows mounted in shifted windows under their transcript index keys', async () => {
    const messages = makeMessages(1000);

    await act(async () => {
      root.render(createElement(SessionTraceV2Messages, { messages, getModelLabel }));
    });

    const viewport = dom.container.querySelector(
      '[data-testid="v2-trace-messages-viewport"]'
    ) as HTMLElement;

    await act(async () => {
      viewport.scrollTop = 500 * V1_TRACE_ROW_STRIDE;
      viewport.dispatchEvent(new dom.window.Event('scroll'));
    });
    await act(async () => {
      triggerRowResize(dom.container, 'message-500', 2000);
    });

    const offsetsAfterFirstResize = buildV1TraceRowOffsets(1000, index =>
      index === 500 ? 2000 : undefined
    );
    await act(async () => {
      viewport.scrollTop = offsetsAfterFirstResize[600] ?? 600 * V1_TRACE_ROW_STRIDE;
      viewport.dispatchEvent(new dom.window.Event('scroll'));
    });
    await act(async () => {
      triggerRowResize(dom.container, 'message-600', 3000);
    });

    const expectedOffsets = buildV1TraceRowOffsets(1000, index => {
      if (index === 500) return 2000;
      if (index === 600) return 3000;
      return undefined;
    });
    const expectedLayout = computeV1TraceMessageWindowFromOffsets(
      expectedOffsets,
      viewport.scrollTop,
      V1_TRACE_VIEWPORT_HEIGHT
    );
    const topSpacer = dom.container.querySelector(
      '[data-testid="v2-trace-top-spacer"]'
    ) as HTMLElement;
    const bottomSpacer = dom.container.querySelector(
      '[data-testid="v2-trace-bottom-spacer"]'
    ) as HTMLElement;
    expect(parseFloat(topSpacer.style.height)).toBe(expectedLayout.topOffset);
    expect(parseFloat(bottomSpacer.style.height)).toBe(expectedLayout.bottomOffset);
  });
});
