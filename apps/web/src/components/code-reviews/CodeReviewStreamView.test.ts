import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { QueryClient, QueryClientProvider as ReactQueryProvider } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import type { inferRouterOutputs } from '@trpc/server';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps, type ReactNode } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { CloudAgentEvent } from '@/lib/cloud-agent-next/event-types';
import type {
  ConnectionState,
  createWebSocketManager,
  WebSocketManagerConfig,
} from '@/lib/cloud-agent-next/websocket-manager';
import type * as Constants from '@kilocode/web-shared/lib/constants';
import type { RootRouter } from '@/routers/root-router';
import type { CodeReviewStreamView as CodeReviewStreamViewComponent } from './CodeReviewStreamView';
import type { fetchStreamTicket } from './fetch-stream-ticket';
import {
  UtsBrowserStatusContext,
  type UtsBrowserStatus,
} from '@/components/auth/uts-browser-status-context';

type ReviewInput = {
  reviewId: string;
  attemptId?: string;
  cursor?: string;
  includeStreamInfo?: boolean;
};
type ReviewOutputs = inferRouterOutputs<RootRouter>['codeReviews'];
type StreamInfo = ReviewOutputs['getReviewStreamInfo'];
type SessionMessages = ReviewOutputs['getSessionMessages'];
type ViewProps = ComponentProps<typeof CodeReviewStreamViewComponent>;
type Socket = {
  config: WebSocketManagerConfig;
  manager: ReturnType<typeof createWebSocketManager>;
};

const reviewId = '00000000-0000-4000-8000-000000000001';
const organizationId = '00000000-0000-4000-8000-000000000002';
const previousAttemptId = '00000000-0000-4000-8000-000000000003';
const currentAttemptId = '00000000-0000-4000-8000-000000000004';
const runtimeId = 'agent-current';
const timestamp = '2026-08-29T00:00:00.000Z';
const attempts: NonNullable<ViewProps['attempts']> = [
  {
    id: previousAttemptId,
    attempt_number: 1,
    retry_reason: null,
    session_id: 'agent-previous',
    cli_session_id: 'ses-previous',
    status: 'completed',
    error_message: null,
    terminal_reason: null,
  },
  {
    id: currentAttemptId,
    attempt_number: 2,
    retry_reason: 'manual_retry',
    session_id: runtimeId,
    cli_session_id: null,
    status: 'running',
    error_message: null,
    terminal_reason: null,
  },
];

const mockGetStreamInfo = jest.fn<(input: ReviewInput) => Promise<StreamInfo>>();
const mockGetMessages = jest.fn<(input: ReviewInput) => Promise<SessionMessages>>();
const mockFetchStreamTicket = jest.fn<typeof fetchStreamTicket>();
const mockCreateWebSocketManager = jest.fn<typeof createWebSocketManager>();
const mockOnComplete = jest.fn<() => void>();
const mockOnStatusChange = jest.fn<(status: string) => void>();
const mockSockets: Socket[] = [];
let mockSearchParams = new URLSearchParams();
const mockRouter = {
  replace: jest.fn((url: string) => {
    mockSearchParams = new URL(url, 'http://localhost/').searchParams;
  }),
};
const mockHistoryReplaceState =
  jest.fn<(state: unknown, title: string, url?: string | URL | null) => void>();

const streamInfoQueryPath = ['codeReviews', 'getReviewStreamInfo'];
const sessionMessagesQueryPath = ['codeReviews', 'getSessionMessages'];

const mockTrpc = {
  codeReviews: {
    getReviewStreamInfo: {
      queryKey: (input: ReviewInput) => [streamInfoQueryPath, { input, type: 'query' as const }],
      queryOptions: (input: ReviewInput) => ({
        queryKey: mockTrpc.codeReviews.getReviewStreamInfo.queryKey(input),
        queryFn: () => mockGetStreamInfo(input),
      }),
    },
    getSessionMessages: {
      queryKey: (input: ReviewInput) => [
        sessionMessagesQueryPath,
        { input, type: 'query' as const },
      ],
      queryOptions: (input: ReviewInput) => ({
        queryKey: mockTrpc.codeReviews.getSessionMessages.queryKey(input),
        queryFn: () => mockGetMessages(input),
      }),
    },
  },
};

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));

jest.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
  usePathname: () => '/code-reviews/review',
  useSearchParams: () => mockSearchParams,
}));

jest.mock('@/lib/cloud-agent-next/websocket-manager', () => ({
  createWebSocketManager: (config: WebSocketManagerConfig) => mockCreateWebSocketManager(config),
}));

jest.mock('./fetch-stream-ticket', () => ({
  fetchStreamTicket: (
    sessionId: string,
    organizationId?: string,
    options?: { signal?: AbortSignal }
  ) => mockFetchStreamTicket(sessionId, organizationId, options),
}));

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual<typeof Constants>('@kilocode/web-shared/lib/constants'),
  CLOUD_AGENT_NEXT_WS_URL: 'http://localhost:8787',
}));

jest.mock('@/components/ui/select', () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    children: ReactNode;
  }) =>
    createElement(
      'select',
      {
        'aria-label': 'Select session attempt',
        value,
        onChange: (event: React.ChangeEvent<HTMLSelectElement>) =>
          onValueChange(event.currentTarget.value),
      },
      children
    ),
  SelectContent: ({ children }: { children: ReactNode }) => children,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) =>
    createElement('option', { value }, children),
  SelectTrigger: () => null,
  SelectValue: () => null,
}));

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> & { location: URL }
  ) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { setTimeout, clearTimeout, location: new URL('http://localhost/') }
  );
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  if (!window.history) {
    let state: unknown = null;
    Object.defineProperty(window, 'history', {
      configurable: true,
      writable: true,
      value: {
        get state() {
          return state;
        },
        replaceState(nextState: unknown) {
          state = nextState;
        },
        pushState(nextState: unknown) {
          state = nextState;
        },
      },
    });
  }
  const globals = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLSelectElement: window.HTMLSelectElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  return {
    container,
    window,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function streamInfo(overrides: Partial<Extract<StreamInfo, { success: true }>> = {}): StreamInfo {
  return {
    success: true,
    cloudAgentSessionId: runtimeId,
    organizationId,
    status: 'running',
    agentVersion: 'v2',
    ...overrides,
  };
}

function transcript(...messages: string[]): Extract<SessionMessages, { success: true }> {
  return {
    success: true,
    entries: messages.map((message, index) => ({
      key: `part-${index}`,
      timestamp,
      message,
      eventType: 'text',
    })),
  };
}

type StreamMetadata = {
  cloudAgentSessionId: string | null;
  organizationId?: string;
  status: string;
  agentVersion: string;
};

function streamMetadata(
  overrides: Partial<Omit<Extract<StreamInfo, { success: true }>, 'success'>> = {}
): StreamMetadata {
  return {
    cloudAgentSessionId: runtimeId,
    organizationId,
    status: 'running',
    agentVersion: 'v2',
    ...overrides,
  };
}

type SessionMessagesWithStreamInfo = Extract<SessionMessages, { success: true }> & {
  streamInfo?: StreamMetadata;
};

function orgTranscript(
  metadata: Partial<Omit<Extract<StreamInfo, { success: true }>, 'success'>>,
  ...messages: string[]
): SessionMessagesWithStreamInfo {
  return { ...transcript(...messages), streamInfo: streamMetadata(metadata) };
}

let eventId = 0;

function streamEvent(
  streamEventType: string,
  data: unknown = {},
  executionId = 'exec-current'
): CloudAgentEvent {
  return {
    eventId: ++eventId,
    executionId,
    sessionId: runtimeId,
    streamEventType,
    timestamp,
    data,
  };
}

function textPart(text: string): CloudAgentEvent {
  return streamEvent('kilocode', {
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'prt-current',
        sessionID: 'ses-current',
        messageID: 'msg-current',
        type: 'text',
        text,
        time: { start: Date.parse(timestamp) },
      },
    },
  });
}

async function advanceTime(milliseconds: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(milliseconds);
  });
  await act(async () => {
    await jest.advanceTimersByTimeAsync(1);
  });
}

async function settle(action: () => void) {
  await act(async () => {
    action();
  });
  await advanceTime(1);
  await advanceTime(1);
}

describe('CodeReviewStreamView', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let queryClient: QueryClient;
  let QueryClientProvider: typeof ReactQueryProvider;
  let createRoot: typeof createReactRoot;
  let CodeReviewStreamView: typeof CodeReviewStreamViewComponent;
  let props: ViewProps;
  let committedText: string[];
  let browserStatus: UtsBrowserStatus | null;

  function authenticatedStatus(overrides: Partial<UtsBrowserStatus> = {}): UtsBrowserStatus {
    return {
      status: 'authenticated',
      family: 'uts',
      isNewUser: false,
      viewerAttempt: null,
      checkSettled: true,
      seedRetired: true,
      viewerRetained: true,
      identityReset: 0,
      viewerSession: 'session-a',
      viewerUser: {
        id: '00000000-0000-4000-8000-000000000011',
      } as unknown as NonNullable<UtsBrowserStatus['viewerUser']>,
      ...overrides,
    };
  }

  async function renderView(
    nextProps: Partial<ViewProps> = {},
    nextStatus?: UtsBrowserStatus | null
  ) {
    props = { ...props, ...nextProps };
    if (nextStatus !== undefined) browserStatus = nextStatus;
    const content = createElement(
      React.Profiler,
      { id: 'review-stream', onRender: () => committedText.push(text()) },
      createElement(CodeReviewStreamView, props)
    );
    const queryContent = createElement(QueryClientProvider, { client: queryClient }, content);
    await settle(() =>
      root.render(
        browserStatus
          ? createElement(UtsBrowserStatusContext.Provider, { value: browserStatus }, queryContent)
          : queryContent
      )
    );
  }

  function dispatchStorage(
    key: string | null,
    newValue: string | null,
    storageArea: Storage | null = null
  ) {
    const event = new dom.window.Event('storage');
    Object.assign(event, { key, newValue, storageArea });
    dom.window.dispatchEvent(event);
  }

  function dispatchPageShow(persisted: boolean) {
    const event = new dom.window.Event('pageshow');
    Object.assign(event, { persisted });
    dom.window.dispatchEvent(event);
  }

  function text() {
    return dom.container.textContent ?? '';
  }

  function status() {
    return dom.container.querySelector('[data-slot="badge"]')?.textContent?.trim();
  }

  function socket() {
    const current = mockSockets.at(-1);
    if (!current) throw new Error('WebSocket manager missing');
    return current;
  }

  async function navigateToAttempt(attemptId: string) {
    mockSearchParams = new URLSearchParams({ attemptId });
    await renderView();
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    eventId = 0;
    committedText = [];
    browserStatus = null;
    mockSockets.length = 0;
    mockSearchParams = new URLSearchParams();
    mockGetStreamInfo.mockReset().mockResolvedValue(streamInfo());
    mockGetMessages.mockReset().mockResolvedValue(transcript());
    mockFetchStreamTicket
      .mockReset()
      .mockResolvedValue({ ticket: 'test-ticket', expiresAt: 123456 });
    mockCreateWebSocketManager.mockReset().mockImplementation(config => {
      let state: ConnectionState = { status: 'disconnected' };
      const manager = {
        connect: jest.fn(() => {
          state = { status: 'connected', executionId: 'exec-current' };
          config.onStateChange(state);
        }),
        disconnect: jest.fn(() => {
          state = { status: 'disconnected' };
          config.onStateChange(state);
        }),
        getState: () => state,
      };
      mockSockets.push({ config, manager });
      return manager;
    });
    dom = installDom();
    mockHistoryReplaceState.mockReset();
    const nativeReplaceState = dom.window.history.replaceState;
    mockHistoryReplaceState.mockImplementation(
      (state: unknown, title: string, url?: string | URL | null) => {
        if (url != null) {
          mockSearchParams = new URL(String(url), 'https://example.test/').searchParams;
        }
        try {
          nativeReplaceState?.call(dom.window.history, state, title, url ?? null);
        } catch {
          // linkedom does not always support updating location through history.
        }
      }
    );
    Object.defineProperty(dom.window.history, 'replaceState', {
      configurable: true,
      writable: true,
      value: mockHistoryReplaceState,
    });
    const reactQuery = await import('@tanstack/react-query');
    expect(reactQuery.isServer).toBe(false);
    QueryClientProvider = reactQuery.QueryClientProvider;
    queryClient = new reactQuery.QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    ({ createRoot } = await import('react-dom/client'));
    ({ CodeReviewStreamView } = await import('./CodeReviewStreamView'));
    root = createRoot(dom.container);
    props = { reviewId, onComplete: mockOnComplete };
  });

  afterEach(() => {
    try {
      act(() => root?.unmount());
      queryClient?.clear();
    } finally {
      try {
        dom?.cleanup();
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    }
  });

  it('wraps the full session identifier instead of hiding it behind an ellipsis', async () => {
    const sessionId = `agent_${'0123456789abcdef'.repeat(4)}`;
    mockGetStreamInfo.mockResolvedValue(streamInfo({ cloudAgentSessionId: sessionId }));
    await renderView();

    const identifier = dom.container.querySelector(`[title="${sessionId}"]`);
    expect(identifier?.textContent).toBe(sessionId);
    expect(identifier?.classList.contains('truncate')).toBe(false);
    expect(identifier?.classList.contains('break-all')).toBe(true);
  });

  it('exposes status and transcript live regions for streaming updates', async () => {
    await renderView();

    const statusBadge = dom.container.querySelector('[data-slot="badge"]');
    expect(statusBadge?.textContent?.trim()).toBe('Running');
    expect(statusBadge?.getAttribute('role')).toBe('status');
    expect(statusBadge?.getAttribute('aria-live')).toBe('polite');

    const log = dom.container.querySelector('[role="log"]');
    expect(log).not.toBeNull();
    expect(log?.getAttribute('aria-live')).toBe('polite');
    expect(log?.textContent).toContain('Waiting for events...');
  });

  it.each(['live', 'stored'])('renders full multiline %s responses', async source => {
    const message = `${'Inspecting the changes. '.repeat(20)}\nFinal finding on its own line.`;
    if (source === 'live') {
      mockGetStreamInfo.mockResolvedValue(streamInfo({ organizationId: undefined }));
    } else {
      mockGetStreamInfo.mockResolvedValue(streamInfo({ status: 'completed' }));
      mockGetMessages.mockResolvedValue(transcript(message));
    }
    await renderView();
    if (source === 'live') {
      await settle(() => socket().config.onEvent(textPart(message)));
    }

    const response = Array.from(dom.container.querySelectorAll('span')).find(
      element => element.textContent === message
    );
    expect(response).toBeDefined();
    expect(response?.classList.contains('whitespace-pre-wrap')).toBe(true);
    expect(response?.classList.contains('min-w-0')).toBe(true);
  });

  it('batches rapid live stream events into a single committed transcript update', async () => {
    mockGetStreamInfo.mockResolvedValue(streamInfo({ organizationId: undefined }));
    await renderView();
    const live = socket();
    committedText.length = 0;

    await act(async () => {
      live.config.onEvent(streamEvent('started'));
    });
    await act(async () => {
      live.config.onEvent(textPart('Batched stream message.'));
    });

    expect(text()).not.toContain('Batched stream message.');
    await advanceTime(1);
    expect(text()).toContain('Execution started');
    expect(text()).toContain('Batched stream message.');
    expect(committedText.some(snapshot => snapshot.includes('Batched stream message.'))).toBe(true);
    expect(
      committedText.some(
        snapshot =>
          snapshot.includes('Execution started') && !snapshot.includes('Batched stream message.')
      )
    ).toBe(false);
  });

  it('forwards transcript cursors and merges incremental deltas into the cached transcript', async () => {
    const initial: SessionMessages = {
      success: true,
      entries: [
        {
          timestamp,
          message: 'Initial progress.',
          eventType: 'text',
        },
      ],
      nextCursor: 'v1:1:initial',
    };
    const incremental: SessionMessages = {
      success: true,
      entries: [
        {
          timestamp,
          message: 'Incremental progress.',
          eventType: 'text',
        },
      ],
      incremental: true,
      fromIndex: 1,
      nextCursor: 'v1:2:incremental',
    };
    mockGetMessages.mockResolvedValueOnce(initial).mockResolvedValueOnce(incremental);

    await renderView();
    expect(text()).toContain('Initial progress.');
    expect(mockGetMessages).toHaveBeenLastCalledWith({
      reviewId,
      attemptId: undefined,
      includeStreamInfo: true,
    });

    await advanceTime(2000);
    expect(mockGetMessages).toHaveBeenLastCalledWith({
      reviewId,
      attemptId: undefined,
      includeStreamInfo: true,
      cursor: 'v1:1:initial',
    });
    expect(text()).toContain('Initial progress.');
    expect(text()).toContain('Incremental progress.');
    const cached = queryClient.getQueryData<SessionMessages>(
      mockTrpc.codeReviews.getSessionMessages.queryOptions({
        reviewId,
        attemptId: undefined,
        includeStreamInfo: true,
      }).queryKey
    );
    expect(cached).toMatchObject({
      success: true,
      nextCursor: 'v1:2:incremental',
      entries: [
        expect.objectContaining({ message: 'Initial progress.' }),
        expect.objectContaining({ message: 'Incremental progress.' }),
      ],
    });
  });

  it('replaces running organization snapshots every 2000 ms without requesting a bot-owner ticket', async () => {
    let snapshot = transcript('Inspecting changed files.', 'Temporary progress row.');
    mockGetMessages.mockImplementation(async () => snapshot);
    await renderView();
    expect(status()).toBe('Running');
    expect(text()).toContain('Inspecting changed files.');
    expect(text()).toContain('Temporary progress row.');
    expect(text()).toContain('Live');

    snapshot = transcript('Found a nullability regression.');
    await advanceTime(2000);
    expect(text()).toContain('Found a nullability regression.');
    expect(text()).not.toContain('Inspecting changed files.');
    expect(text()).not.toContain('Temporary progress row.');
    expect(mockGetMessages).toHaveBeenCalledTimes(2);
    // Active organization reviews receive stream metadata from the transcript poll.
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(1);

    snapshot = transcript();
    await advanceTime(2000);
    expect(text()).toContain('Found a nullability regression.');
    expect(text()).not.toContain('Waiting for events');

    snapshot = transcript('Checking the remaining files.');
    await advanceTime(4000);
    expect(text()).toContain('Checking the remaining files.');
    expect(status()).toBe('Running');
    expect(mockGetMessages).toHaveBeenCalledWith({
      reviewId,
      attemptId: undefined,
      includeStreamInfo: true,
    });
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(1);
    expect(mockFetchStreamTicket).not.toHaveBeenCalled();
    expect(mockCreateWebSocketManager).not.toHaveBeenCalled();
    expect(mockOnComplete).not.toHaveBeenCalled();
  });

  it('refetches persisted history after partial organization progress and stops terminal polling', async () => {
    const terminalStatus = Promise.withResolvers<SessionMessages>();
    mockGetMessages
      .mockResolvedValueOnce(orgTranscript({}, 'Partial organization progress.'))
      .mockReturnValueOnce(terminalStatus.promise);
    await renderView();
    expect(text()).toContain('Partial organization progress.');
    await advanceTime(2000);
    expect(status()).toBe('Running');
    const liveRequests = mockGetMessages.mock.calls.length;

    const completed = orgTranscript({ status: 'completed' });
    mockGetMessages.mockResolvedValue(completed);
    await settle(() => terminalStatus.resolve(completed));
    expect(status()).toBe('Complete');
    expect(text()).toContain('Session Log');
    expect(text()).toContain('Partial organization progress.');
    expect(text()).not.toContain('No session logs available.');
    expect(text()).not.toContain('Final verdict.');
    expect(text()).not.toContain('Live');
    expect(mockGetMessages.mock.calls.length).toBeGreaterThan(liveRequests);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(1);
    expect(mockOnComplete).toHaveBeenCalledTimes(1);

    mockGetMessages.mockResolvedValueOnce({
      success: false,
      error: 'Transcript is syncing.',
      streamInfo: streamMetadata({ status: 'completed' }),
    });
    await advanceTime(2000);
    expect(text()).toContain('Transcript is syncing.');
    mockGetMessages.mockResolvedValue(
      orgTranscript({ status: 'completed' }, 'Persisted organization assessment.', 'Final verdict.')
    );
    await advanceTime(2000);
    expect(text()).toContain('Final verdict.');
    expect(text()).not.toContain('Transcript is syncing.');
    await advanceTime(8000);
    const requests = [mockGetStreamInfo.mock.calls.length, mockGetMessages.mock.calls.length];
    mockGetMessages.mockResolvedValue(
      orgTranscript({ status: 'completed' }, 'Unexpected post-terminal update.')
    );
    await advanceTime(6000);
    expect([mockGetStreamInfo.mock.calls.length, mockGetMessages.mock.calls.length]).toEqual(
      requests
    );
    expect(text()).toContain('Persisted organization assessment.');
    expect(text()).not.toContain('Unexpected post-terminal update.');
    expect(mockFetchStreamTicket).not.toHaveBeenCalled();
  });

  it('pauses personal stream status polling while the live socket is healthy and resumes on disconnects or errors', async () => {
    mockGetStreamInfo.mockResolvedValue(streamInfo({ organizationId: undefined }));
    await renderView();
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(1);
    await advanceTime(10_000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(1);

    await settle(() =>
      socket().config.onStateChange?.({ status: 'reconnecting', lastEventId: 0, attempt: 1 })
    );
    await advanceTime(2000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(2);

    await settle(() =>
      socket().config.onStateChange?.({ status: 'connected', executionId: 'exec-current' })
    );
    await advanceTime(6000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(2);

    await settle(() =>
      socket().config.onError?.({
        type: 'error',
        code: 'WS_INTERNAL_ERROR',
        message: 'Live transport failed.',
      })
    );
    await advanceTime(2000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(3);
  });

  it('keeps polling after a stream completion event until the authoritative status is terminal', async () => {
    mockGetStreamInfo.mockResolvedValue(streamInfo({ organizationId: undefined }));
    await renderView();
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(1);
    await advanceTime(6000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(1);

    await settle(() => socket().config.onEvent(streamEvent('complete')));
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(2);
    await advanceTime(2000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(3);
    await advanceTime(2000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(4);
    expect(status()).toBe('Running');

    mockGetStreamInfo.mockResolvedValue(
      streamInfo({ organizationId: undefined, status: 'completed' })
    );
    mockGetMessages.mockResolvedValue(transcript('Persisted personal assessment.'));
    await advanceTime(2000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(5);
    expect(status()).toBe('Complete');
    expect(mockOnComplete).toHaveBeenCalledTimes(1);
    await advanceTime(10_000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(5);
  });

  it('backs off personal stream status polling on failed payloads and query errors', async () => {
    mockGetStreamInfo.mockResolvedValue(streamInfo({ organizationId: undefined }));
    await renderView();
    await settle(() => socket().config.onStateChange?.({ status: 'disconnected' }));

    mockGetStreamInfo.mockResolvedValueOnce({
      success: false,
      error: 'Temporary stream status failure.',
    });
    await advanceTime(2000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(2);
    await advanceTime(2000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(2);
    await advanceTime(2000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(3);

    await settle(() => socket().config.onStateChange?.({ status: 'disconnected' }));

    mockGetStreamInfo.mockRejectedValueOnce(
      TRPCClientError.from<RootRouter>({
        error: {
          code: -32000,
          message: 'Temporary stream query failure.',
          data: { code: 'BAD_REQUEST', httpStatus: 400 },
        },
      })
    );
    await advanceTime(2000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(4);
    await advanceTime(2000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(4);
    await advanceTime(2000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(5);
    await advanceTime(2000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(6);
  });

  it('renders canonical personal text, survives replayed completion, and reconciles authoritative completion', async () => {
    const running = streamInfo({ organizationId: undefined });
    mockGetStreamInfo.mockResolvedValue(running);
    await renderView();
    expect(mockFetchStreamTicket).toHaveBeenCalledWith(runtimeId, undefined, {
      signal: expect.any(AbortSignal),
    });
    const live = socket();
    await settle(() => live.config.onEvent(textPart('Draft assessment.')));
    expect(text()).toContain('Draft assessment.');
    expect(status()).toBe('Running');
    expect(mockGetMessages).not.toHaveBeenCalled();

    for (const type of ['complete', 'interrupted']) {
      const authoritativeStatus = Promise.withResolvers<StreamInfo>();
      const requests = mockGetStreamInfo.mock.calls.length;
      mockGetStreamInfo.mockReturnValueOnce(authoritativeStatus.promise);
      await settle(() => live.config.onEvent(streamEvent(type, {}, 'exec-previous')));
      expect(mockGetStreamInfo).toHaveBeenCalledTimes(requests + 1);
      expect(status()).toBe('Running');
      expect(live.manager.disconnect).not.toHaveBeenCalled();
      await settle(() => authoritativeStatus.resolve(running));
      expect(status()).toBe('Running');
      expect(text()).toContain('Draft assessment.');
      expect(live.manager.disconnect).not.toHaveBeenCalled();
      expect(mockOnComplete).not.toHaveBeenCalled();
    }

    await settle(() => live.config.onEvent(textPart('Current execution is still reviewing.')));
    expect(text()).toContain('Current execution is still reviewing.');
    expect(text()).not.toContain('Draft assessment.');
    expect(text()).toContain('Live');
    expect(mockCreateWebSocketManager).toHaveBeenCalledTimes(1);
    expect(mockGetMessages).not.toHaveBeenCalled();

    mockGetStreamInfo.mockResolvedValue(
      streamInfo({ organizationId: undefined, status: 'completed' })
    );
    mockGetMessages.mockResolvedValue(
      transcript('Persisted personal assessment.', 'Final personal verdict.')
    );
    await settle(() => live.config.onEvent(streamEvent('complete')));
    expect(status()).toBe('Complete');
    expect(text()).toContain('Persisted personal assessment.');
    expect(text()).toContain('Final personal verdict.');
    expect(text()).not.toContain('Current execution is still reviewing.');
    expect(text()).not.toContain('Live');
    expect(live.manager.disconnect).toHaveBeenCalled();
    expect(mockOnComplete).toHaveBeenCalledTimes(1);
    const requests = mockGetStreamInfo.mock.calls.length;
    await advanceTime(6000);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(requests);
    expect(mockCreateWebSocketManager).toHaveBeenCalledTimes(1);
    expect(text()).toContain('Persisted personal assessment.');
  });

  it.each([true, false])(
    'preserves personal text across empty reconciliation responses (ingest recovers: %s)',
    async recovers => {
      mockGetStreamInfo.mockResolvedValue(streamInfo({ organizationId: undefined }));
      await renderView();
      const live = socket();
      await settle(() => live.config.onEvent(textPart('Live personal assessment.')));
      mockGetStreamInfo.mockResolvedValue(
        streamInfo({ organizationId: undefined, status: 'completed' })
      );
      await settle(() => live.config.onEvent(streamEvent('complete')));
      expect(status()).toBe('Complete');
      expect(mockGetMessages).toHaveBeenCalled();
      expect(text()).toContain('Live personal assessment.');
      expect(text()).not.toContain('No session logs available.');
      expect(live.manager.disconnect).toHaveBeenCalled();

      await advanceTime(2000);
      expect(text()).toContain('Live personal assessment.');
      if (recovers) {
        mockGetMessages.mockResolvedValue(transcript('Persisted personal assessment.'));
        await advanceTime(2000);
        expect(text()).toContain('Persisted personal assessment.');
        expect(text()).not.toContain('Live personal assessment.');
        mockGetMessages.mockResolvedValue(transcript());
      }
      await advanceTime(12_000);
      expect(text()).toContain(
        recovers ? 'Persisted personal assessment.' : 'Live personal assessment.'
      );
      const requests = mockGetMessages.mock.calls.length;
      await advanceTime(6000);
      expect(mockGetMessages).toHaveBeenCalledTimes(requests);
    }
  );

  it('shows transcript errors, then hides revoked data and stops polling', async () => {
    mockGetMessages.mockResolvedValue(transcript('Organization-only transcript.'));
    await renderView();
    expect(text()).toContain('Organization-only transcript.');
    expect(status()).toBe('Running');

    mockGetMessages.mockResolvedValueOnce({
      success: false,
      error: 'Review transcript unavailable.',
    });
    await advanceTime(2000);
    expect(text()).toContain('Review transcript unavailable.');
    expect(mockOnComplete).not.toHaveBeenCalled();

    await advanceTime(4000);
    expect(text()).toContain('Organization-only transcript.');
    expect(text()).not.toContain('Review transcript unavailable.');
    expect(status()).toBe('Running');
    mockGetMessages.mockResolvedValue(transcript());
    await advanceTime(2000);
    expect(text()).toContain('Organization-only transcript.');

    mockGetMessages.mockRejectedValue(
      TRPCClientError.from<RootRouter>({
        error: {
          code: -32003,
          message: 'Organization membership revoked.',
          data: { code: 'FORBIDDEN', httpStatus: 403 },
        },
      })
    );
    await advanceTime(6000);
    expect(text()).toContain('Organization membership revoked.');
    expect(text()).not.toContain('Organization-only transcript.');
    expect(text()).not.toContain(runtimeId);
    const requests = [mockGetStreamInfo.mock.calls.length, mockGetMessages.mock.calls.length];
    await advanceTime(6000);
    expect([mockGetStreamInfo.mock.calls.length, mockGetMessages.mock.calls.length]).toEqual(
      requests
    );
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(1);
    expect(text()).not.toContain('Organization-only transcript.');
    expect(mockFetchStreamTicket).not.toHaveBeenCalled();
    expect(mockOnComplete).not.toHaveBeenCalled();
  });

  it('keeps attempt selection available when a historical transcript fails', async () => {
    mockSearchParams = new URLSearchParams({ attemptId: previousAttemptId });
    mockGetStreamInfo.mockImplementation(async input =>
      streamInfo({
        status: input.attemptId === previousAttemptId ? 'completed' : 'running',
        cloudAgentSessionId: input.attemptId === previousAttemptId ? 'agent-previous' : runtimeId,
      })
    );
    mockGetMessages.mockImplementation(async input =>
      input.attemptId === previousAttemptId
        ? { success: false, error: 'Historical transcript unavailable.' }
        : transcript('Current attempt progress.')
    );
    await renderView({ attempts });
    expect(dom.container.querySelector('[role="alert"]')?.textContent).toContain(
      'Historical transcript unavailable.'
    );

    const selector = dom.container.querySelector<HTMLSelectElement>(
      'select[aria-label="Select session attempt"]'
    );
    expect(selector).not.toBeNull();
    if (!selector) throw new Error('Attempt selector missing');
    await settle(() => {
      for (const option of selector.options) {
        option.selected = option.value === currentAttemptId;
      }
      selector.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await renderView();

    expect(status()).toBe('Running');
    expect(text()).toContain('Current attempt progress.');
    expect(text()).not.toContain('Historical transcript unavailable.');
  });

  it('resets organization attempts and ignores late transcript and status responses', async () => {
    const lateMessages = Promise.withResolvers<SessionMessages>();
    const history = Promise.withResolvers<SessionMessages>();
    mockSearchParams = new URLSearchParams({ attemptId: currentAttemptId });
    mockGetStreamInfo.mockImplementation(async input =>
      streamInfo({
        status: input.attemptId === previousAttemptId ? 'completed' : 'running',
        cloudAgentSessionId: input.attemptId === previousAttemptId ? 'agent-previous' : runtimeId,
      })
    );
    mockGetMessages.mockImplementation(input =>
      input.attemptId === previousAttemptId
        ? history.promise
        : Promise.resolve(orgTranscript({}, 'Current attempt progress.'))
    );
    await renderView({ attempts });
    expect(text()).toContain('Current attempt progress.');
    mockGetMessages.mockReturnValueOnce(lateMessages.promise);
    await advanceTime(2000);

    await navigateToAttempt(previousAttemptId);
    expect(text()).not.toContain('Current attempt progress.');
    await settle(() => {
      lateMessages.resolve(orgTranscript({ status: 'failed' }, 'Late unselected transcript.'));
    });
    expect(text()).not.toContain('Late unselected transcript.');
    expect(status()).toBe('Complete');
    await settle(() =>
      history.resolve(orgTranscript({ status: 'completed' }, 'Selected attempt history.'))
    );
    expect(text()).toContain('Selected attempt history.');
    expect(text()).not.toContain('Current attempt progress.');
    expect(mockGetMessages).toHaveBeenCalledWith({
      reviewId,
      attemptId: previousAttemptId,
      includeStreamInfo: true,
    });

    await navigateToAttempt(currentAttemptId);
    expect(status()).toBe('Running');
    expect(text()).toContain('Current attempt progress.');
    expect(text()).not.toContain('Selected attempt history.');
    expect(text()).not.toContain('Late unselected transcript.');
    mockGetMessages.mockResolvedValue(transcript('Resumed current attempt progress.'));
    await advanceTime(2000);
    expect(text()).toContain('Resumed current attempt progress.');
    expect(status()).toBe('Running');
    expect(mockFetchStreamTicket).not.toHaveBeenCalled();
  });

  it.each(['review', 'attempt'])(
    'clears retained logs before committing a cached %s',
    async identity => {
      mockGetMessages.mockResolvedValue(transcript('Retained organization progress.'));
      await renderView({ attempts });
      mockGetMessages.mockResolvedValue(transcript());
      await advanceTime(2000);
      expect(text()).toContain('Retained organization progress.');

      queryClient.setDefaultOptions({
        queries: { retry: false, gcTime: Infinity, staleTime: 60_000 },
      });
      const input = {
        reviewId: identity === 'review' ? '00000000-0000-4000-8000-000000000005' : reviewId,
        attemptId: identity === 'attempt' ? previousAttemptId : currentAttemptId,
      };
      queryClient.setQueryData(
        mockTrpc.codeReviews.getReviewStreamInfo.queryOptions(input).queryKey,
        streamInfo()
      );
      queryClient.setQueryData(
        mockTrpc.codeReviews.getSessionMessages.queryOptions({
          ...input,
          includeStreamInfo: true,
        }).queryKey,
        transcript()
      );
      committedText.length = 0;
      if (identity === 'review') {
        await renderView({ reviewId: input.reviewId });
      } else {
        await navigateToAttempt(input.attemptId);
      }
      expect(committedText.length).toBeGreaterThan(0);
      expect(committedText.join('\n')).not.toContain('Retained organization progress.');
      expect(text()).toContain('Waiting for events');
    }
  );

  it('backs off idle organization transcript polling, caps it, and resets on new entries', async () => {
    let messages = ['Initial progress.'];
    let currentStatus = 'running';
    mockGetMessages.mockImplementation(async () =>
      orgTranscript({ status: currentStatus }, ...messages)
    );
    await renderView();
    expect(mockGetMessages).toHaveBeenCalledTimes(1);
    expect(text()).toContain('Initial progress.');

    await advanceTime(2000);
    expect(mockGetMessages).toHaveBeenCalledTimes(2);
    await advanceTime(2000);
    expect(mockGetMessages).toHaveBeenCalledTimes(2);
    await advanceTime(2000);
    expect(mockGetMessages).toHaveBeenCalledTimes(3);
    await advanceTime(4000);
    expect(mockGetMessages).toHaveBeenCalledTimes(3);
    await advanceTime(4000);
    expect(mockGetMessages).toHaveBeenCalledTimes(4);
    await advanceTime(8000);
    expect(mockGetMessages).toHaveBeenCalledTimes(4);
    await advanceTime(8000);
    expect(mockGetMessages).toHaveBeenCalledTimes(5);
    await advanceTime(8000);
    expect(mockGetMessages).toHaveBeenCalledTimes(5);

    messages = ['Initial progress.', 'New progress.'];
    await advanceTime(8000);
    expect(mockGetMessages).toHaveBeenCalledTimes(6);
    expect(text()).toContain('New progress.');
    await advanceTime(2000);
    expect(mockGetMessages).toHaveBeenCalledTimes(7);

    currentStatus = 'queued';
    await advanceTime(4000);
    expect(mockGetMessages).toHaveBeenCalledTimes(8);
    await advanceTime(2000);
    expect(mockGetMessages).toHaveBeenCalledTimes(9);
  });

  it('resets transcript polling backoff when the selected attempt changes', async () => {
    queryClient.setDefaultOptions({
      queries: { retry: false, gcTime: Infinity, staleTime: 60_000 },
    });
    const runningAttempts = attempts.map(attempt => ({ ...attempt, status: 'running' }));
    mockSearchParams = new URLSearchParams({ attemptId: currentAttemptId });
    mockGetMessages.mockImplementation(async input =>
      orgTranscript(
        { status: 'running' },
        input.attemptId === previousAttemptId
          ? 'Previous cached progress.'
          : 'Current attempt progress.'
      )
    );
    const previousStreamInfoInput = { reviewId, attemptId: previousAttemptId };
    queryClient.setQueryData(
      mockTrpc.codeReviews.getReviewStreamInfo.queryOptions(previousStreamInfoInput).queryKey,
      streamInfo({ status: 'running', cloudAgentSessionId: 'agent-previous' })
    );
    const previousTranscriptInput = {
      reviewId,
      attemptId: previousAttemptId,
      includeStreamInfo: true,
    };
    queryClient.setQueryData(
      mockTrpc.codeReviews.getSessionMessages.queryOptions(previousTranscriptInput).queryKey,
      orgTranscript(
        { status: 'running', cloudAgentSessionId: 'agent-previous' },
        'Previous cached progress.'
      )
    );

    await renderView({ attempts: runningAttempts });
    expect(mockGetMessages).toHaveBeenCalledTimes(1);
    await advanceTime(2000);
    expect(mockGetMessages).toHaveBeenCalledTimes(2);
    await advanceTime(4000);
    expect(mockGetMessages).toHaveBeenCalledTimes(3);

    await navigateToAttempt(previousAttemptId);
    expect(text()).toContain('Previous cached progress.');
    expect(mockGetMessages).toHaveBeenCalledTimes(3);

    await advanceTime(2000);
    expect(mockGetMessages).toHaveBeenCalledTimes(4);
    expect(mockGetMessages).toHaveBeenLastCalledWith(previousTranscriptInput);
  });

  it('ignores late transcript responses from unselected attempts while polling', async () => {
    const middleAttemptId = '00000000-0000-4000-8000-000000000005';
    const lateSuccess = Promise.withResolvers<SessionMessages>();
    const lateFailure = Promise.withResolvers<SessionMessages>();
    const callCounts = new Map<string, number>();
    const runningAttempts: NonNullable<ViewProps['attempts']> = [
      { ...attempts[0], id: previousAttemptId, attempt_number: 1, status: 'running' },
      { ...attempts[1], id: middleAttemptId, attempt_number: 2, status: 'running' },
      { ...attempts[1], id: currentAttemptId, attempt_number: 3, status: 'running' },
    ];
    mockSearchParams = new URLSearchParams({ attemptId: previousAttemptId });
    mockGetStreamInfo.mockImplementation(async () => streamInfo({ status: 'running' }));
    mockGetMessages.mockImplementation(input => {
      const attemptId = input.attemptId ?? '';
      const call = (callCounts.get(attemptId) ?? 0) + 1;
      callCounts.set(attemptId, call);
      if (attemptId === previousAttemptId) {
        return call === 1
          ? Promise.resolve(orgTranscript({ status: 'running' }, 'Oldest attempt progress.'))
          : lateSuccess.promise;
      }
      if (attemptId === middleAttemptId) {
        return call === 1
          ? Promise.resolve(orgTranscript({ status: 'running' }, 'Middle attempt progress.'))
          : lateFailure.promise;
      }
      return Promise.resolve(orgTranscript({ status: 'running' }, 'Current attempt progress.'));
    });

    await renderView({ attempts: runningAttempts });
    expect(text()).toContain('Oldest attempt progress.');
    await advanceTime(2000);
    expect(callCounts.get(previousAttemptId)).toBe(2);

    await navigateToAttempt(middleAttemptId);
    expect(text()).toContain('Middle attempt progress.');
    await advanceTime(2000);
    expect(callCounts.get(middleAttemptId)).toBe(2);

    await navigateToAttempt(currentAttemptId);
    expect(text()).toContain('Current attempt progress.');
    expect(callCounts.get(currentAttemptId)).toBe(1);

    await settle(() => {
      lateSuccess.resolve(orgTranscript({ status: 'running' }, 'Stale oldest progress.'));
      lateFailure.reject(
        TRPCClientError.from<RootRouter>({
          error: {
            code: -32003,
            message: 'Stale attempt failure.',
            data: { code: 'FORBIDDEN', httpStatus: 403 },
          },
        })
      );
    });
    expect(text()).toContain('Current attempt progress.');
    expect(text()).not.toContain('Stale oldest progress.');
    expect(status()).toBe('Running');

    await advanceTime(2000);
    expect(callCounts.get(currentAttemptId)).toBe(2);
    await advanceTime(2000);
    expect(callCounts.get(currentAttemptId)).toBe(2);
    await advanceTime(2000);
    expect(callCounts.get(currentAttemptId)).toBe(3);
  });

  it('reconciles completion after switching between cached running attempts', async () => {
    queryClient.setDefaultOptions({
      queries: { retry: false, gcTime: Infinity, staleTime: 60_000 },
    });
    mockSearchParams = new URLSearchParams({ attemptId: previousAttemptId });
    let currentTranscript = orgTranscript({}, 'Current cached progress.');
    mockGetStreamInfo.mockImplementation(async () => streamInfo({ status: 'running' }));
    mockGetMessages.mockImplementation(async input =>
      input.attemptId === previousAttemptId
        ? orgTranscript({ status: 'running' }, 'Previous cached progress.')
        : currentTranscript
    );
    for (const attempt of attempts) {
      const input = { reviewId, attemptId: attempt.id };
      queryClient.setQueryData(
        mockTrpc.codeReviews.getReviewStreamInfo.queryOptions(input).queryKey,
        streamInfo()
      );
      queryClient.setQueryData(
        mockTrpc.codeReviews.getSessionMessages.queryOptions({
          ...input,
          includeStreamInfo: true,
        }).queryKey,
        attempt.id === previousAttemptId
          ? orgTranscript({ status: 'running' }, 'Previous cached progress.')
          : currentTranscript
      );
    }
    await renderView({ attempts: attempts.map(attempt => ({ ...attempt, status: 'running' })) });
    expect(status()).toBe('Running');
    expect(text()).toContain('Previous cached progress.');
    await navigateToAttempt(currentAttemptId);
    expect(status()).toBe('Running');
    expect(text()).toContain('Current cached progress.');
    expect(text()).not.toContain('Previous cached progress.');

    currentTranscript = orgTranscript({ status: 'completed' }, 'Current cached progress.');
    await advanceTime(2000);
    expect(status()).toBe('Complete');
    currentTranscript = orgTranscript(
      { status: 'completed' },
      'Final result from the selected attempt.'
    );
    await advanceTime(2000);
    expect(text()).toContain('Final result from the selected attempt.');
    expect(text()).not.toContain('Current cached progress.');
  });

  it('shows live WebSocket errors and ignores stale callbacks and tickets after attempt switches', async () => {
    mockSearchParams = new URLSearchParams({ attemptId: currentAttemptId });
    mockGetStreamInfo.mockImplementation(async input =>
      streamInfo({
        organizationId: undefined,
        status: input.attemptId === previousAttemptId ? 'completed' : 'running',
        cloudAgentSessionId: input.attemptId === previousAttemptId ? 'agent-previous' : runtimeId,
      })
    );
    mockGetMessages.mockResolvedValue(transcript('Previous personal attempt history.'));
    await renderView({ attempts });
    const live = socket();
    await settle(() => live.config.onEvent(textPart('Current personal attempt progress.')));
    expect(text()).toContain('Current personal attempt progress.');
    await settle(() =>
      live.config.onError?.({
        type: 'error',
        code: 'WS_INTERNAL_ERROR',
        message: 'Live transport failed.',
      })
    );
    expect(text()).toContain('Live transport failed.');
    expect(mockOnComplete).not.toHaveBeenCalled();

    await navigateToAttempt(previousAttemptId);
    expect(live.manager.disconnect).toHaveBeenCalled();
    expect(text()).toContain('Previous personal attempt history.');
    expect(text()).not.toContain('Current personal attempt progress.');
    expect(text()).not.toContain('Live transport failed.');
    await settle(() => {
      live.config.onEvent(textPart('Late disconnected stream text.'));
      live.config.onError?.({
        type: 'error',
        code: 'WS_AUTH_ERROR',
        message: 'Late stream error.',
      });
    });
    expect(text()).toContain('Previous personal attempt history.');
    expect(text()).not.toContain('Late disconnected stream text.');
    expect(text()).not.toContain('Late stream error.');
    expect(status()).toBe('Complete');

    const lateTicket = Promise.withResolvers<Awaited<ReturnType<typeof fetchStreamTicket>>>();
    mockFetchStreamTicket.mockReturnValueOnce(lateTicket.promise);
    await navigateToAttempt(currentAttemptId);
    expect(text()).not.toContain('Previous personal attempt history.');
    expect(mockFetchStreamTicket).toHaveBeenCalledTimes(2);
    await navigateToAttempt(previousAttemptId);
    await settle(() => lateTicket.resolve({ ticket: 'late-ticket', expiresAt: 123456 }));
    expect(mockCreateWebSocketManager).toHaveBeenCalledTimes(1);
    expect(text()).toContain('Previous personal attempt history.');
    expect(text()).not.toContain('Late disconnected stream text.');
    expect(status()).toBe('Complete');
  });

  it('reports latest-attempt status changes and terminal transitions once', async () => {
    let currentStatus = 'queued';
    mockGetStreamInfo.mockImplementation(async () => streamInfo({ status: currentStatus }));
    mockGetMessages.mockImplementation(async () => orgTranscript({ status: currentStatus }));
    await renderView({ onStatusChange: mockOnStatusChange });
    expect(mockOnStatusChange.mock.calls).toEqual([['queued']]);

    currentStatus = 'running';
    await advanceTime(2000);
    expect(mockOnStatusChange.mock.calls).toEqual([['queued'], ['running']]);
    expect(mockOnComplete).not.toHaveBeenCalled();

    currentStatus = 'failed';
    await advanceTime(2000);
    expect(mockOnStatusChange.mock.calls).toEqual([['queued'], ['running'], ['failed']]);
    expect(mockOnComplete).toHaveBeenCalledTimes(1);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(1);

    await advanceTime(12_000);
    const requests = mockGetMessages.mock.calls.length;
    await advanceTime(6000);
    expect(mockGetMessages).toHaveBeenCalledTimes(requests);
    expect(mockGetStreamInfo).toHaveBeenCalledTimes(1);
    expect(mockOnStatusChange).toHaveBeenCalledTimes(3);
    expect(mockOnComplete).toHaveBeenCalledTimes(1);
  });

  it.each(['completed', 'failed', 'cancelled', 'interrupted'])(
    'notifies onComplete for %s terminal transitions',
    async terminalStatus => {
      let currentStatus = 'running';
      mockGetStreamInfo.mockImplementation(async () => streamInfo({ status: currentStatus }));
      mockGetMessages.mockImplementation(async () => orgTranscript({ status: currentStatus }));
      await renderView({ onStatusChange: mockOnStatusChange });
      expect(mockOnStatusChange).toHaveBeenLastCalledWith('running');

      currentStatus = terminalStatus;
      await advanceTime(2000);
      expect(mockOnStatusChange).toHaveBeenLastCalledWith(terminalStatus);
      expect(mockOnComplete).toHaveBeenCalledTimes(1);
      expect(mockGetStreamInfo).toHaveBeenCalledTimes(1);

      await advanceTime(6000);
      expect(mockOnStatusChange).toHaveBeenCalledTimes(2);
      expect(mockOnComplete).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps reporting latest-attempt status changes while a historical attempt is selected', async () => {
    let latestStatus = 'running';
    mockSearchParams = new URLSearchParams({ attemptId: previousAttemptId });
    mockGetStreamInfo.mockImplementation(async input =>
      streamInfo({
        status: input.attemptId === previousAttemptId ? 'completed' : latestStatus,
        cloudAgentSessionId: input.attemptId === previousAttemptId ? 'agent-previous' : runtimeId,
      })
    );
    mockGetMessages.mockImplementation(async input =>
      orgTranscript(
        {
          status: input.attemptId === previousAttemptId ? 'completed' : latestStatus,
          cloudAgentSessionId: input.attemptId === previousAttemptId ? 'agent-previous' : runtimeId,
        },
        'Attempt transcript.'
      )
    );
    await renderView({ attempts, onStatusChange: mockOnStatusChange });
    expect(mockOnStatusChange.mock.calls).toEqual([['running']]);
    expect(status()).toBe('Complete');

    latestStatus = 'failed';
    await advanceTime(2000);
    expect(mockOnStatusChange.mock.calls).toEqual([['running'], ['failed']]);
    expect(mockOnComplete).toHaveBeenCalledTimes(1);
    expect(status()).toBe('Complete');

    await advanceTime(6000);
    expect(mockOnStatusChange).toHaveBeenCalledTimes(2);
    expect(mockOnComplete).toHaveBeenCalledTimes(1);

    await navigateToAttempt(currentAttemptId);
    expect(mockOnStatusChange).toHaveBeenCalledTimes(2);
    expect(status()).toBe('Failed');
  });

  it('preserves unrelated query parameters and hash when building attempt URLs', async () => {
    const { buildAttemptParamUrl } = await import('./CodeReviewStreamView');
    expect(
      buildAttemptParamUrl(
        '/code-reviews/review',
        'filter=open&attemptId=old&tab=logs',
        currentAttemptId,
        '#session-log'
      )
    ).toBe(`/code-reviews/review?filter=open&attemptId=${currentAttemptId}&tab=logs#session-log`);
    expect(
      buildAttemptParamUrl(
        '/code-reviews/review',
        'filter=open&attemptId=old',
        undefined,
        '#session-log'
      )
    ).toBe('/code-reviews/review?filter=open#session-log');
  });

  it('syncs attempt selection through history without router navigation', async () => {
    mockSearchParams = new URLSearchParams({
      attemptId: previousAttemptId,
      filter: 'open',
    });
    mockGetStreamInfo.mockImplementation(async input =>
      streamInfo({
        status: input.attemptId === previousAttemptId ? 'completed' : 'running',
        cloudAgentSessionId: input.attemptId === previousAttemptId ? 'agent-previous' : runtimeId,
      })
    );
    mockGetMessages.mockResolvedValue(transcript('Attempt transcript.'));
    await renderView({ attempts });
    const selector = dom.container.querySelector<HTMLSelectElement>(
      'select[aria-label="Select session attempt"]'
    );
    if (!selector) throw new Error('Attempt selector missing');
    await settle(() => {
      for (const option of selector.options) {
        option.selected = option.value === currentAttemptId;
      }
      selector.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(mockHistoryReplaceState).toHaveBeenLastCalledWith(
      dom.window.history.state,
      '',
      `/code-reviews/review?attemptId=${currentAttemptId}&filter=open`
    );
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  it('starts an eligible organization transcript request alongside delayed stream info', async () => {
    const streamDeferred = Promise.withResolvers<StreamInfo>();
    mockGetStreamInfo.mockReturnValueOnce(streamDeferred.promise);
    mockGetMessages.mockResolvedValueOnce(
      orgTranscript({ status: 'running', organizationId }, 'Early organization progress.')
    );
    await renderView({
      reviewStatusHint: 'running',
      agentVersionHint: 'v2',
      organizationIdHint: organizationId,
      isOrganizationReviewHint: true,
    });
    expect(mockGetMessages).toHaveBeenCalledTimes(1);
    expect(mockGetMessages).toHaveBeenCalledWith({
      reviewId,
      attemptId: undefined,
      includeStreamInfo: true,
    });
    expect(text()).not.toContain('Early organization progress.');
    await settle(() => streamDeferred.resolve(streamInfo()));
    expect(mockGetMessages).toHaveBeenCalledTimes(1);
    expect(text()).toContain('Early organization progress.');
  });

  it('uses the selected attempt status hint before stream info resolves', async () => {
    const streamDeferred = Promise.withResolvers<StreamInfo>();
    mockGetStreamInfo.mockReturnValueOnce(streamDeferred.promise);
    mockSearchParams = new URLSearchParams({ attemptId: previousAttemptId });
    mockGetMessages.mockResolvedValueOnce(transcript('Historical selected attempt.'));
    await renderView({
      attempts,
      reviewStatusHint: 'running',
      agentVersionHint: 'v2',
      organizationIdHint: undefined,
      isOrganizationReviewHint: false,
    });
    expect(mockGetMessages).toHaveBeenCalledWith({
      reviewId,
      attemptId: previousAttemptId,
    });
  });

  it('keeps the authoritative fallback when ownership or version hints are missing', async () => {
    const streamDeferred = Promise.withResolvers<StreamInfo>();
    mockGetStreamInfo.mockReturnValueOnce(streamDeferred.promise);
    mockGetMessages.mockResolvedValueOnce(transcript('Authoritative transcript.'));
    await renderView({
      reviewStatusHint: 'completed',
      agentVersionHint: undefined,
      organizationIdHint: organizationId,
      isOrganizationReviewHint: true,
    });
    expect(mockGetMessages).not.toHaveBeenCalled();
    await settle(() => streamDeferred.resolve(streamInfo({ status: 'completed' })));
    expect(mockGetMessages).toHaveBeenCalledTimes(1);
    expect(text()).toContain('Authoritative transcript.');
  });

  it('hides concurrently loaded transcript data when stream authorization is revoked', async () => {
    const streamDeferred = Promise.withResolvers<StreamInfo>();
    mockGetStreamInfo.mockReturnValueOnce(streamDeferred.promise);
    mockGetMessages.mockResolvedValueOnce(
      orgTranscript({ status: 'running', organizationId }, 'Concurrent secret transcript.')
    );
    await renderView({
      reviewStatusHint: 'running',
      agentVersionHint: 'v2',
      organizationIdHint: organizationId,
      isOrganizationReviewHint: true,
    });
    expect(mockGetMessages).toHaveBeenCalledTimes(1);
    await settle(() =>
      streamDeferred.reject(
        TRPCClientError.from<RootRouter>({
          error: {
            code: -32003,
            message: 'Organization membership revoked.',
            data: { code: 'FORBIDDEN', httpStatus: 403 },
          },
        })
      )
    );
    expect(text()).toContain('Organization membership revoked.');
    expect(text()).not.toContain('Concurrent secret transcript.');
    expect(text()).not.toContain(runtimeId);
    await advanceTime(6000);
    expect(mockGetMessages).toHaveBeenCalledTimes(1);
  });

  it('virtualizes variable-height transcripts and keeps offscreen rows searchable and copyable', async () => {
    const entries = Array.from({ length: 1200 }, (_, index) => ({
      key: `part-${index}`,
      timestamp,
      message:
        index % 37 === 0
          ? `Long message ${index} ${'wrapped text '.repeat(12)}`
          : `Message row ${index}`,
      ...(index % 53 === 0 ? { content: `content ${index} ${'detail '.repeat(20)}` } : {}),
      eventType: 'text',
    }));
    mockGetStreamInfo.mockResolvedValue(streamInfo({ status: 'completed' }));
    mockGetMessages.mockResolvedValue({ success: true, entries });
    const writeText = jest.fn<(text: string) => Promise<void>>();
    writeText.mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    await renderView();

    const mountedRows = () => dom.container.querySelectorAll('[data-transcript-row]');
    expect(mountedRows().length).toBeGreaterThan(0);
    expect(mountedRows().length).toBeLessThan(120);
    expect(text()).toContain('Message row 1199');

    const log = dom.container.querySelector<HTMLDivElement>('[role="log"]');
    if (!log) throw new Error('Transcript log missing');
    await settle(() => {
      log.scrollTop = 0;
      log.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }));
    });
    expect(text()).toContain('Long message 0');
    expect(text()).not.toContain('Message row 1199');
    expect(mountedRows().length).toBeLessThan(120);

    const searchInput = dom.container.querySelector<HTMLInputElement>(
      'input[aria-label="Search transcript"]'
    );
    if (!searchInput) throw new Error('Transcript search input missing');
    await act(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        'value'
      );
      const setter = descriptor?.set;
      if (setter) setter.call(searchInput, 'Message row 600');
      else searchInput.value = 'Message row 600';
      searchInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await advanceTime(1);
    expect(text()).toContain('1 of 1');
    expect(text()).toContain('Message row 600');
    expect(mountedRows().length).toBeLessThan(120);

    const copyButton = Array.from(dom.container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Copy transcript')
    );
    if (!copyButton) throw new Error('Transcript copy button missing');
    await act(async () => {
      copyButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
    await advanceTime(1);
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0]?.[0] ?? '';
    expect(copied).toContain('Long message 0');
    expect(copied).toContain('Message row 1199');
  });

  it('auto-follows only while scrolled to the bottom of a long transcript', async () => {
    const makeEntry = (index: number) => ({
      key: `row-${index}`,
      timestamp,
      message: `Follow row ${index}`,
      eventType: 'text',
    });
    let entries = Array.from({ length: 800 }, (_, index) => makeEntry(index));
    mockGetMessages.mockImplementation(async () => ({
      success: true,
      entries,
      streamInfo: streamMetadata({ organizationId, status: 'running' }),
    }));
    await renderView();
    expect(text()).toContain('Follow row 799');
    const log = dom.container.querySelector<HTMLDivElement>('[role="log"]');
    if (!log) throw new Error('Transcript log missing');
    await settle(() => {
      log.scrollTop = 0;
      log.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }));
    });
    expect(text()).toContain('Follow row 0');
    entries = [...entries, ...Array.from({ length: 50 }, (_, index) => makeEntry(800 + index))];
    await advanceTime(2000);
    expect(text()).toContain('Follow row 0');
    expect(text()).not.toContain('Follow row 849');
    expect(log.scrollTop).toBe(0);
    await settle(() => {
      log.scrollTop = 1_000_000;
      log.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }));
    });
    expect(text()).toContain('Follow row 849');
  });

  it('does not snap back to the selected search match when the viewport resizes', async () => {
    const entries = Array.from({ length: 400 }, (_, index) => ({
      key: `search-row-${index}`,
      timestamp,
      message: `Search row ${index}`,
      eventType: 'text',
    }));
    mockGetStreamInfo.mockResolvedValue(streamInfo({ status: 'completed' }));
    mockGetMessages.mockResolvedValue({ success: true, entries });
    await renderView();

    const log = dom.container.querySelector<HTMLDivElement>('[role="log"]');
    if (!log) throw new Error('Transcript log missing');
    const searchInput = dom.container.querySelector<HTMLInputElement>(
      'input[aria-label="Search transcript"]'
    );
    if (!searchInput) throw new Error('Transcript search input missing');
    await act(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        'value'
      );
      const setter = descriptor?.set;
      if (setter) setter.call(searchInput, 'Search row 200');
      else searchInput.value = 'Search row 200';
      searchInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await advanceTime(1);
    expect(text()).toContain('1 of 1');
    expect(log.scrollTop).toBeGreaterThan(0);

    await settle(() => {
      log.scrollTop = 0;
      log.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }));
    });
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 300 });
    await settle(() => {
      dom.window.dispatchEvent(new dom.window.Event('resize'));
    });
    await advanceTime(1);
    expect(log.scrollTop).toBe(0);
  });

  it('uses the scroll container scrollable height for bottom scroll math', async () => {
    const entries = Array.from({ length: 600 }, (_, index) => ({
      key: `padded-row-${index}`,
      timestamp,
      message: `Padded row ${index}`,
      eventType: 'text',
    }));
    mockGetStreamInfo.mockResolvedValue(streamInfo({ status: 'completed' }));
    mockGetMessages.mockResolvedValue({ success: true, entries });
    await renderView();

    const log = dom.container.querySelector<HTMLDivElement>('[role="log"]');
    if (!log) throw new Error('Transcript log missing');
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 1000 });
    await settle(() => {
      dom.window.dispatchEvent(new dom.window.Event('resize'));
    });
    expect(log.scrollTop).toBe(600);
  });

  it('navigates search matches from the bounded cursor after matches shrink', async () => {
    const makeEntry = (index: number, message = `Filler row ${index}`) => ({
      key: `shrink-row-${index}`,
      timestamp,
      message,
      eventType: 'text',
    });
    let entries = [
      makeEntry(0, 'Marker alpha'),
      makeEntry(1, 'Marker beta'),
      makeEntry(2, 'Marker gamma'),
      ...Array.from({ length: 50 }, (_, index) => makeEntry(index + 3)),
    ];
    mockGetMessages.mockImplementation(async () => ({
      success: true,
      entries,
      streamInfo: streamMetadata({ status: 'running' }),
    }));
    await renderView();

    const searchInput = dom.container.querySelector<HTMLInputElement>(
      'input[aria-label="Search transcript"]'
    );
    if (!searchInput) throw new Error('Transcript search input missing');
    await act(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        'value'
      );
      const setter = descriptor?.set;
      if (setter) setter.call(searchInput, 'Marker');
      else searchInput.value = 'Marker';
      searchInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await advanceTime(1);
    expect(text()).toContain('1 of 3');
    const nextButton = dom.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Next match"]'
    );
    if (!nextButton) throw new Error('Next match button missing');
    await act(async () => {
      nextButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
    await act(async () => {
      nextButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
    await advanceTime(1);
    expect(text()).toContain('3 of 3');

    entries = entries.filter(entry => entry.message !== 'Marker gamma');
    await advanceTime(2000);
    expect(text()).toContain('2 of 2');
    await act(async () => {
      nextButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
    await advanceTime(1);
    expect(text()).toContain('1 of 2');
  });

  it('merges incremental transcript updates without copying unchanged history', async () => {
    const { mergeSessionMessages } = await import('./CodeReviewStreamView');
    const first = {
      key: 'first',
      timestamp,
      message: 'First entry.',
      eventType: 'text',
    };
    const second = {
      key: 'second',
      timestamp,
      message: 'Second entry.',
      eventType: 'text',
    };
    const initial = mergeSessionMessages(undefined, {
      success: true,
      entries: [first, second],
      nextCursor: 'cursor-1',
    });
    if (!initial.success) throw new Error('Initial merge failed');
    const appended = mergeSessionMessages(initial, {
      success: true,
      entries: [{ timestamp, message: 'Third entry.', eventType: 'text' }],
      incremental: true,
      fromIndex: 2,
      nextCursor: 'cursor-2',
    });
    if (!appended.success) throw new Error('Incremental merge failed');
    expect(appended.entries).toHaveLength(3);
    expect(appended.entries[0]).toBe(first);
    expect(appended.entries[1]).toBe(second);
    expect(appended.entries[2]?.message).toBe('Third entry.');
    expect(initial.entries).toHaveLength(2);

    const truncated = mergeSessionMessages(appended, {
      success: true,
      entries: [{ timestamp, message: 'Replacement entry.', eventType: 'text' }],
      incremental: true,
      fromIndex: 1,
      nextCursor: 'cursor-3',
    });
    if (!truncated.success) throw new Error('Truncating merge failed');
    expect(truncated.entries).toHaveLength(2);
    expect(truncated.entries[0]).toBe(first);
    expect(truncated.entries[1]?.message).toBe('Replacement entry.');

    const empty = mergeSessionMessages(truncated, {
      success: true,
      entries: [],
      nextCursor: 'cursor-4',
    });
    expect(empty).toBe(truncated);

    const retained = mergeSessionMessages(truncated, {
      success: true,
      entries: [],
      incremental: true,
      fromIndex: 1,
      nextCursor: 'cursor-4',
    });
    if (!retained.success) throw new Error('Retaining merge failed');
    expect(retained.entries).toHaveLength(2);
    expect(retained.entries[0]).toBe(first);
    expect(retained.entries[1]?.message).toBe('Replacement entry.');
    expect(retained.nextCursor).toBe('cursor-4');

    const failed = mergeSessionMessages(truncated, {
      success: false,
      error: 'Temporary failure.',
      streamInfo: streamMetadata(),
    });
    expect(failed.success).toBe(false);
    expect(failed.streamInfo?.status).toBe('running');

    const replaced = mergeSessionMessages(truncated, {
      success: true,
      entries: [
        { key: 'replacement', timestamp, message: 'Authoritative snapshot.', eventType: 'text' },
      ],
    });
    if (!replaced.success) throw new Error('Replacement merge failed');
    expect(replaced.entries).toHaveLength(1);
    expect(replaced.entries[0]?.message).toBe('Authoritative snapshot.');
  });

  it('keeps personal hinted reviews on the WebSocket path without loading persisted history', async () => {
    mockGetStreamInfo.mockResolvedValue(streamInfo({ organizationId: undefined }));
    await renderView({
      reviewStatusHint: 'running',
      agentVersionHint: 'v2',
      organizationIdHint: undefined,
      isOrganizationReviewHint: false,
    });
    expect(mockGetMessages).not.toHaveBeenCalled();
    expect(mockFetchStreamTicket).toHaveBeenCalledWith(runtimeId, undefined, {
      signal: expect.any(AbortSignal),
    });
  });

  it('starts organization transcripts when ownership is known before the organization id arrives', async () => {
    const streamDeferred = Promise.withResolvers<StreamInfo>();
    mockGetStreamInfo.mockReturnValueOnce(streamDeferred.promise);
    mockGetMessages.mockResolvedValueOnce(
      orgTranscript({ status: 'completed' }, 'Persisted organization transcript.')
    );
    await renderView({
      reviewStatusHint: 'completed',
      agentVersionHint: 'v2',
      organizationIdHint: undefined,
      isOrganizationReviewHint: true,
    });
    expect(mockGetMessages).toHaveBeenCalledWith({
      reviewId,
      attemptId: undefined,
      includeStreamInfo: true,
    });
    await settle(() => streamDeferred.resolve(streamInfo({ status: 'completed' })));
    expect(mockGetMessages).toHaveBeenCalledTimes(1);
    expect(text()).toContain('Persisted organization transcript.');
  });

  it('clears the transcript and cached queries when another tab announces sign-out', async () => {
    mockGetStreamInfo.mockResolvedValue(streamInfo({ status: 'completed' }));
    mockGetMessages.mockResolvedValue(transcript('Private review transcript.'));
    await renderView({}, authenticatedStatus());
    expect(text()).toContain('Private review transcript.');

    await settle(() =>
      dispatchStorage(
        'nextauth.message',
        JSON.stringify({ event: 'session', data: { trigger: 'signout' }, timestamp: 1 })
      )
    );

    expect(text()).not.toContain('Private review transcript.');
    expect(text()).toContain('Session ended');
    expect(
      queryClient.getQueryCache().findAll({
        queryKey: [streamInfoQueryPath],
      })
    ).toHaveLength(0);
    expect(
      queryClient.getQueryCache().findAll({
        queryKey: [sessionMessagesQueryPath],
      })
    ).toHaveLength(0);
    const messageCalls = mockGetMessages.mock.calls.length;
    await advanceTime(10_000);
    expect(mockGetMessages).toHaveBeenCalledTimes(messageCalls);
  });

  it('ignores unrelated storage events and retains the transcript', async () => {
    mockGetStreamInfo.mockResolvedValue(streamInfo({ status: 'completed' }));
    mockGetMessages.mockResolvedValue(transcript('Private review transcript.'));
    await renderView({}, authenticatedStatus());
    expect(text()).toContain('Private review transcript.');

    await settle(() => {
      dispatchStorage('unrelated.key', 'value');
      dispatchStorage(
        'nextauth.message',
        JSON.stringify({ event: 'session', data: { trigger: 'refresh' } })
      );
      dispatchStorage(
        'nextauth.message',
        JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
        {} as Storage
      );
    });

    expect(text()).toContain('Private review transcript.');
    expect(text()).not.toContain('Session ended');
  });

  it('retires the transcript when the page is restored from the back-forward cache', async () => {
    mockGetStreamInfo.mockResolvedValue(streamInfo({ status: 'completed' }));
    mockGetMessages.mockResolvedValue(transcript('Private review transcript.'));
    await renderView({}, authenticatedStatus());

    await settle(() => dispatchPageShow(true));

    expect(text()).not.toContain('Private review transcript.');
    expect(text()).toContain('Session ended');
  });

  it.each<[string, (status: UtsBrowserStatus) => UtsBrowserStatus]>([
    ['unauthenticated status', status => ({ ...status, status: 'unauthenticated' })],
    [
      'identity reset change',
      status => ({ ...status, identityReset: (status.identityReset ?? 0) + 1 }),
    ],
    [
      'viewer change',
      status => ({
        ...status,
        viewerUser: {
          id: '00000000-0000-4000-8000-000000000012',
        } as unknown as NonNullable<UtsBrowserStatus['viewerUser']>,
      }),
    ],
    ['viewer session change', status => ({ ...status, viewerSession: 'session-b' })],
  ])('clears the transcript when the browser context reports %s', async (_label, nextStatus) => {
    mockGetStreamInfo.mockResolvedValue(streamInfo({ status: 'completed' }));
    mockGetMessages.mockResolvedValue(transcript('Private review transcript.'));
    await renderView({}, authenticatedStatus());
    expect(text()).toContain('Private review transcript.');

    await renderView({}, nextStatus(authenticatedStatus()));

    expect(text()).not.toContain('Private review transcript.');
    expect(text()).toContain('Session ended');
    expect(
      queryClient.getQueryCache().findAll({
        queryKey: [sessionMessagesQueryPath],
      })
    ).toHaveLength(0);
  });

  it('re-enables review queries after a transient block clears following a rejected stream check', async () => {
    mockGetStreamInfo.mockRejectedValue(
      TRPCClientError.from<RootRouter>({
        error: {
          code: -32003,
          message: 'Review stream unavailable.',
          data: { code: 'FORBIDDEN', httpStatus: 403 },
        },
      })
    );
    await renderView({}, authenticatedStatus());
    expect(text()).toContain('Review stream unavailable.');
    const rejectedCalls = mockGetStreamInfo.mock.calls.length;

    await renderView(
      {},
      authenticatedStatus({
        viewerRetained: false,
        viewerSession: null,
        viewerUser: undefined,
      })
    );
    expect(text()).toContain('Loading');

    mockGetStreamInfo.mockResolvedValue(streamInfo({ status: 'completed' }));
    mockGetMessages.mockResolvedValue(transcript('Recovered viewer transcript.'));
    await renderView({}, authenticatedStatus());

    expect(mockGetStreamInfo.mock.calls.length).toBeGreaterThan(rejectedCalls);
    expect(text()).not.toContain('Loading');
    expect(text()).toContain('Recovered viewer transcript.');
  });

  it('blocks and recovers the transcript through a transient unavailable session check', async () => {
    mockGetStreamInfo.mockResolvedValue(streamInfo({ status: 'completed' }));
    mockGetMessages.mockResolvedValue(transcript('Private review transcript.'));
    await renderView({}, authenticatedStatus());
    expect(text()).toContain('Private review transcript.');

    const unavailableStatus = authenticatedStatus({
      status: 'authenticated',
      viewerRetained: false,
      viewerSession: null,
      viewerUser: undefined,
    });
    await renderView({}, unavailableStatus);

    expect(text()).not.toContain('Private review transcript.');
    expect(text()).not.toContain('Session ended');
    expect(text()).toContain('Loading');

    await renderView({}, authenticatedStatus());

    expect(text()).not.toContain('Session ended');
    expect(text()).toContain('Private review transcript.');
  });

  it('retires the transcript when a recovered session belongs to another viewer', async () => {
    mockGetStreamInfo.mockResolvedValue(streamInfo({ status: 'completed' }));
    mockGetMessages.mockResolvedValue(transcript('First viewer transcript.'));
    await renderView({}, authenticatedStatus());
    expect(text()).toContain('First viewer transcript.');

    await renderView(
      {},
      authenticatedStatus({
        viewerRetained: false,
        viewerSession: null,
        viewerUser: undefined,
      })
    );
    expect(text()).not.toContain('Session ended');

    mockGetMessages.mockResolvedValue(transcript('Second viewer transcript.'));
    await renderView(
      {},
      authenticatedStatus({
        viewerSession: 'session-b',
        viewerUser: {
          id: '00000000-0000-4000-8000-000000000012',
        } as unknown as NonNullable<UtsBrowserStatus['viewerUser']>,
      })
    );

    expect(text()).not.toContain('Second viewer transcript.');
    expect(text()).toContain('Session ended');
    expect(
      queryClient.getQueryCache().findAll({
        queryKey: [sessionMessagesQueryPath],
      })
    ).toHaveLength(0);
  });

  it('does not reset completion tracking when the initial viewer resolves', async () => {
    let currentStatus = 'running';
    mockGetStreamInfo.mockImplementation(async () => streamInfo({ status: currentStatus }));
    mockGetMessages.mockImplementation(async () =>
      orgTranscript({ status: currentStatus }, 'Log.')
    );
    const loadingStatus = authenticatedStatus({
      status: 'loading',
      family: null,
      checkSettled: false,
      seedRetired: false,
      viewerRetained: false,
      viewerSession: null,
      viewerUser: undefined,
    });
    await renderView({ onStatusChange: mockOnStatusChange }, loadingStatus);
    expect(mockOnStatusChange.mock.calls).toEqual([['running']]);
    const ticketCalls = mockFetchStreamTicket.mock.calls.length;

    await renderView({ onStatusChange: mockOnStatusChange }, authenticatedStatus());
    expect(mockFetchStreamTicket).toHaveBeenCalledTimes(ticketCalls);
    expect(mockOnStatusChange.mock.calls).toEqual([['running']]);

    currentStatus = 'completed';
    await advanceTime(2000);

    expect(mockOnStatusChange.mock.calls).toEqual([['running'], ['completed']]);
    expect(mockOnComplete).toHaveBeenCalledTimes(1);
  });

  it('keeps the live stream connected when the initial viewer resolves', async () => {
    let currentStatus = 'running';
    mockGetStreamInfo.mockImplementation(async () =>
      streamInfo({ status: currentStatus, organizationId: undefined })
    );
    const loadingStatus = authenticatedStatus({
      status: 'loading',
      family: null,
      checkSettled: false,
      seedRetired: false,
      viewerRetained: false,
      viewerSession: null,
      viewerUser: undefined,
    });
    const props = {
      onStatusChange: mockOnStatusChange,
      reviewStatusHint: 'running',
      agentVersionHint: 'v2',
      isOrganizationReviewHint: false,
    };
    await renderView(props, loadingStatus);
    expect(mockFetchStreamTicket).toHaveBeenCalledTimes(1);
    const live = socket();
    await settle(() => live.config.onEvent(textPart('Before viewer resolution.')));
    expect(text()).toContain('Before viewer resolution.');

    await renderView(props, authenticatedStatus());
    expect(mockFetchStreamTicket).toHaveBeenCalledTimes(1);
    expect(mockSockets).toHaveLength(1);
    expect(text()).toContain('Before viewer resolution.');

    currentStatus = 'completed';
    await settle(() => live.config.onEvent(streamEvent('complete')));
    await advanceTime(1);

    expect(mockOnStatusChange.mock.calls).toEqual([['running'], ['completed']]);
    expect(mockOnComplete).toHaveBeenCalledTimes(1);
  });

  it('purges cached transcripts recorded before the viewer resolves', async () => {
    mockGetStreamInfo.mockImplementation(async () => streamInfo({ status: 'completed' }));
    mockGetMessages.mockResolvedValue(transcript('Unresolved viewer transcript.'));
    const loadingStatus = authenticatedStatus({
      status: 'loading',
      family: null,
      checkSettled: false,
      seedRetired: false,
      viewerRetained: false,
      viewerSession: null,
      viewerUser: undefined,
    });
    await renderView(
      {
        reviewStatusHint: 'completed',
        agentVersionHint: 'v2',
        organizationIdHint: organizationId,
        isOrganizationReviewHint: true,
      },
      loadingStatus
    );
    expect(text()).toContain('Unresolved viewer transcript.');

    await act(async () => {
      root.unmount();
    });
    committedText.length = 0;
    root = createRoot(dom.container);
    mockGetMessages.mockResolvedValue(transcript('Resolved viewer transcript.'));
    await renderView(
      {
        reviewStatusHint: 'completed',
        agentVersionHint: 'v2',
        organizationIdHint: organizationId,
        isOrganizationReviewHint: true,
      },
      authenticatedStatus()
    );

    expect(committedText.length).toBeGreaterThan(0);
    expect(committedText.some(snapshot => snapshot.includes('Unresolved viewer transcript.'))).toBe(
      false
    );
    expect(text()).not.toContain('Unresolved viewer transcript.');
    expect(text()).toContain('Resolved viewer transcript.');
  });

  it('keeps SSR-hydrated stream data through the initial loading-to-authenticated transition', async () => {
    const input = { reviewId, attemptId: undefined };
    const streamInfoKey = mockTrpc.codeReviews.getReviewStreamInfo.queryKey(input);
    queryClient.setQueryData(streamInfoKey, streamInfo({ status: 'completed' }));
    queryClient.setDefaultOptions({
      queries: { staleTime: Infinity, retry: false, gcTime: Infinity },
    });
    mockGetStreamInfo.mockResolvedValue(streamInfo({ status: 'completed' }));
    mockGetMessages.mockResolvedValue(transcript('Hydrated review transcript.'));
    const loadingStatus = authenticatedStatus({
      status: 'loading',
      family: null,
      checkSettled: false,
      seedRetired: false,
      viewerRetained: false,
      viewerSession: null,
      viewerUser: undefined,
    });

    await renderView({}, loadingStatus);
    await renderView({}, authenticatedStatus());

    expect(text()).not.toContain('Session ended');
    expect(queryClient.getQueryData(streamInfoKey)).toBeDefined();
    expect(mockGetMessages).toHaveBeenCalledWith({
      reviewId,
      attemptId: undefined,
      includeStreamInfo: true,
    });
  });

  it('purges cached transcripts when remounting for another viewer on the same query client', async () => {
    mockGetStreamInfo.mockResolvedValue(streamInfo({ status: 'completed' }));
    mockGetMessages.mockResolvedValue(transcript('First viewer transcript.'));
    await renderView({}, authenticatedStatus());
    expect(text()).toContain('First viewer transcript.');

    await act(async () => {
      root.unmount();
    });
    committedText.length = 0;
    root = createRoot(dom.container);
    mockGetMessages.mockResolvedValue(transcript('Second viewer transcript.'));
    await renderView(
      {},
      authenticatedStatus({
        viewerSession: 'session-b',
        viewerUser: {
          id: '00000000-0000-4000-8000-000000000012',
        } as unknown as NonNullable<UtsBrowserStatus['viewerUser']>,
      })
    );

    expect(committedText.length).toBeGreaterThan(0);
    expect(committedText.some(snapshot => snapshot.includes('First viewer transcript.'))).toBe(
      false
    );
    expect(text()).not.toContain('First viewer transcript.');
    expect(text()).toContain('Second viewer transcript.');
  });

  it('ignores transcript responses that resolve after sign-out', async () => {
    const messages = Promise.withResolvers<SessionMessages>();
    mockGetStreamInfo.mockResolvedValue(streamInfo({ status: 'completed' }));
    mockGetMessages.mockReturnValue(messages.promise);
    await renderView({}, authenticatedStatus());
    expect(mockGetMessages).toHaveBeenCalledTimes(1);

    await settle(() =>
      dispatchStorage(
        'nextauth.message',
        JSON.stringify({ event: 'session', data: { trigger: 'signout' }, timestamp: 2 })
      )
    );
    await settle(() => messages.resolve(transcript('Late transcript entry.')));

    expect(text()).not.toContain('Late transcript entry.');
    expect(text()).toContain('Session ended');
    expect(
      queryClient.getQueryCache().findAll({
        queryKey: [sessionMessagesQueryPath],
      })
    ).toHaveLength(0);
  });
});
