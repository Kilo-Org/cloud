/* eslint-disable max-lines -- one cohesive headless-action suite sharing the trpcClient harness */
// eslint-disable-next-line import/no-nodejs-modules -- test-only SHA-256 reference for the native digest
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type GlanceableAgentsSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { buildHomeWidgetDetails } from '@kilocode/app-shared/home-widget';
import { digestStringAsync } from 'expo-crypto';

import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';
import {
  __hydrateSessionAttentionForTests,
  __resetSessionAttentionForTests,
  getHydrationSnapshot,
  isAttentionAcked,
} from '@/lib/session-attention';
import {
  gateSessionAttentionKvRead,
  resetSessionAttentionKvFake,
  seedSessionAttentionKvFake,
} from '@/test/session-attention-fake';

import { _resetAskBindingForTests, _setAskBindingForTests } from './ask-binding';
import {
  _resetHomeWidgetDataForTests,
  getHomeWidgetDetails,
  setHomeWidgetDetails,
} from './home-widget-data';
import { _setScopeStoreForTests } from './scope';
import {
  type GlanceableSink,
  registerGlanceableSink,
  unregisterGlanceableSink,
} from './sink-registry';
import { setSurfaceExtras } from './surface-extras';
import { _resetWaitingAskForTests, getWaitingAsk } from './waiting-ask';
import { resolveWaitingSession, runWidgetApprove, type WaitingSessionRow } from './widget-actions';

const ORGANIZATION_KEY = 'selected-organization';
const USER_KEY = 'active-user-id';

const mocks = vi.hoisted(() => {
  const trpc: Record<string, unknown> = {};
  return {
    secure: new Map<string, string>(),
    scopeGetItemAsync: vi.fn<(key: string) => Promise<string | null>>(),
    appUnlock: vi.fn<() => Promise<'enabled' | 'disabled' | 'unreadable'>>(),
    trpc,
    // The raise's app-owned notification, retired by an approve. Mocked because
    // the real module loads expo-notifications, which this pure suite cannot.
    dismissNeedsInputNotification: vi.fn(),
    // The publication gate `lib/glanceable/cleanup` owns: a terminal blank bump
    // and the lost-org latch, driven per case.
    blankEpoch: 0,
    orgLost: false,
    authEpoch: 0,
    signOutActive: false,
    isDeviceLocked: vi.fn(() => false),
    republishReadFails: false,
  };
});

vi.mock('@/glanceable-android/live-update', () => ({
  isDeviceLocked: mocks.isDeviceLocked,
}));

vi.mock('@/lib/needs-input-notification', () => ({
  dismissNeedsInputNotification: mocks.dismissNeedsInputNotification,
}));

vi.mock('./cleanup', () => ({
  getTerminalBlankEpoch: () => mocks.blankEpoch,
  isGlanceableOrgLost: () => mocks.orgLost,
}));

vi.mock('@/lib/auth/auth-epoch', () => ({
  currentAuthEpoch: () => mocks.authEpoch,
  bumpAuthEpoch: () => {
    mocks.authEpoch += 1;
  },
  isCurrentAuthEpoch: (epoch: number) => epoch === mocks.authEpoch,
}));

vi.mock('@/lib/auth/sign-out-state', () => ({
  isSignOutActive: () => mocks.signOutActive,
  setSignOutActive: (active: boolean) => {
    mocks.signOutActive = active;
  },
  subscribeSignOutActive: () => () => undefined,
}));

vi.mock('@/lib/auth/app-unlock-preference', () => ({
  readAppUnlockPreference: mocks.appUnlock,
}));

vi.mock('@/lib/trpc', () => ({ trpcClient: mocks.trpc }));

// Keeps this suite on the pure vitest project: `pending-permission` imports the
// native lifecycle hooks transitively.
vi.mock('@/lib/user-web-connection-lifecycle', () => ({
  createNativeUserWebConnectionLifecycleHooks: vi.fn(() => ({})),
}));

vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: vi.fn(async (_algorithm: string, value: string) => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }),
}));

/** The key a widget carries for the request it displayed. */
function keyFor(sessionId: string, permissionId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([sessionId, permissionId]))
    .digest('hex');
}

vi.mock('@/lib/persist/encrypted-kv', async () => {
  const { sessionAttentionKvFake } = await import('@/test/session-attention-fake');
  return sessionAttentionKvFake;
});

vi.mock('./persist', () => ({
  getLastGlanceableSnapshot: () => {
    if (mocks.republishReadFails) {
      throw new Error('persist read failed');
    }
    return null;
  },
  getGlanceableSnapshotForSignedInScope: () => null,
  getLocalScopeKey: () => null,
  getAuthenticatedGlanceableScopeKey: () => Promise.resolve(null),
  adoptGlanceableScopeKey: () => undefined,
}));

function query<T>(result: T) {
  return { query: vi.fn().mockResolvedValue(result), result };
}

function mutate<T>(result: T) {
  return { mutate: vi.fn().mockResolvedValue(result), result };
}

type SessionRow = WaitingSessionRow & { title?: string };

/** Wire the trpcClient surface the actions use. */
function wireTrpc(options: {
  sessions?: SessionRow[];
  cloudAgentSessionId?: string | null;
  permissions?: unknown[];
}) {
  const sessions: SessionRow[] = [];
  for (const row of options.sessions ?? []) {
    const session = {
      ...row,
      cloudAgentSessionId:
        'cloudAgentSessionId' in row
          ? (row.cloudAgentSessionId ?? null)
          : (options.cloudAgentSessionId ?? null),
    };
    sessions.push(session);
  }
  const activeSessions = { list: query({ sessions }) };
  const cliSessionsV2 = {
    get: query({ cloud_agent_session_id: options.cloudAgentSessionId ?? null }),
  };
  const getPendingInteractions = query({
    questions: [],
    permissions: options.permissions ?? [],
  });
  const answerPermission = mutate({ success: true });
  // The organization namespace is a distinct surface: the personal
  // `getPendingInteractions` refuses an organization session, so the action must
  // call the organization twin. Separate spies let a case prove which one ran.
  const organizationGetPendingInteractions = query({
    questions: [],
    permissions: options.permissions ?? [],
  });
  const organizationAnswerPermission = mutate({ success: true });
  const cloudAgentNext = {
    getPendingInteractions,
    answerPermission,
  };
  mocks.trpc.activeSessions = activeSessions;
  mocks.trpc.cliSessionsV2 = cliSessionsV2;
  mocks.trpc.cloudAgentNext = cloudAgentNext;
  mocks.trpc.organizations = {
    cloudAgentNext: {
      getPendingInteractions: organizationGetPendingInteractions,
      answerPermission: organizationAnswerPermission,
    },
  };
  return {
    activeSessions,
    cliSessionsV2,
    getPendingInteractions,
    answerPermission,
    organizationGetPendingInteractions,
    organizationAnswerPermission,
  };
}

function collectSink() {
  const snapshots: GlanceableAgentsSnapshot[] = [];
  // The start/update write, which is what raises the ongoing card in a fresh
  // headless process: a republish that only published would leave the shade on
  // the pre-action snapshot.
  const started: GlanceableAgentsSnapshot[] = [];
  const sink: GlanceableSink = {
    publish: snapshot => {
      snapshots.push(snapshot);
    },
    startOrUpdate: snapshot => {
      started.push(snapshot);
    },
    endImmediate: () => undefined,
  };
  registerGlanceableSink(sink);
  return {
    snapshots,
    started,
    release: () => {
      unregisterGlanceableSink(sink);
    },
  };
}

describe('resolveWaitingSession', () => {
  it('returns null when nothing is in an attention status', () => {
    expect(
      resolveWaitingSession([
        { id: 'a', status: 'busy' },
        { id: 'b', status: 'retry' },
        { id: 'c', status: 'idle' },
      ])
    ).toBeNull();
  });

  it('returns the only permission/question row', () => {
    const waiting = resolveWaitingSession([
      { id: 'busy', status: 'busy' },
      { id: 'waiting', status: 'permission' },
    ]);
    expect(waiting?.id).toBe('waiting');
  });

  it('ranks by statusUpdatedAt, oldest first', () => {
    const waiting = resolveWaitingSession([
      { id: 'newer', status: 'question', statusUpdatedAt: '2026-01-05T00:00:00.000Z' },
      { id: 'older', status: 'permission', statusUpdatedAt: '2026-01-02T00:00:00.000Z' },
      { id: 'oldest', status: 'question', statusUpdatedAt: '2026-01-01T00:00:00.000Z' },
    ]);
    expect(waiting?.id).toBe('oldest');
  });

  it('does not fall back to createdAt when statusUpdatedAt is missing', () => {
    const waiting = resolveWaitingSession([
      { id: 'untimed', status: 'question', createdAt: '2025-01-01T00:00:00.000Z' },
      { id: 'timed', status: 'permission', statusUpdatedAt: '2026-01-06T00:00:00.000Z' },
    ]);
    expect(waiting?.id).toBe('timed');
  });

  it('prefers a cloud-agent permission over an older waiting row', () => {
    const waiting = resolveWaitingSession([
      { id: 'old-question', status: 'question', statusUpdatedAt: '2026-01-01T00:00:00.000Z' },
      {
        id: 'new-cloud',
        status: 'permission',
        statusUpdatedAt: '2026-01-05T00:00:00.000Z',
        connectionId: 'cloud-agent',
      },
    ]);
    expect(waiting?.id).toBe('new-cloud');
  });

  it('keeps the earlier row when two waits are equally old', () => {
    const waiting = resolveWaitingSession([
      { id: 'first', status: 'question', statusUpdatedAt: '2026-01-02T00:00:00.000Z' },
      { id: 'second', status: 'permission', statusUpdatedAt: '2026-01-02T00:00:00.000Z' },
    ]);
    expect(waiting?.id).toBe('first');
  });
});

describe('runWidgetApprove', () => {
  beforeEach(async () => {
    mocks.secure.clear();
    mocks.secure.set(USER_KEY, 'user-1');
    mocks.scopeGetItemAsync.mockReset();
    mocks.scopeGetItemAsync.mockImplementation(async key => {
      await Promise.resolve();
      if (key === WIDGET_STORE_CLASS_MARKER.key) {
        return WIDGET_STORE_CLASS_MARKER.value;
      }
      return mocks.secure.get(key) ?? null;
    });
    _setScopeStoreForTests({ getItemAsync: mocks.scopeGetItemAsync });
    mocks.appUnlock.mockResolvedValue('disabled');
    mocks.dismissNeedsInputNotification.mockReset();
    mocks.blankEpoch = 0;
    mocks.orgLost = false;
    mocks.authEpoch = 0;
    mocks.signOutActive = false;
    mocks.isDeviceLocked.mockReset().mockReturnValue(false);
    mocks.republishReadFails = false;
    // An approve records the same session-attention ack the other answer paths
    // do, and the store is module-level: drop it so one case's answer cannot
    // resolve another case's raise. Then settle it, so the republish's bounded
    // hydration wait resolves at once instead of paying its deadline.
    resetSessionAttentionKvFake();
    __resetSessionAttentionForTests();
    _resetAskBindingForTests();
    _resetWaitingAskForTests();
    _setAskBindingForTests({ read: () => Promise.resolve(null) });
    await __hydrateSessionAttentionForTests();
    _resetHomeWidgetDataForTests();
    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: null });
  });

  afterEach(() => {
    _setScopeStoreForTests(null);
    _resetHomeWidgetDataForTests();
    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: null });
    _resetAskBindingForTests();
    _resetWaitingAskForTests();
    // Open any read a case gated, so its hydration cannot resolve into a later
    // case.
    resetSessionAttentionKvFake();
  });

  it('reports none when the tray holds no waiting session', async () => {
    wireTrpc({ sessions: [{ id: 'busy', status: 'busy' }] });

    await expect(runWidgetApprove(null)).resolves.toEqual({ kind: 'none' });
  });

  it('reports failed, not a rejection, when the stored scope cannot be read', async () => {
    wireTrpc({ sessions: [{ id: 'waiting', status: 'permission' }] });
    mocks.scopeGetItemAsync.mockImplementation(async key => {
      await Promise.resolve();
      if (key === ORGANIZATION_KEY) {
        throw new Error('keychain locked');
      }
      if (key === WIDGET_STORE_CLASS_MARKER.key) {
        return WIDGET_STORE_CLASS_MARKER.value;
      }
      return mocks.secure.get(key) ?? null;
    });

    // An unreadable scope must settle the widget on its failure line rather
    // than act on a guessed personal scope.
    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'failed',
    });
  });

  it('reports failed when the widget store class marker does not confirm the scope', async () => {
    wireTrpc({ sessions: [{ id: 'waiting', status: 'permission' }] });
    mocks.scopeGetItemAsync.mockImplementation(async key => {
      await Promise.resolve();
      if (key === WIDGET_STORE_CLASS_MARKER.key) {
        return null;
      }
      return mocks.secure.get(key) ?? null;
    });

    // A personal scope is only proven once the class marker reads back; a
    // locked or un-upgraded keychain must not be mistaken for it.
    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'failed',
    });
  });

  it('returns locked without approving when the device is locked', async () => {
    mocks.isDeviceLocked.mockReturnValue(true);
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    const { snapshots, release } = collectSink();
    mocks.scopeGetItemAsync.mockClear();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'locked',
    });

    expect(mocks.scopeGetItemAsync).not.toHaveBeenCalled();
    expect(rpc.activeSessions.list.query).not.toHaveBeenCalled();
    expect(rpc.cliSessionsV2.get.query).not.toHaveBeenCalled();
    expect(rpc.getPendingInteractions.query).not.toHaveBeenCalled();
    expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
    expect(rpc.organizationAnswerPermission.mutate).not.toHaveBeenCalled();
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    expect(isAttentionAcked('waiting', { raiseId: 'permission' })).toBe(false);
    expect(snapshots).toEqual([]);
    release();
  });

  it('returns locked without approving when Biometric App Lock is enabled', async () => {
    mocks.appUnlock.mockResolvedValue('enabled');
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    const { snapshots, release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'locked',
    });

    expect(rpc.activeSessions.list.query).not.toHaveBeenCalled();
    expect(rpc.cliSessionsV2.get.query).not.toHaveBeenCalled();
    expect(rpc.getPendingInteractions.query).not.toHaveBeenCalled();
    expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
    expect(rpc.organizationAnswerPermission.mutate).not.toHaveBeenCalled();
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    expect(isAttentionAcked('waiting', { raiseId: 'permission' })).toBe(false);
    expect(snapshots).toEqual([]);
    release();
  });

  it('approves in place when Biometric App Lock is disabled', async () => {
    mocks.appUnlock.mockResolvedValue('disabled');
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    const { release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'approved',
    });
    expect(rpc.answerPermission.mutate).toHaveBeenCalledWith(
      {
        sessionId: 'workspace_agent_1',
        permissionId: 'perm-1',
        response: 'once',
      },
      { context: { skipBatch: true } }
    );
    release();
  });

  it('reports failed without calling tRPC when the App Lock preference cannot be confirmed', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    mocks.appUnlock.mockClear();
    mocks.appUnlock.mockResolvedValueOnce('unreadable');

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'failed',
    });
    expect(mocks.appUnlock).toHaveBeenCalledTimes(1);
    expect(rpc.activeSessions.list.query).not.toHaveBeenCalled();
    expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
  });

  it('does not republish when a terminal blank lands while the action runs', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    rpc.answerPermission.mutate.mockImplementation(async () => {
      // The user signs out (or the org list drops the selection) while the
      // answer is in flight: the blank owns the surface from here on, exactly
      // as it owns the publisher.
      await Promise.resolve();
      mocks.blankEpoch += 1;
      return { success: true };
    });
    const { snapshots, release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'approved',
    });
    expect(snapshots).toEqual([]);
    release();
  });

  it('reports stale without calling tRPC when the selected organization is confirmed lost', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    mocks.orgLost = true;
    const { snapshots, release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'stale',
    });
    expect(rpc.activeSessions.list.query).not.toHaveBeenCalled();
    expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    expect(isAttentionAcked('waiting', { raiseId: 'permission' })).toBe(false);
    expect(snapshots).toEqual([]);
    release();
  });

  it('reports stale without calling tRPC when sign-out is already active', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    mocks.signOutActive = true;
    const { snapshots, release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'stale',
    });
    expect(rpc.activeSessions.list.query).not.toHaveBeenCalled();
    expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    expect(snapshots).toEqual([]);
    release();
  });

  it('reports stale when sign-out starts before the permission mutation', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    // oxlint-disable-next-line require-await -- the mock resolves immediately
    rpc.activeSessions.list.query.mockImplementationOnce(async () => {
      mocks.signOutActive = true;
      return { sessions: [{ id: 'waiting', status: 'permission' }] };
    });
    const { snapshots, release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'stale',
    });
    expect(rpc.cliSessionsV2.get.query).not.toHaveBeenCalled();
    expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    expect(snapshots).toEqual([]);
    release();
  });

  it('reports stale when the auth epoch bumps before the permission mutation', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    // oxlint-disable-next-line require-await -- the mock resolves immediately
    rpc.activeSessions.list.query.mockImplementationOnce(async () => {
      mocks.authEpoch += 1;
      return {
        sessions: [
          { id: 'waiting', status: 'permission', cloudAgentSessionId: 'workspace_agent_1' },
        ],
      };
    });
    const { snapshots, release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'stale',
    });
    expect(rpc.getPendingInteractions.query).not.toHaveBeenCalled();
    expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    expect(snapshots).toEqual([]);
    release();
  });

  it('reports stale when a terminal blank lands before the permission mutation', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    // oxlint-disable-next-line require-await -- the mock resolves immediately
    rpc.getPendingInteractions.query.mockImplementationOnce(async () => {
      mocks.blankEpoch += 1;
      return { questions: [], permissions: [{ id: 'perm-1' }] };
    });
    const { snapshots, release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'stale',
    });
    expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    expect(snapshots).toEqual([]);
    release();
  });

  it.each([null, '', '   '])(
    'reports stale without calling tRPC when the active userId is %j',
    async userId => {
      const rpc = wireTrpc({
        sessions: [{ id: 'waiting', status: 'permission' }],
        cloudAgentSessionId: 'workspace_agent_1',
        permissions: [{ id: 'perm-1' }],
      });
      if (userId === null) {
        mocks.secure.delete(USER_KEY);
      } else {
        mocks.secure.set(USER_KEY, userId);
      }
      const { snapshots, release } = collectSink();

      await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
        kind: 'stale',
      });
      expect(rpc.activeSessions.list.query).not.toHaveBeenCalled();
      expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
      expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
      expect(snapshots).toEqual([]);
      release();
    }
  );

  it('skips ack, republish, and dismissal when sign-out starts during answerPermission', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    rpc.answerPermission.mutate.mockImplementationOnce(async () => {
      await Promise.resolve();
      mocks.signOutActive = true;
      return { success: true };
    });
    const { snapshots, release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'approved',
    });
    expect(isAttentionAcked('waiting', { raiseId: 'permission' })).toBe(false);
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    // Only the pre-answer tray read ran; the republish read was skipped.
    expect(rpc.activeSessions.list.query).toHaveBeenCalledTimes(1);
    expect(snapshots).toEqual([]);
    release();
  });

  it('skips republish and dismissal when the auth epoch bumps while republish waits for ack hydration', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    const { snapshots, release } = collectSink();
    __resetSessionAttentionForTests();
    const releaseRead = gateSessionAttentionKvRead();
    void __hydrateSessionAttentionForTests();
    const run = runWidgetApprove(keyFor('waiting', 'perm-1'));
    await vi.waitFor(() => {
      expect(rpc.answerPermission.mutate).toHaveBeenCalledTimes(1);
    });
    mocks.authEpoch += 1;
    releaseRead();

    await expect(run).resolves.toEqual({ kind: 'approved' });
    expect(rpc.activeSessions.list.query).toHaveBeenCalledTimes(1);
    expect(snapshots).toEqual([]);
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    release();
  });

  it('reports stale instead of failed when a rejection lands after sign-out starts', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    // oxlint-disable-next-line require-await -- the mock rejects immediately
    rpc.answerPermission.mutate.mockImplementationOnce(async () => {
      mocks.signOutActive = true;
      throw new Error('superseded during sign-out');
    });

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'stale',
    });
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
  });

  it("reports the action's own result when the republish fails", async () => {
    wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    // The approve landed; deriving the redraw from the fetched tray rows fails.
    mocks.republishReadFails = true;

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'approved',
    });
  });

  it('acks the raise the press answered, not the next one', async () => {
    wireTrpc({
      sessions: [
        { id: 'waiting', status: 'permission', statusUpdatedAt: '2026-09-18T21:00:00.000Z' },
      ],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    const { release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'approved',
    });

    expect(isAttentionAcked('waiting', { raiseId: '2026-09-18T21:00:00.000Z' })).toBe(true);
    // A permission raised after the answered one keeps its badge.
    expect(isAttentionAcked('waiting', { raiseId: '2026-09-18T21:30:00.000Z' })).toBe(false);
    release();
  });

  it('answers nothing when the displayed session is not a cloud-agent session', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: null,
    });

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({ kind: 'stale' });
    expect(rpc.getPendingInteractions.query).not.toHaveBeenCalled();
  });

  it('approves the displayed permission once and republishes the tray', async () => {
    const rpc = wireTrpc({
      sessions: [
        { id: 'busy', status: 'busy' },
        { id: 'waiting', status: 'permission' },
      ],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }, { id: 'perm-2' }],
    });
    const { snapshots, started, release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'approved',
    });

    expect(rpc.getPendingInteractions.query).toHaveBeenCalledWith({
      cloudAgentSessionId: 'workspace_agent_1',
    });
    expect(rpc.answerPermission.mutate).toHaveBeenCalledWith(
      {
        sessionId: 'workspace_agent_1',
        permissionId: 'perm-1',
        response: 'once',
      },
      { context: { skipBatch: true } }
    );
    // The redraw derives from the same tray rows the approval fetched: no
    // second list read. The fixture still reports the row as `permission` —
    // `cli_sessions_v2.status` syncs asynchronously after an answer — so the ack
    // the press recorded is what makes the redraw count it as answered instead
    // of showing the pre-action counts.
    expect(rpc.activeSessions.list.query).toHaveBeenCalledTimes(1);
    expect(rpc.cliSessionsV2.get.query).not.toHaveBeenCalled();
    expect(isAttentionAcked('waiting', { raiseId: 'permission' })).toBe(true);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ needsInput: 0, status: 'happy' });
    // The card outlives the JS process, so the republish must start/update it,
    // not only publish: a bare publish leaves a fresh headless process's shade
    // on the pre-action snapshot.
    expect(started).toEqual(snapshots);
    // The answered raise's app-owned notification goes with it: nothing else
    // retires it on this headless path.
    expect(mocks.dismissNeedsInputNotification).toHaveBeenCalledWith('waiting');
    release();
  });

  it('inspects ranked candidates lazily and stops at the first match', async () => {
    const rpc = wireTrpc({
      sessions: [
        {
          id: 'c1',
          status: 'permission',
          statusUpdatedAt: '2026-01-01T00:00:00.000Z',
          cloudAgentSessionId: 'agent_c1',
        },
        {
          id: 'c2',
          status: 'permission',
          statusUpdatedAt: '2026-01-02T00:00:00.000Z',
          cloudAgentSessionId: 'agent_c2',
        },
        {
          id: 'c3',
          status: 'permission',
          statusUpdatedAt: '2026-01-03T00:00:00.000Z',
          cloudAgentSessionId: 'agent_c3',
        },
      ],
      permissions: [{ id: 'perm-1' }],
    });

    await expect(runWidgetApprove(keyFor('c1', 'perm-1'))).resolves.toEqual({ kind: 'approved' });

    expect(rpc.cliSessionsV2.get.query).not.toHaveBeenCalled();
    expect(rpc.getPendingInteractions.query).toHaveBeenCalledExactlyOnceWith({
      cloudAgentSessionId: 'agent_c1',
    });
    expect(rpc.answerPermission.mutate).toHaveBeenCalledExactlyOnceWith(
      {
        sessionId: 'agent_c1',
        permissionId: 'perm-1',
        response: 'once',
      },
      { context: { skipBatch: true } }
    );
  });

  it('hashes every unique pending permission id one at a time to detect ambiguity', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }, { id: 'perm-2' }, { id: 'perm-3' }],
    });
    const digest = vi.mocked(digestStringAsync);
    const defaultImpl = digest.getMockImplementation();
    let inFlight = 0;
    let maxInFlight = 0;
    const hashed: string[] = [];
    digest.mockImplementation(async (_algorithm, value) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const [, permissionId] = JSON.parse(value) as [string, string];
      hashed.push(permissionId);
      await Promise.resolve();
      inFlight -= 1;
      return keyFor('waiting', permissionId);
    });
    try {
      await expect(runWidgetApprove(keyFor('waiting', 'perm-2'))).resolves.toEqual({
        kind: 'approved',
      });
      expect(hashed).toEqual(['perm-1', 'perm-2', 'perm-3']);
      expect(maxInFlight).toBe(1);
      expect(rpc.answerPermission.mutate).toHaveBeenCalledExactlyOnceWith(
        {
          sessionId: 'workspace_agent_1',
          permissionId: 'perm-2',
          response: 'once',
        },
        { context: { skipBatch: true } }
      );
    } finally {
      if (defaultImpl) {
        digest.mockImplementation(defaultImpl);
      }
    }
  });

  it('answers nothing when two pending permission ids match the displayed approval key', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }, { id: 'perm-2' }],
    });
    const digest = vi.mocked(digestStringAsync);
    const defaultImpl = digest.getMockImplementation();
    digest.mockResolvedValue(keyFor('waiting', 'perm-1'));
    try {
      await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
        kind: 'stale',
      });
      expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
      expect(isAttentionAcked('waiting', { raiseId: 'permission' })).toBe(false);
    } finally {
      if (defaultImpl) {
        digest.mockImplementation(defaultImpl);
      }
    }
  });

  it('preserves the saved approval key when republishing a waiting row', async () => {
    const approvalKey = 'a'.repeat(64);
    wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-2' }],
    });
    setHomeWidgetDetails({
      ...buildHomeWidgetDetails([{ status: 'permission' }]),
      approvalKey,
    });
    const { snapshots, release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'stale',
    });
    expect(snapshots).toHaveLength(1);
    expect(getHomeWidgetDetails().approvalKey).toBe(approvalKey);
    release();
  });

  it('continues to the next ranked candidate when an earlier one does not match', async () => {
    const rpc = wireTrpc({
      sessions: [
        {
          id: 'c1',
          status: 'permission',
          statusUpdatedAt: '2026-01-01T00:00:00.000Z',
          cloudAgentSessionId: 'agent_c1',
        },
        {
          id: 'c2',
          status: 'permission',
          statusUpdatedAt: '2026-01-02T00:00:00.000Z',
          cloudAgentSessionId: 'agent_c2',
        },
      ],
    });
    rpc.getPendingInteractions.query.mockImplementation((input: { cloudAgentSessionId: string }) =>
      Promise.resolve({
        questions: [],
        permissions: [{ id: input.cloudAgentSessionId === 'agent_c1' ? 'perm-other' : 'perm-1' }],
      })
    );

    await expect(runWidgetApprove(keyFor('c2', 'perm-1'))).resolves.toEqual({ kind: 'approved' });

    expect(rpc.getPendingInteractions.query.mock.calls).toEqual([
      [{ cloudAgentSessionId: 'agent_c1' }],
      [{ cloudAgentSessionId: 'agent_c2' }],
    ]);
    expect(rpc.answerPermission.mutate).toHaveBeenCalledExactlyOnceWith(
      {
        sessionId: 'agent_c2',
        permissionId: 'perm-1',
        response: 'once',
      },
      { context: { skipBatch: true } }
    );
  });

  it('resolves a missing cloud session id before reading later candidates', async () => {
    const rpc = wireTrpc({
      sessions: [
        {
          id: 'c1',
          status: 'permission',
          statusUpdatedAt: '2026-01-01T00:00:00.000Z',
          cloudAgentSessionId: null,
        },
        {
          id: 'c2',
          status: 'permission',
          statusUpdatedAt: '2026-01-02T00:00:00.000Z',
          cloudAgentSessionId: 'agent_c2',
        },
      ],
      permissions: [{ id: 'perm-1' }],
    });

    await expect(runWidgetApprove(keyFor('c2', 'perm-1'))).resolves.toEqual({ kind: 'stale' });

    expect(rpc.cliSessionsV2.get.query).toHaveBeenCalledExactlyOnceWith({
      session_id: 'c1',
    });
    expect(rpc.getPendingInteractions.query).not.toHaveBeenCalled();
    expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
  });

  it('resolves a missing cloud session id and approves the displayed permission', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: null,
      permissions: [{ id: 'perm-1' }],
    });
    rpc.cliSessionsV2.get.query.mockResolvedValue({ cloud_agent_session_id: 'workspace_agent_1' });

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'approved',
    });
    expect(rpc.cliSessionsV2.get.query).toHaveBeenCalledExactlyOnceWith({
      session_id: 'waiting',
    });
    expect(rpc.getPendingInteractions.query).toHaveBeenCalledExactlyOnceWith({
      cloudAgentSessionId: 'workspace_agent_1',
    });
    expect(rpc.answerPermission.mutate).toHaveBeenCalledExactlyOnceWith(
      {
        sessionId: 'workspace_agent_1',
        permissionId: 'perm-1',
        response: 'once',
      },
      { context: { skipBatch: true } }
    );
  });

  it('reports stale when the cloud session id resolution lands after the fence trips', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: null,
      permissions: [{ id: 'perm-1' }],
    });
    rpc.cliSessionsV2.get.query.mockImplementation(() => {
      mocks.signOutActive = true;
      return Promise.resolve({ cloud_agent_session_id: 'workspace_agent_1' });
    });

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'stale',
    });
    expect(rpc.getPendingInteractions.query).not.toHaveBeenCalled();
    expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
  });

  it('does not inspect a later candidate once an earlier one matches', async () => {
    const rpc = wireTrpc({
      sessions: [
        {
          id: 'c1',
          status: 'permission',
          statusUpdatedAt: '2026-01-01T00:00:00.000Z',
          cloudAgentSessionId: 'agent_c1',
        },
        {
          id: 'c2',
          status: 'permission',
          statusUpdatedAt: '2026-01-02T00:00:00.000Z',
          cloudAgentSessionId: 'agent_c2',
        },
      ],
      permissions: [{ id: 'perm-1' }],
    });
    rpc.getPendingInteractions.query.mockImplementation(
      (input: { cloudAgentSessionId: string }) => {
        if (input.cloudAgentSessionId === 'agent_c2') {
          return Promise.reject(new Error('later candidate lookup failed'));
        }
        return Promise.resolve({ questions: [], permissions: [{ id: 'perm-1' }] });
      }
    );

    await expect(runWidgetApprove(keyFor('c1', 'perm-1'))).resolves.toEqual({ kind: 'approved' });
    expect(rpc.getPendingInteractions.query).toHaveBeenCalledExactlyOnceWith({
      cloudAgentSessionId: 'agent_c1',
    });
    expect(rpc.answerPermission.mutate).toHaveBeenCalledExactlyOnceWith(
      {
        sessionId: 'agent_c1',
        permissionId: 'perm-1',
        response: 'once',
      },
      { context: { skipBatch: true } }
    );
  });

  it('mutates and acks nothing when the fence trips during lazy candidate inspection', async () => {
    const rpc = wireTrpc({
      sessions: [
        {
          id: 'c1',
          status: 'permission',
          statusUpdatedAt: '2026-01-01T00:00:00.000Z',
          cloudAgentSessionId: 'agent_c1',
        },
        {
          id: 'c2',
          status: 'permission',
          statusUpdatedAt: '2026-01-02T00:00:00.000Z',
          cloudAgentSessionId: 'agent_c2',
        },
      ],
      permissions: [{ id: 'perm-1' }],
    });
    // oxlint-disable-next-line require-await -- the mock resolves immediately
    rpc.getPendingInteractions.query.mockImplementationOnce(async () => {
      mocks.authEpoch += 1;
      return { questions: [], permissions: [{ id: 'perm-1' }] };
    });
    const { snapshots, release } = collectSink();

    await expect(runWidgetApprove(keyFor('c1', 'perm-1'))).resolves.toEqual({
      kind: 'stale',
    });
    expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
    expect(isAttentionAcked('c1', { raiseId: 'permission' })).toBe(false);
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    expect(snapshots).toEqual([]);
    release();
  });

  it('holds the republish until the ack store hydrates, so an earlier answer is not counted as waiting', async () => {
    // The earlier launch answered this raise, and the tray still reports it
    // until the control plane's status sync. A republish that beats the
    // hydration read would count it as a second waiting session.
    const earlierRaise = '2026-09-18T21:00:00.000Z';
    seedSessionAttentionKvFake([
      {
        sessionId: 'ackedEarlier',
        raiseId: earlierRaise,
        status: 'permission',
        ackedAt: Date.now(),
        expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
      },
    ]);
    __resetSessionAttentionForTests();
    const releaseRead = gateSessionAttentionKvRead();
    void __hydrateSessionAttentionForTests();
    expect(getHydrationSnapshot()).toBe('loading');

    const rpc = wireTrpc({
      sessions: [
        // The press answers this older raise; `ackedEarlier` only waits in the
        // tray because its status sync has not landed.
        { id: 'waiting', status: 'permission', statusUpdatedAt: '2026-09-18T20:00:00.000Z' },
        { id: 'ackedEarlier', status: 'permission', statusUpdatedAt: earlierRaise },
      ],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    const { snapshots, release } = collectSink();

    const run = runWidgetApprove(keyFor('waiting', 'perm-1'));
    // Once the answer has landed the republish is waiting on the ack store, so
    // an unwaiting derive would publish before the store can hydrate.
    await vi.waitFor(() => {
      expect(isAttentionAcked('waiting', { raiseId: 'permission' })).toBe(true);
    });
    expect(rpc.activeSessions.list.query).toHaveBeenCalledTimes(1);
    expect(snapshots).toEqual([]);

    releaseRead();
    await expect(run).resolves.toEqual({ kind: 'approved' });
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ needsInput: 0 });
    release();
  });

  it('still republishes after the bounded deadline when the ack store never settles', async () => {
    // `loading` with no read in flight: only the settle deadline can release
    // the derive, and it must, instead of leaving the widget press unfinished.
    __resetSessionAttentionForTests();
    expect(getHydrationSnapshot()).toBe('loading');
    wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    const { snapshots, release } = collectSink();

    // Real clock on purpose: this case pins the production deadline itself.
    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'approved',
    });
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ needsInput: 0 });
    release();
  });

  it('answers the displayed request, not merely the oldest one', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }, { id: 'perm-2' }],
    });

    await expect(runWidgetApprove(keyFor('waiting', 'perm-2'))).resolves.toEqual({
      kind: 'approved',
    });
    expect(rpc.answerPermission.mutate).toHaveBeenCalledExactlyOnceWith(
      {
        sessionId: 'workspace_agent_1',
        permissionId: 'perm-2',
        response: 'once',
      },
      { context: { skipBatch: true } }
    );
  });

  it('reaches the request the server displayed past rows without a status time', async () => {
    // The server binds the key to the permission row with the earliest
    // `statusUpdatedAt`, rows without one last. Ranking these rows by their
    // older `createdAt` instead filled the bounded scan before the displayed
    // row and reported a live request as stale.
    const rpc = wireTrpc({
      sessions: [
        { id: 'untimed-1', status: 'permission', createdAt: '2025-01-01T00:00:00.000Z' },
        { id: 'untimed-2', status: 'permission', createdAt: '2025-01-02T00:00:00.000Z' },
        { id: 'untimed-3', status: 'permission', createdAt: '2025-01-03T00:00:00.000Z' },
        { id: 'newer', status: 'permission', statusUpdatedAt: '2026-01-03T00:00:00.000Z' },
        { id: 'front', status: 'permission', statusUpdatedAt: '2026-01-02T00:00:00.000Z' },
      ],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });

    await expect(runWidgetApprove(keyFor('front', 'perm-1'))).resolves.toEqual({
      kind: 'approved',
    });
    expect(rpc.cliSessionsV2.get.query).not.toHaveBeenCalled();
    // Only the ranked-front row is read before the match stops the scan.
    expect(rpc.getPendingInteractions.query).toHaveBeenCalledExactlyOnceWith({
      cloudAgentSessionId: 'workspace_agent_1',
    });
    expect(rpc.answerPermission.mutate).toHaveBeenCalledExactlyOnceWith(
      {
        sessionId: 'workspace_agent_1',
        permissionId: 'perm-1',
        response: 'once',
      },
      { context: { skipBatch: true } }
    );
  });

  it('answers nothing for a stale press after the request was replaced', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-2' }],
    });
    const { snapshots, release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({ kind: 'stale' });
    expect(rpc.cliSessionsV2.get.query).not.toHaveBeenCalled();
    expect(rpc.activeSessions.list.query).toHaveBeenCalledTimes(1);
    expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    // The stale press still republishes from the original tray rows.
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ needsInput: 1 });
    release();
  });

  it('reports stale instead of approved when the answer reports the request is no longer pending', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    rpc.getPendingInteractions.query
      .mockResolvedValueOnce({ questions: [], permissions: [{ id: 'perm-1' }] })
      .mockResolvedValueOnce({ questions: [], permissions: [{ id: 'perm-2' }] });
    rpc.answerPermission.mutate.mockResolvedValueOnce({ success: false });
    const { snapshots, release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'stale',
    });

    expect(rpc.answerPermission.mutate).toHaveBeenCalledTimes(1);
    expect(isAttentionAcked('waiting', { raiseId: 'permission' })).toBe(false);
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ needsInput: 1 });
    release();
  });

  it('reports failed when the refused answer still leaves the displayed request pending', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    rpc.answerPermission.mutate.mockResolvedValueOnce({ success: false });
    const { release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'failed',
    });

    expect(isAttentionAcked('waiting', { raiseId: 'permission' })).toBe(false);
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    release();
  });

  it('waits for the ask binding and redraws the waiting frame', async () => {
    _setAskBindingForTests({
      read: () =>
        Promise.resolve({ permissionId: 'perm-1', cloudAgentSessionId: 'workspace_agent_1' }),
    });
    wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission', connectionId: 'cloud-agent' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-2' }],
    });
    const { snapshots, release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'stale',
    });

    expect(snapshots).toHaveLength(2);
    expect(getWaitingAsk()?.boundPermissionId).toBe('perm-1');
    release();
  });

  it('leaves the raise notification alone when the approve never landed', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    rpc.answerPermission.mutate.mockRejectedValueOnce(new Error('network'));

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'failed',
    });
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
  });

  it('reports no-permission when the wait asks a free-form question', async () => {
    wireTrpc({
      sessions: [{ id: 'waiting', status: 'question' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [],
    });

    await expect(runWidgetApprove(null)).resolves.toEqual({ kind: 'no-permission' });
  });

  // The chip is offered on `needsApproval`, which counts `permission` rows, so
  // the press must answer one of them: an older `question` must not shadow the
  // permission and turn the press into an open-the-app, and an older `retry`
  // must not displace it either.
  it.each(['question', 'retry'] as const)(
    'approves the waiting permission when an older %s waits beside it',
    async status => {
      const rpc = wireTrpc({
        sessions: [
          { id: 'older', status, statusUpdatedAt: '2026-01-01T00:00:00.000Z' },
          { id: 'waiting', status: 'permission', statusUpdatedAt: '2026-01-02T00:00:00.000Z' },
        ],
        cloudAgentSessionId: 'workspace_agent_1',
        permissions: [{ id: 'perm-1' }],
      });

      await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
        kind: 'approved',
      });

      expect(rpc.cliSessionsV2.get.query).not.toHaveBeenCalled();
      expect(rpc.getPendingInteractions.query).toHaveBeenCalledExactlyOnceWith({
        cloudAgentSessionId: 'workspace_agent_1',
      });
      expect(rpc.answerPermission.mutate).toHaveBeenCalledWith(
        {
          sessionId: 'workspace_agent_1',
          permissionId: 'perm-1',
          response: 'once',
        },
        { context: { skipBatch: true } }
      );
    }
  );

  it('reports failed when the answer is rejected, and publishes nothing', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });
    rpc.answerPermission.mutate.mockRejectedValueOnce(new Error('network'));
    const { snapshots, release } = collectSink();

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'failed',
    });
    expect(snapshots).toEqual([]);
    release();
  });

  it('uses the organization-scoped procedures when an organization is selected', async () => {
    mocks.secure.set(ORGANIZATION_KEY, 'org-1');
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'approved',
    });

    expect(rpc.activeSessions.list.query).toHaveBeenCalledWith({
      organizationId: 'org-1',
      includeCloudAgentSessions: true,
    });
    // The personal read refuses an organization session, so the organization
    // twin must serve it; the personal one must never be called.
    expect(rpc.organizationGetPendingInteractions.query).toHaveBeenCalledWith({
      cloudAgentSessionId: 'workspace_agent_1',
      organizationId: 'org-1',
    });
    expect(rpc.getPendingInteractions.query).not.toHaveBeenCalled();
    expect(rpc.organizationAnswerPermission.mutate).toHaveBeenCalledWith(
      {
        sessionId: 'workspace_agent_1',
        permissionId: 'perm-1',
        response: 'once',
        organizationId: 'org-1',
      },
      { context: { skipBatch: true } }
    );
    expect(rpc.answerPermission.mutate).not.toHaveBeenCalled();
  });

  it('reads pending interactions through the personal procedure without an organization', async () => {
    const rpc = wireTrpc({
      sessions: [{ id: 'waiting', status: 'permission' }],
      cloudAgentSessionId: 'workspace_agent_1',
      permissions: [{ id: 'perm-1' }],
    });

    await expect(runWidgetApprove(keyFor('waiting', 'perm-1'))).resolves.toEqual({
      kind: 'approved',
    });

    expect(rpc.getPendingInteractions.query).toHaveBeenCalledWith({
      cloudAgentSessionId: 'workspace_agent_1',
    });
    expect(rpc.organizationGetPendingInteractions.query).not.toHaveBeenCalled();
  });
});
