/* eslint-disable init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, max-dependencies, max-lines, promise/avoid-new, vitest/no-conditional-in-test, vitest/prefer-called-times -- globals are off; fetch stub and branching are installed per case */
// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import type { PropsWithChildren } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountCredential, SignedInAccount } from '@/src/shared/account-credential';
import type { KiloGatewayModelOption } from '@/src/shared/kilo-api-client';
import { ModelPreferencesError } from '@/src/shared/model-preferences-client';
import { createSerialAsyncChain } from '@/src/shared/serial-async-chain';
import { getModelPreferencesQueryKey } from '@/src/shared/side-panel-query-options';
import { AccountCredentialProvider } from './account-credential-context';
import { useModelPreferences } from './use-model-preferences';
import {
  applyFavoriteToggle,
  applyFavoriteToggleCompletionUi,
  applyLastSelectedToModelPreferencesCache,
  deriveModelPreferencesStatus,
  isFavoriteToggleCompletionCurrent,
  reduceTerminalLatch,
  reduceToggleError,
  runOptimisticFavoriteToggle,
  updateModelPreferencesLastSelected,
} from './model-preferences-state';

const queryKey = ['side-panel', 'model-preferences', 'token-1', 'personal'] as const;

const terminalError = new ModelPreferencesError('forbidden', {
  status: 403,
  trpcCode: 'FORBIDDEN',
});

const retryableError = new ModelPreferencesError('server error', {
  status: 500,
  trpcCode: null,
});

const favoriteModel: KiloGatewayModelOption = {
  id: 'model-a',
  isPreferred: false,
  name: 'Model A',
  variants: [],
};

const createCredential = (): AccountCredential => ({
  apiBaseUrl: 'https://api.kilo.test',
  identity: 'grant-a',
  tokenFor: () => Promise.resolve('bearer-token'),
});

const signedIn = (identity: string): SignedInAccount => ({ email: 'user@kilo.test', identity });

const createClient = (): QueryClient =>
  new QueryClient({
    defaultOptions: { queries: { refetchOnWindowFocus: false, retry: false } },
  });

const createWrapper = (client: QueryClient, credential: AccountCredential) => {
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(
      QueryClientProvider,
      { client },
      createElement(AccountCredentialProvider, { value: credential }, children)
    );
  return wrapper;
};

const jsonResponse = (body: unknown, status = 200): Response =>
  Response.json(body, {
    headers: { 'Content-Type': 'application/json' },
    status,
  });

const favoritesResponse = (favorites: string[]): Response =>
  jsonResponse({ result: { data: { favorites } } });

const mutationSuccessResponse = (): Response =>
  jsonResponse({ result: { data: { success: true } } });

const errorResponse = (status: number): Response =>
  jsonResponse({ error: { message: `model preferences error ${status}` } }, status);

describe('favorite list toggle apply', () => {
  it('adds a missing id and removes an existing id', () => {
    expect(applyFavoriteToggle(['a'], 'b')).toStrictEqual(['a', 'b']);
    expect(applyFavoriteToggle(['a', 'b'], 'a')).toStrictEqual(['b']);
  });
});

describe('lastSelected cache update', () => {
  it('updates the active entry in place and marks sibling entries stale without refetching', () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const activeKey = getModelPreferencesQueryKey({
      organizationId: 'org-a',
      token: 'grant-a',
    });
    const siblingKey = getModelPreferencesQueryKey({
      organizationId: 'org-b',
      token: 'grant-a',
    });
    queryClient.setQueryData(activeKey, {
      favorites: ['model-a'],
      lastSelected: { model: 'model-a', variant: 'low' },
    });
    queryClient.setQueryData(siblingKey, {
      favorites: ['model-b'],
      lastSelected: { model: 'model-b' },
    });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    applyLastSelectedToModelPreferencesCache({
      lastSelected: { model: 'model-c', variant: 'high' },
      organizationId: 'org-a',
      queryClient,
      token: 'grant-a',
    });

    expect(queryClient.getQueryData(activeKey)).toStrictEqual({
      favorites: ['model-a'],
      lastSelected: { model: 'model-c', variant: 'high' },
    });
    expect({
      activeInvalidated: queryClient.getQueryState(activeKey)?.isInvalidated,
      siblingData: queryClient.getQueryData(siblingKey),
      siblingInvalidated: queryClient.getQueryState(siblingKey)?.isInvalidated,
    }).toStrictEqual({
      activeInvalidated: false,
      siblingData: {
        favorites: ['model-b'],
        lastSelected: { model: 'model-b' },
      },
      siblingInvalidated: true,
    });
    expect(invalidateSpy).toHaveBeenCalledOnce();
  });

  it('updates lastSelected in place without materializing an unfetched entry', () => {
    expect(updateModelPreferencesLastSelected(undefined, { model: 'model-b' })).toBeUndefined();

    const previous = {
      favorites: ['model-a'],
      lastSelected: { model: 'model-a', variant: 'low' },
    };
    expect(updateModelPreferencesLastSelected(previous, { model: 'model-b' })).toStrictEqual({
      favorites: ['model-a'],
      lastSelected: { model: 'model-b' },
    });
    expect(previous).toStrictEqual({
      favorites: ['model-a'],
      lastSelected: { model: 'model-a', variant: 'low' },
    });
  });
});

describe('terminal latch transitions', () => {
  it('latches on terminal query or mutation errors only', () => {
    expect(reduceTerminalLatch(false, { classification: 'terminal', type: 'query-error' })).toBe(
      true
    );
    expect(reduceTerminalLatch(false, { classification: 'terminal', type: 'mutation-error' })).toBe(
      true
    );
    expect(reduceTerminalLatch(false, { classification: 'retryable', type: 'query-error' })).toBe(
      false
    );
    expect(reduceTerminalLatch(true, { classification: 'retryable', type: 'mutation-error' })).toBe(
      true
    );
  });

  it('clears on key change or successful get', () => {
    expect(reduceTerminalLatch(true, { type: 'key-changed' })).toBe(false);
    expect(reduceTerminalLatch(true, { type: 'query-success' })).toBe(false);
  });
});

describe('preferences status derivation', () => {
  it('prefers the terminal latch over loading and query errors', () => {
    expect(
      deriveModelPreferencesStatus({
        isError: true,
        isPending: true,
        queryErrorClassification: 'retryable',
        terminalLatched: true,
      })
    ).toBe('terminal');
  });

  it('reports loading only while the first fetch is pending', () => {
    expect(
      deriveModelPreferencesStatus({
        isError: false,
        isPending: true,
        queryErrorClassification: null,
        terminalLatched: false,
      })
    ).toBe('loading');
  });

  it('maps query errors to retryable or terminal', () => {
    expect(
      deriveModelPreferencesStatus({
        isError: true,
        isPending: false,
        queryErrorClassification: 'retryable',
        terminalLatched: false,
      })
    ).toBe('retryable');
    expect(
      deriveModelPreferencesStatus({
        isError: true,
        isPending: false,
        queryErrorClassification: 'terminal',
        terminalLatched: false,
      })
    ).toBe('terminal');
  });

  it('reports ready when data is present without error', () => {
    expect(
      deriveModelPreferencesStatus({
        isError: false,
        isPending: false,
        queryErrorClassification: null,
        terminalLatched: false,
      })
    ).toBe('ready');
  });
});

describe('toggle error flag', () => {
  it('sets the flag on failure and clears it on the next success', () => {
    expect(reduceToggleError(false, 'failure')).toBe(true);
    expect(reduceToggleError(true, 'success')).toBe(false);
    expect(reduceToggleError(false, 'success')).toBe(false);
  });
});

describe('serial async chain', () => {
  it('starts the second task only after the first settles', async () => {
    const chain = createSerialAsyncChain();
    const order: string[] = [];
    const gate = {
      release: (): void => {
        // Replaced when the first task starts.
      },
    };
    // eslint-disable-next-line promise/avoid-new -- test gate for serialization
    const firstGate = new Promise<void>(resolve => {
      gate.release = resolve;
    });

    const first = chain.enqueue(async () => {
      order.push('first-start');
      await firstGate;
      order.push('first-end');
      return 'first';
    });
    const second = chain.enqueue(() => {
      order.push('second-start');
      order.push('second-end');
      return Promise.resolve('second');
    });

    expect(order).toStrictEqual(['first-start']);
    gate.release();
    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
    expect(order).toStrictEqual(['first-start', 'first-end', 'second-start', 'second-end']);
  });
});

describe('favorite toggle completion stale guard', () => {
  it('does not set terminal latch or toggle-error when the key changed mid-flight', () => {
    expect(isFavoriteToggleCompletionCurrent('key-a', 'key-a')).toBe(true);
    expect(isFavoriteToggleCompletionCurrent('key-a', 'key-b')).toBe(false);

    const stale = applyFavoriteToggleCompletionUi({
      activeKeyFingerprint: 'key-b',
      enqueuedKeyFingerprint: 'key-a',
      outcome: { classification: 'terminal', ok: false },
      ui: {
        terminalLatched: reduceTerminalLatch(false, { type: 'key-changed' }),
        toggleError: false,
      },
    });
    expect(stale).toStrictEqual({ applied: false, terminalLatched: false, toggleError: false });

    const current = applyFavoriteToggleCompletionUi({
      activeKeyFingerprint: 'key-a',
      enqueuedKeyFingerprint: 'key-a',
      outcome: { classification: 'terminal', ok: false },
      ui: { terminalLatched: false, toggleError: false },
    });
    expect(current).toStrictEqual({ applied: true, terminalLatched: true, toggleError: false });
  });

  it('does not start a post-key-change toggle until the prior key toggle settles', async () => {
    const chain = createSerialAsyncChain();
    const order: string[] = [];
    const gate = {
      release: (): void => {
        // Replaced when the first toggle starts.
      },
    };
    // eslint-disable-next-line promise/avoid-new -- test gate for cross-key serialization
    const priorInFlight = new Promise<void>(resolve => {
      gate.release = resolve;
    });
    const priorToggle = chain.enqueue(async () => {
      order.push('key-a-start');
      await priorInFlight;
      order.push('key-a-end');
    });
    const nextToggle = chain.enqueue(() => {
      order.push('key-b-start', 'key-b-end');
      return Promise.resolve();
    });
    expect(order).toStrictEqual(['key-a-start']);
    gate.release();
    await priorToggle;
    await nextToggle;
    expect(order).toStrictEqual(['key-a-start', 'key-a-end', 'key-b-start', 'key-b-end']);
  });
});

describe('useModelPreferences hook', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exposes lastSelected from the shared preferences query', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          result: {
            data: {
              favorites: ['model-a'],
              lastSelected: { model: 'model-a', variant: 'high' },
            },
          },
        })
      )
    );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = createWrapper(createClient(), createCredential());
    const { result } = renderHook(
      () => useModelPreferences({ auth: signedIn('grant-a'), organizationId: undefined }),
      { wrapper }
    );

    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    expect(result.current.lastSelected).toStrictEqual({ model: 'model-a', variant: 'high' });
  });

  it('clears terminal query failures when the identity changes', async () => {
    let resolveSecondFetch: ((response: Response) => void) | undefined;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(403))
      .mockImplementationOnce(
        () =>
          new Promise<Response>(resolve => {
            resolveSecondFetch = resolve;
          })
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = createWrapper(createClient(), createCredential());
    const { result, rerender } = renderHook(
      ({ auth, organizationId }: { auth: SignedInAccount; organizationId: string | undefined }) =>
        useModelPreferences({ auth, organizationId }),
      { initialProps: { auth: signedIn('grant-a'), organizationId: 'org-a' }, wrapper }
    );

    await waitFor(() => {
      expect(result.current.status).toBe('terminal');
    });

    rerender({ auth: signedIn('grant-b'), organizationId: 'org-a' });
    await waitFor(() => {
      expect(resolveSecondFetch).toBeDefined();
    });

    expect(result.current.status).toBe('loading');
    await act(async () => {
      resolveSecondFetch?.(favoritesResponse(['model-b']));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    expect(result.current.favorites.has('model-b')).toBe(true);
  });

  it('derives reset status on the key-change render instead of exposing the stale latch', async () => {
    let resolveSecondFetch: ((response: Response) => void) | undefined;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(403))
      .mockImplementationOnce(
        () =>
          new Promise<Response>(resolve => {
            resolveSecondFetch = resolve;
          })
      );
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = createWrapper(createClient(), createCredential());
    const statuses: string[] = [];
    const { result, rerender } = renderHook(
      ({ auth, organizationId }: { auth: SignedInAccount; organizationId: string | undefined }) => {
        const current = useModelPreferences({ auth, organizationId });
        statuses.push(current.status);
        return current;
      },
      { initialProps: { auth: signedIn('grant-a'), organizationId: 'org-a' }, wrapper }
    );

    await waitFor(() => {
      expect(result.current.status).toBe('terminal');
    });

    statuses.length = 0;
    rerender({ auth: signedIn('grant-b'), organizationId: 'org-a' });
    await waitFor(() => {
      expect(resolveSecondFetch).toBeDefined();
    });

    expect(statuses).not.toContain('terminal');
    expect(result.current.status).toBe('loading');
  });

  it('latches terminal mutation errors until the organization changes', async () => {
    let mutationStarted = false;
    let resolveMutation: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        mutationStarted = true;
        return new Promise<Response>(resolve => {
          resolveMutation = resolve;
        });
      }

      let requestUrl: string;
      if (typeof input === 'string') {
        requestUrl = input;
      } else {
        requestUrl = input instanceof URL ? input.href : input.url;
      }
      if (!mutationStarted || requestUrl.includes('org-b')) {
        return Promise.resolve(favoritesResponse([]));
      }

      return Promise.resolve(errorResponse(500));
    });
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = createWrapper(createClient(), createCredential());
    const { result, rerender } = renderHook(
      ({ auth, organizationId }: { auth: SignedInAccount; organizationId: string | undefined }) =>
        useModelPreferences({ auth, organizationId }),
      { initialProps: { auth: signedIn('grant-a'), organizationId: 'org-a' }, wrapper }
    );

    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    act(() => {
      result.current.toggleFavorite(favoriteModel);
    });
    await waitFor(() => {
      expect(resolveMutation).toBeDefined();
    });
    await act(async () => {
      resolveMutation?.(errorResponse(403));
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });

    await waitFor(() => {
      expect(result.current.status).toBe('terminal');
    });
    expect(result.current.toggleError).toBe(false);

    rerender({ auth: signedIn('grant-a'), organizationId: 'org-b' });
    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
  });

  it('sets retryable toggle errors until a toggle succeeds or the key changes', async () => {
    const mutationOutcomes: Response[] = [
      errorResponse(500),
      mutationSuccessResponse(),
      errorResponse(500),
    ];
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return Promise.resolve(mutationOutcomes.shift() ?? mutationSuccessResponse());
      }

      return Promise.resolve(favoritesResponse([]));
    });
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = createWrapper(createClient(), createCredential());
    const { result, rerender } = renderHook(
      ({ auth, organizationId }: { auth: SignedInAccount; organizationId: string | undefined }) =>
        useModelPreferences({ auth, organizationId }),
      { initialProps: { auth: signedIn('grant-a'), organizationId: 'org-a' }, wrapper }
    );

    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });

    act(() => {
      result.current.toggleFavorite(favoriteModel);
    });
    await waitFor(() => {
      expect(result.current.toggleError).toBe(true);
    });

    act(() => {
      result.current.toggleFavorite(favoriteModel);
    });
    await waitFor(() => {
      expect(result.current.toggleError).toBe(false);
    });

    act(() => {
      result.current.toggleFavorite(favoriteModel);
    });
    await waitFor(() => {
      expect(result.current.toggleError).toBe(true);
    });

    rerender({ auth: signedIn('grant-a'), organizationId: 'org-b' });
    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    expect(result.current.toggleError).toBe(false);
  });

  it('ignores stale toggle completions after the query key changes', async () => {
    let resolveMutation: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return new Promise<Response>(resolve => {
          resolveMutation = resolve;
        });
      }

      return Promise.resolve(favoritesResponse([]));
    });
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = createWrapper(createClient(), createCredential());
    const { result, rerender } = renderHook(
      ({ auth, organizationId }: { auth: SignedInAccount; organizationId: string | undefined }) =>
        useModelPreferences({ auth, organizationId }),
      { initialProps: { auth: signedIn('grant-a'), organizationId: 'org-a' }, wrapper }
    );

    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    act(() => {
      result.current.toggleFavorite(favoriteModel);
    });
    await waitFor(() => {
      expect(resolveMutation).toBeDefined();
    });

    rerender({ auth: signedIn('grant-a'), organizationId: 'org-b' });
    await waitFor(() => {
      expect(result.current.status).toBe('ready');
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method !== 'POST')).toHaveLength(2);
    });
    await act(async () => {
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });
    await act(async () => {
      resolveMutation?.(errorResponse(403));
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(result.current.status).toBe('ready');
    expect(result.current.toggleError).toBe(false);

    rerender({ auth: signedIn('grant-a'), organizationId: 'org-a' });
    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    expect(result.current.toggleError).toBe(false);
  });

  it('does not let a stale retryable toggle error leak into the next key', async () => {
    let resolveMutation: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return new Promise<Response>(resolve => {
          resolveMutation = resolve;
        });
      }

      return Promise.resolve(favoritesResponse([]));
    });
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = createWrapper(createClient(), createCredential());
    const { result, rerender } = renderHook(
      ({ auth, organizationId }: { auth: SignedInAccount; organizationId: string | undefined }) =>
        useModelPreferences({ auth, organizationId }),
      { initialProps: { auth: signedIn('grant-a'), organizationId: 'org-a' }, wrapper }
    );

    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    act(() => {
      result.current.toggleFavorite(favoriteModel);
    });
    await waitFor(() => {
      expect(resolveMutation).toBeDefined();
    });

    rerender({ auth: signedIn('grant-a'), organizationId: 'org-b' });
    await waitFor(() => {
      expect(result.current.status).toBe('ready');
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method !== 'POST')).toHaveLength(2);
    });
    await act(async () => {
      resolveMutation?.(errorResponse(500));
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(result.current.status).toBe('ready');
    expect(result.current.toggleError).toBe(false);

    rerender({ auth: signedIn('grant-a'), organizationId: 'org-a' });
    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    expect(result.current.toggleError).toBe(false);
  });

  it('does not fetch or resolve a read token until enabled', async () => {
    const tokenFor = vi.fn((_scope: string) => Promise.resolve('bearer-token'));
    const fetchMock = vi.fn(() => Promise.resolve(favoritesResponse(['model-a'])));
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = createWrapper(createClient(), { ...createCredential(), tokenFor });
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useModelPreferences({
          auth: signedIn('grant-a'),
          enabled,
          organizationId: undefined,
        }),
      { initialProps: { enabled: false }, wrapper }
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(tokenFor).not.toHaveBeenCalled();

    rerender({ enabled: true });
    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(tokenFor).toHaveBeenCalledExactlyOnceWith('kilo-api:model-preferences.read');
  });

  it('keeps favorites and reuses the loaded preferences across enabled toggles', async () => {
    const tokenFor = vi.fn((_scope: string) => Promise.resolve('bearer-token'));
    const fetchMock = vi.fn(() => Promise.resolve(favoritesResponse(['model-a'])));
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = createWrapper(createClient(), { ...createCredential(), tokenFor });
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useModelPreferences({
          auth: signedIn('grant-a'),
          enabled,
          organizationId: undefined,
        }),
      { initialProps: { enabled: true }, wrapper }
    );

    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    expect(result.current.favorites.has('model-a')).toBe(true);

    rerender({ enabled: false });
    rerender({ enabled: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(tokenFor).toHaveBeenCalledOnce();
  });

  it('reuses fresh cached preferences from the shared query key', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const queryClient = createClient();
    queryClient.setQueryData(['side-panel', 'model-preferences', 'grant-a', 'personal'], {
      favorites: ['cached-model'],
    });
    const wrapper = createWrapper(queryClient, createCredential());
    const { result } = renderHook(
      () =>
        useModelPreferences({
          auth: signedIn('grant-a'),
          enabled: true,
          organizationId: undefined,
        }),
      { wrapper }
    );

    expect(result.current.status).toBe('ready');
    expect(result.current.favorites.has('cached-model')).toBe(true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('coalesces rapid favorite toggles on the same key into one invalidation and GET', async () => {
    const mutationResolvers: ((response: Response) => void)[] = [];
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return new Promise<Response>(resolve => {
          mutationResolvers.push(resolve);
        });
      }

      return Promise.resolve(favoritesResponse([]));
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryClient = createClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = createWrapper(queryClient, createCredential());
    const { result } = renderHook(
      () => useModelPreferences({ auth: signedIn('grant-a'), organizationId: 'org-a' }),
      { wrapper }
    );

    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    const getCount = (): number =>
      fetchMock.mock.calls.filter(([, init]) => init?.method !== 'POST').length;
    const initialGets = getCount();

    act(() => {
      result.current.toggleFavorite(favoriteModel);
      result.current.toggleFavorite(favoriteModel);
    });
    await waitFor(() => {
      expect(mutationResolvers).toHaveLength(1);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    await act(async () => {
      mutationResolvers.shift()?.(mutationSuccessResponse());
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(mutationResolvers).toHaveLength(1);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    await act(async () => {
      mutationResolvers.shift()?.(mutationSuccessResponse());
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledOnce();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: getModelPreferencesQueryKey({ organizationId: 'org-a', token: 'grant-a' }),
    });
    await waitFor(() => {
      expect(getCount()).toBe(initialGets + 1);
    });
  });

  it('keeps invalidations isolated per enqueued key across organization switches', async () => {
    const mutationResolvers: ((response: Response) => void)[] = [];
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return new Promise<Response>(resolve => {
          mutationResolvers.push(resolve);
        });
      }

      return Promise.resolve(favoritesResponse([]));
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryClient = createClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = createWrapper(queryClient, createCredential());
    const { result, rerender } = renderHook(
      ({ organizationId }: { organizationId: string | undefined }) =>
        useModelPreferences({ auth: signedIn('grant-a'), organizationId }),
      { initialProps: { organizationId: 'org-a' }, wrapper }
    );

    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    act(() => {
      result.current.toggleFavorite(favoriteModel);
    });
    await waitFor(() => {
      expect(mutationResolvers).toHaveLength(1);
    });

    rerender({ organizationId: 'org-b' });
    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    act(() => {
      result.current.toggleFavorite(favoriteModel);
    });

    const orgAKey = getModelPreferencesQueryKey({ organizationId: 'org-a', token: 'grant-a' });
    const orgBKey = getModelPreferencesQueryKey({ organizationId: 'org-b', token: 'grant-a' });
    await act(async () => {
      mutationResolvers.shift()?.(mutationSuccessResponse());
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({ queryKey: orgAKey });
      expect(mutationResolvers).toHaveLength(1);
    });

    await act(async () => {
      mutationResolvers.shift()?.(mutationSuccessResponse());
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledTimes(2);
    });
    expect(invalidateSpy).toHaveBeenNthCalledWith(1, { queryKey: orgAKey });
    expect(invalidateSpy).toHaveBeenNthCalledWith(2, { queryKey: orgBKey });
  });

  it('stays idle when no account identity is available', async () => {
    const tokenFor = vi.fn(() => Promise.resolve('bearer-token'));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = createWrapper(createClient(), { ...createCredential(), tokenFor });
    renderHook(
      () =>
        useModelPreferences({
          auth: signedIn(''),
          enabled: true,
          organizationId: undefined,
        }),
      { wrapper }
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(tokenFor).not.toHaveBeenCalled();
  });
});

describe('optimistic favorite toggle helper', () => {
  it('adds the id immediately and keeps the optimistic list after success', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKey, { favorites: ['a'] });
    let mutateCalls = 0;
    const mutate = (): Promise<void> => {
      mutateCalls += 1;
      return Promise.resolve();
    };

    const result = await runOptimisticFavoriteToggle({
      modelId: 'b',
      mutate,
      queryClient,
      queryKey: [...queryKey],
    });

    expect(result).toStrictEqual({ ok: true });
    expect(mutateCalls).toBe(1);
    expect(queryClient.getQueryData(queryKey)).toStrictEqual({ favorites: ['a', 'b'] });
  });

  it('removes the id immediately on toggle off', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKey, { favorites: ['a', 'b'] });

    await runOptimisticFavoriteToggle({
      modelId: 'a',
      mutate: () => Promise.resolve(),
      queryClient,
      queryKey: [...queryKey],
    });

    expect(queryClient.getQueryData(queryKey)).toStrictEqual({ favorites: ['b'] });
  });

  it('rolls back to the snapshot when the mutation fails', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKey, { favorites: ['a'] });
    let sawDuringMutate: unknown = null;

    const result = await runOptimisticFavoriteToggle({
      modelId: 'b',
      mutate: () => {
        sawDuringMutate = queryClient.getQueryData(queryKey);
        return Promise.reject(retryableError);
      },
      queryClient,
      queryKey: [...queryKey],
    });

    expect(sawDuringMutate).toStrictEqual({ favorites: ['a', 'b'] });
    expect(result).toStrictEqual({ error: retryableError, ok: false });
    expect(queryClient.getQueryData(queryKey)).toStrictEqual({ favorites: ['a'] });
  });

  it('does not invalidate the preferences query on its own', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKey, { favorites: [] });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    const result = await runOptimisticFavoriteToggle({
      modelId: 'a',
      mutate: () => Promise.resolve(),
      queryClient,
      queryKey: [...queryKey],
    });

    expect(result).toStrictEqual({ ok: true });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('returns the terminal mutation error without keeping the optimistic write', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKey, { favorites: [] });

    const result = await runOptimisticFavoriteToggle({
      modelId: 'a',
      mutate: () => Promise.reject(terminalError),
      queryClient,
      queryKey: [...queryKey],
    });

    expect(result).toStrictEqual({ error: terminalError, ok: false });
    expect(queryClient.getQueryData(queryKey)).toStrictEqual({ favorites: [] });
  });

  it('preserves lastSelected through an optimistic toggle and its rollback', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const initial = {
      favorites: ['a'],
      lastSelected: { model: 'model-a', variant: 'high' },
    };
    queryClient.setQueryData(queryKey, initial);
    let sawDuringMutate: unknown = null;

    const result = await runOptimisticFavoriteToggle({
      modelId: 'b',
      mutate: () => {
        sawDuringMutate = queryClient.getQueryData(queryKey);
        return Promise.reject(retryableError);
      },
      queryClient,
      queryKey: [...queryKey],
    });

    expect(sawDuringMutate).toStrictEqual({
      favorites: ['a', 'b'],
      lastSelected: { model: 'model-a', variant: 'high' },
    });
    expect(result).toStrictEqual({ error: retryableError, ok: false });
    expect(queryClient.getQueryData(queryKey)).toStrictEqual(initial);
  });
});
