/* eslint-disable max-lines -- one follow-lifecycle suite: the tray carry cases share the native mock harness with the lifecycle cases. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildSessionLiveActivityContentState } from '@kilocode/notifications/schemas';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { i18n } from '@/i18n';
import {
  _resetLiveActivitySwitchForTests,
  setLiveActivityEnabledValue,
  setNotificationPermissionGrantedValue,
} from '@/lib/glanceable/live-activity-switch';

import {
  _peekFollowedContentForTests,
  _resetSessionFollowForTests,
  applySessionLiveUpdate,
  approveFollowedSession,
  endAllSessionCards,
  followedSessionCounts,
  followSession,
  getSessionFollowsRevision,
  isSessionFollowed,
  restoreFollowedSessionCards,
  SESSION_FINISHED_DISMISS_MS,
  subscribeSessionFollows,
  syncFollowedSessionCards,
  unfollowSession,
} from './session-follow';
import { restoreFollowedSessionCardsFromStorage } from './session-follow-storage';
import { _setStoredContextReaderForTests } from './session-stored-context';

const mocks = vi.hoisted(() => ({
  postSessionCard: vi.fn(),
  dismissSessionCard: vi.fn<(sessionId: string) => void>(),
  clearSessionApproval: vi.fn(),
  pruneSessionCards: vi.fn(),
  restoreSessionCard: vi.fn(),
  getStoredSessionCards: vi.fn<
    () => {
      sessionId: string;
      userId?: string | null;
      organizationId: string | null;
      approvalKey: string | null;
      finishedUntil?: number;
    }[]
  >(() => []),
  registerAndroidSessionToken: vi.fn(),
  registerAndroidSessionTokens: vi.fn(async () => {
    await Promise.resolve();
  }),
  releaseAndroidSessionToken: vi.fn(async (_sessionId: string) => {
    await Promise.resolve();
  }),
  retryAndroidSessionTokens: vi.fn(async () => {
    await Promise.resolve();
  }),
  setAndroidSessionScope: vi.fn(),
  runGlanceableApprove: vi.fn(),
  ensureAndroidNotificationChannels: vi.fn(() => Promise.resolve(true)),
}));

// The card builder reads the app's locale and number formatting through the
// widget copy module, which loads the native localization runtime; the copy and
// the times are asserted through the native post arguments below instead.
vi.mock('./count-format', () => ({
  formatGlanceableClock: (at: string) => at.slice(11, 16),
  formatGlanceableCount: String,
}));

vi.mock('./session-notification', () => ({
  postSessionCard: mocks.postSessionCard,
  dismissSessionCard: mocks.dismissSessionCard,
  clearSessionApproval: mocks.clearSessionApproval,
  pruneSessionCards: mocks.pruneSessionCards,
  restoreSessionCard: mocks.restoreSessionCard,
  getStoredSessionCards: mocks.getStoredSessionCards,
}));

vi.mock('./ensure-notification-channels', () => ({
  ensureAndroidNotificationChannels: mocks.ensureAndroidNotificationChannels,
}));

vi.mock('@/lib/glanceable/session-activity-tokens-android', () => ({
  registerAndroidSessionToken: mocks.registerAndroidSessionToken,
  registerAndroidSessionTokens: mocks.registerAndroidSessionTokens,
  releaseAndroidSessionToken: mocks.releaseAndroidSessionToken,
  retryAndroidSessionTokens: mocks.retryAndroidSessionTokens,
  setAndroidSessionScope: mocks.setAndroidSessionScope,
}));

vi.mock('@/lib/glanceable/approve-ask', () => ({
  runGlanceableApprove: mocks.runGlanceableApprove,
}));

const NOW = Date.parse('2026-10-12T10:00:00.000Z');
const CTX = { userId: 'user-1', organizationId: 'org-1' };
const OTHER_CTX = { userId: 'user-2', organizationId: 'org-2' };
const APPROVAL_KEY = 'a'.repeat(64);
const RUNNING = {
  id: 'session-1',
  title: 'Migrate the billing webhooks',
  status: 'busy',
  statusUpdatedAt: '2026-10-12T09:48:00.000Z',
};

/** The card the module last handed to the native post. */
function lastCard(): Record<string, unknown> {
  const call = mocks.postSessionCard.mock.calls.at(-1);
  return (call?.[0] ?? {}) as Record<string, unknown>;
}

function deferred<T>() {
  let resolvePromise: (value: T) => void = () => undefined;
  const promise = new Promise<T>(resolve => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

async function followAwaitingApproval(key = APPROVAL_KEY, ctx = CTX): Promise<void> {
  followSession({ ...RUNNING, status: 'permission' }, ctx, NOW);
  await applySessionLiveUpdate('update', {
    sessionId: 'session-1',
    title: RUNNING.title,
    statusKind: 'needsInput',
    statusSince: '2026-10-12T09:55:00.000Z',
    scheduledAt: null,
    awaitingPermission: true,
    approvalKey: key,
    updatedAt: '2026-10-12T10:01:00.000Z',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getStoredSessionCards.mockReturnValue([]);
  _resetSessionFollowForTests();
  _setStoredContextReaderForTests(null);
  _resetLiveActivitySwitchForTests();
  setLiveActivityEnabledValue(true);
  setNotificationPermissionGrantedValue(true);
  mocks.ensureAndroidNotificationChannels.mockResolvedValue(true);
});

describe('followSession', () => {
  it('posts one notification for a running session and registers its token', () => {
    expect(followSession(RUNNING, CTX, NOW)).toBe('started');

    expect(mocks.postSessionCard).toHaveBeenCalledTimes(1);
    expect(lastCard()).toMatchObject({
      sessionId: 'session-1',
      organizationId: 'org-1',
      title: 'Migrate the billing webhooks',
      text: 'Working',
      chronometer: true,
      approveLabel: null,
      openUrl: 'kiloapp:///cloud/sessions/session-1',
    });
    expect(mocks.registerAndroidSessionToken).toHaveBeenCalledWith({
      sessionId: 'session-1',
      userId: 'user-1',
      organizationId: 'org-1',
    });
    expect(isSessionFollowed('session-1')).toBe(true);
  });

  it('shows Approve only for a permission wait that carries a key', async () => {
    followSession({ ...RUNNING, status: 'permission' }, CTX, NOW);
    expect(lastCard()).toMatchObject({ approveLabel: null });

    await applySessionLiveUpdate('update', {
      sessionId: 'session-1',
      title: 'Migrate the billing webhooks',
      statusKind: 'needsInput',
      statusSince: '2026-10-12T09:55:00.000Z',
      scheduledAt: null,
      awaitingPermission: true,
      approvalKey: 'b'.repeat(64),
      updatedAt: '2026-10-12T10:01:00.000Z',
    });
    expect(lastCard()).toMatchObject({ approveLabel: 'Approve', approvalKey: 'b'.repeat(64) });
  });

  it('second follow and a refusal change nothing', () => {
    followSession(RUNNING, CTX, NOW);
    expect(followSession(RUNNING, CTX, NOW)).toBe('followed');

    _resetSessionFollowForTests();
    mocks.postSessionCard.mockClear();
    setNotificationPermissionGrantedValue(false);
    expect(followSession(RUNNING, CTX, NOW)).toBe('refused');
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
  });
});

describe('syncFollowedSessionCards', () => {
  it('returns after retrying when there are no followed sessions or rows', () => {
    syncFollowedSessionCards([], NOW);
    expect(mocks.retryAndroidSessionTokens).toHaveBeenCalledTimes(1);

    followSession(RUNNING, CTX, NOW);
    mocks.postSessionCard.mockClear();
    syncFollowedSessionCards([], NOW + 60_000);
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(mocks.retryAndroidSessionTokens).toHaveBeenCalledTimes(2);
    expect(isSessionFollowed('session-1')).toBe(true);
  });

  it('updates the posted notification in place', () => {
    followSession(RUNNING, CTX, NOW);
    mocks.postSessionCard.mockClear();

    syncFollowedSessionCards([{ ...RUNNING, status: 'question' }], NOW + 60_000);

    expect(mocks.postSessionCard).toHaveBeenCalledTimes(1);
    expect(lastCard()).toMatchObject({
      text: expect.stringContaining('Needs input'),
      chronometer: false,
    });
  });

  it('advances the freshness stamp even when a tray sync draws the same content', async () => {
    followSession(RUNNING, CTX, NOW);
    mocks.postSessionCard.mockClear();

    syncFollowedSessionCards([RUNNING], NOW + 60_000);

    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(_peekFollowedContentForTests('session-1')?.updatedAt).toBe(
      new Date(NOW + 60_000).toISOString()
    );

    await applySessionLiveUpdate('update', {
      sessionId: 'session-1',
      title: 'Migrate the billing webhooks',
      statusKind: 'needsInput',
      statusSince: '2026-10-12T09:55:00.000Z',
      scheduledAt: null,
      awaitingPermission: false,
      approvalKey: null,
      updatedAt: new Date(NOW + 30_000).toISOString(),
    });
    expect(_peekFollowedContentForTests('session-1')).toMatchObject({
      statusKind: 'running',
      updatedAt: new Date(NOW + 60_000).toISOString(),
    });
  });

  it('does not move the freshness stamp backwards when a tray sync is older than a push', async () => {
    followSession(RUNNING, CTX, NOW);
    const newerStamp = new Date(NOW + 120_000).toISOString();
    await applySessionLiveUpdate('update', {
      sessionId: 'session-1',
      title: 'Migrate the billing webhooks',
      statusKind: 'running',
      statusSince: '2026-10-12T09:48:00.000Z',
      scheduledAt: null,
      awaitingPermission: false,
      approvalKey: null,
      updatedAt: newerStamp,
    });
    mocks.postSessionCard.mockClear();

    syncFollowedSessionCards([RUNNING], NOW + 60_000);

    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(_peekFollowedContentForTests('session-1')?.updatedAt).toBe(newerStamp);

    await applySessionLiveUpdate('update', {
      sessionId: 'session-1',
      title: 'Migrate the billing webhooks',
      statusKind: 'needsInput',
      statusSince: '2026-10-12T09:55:00.000Z',
      scheduledAt: null,
      awaitingPermission: false,
      approvalKey: null,
      updatedAt: new Date(NOW + 30_000).toISOString(),
    });
    expect(_peekFollowedContentForTests('session-1')).toMatchObject({
      statusKind: 'running',
      updatedAt: newerStamp,
    });
  });

  it('ends a finished session after the finished window', () => {
    followSession(RUNNING, CTX, NOW);
    mocks.postSessionCard.mockClear();

    syncFollowedSessionCards([{ ...RUNNING, status: 'idle' }], NOW + 60_000);

    expect(mocks.postSessionCard).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('Finished') }),
      SESSION_FINISHED_DISMISS_MS
    );
    expect(isSessionFollowed('session-1')).toBe(false);
  });

  it('keeps the facts a push delivered when the tray row omits them', async () => {
    followSession(RUNNING, CTX, NOW);
    const pushed = buildSessionLiveActivityContentState(
      {
        ...RUNNING,
        currentStep: { verb: 'editing', target: 'auth.ts' },
        plan: { done: 1, total: 4, current: 'Read the tests' },
        changes: { files: 2, added: 10, removed: 1 },
        lastActivityAt: '2026-10-12T09:59:00.000Z',
        startedAt: '2026-10-12T09:40:00.000Z',
        costMicrodollars: 840_000,
      },
      {
        approvalKey: null,
        updatedAt: new Date(NOW + 30_000).toISOString(),
        statusSinceFallback: new Date(NOW).toISOString(),
      }
    );
    await applySessionLiveUpdate('update', pushed);
    mocks.postSessionCard.mockClear();

    syncFollowedSessionCards(
      [{ id: 'session-1', title: 'Migrate the billing webhooks (updated)', status: 'busy' }],
      NOW + 60_000
    );

    // The tray row's own facts draw the plan line and the cost so far, from the
    // values the push delivered.
    const card = lastCard();
    expect(card.subText).toBe(i18n.t('glanceable.planProgress', { done: '1', total: '4' }));
    expect(String(card.expandedText)).toContain('0.84');
    // The step, the diff, the start time and the last activity never reach this
    // card, so the followed content is where they survive the rebuild.
    expect(_peekFollowedContentForTests('session-1')).toMatchObject({
      currentStep: { verb: 'editing', target: 'auth.ts' },
      plan: { done: 1, total: 4, current: 'Read the tests' },
      changes: { files: 2, added: 10, removed: 1 },
      lastActivityAt: '2026-10-12T09:59:00.000Z',
      startedAt: '2026-10-12T09:40:00.000Z',
    });
  });

  it('keeps the permission command a push delivered through a waiting tray row', async () => {
    followSession({ ...RUNNING, status: 'permission' }, CTX, NOW);
    const pushed = buildSessionLiveActivityContentState(
      { ...RUNNING, status: 'permission', permissionCommand: 'pnpm test auth' },
      {
        approvalKey: 'a'.repeat(64),
        updatedAt: new Date(NOW + 30_000).toISOString(),
        statusSinceFallback: new Date(NOW).toISOString(),
      }
    );
    await applySessionLiveUpdate('update', pushed);
    mocks.postSessionCard.mockClear();

    syncFollowedSessionCards(
      [{ id: 'session-1', title: 'Migrate the billing webhooks (updated)', status: 'permission' }],
      NOW + 60_000
    );

    expect(lastCard()).toMatchObject({
      text: expect.stringContaining('pnpm test auth'),
      approveLabel: 'Approve',
    });
  });

  it('preserves a restored card approval key while the tray row still waits', () => {
    mocks.getStoredSessionCards.mockReturnValue([
      {
        sessionId: 'session-1',
        userId: 'user-1',
        organizationId: 'org-1',
        approvalKey: 'f'.repeat(64),
      },
    ]);
    restoreFollowedSessionCards(CTX, NOW);
    mocks.postSessionCard.mockClear();

    syncFollowedSessionCards(
      [{ id: 'session-1', title: 'Migrate the billing webhooks', status: 'permission' }],
      NOW + 60_000
    );

    expect(lastCard()).toMatchObject({
      approveLabel: 'Approve',
      approvalKey: 'f'.repeat(64),
    });
  });

  it('does not revive a just-answered restored approval before the native clear commits', async () => {
    const clearedKey = 'f'.repeat(64);
    mocks.getStoredSessionCards.mockReturnValue([
      {
        sessionId: 'session-1',
        userId: 'user-1',
        organizationId: 'org-1',
        approvalKey: clearedKey,
      },
    ]);
    restoreFollowedSessionCards(CTX, NOW);
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'approved' });

    await approveFollowedSession('session-1', clearedKey);
    expect(mocks.clearSessionApproval).toHaveBeenCalledExactlyOnceWith('session-1', clearedKey);
    mocks.postSessionCard.mockClear();

    // The queued native clear has not committed yet: the stored card still
    // carries the answered key, but the tray sync must not resurrect Approve.
    syncFollowedSessionCards(
      [{ id: 'session-1', title: 'Migrate the billing webhooks', status: 'permission' }],
      NOW + 60_000
    );

    expect(lastCard()).toMatchObject({ approveLabel: null, approvalKey: null });
  });

  it('shows a distinct restored approval that arrives after an earlier one was answered', async () => {
    const clearedKey = 'f'.repeat(64);
    const nextKey = 'a'.repeat(64);
    const stored = {
      sessionId: 'session-1',
      userId: 'user-1',
      organizationId: 'org-1',
      approvalKey: clearedKey,
    };
    mocks.getStoredSessionCards.mockReturnValue([stored]);
    restoreFollowedSessionCards(CTX, NOW);
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'approved' });

    await approveFollowedSession('session-1', clearedKey);
    mocks.getStoredSessionCards.mockReturnValue([{ ...stored, approvalKey: nextKey }]);
    mocks.postSessionCard.mockClear();

    syncFollowedSessionCards(
      [{ id: 'session-1', title: 'Migrate the billing webhooks', status: 'permission' }],
      NOW + 60_000
    );

    expect(lastCard()).toMatchObject({ approveLabel: 'Approve', approvalKey: nextKey });
  });

  it('does not revive a cleared approval after a failed repost restores the old card', async () => {
    const clearedKey = 'c'.repeat(64);
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'approved' });
    followSession({ ...RUNNING, status: 'permission' }, CTX, NOW);
    await applySessionLiveUpdate('update', {
      sessionId: 'session-1',
      title: 'Migrate the billing webhooks',
      statusKind: 'needsInput',
      statusSince: '2026-10-12T09:55:00.000Z',
      scheduledAt: null,
      awaitingPermission: true,
      approvalKey: clearedKey,
      updatedAt: '2026-10-12T10:01:00.000Z',
    });

    await approveFollowedSession('session-1', clearedKey);
    expect(lastCard()).toMatchObject({ approveLabel: null, approvalKey: null });

    // The repost failed and abandonPost put the old card back, still carrying
    // the answered key; the next tray sync must not restore Approve.
    mocks.getStoredSessionCards.mockReturnValue([
      {
        sessionId: 'session-1',
        userId: 'user-1',
        organizationId: 'org-1',
        approvalKey: clearedKey,
      },
    ]);
    mocks.postSessionCard.mockClear();
    syncFollowedSessionCards(
      [
        {
          id: 'session-1',
          title: 'Migrate the billing webhooks (updated)',
          status: 'permission',
        },
      ],
      NOW + 60_000
    );

    expect(lastCard()).toMatchObject({ approveLabel: null, approvalKey: null });
  });

  it('skips reposting and subscriber updates when the tray draws the same facts', () => {
    followSession(RUNNING, CTX, NOW);
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribeSessionFollows(listener);
    const revision = getSessionFollowsRevision();
    mocks.postSessionCard.mockClear();

    syncFollowedSessionCards([RUNNING], NOW + 60_000);

    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    expect(getSessionFollowsRevision()).toBe(revision);
    unsubscribe();
  });

  it('keeps the first row for a duplicated session id', () => {
    followSession(RUNNING, CTX, NOW);
    mocks.postSessionCard.mockClear();

    syncFollowedSessionCards(
      [
        { ...RUNNING, status: 'question' },
        { ...RUNNING, status: 'idle' },
      ],
      NOW + 60_000
    );

    expect(mocks.postSessionCard).toHaveBeenCalledTimes(1);
    expect(lastCard()).toMatchObject({ text: expect.stringContaining('Needs input') });
    expect(isSessionFollowed('session-1')).toBe(true);
  });

  it('replaces a remembered fact the row carries', async () => {
    followSession(RUNNING, CTX, NOW);
    const pushed = buildSessionLiveActivityContentState(
      {
        ...RUNNING,
        currentStep: { verb: 'editing', target: 'auth.ts' },
        plan: { done: 1, total: 4, current: 'Read the tests' },
        changes: { files: 2, added: 10, removed: 1 },
        startedAt: '2026-10-12T09:40:00.000Z',
      },
      {
        approvalKey: null,
        updatedAt: new Date(NOW + 30_000).toISOString(),
        statusSinceFallback: new Date(NOW).toISOString(),
      }
    );
    await applySessionLiveUpdate('update', pushed);
    mocks.postSessionCard.mockClear();

    syncFollowedSessionCards(
      [
        {
          id: 'session-1',
          status: 'busy',
          currentStep: { verb: 'running', target: 'schema.ts' },
          plan: { done: 3, total: 4, current: 'Ship the migration' },
        },
      ],
      NOW + 60_000
    );

    expect(_peekFollowedContentForTests('session-1')).toMatchObject({
      currentStep: { verb: 'running', target: 'schema.ts' },
      plan: { done: 3, total: 4, current: 'Ship the migration' },
      // The facts the row omits are still the push's.
      changes: { files: 2, added: 10, removed: 1 },
      startedAt: '2026-10-12T09:40:00.000Z',
    });
    expect(lastCard().subText).toBe(i18n.t('glanceable.planProgress', { done: '3', total: '4' }));
  });
});

describe('approveFollowedSession in-flight revalidation', () => {
  it.each(['approved', 'gone'] as const)(
    'ignores a %s result after teardown clears the follow',
    async kind => {
      await followAwaitingApproval();
      const pending = deferred<{ kind: string }>();
      mocks.runGlanceableApprove.mockReturnValue(pending.promise);

      const approval = approveFollowedSession('session-1', APPROVAL_KEY);
      endAllSessionCards();
      mocks.postSessionCard.mockClear();
      mocks.clearSessionApproval.mockClear();
      pending.resolve({ kind });

      await expect(approval).resolves.toBe(false);
      expect(isSessionFollowed('session-1')).toBe(false);
      expect(mocks.postSessionCard).not.toHaveBeenCalled();
      expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
    }
  );

  it('ignores a result after teardown clears a restored follow with no content', async () => {
    mocks.getStoredSessionCards.mockReturnValue([
      {
        sessionId: 'session-1',
        userId: 'user-1',
        organizationId: 'org-1',
        approvalKey: APPROVAL_KEY,
      },
    ]);
    restoreFollowedSessionCards(CTX, NOW);
    const pending = deferred<{ kind: string }>();
    mocks.runGlanceableApprove.mockReturnValue(pending.promise);

    const approval = approveFollowedSession('session-1', APPROVAL_KEY);
    endAllSessionCards();
    mocks.postSessionCard.mockClear();
    mocks.clearSessionApproval.mockClear();
    pending.resolve({ kind: 'approved' });

    await expect(approval).resolves.toBe(false);
    expect(isSessionFollowed('session-1')).toBe(false);
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
  });

  it('does not write the old scope back after another account follows the same session', async () => {
    await followAwaitingApproval();
    const pending = deferred<{ kind: string }>();
    mocks.runGlanceableApprove.mockReturnValue(pending.promise);

    const approval = approveFollowedSession('session-1', APPROVAL_KEY);
    endAllSessionCards();
    followSession(RUNNING, OTHER_CTX, NOW + 1000);
    mocks.postSessionCard.mockClear();
    mocks.clearSessionApproval.mockClear();
    pending.resolve({ kind: 'approved' });

    await expect(approval).resolves.toBe(false);
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
    expect(_peekFollowedContentForTests('session-1')).toMatchObject({
      updatedAt: new Date(NOW + 1000).toISOString(),
      approvalKey: null,
    });
  });

  it('does not write the old follow back after the same scope re-follows', async () => {
    await followAwaitingApproval();
    const pending = deferred<{ kind: string }>();
    mocks.runGlanceableApprove.mockReturnValue(pending.promise);

    const approval = approveFollowedSession('session-1', APPROVAL_KEY);
    unfollowSession('session-1');
    followSession(RUNNING, CTX, NOW + 1000);
    mocks.postSessionCard.mockClear();
    mocks.clearSessionApproval.mockClear();
    pending.resolve({ kind: 'approved' });

    await expect(approval).resolves.toBe(false);
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
    expect(_peekFollowedContentForTests('session-1')).toMatchObject({
      updatedAt: new Date(NOW + 1000).toISOString(),
      approvalKey: null,
    });
  });

  it('does not apply a result after the auth epoch changes', async () => {
    await followAwaitingApproval();
    const pending = deferred<{ kind: string }>();
    mocks.runGlanceableApprove.mockReturnValue(pending.promise);

    const approval = approveFollowedSession('session-1', APPROVAL_KEY);
    bumpAuthEpoch();
    mocks.postSessionCard.mockClear();
    mocks.clearSessionApproval.mockClear();
    pending.resolve({ kind: 'approved' });

    await expect(approval).resolves.toBe(false);
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
    expect(_peekFollowedContentForTests('session-1')).toMatchObject({
      awaitingPermission: true,
      approvalKey: APPROVAL_KEY,
      updatedAt: '2026-10-12T10:01:00.000Z',
    });
  });

  it('evicts the old scope entry when a restore keeps a card with the same session id', async () => {
    await followAwaitingApproval();
    const pending = deferred<{ kind: string }>();
    mocks.runGlanceableApprove.mockReturnValue(pending.promise);

    const approval = approveFollowedSession('session-1', APPROVAL_KEY);
    mocks.getStoredSessionCards.mockReturnValue([
      {
        sessionId: 'session-1',
        userId: OTHER_CTX.userId,
        organizationId: OTHER_CTX.organizationId,
        approvalKey: APPROVAL_KEY,
      },
    ]);
    restoreFollowedSessionCards(OTHER_CTX, NOW);
    expect(isSessionFollowed('session-1')).toBe(true);
    expect(_peekFollowedContentForTests('session-1')).toBeNull();
    mocks.postSessionCard.mockClear();
    mocks.clearSessionApproval.mockClear();
    pending.resolve({ kind: 'approved' });

    await expect(approval).resolves.toBe(false);
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
    expect(_peekFollowedContentForTests('session-1')).toBeNull();
  });

  it('keeps a newer approval that arrived while the request was in flight', async () => {
    await followAwaitingApproval();
    const pending = deferred<{ kind: string }>();
    mocks.runGlanceableApprove.mockReturnValue(pending.promise);
    const nextKey = 'b'.repeat(64);

    const approval = approveFollowedSession('session-1', APPROVAL_KEY);
    await applySessionLiveUpdate('update', {
      sessionId: 'session-1',
      title: RUNNING.title,
      statusKind: 'needsInput',
      statusSince: '2026-10-12T09:55:00.000Z',
      scheduledAt: null,
      awaitingPermission: true,
      approvalKey: nextKey,
      updatedAt: '2026-10-12T10:02:00.000Z',
    });
    mocks.postSessionCard.mockClear();
    mocks.clearSessionApproval.mockClear();
    pending.resolve({ kind: 'approved' });

    await expect(approval).resolves.toBe(true);
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
    expect(_peekFollowedContentForTests('session-1')).toMatchObject({
      awaitingPermission: true,
      approvalKey: nextKey,
      updatedAt: '2026-10-12T10:02:00.000Z',
    });
  });

  it('still applies an approval for the same active follow', async () => {
    await followAwaitingApproval();
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'approved' });
    mocks.postSessionCard.mockClear();

    await expect(approveFollowedSession('session-1', APPROVAL_KEY)).resolves.toBe(true);
    expect(mocks.postSessionCard).toHaveBeenCalledTimes(1);
    expect(lastCard()).toMatchObject({ approveLabel: null, approvalKey: null });
    expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
    expect(_peekFollowedContentForTests('session-1')).toMatchObject({
      awaitingPermission: false,
      approvalKey: null,
    });
  });
});

describe('unfollowSession and endAllSessionCards', () => {
  it('unfollow dismisses the notification and releases the token row', () => {
    followSession(RUNNING, CTX, NOW);
    unfollowSession('session-1');

    expect(mocks.dismissSessionCard).toHaveBeenCalledWith('session-1');
    expect(mocks.releaseAndroidSessionToken).toHaveBeenCalledWith('session-1');
    expect(isSessionFollowed('session-1')).toBe(false);
  });

  it('sign-out cancels every session notification', () => {
    followSession(RUNNING, CTX, NOW);
    followSession({ ...RUNNING, id: 'session-2' }, CTX, NOW);
    mocks.dismissSessionCard.mockClear();

    endAllSessionCards();

    // The native prune with an empty keep list cancels every stored card,
    // the finished ones in their window included.
    expect(mocks.pruneSessionCards).toHaveBeenCalledWith([]);
    expect(
      mocks.releaseAndroidSessionToken.mock.calls
        .map(call => call[0])
        .toSorted((a, b) => a.localeCompare(b))
    ).toEqual(['session-1', 'session-2']);
    expect(followedSessionCounts().running).toBe(0);
  });
});

describe('restoreFollowedSessionCards', () => {
  it('cancels a stored card of another organization and re-registers the kept ones', () => {
    followSession(RUNNING, CTX, NOW);
    mocks.getStoredSessionCards.mockReturnValue([
      { sessionId: 'session-1', userId: 'user-1', organizationId: 'org-1', approvalKey: null },
      { sessionId: 'session-7', userId: 'user-1', organizationId: null, approvalKey: null },
    ]);
    mocks.dismissSessionCard.mockClear();
    mocks.registerAndroidSessionToken.mockClear();
    mocks.registerAndroidSessionTokens.mockClear();

    restoreFollowedSessionCards(CTX);

    expect(mocks.dismissSessionCard).toHaveBeenCalledWith('session-7');
    expect(mocks.pruneSessionCards).toHaveBeenCalledWith(['session-1']);
    expect(mocks.registerAndroidSessionToken).not.toHaveBeenCalled();
    expect(mocks.registerAndroidSessionTokens).toHaveBeenCalledExactlyOnceWith([
      { sessionId: 'session-1', userId: 'user-1', organizationId: 'org-1' },
    ]);
  });

  it('registers every kept session in one batch', () => {
    mocks.getStoredSessionCards.mockReturnValue([
      { sessionId: 'session-1', userId: 'user-1', organizationId: 'org-1', approvalKey: null },
      { sessionId: 'session-2', userId: 'user-1', organizationId: 'org-1', approvalKey: null },
    ]);
    mocks.registerAndroidSessionToken.mockClear();
    mocks.registerAndroidSessionTokens.mockClear();

    restoreFollowedSessionCards(CTX);

    expect(mocks.registerAndroidSessionToken).not.toHaveBeenCalled();
    expect(mocks.registerAndroidSessionTokens).toHaveBeenCalledExactlyOnceWith([
      { sessionId: 'session-1', userId: 'user-1', organizationId: 'org-1' },
      { sessionId: 'session-2', userId: 'user-1', organizationId: 'org-1' },
    ]);
  });

  it('cancels a stored card of another account in the same organization', () => {
    mocks.getStoredSessionCards.mockReturnValue([
      { sessionId: 'session-1', userId: 'user-2', organizationId: 'org-1', approvalKey: null },
    ]);
    mocks.dismissSessionCard.mockClear();

    restoreFollowedSessionCards(CTX);

    expect(mocks.dismissSessionCard).toHaveBeenCalledWith('session-1');
    expect(mocks.pruneSessionCards).toHaveBeenCalledWith([]);
    expect(isSessionFollowed('session-1')).toBe(false);
    expect(mocks.registerAndroidSessionToken).not.toHaveBeenCalled();
    expect(mocks.registerAndroidSessionTokens).not.toHaveBeenCalled();
  });

  it('cancels a stored card that carries no account', () => {
    mocks.getStoredSessionCards.mockReturnValue([
      { sessionId: 'session-1', organizationId: 'org-1', approvalKey: null },
    ]);
    mocks.dismissSessionCard.mockClear();

    restoreFollowedSessionCards(CTX);

    expect(mocks.dismissSessionCard).toHaveBeenCalledWith('session-1');
    expect(mocks.registerAndroidSessionToken).not.toHaveBeenCalled();
    expect(mocks.registerAndroidSessionTokens).not.toHaveBeenCalled();
  });

  it('notifies subscribers on every real change, and the revision moves with them', () => {
    const listener = vi.fn<() => void>();
    const before = getSessionFollowsRevision();
    const unsubscribe = subscribeSessionFollows(listener);
    followSession(RUNNING, CTX, NOW);
    expect(listener).toHaveBeenCalled();
    expect(getSessionFollowsRevision()).toBeGreaterThan(before);
    unsubscribe();
  });

  it('restores from the stored account and scope when the caller has none', async () => {
    _setStoredContextReaderForTests(() => ({ kind: 'account', ctx: CTX }));
    mocks.getStoredSessionCards.mockReturnValue([
      { sessionId: 'session-1', userId: 'user-1', organizationId: 'org-1', approvalKey: null },
    ]);

    await restoreFollowedSessionCardsFromStorage();

    expect(mocks.pruneSessionCards).toHaveBeenCalledWith(['session-1']);
    expect(mocks.registerAndroidSessionToken).not.toHaveBeenCalled();
    expect(mocks.registerAndroidSessionTokens).toHaveBeenCalledExactlyOnceWith([
      { sessionId: 'session-1', userId: 'user-1', organizationId: 'org-1' },
    ]);
  });

  it('cancels a foreign-scope card before the channel pass, even when it fails', async () => {
    _setStoredContextReaderForTests(() => ({ kind: 'account', ctx: CTX }));
    mocks.ensureAndroidNotificationChannels.mockResolvedValue(false);
    mocks.getStoredSessionCards.mockReturnValue([
      { sessionId: 'session-7', userId: 'user-1', organizationId: null, approvalKey: null },
    ]);

    // The channel pass failed, so the follow set is still unknown.
    await expect(restoreFollowedSessionCardsFromStorage()).resolves.toBe(false);

    // The card another scope left behind is pruned even though the channels could
    // not be created: reconciliation owns the cards, the channel pass only the post.
    expect(mocks.dismissSessionCard).toHaveBeenCalledWith('session-7');
    expect(mocks.pruneSessionCards).toHaveBeenCalledWith([]);
    expect(mocks.ensureAndroidNotificationChannels).toHaveBeenCalledTimes(1);
    expect(mocks.dismissSessionCard.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.ensureAndroidNotificationChannels.mock.invocationCallOrder[0] ??
        Number.POSITIVE_INFINITY
    );
  });

  it('restores a same-scope card only once the channel pass succeeded', async () => {
    _setStoredContextReaderForTests(() => ({ kind: 'account', ctx: CTX }));
    const own = [
      { sessionId: 'session-1', userId: 'user-1', organizationId: 'org-1', approvalKey: null },
    ];
    mocks.getStoredSessionCards.mockReturnValue(own);
    mocks.ensureAndroidNotificationChannels.mockResolvedValue(false);

    // The follow set is still empty, so the result must not claim it is known: a
    // headless push would release a token for a session this device does follow.
    await expect(restoreFollowedSessionCardsFromStorage()).resolves.toBe(false);

    // A card restored before its channel existed would be posted into nothing and
    // never reposted once creation succeeded.
    expect(mocks.restoreSessionCard).not.toHaveBeenCalled();
    expect(mocks.dismissSessionCard).not.toHaveBeenCalledWith('session-1');

    // The next launch reconciles again, and now the card is restored.
    mocks.ensureAndroidNotificationChannels.mockResolvedValue(true);
    await expect(restoreFollowedSessionCardsFromStorage()).resolves.toBe(true);

    expect(mocks.restoreSessionCard).toHaveBeenCalledWith('session-1');
    expect(mocks.ensureAndroidNotificationChannels.mock.invocationCallOrder[1]).toBeLessThan(
      mocks.restoreSessionCard.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
  });
});
