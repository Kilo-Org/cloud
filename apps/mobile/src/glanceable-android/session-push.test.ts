import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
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
  dismissFinishedSessionCard,
  endAllSessionCards,
  followSession,
  isSessionFollowed,
  restoreFollowedSessionCards,
  syncFollowedSessionCards,
} from './session-follow';

const mocks = vi.hoisted(() => ({
  postSessionCard: vi.fn(),
  dismissSessionCard: vi.fn(),
  clearSessionApproval: vi.fn(),
  pruneSessionCards: vi.fn(),
  restoreSessionCard: vi.fn(),
  getStoredSessionCards: vi.fn<() => unknown[]>(() => []),
  registerAndroidSessionToken: vi.fn(),
  registerAndroidSessionTokens: vi.fn(),
  releaseAndroidSessionToken: vi.fn(async () => {
    await Promise.resolve();
  }),
  retryAndroidSessionTokens: vi.fn(async () => {
    await Promise.resolve();
  }),
  setAndroidSessionScope: vi.fn(),
  runGlanceableApprove: vi.fn(),
}));

vi.mock('./session-notification', () => ({
  postSessionCard: mocks.postSessionCard,
  dismissSessionCard: mocks.dismissSessionCard,
  clearSessionApproval: mocks.clearSessionApproval,
  pruneSessionCards: mocks.pruneSessionCards,
  restoreSessionCard: mocks.restoreSessionCard,
  getStoredSessionCards: mocks.getStoredSessionCards,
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

// The card builder reads the app's locale through the widget copy module, which
// loads the native localization runtime; the assertions below read the copy off
// the native post arguments instead.
vi.mock('./count-format', () => ({
  formatGlanceableClock: (at: string) => at.slice(11, 16),
  formatGlanceableCount: String,
}));

const NOW = Date.parse('2026-10-12T10:00:00.000Z');
const CTX = { userId: 'user-1', organizationId: 'org-1' };
const RUNNING = {
  id: 'session-1',
  title: 'Migrate the billing webhooks',
  status: 'busy',
  statusUpdatedAt: '2026-10-12T09:48:00.000Z',
};
const OTHER_CTX = { userId: 'user-2', organizationId: 'org-2' };

function permissionUpdate(approvalKey: string, updatedAt: string, title = RUNNING.title) {
  return {
    sessionId: 'session-1',
    title,
    statusKind: 'needsInput' as const,
    statusSince: '2026-10-12T09:55:00.000Z',
    scheduledAt: null,
    awaitingPermission: true,
    approvalKey,
    permissionCommand: 'pnpm test',
    updatedAt,
  };
}

/** The card the module last handed to the native post. */
function lastCard(): Record<string, unknown> {
  const call = mocks.postSessionCard.mock.calls.at(-1);
  return (call?.[0] ?? {}) as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getStoredSessionCards.mockReturnValue([]);
  _resetSessionFollowForTests();
  _resetLiveActivitySwitchForTests();
  setLiveActivityEnabledValue(true);
  setNotificationPermissionGrantedValue(true);
});

describe('dismissFinishedSessionCard', () => {
  it('cancels a finished card and keeps a live one', () => {
    followSession(RUNNING, CTX, NOW);
    mocks.dismissSessionCard.mockClear();

    dismissFinishedSessionCard('session-1');
    expect(mocks.dismissSessionCard).not.toHaveBeenCalled();

    syncFollowedSessionCards([{ ...RUNNING, status: 'idle' }], NOW + 1);
    mocks.dismissSessionCard.mockClear();
    dismissFinishedSessionCard('session-1');
    expect(mocks.dismissSessionCard).toHaveBeenCalledWith('session-1');
  });
});

describe('approveFollowedSession', () => {
  it('drops Approve from the card once the request is answered', async () => {
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'approved' });
    followSession({ ...RUNNING, status: 'permission' }, CTX, NOW);
    await applySessionLiveUpdate('update', {
      sessionId: 'session-1',
      title: 'Migrate the billing webhooks',
      statusKind: 'needsInput',
      statusSince: '2026-10-12T09:55:00.000Z',
      scheduledAt: null,
      awaitingPermission: true,
      approvalKey: 'c'.repeat(64),
      permissionCommand: 'pnpm test',
      updatedAt: '2026-10-12T10:01:00.000Z',
    });
    expect(lastCard()).toMatchObject({ approveLabel: 'Approve' });
    mocks.postSessionCard.mockClear();

    await expect(approveFollowedSession('session-1', 'c'.repeat(64))).resolves.toBe(true);

    expect(mocks.runGlanceableApprove).toHaveBeenCalledWith(
      expect.objectContaining({
        target: {
          kiloSessionId: 'session-1',
          organizationId: 'org-1',
          approvalKey: 'c'.repeat(64),
        },
      })
    );
    expect(lastCard()).toMatchObject({ approveLabel: null, approvalKey: null });
  });

  it('never forwards the card fallback clock as the server raise time', async () => {
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'approved' });
    /* A row from an old payload has no `statusUpdatedAt`, so the card's
       `statusSince` is the device clock at follow time. Forwarding it as a
       server raise would name a raise the server never sent; the ack must stay
       status-only instead. */
    followSession(
      { id: 'session-1', title: 'Migrate the billing webhooks', status: 'permission' },
      CTX,
      NOW
    );
    expect(lastCard()).toMatchObject({ sessionId: 'session-1', approvalKey: null });
    await applySessionLiveUpdate('update', {
      sessionId: 'session-1',
      title: 'Migrate the billing webhooks',
      statusKind: 'needsInput',
      statusSince: new Date(NOW).toISOString(),
      scheduledAt: null,
      awaitingPermission: true,
      approvalKey: 'e'.repeat(64),
      permissionCommand: 'pnpm test',
      updatedAt: '2026-10-12T10:01:00.000Z',
    });

    await expect(approveFollowedSession('session-1', 'e'.repeat(64))).resolves.toBe(true);

    expect(mocks.runGlanceableApprove).toHaveBeenCalledWith(
      expect.objectContaining({
        target: {
          kiloSessionId: 'session-1',
          organizationId: 'org-1',
          approvalKey: 'e'.repeat(64),
        },
      })
    );
  });

  it('refuses approval for a live request whose card did not show the full command', async () => {
    const approvalKey = 'c'.repeat(64);
    followSession({ ...RUNNING, status: 'permission' }, CTX, NOW);
    await applySessionLiveUpdate('update', {
      sessionId: 'session-1',
      title: 'Migrate the billing webhooks',
      statusKind: 'needsInput',
      statusSince: '2026-10-12T09:55:00.000Z',
      scheduledAt: null,
      awaitingPermission: true,
      approvalKey,
      permissionCommand: 'pnpm test…',
      updatedAt: '2026-10-12T10:01:00.000Z',
    });
    expect(lastCard()).toMatchObject({ approveLabel: null, approvalKey: null });

    await expect(approveFollowedSession('session-1', approvalKey)).resolves.toBe(false);
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
  });

  it('refuses approval from a card action that names a different request', async () => {
    const approvalKey = 'c'.repeat(64);
    followSession({ ...RUNNING, status: 'permission' }, CTX, NOW);
    await applySessionLiveUpdate(
      'update',
      permissionUpdate(approvalKey, '2026-10-12T10:01:00.000Z')
    );
    expect(lastCard()).toMatchObject({ approveLabel: 'Approve', approvalKey });

    await expect(approveFollowedSession('session-1', 'd'.repeat(64))).resolves.toBe(false);
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
  });

  it('leaves the card asking when the request is retryable', async () => {
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'retryable' });
    followSession({ ...RUNNING, status: 'permission' }, CTX, NOW);

    await expect(approveFollowedSession('session-1', 'd'.repeat(64))).resolves.toBe(false);
    expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
  });

  it('ignores an approval that resolves after the cards were ended', async () => {
    const approvalKey = 'a'.repeat(64);
    followSession({ ...RUNNING, status: 'permission' }, CTX, NOW);
    await applySessionLiveUpdate(
      'update',
      permissionUpdate(approvalKey, '2026-10-12T10:01:00.000Z')
    );
    const deferred = Promise.withResolvers<{ kind: 'approved' }>();
    mocks.runGlanceableApprove.mockReturnValueOnce(deferred.promise);

    const pending = approveFollowedSession('session-1', approvalKey);
    endAllSessionCards();
    mocks.postSessionCard.mockClear();
    mocks.clearSessionApproval.mockClear();
    deferred.resolve({ kind: 'approved' });

    await expect(pending).resolves.toBe(false);
    expect(isSessionFollowed('session-1')).toBe(false);
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
  });

  it('ignores an approval for a restored card that resolves after the cards were ended', async () => {
    const approvalKey = 'a'.repeat(64);
    mocks.getStoredSessionCards.mockReturnValue([
      {
        sessionId: 'session-1',
        userId: 'user-1',
        organizationId: 'org-1',
        approvalKey,
        approveCommandShown: true,
      },
    ]);
    restoreFollowedSessionCards(CTX);
    const deferred = Promise.withResolvers<{ kind: 'approved' }>();
    mocks.runGlanceableApprove.mockReturnValueOnce(deferred.promise);

    const pending = approveFollowedSession('session-1', approvalKey);
    endAllSessionCards();
    mocks.postSessionCard.mockClear();
    mocks.clearSessionApproval.mockClear();
    deferred.resolve({ kind: 'approved' });

    await expect(pending).resolves.toBe(false);
    expect(isSessionFollowed('session-1')).toBe(false);
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
  });

  it('ignores an approval that resolves after the session was re-followed under another scope', async () => {
    const approvalKey = 'a'.repeat(64);
    followSession({ ...RUNNING, status: 'permission' }, CTX, NOW);
    await applySessionLiveUpdate(
      'update',
      permissionUpdate(approvalKey, '2026-10-12T10:01:00.000Z')
    );
    const deferred = Promise.withResolvers<{ kind: 'approved' }>();
    mocks.runGlanceableApprove.mockReturnValueOnce(deferred.promise);

    const pending = approveFollowedSession('session-1', approvalKey);
    endAllSessionCards();
    followSession({ ...RUNNING, title: 'Another account session' }, OTHER_CTX, NOW);
    mocks.postSessionCard.mockClear();
    deferred.resolve({ kind: 'approved' });

    await expect(pending).resolves.toBe(false);
    expect(isSessionFollowed('session-1')).toBe(true);
    expect(_peekFollowedContentForTests('session-1')).toMatchObject({
      title: 'Another account session',
    });
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
  });

  it('ignores an approval that resolves after the session was re-followed in the same scope', async () => {
    const approvalKey = 'a'.repeat(64);
    followSession({ ...RUNNING, status: 'permission' }, CTX, NOW);
    await applySessionLiveUpdate(
      'update',
      permissionUpdate(approvalKey, '2026-10-12T10:01:00.000Z')
    );
    const deferred = Promise.withResolvers<{ kind: 'approved' }>();
    mocks.runGlanceableApprove.mockReturnValueOnce(deferred.promise);

    const pending = approveFollowedSession('session-1', approvalKey);
    endAllSessionCards();
    followSession({ ...RUNNING, title: 'Fresh follow' }, CTX, NOW);
    mocks.postSessionCard.mockClear();
    deferred.resolve({ kind: 'approved' });

    await expect(pending).resolves.toBe(false);
    expect(isSessionFollowed('session-1')).toBe(true);
    expect(_peekFollowedContentForTests('session-1')).toMatchObject({ title: 'Fresh follow' });
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
  });

  it('ignores an approval that resolves after the auth epoch changed', async () => {
    const approvalKey = 'a'.repeat(64);
    followSession({ ...RUNNING, status: 'permission' }, CTX, NOW);
    await applySessionLiveUpdate(
      'update',
      permissionUpdate(approvalKey, '2026-10-12T10:01:00.000Z')
    );
    const deferred = Promise.withResolvers<{ kind: 'approved' }>();
    mocks.runGlanceableApprove.mockReturnValueOnce(deferred.promise);

    const pending = approveFollowedSession('session-1', approvalKey);
    bumpAuthEpoch();
    mocks.postSessionCard.mockClear();
    mocks.clearSessionApproval.mockClear();
    deferred.resolve({ kind: 'approved' });

    await expect(pending).resolves.toBe(false);
    expect(_peekFollowedContentForTests('session-1')).toMatchObject({
      awaitingPermission: true,
      approvalKey,
    });
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
  });

  it('preserves newer pushed content and a newer ask while recording the answered key', async () => {
    const approvalKey = 'a'.repeat(64);
    const newerKey = 'b'.repeat(64);
    followSession({ ...RUNNING, status: 'permission' }, CTX, NOW);
    await applySessionLiveUpdate(
      'update',
      permissionUpdate(approvalKey, '2026-10-12T10:01:00.000Z')
    );
    const deferred = Promise.withResolvers<{ kind: 'approved' }>();
    mocks.runGlanceableApprove.mockReturnValueOnce(deferred.promise);

    const pending = approveFollowedSession('session-1', approvalKey);
    await applySessionLiveUpdate(
      'update',
      permissionUpdate(newerKey, '2026-10-12T10:02:00.000Z', 'Newer title')
    );
    mocks.postSessionCard.mockClear();
    deferred.resolve({ kind: 'approved' });

    await expect(pending).resolves.toBe(true);
    expect(_peekFollowedContentForTests('session-1')).toMatchObject({
      title: 'Newer title',
      awaitingPermission: true,
      approvalKey: newerKey,
    });
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
  });

  it('records the answered key on a restored follow so a tray sync ignores the stale ask', async () => {
    const approvalKey = 'f'.repeat(64);
    mocks.getStoredSessionCards.mockReturnValue([
      {
        sessionId: 'session-1',
        userId: 'user-1',
        organizationId: 'org-1',
        approvalKey,
        approveCommandShown: true,
      },
    ]);
    restoreFollowedSessionCards(CTX);
    mocks.runGlanceableApprove.mockResolvedValueOnce({ kind: 'approved' });

    await expect(approveFollowedSession('session-1', approvalKey)).resolves.toBe(true);
    expect(mocks.clearSessionApproval).toHaveBeenCalledWith('session-1', approvalKey);

    syncFollowedSessionCards([{ ...RUNNING, status: 'permission' }], NOW);
    expect(lastCard()).toMatchObject({ approvalKey: null });
  });

  it('drops the old scope follow identity when a restore carries the same session id', async () => {
    const approvalKey = 'a'.repeat(64);
    followSession({ ...RUNNING, status: 'permission' }, CTX, NOW);
    await applySessionLiveUpdate(
      'update',
      permissionUpdate(approvalKey, '2026-10-12T10:01:00.000Z')
    );
    const deferred = Promise.withResolvers<{ kind: 'approved' }>();
    mocks.runGlanceableApprove.mockReturnValueOnce(deferred.promise);

    const pending = approveFollowedSession('session-1', approvalKey);
    mocks.getStoredSessionCards.mockReturnValue([
      {
        sessionId: 'session-1',
        userId: OTHER_CTX.userId,
        organizationId: OTHER_CTX.organizationId,
        approvalKey,
        approveCommandShown: true,
      },
    ]);
    restoreFollowedSessionCards(OTHER_CTX);
    mocks.postSessionCard.mockClear();
    mocks.clearSessionApproval.mockClear();
    deferred.resolve({ kind: 'approved' });

    await expect(pending).resolves.toBe(false);
    expect(_peekFollowedContentForTests('session-1')).toBeNull();
    expect(mocks.releaseAndroidSessionToken).toHaveBeenCalledWith('session-1');
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(mocks.clearSessionApproval).not.toHaveBeenCalled();
  });
});

describe('applySessionLiveUpdate', () => {
  it('renders an update for a followed session and an end after the window', async () => {
    followSession(RUNNING, CTX, NOW);
    mocks.postSessionCard.mockClear();

    const content = {
      sessionId: 'session-1',
      title: 'Migrate the billing webhooks',
      statusKind: 'idle' as const,
      statusSince: '2026-10-12T10:05:00.000Z',
      scheduledAt: null,
      awaitingPermission: false,
      approvalKey: null,
      updatedAt: '2026-10-12T10:05:00.000Z',
    };
    expect(await applySessionLiveUpdate('end', content, 900_000)).toBe(true);
    expect(mocks.postSessionCard).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('Finished') }),
      900_000
    );
    expect(isSessionFollowed('session-1')).toBe(false);
  });

  it('waits for its own row release before completing a pushed end', async () => {
    followSession(RUNNING, CTX, NOW);
    const release = Promise.withResolvers<undefined>();
    mocks.releaseAndroidSessionToken.mockReturnValueOnce(release.promise);
    let completed = false;
    const ending = (async () => {
      const result = await applySessionLiveUpdate('end', {
        sessionId: 'session-1',
        title: RUNNING.title,
        statusKind: 'idle',
        statusSince: new Date(NOW).toISOString(),
        scheduledAt: null,
        awaitingPermission: false,
        approvalKey: null,
        updatedAt: new Date(NOW).toISOString(),
      });
      completed = true;
      return result;
    })();

    await Promise.resolve();
    expect(isSessionFollowed('session-1')).toBe(false);
    expect(mocks.releaseAndroidSessionToken).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(completed).toBe(false);
    release.resolve(undefined);
    expect(await ending).toBe(true);
  });

  it('cancels at once an end with no window: the session is gone or out of scope', async () => {
    followSession(RUNNING, CTX, NOW);
    mocks.postSessionCard.mockClear();

    expect(
      await applySessionLiveUpdate(
        'end',
        {
          sessionId: 'session-1',
          title: null,
          statusKind: 'idle',
          statusSince: '2026-10-12T10:05:00.000Z',
          scheduledAt: null,
          awaitingPermission: false,
          approvalKey: null,
          updatedAt: '2026-10-12T10:05:00.000Z',
        },
        0
      )
    ).toBe(true);

    // A posted card with no timeout would stay in the shade and in the store.
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(mocks.dismissSessionCard).toHaveBeenCalledWith('session-1');
    expect(isSessionFollowed('session-1')).toBe(false);
  });

  it('shows the wake time of a scheduled card, not the time it was drawn', async () => {
    followSession(RUNNING, CTX, NOW);
    await applySessionLiveUpdate('update', {
      sessionId: 'session-1',
      title: 'Nightly dependency audit',
      statusKind: 'scheduled',
      statusSince: '2026-10-12T09:30:00.000Z',
      scheduledAt: '2026-10-12T11:30:00.000Z',
      awaitingPermission: false,
      approvalKey: null,
      updatedAt: '2026-10-12T10:06:00.000Z',
    });

    expect(lastCard()).toMatchObject({
      whenMs: Date.parse('2026-10-12T11:30:00.000Z'),
      chronometer: false,
    });
  });

  it('shows the time a finished card ended, not the time it was drawn', async () => {
    followSession(RUNNING, CTX, NOW);
    mocks.postSessionCard.mockClear();

    await applySessionLiveUpdate(
      'end',
      {
        sessionId: 'session-1',
        title: 'Migrate the billing webhooks',
        statusKind: 'idle',
        statusSince: '2026-10-12T10:05:00.000Z',
        scheduledAt: null,
        awaitingPermission: false,
        approvalKey: null,
        updatedAt: '2026-10-12T10:05:00.000Z',
      },
      900_000
    );

    expect(lastCard()).toMatchObject({
      whenMs: Date.parse('2026-10-12T10:05:00.000Z'),
      chronometer: false,
    });
  });

  it('ignores a push for a session this device does not follow', async () => {
    expect(
      await applySessionLiveUpdate('update', {
        sessionId: 'session-9',
        title: null,
        statusKind: 'running',
        statusSince: '2026-10-12T10:05:00.000Z',
        scheduledAt: null,
        awaitingPermission: false,
        approvalKey: null,
        updatedAt: '2026-10-12T10:05:00.000Z',
      })
    ).toBe(false);
    expect(mocks.postSessionCard).not.toHaveBeenCalled();
  });

  it('does not let an out-of-order update undo newer content', async () => {
    followSession(RUNNING, CTX, NOW);
    await applySessionLiveUpdate('update', {
      sessionId: 'session-1',
      title: 'Migrate the billing webhooks',
      statusKind: 'needsInput',
      statusSince: '2026-10-12T10:01:00.000Z',
      scheduledAt: null,
      awaitingPermission: true,
      approvalKey: 'a'.repeat(64),
      updatedAt: '2026-10-12T10:01:00.000Z',
    });
    mocks.postSessionCard.mockClear();

    await applySessionLiveUpdate('update', {
      sessionId: 'session-1',
      title: 'Migrate the billing webhooks',
      statusKind: 'running',
      statusSince: '2026-10-12T09:50:00.000Z',
      scheduledAt: null,
      awaitingPermission: false,
      approvalKey: null,
      updatedAt: '2026-10-12T09:58:00.000Z',
    });

    expect(mocks.postSessionCard).not.toHaveBeenCalled();
    expect(
      await applySessionLiveUpdate('update', {
        sessionId: 'session-1',
        title: 'Migrate the billing webhooks',
        statusKind: 'running',
        statusSince: '2026-10-12T10:01:30.000Z',
        scheduledAt: null,
        awaitingPermission: false,
        approvalKey: null,
        updatedAt: '2026-10-12T10:01:30.000Z',
      })
    ).toBe(true);
  });
});
