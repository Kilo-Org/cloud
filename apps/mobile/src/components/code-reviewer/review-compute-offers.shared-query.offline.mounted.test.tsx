import { onlineManager } from '@tanstack/react-query';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useReviewComputeOffers } from '@/lib/hooks/use-review-compute-offers';
import {
  renderWithProviders,
  type RenderWithProvidersResult,
  waitFor,
} from '@/test/render-with-providers';

import { useCodeReviewComputeNotice } from './code-review-compute-notice';

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

const state = vi.hoisted(() => ({
  offers: vi.fn<() => Promise<unknown>>(),
  rate: vi.fn<() => Promise<unknown>>(),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      cloudAgentNext: {
        getSandboxSelectionOptions: {
          queryOptions: (input: unknown) => ({
            queryKey: ['reviewComputeOffers', input],
            queryFn: state.offers,
          }),
        },
      },
    },
    computeBilling: {
      codeReviewRate: {
        queryOptions: (input: unknown) => ({
          queryKey: ['codeReviewRate', input],
          queryFn: state.rate,
        }),
      },
    },
  }),
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({ Server: 'Server' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000000' }),
}));

/**
 * The notice observes the shared offers query first, then the allocation hook
 * observes it: the allocation observer is the last to apply the query options.
 */
function SharedReviewComputeObservers() {
  useCodeReviewComputeNotice({
    organizationId: ORGANIZATION_ID,
    repositoryType: 'github',
  });
  useReviewComputeOffers(ORGANIZATION_ID, 'github');
  return null;
}

function sharedOffersQuery(tree: RenderWithProvidersResult) {
  return tree.queryClient
    .getQueryCache()
    .getAll()
    .find(query => query.queryKey[0] === 'reviewComputeOffers');
}

let tree: RenderWithProvidersResult | undefined = undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  onlineManager.setOnline(true);
  state.offers.mockReset();
  state.rate.mockReset();
  state.rate.mockResolvedValue({ enabled: false, hourlyUsd: null });
});

afterEach(() => {
  tree?.unmount();
  tree = undefined;
  onlineManager.setOnline(true);
});

describe('shared review compute offers query', () => {
  it('settles offline when the notice and allocation observers mount together', async () => {
    onlineManager.setOnline(false);
    state.offers.mockRejectedValue(new TypeError('Network request failed'));

    const view = await renderWithProviders(createElement(SharedReviewComputeObservers));
    tree = view;
    await waitFor(() => state.offers.mock.calls.length === 1);
    await waitFor(() => sharedOffersQuery(view)?.state.status === 'error');

    const query = sharedOffersQuery(view);
    const options = query?.options as
      | { networkMode?: string; refetchOnReconnect?: boolean }
      | undefined;
    expect(query?.getObserversCount()).toBe(2);
    expect(options?.networkMode).toBe('always');
    expect(options?.refetchOnReconnect).toBe(true);
    expect(query?.state).toMatchObject({ status: 'error', fetchStatus: 'idle' });
  });
});
