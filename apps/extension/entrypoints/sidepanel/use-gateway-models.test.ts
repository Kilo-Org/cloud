/* eslint-disable jest/no-hooks, jest/no-untyped-mock-factory, vitest/prefer-called-once -- globals are off; fetch stub is installed per case */
// @vitest-environment jsdom

import {
  QueryClient,
  QueryClientProvider,
  focusManager,
  onlineManager,
} from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import type { PropsWithChildren } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountCredential, SignedInAccount } from '@/src/shared/account-credential';
import { getGatewayModelsQueryKey } from '@/src/shared/side-panel-query-options';
import { AccountCredentialProvider } from './account-credential-context';
import { useGatewayModels } from './use-gateway-models';

const catalogResponse = (id: string): Response =>
  Response.json(
    { data: [{ id, name: id }] },
    {
      headers: { 'Content-Type': 'application/json' },
      status: 200,
    }
  );

const createCredential = (): AccountCredential => ({
  apiBaseUrl: 'https://api.kilo.test',
  identity: 'grant-a',
  tokenFor: () => Promise.resolve('bearer-token'),
});

const signedIn = (identity: string): SignedInAccount => ({ email: 'user@kilo.test', identity });

const createWrapper = (client: QueryClient, credential: AccountCredential) => {
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(
      QueryClientProvider,
      { client },
      createElement(AccountCredentialProvider, { value: credential }, children)
    );
  return wrapper;
};

describe('useGatewayModels hook', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    focusManager.setFocused(undefined);
    onlineManager.setOnline(true);
  });

  it('reuses the cached catalog across remounts within staleTime', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(catalogResponse('kilo/auto')));
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({
      defaultOptions: { queries: { refetchOnWindowFocus: false, retry: false } },
    });
    const credential = createCredential();
    const wrapper = createWrapper(client, credential);
    const props = { auth: signedIn('grant-a'), organizationId: undefined };

    const first = renderHook(() => useGatewayModels(props), { wrapper });
    await waitFor(() => {
      expect(first.result.current.modelOptions).toHaveLength(1);
    });
    first.unmount();

    const second = renderHook(() => useGatewayModels(props), { wrapper });
    await waitFor(() => {
      expect(second.result.current.modelOptions).toHaveLength(1);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    second.unmount();
  });

  it('forces a refetch when refetchModels is called while the catalog is fresh', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(catalogResponse('kilo/auto')));
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({
      defaultOptions: { queries: { refetchOnWindowFocus: false, retry: false } },
    });
    const wrapper = createWrapper(client, createCredential());

    const { result } = renderHook(
      () => useGatewayModels({ auth: signedIn('grant-a'), organizationId: undefined }),
      { wrapper }
    );
    await waitFor(() => {
      expect(result.current.modelOptions).toHaveLength(1);
    });

    await act(async () => {
      await result.current.refetchModels();
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fetches a distinct catalog when the organization changes', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(catalogResponse('kilo/auto')));
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({
      defaultOptions: { queries: { refetchOnWindowFocus: false, retry: false } },
    });
    const wrapper = createWrapper(client, createCredential());

    const { rerender } = renderHook(
      ({ organizationId }: { organizationId: string | undefined }) =>
        useGatewayModels({ auth: signedIn('grant-a'), organizationId }),
      { initialProps: { organizationId: undefined as string | undefined }, wrapper }
    );
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    rerender({ organizationId: 'org-1' });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it('reuses the cached catalog past five minutes and refetches after staleTime', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(catalogResponse('kilo/auto')));
    vi.stubGlobal('fetch', fetchMock);
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = createWrapper(client, createCredential());
    const props = { auth: signedIn('grant-a'), organizationId: undefined };

    const first = renderHook(() => useGatewayModels(props), { wrapper });
    await waitFor(() => {
      expect(first.result.current.modelOptions).toHaveLength(1);
    });
    first.unmount();

    now += 6 * 60_000;
    const second = renderHook(() => useGatewayModels(props), { wrapper });
    await waitFor(() => {
      expect(second.result.current.modelOptions).toHaveLength(1);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    second.unmount();

    now += 10 * 60_000;
    const third = renderHook(() => useGatewayModels(props), { wrapper });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    third.unmount();
  });

  it('does not refetch stale catalog on reconnect or window focus', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(catalogResponse('kilo/auto')));
    vi.stubGlobal('fetch', fetchMock);
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = createWrapper(client, createCredential());

    const { result } = renderHook(
      () => useGatewayModels({ auth: signedIn('grant-a'), organizationId: undefined }),
      { wrapper }
    );
    await waitFor(() => {
      expect(result.current.modelOptions).toHaveLength(1);
    });

    now += 16 * 60_000;
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('bounds inactive catalog cache retention with gcTime', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(catalogResponse('kilo/auto')))
    );
    const client = new QueryClient({
      defaultOptions: { queries: { refetchOnWindowFocus: false, retry: false } },
    });
    const wrapper = createWrapper(client, createCredential());

    const { result, unmount } = renderHook(
      () => useGatewayModels({ auth: signedIn('grant-a'), organizationId: undefined }),
      { wrapper }
    );
    await waitFor(() => {
      expect(result.current.modelOptions).toHaveLength(1);
    });

    const query = client.getQueryCache().find({
      queryKey: getGatewayModelsQueryKey({ organizationId: undefined, token: 'grant-a' }),
    });
    expect(query?.gcTime).toBe(30 * 60_000);
    unmount();
  });

  it('does not refetch a failed catalog on reconnect', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 500 })));
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = createWrapper(client, createCredential());

    const { result } = renderHook(
      () => useGatewayModels({ auth: signedIn('grant-a'), organizationId: undefined }),
      { wrapper }
    );
    await waitFor(() => {
      expect(result.current.modelLoadError).toBe('Could not load models.');
    });

    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports a load error when the catalog request fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(null, { status: 500 })))
    );
    const client = new QueryClient({
      defaultOptions: { queries: { refetchOnWindowFocus: false, retry: false } },
    });
    const wrapper = createWrapper(client, createCredential());

    const { result } = renderHook(
      () => useGatewayModels({ auth: signedIn('grant-a'), organizationId: undefined }),
      { wrapper }
    );

    await waitFor(() => {
      expect(result.current.modelLoadError).toBe('Could not load models.');
    });
    expect(result.current.modelOptions).toStrictEqual([]);
  });
});
