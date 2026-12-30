// The provider-neutral PR review entry route renders the merged GitHub,
// GitLab and Bitbucket inboxes. GitHub's inbox lives under `githubPrReview`
// while GitLab and Bitbucket live under `providerReview`, so returning to the
// route refreshes page one of both inbox lists without invalidating the whole
// namespace or refetching every retained page.

import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getRouteRecoveryScope } from '@/lib/navigation/route-recovery-scope';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import PrReviewIndexRoute from './(app)/pr-review/index';

const GITHUB_INBOX_KEY = [['githubPrReview', 'listInbox'], { personal: true }];
const PROVIDER_INBOX_KEY = [['providerReview', 'listInbox'], { platform: 'gitlab' }];
const GITHUB_DETAIL_KEY = [['githubPrReview', 'getPullRequest'], { owner: 'kilo', repo: 'cloud' }];
const PROVIDER_DETAIL_KEY = [['providerReview', 'getPullRequest'], { platform: 'gitlab' }];
const OTHER_KEY = [['githubApps', 'getUserAuthorization']];

const nav = vi.hoisted(() => ({
  navigation: {
    isFocused: () => true,
    getParent: () => undefined,
  },
}));

const appState = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
    emit: (state: string) => {
      for (const listener of listeners) {
        listener(state);
      }
    },
    clear: () => {
      listeners.clear();
    },
  };
});

vi.mock('expo-router', () => ({
  useNavigation: () => nav.navigation,
  useFocusEffect: () => undefined,
}));
vi.mock('react-native', () => ({
  AppState: { addEventListener: appState.addEventListener },
}));
vi.mock('@/components/pr-review/pr-review-entry-screen', () => ({
  PrReviewEntryScreen: 'PrReviewEntryScreen',
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    githubPrReview: {
      listInbox: {
        pathFilter: () => ({ queryKey: [['githubPrReview', 'listInbox']] }),
      },
    },
    providerReview: {
      listInbox: {
        pathFilter: () => ({ queryKey: [['providerReview', 'listInbox']] }),
      },
    },
  }),
}));

let mounted: Awaited<ReturnType<typeof renderWithProviders>> | undefined = undefined;

beforeEach(() => {
  appState.clear();
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  appState.clear();
});

describe('PR review entry route foreground refresh', () => {
  it('reconciles both inbox lists while keeping the namespace recovery scope', async () => {
    const result = await renderWithProviders(createElement(PrReviewIndexRoute));
    mounted = result;
    result.queryClient.setQueryData(GITHUB_INBOX_KEY, { pages: [] });
    result.queryClient.setQueryData(PROVIDER_INBOX_KEY, { pages: [] });
    result.queryClient.setQueryData(GITHUB_DETAIL_KEY, { id: 1 });
    result.queryClient.setQueryData(PROVIDER_DETAIL_KEY, { id: 2 });
    result.queryClient.setQueryData(OTHER_KEY, { connected: true });
    const invalidateSpy = vi.spyOn(result.queryClient, 'invalidateQueries');

    expect(getRouteRecoveryScope(nav.navigation)).toEqual([
      [['githubPrReview']],
      [['providerReview']],
    ]);

    act(() => {
      appState.emit('active');
    });

    await waitFor(
      () =>
        result.queryClient.getQueryState(GITHUB_INBOX_KEY)?.isInvalidated === true &&
        result.queryClient.getQueryState(PROVIDER_INBOX_KEY)?.isInvalidated === true
    );

    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: [['githubPrReview', 'listInbox']],
        refetchType: 'none',
      })
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: [['providerReview', 'listInbox']],
        refetchType: 'none',
      })
    );
    expect(invalidateSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: [['githubPrReview']] })
    );
    expect(invalidateSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: [['providerReview']] })
    );
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
    expect(result.queryClient.getQueryState(GITHUB_DETAIL_KEY)?.isInvalidated).toBe(false);
    expect(result.queryClient.getQueryState(PROVIDER_DETAIL_KEY)?.isInvalidated).toBe(false);
    expect(result.queryClient.getQueryState(OTHER_KEY)?.isInvalidated).toBe(false);
  });
});
