/* eslint-disable id-length, jest/no-untyped-mock-factory, max-lines, promise/avoid-new, sort-keys, vitest/prefer-called-times, vitest/prefer-import-in-mock -- test fixture mocks mirror the sidepanel provider boundary */
// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement as h } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  activeSessionsQueryKey,
  MODEL_PREFERENCES_QUERY_ROOT,
  sessionHistoryQueryKey,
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

const setLastSelectedMutate = vi.fn<(input: unknown) => Promise<void>>(() => resolvedVoid());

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
      {
        id: 'openai/gpt-5',
        isPreferred: false,
        name: 'GPT-5',
        variants: ['high', 'low'],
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
        setLastSelected: { mutate: (input: unknown) => setLastSelectedMutate(input) },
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
    measureElement: noop,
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
  it('updates cached lastSelected in place for the current account without invalidating', async () => {
    setupVirtualizerMock();
    const queryClient = makeQueryClient();
    const currentPersonal = [...MODEL_PREFERENCES_QUERY_ROOT, 'test-account', 'personal'];
    const currentOrg = [...MODEL_PREFERENCES_QUERY_ROOT, 'test-account', 'org-1'];
    const otherAccount = [...MODEL_PREFERENCES_QUERY_ROOT, 'other-account', 'personal'];
    queryClient.setQueryData(currentPersonal, {
      favorites: ['fav-a'],
      lastSelected: { model: 'old-model', variant: 'low' },
    });
    queryClient.setQueryData(currentOrg, {
      favorites: ['fav-b'],
      lastSelected: null,
    });
    queryClient.setQueryData(otherAccount, {
      favorites: ['fav-c'],
      lastSelected: { model: 'other-old' },
    });
    renderNewSession(queryClient);
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Model' })).toBeDefined();
    });
    const queryCountBefore = queryClient.getQueryCache().getAll().length;
    fireEvent.click(screen.getByRole('button', { name: 'Model' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'GPT-5' })).toBeDefined();
    });
    fireEvent.click(screen.getByRole('button', { name: 'GPT-5' }));

    await waitFor(() => {
      expect(queryClient.getQueryData(currentPersonal)).toStrictEqual({
        favorites: ['fav-a'],
        lastSelected: { model: 'openai/gpt-5' },
      });
    });
    expect(queryClient.getQueryData(currentOrg)).toStrictEqual({
      favorites: ['fav-b'],
      lastSelected: null,
    });
    expect(queryClient.getQueryData(otherAccount)).toStrictEqual({
      favorites: ['fav-c'],
      lastSelected: { model: 'other-old' },
    });
    expect(queryClient.getQueryCache().getAll()).toHaveLength(queryCountBefore);
    expect(invalidateSpy).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Thinking effort'), { target: { value: 'high' } });
    await waitFor(() => {
      expect(queryClient.getQueryData(currentPersonal)).toStrictEqual({
        favorites: ['fav-a'],
        lastSelected: { model: 'openai/gpt-5', variant: 'high' },
      });
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('serializes rapid selections so a slower older write cannot overwrite the newer one', async () => {
    setupVirtualizerMock();
    const queryClient = makeQueryClient();
    const activeKey = [...MODEL_PREFERENCES_QUERY_ROOT, 'test-account', 'personal'];
    queryClient.setQueryData(activeKey, {
      favorites: [],
      lastSelected: { model: 'old-model' },
    });
    const pending: (() => void)[] = [];
    const firstWrite = new Promise<void>(resolve => {
      pending.push(resolve);
    });
    const secondWrite = new Promise<void>(resolve => {
      pending.push(resolve);
    });
    setLastSelectedMutate
      .mockClear()
      .mockReturnValueOnce(firstWrite)
      .mockReturnValueOnce(secondWrite);
    renderNewSession(queryClient);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Model' })).toBeDefined();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Model' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'GPT-5' })).toBeDefined();
    });
    fireEvent.click(screen.getByRole('button', { name: 'GPT-5' }));
    await waitFor(() => {
      expect(setLastSelectedMutate).toHaveBeenCalledOnce();
    });

    fireEvent.change(screen.getByLabelText('Thinking effort'), { target: { value: 'high' } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(setLastSelectedMutate).toHaveBeenCalledOnce();

    await act(async () => {
      pending[0]?.();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(setLastSelectedMutate).toHaveBeenCalledTimes(2);
    });
    expect(queryClient.getQueryData(activeKey)).toStrictEqual({
      favorites: [],
      lastSelected: { model: 'openai/gpt-5' },
    });

    await act(async () => {
      pending[1]?.();
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });
    await waitFor(() => {
      expect(queryClient.getQueryData(activeKey)).toStrictEqual({
        favorites: [],
        lastSelected: { model: 'openai/gpt-5', variant: 'high' },
      });
    });
    expect(setLastSelectedMutate.mock.calls).toStrictEqual([
      [{ model: 'openai/gpt-5' }],
      [{ model: 'openai/gpt-5', variant: 'high' }],
    ]);
  });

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
