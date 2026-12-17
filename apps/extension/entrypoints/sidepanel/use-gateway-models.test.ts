/* eslint-disable jest/no-hooks, jest/no-untyped-mock-factory, vitest/prefer-called-once -- globals are off; fetch stub is installed per case */
// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import type { PropsWithChildren } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountCredential, SignedInAccount } from '@/src/shared/account-credential';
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
    vi.unstubAllGlobals();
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
