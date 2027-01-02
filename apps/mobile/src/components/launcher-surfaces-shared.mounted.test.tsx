import { createElement } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Imported first so its hoisted module mocks cover the layouts and the launcher.
import {
  attentionKv,
  fetchSessions,
  key,
  organization,
  secureStore,
  sessions,
} from './agents/agents-tab-badge.test-helpers';
import TabsLayout from '@/app/(app)/(tabs)/_layout';
import { LauncherSurfacesMount } from './launcher-surfaces-mount';
import { makeQueryFn, makeTestQueryClient } from '@/lib/active-sessions-live-sync.test-helpers';
import {
  _resetLastOpenedSessionForTests,
  clearLastOpenedSession,
  recordLastOpenedSession,
} from '@/lib/last-opened-session';
import { LiveSessionAttentionProvider } from '@/lib/live-session-attention-context';
import type * as SessionAttentionModule from '@/lib/session-attention';
import {
  __flushSessionAttentionWritesForTests,
  __hydrateSessionAttentionForTests,
  __resetSessionAttentionForTests,
  ackSessionAttention,
} from '@/lib/session-attention';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

type Mount = Awaited<ReturnType<typeof renderWithProviders>>;
const mounts: Mount[] = [];

const sessionAttentionWork = vi.hoisted(() => ({ batches: 0, ackedChecks: 0 }));
const launcherNative = vi.hoisted(() => ({
  publishLauncherSurfaces: vi.fn<(payload: unknown) => void>(),
  clearLauncherSurfaces: vi.fn<() => void>(),
  consumePendingLaunchUrl: vi.fn<() => string | null>(() => null),
}));
const currentUser = vi.hoisted(() => ({ userId: 'u1' }));

vi.mock('@/lib/config', () => ({ E2E_SECURE_STORE_FAULT_MS: 0 }));
vi.mock('@/lib/session-attention', async importOriginal => {
  const actual = await importOriginal<typeof SessionAttentionModule>();
  return {
    ...actual,
    batchSessionAttention: (run: () => void) => {
      sessionAttentionWork.batches += 1;
      actual.batchSessionAttention(run);
    },
    isAttentionAcked: (sessionId: string, raise: Parameters<typeof actual.isAttentionAcked>[1]) => {
      sessionAttentionWork.ackedChecks += 1;
      return actual.isAttentionAcked(sessionId, raise);
    },
  };
});
vi.mock('@/lib/native-launcher-surfaces', () => launcherNative);
vi.mock('@/lib/deep-link-launch', () => ({ setPendingDeepLink: vi.fn() }));
vi.mock('@kilocode/app-shared/universal-links', () => ({ resolveIncomingUrl: () => null }));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: currentUser.userId }),
}));

function SharedShell() {
  return createElement(
    LiveSessionAttentionProvider,
    null,
    createElement(TabsLayout),
    createElement(LauncherSurfacesMount)
  );
}

function isHostType(item: { type: unknown }, type: string) {
  return typeof item.type === 'string' && item.type === type;
}

function agentsBadge(renderer: Mount['renderer']) {
  return renderer.root.find(
    item => isHostType(item, 'TabScreen') && item.props.name === '(2_agents)'
  ).props.options as { tabBarBadge?: number };
}

function launcherPayloads() {
  return launcherNative.publishLauncherSurfaces.mock.calls.map(
    call => call[0] as { needsInputUrl: string | null; openLastSessionUrl: string | null }
  );
}

function rerender({ renderer, queryClient }: Mount) {
  act(() => {
    renderer.update(
      createElement(QueryClientProvider, { client: queryClient }, createElement(SharedShell))
    );
  });
}

async function seedAcceptedQuery(rows: ReturnType<typeof sessions>) {
  const queryClient = makeTestQueryClient();
  fetchSessions.mockResolvedValue({ sessions: rows });
  await queryClient.query({ queryKey: key(), queryFn: makeQueryFn({ sessions: rows }) });
  return queryClient;
}

async function mountShared(queryClient = makeTestQueryClient()) {
  const result = await renderWithProviders(createElement(SharedShell), { queryClient });
  mounts.push(result);
  return result;
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  organization.organizationId = null;
  organization.isLoaded = true;
  currentUser.userId = 'u1';
  fetchSessions.mockReset();
  fetchSessions.mockReturnValue(new Promise(() => undefined));
  attentionKv.listEntryValues.mockReset().mockResolvedValue([]);
  sessionAttentionWork.batches = 0;
  sessionAttentionWork.ackedChecks = 0;
  launcherNative.publishLauncherSurfaces.mockClear();
  launcherNative.clearLauncherSurfaces.mockClear();
  secureStore.getItemAsync.mockReset().mockResolvedValue(null);
  secureStore.setItemAsync.mockReset().mockResolvedValue(undefined);
  secureStore.deleteItemAsync.mockReset().mockResolvedValue(undefined);
  _resetLastOpenedSessionForTests();
  __resetSessionAttentionForTests();
  await __hydrateSessionAttentionForTests();
});

afterEach(async () => {
  vi.useRealTimers();
  for (const result of mounts) {
    result.unmount();
  }
  mounts.length = 0;
  clearLastOpenedSession();
  await __flushSessionAttentionWritesForTests();
  _resetLastOpenedSessionForTests();
  __resetSessionAttentionForTests();
});

describe('shared launcher and tab session state', () => {
  it('owns one query observer and one attention derivation, and publishes both surfaces', async () => {
    const rows = [
      {
        id: 'personal-0',
        connectionId: 'cli',
        title: 'Waiting',
        status: 'permission' as const,
        organizationId: null,
        statusUpdatedAt: '2026-09-18T21:00:00.000Z',
      },
      {
        id: 'personal-1',
        connectionId: 'cli',
        title: 'Working',
        status: 'busy' as const,
        organizationId: null,
      },
    ];
    const queryClient = await seedAcceptedQuery(rows);
    const result = await mountShared(queryClient);

    await waitFor(() => {
      const payloads = launcherPayloads();
      return payloads.length > 0 && agentsBadge(result.renderer).tabBarBadge === 1;
    });

    expect(queryClient.getQueryCache().find({ queryKey: key() })?.getObserversCount()).toBe(1);
    expect(sessionAttentionWork.batches).toBe(1);
    expect(sessionAttentionWork.ackedChecks).toBe(rows.length);
    expect(launcherPayloads()[0]).toMatchObject({
      needsInputUrl: 'kiloapp:///cloud/sessions/personal-0',
      openLastSessionUrl: null,
    });

    const afterMount = {
      batches: sessionAttentionWork.batches,
      ackedChecks: sessionAttentionWork.ackedChecks,
      publishes: launcherNative.publishLauncherSurfaces.mock.calls.length,
      reads: secureStore.getItemAsync.mock.calls.length,
    };
    rerender(result);
    expect(sessionAttentionWork.batches).toBe(afterMount.batches);
    expect(sessionAttentionWork.ackedChecks).toBe(afterMount.ackedChecks);
    expect(launcherNative.publishLauncherSurfaces).toHaveBeenCalledTimes(afterMount.publishes);
    expect(secureStore.getItemAsync).toHaveBeenCalledTimes(afterMount.reads);
  });

  it('keeps the launcher and badge synchronized through acknowledgment and re-raise', async () => {
    const raisedAt = '2026-09-18T21:00:00.000Z';
    const raised = [
      {
        id: 'personal-0',
        connectionId: 'cli',
        title: 'Waiting',
        status: 'permission' as const,
        organizationId: null,
        statusUpdatedAt: raisedAt,
      },
      {
        id: 'personal-1',
        connectionId: 'cli',
        title: 'Working',
        status: 'busy' as const,
        organizationId: null,
      },
    ];
    const queryClient = await seedAcceptedQuery(raised);
    const result = await mountShared(queryClient);
    await waitFor(
      () =>
        agentsBadge(result.renderer).tabBarBadge === 1 &&
        launcherPayloads().at(-1)?.needsInputUrl === 'kiloapp:///cloud/sessions/personal-0'
    );

    // Acknowledging the raise clears both the badge and the shortcut.
    act(() => {
      ackSessionAttention('personal-0', 'permission', raisedAt);
    });
    await waitFor(
      () =>
        agentsBadge(result.renderer).tabBarBadge === undefined &&
        launcherPayloads().at(-1)?.needsInputUrl === null
    );

    // A later raise for the same session is a new raise: both surfaces return.
    const reraisedAt = '2026-09-18T21:30:00.000Z';
    await act(async () => {
      queryClient.setQueryData(key(), {
        sessions: raised.map(row =>
          row.id === 'personal-0'
            ? {
                id: row.id,
                connectionId: row.connectionId,
                title: row.title,
                status: row.status,
                organizationId: row.organizationId,
                statusUpdatedAt: reraisedAt,
              }
            : row
        ),
      });
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });
    await waitFor(
      () =>
        agentsBadge(result.renderer).tabBarBadge === 1 &&
        launcherPayloads().at(-1)?.needsInputUrl === 'kiloapp:///cloud/sessions/personal-0'
    );
  });

  it('does not read SecureStore on unrelated renders after a spent failure, and retries on resubscribe', async () => {
    const queryClient = await seedAcceptedQuery(sessions(['question', 'busy']));
    vi.useFakeTimers();
    secureStore.getItemAsync.mockImplementation(async () => {
      await Promise.resolve();
      throw new Error('keychain unavailable');
    });

    const first = await mountShared(queryClient);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(secureStore.getItemAsync).toHaveBeenCalledTimes(4);
    expect(launcherPayloads().at(-1)?.openLastSessionUrl).toBeNull();

    const afterFailure = secureStore.getItemAsync.mock.calls.length;
    rerender(first);
    expect(secureStore.getItemAsync).toHaveBeenCalledTimes(afterFailure);

    // Past the cooldown a new subscription retries once, restores the record,
    // and notifies the mounted launcher.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    act(() => {
      first.unmount();
    });
    mounts.splice(mounts.indexOf(first), 1);
    secureStore.getItemAsync.mockImplementation(async () => {
      await Promise.resolve();
      return JSON.stringify({
        sessionId: 'restored-session',
        userId: 'u1',
        storedAt: 1_700_000_000_000,
      });
    });

    const second = await mountShared(queryClient);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
    });
    expect(secureStore.getItemAsync).toHaveBeenCalledTimes(afterFailure + 1);
    vi.useRealTimers();
    await waitFor(
      () =>
        launcherPayloads().at(-1)?.openLastSessionUrl ===
        'kiloapp:///cloud/sessions/restored-session'
    );
    expect(second.renderer.toJSON()).toBeDefined();
  });

  it('scopes the snapshot to the signed-in account even for the same session id', async () => {
    recordLastOpenedSession('shared-session', 'u1');
    const queryClient = await seedAcceptedQuery(sessions(['busy']));
    const result = await mountShared(queryClient);
    await waitFor(
      () =>
        launcherPayloads().at(-1)?.openLastSessionUrl === 'kiloapp:///cloud/sessions/shared-session'
    );

    act(() => {
      recordLastOpenedSession('shared-session', 'u2');
    });
    await waitFor(() => launcherPayloads().at(-1)?.openLastSessionUrl === null);

    currentUser.userId = 'u2';
    rerender(result);
    await waitFor(
      () =>
        launcherPayloads().at(-1)?.openLastSessionUrl === 'kiloapp:///cloud/sessions/shared-session'
    );
  });
});
