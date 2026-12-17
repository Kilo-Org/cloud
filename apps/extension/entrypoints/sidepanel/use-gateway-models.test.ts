/* eslint-disable import/first, jest/no-untyped-mock-factory, vitest/prefer-import-in-mock -- the account credential mock must precede the hook import */
// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import { createElement, Fragment } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SignedInAccount } from '@/src/shared/account-credential';
import type { KiloGatewayModelOption } from '@/src/shared/kilo-api-client';

const fetchGatewayModels = vi.hoisted(() => vi.fn());

vi.mock('@/src/shared/kilo-api-client', () => ({
  fetchKiloGatewayModels: fetchGatewayModels,
}));

vi.mock('./account-credential-context', () => ({
  useAccountCredential: () => ({
    apiBaseUrl: 'https://app.kilo.test',
    identity: 'test-account',
    tokenFor: () => Promise.resolve('test-token'),
  }),
}));

import { getGatewayModelsQueryKey } from '@/src/shared/side-panel-query-options';
import { useGatewayModels } from './use-gateway-models';

const account = (identity: string): SignedInAccount => ({ email: undefined, identity });
const accountA = account('account-a');
const accountB = account('account-b');

const modelA: KiloGatewayModelOption = {
  id: 'model-a',
  isPreferred: false,
  name: 'Model A',
  variants: [],
};
const modelB: KiloGatewayModelOption = {
  id: 'model-b',
  isPreferred: true,
  name: 'Model B',
  variants: [],
};

let latest: ReturnType<typeof useGatewayModels> | undefined;

const Harness = ({
  auth,
  organizationId,
}: {
  readonly auth: SignedInAccount;
  readonly organizationId: string | undefined;
}) => {
  latest = useGatewayModels({ auth, organizationId });
  return null;
};

const createQueryClient = (): QueryClient =>
  new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        retry: false,
      },
    },
  });

const renderModels = (
  client: QueryClient,
  auth: SignedInAccount,
  organizationId: string | undefined
) =>
  render(
    createElement(QueryClientProvider, { client }, createElement(Harness, { auth, organizationId }))
  );

const queryKeyFor = (auth: SignedInAccount, organizationId: string | undefined) =>
  getGatewayModelsQueryKey({ organizationId, token: auth.identity });

const markCachedCatalogStale = (
  client: QueryClient,
  auth: SignedInAccount,
  organizationId: string | undefined,
  models: KiloGatewayModelOption[]
): void => {
  const query = client.getQueryCache().find({ queryKey: queryKeyFor(auth, organizationId) });
  query?.setData(models, { updatedAt: Date.now() - 6 * 60 * 1000 });
};

describe('useGatewayModels cache', () => {
  beforeEach(() => {
    latest = undefined;
    fetchGatewayModels.mockReset();
    fetchGatewayModels.mockResolvedValue([modelA]);
    onlineManager.setOnline(true);
  });

  it('reuses the cached catalog for views mounted within the TTL', async () => {
    const client = createQueryClient();
    const first = render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          Fragment,
          null,
          createElement(Harness, { auth: accountA, organizationId: undefined }),
          createElement(Harness, { auth: accountA, organizationId: undefined })
        )
      )
    );

    await waitFor(() => {
      expect(latest?.modelOptions).toStrictEqual([modelA]);
    });
    expect(fetchGatewayModels).toHaveBeenCalledTimes(1);

    first.unmount();
    const second = renderModels(client, accountA, undefined);
    await waitFor(() => {
      expect(latest?.modelOptions).toStrictEqual([modelA]);
    });
    expect(fetchGatewayModels).toHaveBeenCalledTimes(1);
    second.unmount();
  });

  it('refreshes the catalog once the TTL has expired', async () => {
    const client = createQueryClient();
    const first = renderModels(client, accountA, undefined);
    await waitFor(() => {
      expect(latest?.modelOptions).toStrictEqual([modelA]);
    });
    first.unmount();

    fetchGatewayModels.mockResolvedValue([modelB]);
    markCachedCatalogStale(client, accountA, undefined, [modelA]);

    const second = renderModels(client, accountA, undefined);
    await waitFor(() => {
      expect(latest?.modelOptions).toStrictEqual([modelB]);
    });
    expect(fetchGatewayModels).toHaveBeenCalledTimes(2);
    second.unmount();
  });

  it('does not refetch a stale catalog on reconnect', async () => {
    const client = createQueryClient();
    const view = renderModels(client, accountA, undefined);
    await waitFor(() => {
      expect(latest?.modelOptions).toStrictEqual([modelA]);
    });

    markCachedCatalogStale(client, accountA, undefined, [modelA]);
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      await Promise.resolve();
    });

    expect(fetchGatewayModels).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('lets refetchModels refresh the catalog immediately regardless of the TTL', async () => {
    const client = createQueryClient();
    const view = renderModels(client, accountA, undefined);
    await waitFor(() => {
      expect(latest?.modelOptions).toStrictEqual([modelA]);
    });

    fetchGatewayModels.mockResolvedValue([modelB]);
    await act(async () => {
      await latest?.refetchModels();
    });

    await waitFor(() => {
      expect(latest?.modelOptions).toStrictEqual([modelB]);
    });
    expect(fetchGatewayModels).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('recovers from a failed load on retry and on the next mount', async () => {
    const client = createQueryClient();
    fetchGatewayModels.mockRejectedValueOnce(new Error('gateway unavailable'));
    const first = renderModels(client, accountA, undefined);
    await waitFor(() => {
      expect(latest?.modelLoadError).toBe('Could not load models.');
    });
    expect(fetchGatewayModels).toHaveBeenCalledTimes(1);

    await act(async () => {
      await latest?.refetchModels();
    });
    await waitFor(() => {
      expect(latest?.modelOptions).toStrictEqual([modelA]);
      expect(latest?.modelLoadError).toBeUndefined();
    });
    expect(fetchGatewayModels).toHaveBeenCalledTimes(2);
    first.unmount();

    fetchGatewayModels.mockRejectedValueOnce(new Error('gateway unavailable'));
    const second = renderModels(client, accountB, undefined);
    await waitFor(() => {
      expect(latest?.modelLoadError).toBe('Could not load models.');
    });
    const third = renderModels(client, accountB, undefined);
    await waitFor(() => {
      expect(latest?.modelOptions).toStrictEqual([modelA]);
    });
    expect(fetchGatewayModels).toHaveBeenCalledTimes(4);
    second.unmount();
    third.unmount();
  });

  it('stays disabled and fetches nothing when the identity is empty', async () => {
    const client = createQueryClient();
    const view = renderModels(client, account(''), undefined);
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchGatewayModels).not.toHaveBeenCalled();
    expect(latest?.isLoading).toBe(false);
    view.unmount();
  });

  it('isolates cached catalogs by account identity and organization', async () => {
    const client = createQueryClient();
    const first = renderModels(client, accountA, 'org-1');
    await waitFor(() => {
      expect(latest?.modelOptions).toStrictEqual([modelA]);
    });
    first.unmount();

    const otherOrg = renderModels(client, accountA, 'org-2');
    await waitFor(() => {
      expect(latest?.modelOptions).toStrictEqual([modelA]);
    });
    expect(fetchGatewayModels).toHaveBeenCalledTimes(2);
    otherOrg.unmount();

    const otherAccount = renderModels(client, accountB, 'org-1');
    await waitFor(() => {
      expect(latest?.modelOptions).toStrictEqual([modelA]);
    });
    expect(fetchGatewayModels).toHaveBeenCalledTimes(3);
    otherAccount.unmount();
  });

  it('configures a bounded cache lifetime', async () => {
    const client = createQueryClient();
    const view = renderModels(client, accountA, undefined);
    await waitFor(() => {
      expect(latest?.modelOptions).toStrictEqual([modelA]);
    });

    const query = client.getQueryCache().find({ queryKey: queryKeyFor(accountA, undefined) });
    expect(query?.options.staleTime).toBe(5 * 60 * 1000);
    expect(query?.options.gcTime).toBe(5 * 60 * 1000);
    expect(query?.options.refetchOnReconnect).toBe(false);
    view.unmount();
  });
});
