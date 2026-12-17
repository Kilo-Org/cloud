/* eslint-disable vitest/prefer-import-in-mock, vitest/prefer-called-once, vitest/prefer-called-times, vitest/prefer-to-have-been-called-times -- module mock wraps the real client; call-count assertion style is equivalent */
// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountCredential } from '@/src/shared/account-credential';
import {
  getModelPreferencesQueryKey,
  MODEL_PREFERENCES_STALE_TIME_MS,
} from '@/src/shared/side-panel-query-options';
import { AccountCredentialProvider } from './account-credential-context';
import { useModelPreferences } from './use-model-preferences';

const { addModelFavorite, fetchModelPreferences } = vi.hoisted(() => ({
  addModelFavorite: vi.fn(),
  fetchModelPreferences: vi.fn(),
}));

vi.mock('@/src/shared/model-preferences-client', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, addModelFavorite, fetchModelPreferences };
});

const credential: AccountCredential = {
  apiBaseUrl: 'https://app.kilo.test',
  identity: 'uts:grant-1',
  tokenFor: () => Promise.resolve('token-1'),
};

const auth = { email: undefined, identity: credential.identity };

const createQueryClient = (): QueryClient =>
  new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });

const renderPreferences = ({
  organizationId,
  queryClient,
}: {
  readonly organizationId: string | undefined;
  readonly queryClient: QueryClient;
}) =>
  renderHook(
    ({ organizationId: scope }: { readonly organizationId: string | undefined }) =>
      useModelPreferences({ auth, organizationId: scope }),
    {
      initialProps: { organizationId },
      wrapper: ({ children }: { readonly children: ReactNode }) =>
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(AccountCredentialProvider, { value: credential }, children)
        ),
    }
  );

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useModelPreferences query caching', () => {
  it('reuses fresh preferences across remounts instead of refetching', async () => {
    fetchModelPreferences.mockReset();
    fetchModelPreferences.mockResolvedValue({ favorites: [], lastSelected: null });
    const queryClient = createQueryClient();

    const first = renderPreferences({ organizationId: undefined, queryClient });
    await waitFor(() => {
      expect(first.result.current.status).toBe('ready');
    });
    first.unmount();

    const second = renderPreferences({ organizationId: undefined, queryClient });
    await waitFor(() => {
      expect(second.result.current.status).toBe('ready');
    });

    expect(fetchModelPreferences).toHaveBeenCalledTimes(1);
  });

  it('fetches immediately when the organization scope changes', async () => {
    fetchModelPreferences.mockReset();
    fetchModelPreferences.mockResolvedValue({ favorites: [], lastSelected: null });
    const queryClient = createQueryClient();

    const { rerender } = renderPreferences({ organizationId: undefined, queryClient });
    await waitFor(() => {
      expect(fetchModelPreferences).toHaveBeenCalledTimes(1);
    });

    rerender({ organizationId: 'org-1' });
    await waitFor(() => {
      expect(fetchModelPreferences).toHaveBeenCalledTimes(2);
    });
  });

  it('refetches explicitly and after the bounded stale time elapses', async () => {
    fetchModelPreferences.mockReset();
    fetchModelPreferences.mockResolvedValue({ favorites: [], lastSelected: null });
    const queryClient = createQueryClient();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);

    const first = renderPreferences({ organizationId: undefined, queryClient });
    await waitFor(() => {
      expect(first.result.current.status).toBe('ready');
    });
    await first.result.current.refetch();
    expect(fetchModelPreferences).toHaveBeenCalledTimes(2);
    first.unmount();

    now.mockReturnValue(1_000_000 + MODEL_PREFERENCES_STALE_TIME_MS + 1);
    const second = renderPreferences({ organizationId: undefined, queryClient });
    await waitFor(() => {
      expect(second.result.current.status).toBe('ready');
    });

    expect(fetchModelPreferences).toHaveBeenCalledTimes(3);
  });

  it('invalidates every organization scope for the user after a favorite toggle', async () => {
    fetchModelPreferences.mockReset();
    fetchModelPreferences.mockResolvedValue({ favorites: [], lastSelected: null });
    addModelFavorite.mockReset();
    addModelFavorite.mockResolvedValue(undefined);
    const queryClient = createQueryClient();

    const rendered = renderPreferences({ organizationId: 'org-1', queryClient });
    await waitFor(() => {
      expect(rendered.result.current.status).toBe('ready');
    });
    rendered.rerender({ organizationId: 'org-2' });
    await waitFor(() => {
      expect(fetchModelPreferences).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(rendered.result.current.status).toBe('ready');
    });

    rendered.result.current.toggleFavorite({
      id: 'model-a',
      isPreferred: false,
      name: 'Model A',
      variants: [],
    });
    await waitFor(() => {
      expect(addModelFavorite).toHaveBeenCalledTimes(1);
      expect(fetchModelPreferences).toHaveBeenCalledTimes(3);
    });
    const orgOneKey = getModelPreferencesQueryKey({
      organizationId: 'org-1',
      token: credential.identity,
    });
    await waitFor(() => {
      expect(queryClient.getQueryState(orgOneKey)?.isInvalidated).toBe(true);
    });

    rendered.rerender({ organizationId: 'org-1' });
    await waitFor(() => {
      expect(fetchModelPreferences).toHaveBeenCalledTimes(4);
    });
  });
});
