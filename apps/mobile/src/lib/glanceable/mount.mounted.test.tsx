/* eslint-disable max-lines -- one cohesive mounted suite: the hold and the settle re-derive share the same publisher fake */
import { createElement } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTestQueryClient } from '@/lib/active-sessions-live-sync.test-helpers';
import { act } from '@/test/renderer';
import {
  renderWithProviders,
  type RenderWithProvidersResult,
  waitFor,
} from '@/test/render-with-providers';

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
const createPublisherMock = vi.hoisted(() => vi.fn());

const unlock = vi.hoisted(() => ({
  status: 'unlocked' as 'locked' | 'preference-loading' | 'unlocked',
}));

const authState = vi.hoisted(() => ({ hasSession: true }));

const cleanupMock = vi.hoisted(() => ({
  writeAppLockedSnapshot: vi.fn(),
  writePrivacySnapshotAndEnd: vi.fn(),
}));

const homeWidgetRefreshMock = vi.hoisted(() => ({
  clearHomeWidgetRefresh: vi.fn().mockResolvedValue(undefined),
  syncHomeWidgetRefresh: vi.fn().mockResolvedValue(undefined),
}));

// The mount only configures refresh grants when a live, non-terminal snapshot
// exists; this suite is about the unlock gate, so provide one to observe sync.
const homeWidgetDataMock = vi.hoisted(() => ({
  data: { snapshot: { status: 'happy' }, details: {} } as unknown,
}));

// The ack store is the input under test. The component reads the phase through
// the hook, and its mount effect reads the snapshot at derive time, so one
// value answers both.
const attentionPhase = vi.hoisted(() => ({
  current: 'ready' as 'loading' | 'ready' | 'failed',
}));

// One fixed tray key: this suite seeds and reads one cache, and the
// organization input the module derives is not what it asserts.
const sessionsKey = vi.hoisted(() => [['activeSessions', 'list'], { input: {}, type: 'query' }]);

// The followed-card sync runs from the same derive as the publish, before the
// hold returns, so it is this suite's positive proof that the derive really ran
// while the store was loading.
const followCardsMock = vi.hoisted(() => vi.fn());
const followLockMock = vi.hoisted(() => ({
  suspend: vi.fn().mockResolvedValue(undefined),
  resume: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./create-publisher', () => ({
  createGlanceablePublisher: (options: unknown) => {
    createPublisherMock(options);
    return publisherMock;
  },
}));
vi.mock('./cleanup', () => cleanupMock);
vi.mock('./session-follow', () => ({
  syncFollowedSessionCards: followCardsMock,
  suspendFollowedSessionsForLock: followLockMock.suspend,
  resumeFollowedSessionsAfterUnlock: followLockMock.resume,
}));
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
vi.mock('./home-widget-refresh', () => homeWidgetRefreshMock);
vi.mock('./home-widget-data', () => ({
  getLastHomeWidgetData: () => homeWidgetDataMock.data,
  subscribeHomeWidgetData: () => () => undefined,
}));
vi.mock('@/lib/app-unlock-context', () => ({
  useAppUnlock: () => ({ status: unlock.status, enabled: true }),
}));
vi.mock('@/i18n', () => ({ i18n: { on: vi.fn(), off: vi.fn() } }));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'u1' }),
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: null, isLoaded: true }),
}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({
    hasSession: authState.hasSession,
    token: 'account',
    isLoading: false,
    restoreFailed: false,
  }),
}));
vi.mock('@/lib/trpc', () => {
  const trpc = {
    activeSessions: {
      list: {
        // One fixed key: this suite seeds and reads one tray cache, and the
        // organization input the module derives is not what it asserts.
        queryKey: () => sessionsKey,
      },
    },
  };
  return { useTRPC: () => trpc };
});
vi.mock('@/lib/session-attention', () => ({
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
    unlock.status = 'unlocked';
    authState.hasSession = true;
    followCardsMock.mockReset();
    followLockMock.suspend.mockClear();
    followLockMock.resume.mockClear();
    createPublisherMock.mockReset();
    publisherMock.handleSessions.mockReset();
    publisherMock.handleFetchStarted.mockReset();
    publisherMock.handleFetchError.mockReset();
    publisherMock.dispose.mockReset();
    cleanupMock.writeAppLockedSnapshot.mockReset();
    cleanupMock.writePrivacySnapshotAndEnd.mockReset();
    homeWidgetRefreshMock.clearHomeWidgetRefresh.mockReset();
    homeWidgetRefreshMock.syncHomeWidgetRefresh.mockReset();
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

/** Let restore and the mounted effects settle without waiting on a condition. */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('GlanceablePublisherMount biometric unlock gate', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    attentionPhase.current = 'ready';
    unlock.status = 'unlocked';
    authState.hasSession = true;
    followCardsMock.mockReset();
    followLockMock.suspend.mockClear();
    followLockMock.resume.mockClear();
    createPublisherMock.mockReset();
    publisherMock.handleSessions.mockReset();
    publisherMock.handleFetchStarted.mockReset();
    publisherMock.handleFetchError.mockReset();
    publisherMock.dispose.mockReset();
    cleanupMock.writeAppLockedSnapshot.mockReset();
    cleanupMock.writePrivacySnapshotAndEnd.mockReset();
    homeWidgetRefreshMock.clearHomeWidgetRefresh.mockReset();
    homeWidgetRefreshMock.syncHomeWidgetRefresh.mockReset();
  });

  afterEach(() => {
    for (const result of mounts) {
      result.unmount();
    }
    mounts.length = 0;
  });

  it('withholds publishing, privacy blanks, and widget refresh while the preference loads', async () => {
    unlock.status = 'preference-loading';
    const result = await renderWithProviders(createElement(GlanceablePublisherMount), {
      queryClient: makeTestQueryClient(),
    });
    mounts.push(result);
    result.queryClient.setQueryData(sessionsKey, { sessions: [RAISE] });
    await flush();

    expect(createPublisherMock).not.toHaveBeenCalled();
    expect(followCardsMock).not.toHaveBeenCalled();
    expect(publisherMock.handleSessions).not.toHaveBeenCalled();
    expect(cleanupMock.writeAppLockedSnapshot).not.toHaveBeenCalled();
    expect(cleanupMock.writePrivacySnapshotAndEnd).not.toHaveBeenCalled();
    expect(followLockMock.suspend).not.toHaveBeenCalled();
    expect(homeWidgetRefreshMock.syncHomeWidgetRefresh).not.toHaveBeenCalled();
    expect(homeWidgetRefreshMock.clearHomeWidgetRefresh).not.toHaveBeenCalled();
  });

  it('blanks and puts followed cards away while locked, then derives and resumes sync on unlock', async () => {
    unlock.status = 'locked';
    const result = await renderWithProviders(createElement(GlanceablePublisherMount), {
      queryClient: makeTestQueryClient(),
    });
    mounts.push(result);
    result.queryClient.setQueryData(sessionsKey, { sessions: [RAISE] });
    await flush();

    expect(cleanupMock.writeAppLockedSnapshot).toHaveBeenCalledTimes(1);
    expect(cleanupMock.writePrivacySnapshotAndEnd).not.toHaveBeenCalled();
    expect(followLockMock.suspend).toHaveBeenCalledTimes(1);
    expect(homeWidgetRefreshMock.clearHomeWidgetRefresh).toHaveBeenCalledTimes(1);
    expect(createPublisherMock).not.toHaveBeenCalled();
    expect(followCardsMock).not.toHaveBeenCalled();
    expect(publisherMock.handleSessions).not.toHaveBeenCalled();
    expect(homeWidgetRefreshMock.syncHomeWidgetRefresh).not.toHaveBeenCalled();

    unlock.status = 'unlocked';
    rerender(result);
    await flush();

    expect(createPublisherMock).toHaveBeenCalledTimes(1);
    expect(followLockMock.resume).toHaveBeenCalled();
    expect(followCardsMock).toHaveBeenCalled();
    expect(publisherMock.handleSessions).toHaveBeenCalledTimes(1);
    const [[rows]] = publisherMock.handleSessions.mock.calls as [[{ id: string }[]]];
    expect(rows.map(row => row.id)).toEqual(['ses_wait']);
    expect(homeWidgetRefreshMock.syncHomeWidgetRefresh).toHaveBeenCalled();
  });

  it('disposes the live publisher on lock and ignores updates until unlocked again', async () => {
    const result = await renderWithProviders(createElement(GlanceablePublisherMount), {
      queryClient: makeTestQueryClient(),
    });
    mounts.push(result);
    result.queryClient.setQueryData(sessionsKey, { sessions: [RAISE] });
    await flush();

    expect(createPublisherMock).toHaveBeenCalledTimes(1);
    const publishedBeforeLock = publisherMock.handleSessions.mock.calls.length;
    const followedBeforeLock = followCardsMock.mock.calls.length;
    const syncBeforeLock = homeWidgetRefreshMock.syncHomeWidgetRefresh.mock.calls.length;

    unlock.status = 'locked';
    rerender(result);
    await flush();

    expect(publisherMock.dispose).toHaveBeenCalledTimes(1);
    expect(cleanupMock.writeAppLockedSnapshot).toHaveBeenCalledTimes(1);
    expect(cleanupMock.writePrivacySnapshotAndEnd).not.toHaveBeenCalled();
    expect(followLockMock.suspend).toHaveBeenCalledTimes(1);
    expect(homeWidgetRefreshMock.clearHomeWidgetRefresh).toHaveBeenCalledTimes(1);

    const updated = { ...RAISE, id: 'ses_after_lock', title: 'Private title' };
    result.queryClient.setQueryData(sessionsKey, { sessions: [updated] });
    await flush();

    expect(publisherMock.handleSessions).toHaveBeenCalledTimes(publishedBeforeLock);
    expect(followCardsMock).toHaveBeenCalledTimes(followedBeforeLock);
    expect(homeWidgetRefreshMock.syncHomeWidgetRefresh).toHaveBeenCalledTimes(syncBeforeLock);

    unlock.status = 'unlocked';
    rerender(result);
    await flush();

    expect(createPublisherMock).toHaveBeenCalledTimes(2);
    expect(followLockMock.resume).toHaveBeenCalled();
    expect(publisherMock.handleSessions).toHaveBeenCalledTimes(publishedBeforeLock + 1);
    expect(homeWidgetRefreshMock.syncHomeWidgetRefresh.mock.calls.length).toBeGreaterThan(
      syncBeforeLock
    );
  });

  it('clears widget refresh while signed out and locked without writing a privacy blank', async () => {
    authState.hasSession = false;
    unlock.status = 'locked';
    const result = await renderWithProviders(createElement(GlanceablePublisherMount), {
      queryClient: makeTestQueryClient(),
    });
    mounts.push(result);
    result.queryClient.setQueryData(sessionsKey, { sessions: [RAISE] });
    await flush();

    expect(homeWidgetRefreshMock.clearHomeWidgetRefresh).toHaveBeenCalledTimes(1);
    expect(cleanupMock.writeAppLockedSnapshot).not.toHaveBeenCalled();
    expect(cleanupMock.writePrivacySnapshotAndEnd).not.toHaveBeenCalled();
    expect(followLockMock.suspend).not.toHaveBeenCalled();
    expect(createPublisherMock).not.toHaveBeenCalled();
    expect(publisherMock.handleSessions).not.toHaveBeenCalled();
    expect(homeWidgetRefreshMock.syncHomeWidgetRefresh).not.toHaveBeenCalled();
  });
});
