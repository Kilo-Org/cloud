// The provider-neutral PR review entry route renders the merged GitHub,
// GitLab and Bitbucket inboxes. GitHub's inbox lives under `githubPrReview`
// while GitLab and Bitbucket live under `providerReview`, so returning to the
// route has to refresh both roots or the provider inboxes stay stale.

import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getRouteRecoveryScope } from '@/lib/navigation/route-recovery-scope';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import PrReviewIndexRoute from './(app)/pr-review/index';

const GITHUB_INBOX_KEY = [['githubPrReview', 'listInbox'], { personal: true }];
const PROVIDER_INBOX_KEY = [['providerReview', 'listInbox'], { platform: 'gitlab' }];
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
  it('refreshes both inbox roots and records them as the recovery scope', async () => {
    const result = await renderWithProviders(createElement(PrReviewIndexRoute));
    mounted = result;
    result.queryClient.setQueryData(GITHUB_INBOX_KEY, { pages: [] });
    result.queryClient.setQueryData(PROVIDER_INBOX_KEY, { pages: [] });
    result.queryClient.setQueryData(OTHER_KEY, { connected: true });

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

    expect(result.queryClient.getQueryState(OTHER_KEY)?.isInvalidated).toBe(false);
  });
});
