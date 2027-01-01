import React from 'react';
import {
  fixtureAssistant,
  fixtureText,
  fixtureTool,
} from '@/components/cloud-agent-next/assistant-ui/__fixtures__/transcript';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import type { SessionLogEntry } from '@/lib/code-reviews/session-log';
import type { StoredMessage } from '@/components/cloud-agent-next/types';
import {
  applyWebhookRequestLogsCursor,
  type WebhookRequestLogsResult,
  type WebhookRequestLogsSnapshot,
} from '@/lib/webhook-request-logs-cursor';
import { WebhookRequestLogs } from './WebhookRequestLogs';
import { MessageErrorBoundary } from '@/components/cloud-agent-next/MessageErrorBoundary';

type QueryOptionsInput = Record<string, unknown>;

const mockFetchLogs = jest.fn();
const mockPersonalQueryKey = jest.fn((input: QueryOptionsInput) => ['personal', input] as const);
const mockAdminQueryKey = jest.fn((input: QueryOptionsInput) => ['admin', input] as const);
const mockPersonalQuery = jest.fn((input: QueryOptionsInput, options?: unknown) =>
  options ? mockFetchLogs(input, options) : mockFetchLogs(input)
);
const mockAdminQuery = jest.fn((input: QueryOptionsInput, options?: unknown) =>
  options ? mockFetchLogs(input, options) : mockFetchLogs(input)
);
const mockUseQuery = jest.fn();

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    webhookTriggers: { getRequestLogs: { queryKey: mockPersonalQueryKey } },
    admin: { webhookTriggers: { getRequestLogs: { queryKey: mockAdminQueryKey } } },
    organizations: {
      effectivePolicies: {
        getPermissionPolicy: {
          queryOptions: (input: QueryOptionsInput) => ({
            queryKey: ['permission-policy', input] as const,
          }),
        },
      },
    },
  }),
  useRawTRPCClient: () => ({
    webhookTriggers: { getRequestLogs: { query: mockPersonalQuery } },
    admin: { webhookTriggers: { getRequestLogs: { query: mockAdminQuery } } },
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQuery: (options: unknown) => mockUseQuery(options),
}));

jest.mock('@/components/cloud-agent-next/LegacyMessageBubble', () => ({
  LegacyMessageBubble: ({ message }: { message: { text: string } }) =>
    React.createElement('div', { 'data-legacy-message': true }, message.text),
}));
jest.mock('@/components/ui/button', () => {
  const state: { onClick?: () => void } = {};
  return {
    Button: (props: { onClick?: () => void; children?: React.ReactNode }) => {
      state.onClick = props.onClick;
      return React.createElement('button', null, props.children);
    },
    __state: state,
  };
});

function render(props: Partial<React.ComponentProps<typeof WebhookRequestLogs>> = {}) {
  return renderToStaticMarkup(
    React.createElement(WebhookRequestLogs, {
      triggerId: 'trigger',
      requestId: 'request',
      ...props,
    })
  );
}

function storedMessage(id: string, text: string): StoredMessage {
  return {
    info: {
      id,
      role: 'assistant',
      sessionID: 'ses_fixture',
      parentID: 'user-1',
      time: { created: 1, completed: 2 },
      modelID: 'fixture',
      providerID: 'fixture',
      mode: 'code',
      agent: 'code',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [{ id: `part-${id}`, sessionID: 'ses_fixture', messageID: id, type: 'text', text }],
  };
}

function logEntry(message: string): SessionLogEntry {
  return { timestamp: '2026-01-01T00:00:00.000Z', eventType: 'info', message };
}

function logsSnapshot(
  messages: StoredMessage[],
  logs: SessionLogEntry[]
): WebhookRequestLogsSnapshot {
  return {
    logs,
    transcript: { version: 'v2', messages },
    processStatus: 'inprogress',
    logsReady: true,
  };
}

function capturedQueryOptions() {
  const logsCall = mockUseQuery.mock.calls.find(([options]) => {
    const key = (options as { queryKey?: unknown }).queryKey;
    return Array.isArray(key) && (key[0] === 'personal' || key[0] === 'admin');
  });
  return logsCall?.[0] as {
    queryKey: readonly unknown[];
    queryFn: (context: {
      queryKey: readonly unknown[];
      client: QueryClient;
      signal?: AbortSignal;
    }) => Promise<WebhookRequestLogsResult>;
  };
}

function capturedPollingOptions() {
  const logsCall = mockUseQuery.mock.calls.find(
    ([options]) =>
      typeof (options as { refetchInterval?: unknown } | undefined)?.refetchInterval === 'function'
  );
  return logsCall?.[0] as {
    refetchInterval: (query: {
      state: { data?: { processStatus?: string }; error?: unknown };
    }) => number | false;
    retry: (count: number, error: unknown) => boolean;
  };
}

beforeEach(() => {
  Object.assign(globalThis, { React });
  jest.clearAllMocks();
  mockFetchLogs.mockReset();
  mockUseQuery.mockReturnValue({
    data: { logs: [], processStatus: 'captured', logsReady: false },
    isLoading: false,
    isFetching: false,
    refetch: jest.fn(),
  });
});

it('loads logs by request and trigger in the organization scope without sharing a session', () => {
  expect(render({ organizationId: 'org' })).toContain('Waiting for cloud agent logs');
  expect(mockPersonalQueryKey).toHaveBeenCalledWith({
    triggerId: 'trigger',
    requestId: 'request',
    organizationId: 'org',
    errorsOnly: true,
  });
  expect(mockAdminQueryKey).not.toHaveBeenCalled();
});

it('uses the separately authorized admin endpoint', () => {
  render({ adminScope: { scope: 'user', userId: 'owner' } });
  expect(mockAdminQueryKey).toHaveBeenCalledWith({
    triggerId: 'trigger',
    requestId: 'request',
    scope: 'user',
    userId: 'owner',
    errorsOnly: true,
  });
  expect(mockPersonalQueryKey).not.toHaveBeenCalled();
});

it('reads the cached cursor from the query cache and merges incremental deltas', async () => {
  const baseInput = {
    triggerId: 'trigger',
    requestId: 'request',
    organizationId: 'org',
    errorsOnly: true,
  };
  const messages = [storedMessage('m1', 'one'), storedMessage('m2', 'two')];
  const logs = [logEntry('one'), logEntry('two')];
  const initial = applyWebhookRequestLogsCursor(logsSnapshot(messages, logs));
  const appended = storedMessage('m3', 'three');
  const appendedMessages = [storedMessage('m1', 'one'), storedMessage('m2', 'two'), appended];
  const appendedLogs = [logEntry('one'), logEntry('two'), logEntry('three')];
  const delta = applyWebhookRequestLogsCursor(
    logsSnapshot(appendedMessages, appendedLogs),
    initial.nextCursor
  );
  expect(delta).toMatchObject({ incremental: true, fromIndex: 2, logFromIndex: 2 });

  mockFetchLogs.mockResolvedValueOnce(initial).mockResolvedValueOnce(delta);
  render({ organizationId: 'org' });
  const options = capturedQueryOptions();
  expect(options.queryKey).toEqual(['personal', baseInput]);

  const client = new QueryClient();
  const context = { queryKey: options.queryKey, client };

  const first = await options.queryFn(context);
  expect(mockFetchLogs).toHaveBeenLastCalledWith(baseInput);
  expect(first.transcript?.messages).toEqual(messages);
  client.setQueryData(options.queryKey, first);

  const second = await options.queryFn(context);
  expect(mockFetchLogs).toHaveBeenLastCalledWith({
    ...baseInput,
    cursor: initial.nextCursor,
  });
  expect(second).not.toBe(first);
  expect(second.transcript?.messages).toEqual(appendedMessages);
  expect(second.transcript?.messages[0]).toBe(first.transcript?.messages[0]);
  expect(second.transcript?.messages[1]).toBe(first.transcript?.messages[1]);
  expect(second.transcript?.messages[2]).toBe(appended);
  expect(second.logs[0]).toBe(first.logs[0]);
  expect(second.logs[1]).toBe(first.logs[1]);
  expect(second.logs[2]).toBe(appendedLogs[2]);
  client.setQueryData(options.queryKey, second);
  const cachedSecond = client.getQueryData<WebhookRequestLogsResult>(options.queryKey);
  expect(cachedSecond).toBeDefined();

  const unchanged = applyWebhookRequestLogsCursor(
    logsSnapshot(appendedMessages, appendedLogs),
    second.nextCursor
  );
  expect(unchanged).toMatchObject({ incremental: true, fromIndex: 3, logFromIndex: 3 });
  mockFetchLogs.mockResolvedValueOnce(unchanged);
  expect(await options.queryFn(context)).toBe(cachedSecond);

  mockUseQuery.mockReturnValue({
    data: second,
    isLoading: false,
    isFetching: false,
    refetch: jest.fn(),
  });
  render({ organizationId: 'org' });
  expect(capturedQueryOptions().queryKey).toEqual(['personal', baseInput]);
});

it('does not send a stale cursor after the cached snapshot is evicted', async () => {
  const baseInput = {
    triggerId: 'trigger',
    requestId: 'request',
    organizationId: 'org',
    errorsOnly: true,
  };
  const initial = applyWebhookRequestLogsCursor(
    logsSnapshot([storedMessage('m1', 'one'), storedMessage('m2', 'two')], [logEntry('one')])
  );
  const freshMessages = [
    storedMessage('m1', 'one'),
    storedMessage('m2', 'two'),
    storedMessage('m3', 'three'),
  ];
  const freshLogs = [logEntry('one'), logEntry('two'), logEntry('three')];
  const freshFull = applyWebhookRequestLogsCursor(logsSnapshot(freshMessages, freshLogs));
  mockFetchLogs.mockImplementation(async (input: QueryOptionsInput) => {
    if (typeof input.cursor === 'string') {
      return applyWebhookRequestLogsCursor(logsSnapshot(freshMessages, freshLogs), input.cursor);
    }
    return freshFull;
  });

  render({ organizationId: 'org' });
  const options = capturedQueryOptions();
  const client = new QueryClient();
  client.setQueryData(options.queryKey, initial);
  client.removeQueries({ queryKey: options.queryKey });
  mockFetchLogs.mockClear();

  const result = await options.queryFn({ queryKey: options.queryKey, client });
  expect(mockFetchLogs).toHaveBeenCalledTimes(1);
  expect(mockFetchLogs.mock.calls[0]?.[0]).toEqual(baseInput);
  expect(result).toBe(freshFull);
  expect(result.transcript?.messages).toEqual(freshMessages);
});

it('refetches a full snapshot when an incremental delta cannot be merged', async () => {
  const baseInput = {
    triggerId: 'trigger',
    requestId: 'request',
    organizationId: 'org',
    errorsOnly: true,
  };
  const messages = [storedMessage('m1', 'one'), storedMessage('m2', 'two')];
  const logs = [logEntry('one'), logEntry('two')];
  const initial = applyWebhookRequestLogsCursor(logsSnapshot(messages, logs));
  const freshMessages = [...messages, storedMessage('m3', 'three')];
  const freshLogs = [...logs, logEntry('three')];
  const delta = applyWebhookRequestLogsCursor(
    logsSnapshot(freshMessages, freshLogs),
    initial.nextCursor
  );
  const freshFull = applyWebhookRequestLogsCursor(logsSnapshot(freshMessages, freshLogs));
  mockFetchLogs.mockResolvedValueOnce({ ...delta, fromIndex: -1, logFromIndex: -1 });
  mockFetchLogs.mockResolvedValueOnce(freshFull);

  render({ organizationId: 'org' });
  const options = capturedQueryOptions();
  const client = new QueryClient();
  client.setQueryData(options.queryKey, initial);

  const result = await options.queryFn({ queryKey: options.queryKey, client });
  expect(mockFetchLogs).toHaveBeenNthCalledWith(1, {
    ...baseInput,
    cursor: initial.nextCursor,
  });
  expect(mockFetchLogs).toHaveBeenNthCalledWith(2, baseInput);
  expect(result).toBe(freshFull);
  expect(result.transcript?.messages).toEqual(freshMessages);
});

it('reads the cursor for the admin endpoint from its own cached snapshot', async () => {
  const baseAdminInput = {
    triggerId: 'trigger',
    requestId: 'request',
    scope: 'organization',
    organizationId: 'org',
    errorsOnly: true,
  };
  const messages = [storedMessage('m1', 'one')];
  const logs = [logEntry('one')];
  const initial = applyWebhookRequestLogsCursor(logsSnapshot(messages, logs));
  const appended = storedMessage('m2', 'two');
  const delta = applyWebhookRequestLogsCursor(
    logsSnapshot([...messages, appended], [...logs, logEntry('two')]),
    initial.nextCursor
  );
  mockFetchLogs.mockResolvedValueOnce(initial).mockResolvedValueOnce(delta);

  render({ adminScope: { scope: 'organization', organizationId: 'org' } });
  const options = capturedQueryOptions();
  expect(options.queryKey).toEqual(['admin', baseAdminInput]);
  expect(mockPersonalQueryKey).not.toHaveBeenCalled();

  const client = new QueryClient();
  const context = { queryKey: options.queryKey, client };
  client.setQueryData(options.queryKey, await options.queryFn(context));
  const result = await options.queryFn(context);

  expect(mockFetchLogs).toHaveBeenLastCalledWith({
    ...baseAdminInput,
    cursor: initial.nextCursor,
  });
  expect(mockAdminQuery).toHaveBeenCalled();
  expect(mockPersonalQuery).not.toHaveBeenCalled();
  expect(result.transcript?.messages).toEqual([...messages, appended]);
  expect(mockPersonalQueryKey).not.toHaveBeenCalled();
});

it('forwards the abort signal to the raw query and omits it when absent', async () => {
  const baseInput = {
    triggerId: 'trigger',
    requestId: 'request',
    organizationId: 'org',
    errorsOnly: true,
  };
  mockFetchLogs.mockResolvedValue(applyWebhookRequestLogsCursor(logsSnapshot([], [])));
  render({ organizationId: 'org' });
  const options = capturedQueryOptions();
  const client = new QueryClient();

  await options.queryFn({ queryKey: options.queryKey, client });
  expect(mockFetchLogs).toHaveBeenLastCalledWith(baseInput);

  const controller = new AbortController();
  await options.queryFn({ queryKey: options.queryKey, client, signal: controller.signal });
  expect(mockFetchLogs).toHaveBeenLastCalledWith(baseInput, { signal: controller.signal });
});

it('renders shared-session chat with collapsed tool work and escaped output', () => {
  mockUseQuery.mockReturnValue({
    data: {
      processStatus: 'success',
      logsReady: true,
      transcript: {
        version: 'v2',
        messages: [
          {
            info: {
              id: 'user',
              role: 'user',
              sessionID: 'ses-fixture',
              time: { created: 1 },
              agent: 'code',
              model: { providerID: 'fixture', modelID: 'fixture' },
            },
            parts: [fixtureText('user-text', 'Inspect the webhook')],
          },
          fixtureAssistant('assistant', [
            fixtureTool('bash'),
            fixtureText('answer', '<script>bad</script>'),
          ]),
        ],
      },
    },
  });
  const html = render();
  expect(html).toContain('data-message-role="user"');
  expect(html).toContain('Inspect the webhook');
  expect(html).toContain('1 tool call');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain('&lt;script&gt;bad&lt;/script&gt;');
  expect(html).not.toContain('Auto-refreshing');
});

it('announces incremental execution output and auto-refresh status to screen readers', () => {
  mockUseQuery.mockReturnValue({
    data: {
      processStatus: 'inprogress',
      logsReady: true,
      transcript: {
        version: 'v2',
        messages: [storedMessage('m1', 'Working on the webhook')],
      },
    },
    isLoading: false,
    isFetching: false,
    refetch: jest.fn(),
  });
  const activeHtml = render();
  expect(activeHtml).toContain('role="log"');
  expect(activeHtml).toContain('aria-label="Cloud agent execution output"');
  expect(activeHtml).toContain('aria-live="polite"');
  expect(activeHtml).toContain('aria-atomic="false"');
  expect(activeHtml).toContain('aria-relevant="additions text"');
  expect(activeHtml).toContain('tabindex="0"');
  expect(activeHtml).toContain(
    '<span role="status" aria-live="polite" class="text-muted-foreground text-xs">Auto-refreshing</span>'
  );

  mockUseQuery.mockReturnValue({
    data: {
      processStatus: 'success',
      logsReady: true,
      transcript: {
        version: 'v2',
        messages: [storedMessage('m1', 'Finished the webhook')],
      },
    },
    isLoading: false,
    isFetching: false,
    refetch: jest.fn(),
  });
  const terminalHtml = render();
  expect(terminalHtml).toContain('role="log"');
  expect(terminalHtml).toContain('<span role="status" aria-live="polite" class="sr-only"></span>');
  expect(terminalHtml).not.toContain('Auto-refreshing');
});

it('renders older runs with the existing legacy chat renderer', () => {
  mockUseQuery.mockReturnValue({
    data: {
      processStatus: 'success',
      transcript: {
        version: 'v1',
        messages: [{ ts: 1, type: 'assistant', text: 'Legacy response' }],
      },
    },
  });
  const html = render();
  expect(html).toContain('data-legacy-message');
  expect(html).toContain('Legacy response');
});

it('keeps agent failures visible when the assistant has no parts', () => {
  mockUseQuery.mockReturnValue({
    data: {
      processStatus: 'failed',
      transcript: {
        version: 'v2',
        messages: [fixtureAssistant('failed', [])],
      },
      logs: [{ timestamp: '', eventType: 'error', message: 'Error: Provider quota exceeded' }],
    },
  });
  const html = render();
  expect(html).toContain('role="alert"');
  expect(html).toContain('Error: Provider quota exceeded');
});

it('shows logged errors when no transcript messages render', () => {
  mockUseQuery.mockReturnValue({
    data: {
      processStatus: 'failed',
      transcript: { version: 'v2', messages: [] },
      logs: [{ timestamp: '', eventType: 'error', message: 'Error: Provider quota exceeded' }],
    },
  });
  const html = render();
  expect(html).toContain('role="alert"');
  expect(html).toContain('Error: Provider quota exceeded');
  expect(html).not.toContain('No execution logs available for this run');
});

it('recovers from a rendering failure on updated data without resetting healthy conversations', () => {
  const boundary = new MessageErrorBoundary({ children: null, resetKey: 2 });
  const setState = jest.spyOn(boundary, 'setState').mockImplementation(() => {});
  boundary.componentDidUpdate({ children: null, resetKey: 1 });
  expect(setState).not.toHaveBeenCalled();
  boundary.state = { hasError: true, error: new Error('Incomplete snapshot') };
  boundary.componentDidUpdate({ children: null, resetKey: 2 });
  expect(setState).not.toHaveBeenCalled();
  boundary.componentDidUpdate({ children: null, resetKey: 1 });
  expect(setState).toHaveBeenCalledWith({ hasError: false, error: undefined });
});

it('shows loading, empty terminal, and error states', () => {
  mockUseQuery.mockReturnValue({ isLoading: true });
  expect(render()).toContain('Loading execution logs');
  mockUseQuery.mockReturnValue({ data: { logs: [], processStatus: 'failed' } });
  expect(render()).toContain('No execution logs available for this run');
  mockUseQuery.mockReturnValue({ error: new Error('storage unavailable') });
  expect(render()).toContain('Failed to load execution logs');
});

it('polls active runs and bounds terminal reconciliation to 30 seconds', () => {
  jest.useFakeTimers();
  try {
    render();
    const options = capturedPollingOptions();
    const active = { state: { data: { processStatus: 'inprogress' } } };
    const terminal = { state: { data: { processStatus: 'success' } } };
    expect(options.refetchInterval(active)).toBe(3000);
    expect(options.refetchInterval(terminal)).toBe(3000);
    jest.advanceTimersByTime(30_001);
    expect(options.refetchInterval(terminal)).toBe(false);
  } finally {
    jest.useRealTimers();
  }
});

it('does not poll already-terminal or non-active requests', () => {
  jest.useFakeTimers();
  try {
    mockUseQuery.mockReturnValue({
      data: { logs: [], processStatus: 'success' },
      isLoading: false,
      isFetching: false,
      refetch: jest.fn(),
    });
    render();
    const options = capturedPollingOptions();
    expect(options.refetchInterval({ state: { data: { processStatus: 'success' } } })).toBe(false);
    expect(options.refetchInterval({ state: { data: { processStatus: 'failed' } } })).toBe(false);
    expect(options.refetchInterval({ state: {} })).toBe(false);
    expect(options.refetchInterval({ state: { error: new Error('temporary') } })).toBe(false);

    jest.clearAllMocks();
    render();
    const freshOptions = capturedPollingOptions();
    expect(freshOptions.refetchInterval({ state: { data: { processStatus: 'failed' } } })).toBe(
      false
    );
  } finally {
    jest.useRealTimers();
  }
});

it('refreshes terminal logs once without arming reconciliation polling', () => {
  jest.useFakeTimers();
  try {
    const refetch = jest.fn();
    mockUseQuery.mockReturnValue({
      data: { logs: [], processStatus: 'success' },
      isLoading: false,
      isFetching: false,
      refetch,
    });
    render();
    const options = capturedPollingOptions();
    const { __state } = jest.requireMock('@/components/ui/button') as {
      __state: { onClick?: () => void };
    };
    const terminal = { state: { data: { processStatus: 'success' } } };
    expect(options.refetchInterval(terminal)).toBe(false);
    __state.onClick?.();
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(options.refetchInterval(terminal)).toBe(false);
    jest.advanceTimersByTime(30_001);
    expect(options.refetchInterval(terminal)).toBe(false);
  } finally {
    jest.useRealTimers();
  }
});

it('arms reconciliation only after observing an active status for the current request', () => {
  jest.useFakeTimers();
  try {
    render();
    const options = capturedPollingOptions();
    const captured = { state: { data: { processStatus: 'captured' } } };
    const terminal = { state: { data: { processStatus: 'success' } } };
    expect(options.refetchInterval(captured)).toBe(3000);
    expect(options.refetchInterval(terminal)).toBe(3000);
    jest.advanceTimersByTime(29_999);
    expect(options.refetchInterval(terminal)).toBe(3000);
    jest.advanceTimersByTime(2);
    expect(options.refetchInterval(terminal)).toBe(false);
  } finally {
    jest.useRealTimers();
  }
});

it('stops polling and retrying when access is denied', () => {
  const error = new TRPCClientError('Forbidden', {
    result: {
      error: { message: 'Forbidden', code: -32003, data: { code: 'FORBIDDEN' } },
    },
  });
  mockUseQuery.mockReturnValue({
    error,
    data: {
      processStatus: 'inprogress',
      transcript: {
        version: 'v1',
        messages: [{ ts: 1, type: 'assistant', text: 'Previously cached output' }],
      },
    },
  });
  const html = render();
  expect(html).toContain('you do not have access to this run');
  expect(html).not.toContain('Previously cached output');
  const options = capturedPollingOptions();
  expect(options.refetchInterval({ state: { error } })).toBe(false);
  expect(options.retry(0, error)).toBe(false);
  expect(options.retry(0, new Error('temporary'))).toBe(true);
  expect(options.retry(3, new Error('temporary'))).toBe(false);
});

jest.mock('@/components/cloud-agent-next/worktree-review', () => ({
  parseWorktreeReviewMessage: () => null,
}));
jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) =>
    React.createElement('p', null, children),
}));
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }));
