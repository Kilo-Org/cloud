/* eslint-disable max-lines -- one cohesive mounted suite: the hold and the settle re-derive share the same publisher fake */
import { createElement } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTestQueryClient } from '@/lib/active-sessions-live-sync.test-helpers';
import type * as SessionAttention from '@/lib/session-attention';
import { act } from '@/test/renderer';
import {
  renderWithProviders,
  type RenderWithProvidersResult,
  waitFor,
} from '@/test/render-with-providers';

import { restoreNativeHomeWidgetData } from './home-widget-native-response';
import { clearHomeWidgetRefresh, syncHomeWidgetRefresh } from './home-widget-refresh';
import { GlanceablePublisherMount } from './mount';

// The publisher is the effect under test: it is what carries a derive to the
// OS surfaces. The sinks, persistence and native widgets behind it are not, so
// the factory returns a recorder instead of the real state machine.
const publisherMock = vi.hoisted(() => ({
  handleSessions: vi.fn(),
  handleFetchStarted: vi.fn(),
  handleFetchError: vi.fn(),
  dispose: vi.fn(),
  redraw: vi.fn(),
}));

// The ack store is the input under test. The component reads the phase through
// the hook, and its mount effect reads the snapshot at derive time, so one
// value answers both.
const attentionPhase = vi.hoisted(() => ({
  current: 'ready' as 'loading' | 'ready' | 'failed',
}));

// One fixed tray key: this suite seeds and reads one cache.
const sessionsKey = vi.hoisted(() => [['activeSessions', 'list'], { input: {}, type: 'query' }]);

// The active organization scope the mount reads. Defaults to personal.
const orgState = vi.hoisted(() => ({
  current: null as string | null,
}));

// The followed-card sync runs from the same derive as the publish, before the
// hold returns, so it is this suite's positive proof that the derive really ran
// while the store was loading.
const followCardsMock = vi.hoisted(() => vi.fn());

// App Lock state is the input under test here; the provider is outside the
// mount, so the hook reads this value.
const appLockStatus = vi.hoisted(() => ({
  current: 'unlocked' as 'preference-loading' | 'locked' | 'unlocked',
}));

// Auth state drives the signed-out cleanup; default to a signed-in user.
const authState = vi.hoisted(() => ({
  hasSession: true,
  userId: 'u1' as string | undefined,
  isLoading: false,
  restoreFailed: false,
}));

// Non-terminal home widget data makes the refresh effect request a grant when
// it runs, so an absent call is positive proof the effect was gated.
const homeWidgetDataMock = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    current: null as { snapshot: { status: string } } | null,
    listeners,
    subscribeHomeWidgetData: vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    notify: () => {
      for (const listener of listeners) {
        listener();
      }
    },
  };
});

vi.mock('./create-publisher', () => ({ createGlanceablePublisher: () => publisherMock }));
vi.mock('./session-follow', () => ({ syncFollowedSessionCards: followCardsMock }));
vi.mock('./fixture-harness', () => ({ setGlanceableFixtureScope: vi.fn() }));
// The restore pass reaches SecureStore and the native widget; this suite is
// about the ack store's phase, so it settles immediately.
vi.mock('./persist', () => ({
  persistGlanceableSink: { id: 'persist' },
  restorePersistedGlanceable: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./widget-store', () => ({
  migrateWidgetStoreAccessibility: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./home-widget-native-response', () => ({
  restoreNativeHomeWidgetData: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./home-widget-data', () => ({
  getLastHomeWidgetData: () => homeWidgetDataMock.current,
  subscribeHomeWidgetData: homeWidgetDataMock.subscribeHomeWidgetData,
}));
vi.mock('./home-widget-refresh', () => ({
  clearHomeWidgetRefresh: vi.fn().mockResolvedValue(undefined),
  syncHomeWidgetRefresh: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/i18n', () => ({ i18n: { on: vi.fn(), off: vi.fn() } }));
vi.mock('@/lib/app-unlock-status-context', () => ({
  useAppUnlocked: () => appLockStatus.current === 'unlocked',
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: authState.userId }),
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: orgState.current, isLoaded: true }),
}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({
    hasSession: authState.hasSession,
    token: authState.hasSession ? 'account' : null,
    isLoading: authState.isLoading,
    restoreFailed: authState.restoreFailed,
  }),
}));
vi.mock('@/lib/trpc', () => {
  const trpc = {
    activeSessions: {
      list: {
        // One fixed key: this suite seeds and reads one tray cache.
        queryKey: () => sessionsKey,
      },
    },
  };
  return { useTRPC: () => trpc };
});
vi.mock('@/lib/session-attention', async importOriginal => ({
  ...(await importOriginal<typeof SessionAttention>()),
  getHydrationSnapshot: () => attentionPhase.current,
  isAttentionAcked: () => false,
  sessionNeedsInput: (status: string | null | undefined) =>
    status === 'question' || status === 'permission',
  useSessionAttentionHydration: () => attentionPhase.current,
  useSessionAttentionRevision: () => 0,
}));

/** One waiting raise, the row `resolveAnsweredRaises` would count as active. */
const RAISE = {
  id: 'ses_wait',
  connectionId: 'cli',
  title: 'Waiting',
  status: 'question',
  organizationId: null,
};

type Mount = RenderWithProvidersResult;
const mounts: Mount[] = [];

/** Re-render through the provider the harness built, so the mount keeps its client. */
function rerender(result: Mount): void {
  act(() => {
    result.renderer.update(
      createElement(
        QueryClientProvider,
        { client: result.queryClient },
        createElement(GlanceablePublisherMount)
      )
    );
  });
}

describe('GlanceablePublisherMount ack hydration hold', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    attentionPhase.current = 'ready';
    appLockStatus.current = 'unlocked';
    authState.hasSession = true;
    authState.userId = 'u1';
    authState.isLoading = false;
    authState.restoreFailed = false;
    homeWidgetDataMock.current = { snapshot: { status: 'happy' } };
    homeWidgetDataMock.listeners.clear();
    homeWidgetDataMock.subscribeHomeWidgetData.mockClear();
    vi.mocked(syncHomeWidgetRefresh).mockReset();
    vi.mocked(clearHomeWidgetRefresh).mockReset();
    vi.mocked(restoreNativeHomeWidgetData).mockClear();
    followCardsMock.mockReset();
    publisherMock.handleSessions.mockReset();
    publisherMock.handleFetchStarted.mockReset();
    publisherMock.handleFetchError.mockReset();
    publisherMock.dispose.mockReset();
  });

  afterEach(() => {
    for (const result of mounts) {
      result.unmount();
    }
    mounts.length = 0;
  });

  it('publishes nothing while the ack store loads, then re-derives once it settles', async () => {
    // A store that has not hydrated answers "not acked" for every raise, so a
    // derive now would publish a raise the person already answered.
    attentionPhase.current = 'loading';
    const result = await renderWithProviders(createElement(GlanceablePublisherMount), {
      queryClient: makeTestQueryClient(),
    });
    mounts.push(result);
    result.queryClient.setQueryData(sessionsKey, { sessions: [RAISE] });

    // The mount really saw the cache change while loading: the followed-card
    // sync runs from the same derive, so it is the positive signal that the
    // hold — not an absent subscribe — is what withheld the publish.
    await waitFor(() => followCardsMock.mock.calls.length > 0);
    expect(publisherMock.handleSessions).not.toHaveBeenCalled();
    expect(followCardsMock).toHaveBeenCalled();

    // Settled: the phase change re-runs the ack effect, which derives from the
    // cache this mount already holds.
    attentionPhase.current = 'ready';
    rerender(result);
    await waitFor(() => publisherMock.handleSessions.mock.calls.length === 1);
    expect(publisherMock.handleSessions).toHaveBeenCalledTimes(1);
    const [[rows]] = publisherMock.handleSessions.mock.calls as [[{ id: string }[]]];
    expect(rows.map(row => row.id)).toEqual(['ses_wait']);
  });
});

describe('GlanceablePublisherMount App Lock gating', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    attentionPhase.current = 'ready';
    appLockStatus.current = 'unlocked';
    authState.hasSession = true;
    authState.userId = 'u1';
    authState.isLoading = false;
    authState.restoreFailed = false;
    homeWidgetDataMock.current = { snapshot: { status: 'happy' } };
    homeWidgetDataMock.listeners.clear();
    homeWidgetDataMock.subscribeHomeWidgetData.mockClear();
    vi.mocked(syncHomeWidgetRefresh).mockReset();
    vi.mocked(clearHomeWidgetRefresh).mockReset();
    vi.mocked(restoreNativeHomeWidgetData).mockClear();
    followCardsMock.mockReset();
    publisherMock.handleSessions.mockReset();
    publisherMock.handleFetchStarted.mockReset();
    publisherMock.handleFetchError.mockReset();
    publisherMock.dispose.mockReset();
  });

  afterEach(() => {
    for (const result of mounts) {
      result.unmount();
    }
    mounts.length = 0;
  });

  it.each(['preference-loading', 'locked'] as const)(
    'publishes nothing and requests no widget refresh while %s',
    async status => {
      appLockStatus.current = status;
      const result = await renderWithProviders(createElement(GlanceablePublisherMount), {
        queryClient: makeTestQueryClient(),
      });
      mounts.push(result);
      result.queryClient.setQueryData(sessionsKey, { sessions: [RAISE] });
      // Let the restore pass settle so the gated effects would have run.
      await waitFor(() => vi.mocked(restoreNativeHomeWidgetData).mock.calls.length > 0);
      await act(async () => {
        await Promise.resolve();
      });

      expect(followCardsMock).not.toHaveBeenCalled();
      expect(publisherMock.handleSessions).not.toHaveBeenCalled();
      expect(syncHomeWidgetRefresh).not.toHaveBeenCalled();
      expect(homeWidgetDataMock.listeners.size).toBe(0);
    }
  );

  it('tears down and resumes publishing across unlocked -> locked -> unlocked', async () => {
    const result = await renderWithProviders(createElement(GlanceablePublisherMount), {
      queryClient: makeTestQueryClient(),
    });
    mounts.push(result);
    result.queryClient.setQueryData(sessionsKey, { sessions: [RAISE] });
    await waitFor(() => publisherMock.handleSessions.mock.calls.length === 1);
    await waitFor(() => vi.mocked(syncHomeWidgetRefresh).mock.calls.length > 0);
    expect(homeWidgetDataMock.listeners.size).toBeGreaterThan(0);

    appLockStatus.current = 'locked';
    rerender(result);
    expect(publisherMock.dispose).toHaveBeenCalledTimes(1);
    expect(homeWidgetDataMock.listeners.size).toBe(0);

    const publishedBeforeLock = publisherMock.handleSessions.mock.calls.length;
    const followBeforeLock = followCardsMock.mock.calls.length;
    const refreshBeforeLock = vi.mocked(syncHomeWidgetRefresh).mock.calls.length;
    result.queryClient.setQueryData(sessionsKey, { sessions: [] });
    homeWidgetDataMock.notify();
    await act(async () => {
      await Promise.resolve();
    });
    expect(publisherMock.handleSessions.mock.calls.length).toBe(publishedBeforeLock);
    expect(followCardsMock.mock.calls.length).toBe(followBeforeLock);
    expect(vi.mocked(syncHomeWidgetRefresh).mock.calls.length).toBe(refreshBeforeLock);

    appLockStatus.current = 'unlocked';
    rerender(result);
    await waitFor(() => publisherMock.handleSessions.mock.calls.length > publishedBeforeLock);
    await waitFor(() => vi.mocked(syncHomeWidgetRefresh).mock.calls.length > refreshBeforeLock);
    expect(homeWidgetDataMock.listeners.size).toBeGreaterThan(0);
  });

  it('clears widget refresh when signed out even while locked', async () => {
    appLockStatus.current = 'locked';
    authState.hasSession = false;
    authState.userId = undefined;
    const result = await renderWithProviders(createElement(GlanceablePublisherMount), {
      queryClient: makeTestQueryClient(),
    });
    mounts.push(result);

    await waitFor(() => vi.mocked(clearHomeWidgetRefresh).mock.calls.length > 0);
    expect(syncHomeWidgetRefresh).not.toHaveBeenCalled();
    expect(publisherMock.handleSessions).not.toHaveBeenCalled();
  });
});

describe('GlanceablePublisherMount organization scoping', () => {
  const PERSONAL = { ...RAISE, id: 'ses_personal', organizationId: null };
  const ORG_1 = { ...RAISE, id: 'ses_org_1', organizationId: 'org-1' };
  const ORG_2 = { ...RAISE, id: 'ses_org_2', organizationId: 'org-2' };
  const UNATTRIBUTED = {
    id: 'ses_ws',
    connectionId: 'cli',
    title: 'Waiting over socket',
    status: 'question',
  };

  function resetMocks(): void {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    attentionPhase.current = 'ready';
    appLockStatus.current = 'unlocked';
    authState.hasSession = true;
    authState.userId = 'u1';
    authState.isLoading = false;
    authState.restoreFailed = false;
    orgState.current = null;
    homeWidgetDataMock.current = { snapshot: { status: 'happy' } };
    homeWidgetDataMock.listeners.clear();
    homeWidgetDataMock.subscribeHomeWidgetData.mockClear();
    vi.mocked(syncHomeWidgetRefresh).mockReset();
    vi.mocked(clearHomeWidgetRefresh).mockReset();
    vi.mocked(restoreNativeHomeWidgetData).mockClear();
    followCardsMock.mockReset();
    publisherMock.handleSessions.mockReset();
    publisherMock.handleFetchStarted.mockReset();
    publisherMock.handleFetchError.mockReset();
    publisherMock.dispose.mockReset();
  }

  beforeEach(resetMocks);

  afterEach(() => {
    for (const result of mounts) {
      result.unmount();
    }
    mounts.length = 0;
  });

  function followedSessionIds(callIndex: number): string[] {
    const calls = followCardsMock.mock.calls as unknown as [{ id: string }[], number][];
    return calls[callIndex]?.[0].map(row => row.id) ?? [];
  }

  it('keeps only personal rows under personal scope on derive and ack re-derive', async () => {
    const result = await renderWithProviders(createElement(GlanceablePublisherMount), {
      queryClient: makeTestQueryClient(),
    });
    mounts.push(result);
    result.queryClient.setQueryData(sessionsKey, {
      sessions: [PERSONAL, ORG_1, UNATTRIBUTED],
    });

    await waitFor(() => publisherMock.handleSessions.mock.calls.length === 1);
    expect(followedSessionIds(0)).toEqual(['ses_personal']);
    const [[rows]] = publisherMock.handleSessions.mock.calls as [[{ id: string }[]]];
    expect(rows.map(row => row.id)).toEqual(['ses_personal']);

    // Changing the ack store phase re-runs the attention-revision effect, which
    // re-derives from the same cache and must apply the same scope filter.
    attentionPhase.current = 'loading';
    rerender(result);
    attentionPhase.current = 'ready';
    rerender(result);
    await waitFor(() => publisherMock.handleSessions.mock.calls.length === 2);
    const [[rederived]] = publisherMock.handleSessions.mock.calls.slice(1) as [[{ id: string }[]]];
    expect(rederived.map(row => row.id)).toEqual(['ses_personal']);
  });

  it('keeps only matching organization rows under an organization scope', async () => {
    orgState.current = 'org-1';
    const result = await renderWithProviders(createElement(GlanceablePublisherMount), {
      queryClient: makeTestQueryClient(),
    });
    mounts.push(result);
    result.queryClient.setQueryData(sessionsKey, {
      sessions: [PERSONAL, ORG_1, ORG_2, UNATTRIBUTED],
    });

    await waitFor(() => publisherMock.handleSessions.mock.calls.length === 1);
    expect(followedSessionIds(0)).toEqual(['ses_org_1']);
    const [[rows]] = publisherMock.handleSessions.mock.calls as [[{ id: string }[]]];
    expect(rows.map(row => row.id)).toEqual(['ses_org_1']);
  });

  it('delivers no rows when the cache contains only unattributed socket rows', async () => {
    const result = await renderWithProviders(createElement(GlanceablePublisherMount), {
      queryClient: makeTestQueryClient(),
    });
    mounts.push(result);
    result.queryClient.setQueryData(sessionsKey, { sessions: [UNATTRIBUTED] });

    await waitFor(() => publisherMock.handleSessions.mock.calls.length === 1);
    expect(followCardsMock).toHaveBeenCalledWith([], expect.any(Number));
    expect(publisherMock.handleSessions).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ organizationId: null }),
      expect.any(Number)
    );
  });
});
