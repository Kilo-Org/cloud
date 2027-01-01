/* eslint-disable id-length, jest/no-untyped-mock-factory, max-lines, sort-keys, vitest/prefer-import-in-mock -- test fixture mocks mirror the sidepanel provider boundary */
// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement as h } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  activeSessionsQueryKey,
  sessionHistoryQueryKey,
} from '../../src/shared/side-panel-query-options';
import { AgentsNewSession } from './agents-new-session';

interface Repository {
  readonly id: number;
  readonly name: string;
  readonly fullName: string;
  readonly private: boolean;
}

const { modelPickerRenderMock, scrollToIndexMock, useVirtualizerMock } = vi.hoisted(() => ({
  modelPickerRenderMock: vi.fn(),
  scrollToIndexMock: vi.fn(),
  useVirtualizerMock: vi.fn(),
}));

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: useVirtualizerMock,
}));

vi.mock('./model-picker', () => ({
  ModelPicker: () => {
    modelPickerRenderMock();
    return null;
  },
}));

let repositories: Repository[] = [];
const prepareSessionMutate = vi.fn<(input: unknown) => Promise<{ kiloSessionId: string }>>();

function resolved<Value>(value: Value): Promise<Value> {
  return Promise.resolve(value);
}

function resolvedVoid(): Promise<void> {
  return Promise.resolve();
}

const noop = (): void => {};

vi.mock('@/src/shared/kilo-api-url', () => ({
  getKiloApiBaseUrl: () => 'https://app.kilo.test',
}));

vi.mock('@/src/shared/analytics', () => ({
  CONVERSATION_CREATED_EVENT: 'conversation_created',
  captureEvent: vi.fn(),
}));

vi.mock('./use-gateway-models', () => ({
  useGatewayModels: () => ({
    isLoading: false,
    modelLoadError: undefined,
    modelOptions: [
      {
        id: 'anthropic/claude-sonnet-4.5',
        isPreferred: true,
        name: 'Claude Sonnet 4.5',
        variants: [],
      },
    ],
    refetchModels: resolvedVoid,
  }),
}));

vi.mock('./use-model-preferences', () => ({
  useModelPreferences: () => ({
    favorites: new Set<string>(),
    lastSelected: null,
    refetch: resolvedVoid,
    status: 'ready',
    toggleError: false,
    toggleFavorite: noop,
  }),
}));

vi.mock('./account-credential-context', () => ({
  useAccountCredential: () => ({
    apiBaseUrl: 'https://app.kilo.test',
    identity: 'test-account',
    tokenFor: () => resolved('test-token'),
  }),
}));

vi.mock('./agents-provider', () => ({
  useExtensionAgents: () => ({
    isActive: true,
    manager: { noteSpawnedSession: noop },
    organizationId: null,
    store: {},
    token: 'token-a',
    trpcClient: {
      activeSessions: {
        list: { query: () => resolved({ sessions: [] }) },
        listInstances: { query: () => resolved({ instances: [] }) },
      },
      cliSessionsV2: {
        list: { query: () => resolved({ cliSessions: [] }) },
      },
      cloudAgentNext: {
        listGitHubRepositories: {
          query: () => resolved({ integrationInstalled: true, repositories }),
        },
        prepareSession: {
          mutate: (input: unknown) => prepareSessionMutate(input),
        },
      },
      modelPreferences: {
        setLastSelected: { mutate: () => resolvedVoid() },
      },
      organizations: {
        cloudAgentNext: {
          listGitHubRepositories: {
            query: () => resolved({ integrationInstalled: true, repositories }),
          },
        },
      },
    },
    userWebConnection: {
      isConnected: () => true,
      onConnectionChange: () => noop,
      onSessionEvent: () => noop,
    },
  }),
}));

const makeQueryClient = (): QueryClient =>
  new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });

const newSessionElement = (queryClient: QueryClient, onCreated = vi.fn()) =>
  h(
    QueryClientProvider,
    { client: queryClient },
    h(AgentsNewSession, { onCancel: noop, onCreated })
  );

const renderNewSession = (queryClient: QueryClient, onCreated = vi.fn()) =>
  render(newSessionElement(queryClient, onCreated));

const repoOptionButtons = (): HTMLElement[] =>
  screen.getAllByRole('button').filter(button => /^org\/repo-\d+$/.test(button.textContent ?? ''));

let virtualWindowStart = 0;

const setupVirtualizerMock = (): void => {
  virtualWindowStart = 0;
  useVirtualizerMock.mockReset();
  scrollToIndexMock.mockReset();
  useVirtualizerMock.mockImplementation((options: { readonly count: number }) => ({
    getTotalSize: () => options.count * 32,
    getVirtualItems: () => {
      const start = Math.min(virtualWindowStart, Math.max(0, options.count - 1));
      const length = Math.min(8, Math.max(0, options.count - start));
      return Array.from({ length }, (_unused, offset) => {
        const index = start + offset;
        return { index, key: index, size: 32, start: index * 32 };
      });
    },
    scrollToIndex: scrollToIndexMock,
  }));
};

const setVirtualWindowStart = (windowStart: number): void => {
  virtualWindowStart = windowStart;
};

describe('new session form', () => {
  it('invalidates active sessions and marks cached history stale without refetching after cloud creation', async () => {
    setupVirtualizerMock();
    prepareSessionMutate.mockReset();
    prepareSessionMutate.mockResolvedValue({ kiloSessionId: 'session-1' });
    repositories = [{ fullName: 'org/repo', id: 1, name: 'repo', private: false }];
    const queryClient = makeQueryClient();
    const historyKey = sessionHistoryQueryKey({ organizationId: null, token: 'token-a' });
    queryClient.setQueryData(historyKey, {
      pageParams: [undefined],
      pages: [{ cliSessions: [], nextCursor: null }],
    });
    const onCreated = vi.fn();
    const { container } = renderNewSession(queryClient, onCreated);

    await waitFor(() => {
      expect(container.textContent).toContain('org/repo');
    });
    fireEvent.change(screen.getByLabelText('What would you like to do?'), {
      target: { value: 'Fix the build' },
    });
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Start session' }).getAttribute('disabled')
      ).toBeNull();
    });

    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));

    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith('session-1');
    });
    const invalidatedKeys = invalidateSpy.mock.calls.map(([filters]) => filters?.queryKey);
    expect(invalidatedKeys).toStrictEqual([
      activeSessionsQueryKey({ organizationId: null, token: 'token-a' }),
      historyKey,
    ]);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: historyKey,
      refetchType: 'none',
    });
    expect(queryClient.getQueryState(historyKey)?.isInvalidated).toBe(true);
  });

  it('renders a bounded window of repository options and keeps filtering and selection working', async () => {
    setupVirtualizerMock();
    prepareSessionMutate.mockReset();
    prepareSessionMutate.mockResolvedValue({ kiloSessionId: 'session-1' });
    repositories = Array.from({ length: 200 }, (_unused, index) => ({
      fullName: `org/repo-${index}`,
      id: index + 1,
      name: `repo-${index}`,
      private: index % 2 === 0,
    }));
    const queryClient = makeQueryClient();
    renderNewSession(queryClient);

    const trigger = screen.getByRole('button', { name: 'Select repository' });
    await waitFor(() => {
      expect(trigger.getAttribute('disabled')).toBeNull();
    });
    fireEvent.click(trigger);

    const search = await screen.findByLabelText('Search repositories');
    await waitFor(() => {
      expect(useVirtualizerMock).toHaveBeenCalledWith(expect.objectContaining({ count: 200 }));
    });
    expect(screen.getByRole('group', { name: 'Repositories' })).toBeTruthy();
    expect(repoOptionButtons()).toHaveLength(8);
    expect(repoOptionButtons().length).toBeLessThan(repositories.length);

    const lowerSpy = vi.spyOn(String.prototype, 'toLowerCase');
    try {
      fireEvent.change(search, { target: { value: 'REPO-199' } });
      const repositoryFieldLowercaseCalls = lowerSpy.mock.contexts
        .map(String)
        .filter(value => value.includes('repo-'));
      expect(repositoryFieldLowercaseCalls).toHaveLength(0);
    } finally {
      lowerSpy.mockRestore();
    }

    await waitFor(() => {
      expect(repoOptionButtons().map(button => button.textContent)).toStrictEqual(['org/repo-199']);
    });
    fireEvent.click(repoOptionButtons()[0]!);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Select repository' }).textContent).toContain(
        'org/repo-199'
      );
    });
    expect(screen.queryByLabelText('Search repositories')).toBeNull();
  });

  it('moves keyboard focus across virtual repository rows and scrolls offscreen targets into view', async () => {
    setupVirtualizerMock();
    repositories = Array.from({ length: 200 }, (_unused, index) => ({
      fullName: `org/repo-${index}`,
      id: index + 1,
      name: `repo-${index}`,
      private: false,
    }));
    const queryClient = makeQueryClient();
    const view = renderNewSession(queryClient);
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Select repository' }).getAttribute('disabled')
      ).toBeNull();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Select repository' }));
    await waitFor(() => {
      expect(useVirtualizerMock).toHaveBeenCalledWith(expect.objectContaining({ count: 200 }));
    });

    const buttons = repoOptionButtons();
    buttons[0]!.focus();
    fireEvent.keyDown(buttons[0]!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(repoOptionButtons()[1]);
    fireEvent.keyDown(repoOptionButtons()[1]!, { key: 'Tab' });
    expect(document.activeElement).toBe(repoOptionButtons()[2]);
    fireEvent.keyDown(repoOptionButtons()[2]!, { key: 'Home' });
    expect(document.activeElement).toBe(repoOptionButtons()[0]);

    fireEvent.keyDown(repoOptionButtons()[0]!, { key: 'End' });
    expect(scrollToIndexMock).toHaveBeenCalledWith(199, { align: 'auto' });

    setVirtualWindowStart(192);
    view.rerender(newSessionElement(queryClient));
    await waitFor(() => {
      expect(document.activeElement?.textContent).toBe('org/repo-199');
    });
  });

  it('keeps sibling form controls from re-rendering while prompt keystrokes stay valid', async () => {
    setupVirtualizerMock();
    repositories = [{ fullName: 'org/repo', id: 1, name: 'repo', private: false }];
    modelPickerRenderMock.mockClear();
    const queryClient = makeQueryClient();
    renderNewSession(queryClient);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Select repository' }).textContent).toContain(
        'org/repo'
      );
    });
    modelPickerRenderMock.mockClear();
    const textarea = screen.getByLabelText('What would you like to do?');
    fireEvent.change(textarea, { target: { value: 'Fix' } });
    expect(
      screen.getByRole('button', { name: 'Start session' }).getAttribute('disabled')
    ).toBeNull();
    const rendersOnceValid = modelPickerRenderMock.mock.calls.length;

    fireEvent.change(textarea, { target: { value: 'Fix the' } });
    fireEvent.change(textarea, { target: { value: 'Fix the build' } });
    expect(modelPickerRenderMock).toHaveBeenCalledTimes(rendersOnceValid);

    fireEvent.change(textarea, { target: { value: 'Do' } });
    expect(screen.getByText('Enter at least 3 characters')).toBeTruthy();
    expect(modelPickerRenderMock).toHaveBeenCalledTimes(rendersOnceValid + 1);
  });

  it('defers textarea measurement to one animation frame per burst and clamps to the viewport', () => {
    setupVirtualizerMock();
    repositories = [];
    const expectedFrameCount = 1;
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const requestFrame = vi.fn((runFrame: FrameRequestCallback) => {
      const id = nextFrameId;
      nextFrameId += 1;
      frames.set(id, runFrame);
      return id;
    });
    const cancelFrame = vi.fn((id: number) => {
      frames.delete(id);
    });
    vi.stubGlobal('requestAnimationFrame', requestFrame);
    vi.stubGlobal('cancelAnimationFrame', cancelFrame);
    let scrollHeightReads = 0;
    const innerHeightSpy = vi.spyOn(globalThis.window, 'innerHeight', 'get').mockReturnValue(400);
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => {
        scrollHeightReads += 1;
        return 1000;
      },
    });

    try {
      renderNewSession(makeQueryClient());
      const textarea = screen.getByLabelText('What would you like to do?');
      requestFrame.mockClear();
      frames.clear();

      fireEvent.change(textarea, { target: { value: 'Fix' } });
      fireEvent.change(textarea, { target: { value: 'Fix the' } });
      fireEvent.change(textarea, { target: { value: 'Fix the build' } });

      expect([scrollHeightReads, textarea.style.height]).toStrictEqual([0, '']);
      expect(requestFrame).toHaveBeenCalledTimes(expectedFrameCount);
      expect(frames.size).toBe(expectedFrameCount);

      const [frameId, runFrame] = [...frames.entries()][0]!;
      frames.delete(frameId);
      runFrame(0);

      expect([scrollHeightReads, textarea.style.height]).toStrictEqual([1, '140px']);
    } finally {
      Reflect.deleteProperty(HTMLTextAreaElement.prototype, 'scrollHeight');
      innerHeightSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('cancels a pending textarea measurement frame on unmount', () => {
    setupVirtualizerMock();
    repositories = [];
    const expectedFrameCount = 1;
    let nextFrameId = 1;
    const frames = new Map<number, FrameRequestCallback>();
    const requestFrame = vi.fn((runFrame: FrameRequestCallback) => {
      const id = nextFrameId;
      nextFrameId += 1;
      frames.set(id, runFrame);
      return id;
    });
    const cancelFrame = vi.fn((id: number) => {
      frames.delete(id);
    });
    vi.stubGlobal('requestAnimationFrame', requestFrame);
    vi.stubGlobal('cancelAnimationFrame', cancelFrame);
    let scrollHeightReads = 0;
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => {
        scrollHeightReads += 1;
        return 120;
      },
    });

    try {
      const view = renderNewSession(makeQueryClient());
      const textarea = screen.getByLabelText('What would you like to do?');
      requestFrame.mockClear();
      frames.clear();

      fireEvent.change(textarea, { target: { value: 'Fix' } });
      expect(requestFrame).toHaveBeenCalledTimes(expectedFrameCount);
      const [pendingId] = [...frames.keys()];
      expect(pendingId).toBeDefined();

      view.unmount();

      expect(cancelFrame).toHaveBeenCalledWith(pendingId);
      expect(frames.size).toBe(0);
      expect(scrollHeightReads).toBe(0);
    } finally {
      Reflect.deleteProperty(HTMLTextAreaElement.prototype, 'scrollHeight');
      vi.unstubAllGlobals();
    }
  });

  it('submits the trimmed prompt on Ctrl+Enter and ignores IME composition', async () => {
    setupVirtualizerMock();
    const expectedSubmitCount = 1;
    prepareSessionMutate.mockReset();
    prepareSessionMutate.mockResolvedValue({ kiloSessionId: 'session-1' });
    repositories = [{ fullName: 'org/repo', id: 1, name: 'repo', private: false }];
    const queryClient = makeQueryClient();
    const onCreated = vi.fn();
    renderNewSession(queryClient, onCreated);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Select repository' }).textContent).toContain(
        'org/repo'
      );
    });
    const textarea = screen.getByLabelText('What would you like to do?');
    fireEvent.change(textarea, { target: { value: '  Fix the build  ' } });

    fireEvent.keyDown(textarea, { ctrlKey: true, isComposing: true, key: 'Enter' });
    expect(prepareSessionMutate).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { ctrlKey: true, key: 'Enter' });
    await waitFor(() => {
      expect(prepareSessionMutate).toHaveBeenCalledTimes(expectedSubmitCount);
    });
    expect(prepareSessionMutate.mock.calls[0]?.[0]).toMatchObject({ prompt: 'Fix the build' });
    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith('session-1');
    });
  });

  it('restores repository focus to a mounted row when scrolling unmounts the focused row', async () => {
    setupVirtualizerMock();
    repositories = Array.from({ length: 200 }, (_unused, index) => ({
      fullName: `org/repo-${index}`,
      id: index + 1,
      name: `repo-${index}`,
      private: false,
    }));
    const queryClient = makeQueryClient();
    const view = renderNewSession(queryClient);
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Select repository' }).getAttribute('disabled')
      ).toBeNull();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Select repository' }));
    await waitFor(() => {
      expect(useVirtualizerMock).toHaveBeenCalledWith(expect.objectContaining({ count: 200 }));
    });

    const lastMountedButton = repoOptionButtons().at(-1);
    expect(lastMountedButton?.textContent).toBe('org/repo-7');
    lastMountedButton!.focus();

    setVirtualWindowStart(8);
    view.rerender(newSessionElement(queryClient));

    await waitFor(() => {
      expect(document.activeElement?.textContent).toBe('org/repo-8');
    });
  });
});
