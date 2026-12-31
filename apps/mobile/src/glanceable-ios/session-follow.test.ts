/* eslint-disable max-lines -- one follow-controller suite sharing the fake ActivityKit harness */
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { GLANCEABLE_STALE_MS } from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  SESSION_CARD_QUIET_AFTER_MS,
  sessionLiveActivityRelevance,
  type SessionLiveActivityRow,
} from '@kilocode/notifications/schemas';

import {
  _resetWidgetStoreClassCacheForTests,
  WIDGET_STORE_CLASS_MARKER,
} from '@/lib/auth/secure-store-gated';
import {
  _resetLiveActivitySwitchForTests,
  setLiveActivityEnabledValue,
  setNotificationPermissionGrantedValue,
} from '@/lib/glanceable/live-activity-switch';
import { SESSION_CARD_SCOPE_KEY } from '@/lib/glanceable/widget-store';
import { setProtectedDataAvailable } from '@/lib/protected-data';

import {
  _resetSessionCardScopeStoreForTests,
  _setSessionCardScopeStoreForTests,
  _settleSessionCardScopeWritesForTests,
  clearSessionCardScopes,
  forgetSessionCardScopes,
  pruneSessionCardScopes,
  readSessionCardScopes,
  rememberSessionCardScope,
} from './session-card-scope';
import {
  _resetSessionFollowForTests,
  discoverSessionCards,
  dismissFinishedSessionCard,
  dropFollowedSessions,
  endAllSessionCards,
  followedSessionCounts,
  followSession,
  getSessionFollowsRevision,
  isSessionFollowed,
  SESSION_FINISHED_DISMISS_MS,
  subscribeSessionFollows,
  syncFollowedSessionCards,
  unfollowSession,
} from './session-follow';
import {
  restoreFollowedSessionCards,
  type SessionRestoreScope,
  type SessionRestoreScopeReader,
} from './session-follow-restore';
import { sessionCardStaleAfterSeconds } from './session-card-facts';
import {
  _sessionCardPressKeysForTests,
  _sessionCardSummaryCountForTests,
  beginSessionCardPress,
  renderSessionCardPress,
  SESSION_CARD_STALE_AFTER_SECONDS,
  SESSION_CARD_SUMMARY_MAX_ENTRIES,
  SESSION_CARD_SUMMARY_TTL_MS,
  type SessionActivity,
  sessionCardPressKey,
} from './session-card-press';

type Props = Record<string, unknown>;
type FakeState = 'active' | 'stale' | 'ended' | 'dismissed';
type FakeActivity = {
  state: FakeState;
  props: Props;
  getId: () => string;
  getInfo: Mock<() => { id: string; state: FakeState }>;
  getProps: Mock<() => Props>;
  getPushToken: Mock<() => Promise<string | null>>;
  update: Mock<(next: Props) => Promise<void>>;
  end: Mock<(policy: unknown, next?: Props) => Promise<void>>;
};

const mocks = vi.hoisted(() => ({
  instances: [] as FakeActivity[],
  startError: null as Error | null,
  start: vi.fn(),
  getInstances: vi.fn(),
  systemAllowed: true,
  registerSessionActivityToken: vi.fn(),
  releaseSessionActivity: vi.fn<(id: string) => string | null>(() => null),
  retrySessionActivityTokens: vi.fn(),
  observedSessionActivityIds: vi.fn<() => string[]>(() => []),
  cleanupTokens: vi.fn(),
}));

function fakeActivity(id: string, props: Props): FakeActivity {
  const activity: FakeActivity = {
    state: 'active',
    props,
    getId: () => id,
    getInfo: vi.fn(() => ({ id, state: activity.state })),
    getProps: vi.fn(() => activity.props),
    getPushToken: vi.fn(async () => {
      await Promise.resolve();
      return `token-${id}`;
    }),
    update: vi.fn(async (next: Props) => {
      await Promise.resolve();
      activity.props = next;
    }),
    end: vi.fn(async (policy: unknown, next?: Props) => {
      await Promise.resolve();
      activity.state = policy === 'immediate' ? 'dismissed' : 'ended';
      if (next !== undefined) {
        activity.props = next;
      }
    }),
  };
  return activity;
}

vi.mock('expo-widgets', () => ({ after: (date: Date) => ({ after: date }) }));
vi.mock('./session-live-activity', () => ({
  getSessionLiveActivity: () => ({ start: mocks.start, getInstances: mocks.getInstances }),
}));
vi.mock('./system-switch', () => ({ liveActivitiesAllowedBySystem: () => mocks.systemAllowed }));
vi.mock('@/lib/glanceable/session-activity-tokens', () => ({
  registerSessionActivityToken: mocks.registerSessionActivityToken,
  releaseSessionActivity: mocks.releaseSessionActivity,
  retrySessionActivityTokens: mocks.retrySessionActivityTokens,
  observedSessionActivityIds: mocks.observedSessionActivityIds,
}));
vi.mock('@/lib/glanceable/sink-registry', () => ({
  getGlanceableDelivery: () => ({ cleanupTokens: mocks.cleanupTokens }),
}));

const NOW = Date.parse('2026-10-12T10:00:00.000Z');
const CTX = { userId: 'user-1', organizationId: 'org-1' };

/** The stored account a restore would read, as the reader it calls. */
function storedScope(scope: SessionRestoreScope): SessionRestoreScopeReader {
  return () => Promise.resolve(scope);
}

// The follow scope records, as the keychain would hold them. A suite that needs
// an unreadable store replaces `scopeReadsFail`.
const storedScopes = new Map<string, string>();
let scopeReadsFail = false;
const scopeStore = {
  getItemAsync: (key: string): Promise<string | null> => {
    if (scopeReadsFail) {
      return Promise.reject(new Error('keychain unavailable'));
    }
    return Promise.resolve(storedScopes.get(key) ?? null);
  },
  setItemAsync: (key: string, value: string): Promise<void> => {
    storedScopes.set(key, value);
    return Promise.resolve();
  },
};

function countingStore(): {
  reads: { count: number };
  writes: { count: number };
  store: typeof scopeStore;
} {
  const reads = { count: 0 };
  const writes = { count: 0 };
  return {
    reads,
    writes,
    store: {
      getItemAsync: (key: string) => {
        if (key === SESSION_CARD_SCOPE_KEY) {
          reads.count += 1;
        }
        return scopeStore.getItemAsync(key);
      },
      setItemAsync: (key: string, value: string) => {
        if (key === SESSION_CARD_SCOPE_KEY) {
          writes.count += 1;
        }
        return scopeStore.setItemAsync(key, value);
      },
    },
  };
}

const RUNNING = {
  id: 'session-1',
  title: 'Migrate the billing webhooks',
  status: 'busy',
  statusUpdatedAt: '2026-10-12T09:48:00.000Z',
};

function startFake(props: Props): FakeActivity {
  if (mocks.startError !== null) {
    throw mocks.startError;
  }
  const activity = fakeActivity(`activity-${mocks.instances.length}`, props);
  mocks.instances.push(activity);
  return activity;
}

function listFakes(includeEnded = false): FakeActivity[] {
  return mocks.instances.filter(
    activity =>
      activity.state === 'active' ||
      activity.state === 'stale' ||
      (includeEnded && activity.state === 'ended')
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetWidgetStoreClassCacheForTests();
  mocks.start.mockImplementation(startFake);
  mocks.getInstances.mockImplementation(listFakes);
  mocks.releaseSessionActivity.mockReturnValue(null);
  mocks.observedSessionActivityIds.mockReturnValue([]);
  mocks.instances = [];
  mocks.startError = null;
  mocks.systemAllowed = true;
  _resetSessionFollowForTests();
  _resetLiveActivitySwitchForTests();
  setNotificationPermissionGrantedValue(true);
  _resetSessionCardScopeStoreForTests();
  _setSessionCardScopeStoreForTests(scopeStore);
  storedScopes.clear();
  // A keychain that has been unlocked since boot answers the probe, which is
  // what lets an absent record read as absent instead of unreadable.
  storedScopes.set(WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value);
  scopeReadsFail = false;
});

describe('followSession', () => {
  it('starts one collapsed card for the session and registers its token', () => {
    const listener = vi.fn<() => void>();
    subscribeSessionFollows(listener);

    expect(followSession(RUNNING, CTX, NOW)).toBe('started');

    const content = mocks.start.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(content).toMatchObject({
      sessionId: 'session-1',
      title: 'Migrate the billing webhooks',
      statusKind: 'running',
      statusSince: '2026-10-12T09:48:00.000Z',
      scheduledAt: null,
      awaitingPermission: false,
      approvalKey: null,
      updatedAt: '2026-10-12T10:00:00.000Z',
    });
    expect(mocks.start).toHaveBeenCalledWith(
      content,
      'kiloapp:///cloud/sessions/session-1',
      GLANCEABLE_STALE_MS / 1000,
      sessionLiveActivityRelevance('running', RUNNING.statusUpdatedAt)
    );
    expect(mocks.registerSessionActivityToken).toHaveBeenCalledWith(
      'activity-0',
      mocks.instances[0],
      { sessionId: 'session-1', ...CTX }
    );
    expect(isSessionFollowed('session-1')).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('never starts a second card for a followed session', () => {
    followSession(RUNNING, CTX, NOW);

    expect(followSession(RUNNING, CTX, NOW)).toBe('followed');
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });

  it('stays unfollowed when iOS refuses the start', () => {
    mocks.startError = new Error('maximum number of activities');

    expect(followSession(RUNNING, CTX, NOW)).toBe('refused');
    expect(isSessionFollowed('session-1')).toBe(false);
    expect(mocks.registerSessionActivityToken).not.toHaveBeenCalled();
  });

  it('refuses without a start while a switch forbids Live Activities', () => {
    setLiveActivityEnabledValue(false);
    expect(followSession(RUNNING, CTX, NOW)).toBe('refused');
    setLiveActivityEnabledValue(true);
    setNotificationPermissionGrantedValue(false);
    expect(followSession(RUNNING, CTX, NOW)).toBe('refused');
    setNotificationPermissionGrantedValue(true);
    mocks.systemAllowed = false;
    expect(followSession(RUNNING, CTX, NOW)).toBe('refused');
    // A finished session is never followed.
    mocks.systemAllowed = true;
    expect(followSession({ ...RUNNING, status: 'idle' }, CTX, NOW)).toBe('refused');
    expect(followSession({ ...RUNNING, status: 'idle', failure: 'provider' }, CTX, NOW)).toBe(
      'refused'
    );

    expect(mocks.start).not.toHaveBeenCalled();
  });
});

describe('the follow scope record', () => {
  it('keeps a followed card across a fresh process', async () => {
    followSession(RUNNING, CTX, NOW);
    await _settleSessionCardScopeWritesForTests();
    // A fresh process: the native card and its record outlive the map.
    _resetSessionFollowForTests();

    await restoreFollowedSessionCards(storedScope({ kind: 'account', ctx: CTX }));

    expect(isSessionFollowed('session-1')).toBe(true);
    expect(mocks.registerSessionActivityToken).toHaveBeenCalledWith(
      'activity-0',
      mocks.instances[0],
      { sessionId: 'session-1', ...CTX }
    );
  });

  it('forgets the record together with every card a teardown ends', async () => {
    followSession(RUNNING, CTX, NOW);
    await _settleSessionCardScopeWritesForTests();
    const recorded = await readSessionCardScopes();
    expect(recorded?.get('session-1')).toMatchObject(CTX);

    endAllSessionCards();
    await _settleSessionCardScopeWritesForTests();

    const cleared = await readSessionCardScopes();
    expect(cleared?.size).toBe(0);
  });

  describe('while the device is locked', () => {
    afterEach(() => {
      setProtectedDataAvailable(true);
    });

    it('reads a refused record as unavailable', async () => {
      rememberSessionCardScope('session-1', CTX);
      await _settleSessionCardScopeWritesForTests();
      const read = vi.fn(scopeStore.getItemAsync);
      _setSessionCardScopeStoreForTests({
        getItemAsync: read,
        setItemAsync: scopeStore.setItemAsync,
      });

      setProtectedDataAvailable(false);
      scopeReadsFail = true;
      const records = await readSessionCardScopes();

      // Unavailable, never empty: an empty map would make every followed card
      // out of scope and end it. The record is written
      // AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY, so a locked device still tries the
      // read; the refusal is what makes it unreadable.
      expect(records).toBeNull();
      expect(read).toHaveBeenCalled();
    });

    it('records a follow while the device is locked', async () => {
      storedScopes.set(SESSION_CARD_SCOPE_KEY, JSON.stringify({ version: 1, cards: {} }));
      const write = vi.fn(scopeStore.setItemAsync);
      _setSessionCardScopeStoreForTests({
        getItemAsync: scopeStore.getItemAsync,
        setItemAsync: write,
      });

      setProtectedDataAvailable(false);
      rememberSessionCardScope('session-1', CTX);
      await _settleSessionCardScopeWritesForTests();

      // The record is readable with the screen locked once the device has been
      // unlocked after boot, so a follow records then.
      expect(storedScopes.get(SESSION_CARD_SCOPE_KEY)).toContain('"session-1"');
    });

    it('does not write a follow over a record it cannot read while locked', async () => {
      // A keychain the device has not unlocked since boot cannot answer the
      // probe either, so nothing it returns proves the record is empty.
      storedScopes.delete(WIDGET_STORE_CLASS_MARKER.key);
      const write = vi.fn(scopeStore.setItemAsync);
      _setSessionCardScopeStoreForTests({
        getItemAsync: scopeStore.getItemAsync,
        setItemAsync: write,
      });

      setProtectedDataAvailable(false);
      rememberSessionCardScope('session-1', CTX);
      await _settleSessionCardScopeWritesForTests();

      // The map this follow built would drop every other card's scope.
      expect(write).not.toHaveBeenCalled();
    });
  });
});

describe('unfollowSession', () => {
  it('ends the card at once and releases its token', async () => {
    followSession(RUNNING, CTX, NOW);
    const [card] = mocks.instances;

    unfollowSession('session-1');

    expect(card?.end).toHaveBeenCalledWith('immediate', undefined, expect.any(Date), undefined);
    expect(mocks.releaseSessionActivity).toHaveBeenCalledWith('activity-0');
    expect(mocks.cleanupTokens).toHaveBeenCalledWith('session', expect.any(Promise));
    await expect(mocks.cleanupTokens.mock.calls[0]?.[1]).resolves.toBe('token-activity-0');
    expect(isSessionFollowed('session-1')).toBe(false);
  });
});

describe('discoverSessionCards', () => {
  it('rebuilds the map from content props and ends a duplicate card', () => {
    const first = fakeActivity('native-1', { sessionId: 'session-1', statusKind: 'running' });
    const duplicate = fakeActivity('native-2', { sessionId: 'session-1', statusKind: 'running' });
    const other = fakeActivity('native-3', { sessionId: 'session-2', statusKind: 'needsInput' });
    mocks.instances = [first, duplicate, other];

    discoverSessionCards();

    expect(isSessionFollowed('session-1')).toBe(true);
    expect(isSessionFollowed('session-2')).toBe(true);
    expect(first.end).not.toHaveBeenCalled();
    expect(duplicate.end).toHaveBeenCalledWith('immediate', undefined, expect.any(Date), undefined);
  });

  it('registers a card again when the account is known and it is in scope', async () => {
    mocks.instances = [fakeActivity('native-1', { sessionId: 'session-1' })];
    rememberSessionCardScope('session-1', CTX);
    await _settleSessionCardScopeWritesForTests();

    await restoreFollowedSessionCards(storedScope({ kind: 'unreadable' }));
    expect(mocks.registerSessionActivityToken).not.toHaveBeenCalled();

    await restoreFollowedSessionCards(storedScope({ kind: 'account', ctx: CTX }));
    expect(mocks.registerSessionActivityToken).toHaveBeenCalledWith(
      'native-1',
      mocks.instances[0],
      { sessionId: 'session-1', ...CTX }
    );
    expect(mocks.retrySessionActivityTokens).toHaveBeenCalled();
  });

  it('ends a card recorded for another account in the same organization', async () => {
    const card = fakeActivity('native-1', { sessionId: 'session-1', statusKind: 'running' });
    mocks.instances = [card];
    rememberSessionCardScope('session-1', { userId: 'user-2', organizationId: 'org-1' });
    await _settleSessionCardScopeWritesForTests();

    await restoreFollowedSessionCards(storedScope({ kind: 'account', ctx: CTX }));

    expect(card.end).toHaveBeenCalledWith('immediate', undefined, expect.any(Date), undefined);
    expect(mocks.registerSessionActivityToken).not.toHaveBeenCalled();
    expect(isSessionFollowed('session-1')).toBe(false);
    await _settleSessionCardScopeWritesForTests();
    const pruned = await readSessionCardScopes();
    expect(pruned?.has('session-1')).toBe(false);
  });

  it('ends a card recorded for another organization', async () => {
    const card = fakeActivity('native-1', { sessionId: 'session-1', statusKind: 'running' });
    mocks.instances = [card];
    rememberSessionCardScope('session-1', { userId: 'user-1', organizationId: 'org-2' });
    await _settleSessionCardScopeWritesForTests();

    await restoreFollowedSessionCards(storedScope({ kind: 'account', ctx: CTX }));

    expect(card.end).toHaveBeenCalledWith('immediate', undefined, expect.any(Date), undefined);
    expect(mocks.registerSessionActivityToken).not.toHaveBeenCalled();
  });

  it('ends a card no record names, and leaves every card alone when the records cannot be read', async () => {
    const unrecorded = fakeActivity('native-1', { sessionId: 'session-1' });
    mocks.instances = [unrecorded];

    await restoreFollowedSessionCards(storedScope({ kind: 'account', ctx: CTX }));
    expect(unrecorded.end).toHaveBeenCalledWith(
      'immediate',
      undefined,
      expect.any(Date),
      undefined
    );
    expect(mocks.registerSessionActivityToken).not.toHaveBeenCalled();
    // The ended card must leave the followed set, or the session screen keeps
    // offering Unfollow for a card that is gone.
    expect(isSessionFollowed('session-1')).toBe(false);

    // A locked keychain is not a scope: nothing is ended, nothing is registered.
    const card = fakeActivity('native-2', { sessionId: 'session-2' });
    mocks.instances = [card];
    rememberSessionCardScope('session-2', CTX);
    await _settleSessionCardScopeWritesForTests();
    scopeReadsFail = true;

    await restoreFollowedSessionCards(storedScope({ kind: 'account', ctx: CTX }));

    expect(card.end).not.toHaveBeenCalled();
    expect(mocks.registerSessionActivityToken).not.toHaveBeenCalled();
  });

  it('keeps the scope records when ActivityKit cannot be read', async () => {
    rememberSessionCardScope('session-1', CTX);
    await _settleSessionCardScopeWritesForTests();
    mocks.getInstances.mockImplementation(() => {
      throw new Error('ActivityKit unavailable');
    });

    await restoreFollowedSessionCards(storedScope({ kind: 'account', ctx: CTX }));
    await _settleSessionCardScopeWritesForTests();

    // A read that proved nothing must not cost the card its record.
    const records = await readSessionCardScopes();
    expect(records?.get('session-1')).toMatchObject(CTX);
  });

  it('keeps the records when its own discovery failed but a later one read ActivityKit', async () => {
    rememberSessionCardScope('session-1', CTX);
    await _settleSessionCardScopeWritesForTests();
    const gate = Promise.withResolvers<undefined>();
    let firstRead = true;
    _setSessionCardScopeStoreForTests({
      getItemAsync: async (key: string) => {
        if (firstRead) {
          firstRead = false;
          await gate.promise;
        }
        return storedScopes.get(key) ?? null;
      },
      setItemAsync: scopeStore.setItemAsync,
    });
    mocks.getInstances.mockImplementationOnce(() => {
      throw new Error('ActivityKit unavailable');
    });

    const restoring = restoreFollowedSessionCards(storedScope({ kind: 'account', ctx: CTX }));
    // A second discovery, as a foreground restore would run, reads ActivityKit
    // successfully while the first restore still waits on its own record read.
    mocks.instances = [fakeActivity('native-9', { sessionId: 'session-9' })];
    discoverSessionCards();
    gate.resolve(undefined);
    await restoring;
    await _settleSessionCardScopeWritesForTests();

    const kept = await readSessionCardScopes();
    expect(kept?.get('session-1')).toMatchObject(CTX);
  });
});

describe('restore cleanup batching', () => {
  const OUT_OF_SCOPE_USER = 'user-2';

  function seededOutOfScopeCards(count: number): FakeActivity[] {
    const cards: FakeActivity[] = [];
    const records: Record<string, object> = {};
    for (let index = 0; index < count; index += 1) {
      const sessionId = `session-${index}`;
      cards.push(fakeActivity(`native-${index}`, { sessionId, statusKind: 'running' }));
      records[sessionId] = {
        userId: OUT_OF_SCOPE_USER,
        organizationId: CTX.organizationId,
        revision: 1,
      };
    }
    mocks.instances = cards;
    storedScopes.set(SESSION_CARD_SCOPE_KEY, JSON.stringify({ version: 1, cards: records }));
    return cards;
  }

  it('ends many out-of-scope cards with one scope store read-modify-write', async () => {
    const cards = seededOutOfScopeCards(6);
    discoverSessionCards();
    const listener = vi.fn<() => void>();
    subscribeSessionFollows(listener);
    const { reads, writes, store } = countingStore();
    _setSessionCardScopeStoreForTests(store);

    await restoreFollowedSessionCards(storedScope({ kind: 'account', ctx: CTX }));
    await _settleSessionCardScopeWritesForTests();

    for (const card of cards) {
      expect(card.end).toHaveBeenCalledWith('immediate', undefined, expect.any(Date), undefined);
    }
    for (let index = 0; index < cards.length; index += 1) {
      expect(isSessionFollowed(`session-${index}`)).toBe(false);
    }
    expect(mocks.cleanupTokens).toHaveBeenCalledTimes(1);
    const cleanup = mocks.cleanupTokens.mock.calls[0]?.[1] as Promise<string | null>[];
    expect(cleanup).toHaveLength(cards.length);
    expect(listener).toHaveBeenCalledTimes(1);
    // The initial snapshot read plus one prune read-modify-write, not N+1.
    expect(reads.count).toBe(2);
    expect(writes.count).toBe(1);
    const remaining = await readSessionCardScopes();
    expect(remaining?.size).toBe(0);
  });

  it('cleans up ended card tokens even when dropping the follows throws', async () => {
    const cards = seededOutOfScopeCards(2);
    discoverSessionCards();
    subscribeSessionFollows(() => {
      throw new Error('listener failed');
    });

    await expect(
      restoreFollowedSessionCards(storedScope({ kind: 'account', ctx: CTX }))
    ).rejects.toThrow('listener failed');

    expect(mocks.cleanupTokens).toHaveBeenCalledTimes(1);
    const cleanup = mocks.cleanupTokens.mock.calls[0]?.[1] as Promise<string | null>[];
    expect(cleanup).toHaveLength(cards.length);
    await expect(Promise.all(cleanup)).resolves.toEqual(['token-native-0', 'token-native-1']);
  });

  it('batches out-of-scope record cleanup when ActivityKit is unreadable', async () => {
    const cards = seededOutOfScopeCards(6);
    // Known live cards from an earlier read, plus a record for a session this
    // process never discovered.
    discoverSessionCards();
    const records = JSON.parse(storedScopes.get(SESSION_CARD_SCOPE_KEY) ?? '{}') as {
      cards: Record<string, object>;
    };
    records.cards['session-undiscovered'] = {
      userId: CTX.userId,
      organizationId: CTX.organizationId,
      revision: 2,
    };
    storedScopes.set(SESSION_CARD_SCOPE_KEY, JSON.stringify({ version: 1, cards: records.cards }));
    mocks.getInstances.mockImplementation(() => {
      throw new Error('ActivityKit unavailable');
    });
    const { reads, writes, store } = countingStore();
    _setSessionCardScopeStoreForTests(store);

    await restoreFollowedSessionCards(storedScope({ kind: 'account', ctx: CTX }));
    await _settleSessionCardScopeWritesForTests();

    for (const card of cards) {
      expect(card.end).toHaveBeenCalledWith('immediate', undefined, expect.any(Date), undefined);
    }
    // The initial snapshot read plus one forget read-modify-write, not N+1.
    expect(reads.count).toBe(2);
    expect(writes.count).toBe(1);
    const stored = await readSessionCardScopes();
    expect(stored?.has('session-undiscovered')).toBe(true);
    expect(stored?.has('session-0')).toBe(false);
  });

  it('skips a prune pass when the snapshot has nothing to drop', async () => {
    rememberSessionCardScope('session-1', CTX);
    await _settleSessionCardScopeWritesForTests();
    const { reads, writes, store } = countingStore();
    _setSessionCardScopeStoreForTests(store);
    const snapshot = new Map([['session-1', { ...CTX, revision: 1 }]]);

    pruneSessionCardScopes(['session-1'], snapshot);
    await _settleSessionCardScopeWritesForTests();

    expect(reads.count).toBe(0);
    expect(writes.count).toBe(0);
  });
});

describe('coalesced scope writes', () => {
  it('applies a burst of queued mutations with one read and one write in FIFO order', async () => {
    const { reads, writes, store } = countingStore();
    _setSessionCardScopeStoreForTests(store);

    rememberSessionCardScope('session-1', CTX);
    rememberSessionCardScope('session-2', { userId: CTX.userId, organizationId: null });
    rememberSessionCardScope('session-3', { userId: 'user-2', organizationId: 'org-2' });
    forgetSessionCardScopes(['session-1', 'session-missing']);

    await _settleSessionCardScopeWritesForTests();

    expect(reads.count).toBe(1);
    expect(writes.count).toBe(1);
    const stored = await readSessionCardScopes();
    expect(stored?.size).toBe(2);
    expect(stored?.has('session-1')).toBe(false);
    expect(stored?.has('session-2')).toBe(true);
    expect(stored?.has('session-3')).toBe(true);
    expect(stored?.get('session-2')).toMatchObject({ userId: CTX.userId, organizationId: null });
  });

  it('issues a newer revision when a prune and a re-follow share one batch', async () => {
    storedScopes.set(
      SESSION_CARD_SCOPE_KEY,
      JSON.stringify({
        version: 1,
        cards: {
          'session-1': { userId: CTX.userId, organizationId: CTX.organizationId, revision: 7 },
        },
      })
    );
    const snapshot = new Map([['session-1', { ...CTX, revision: 7 }]]);
    const { reads, writes, store } = countingStore();
    _setSessionCardScopeStoreForTests(store);

    pruneSessionCardScopes([], snapshot);
    rememberSessionCardScope('session-1', CTX);
    await _settleSessionCardScopeWritesForTests();

    expect(reads.count).toBe(1);
    expect(writes.count).toBe(1);
    const stored = await readSessionCardScopes();
    expect(stored?.get('session-1')).toMatchObject({ ...CTX, revision: 8 });
  });

  it('skips the write when a coalesced batch changes nothing', async () => {
    const { reads, writes, store } = countingStore();
    _setSessionCardScopeStoreForTests(store);

    forgetSessionCardScopes(['session-missing']);
    clearSessionCardScopes();
    await _settleSessionCardScopeWritesForTests();

    expect(reads.count).toBe(1);
    expect(writes.count).toBe(0);
  });

  it('queues no read for an empty forget or a prune with nothing to drop', async () => {
    const { reads, writes, store } = countingStore();
    _setSessionCardScopeStoreForTests(store);

    forgetSessionCardScopes([]);
    pruneSessionCardScopes(['session-1'], new Map([['session-1', { ...CTX, revision: 1 }]]));
    await _settleSessionCardScopeWritesForTests();

    expect(reads.count).toBe(0);
    expect(writes.count).toBe(0);
  });

  it('drops a coalesced batch once when the store cannot be read', async () => {
    storedScopes.delete(WIDGET_STORE_CLASS_MARKER.key);
    const { reads, writes, store } = countingStore();
    _setSessionCardScopeStoreForTests(store);

    rememberSessionCardScope('session-1', CTX);
    rememberSessionCardScope('session-2', CTX);
    await _settleSessionCardScopeWritesForTests();

    expect(reads.count).toBe(1);
    expect(writes.count).toBe(0);
    expect(storedScopes.has(SESSION_CARD_SCOPE_KEY)).toBe(false);
  });

  it('drains mutations queued while a write is in flight', async () => {
    const writing = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let pendingWrites = 0;
    const reads = { count: 0 };
    const writes = { count: 0 };
    _setSessionCardScopeStoreForTests({
      getItemAsync: (key: string) => {
        if (key === SESSION_CARD_SCOPE_KEY) {
          reads.count += 1;
        }
        return scopeStore.getItemAsync(key);
      },
      setItemAsync: async (key: string, value: string) => {
        if (key === SESSION_CARD_SCOPE_KEY) {
          writes.count += 1;
          pendingWrites += 1;
          if (pendingWrites === 1) {
            writing.resolve(undefined);
            await release.promise;
          }
        }
        return scopeStore.setItemAsync(key, value);
      },
    });

    rememberSessionCardScope('session-1', CTX);
    await writing.promise;
    rememberSessionCardScope('session-2', CTX);
    release.resolve(undefined);
    await _settleSessionCardScopeWritesForTests();

    expect(reads.count).toBe(2);
    expect(writes.count).toBe(2);
    const stored = await readSessionCardScopes();
    expect(stored?.has('session-1')).toBe(true);
    expect(stored?.has('session-2')).toBe(true);
  });

  it('waits for a pending write before returning the persisted records', async () => {
    const writing = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    _setSessionCardScopeStoreForTests({
      getItemAsync: scopeStore.getItemAsync,
      setItemAsync: async (key: string, value: string) => {
        writing.resolve(undefined);
        await release.promise;
        return scopeStore.setItemAsync(key, value);
      },
    });

    rememberSessionCardScope('session-1', CTX);
    await writing.promise;
    const reading = readSessionCardScopes();
    await new Promise<void>(resolve => {
      setTimeout(() => {
        resolve(undefined);
      }, 0);
    });
    release.resolve(undefined);

    const stored = await reading;
    expect(stored?.has('session-1')).toBe(true);
  });
});

describe('syncFollowedSessionCards', () => {
  it('updates a card only when what it draws changes', () => {
    followSession(RUNNING, CTX, NOW);
    const [card] = mocks.instances;

    syncFollowedSessionCards([RUNNING], NOW + 60_000);
    expect(card?.update).not.toHaveBeenCalled();

    const waiting = {
      ...RUNNING,
      status: 'permission',
      statusUpdatedAt: '2026-10-12T10:01:00.000Z',
    };
    syncFollowedSessionCards([waiting], NOW + 60_000);
    expect(card?.update).toHaveBeenCalledWith(
      expect.objectContaining({ statusKind: 'needsInput', statusSince: waiting.statusUpdatedAt }),
      GLANCEABLE_STALE_MS / 1000,
      sessionLiveActivityRelevance('needsInput', waiting.statusUpdatedAt)
    );
  });

  it('redraws when a shared content-state field changes', () => {
    followSession(RUNNING, CTX, NOW);
    const [card] = mocks.instances;
    if (card === undefined) {
      throw new Error('expected a card');
    }
    card.props = { ...card.props, sessionId: 'session-stale' };

    syncFollowedSessionCards([RUNNING], NOW + 60_000);

    expect(card.update).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-1' }),
      expect.anything(),
      expect.anything()
    );
  });

  it('ends a finished session with the Finished content for 15 minutes', () => {
    followSession(RUNNING, CTX, NOW);
    const [card] = mocks.instances;
    const finished = { ...RUNNING, status: 'idle', statusUpdatedAt: '2026-10-12T10:05:00.000Z' };

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);

    syncFollowedSessionCards([finished], NOW);

    expect(card?.end).toHaveBeenCalledWith(
      { after: new Date(now + SESSION_FINISHED_DISMISS_MS) },
      expect.objectContaining({ statusKind: 'idle', statusSince: finished.statusUpdatedAt }),
      expect.any(Date),
      sessionLiveActivityRelevance('idle', finished.statusUpdatedAt)
    );
    vi.restoreAllMocks();
    expect(mocks.cleanupTokens).toHaveBeenCalledWith('session', expect.any(Promise));
    expect(isSessionFollowed('session-1')).toBe(false);
  });

  it('batches finished session token cleanup into one pass', async () => {
    const rows = [];
    for (let index = 0; index < 3; index += 1) {
      rows.push({
        ...RUNNING,
        id: `session-${index}`,
        statusUpdatedAt: '2026-10-12T09:48:00.000Z',
      });
    }
    for (const row of rows) {
      followSession(row, CTX, NOW);
    }
    const finishedRows = rows.map(row => ({
      ...row,
      status: 'idle' as const,
      statusUpdatedAt: '2026-10-12T10:05:00.000Z',
    }));

    syncFollowedSessionCards(finishedRows, NOW);

    expect(mocks.cleanupTokens).toHaveBeenCalledTimes(1);
    const cleanup = mocks.cleanupTokens.mock.calls[0]?.[1] as Promise<string | null>[];
    expect(cleanup).toHaveLength(3);
    await expect(Promise.all(cleanup)).resolves.toEqual([
      'token-activity-0',
      'token-activity-1',
      'token-activity-2',
    ]);
    for (const row of rows) {
      expect(isSessionFollowed(row.id)).toBe(false);
    }
  });

  it('ends remaining finished sessions and cleans up tokens when one card end throws', async () => {
    const rows = [
      { ...RUNNING, id: 'session-0' },
      { ...RUNNING, id: 'session-1' },
    ];
    for (const row of rows) {
      followSession(row, CTX, NOW);
    }
    const [first, second] = mocks.instances;
    first?.end.mockImplementationOnce(() => {
      throw new Error('end failed');
    });
    const finishedRows = rows.map(row => ({
      ...row,
      status: 'idle' as const,
      statusUpdatedAt: '2026-10-12T10:05:00.000Z',
    }));

    expect(() => {
      syncFollowedSessionCards(finishedRows, NOW);
    }).toThrow('end failed');

    expect(second?.end).toHaveBeenCalled();
    for (const row of rows) {
      expect(isSessionFollowed(row.id)).toBe(false);
    }
    expect(mocks.cleanupTokens).toHaveBeenCalledTimes(1);
    const cleanup = mocks.cleanupTokens.mock.calls[0]?.[1] as Promise<string | null>[];
    expect(cleanup).toHaveLength(2);
    await expect(Promise.all(cleanup)).resolves.toEqual(['token-activity-0', 'token-activity-1']);
  });

  it('does not call cleanupTokens when a sync retires no cards', () => {
    followSession(RUNNING, CTX, NOW);

    syncFollowedSessionCards([RUNNING], NOW + 60_000);

    expect(mocks.cleanupTokens).not.toHaveBeenCalled();
  });

  it('ends a failed session with its stop reason for 15 minutes', () => {
    followSession(RUNNING, CTX, NOW);
    const [card] = mocks.instances;
    const failed = {
      ...RUNNING,
      status: 'idle',
      statusUpdatedAt: '2026-10-12T10:05:00.000Z',
      failure: 'provider' as const,
      changes: { files: 3, added: 12, removed: 4 },
    };

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);

    syncFollowedSessionCards([failed], NOW);

    // The fixture's finish path ends the card with the stop reason, not with
    // a plain Finished card and a later update that finds no card.
    expect(card?.end).toHaveBeenCalledWith(
      { after: new Date(now + SESSION_FINISHED_DISMISS_MS) },
      expect.objectContaining({
        statusKind: 'failed',
        failure: { kind: 'provider' },
        changes: { files: 3, added: 12, removed: 4 },
      }),
      expect.any(Date),
      sessionLiveActivityRelevance('failed', failed.statusUpdatedAt)
    );
    vi.restoreAllMocks();
    expect(card?.update).not.toHaveBeenCalled();
    expect(isSessionFollowed('session-1')).toBe(false);
  });

  it('leaves a card whose session the tray no longer lists to the server', () => {
    followSession(RUNNING, CTX, NOW);
    const [card] = mocks.instances;

    syncFollowedSessionCards([], NOW);

    expect(card?.update).not.toHaveBeenCalled();
    expect(card?.end).not.toHaveBeenCalled();
  });
});

/** A tray row that counts reads of its id, so a sync's scan cost is observable. */
function countedRow(row: SessionLiveActivityRow, onId: () => void): SessionLiveActivityRow {
  const copy = { ...row };
  Object.defineProperty(copy, 'id', {
    enumerable: true,
    get() {
      onId();
      return row.id;
    },
  });
  return copy;
}

describe('indexed tray sync and shared card summaries', () => {
  it('indexes tray rows once and shares one native read with followedSessionCounts', () => {
    const sessions = ['s1', 's2', 's3', 's4'];
    const cards = sessions.map((id, index) => {
      const permission = index === 1;
      return fakeActivity(`native-${index}`, {
        sessionId: id,
        statusKind: permission ? 'needsInput' : 'running',
        statusSince: RUNNING.statusUpdatedAt,
        ...(permission ? { awaitingPermission: true, approvalKey: 'a' } : {}),
      });
    });
    mocks.instances = cards;
    discoverSessionCards();
    for (const card of cards) {
      card.getInfo.mockClear();
      card.getProps.mockClear();
    }
    let idAccesses = 0;
    const rows = [
      ...sessions.map((id, index) =>
        countedRow(
          {
            ...RUNNING,
            id,
            status: index === 1 ? 'permission' : 'busy',
          },
          () => {
            idAccesses += 1;
          }
        )
      ),
      ...Array.from({ length: 20 }, (_, index) =>
        countedRow({ ...RUNNING, id: `other-${index}` }, () => {
          idAccesses += 1;
        })
      ),
    ];

    syncFollowedSessionCards(rows, NOW + 60_000);
    const counts = followedSessionCounts();

    // Every row id is read once while indexing, then once more when the matched
    // card rebuilds its content; nothing scans the rows per followed card.
    expect(idAccesses).toBe(rows.length + sessions.length);
    for (const card of cards) {
      expect(card.getInfo).toHaveBeenCalledTimes(1);
      expect(card.getProps).toHaveBeenCalledTimes(1);
    }
    expect(counts).toEqual({
      running: 3,
      needsInput: 1,
      needsApproval: 1,
      idle: 0,
      scheduled: 0,
    });
  });

  it('keeps the first tray row for a duplicated session id', () => {
    followSession(RUNNING, CTX, NOW);
    const [card] = mocks.instances;
    if (card === undefined) {
      throw new Error('expected a card');
    }
    const rows = [
      { ...RUNNING, status: 'permission', statusUpdatedAt: '2026-10-12T10:02:00.000Z' },
      { ...RUNNING, status: 'idle', statusUpdatedAt: '2026-10-12T10:03:00.000Z' },
    ];

    syncFollowedSessionCards(rows, NOW + 60_000);

    expect(card.end).not.toHaveBeenCalled();
    expect(isSessionFollowed('session-1')).toBe(true);
    expect(card.update).toHaveBeenCalledWith(
      expect.objectContaining({ statusKind: 'needsInput' }),
      expect.anything(),
      expect.anything()
    );
  });

  it('re-reads a card only when its cached summary is stale', () => {
    const card = fakeActivity('native-1', { sessionId: 's1', statusKind: 'running' });
    mocks.instances = [card];
    discoverSessionCards();
    card.getInfo.mockClear();
    card.getProps.mockClear();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      expect(followedSessionCounts().running).toBe(1);
      expect(card.getInfo).toHaveBeenCalledTimes(1);
      expect(card.getProps).toHaveBeenCalledTimes(1);

      card.props = { ...card.props, statusKind: 'idle' };
      now.mockReturnValue(1_000_000 + SESSION_CARD_SUMMARY_TTL_MS - 1);
      expect(followedSessionCounts().running).toBe(1);
      expect(card.getInfo).toHaveBeenCalledTimes(1);

      now.mockReturnValue(1_000_000 + SESSION_CARD_SUMMARY_TTL_MS);
      expect(followedSessionCounts()).toMatchObject({ running: 0, idle: 1 });
      expect(card.getInfo).toHaveBeenCalledTimes(2);
      expect(card.getProps).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('bounds the summary cache by evicting the oldest entries', () => {
    const activities = Array.from({ length: SESSION_CARD_SUMMARY_MAX_ENTRIES + 2 }, (_, index) =>
      fakeActivity(`native-${index}`, { sessionId: `s-${index}`, statusKind: 'running' })
    );
    mocks.instances = activities;

    discoverSessionCards();

    expect(_sessionCardSummaryCountForTests()).toBe(SESSION_CARD_SUMMARY_MAX_ENTRIES);
  });

  it('invalidates summaries when cards leave the followed set or end', () => {
    const card = { sessionId: 's1', statusKind: 'running' };
    mocks.instances = [fakeActivity('native-1', card)];
    discoverSessionCards();
    expect(_sessionCardSummaryCountForTests()).toBe(1);
    unfollowSession('s1');
    expect(_sessionCardSummaryCountForTests()).toBe(0);

    mocks.instances = [fakeActivity('native-2', card)];
    discoverSessionCards();
    expect(_sessionCardSummaryCountForTests()).toBe(1);
    dropFollowedSessions(['s1']);
    expect(_sessionCardSummaryCountForTests()).toBe(0);

    mocks.instances = [fakeActivity('native-3', card)];
    discoverSessionCards();
    expect(_sessionCardSummaryCountForTests()).toBe(1);
    mocks.instances = [];
    discoverSessionCards();
    expect(_sessionCardSummaryCountForTests()).toBe(0);

    mocks.instances = [fakeActivity('native-4', card)];
    discoverSessionCards();
    expect(_sessionCardSummaryCountForTests()).toBe(1);
    endAllSessionCards();
    expect(_sessionCardSummaryCountForTests()).toBe(0);

    mocks.instances = [fakeActivity('native-5', { sessionId: 's1', statusKind: 'failed' })];
    discoverSessionCards();
    expect(_sessionCardSummaryCountForTests()).toBe(1);
    dismissFinishedSessionCard('s1');
    expect(_sessionCardSummaryCountForTests()).toBe(0);
  });

  it('reflects a locally rendered press in counts without another native read', async () => {
    const card = fakeActivity('native-1', {
      sessionId: 's1',
      statusKind: 'needsInput',
      awaitingPermission: true,
      approvalKey: 'a',
    });
    mocks.instances = [card];
    discoverSessionCards();
    card.getInfo.mockClear();
    card.getProps.mockClear();
    const key = sessionCardPressKey('s1', 'a');

    await renderSessionCardPress(card as unknown as SessionActivity, key, true);

    expect(followedSessionCounts()).toEqual({
      running: 0,
      needsInput: 1,
      needsApproval: 0,
      idle: 0,
      scheduled: 0,
    });
    expect(card.getInfo).toHaveBeenCalledTimes(1);
    expect(card.getProps).toHaveBeenCalledTimes(1);
  });

  it('shares summaries across fresh native wrapper instances for the same card id', async () => {
    const card = fakeActivity('native-1', {
      sessionId: 's1',
      statusKind: 'needsInput',
      awaitingPermission: true,
      approvalKey: 'a',
    });
    mocks.instances = [card];
    discoverSessionCards();
    const wrapper: FakeActivity = {
      ...card,
      getInfo: vi.fn(() => card.getInfo()),
      getProps: vi.fn(() => card.getProps()),
      update: vi.fn((next: Props) => card.update(next)),
    };
    const key = sessionCardPressKey('s1', 'a');

    await renderSessionCardPress(wrapper as unknown as SessionActivity, key, true);

    card.getInfo.mockClear();
    card.getProps.mockClear();
    expect(followedSessionCounts()).toMatchObject({ needsInput: 1, needsApproval: 0 });
    expect(card.getInfo).not.toHaveBeenCalled();
    expect(card.getProps).not.toHaveBeenCalled();

    unfollowSession('s1');
    expect(_sessionCardSummaryCountForTests()).toBe(0);
  });

  it('keeps the old summary when a press update is rejected', async () => {
    const card = fakeActivity('native-1', {
      sessionId: 's1',
      statusKind: 'needsInput',
      awaitingPermission: true,
      approvalKey: 'a',
    });
    mocks.instances = [card];
    discoverSessionCards();
    card.update.mockRejectedValueOnce(new Error('card ended'));
    const key = sessionCardPressKey('s1', 'a');

    await renderSessionCardPress(card as unknown as SessionActivity, key, true);

    expect(followedSessionCounts()).toMatchObject({ needsInput: 1, needsApproval: 1 });
  });

  it('keeps the old summary when a tray update is rejected', async () => {
    const card = fakeActivity('native-1', {
      sessionId: 's1',
      statusKind: 'running',
      statusSince: RUNNING.statusUpdatedAt,
    });
    mocks.instances = [card];
    discoverSessionCards();
    card.update.mockRejectedValueOnce(new Error('card ended'));

    syncFollowedSessionCards(
      [{ ...RUNNING, status: 'idle', statusUpdatedAt: '2026-10-12T10:03:00.000Z' }],
      NOW + 60_000
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(followedSessionCounts()).toMatchObject({ running: 1, idle: 0 });
  });
});

describe('endAllSessionCards', () => {
  it('ends every session card, including an ended one still on screen', () => {
    followSession(RUNNING, CTX, NOW);
    const finished = fakeActivity('native-9', { sessionId: 'session-9', statusKind: 'idle' });
    finished.state = 'ended';
    mocks.instances.push(finished);

    endAllSessionCards();

    for (const card of mocks.instances) {
      expect(card.end).toHaveBeenCalledWith('immediate');
    }
    expect(isSessionFollowed('session-1')).toBe(false);
    // The caller retires the whole token scope; no per-card delete runs here.
    expect(mocks.cleanupTokens).not.toHaveBeenCalled();
  });
});

describe('dismissFinishedSessionCard', () => {
  it('dismisses a finished card at once and keeps a live one', () => {
    const live = fakeActivity('native-1', { sessionId: 'session-1', statusKind: 'running' });
    const finished = fakeActivity('native-2', { sessionId: 'session-2', statusKind: 'idle' });
    finished.state = 'ended';
    mocks.instances = [live, finished];

    dismissFinishedSessionCard('session-1');
    dismissFinishedSessionCard('session-2');

    expect(live.end).not.toHaveBeenCalled();
    expect(finished.end).toHaveBeenCalledWith('immediate', undefined, expect.any(Date), undefined);
  });

  it('dismisses an active failed card at once when its session opens', () => {
    const failed = fakeActivity('native-5', { sessionId: 'session-5', statusKind: 'failed' });
    mocks.instances = [failed];
    discoverSessionCards();

    dismissFinishedSessionCard('session-5');

    expect(failed.end).toHaveBeenCalledWith('immediate', undefined, expect.any(Date), undefined);
    expect(isSessionFollowed('session-5')).toBe(false);
  });

  it('batches finished card token cleanup into one pass', async () => {
    const finishedA = fakeActivity('native-1', { sessionId: 'session-2', statusKind: 'idle' });
    const finishedB = fakeActivity('native-2', { sessionId: 'session-2', statusKind: 'failed' });
    finishedA.state = 'ended';
    finishedB.state = 'ended';
    mocks.instances = [finishedA, finishedB];

    dismissFinishedSessionCard('session-2');

    expect(finishedA.end).toHaveBeenCalledWith('immediate', undefined, expect.any(Date), undefined);
    expect(finishedB.end).toHaveBeenCalledWith('immediate', undefined, expect.any(Date), undefined);
    expect(mocks.cleanupTokens).toHaveBeenCalledTimes(1);
    const cleanup = mocks.cleanupTokens.mock.calls[0]?.[1] as Promise<string | null>[];
    expect(cleanup).toHaveLength(2);
    await expect(Promise.all(cleanup)).resolves.toEqual(['token-native-1', 'token-native-2']);
  });

  it('drops the press state of the dismissed card', async () => {
    const card = fakeActivity('native-3', {
      sessionId: 'session-3',
      statusKind: 'needsInput',
      awaitingPermission: true,
      approvalKey: 'approval-3',
    });
    mocks.instances = [card];
    discoverSessionCards();
    const key = sessionCardPressKey('session-3', 'approval-3');
    beginSessionCardPress(key)?.fail({ kind: 'approve-failed', notice: 'Approve failed' });
    await renderSessionCardPress(card as unknown as SessionActivity, key);
    expect(_sessionCardPressKeysForTests()).toEqual([key]);
    card.props = { ...card.props, statusKind: 'idle' };

    dismissFinishedSessionCard('session-3');

    expect(isSessionFollowed('session-3')).toBe(false);
    expect(_sessionCardPressKeysForTests()).toEqual([]);
  });

  it('drops the press state of a card iOS ended', async () => {
    const card = fakeActivity('native-4', {
      sessionId: 'session-4',
      statusKind: 'needsInput',
      awaitingPermission: true,
      approvalKey: 'approval-4',
    });
    mocks.instances = [card];
    discoverSessionCards();
    const key = sessionCardPressKey('session-4', 'approval-4');
    beginSessionCardPress(key)?.fail({ kind: 'approve-failed', notice: 'Approve failed' });
    await renderSessionCardPress(card as unknown as SessionActivity, key);

    mocks.instances = [];
    discoverSessionCards();

    expect(isSessionFollowed('session-4')).toBe(false);
    expect(_sessionCardPressKeysForTests()).toEqual([]);
  });
});

describe('followedSessionCounts', () => {
  it('counts each live followed card by status kind', () => {
    mocks.instances = [
      fakeActivity('native-1', { sessionId: 's1', statusKind: 'running' }),
      fakeActivity('native-2', {
        sessionId: 's2',
        statusKind: 'needsInput',
        awaitingPermission: true,
      }),
      fakeActivity('native-3', { sessionId: 's3', statusKind: 'scheduled' }),
    ];
    discoverSessionCards();

    expect(followedSessionCounts()).toEqual({
      running: 1,
      needsInput: 1,
      needsApproval: 1,
      idle: 0,
      scheduled: 1,
    });
  });
});

describe('session card tokens', () => {
  it('deletes the reported token of a known card that is no longer live', async () => {
    followSession(RUNNING, CTX, NOW);
    const [card] = mocks.instances;
    if (card === undefined) {
      throw new Error('expected a card');
    }
    // The server ended the card and iOS dismissed it while the app was away.
    card.state = 'dismissed';
    mocks.observedSessionActivityIds.mockReturnValue(['activity-0', 'activity-gone']);
    mocks.releaseSessionActivity.mockImplementation(id => `reported-${id}`);

    discoverSessionCards();

    expect(mocks.releaseSessionActivity).toHaveBeenCalledWith('activity-0');
    expect(mocks.releaseSessionActivity).toHaveBeenCalledWith('activity-gone');
    expect(mocks.cleanupTokens).toHaveBeenCalledTimes(1);
    const cleanup = mocks.cleanupTokens.mock.calls[0]?.[1] as Promise<string | null>[];
    expect(cleanup).toHaveLength(2);
    await expect(Promise.all(cleanup)).resolves.toEqual([
      'reported-activity-0',
      'reported-activity-gone',
    ]);
    expect(isSessionFollowed('session-1')).toBe(false);
  });

  it('batches dead, invalid, and duplicate card token cleanup into one pass', async () => {
    mocks.observedSessionActivityIds.mockReturnValue(['activity-gone']);
    mocks.releaseSessionActivity.mockImplementation(id =>
      id === 'activity-gone' ? 'reported-gone' : null
    );
    const invalid = fakeActivity('native-invalid', { sessionId: '', statusKind: 'running' });
    const first = fakeActivity('native-1', { sessionId: 'session-1', statusKind: 'running' });
    const duplicate = fakeActivity('native-2', { sessionId: 'session-1', statusKind: 'running' });
    mocks.instances = [invalid, first, duplicate];

    discoverSessionCards();

    expect(invalid.end).toHaveBeenCalledWith('immediate', undefined, expect.any(Date), undefined);
    expect(duplicate.end).toHaveBeenCalledWith('immediate', undefined, expect.any(Date), undefined);
    expect(first.end).not.toHaveBeenCalled();
    expect(mocks.cleanupTokens).toHaveBeenCalledTimes(1);
    const cleanup = mocks.cleanupTokens.mock.calls[0]?.[1] as Promise<string | null>[];
    expect(cleanup).toHaveLength(3);
    await expect(Promise.all(cleanup)).resolves.toEqual([
      'reported-gone',
      'token-native-invalid',
      'token-native-2',
    ]);
  });

  it('changes nothing when ActivityKit cannot be read', () => {
    followSession(RUNNING, CTX, NOW);
    mocks.getInstances.mockImplementation(() => {
      throw new Error('ActivityKit unavailable');
    });

    discoverSessionCards();

    expect(mocks.releaseSessionActivity).not.toHaveBeenCalled();
    expect(isSessionFollowed('session-1')).toBe(true);
  });

  it('falls back to the reported token when the native read has none', async () => {
    followSession(RUNNING, CTX, NOW);
    const [card] = mocks.instances;
    card?.getPushToken.mockResolvedValue(null);
    mocks.releaseSessionActivity.mockReturnValue('reported-token');

    unfollowSession('session-1');

    await expect(mocks.cleanupTokens.mock.calls[0]?.[1]).resolves.toBe('reported-token');
  });

  it('retires the token scope before ending the cards when the switch is off at restore', async () => {
    followSession(RUNNING, CTX, NOW);
    const [card] = mocks.instances;
    setLiveActivityEnabledValue(false);

    await restoreFollowedSessionCards(storedScope({ kind: 'account', ctx: CTX }));

    expect(mocks.cleanupTokens).toHaveBeenCalledWith('scope');
    expect(card?.end).toHaveBeenCalledWith('immediate');
    expect(mocks.cleanupTokens.mock.invocationCallOrder[0]).toBeLessThan(
      card?.end.mock.invocationCallOrder[0] ?? 0
    );
  });
});

describe('concurrent restore reads', () => {
  it('starts the stored-account read while the record snapshot is still pending', async () => {
    mocks.instances = [fakeActivity('native-1', { sessionId: 'session-1' })];
    rememberSessionCardScope('session-1', CTX);
    await _settleSessionCardScopeWritesForTests();
    const gate = Promise.withResolvers<undefined>();
    let recordReadStarted = false;
    _setSessionCardScopeStoreForTests({
      getItemAsync: async (key: string) => {
        if (key === SESSION_CARD_SCOPE_KEY && !recordReadStarted) {
          recordReadStarted = true;
          await gate.promise;
        }
        return storedScopes.get(key) ?? null;
      },
      setItemAsync: scopeStore.setItemAsync,
    });
    const scopeGate = Promise.withResolvers<undefined>();
    const readScope = vi.fn<SessionRestoreScopeReader>(async () => {
      await scopeGate.promise;
      return { kind: 'account', ctx: CTX };
    });

    const restoring = restoreFollowedSessionCards(readScope);
    await Promise.resolve();

    expect(recordReadStarted).toBe(true);
    expect(readScope).toHaveBeenCalledTimes(1);

    gate.resolve(undefined);
    scopeGate.resolve(undefined);
    await restoring;
    await _settleSessionCardScopeWritesForTests();

    const records = await readSessionCardScopes();
    expect(records?.get('session-1')).toMatchObject(CTX);
  });
});

describe('a restore with no stored account', () => {
  it('ends every card, releases its token, and clears its record', async () => {
    followSession(RUNNING, CTX, NOW);
    await _settleSessionCardScopeWritesForTests();
    // A fresh process: the native card and its record outlive the followed map.
    _resetSessionFollowForTests();
    mocks.registerSessionActivityToken.mockClear();
    const [card] = mocks.instances;

    await restoreFollowedSessionCards(storedScope({ kind: 'signedOut' }));

    expect(card?.end).toHaveBeenCalledWith('immediate');
    expect(mocks.releaseSessionActivity).toHaveBeenCalledWith('activity-0');
    expect(mocks.cleanupTokens).toHaveBeenCalledWith('scope');
    expect(mocks.registerSessionActivityToken).not.toHaveBeenCalled();
    expect(isSessionFollowed('session-1')).toBe(false);
    await _settleSessionCardScopeWritesForTests();
    const cleared = await readSessionCardScopes();
    expect(cleared?.size).toBe(0);
  });

  it('leaves every card and its record when the keychain cannot be read', async () => {
    followSession(RUNNING, CTX, NOW);
    await _settleSessionCardScopeWritesForTests();
    _resetSessionFollowForTests();
    mocks.registerSessionActivityToken.mockClear();
    const [card] = mocks.instances;

    await restoreFollowedSessionCards(storedScope({ kind: 'unreadable' }));

    expect(card?.end).not.toHaveBeenCalled();
    expect(mocks.cleanupTokens).not.toHaveBeenCalled();
    expect(isSessionFollowed('session-1')).toBe(true);
    await _settleSessionCardScopeWritesForTests();
    const kept = await readSessionCardScopes();
    expect(kept?.get('session-1')).toMatchObject(CTX);
  });
});

describe('a restore with no live card', () => {
  it('reads no stored account and ends nothing', async () => {
    const readScope = vi.fn<SessionRestoreScopeReader>();

    await restoreFollowedSessionCards(readScope);

    expect(readScope).not.toHaveBeenCalled();
    expect(mocks.cleanupTokens).not.toHaveBeenCalled();
    expect(mocks.releaseSessionActivity).not.toHaveBeenCalled();
  });

  it('drops the records a card left behind without reading the account', async () => {
    followSession(RUNNING, CTX, NOW);
    await _settleSessionCardScopeWritesForTests();
    // A fresh process after the card ended: the record outlives it.
    _resetSessionFollowForTests();
    mocks.instances = [];
    const readScope = vi.fn<SessionRestoreScopeReader>();

    await restoreFollowedSessionCards(readScope);
    await _settleSessionCardScopeWritesForTests();

    expect(readScope).not.toHaveBeenCalled();
    const cleared = await readSessionCardScopes();
    expect(cleared?.size).toBe(0);
  });

  it('reads the stored account when ActivityKit cannot be read', async () => {
    mocks.getInstances.mockImplementation(() => {
      throw new Error('ActivityKit unavailable');
    });
    const readScope = vi.fn<SessionRestoreScopeReader>(() =>
      Promise.resolve({ kind: 'signedOut' })
    );

    await restoreFollowedSessionCards(readScope);

    expect(readScope).toHaveBeenCalledTimes(1);
    expect(mocks.cleanupTokens).toHaveBeenCalledWith('scope');
  });

  it('keeps the record of a follow that lands during the restore', async () => {
    followSession(RUNNING, CTX, NOW);
    await _settleSessionCardScopeWritesForTests();
    // A second follow lands while the restore waits between discovery (which
    // saw only the first card) and its scope writes: the snapshot was taken
    // before the reader runs, and the reader answers only once the follow's
    // scope write has landed, the worst order for the prune.
    const second = { ...RUNNING, id: 'session-2' };
    const restore = restoreFollowedSessionCards(async () => {
      followSession(second, CTX, NOW);
      await _settleSessionCardScopeWritesForTests();
      return { kind: 'account', ctx: CTX };
    });
    await restore;
    await _settleSessionCardScopeWritesForTests();

    expect(isSessionFollowed('session-2')).toBe(true);
    const records = await readSessionCardScopes();
    expect(records?.get('session-2')).toMatchObject(CTX);
  });
});

describe('a record rewritten while the restore waits', () => {
  it('keeps a session record when it is re-followed under the same account while the restore waits', async () => {
    followSession(RUNNING, CTX, NOW);
    await _settleSessionCardScopeWritesForTests();
    /* A record left behind for a session whose card is no longer live, so the
       record is the earlier one for that session and the re-follow rewrites it. */
    rememberSessionCardScope('session-B', CTX);
    await _settleSessionCardScopeWritesForTests();

    const restore = restoreFollowedSessionCards(async () => {
      followSession({ ...RUNNING, id: 'session-B' }, CTX, NOW);
      await _settleSessionCardScopeWritesForTests();
      return { kind: 'account', ctx: CTX };
    });
    await restore;
    await _settleSessionCardScopeWritesForTests();

    const records = await readSessionCardScopes();
    expect(records?.has('session-B')).toBe(true);
    /* The card that follow started is in scope on the next restore, rather
       than ended as an unrecorded one. */
    await restoreFollowedSessionCards(storedScope({ kind: 'account', ctx: CTX }));
    expect(isSessionFollowed('session-B')).toBe(true);
  });

  it('a re-follow after a restart does not collide with the persisted revision', async () => {
    storedScopes.set(
      SESSION_CARD_SCOPE_KEY,
      JSON.stringify({
        version: 1,
        cards: {
          'session-1': { userId: CTX.userId, organizationId: CTX.organizationId, revision: 7 },
        },
      })
    );
    const before = await readSessionCardScopes();
    if (before === null) {
      throw new Error('the seeded record must be readable');
    }
    expect(before.get('session-1')?.revision).toBe(7);

    /* A restart: the in-memory revision high-water mark is gone, the store is
       not, so the next revision must come from what was persisted. */
    _resetSessionCardScopeStoreForTests();
    _setSessionCardScopeStoreForTests(scopeStore);
    rememberSessionCardScope('session-1', CTX);
    await _settleSessionCardScopeWritesForTests();

    const after = await readSessionCardScopes();
    expect(after?.get('session-1')?.revision).toBe(8);

    pruneSessionCardScopes([], before);
    await _settleSessionCardScopeWritesForTests();

    const kept = await readSessionCardScopes();
    expect(kept?.has('session-1')).toBe(true);
  });
});

describe('syncFollowedSessionCards against a newer push', () => {
  it('keeps the pushed content when the row is older than the card', () => {
    followSession(RUNNING, CTX, NOW);
    const [card] = mocks.instances;
    if (card === undefined) {
      throw new Error('expected a card');
    }
    // A push moved the card into a permission wait with its approval key.
    card.props = {
      ...card.props,
      statusKind: 'needsInput',
      statusSince: '2026-10-12T10:02:00.000Z',
      awaitingPermission: true,
      approvalKey: 'c'.repeat(64),
    };

    syncFollowedSessionCards([RUNNING], NOW + 60_000);

    expect(card.update).not.toHaveBeenCalled();
    expect(card.end).not.toHaveBeenCalled();
  });
});

describe('follow revision and card freshness', () => {
  it('moves the revision on every real change', () => {
    const before = getSessionFollowsRevision();
    followSession(RUNNING, CTX, NOW);
    expect(getSessionFollowsRevision()).toBeGreaterThan(before);
  });

  it('keeps the shared stale window unless a working card just went quiet', () => {
    expect(sessionCardStaleAfterSeconds({ statusKind: 'idle' }, NOW)).toBe(
      SESSION_CARD_STALE_AFTER_SECONDS
    );
    expect(sessionCardStaleAfterSeconds({ statusKind: 'running' }, NOW)).toBe(
      SESSION_CARD_STALE_AFTER_SECONDS
    );
    expect(
      sessionCardStaleAfterSeconds({ statusKind: 'running', lastActivityAt: 'not a date' }, NOW)
    ).toBe(SESSION_CARD_STALE_AFTER_SECONDS);
    // Just active: the card may not claim to be current past its quiet window.
    const active = { statusKind: 'running' as const, lastActivityAt: new Date(NOW).toISOString() };
    expect(sessionCardStaleAfterSeconds(active, NOW)).toBe(SESSION_CARD_QUIET_AFTER_MS / 1000);
    // Activity far enough ahead is capped by the shared stale window.
    const future = {
      statusKind: 'running' as const,
      lastActivityAt: new Date(NOW + 60 * 60_000).toISOString(),
    };
    expect(sessionCardStaleAfterSeconds(future, NOW)).toBe(SESSION_CARD_STALE_AFTER_SECONDS);
    // Quiet long ago: it is stale now.
    expect(sessionCardStaleAfterSeconds(active, NOW + 60 * 60_000)).toBe(0);
  });
});

// A press belongs to the request the card shows, not to the session. These
// cases pin which card a press may repaint and how far the store may grow.
describe('the Approve press of one session card', () => {
  const APPROVAL_A = 'a'.repeat(64);
  const APPROVAL_B = 'b'.repeat(64);
  const FAILED_LINE = 'Approve failed';

  function followOne(): FakeActivity {
    followSession(RUNNING, CTX, NOW);
    const card = mocks.instances[0];
    if (card === undefined) {
      throw new Error('expected a card');
    }
    return card;
  }

  function awaitRequest(card: FakeActivity, approvalKey: string): void {
    card.props = {
      ...card.props,
      statusKind: 'needsInput',
      statusSince: '2026-10-12T10:02:00.000Z',
      awaitingPermission: true,
      approvalKey,
    };
  }

  function failPress(key: string): void {
    beginSessionCardPress(key)?.fail({ kind: 'approve-failed', notice: FAILED_LINE });
  }

  it('keeps the failure line through a tray update of the same request', async () => {
    const card = followOne();
    awaitRequest(card, APPROVAL_A);
    const key = sessionCardPressKey('session-1', APPROVAL_A);
    failPress(key);
    await renderSessionCardPress(card as unknown as SessionActivity, key);

    syncFollowedSessionCards(
      [{ ...RUNNING, status: 'permission', statusUpdatedAt: '2026-10-12T10:03:00.000Z' }],
      NOW + 60_000
    );

    expect(card.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        notice: FAILED_LINE,
        awaitingPermission: true,
        approvalKey: APPROVAL_A,
      }),
      expect.anything(),
      expect.anything()
    );
  });

  it('never draws a failed request on the request that replaced it', async () => {
    const card = followOne();
    awaitRequest(card, APPROVAL_A);
    const keyA = sessionCardPressKey('session-1', APPROVAL_A);
    failPress(keyA);
    await renderSessionCardPress(card as unknown as SessionActivity, keyA);

    awaitRequest(card, APPROVAL_B);
    syncFollowedSessionCards(
      [{ ...RUNNING, status: 'permission', statusUpdatedAt: '2026-10-12T10:03:00.000Z' }],
      NOW + 60_000
    );
    // `settleCardWork` awaits the native update, which assigns the new props.
    await Promise.resolve();
    await Promise.resolve();

    expect(card.props.notice).toBeUndefined();
    expect(card.props.approving).not.toBe(true);
    expect(card.props).toMatchObject({ awaitingPermission: true, approvalKey: APPROVAL_B });
    expect(_sessionCardPressKeysForTests()).toEqual([]);
  });

  it('does not clear a newer request when an older one is settled late', async () => {
    const card = followOne();
    awaitRequest(card, APPROVAL_B);
    card.update.mockClear();
    card.props = { ...card.props, approving: true };

    await renderSessionCardPress(
      card as unknown as SessionActivity,
      sessionCardPressKey('session-1', APPROVAL_A),
      true
    );

    expect(card.update).not.toHaveBeenCalled();
    expect(card.props).toMatchObject({
      approving: true,
      awaitingPermission: true,
      approvalKey: APPROVAL_B,
    });
  });

  it('retires a superseded entry even when the card already draws the pushed request', () => {
    const card = followOne();
    awaitRequest(card, APPROVAL_A);
    const keyA = sessionCardPressKey('session-1', APPROVAL_A);
    failPress(keyA);

    // A server push moved the card to the next request, so the tray rebuild
    // draws exactly what is already on screen and no update runs; only the
    // unconditional prune can retire the failed entry.
    awaitRequest(card, APPROVAL_B);
    // The rebuild stamps the sync's own version; matching it keeps the drawn
    // content identical to the pushed card.
    card.props = { ...card.props, updatedAt: new Date(NOW + 60_000).toISOString() };
    syncFollowedSessionCards(
      // The row reports the same request the push already drew.
      [{ ...RUNNING, status: 'permission', statusUpdatedAt: '2026-10-12T10:02:00.000Z' }],
      NOW + 60_000
    );

    expect(_sessionCardPressKeysForTests()).not.toContain(keyA);
    expect(card.update).not.toHaveBeenCalled();
  });

  it('keeps one entry per current request and refuses a token minted for a deleted key', async () => {
    const card = followOne();
    awaitRequest(card, APPROVAL_A);
    const keyA = sessionCardPressKey('session-1', APPROVAL_A);
    failPress(keyA);
    await renderSessionCardPress(card as unknown as SessionActivity, keyA);

    const retired = beginSessionCardPress(sessionCardPressKey('session-1', 'retired-request'));
    for (let index = 0; index < 20; index += 1) {
      failPress(sessionCardPressKey('session-1', `request-${index}`));
    }

    syncFollowedSessionCards(
      [{ ...RUNNING, status: 'permission', statusUpdatedAt: '2026-10-12T10:03:00.000Z' }],
      NOW + 60_000
    );

    expect(_sessionCardPressKeysForTests()).toEqual([keyA]);
    // The merge retired the older entry, so its token is dead. A later
    // admission for the same key string is a different attempt.
    expect(retired?.fail({ kind: 'approve-failed', notice: FAILED_LINE })).toBe(false);
    const reused = beginSessionCardPress(sessionCardPressKey('session-1', 'retired-request'));
    expect(reused).not.toBeNull();
    reused?.abandon();
  });
});
