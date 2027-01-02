import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { TRPCClientError } from '@trpc/client';
import { NETWORK_SECRET_STORE_REJECTION_MESSAGES } from '@kilocode/worker-utils/network-secrets';
import { generateKiloSessionId } from '@kilocode/session-ingest-contracts';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { LocalChatFailure } from './LocalChatFailure';
import type {
  LocalSessionDraft,
  LocalSessionsProvider as LocalSessionsProviderComponent,
  SendLocalSession,
  useLocalSessions as UseLocalSessions,
} from './LocalSessionsProvider';
import { readStoredLocalSessions, writeStoredLocalSessions } from './local-session-storage';

let mockBrowserViewer: {
  status: string;
  kiloUserId?: string;
  identityUnavailable?: boolean;
} = {
  status: 'authenticated',
  kiloUserId: 'user-a',
};
let mockUtsStatus: { viewerSession: string | null } | null = { viewerSession: 'session-a' };

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => mockBrowserViewer,
  useUtsBrowserStatus: () => mockUtsStatus,
}));

let LocalSessionsProvider: typeof LocalSessionsProviderComponent;
let useLocalSessions: typeof UseLocalSessions;

beforeAll(async () => {
  // Load the provider after the viewer mock is registered so it resolves the mock.
  ({ LocalSessionsProvider, useLocalSessions } = await import('./LocalSessionsProvider'));
});

const draft: LocalSessionDraft = {
  organizationId: null,
  worktreeId: null,
  repository: 'kilo/repo',
  branch: 'main',
  composer: null,
  firstMessage: { id: 'message-1', prompt: 'Fix this', attachmentNames: ['notes.txt'] },
  request: {
    kind: 'new-session',
    input: {
      githubRepo: 'kilo/repo',
      prompt: 'Fix this',
      mode: 'code',
      model: 'test/model',
      initialMessageId: 'message-1',
      attachments: { path: 'message-1', files: ['notes.txt'] },
    },
  },
};

const definitiveError = { message: 'Not allowed', data: { code: 'FORBIDDEN' } };
let sessions: ReturnType<typeof UseLocalSessions>;

function Probe() {
  sessions = useLocalSessions();
  return null;
}

function FailureBanner() {
  const { localSessions } = useLocalSessions();
  const failed = localSessions.find(session => session.sync.state === 'failed');
  if (!failed) return null;
  return createElement(LocalChatFailure, {
    session: failed,
    onRetry: () => {},
    onDiscard: () => {},
  });
}

function serverRefusal(code: 'BAD_REQUEST' | 'INTERNAL_SERVER_ERROR', message: string) {
  return new TRPCClientError(message, {
    result: {
      error: {
        code: code === 'BAD_REQUEST' ? -32600 : -32603,
        message,
        data: { code },
      },
    },
  });
}

describe('LocalSessionsProvider discard ownership', () => {
  let root: Root;
  let container: HTMLElement;
  let previous: Record<string, unknown>;
  const onDiscard = jest.fn<(session: Parameters<SendLocalSession>[0]) => void>();
  const onAdopted = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    mockBrowserViewer = { status: 'authenticated', kiloUserId: 'user-a' };
    mockUtsStatus = { viewerSession: 'session-a' };
    const requireFromHere = createRequire(__filename);
    let linkedom: string;
    try {
      linkedom = requireFromHere.resolve('linkedom');
    } catch {
      linkedom = '../../../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom';
    }
    const { parseHTML } = requireFromHere(linkedom) as {
      parseHTML: (html: string) => { window: Window; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const storage = new Map<string, string>();
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    });
    previous = {
      React: (globalThis as { React?: typeof React }).React,
      window: globalThis.window,
      document: globalThis.document,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
        .IS_REACT_ACT_ENVIRONMENT,
    };
    Object.assign(globalThis, { React, window, document, IS_REACT_ACT_ENVIRONMENT: true });
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing root');
    container = rootElement;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    jest.useRealTimers();
    Object.assign(globalThis, previous);
  });

  function render(send: SendLocalSession, currentUserId = 'user-a') {
    act(() => {
      root.render(
        createElement(LocalSessionsProvider, {
          storageKey: 'test',
          currentUserId,
          send,
          onAdopted,
          onDiscard,
          children: createElement(
            React.Fragment,
            null,
            createElement(Probe),
            createElement(FailureBanner)
          ),
        })
      );
    });
  }

  function mount(send: SendLocalSession, currentUserId = 'user-a') {
    render(send, currentUserId);
  }

  async function create() {
    let id: string | null = null;
    await act(async () => {
      id = sessions.createLocalSession(draft);
    });
    if (!id) throw new Error('Local session creation did not start');
    return id;
  }

  function dispatchStorage(
    key: string | null,
    newValue: string | null,
    storageArea: unknown = null
  ) {
    act(() => {
      const event = new window.Event('storage');
      Object.assign(event, { key, newValue, storageArea });
      window.dispatchEvent(event);
    });
  }

  it('drops a discarded prompt when another tab announces sign-out', async () => {
    mount(async () => {
      throw definitiveError;
    });
    const id = await create();
    act(() => sessions.discardLocalSession(id));
    expect(sessions.discardedPrompt).toBe('Fix this');

    dispatchStorage('unrelated-key', 'changed');
    dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: { trigger: 'signin' } })
    );
    dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
      {}
    );
    expect(sessions.discardedPrompt).toBe('Fix this');

    dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: { trigger: 'signout' } })
    );
    expect(sessions.discardedPrompt).toBeNull();
  });

  it('retires stored local sessions on peer sign-out and blocks later discard or retry', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
    const send = jest
      .fn<SendLocalSession>()
      .mockRejectedValueOnce(definitiveError)
      .mockRejectedValue({ message: 'creation_in_progress', data: { code: 'CONFLICT' } });
    mount(send);
    const failedId = await create();
    act(() => sessions.discardLocalSession(failedId));
    expect(sessions.discardedPrompt).toBe('Fix this');
    const id = await create();
    expect(sessions.localSessions).toHaveLength(1);
    expect(window.sessionStorage.getItem('test')).not.toBeNull();
    expect(jest.getTimerCount()).toBe(1);

    dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: { trigger: 'signout' } })
    );

    expect(sessions.localSessions).toEqual([]);
    expect(sessions.discardedPrompt).toBeNull();
    expect(window.sessionStorage.getItem('test')).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
    act(() => sessions.discardLocalSession(id));
    expect(sessions.discardedPrompt).toBeNull();
    expect(sessions.retryLocalSession(id)).toBeNull();
    let createdAfterRetirement: string | null = 'not-null';
    act(() => {
      createdAfterRetirement = sessions.createLocalSession(draft);
    });
    expect(createdAfterRetirement).toBeNull();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(10000);
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([{ status: 'authenticated', kiloUserId: 'user-b' }, { status: 'unauthenticated' }])(
    'retires stored sessions without restoring when the initial viewer does not match: %j',
    async viewer => {
      const id = generateKiloSessionId();
      writeStoredLocalSessions('test', [
        {
          ...draft,
          kiloSessionId: id,
          operationKey: '00000000-0000-4000-8000-000000000003',
          createdAt: '2026-10-21T12:00:00.000Z',
          sync: { state: 'syncing' },
        },
      ]);
      mockBrowserViewer = viewer;
      const send = jest.fn<SendLocalSession>();
      mount(send);
      await act(async () => {});

      expect(sessions.localSessions).toEqual([]);
      expect(sessions.restored).toBe(true);
      expect(send).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem('test')).toBeNull();
      let created: string | null = 'not-null';
      act(() => {
        created = sessions.createLocalSession(draft);
      });
      expect(created).toBeNull();
    }
  );

  it('refuses new sessions until the initial viewer check resolves', async () => {
    mockBrowserViewer = { status: 'loading' };
    const send = jest.fn<SendLocalSession>(async (_session, attempt) => attempt.kiloSessionId);
    mount(send);

    expect(sessions.restored).toBe(false);
    let created: string | null = 'not-null';
    act(() => {
      created = sessions.createLocalSession(draft);
    });
    expect(created).toBeNull();
    expect(sessions.localSessions).toEqual([]);
    expect(send).not.toHaveBeenCalled();

    mockBrowserViewer = { status: 'authenticated', kiloUserId: 'user-a' };
    render(send);
    await act(async () => {});

    expect(sessions.restored).toBe(true);
    const createdId = await create();
    expect(sessions.localSessions.map(session => session.kiloSessionId)).toEqual([createdId]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps stored sessions on an unavailable viewer read without replaying them', async () => {
    const storedId = generateKiloSessionId();
    writeStoredLocalSessions('test', [
      {
        ...draft,
        kiloSessionId: storedId,
        operationKey: '00000000-0000-4000-8000-000000000004',
        createdAt: '2026-10-21T12:00:00.000Z',
        sync: { state: 'syncing' },
      },
    ]);
    mockBrowserViewer = {
      status: 'authenticated',
      kiloUserId: undefined,
      identityUnavailable: true,
    };
    const send = jest.fn<SendLocalSession>(() => new Promise(() => {}));
    mount(send);
    await act(async () => {});

    expect(sessions.restored).toBe(true);
    expect(sessions.localSessions).toEqual([]);
    expect(readStoredLocalSessions('test').map(session => session.kiloSessionId)).toEqual([
      storedId,
    ]);
    expect(send).not.toHaveBeenCalled();

    const createdId = await create();
    expect(sessions.localSessions.map(session => session.kiloSessionId)).toEqual([createdId]);
    expect(readStoredLocalSessions('test').map(session => session.kiloSessionId)).toEqual([
      storedId,
      createdId,
    ]);
  });

  it('removes a session created and discarded during an unavailable viewer read', async () => {
    const storedId = generateKiloSessionId();
    writeStoredLocalSessions('test', [
      {
        ...draft,
        kiloSessionId: storedId,
        operationKey: '00000000-0000-4000-8000-000000000006',
        createdAt: '2026-10-21T12:00:00.000Z',
        sync: { state: 'syncing' },
      },
    ]);
    mockBrowserViewer = {
      status: 'authenticated',
      kiloUserId: undefined,
      identityUnavailable: true,
    };
    const send = jest.fn<SendLocalSession>(() => new Promise(() => {}));
    mount(send);
    await act(async () => {});
    const createdId = await create();

    await act(async () => {
      sessions.discardLocalSession(createdId);
    });

    expect(sessions.localSessions).toEqual([]);
    expect(readStoredLocalSessions('test').map(session => session.kiloSessionId)).toEqual([
      storedId,
    ]);

    mockBrowserViewer = { status: 'authenticated', kiloUserId: 'user-a' };
    render(send);
    await act(async () => {});

    expect(sessions.localSessions.map(session => session.kiloSessionId)).toEqual([storedId]);
    expect(readStoredLocalSessions('test').map(session => session.kiloSessionId)).toEqual([
      storedId,
    ]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('restores stored sessions and keeps ones created during an unavailable read when the viewer later matches', async () => {
    const storedId = generateKiloSessionId();
    writeStoredLocalSessions('test', [
      {
        ...draft,
        kiloSessionId: storedId,
        operationKey: '00000000-0000-4000-8000-000000000005',
        createdAt: '2026-10-21T12:00:00.000Z',
        sync: { state: 'syncing' },
      },
    ]);
    mockBrowserViewer = {
      status: 'authenticated',
      kiloUserId: undefined,
      identityUnavailable: true,
    };
    const send = jest.fn<SendLocalSession>(() => new Promise(() => {}));
    mount(send);
    await act(async () => {});
    const createdId = await create();

    mockBrowserViewer = { status: 'authenticated', kiloUserId: 'user-a' };
    render(send);
    await act(async () => {});

    expect(sessions.localSessions.map(session => session.kiloSessionId)).toEqual([
      storedId,
      createdId,
    ]);
    expect(readStoredLocalSessions('test').map(session => session.kiloSessionId)).toEqual([
      storedId,
      createdId,
    ]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('retires a session created during an unavailable read when the viewer later differs', async () => {
    mockBrowserViewer = {
      status: 'authenticated',
      kiloUserId: undefined,
      identityUnavailable: true,
    };
    const send = jest.fn<SendLocalSession>(() => new Promise(() => {}));
    mount(send);
    await act(async () => {});
    await create();

    mockBrowserViewer = { status: 'authenticated', kiloUserId: 'user-b' };
    render(send);
    await act(async () => {});

    expect(sessions.localSessions).toEqual([]);
    expect(window.sessionStorage.getItem('test')).toBeNull();
    let created: string | null = 'not-null';
    act(() => {
      created = sessions.createLocalSession(draft);
    });
    expect(created).toBeNull();
  });

  it('ignores a late in-flight send resolution after retirement', async () => {
    let resolveSend: ((id: string) => void) | undefined;
    mount(
      () =>
        new Promise(resolve => {
          resolveSend = resolve;
        })
    );
    await create();

    dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: { trigger: 'signout' } })
    );
    await act(async () => resolveSend?.('ses_server'));

    expect(sessions.localSessions).toEqual([]);
    expect(onAdopted).not.toHaveBeenCalled();
  });

  it('ignores a late in-flight send rejection after retirement', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
    let rejectSend: ((error: unknown) => void) | undefined;
    const send = jest.fn<SendLocalSession>(
      () =>
        new Promise((_, reject) => {
          rejectSend = reject;
        })
    );
    mount(send);
    await create();

    dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: { trigger: 'signout' } })
    );
    await act(async () =>
      rejectSend?.({ message: 'creation_in_progress', data: { code: 'CONFLICT' } })
    );

    expect(sessions.localSessions).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('cleans up a definitively failed session once and restores its prompt', async () => {
    mount(async () => {
      throw definitiveError;
    });
    const id = await create();
    expect(sessions.localSessions[0]?.sync).toMatchObject({
      state: 'failed',
      retrySameAttempt: false,
    });
    const failed = sessions.localSessions[0];

    act(() => {
      sessions.discardLocalSession(id);
      sessions.discardLocalSession(id);
    });

    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(onDiscard).toHaveBeenCalledWith(failed);
    expect(sessions.localSessions).toEqual([]);
    expect(sessions.discardedPrompt).toBe('Fix this');
  });

  it.each([
    new Error('Network disconnected'),
    { message: 'Timed out', data: { code: 'TIMEOUT' } },
    { message: 'Server error', data: { code: 'INTERNAL_SERVER_ERROR' } },
  ])('does not clean up an ambiguous failure: %j', async error => {
    mount(async () => {
      throw error;
    });
    const id = await create();
    expect(sessions.localSessions[0]?.sync).toMatchObject({
      state: 'failed',
      retrySameAttempt: true,
    });

    act(() => sessions.discardLocalSession(id));

    expect(sessions.localSessions).toEqual([]);
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it('retains uploads on retry, including discard before the retry renders', async () => {
    const send = jest
      .fn<SendLocalSession>()
      .mockRejectedValueOnce(definitiveError)
      .mockImplementation(() => new Promise(() => {}));
    mount(send);
    const id = await create();

    act(() => {
      const retriedId = sessions.retryLocalSession(id);
      if (!retriedId) throw new Error('Retry did not start');
      sessions.discardLocalSession(retriedId);
    });

    expect(send).toHaveBeenCalledTimes(2);
    const retried = send.mock.calls[1]?.[0];
    if (retried?.request.kind !== 'new-session' || draft.request.kind !== 'new-session') {
      throw new Error('Retry did not send a request');
    }
    expect(retried.request).toEqual({
      ...draft.request,
      input: { ...draft.request.input, initialMessageId: expect.any(String) },
    });
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it('renews the initial message id when a definite failure retries as a new session attempt', async () => {
    const send = jest
      .fn<SendLocalSession>()
      .mockRejectedValueOnce(definitiveError)
      .mockImplementation(() => new Promise(() => {}));
    mount(send);
    const id = await create();

    let retriedId = '';
    act(() => {
      retriedId = sessions.retryLocalSession(id) ?? '';
    });

    expect(retriedId).not.toBe(id);
    expect(send).toHaveBeenCalledTimes(2);
    const initial = send.mock.calls[0]?.[0];
    const retried = send.mock.calls[1]?.[0];
    if (initial?.request.kind !== 'new-session' || retried?.request.kind !== 'new-session') {
      throw new Error('Retry did not send a request');
    }
    expect(initial.request.input.initialMessageId).toBe('message-1');
    expect(retried.kiloSessionId).toBe(retriedId);
    expect(retried.operationKey).not.toBe(initial.operationKey);
    expect(retried.request.input.initialMessageId).toEqual(expect.any(String));
    expect(retried.request.input.initialMessageId).not.toBe('message-1');
    expect(retried.firstMessage?.id).toBe(retried.request.input.initialMessageId);
  });

  it('retains uncertainty after an ambiguous attempt is retried and fails definitively', async () => {
    const send = jest
      .fn<SendLocalSession>()
      .mockRejectedValueOnce(new Error('Network disconnected'))
      .mockRejectedValueOnce(definitiveError);
    mount(send);
    const id = await create();

    await act(async () => {
      expect(sessions.retryLocalSession(id)).toBe(id);
    });
    expect(sessions.localSessions[0]?.sync).toMatchObject({
      state: 'failed',
      retrySameAttempt: false,
    });
    const retried = send.mock.calls[1]?.[0];
    if (retried?.request.kind !== 'new-session') throw new Error('Retry did not send a request');
    expect(retried.request.input.initialMessageId).toBe('message-1');
    expect(retried.firstMessage?.id).toBe('message-1');
    act(() => sessions.discardLocalSession(id));

    expect(onDiscard).not.toHaveBeenCalled();
  });

  it('does not release a restored request that fails definitively on replay', async () => {
    const id = generateKiloSessionId();
    writeStoredLocalSessions('test', [
      {
        ...draft,
        kiloSessionId: id,
        operationKey: '00000000-0000-4000-8000-000000000001',
        createdAt: '2026-10-21T12:00:00.000Z',
        sync: { state: 'syncing' },
      },
    ]);
    mount(async () => {
      throw definitiveError;
    });
    await act(async () => {});
    expect(sessions.localSessions[0]?.sync).toMatchObject({
      state: 'failed',
      retrySameAttempt: false,
    });

    act(() => sessions.discardLocalSession(id));

    expect(sessions.localSessions).toEqual([]);
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it('does not release after in-progress polling ends in a definitive failure', async () => {
    jest.useFakeTimers();
    const send = jest
      .fn<SendLocalSession>()
      .mockRejectedValueOnce({ message: 'creation_in_progress', data: { code: 'CONFLICT' } })
      .mockRejectedValueOnce(definitiveError);
    mount(send);
    const id = await create();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1000);
    });
    expect(sessions.localSessions[0]?.sync.state).toBe('failed');

    act(() => sessions.discardLocalSession(id));

    expect(onDiscard).not.toHaveBeenCalled();
  });

  it('does not clean up an unresolved request or its late completion', async () => {
    let complete: ((id: string) => void) | undefined;
    mount(
      () =>
        new Promise(resolve => {
          complete = resolve;
        })
    );
    const id = await create();

    act(() => sessions.discardLocalSession(id));
    await act(async () => complete?.(id));

    expect(sessions.localSessions).toEqual([]);
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it('does not clean up sessions reconciled with the server', async () => {
    mount(async () => {
      throw definitiveError;
    });
    const id = await create();

    act(() => sessions.settleLocalSessions(new Set([id]), null));

    expect(sessions.localSessions).toEqual([]);
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it('does not clean up a failed session reconciled and discarded in the same task', async () => {
    mount(async () => {
      throw definitiveError;
    });
    const id = await create();
    expect(sessions.localSessions[0]?.sync).toMatchObject({
      state: 'failed',
      canReleaseUploads: true,
    });

    act(() => {
      sessions.settleLocalSessions(new Set([id]), null);
      sessions.discardLocalSession(id);
    });

    expect(sessions.localSessions).toEqual([]);
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it.each(['same-id', 'adopted-id'])('does not clean up a successful %s session', async kind => {
    mount(async (_session, attempt) => (kind === 'same-id' ? attempt.kiloSessionId : 'ses_server'));
    const id = await create();

    act(() => sessions.discardLocalSession(id));

    expect(onDiscard).not.toHaveBeenCalled();
    if (kind === 'adopted-id') expect(onAdopted).toHaveBeenCalledWith(id, 'ses_server');
  });

  it('shows the stored-secret refusal sentence in the failed banner', async () => {
    mount(async () => {
      throw serverRefusal('BAD_REQUEST', NETWORK_SECRET_STORE_REJECTION_MESSAGES.stored_by_kilo);
    });
    await create();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('This session was not created.');
    expect(alert?.textContent).toContain(NETWORK_SECRET_STORE_REJECTION_MESSAGES.stored_by_kilo);
    expect(alert?.textContent).not.toContain('Something went wrong. Please retry in a moment.');
    expect([...container.querySelectorAll('button')].map(button => button.textContent)).toEqual([
      'Retry',
      'Discard',
    ]);
  });

  it('keeps the generic copy for a refusal whose text is not safe to show', async () => {
    mount(async () => {
      throw serverRefusal('BAD_REQUEST', 'Session not found');
    });
    await create();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('This session was not created.');
    expect(alert?.textContent).toContain('Something went wrong. Please retry in a moment.');
    expect(alert?.textContent).not.toContain('Session not found');
  });

  it('cancels pending retry timers when unmounted', async () => {
    // React's act scheduling uses microtasks and immediates; only fake timers for retry delays.
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
    const send = jest
      .fn<SendLocalSession>()
      .mockRejectedValue({ message: 'creation_in_progress', data: { code: 'CONFLICT' } });
    mount(send);
    await create();

    act(() => root.unmount());
    expect(jest.getTimerCount()).toBe(0);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(10000);
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('ignores a late send resolution after unmount', async () => {
    let resolveSend: ((id: string) => void) | undefined;
    mount(
      () =>
        new Promise(resolve => {
          resolveSend = resolve;
        })
    );
    await create();

    act(() => root.unmount());
    await act(async () => resolveSend?.('ses_server'));

    expect(onAdopted).not.toHaveBeenCalled();
  });

  it('does not schedule a retry after a late rejection following unmount', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
    let rejectSend: ((error: unknown) => void) | undefined;
    const send = jest.fn<SendLocalSession>(
      () =>
        new Promise((_, reject) => {
          rejectSend = reject;
        })
    );
    mount(send);
    await create();

    act(() => root.unmount());
    await act(async () =>
      rejectSend?.({ message: 'creation_in_progress', data: { code: 'CONFLICT' } })
    );
    expect(jest.getTimerCount()).toBe(0);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(10000);
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('loads a stored failure written before the reason existed', async () => {
    const id = generateKiloSessionId();
    writeStoredLocalSessions('test', [
      {
        ...draft,
        kiloSessionId: id,
        operationKey: '00000000-0000-4000-8000-000000000002',
        createdAt: '2026-11-01T12:00:00.000Z',
        sync: {
          state: 'failed',
          message: 'Connection failed. Please retry in a moment.',
          retrySameAttempt: true,
          billingFailure: null,
        },
      },
    ]);
    mount(() => new Promise(() => {}));
    await act(async () => {});

    expect(sessions.localSessions[0]?.kiloSessionId).toBe(id);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Connection failed. Please retry in a moment.'
    );
  });
});
