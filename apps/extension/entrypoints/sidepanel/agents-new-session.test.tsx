/* eslint-disable id-length, jest/no-untyped-mock-factory, max-lines, sort-keys, vitest/prefer-import-in-mock -- test fixture mocks mirror the sidepanel provider boundary */
// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement as h } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  activeSessionsQueryKey,
  cliInstancesQueryKey,
  sessionHistoryQueryKey,
  sessionRepositoriesQueryKey,
} from '../../src/shared/side-panel-query-options';
import { AgentsNewSession } from './agents-new-session';

interface Repository {
  readonly id: number;
  readonly name: string;
  readonly fullName: string;
  readonly private: boolean;
}

const { scrollToIndexMock, useVirtualizerMock } = vi.hoisted(() => ({
  scrollToIndexMock: vi.fn(),
  useVirtualizerMock: vi.fn(),
}));
const { agentsHookState, gatewayModelOptions } = vi.hoisted(() => ({
  agentsHookState: { calls: 0 },
  gatewayModelOptions: [
    {
      id: 'anthropic/claude-sonnet-4.5',
      isPreferred: true,
      name: 'Claude Sonnet 4.5',
      variants: [],
    },
  ],
}));

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: useVirtualizerMock,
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
    modelOptions: gatewayModelOptions,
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
  useExtensionAgents: () => {
    agentsHookState.calls += 1;
    return {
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
    };
  },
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

  it('defers textarea measurement out of prompt changes and coalesces rapid input into one frame', () => {
    setupVirtualizerMock();
    repositories = [];
    const queryClient = makeQueryClient();
    renderNewSession(queryClient);

    const textarea = screen.getByLabelText('What would you like to do?');
    let scrollHeightReads = 0;
    Object.defineProperty(textarea, 'scrollHeight', {
      configurable: true,
      get() {
        scrollHeightReads += 1;
        return 500;
      },
    });
    const frames: FrameRequestCallback[] = [];
    const requestFrame = (frame: FrameRequestCallback): number => {
      frames.push(frame);
      return frames.length;
    };
    vi.stubGlobal('requestAnimationFrame', requestFrame);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const originalInnerHeight = globalThis.innerHeight;
    Object.defineProperty(globalThis, 'innerHeight', { configurable: true, value: 1000 });

    try {
      fireEvent.change(textarea, { target: { value: 'a' } });
      fireEvent.change(textarea, { target: { value: 'ab' } });
      fireEvent.change(textarea, { target: { value: 'abc' } });
      fireEvent.change(textarea, { target: { value: 'abcd' } });

      expect(scrollHeightReads).toBe(0);
      expect(frames).toHaveLength(1);

      act(() => {
        for (const frame of frames.splice(0)) {
          frame(16);
        }
      });

      expect(scrollHeightReads).toBe(1);
      expect(textarea.style.height).toBe('350px');
    } finally {
      vi.unstubAllGlobals();
      Object.defineProperty(globalThis, 'innerHeight', {
        configurable: true,
        value: originalInnerHeight,
      });
    }
  });

  it('keeps prompt keystrokes out of the root form until validity flips at the trimmed boundary', async () => {
    setupVirtualizerMock();
    // Seed fresh cached results so no query fetch or late notification renders anything.
    // That keeps the root form stable after the render-count baseline is captured.
    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData(
      sessionRepositoriesQueryKey({ organizationId: null, token: 'token-a' }),
      {
        integrationInstalled: true,
        repositories: [{ fullName: 'org/repo', id: 1, name: 'repo', private: false }],
      }
    );
    queryClient.setQueryData(cliInstancesQueryKey({ token: 'token-a' }), { instances: [] });
    renderNewSession(queryClient);
    // Flush any effect-scheduled selection updates before capturing the baseline.
    await act(async () => {
      await Promise.resolve();
    });

    const textarea = screen.getByLabelText('What would you like to do?');
    const repositoryLabel = screen.getByRole('button', { name: 'Select repository' }).textContent;
    const modelLabel = screen.getByLabelText('Model', { exact: true }).textContent;
    expect(`${repositoryLabel} ${modelLabel}`).toMatch(/org\/repo.*Claude Sonnet 4\.5/);
    const startDisabled = (): boolean =>
      screen.getByRole('button', { name: 'Start session' }).getAttribute('disabled') !== null;
    const before = agentsHookState.calls;
    fireEvent.change(textarea, { target: { value: 'a' } });
    fireEvent.change(textarea, { target: { value: 'ab' } });
    expect({
      calls: agentsHookState.calls,
      hint: screen.queryByText('Enter at least 3 characters') !== null,
    }).toStrictEqual({ calls: before, hint: true });
    fireEvent.change(textarea, { target: { value: '  ab' } });
    const afterInvalid = agentsHookState.calls;
    await act(async () => {
      await Promise.resolve();
    });
    expect({ afterInvalid, settledInvalid: agentsHookState.calls }).toStrictEqual({
      afterInvalid: before,
      settledInvalid: before,
    });

    fireEvent.change(textarea, { target: { value: '  abc' } });
    expect({
      callsIncreased: agentsHookState.calls > before,
      disabled: startDisabled(),
    }).toStrictEqual({
      callsIncreased: true,
      disabled: false,
    });

    const afterValid = agentsHookState.calls;
    fireEvent.change(textarea, { target: { value: '  abcd' } });
    fireEvent.change(textarea, { target: { value: '  abcde' } });
    const afterStillValid = agentsHookState.calls;
    await act(async () => {
      await Promise.resolve();
    });
    const settledValid = agentsHookState.calls;
    fireEvent.change(textarea, { target: { value: '  ab' } });
    expect({
      afterStillValid,
      callsIncreased: agentsHookState.calls > afterValid,
      disabled: startDisabled(),
      settledValid,
    }).toStrictEqual({
      afterStillValid: afterValid,
      callsIncreased: true,
      disabled: true,
      settledValid: afterValid,
    });
  });

  it('submits the current trimmed prompt with Ctrl+Enter while ignoring IME composition', async () => {
    setupVirtualizerMock();
    prepareSessionMutate.mockReset();
    prepareSessionMutate.mockResolvedValue({ kiloSessionId: 'session-1' });
    repositories = [{ fullName: 'org/repo', id: 1, name: 'repo', private: false }];
    const queryClient = makeQueryClient();
    const onCreated = vi.fn();
    renderNewSession(queryClient, onCreated);

    const textarea = screen.getByLabelText('What would you like to do?');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Select repository' }).textContent).toContain(
        'org/repo'
      );
    });
    fireEvent.change(textarea, { target: { value: '  Fix the build  ' } });

    fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229, metaKey: true });
    expect(prepareSessionMutate).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith('session-1');
    });
    expect(prepareSessionMutate).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'Fix the build' })
    );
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
