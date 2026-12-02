import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildOpaqueScopeKey,
  type GlanceableAgentsSnapshot,
} from '@kilocode/app-shared/glanceable-agents-snapshot';

import { type ManagedAuthOwner } from '@/lib/auth/managed-owner';
import { type readOrganizationForReconnect } from '@/lib/glanceable/scope';
import { type SessionRestoreScope, type SessionRestoreScopeReader } from './session-follow-restore';

const mocks = vi.hoisted(() => {
  const auth: { owner: ManagedAuthOwner } = { owner: { kind: 'unresolved' } };
  return {
    auth,
    endImmediate: vi.fn(),
    isGlanceableRestoreUnavailable: vi.fn<() => boolean>(),
    readOrganization: vi.fn<typeof readOrganizationForReconnect>(),
    sweepStrayActivities: vi.fn(),
    getLastGlanceableSnapshot: vi.fn<() => GlanceableAgentsSnapshot | null>(),
    restorePersistedGlanceable: vi.fn().mockResolvedValue(undefined),
    restoreFollowedSessionCards: vi.fn<(read: SessionRestoreScopeReader) => Promise<void>>(),
  };
});

// The adoption hands the token to the delivery; that native graph is never
// needed here.
vi.mock('@/lib/glanceable/delivery-registration', () => ({}));
vi.mock('@/lib/auth/managed-owner', () => ({ getManagedAuthOwner: () => mocks.auth.owner }));
vi.mock('@/lib/glanceable/live-activity-switch', () => ({ getLiveActivityEnabled: () => true }));
vi.mock('@/lib/glanceable/scope', () => ({ readOrganizationForReconnect: mocks.readOrganization }));
vi.mock('@/lib/glanceable/persist', () => ({
  getLastGlanceableSnapshot: mocks.getLastGlanceableSnapshot,
  isGlanceableRestoreSettled: () => true,
  isGlanceableRestoreUnavailable: mocks.isGlanceableRestoreUnavailable,
  restorePersistedGlanceable: mocks.restorePersistedGlanceable,
}));
vi.mock('./ios-sink', () => ({
  iosSink: { endImmediate: mocks.endImmediate },
  sweepStrayActivities: mocks.sweepStrayActivities,
}));
vi.mock('./session-follow-restore', () => ({
  restoreFollowedSessionCards: mocks.restoreFollowedSessionCards,
}));

const { adoptPushStartedActivity } = await import('./adopt-activity');

const SNAPSHOT = { status: 'happy', scopeKey: 'scope' } as unknown as GlanceableAgentsSnapshot;

/** The scope the restore would read, through the reader the call received. */
function restoredScope(): Promise<SessionRestoreScope | undefined> {
  const read = mocks.restoreFollowedSessionCards.mock.lastCall?.[0];
  if (read === undefined) {
    return Promise.resolve(undefined);
  }
  return read();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.owner = { kind: 'unresolved' };
  mocks.isGlanceableRestoreUnavailable.mockReturnValue(false);
  mocks.readOrganization.mockResolvedValue({ status: 'value', value: null, isCurrent: () => true });
  mocks.restoreFollowedSessionCards.mockReset();
  mocks.getLastGlanceableSnapshot.mockReturnValue(null);
  mocks.restorePersistedGlanceable.mockResolvedValue(undefined);
});

describe('managed Live Activity restore', () => {
  it('preserves existing cards while an incumbent or a grant is still unverified', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);

    await adoptPushStartedActivity();

    expect(mocks.restoreFollowedSessionCards).not.toHaveBeenCalled();
    expect(mocks.sweepStrayActivities).not.toHaveBeenCalled();
    expect(mocks.endImmediate).not.toHaveBeenCalled();
  });

  it('hands off the matching snapshot and the account scope after confirmation', async () => {
    const ctx = { userId: 'managed-user', organizationId: null };
    const snapshot = { ...SNAPSHOT, scopeKey: buildOpaqueScopeKey(ctx) };
    mocks.getLastGlanceableSnapshot.mockReturnValue(snapshot);
    mocks.auth.owner = { kind: 'account', userId: ctx.userId, epoch: 3 };

    await adoptPushStartedActivity();

    expect(await restoredScope()).toMatchObject({ kind: 'account', ctx });
    expect(mocks.sweepStrayActivities).toHaveBeenCalledWith({ snapshot, ctx });
  });

  it('retires an aggregate snapshot belonging to another scope without adopting its token', async () => {
    const ctx = { userId: 'managed-user', organizationId: null };
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    mocks.auth.owner = { kind: 'account', userId: ctx.userId, epoch: 3 };

    await adoptPushStartedActivity();

    expect(mocks.sweepStrayActivities).toHaveBeenCalledWith({ snapshot: null, ctx });
  });

  it('does not sweep cards while the organization is unreadable', async () => {
    mocks.auth.owner = { kind: 'account', userId: 'managed-user', epoch: 3 };
    mocks.readOrganization.mockResolvedValueOnce({ status: 'unreadable', isCurrent: () => true });

    await adoptPushStartedActivity();

    expect(mocks.restoreFollowedSessionCards).not.toHaveBeenCalled();
    expect(mocks.sweepStrayActivities).not.toHaveBeenCalled();
    expect(mocks.endImmediate).not.toHaveBeenCalled();
  });

  it('preserves the aggregate card if the snapshot could not be read', async () => {
    mocks.auth.owner = { kind: 'account', userId: 'managed-user', epoch: 3 };
    mocks.isGlanceableRestoreUnavailable.mockReturnValue(true);

    await adoptPushStartedActivity();

    expect(mocks.sweepStrayActivities).not.toHaveBeenCalled();
    expect(mocks.endImmediate).not.toHaveBeenCalled();
  });

  it('ends cards on a confirmed managed sign-out even if the snapshot is unavailable', async () => {
    mocks.auth.owner = { kind: 'signedOut' };
    mocks.isGlanceableRestoreUnavailable.mockReturnValue(true);

    await adoptPushStartedActivity();

    expect(await restoredScope()).toMatchObject({ kind: 'signedOut' });
    expect(mocks.endImmediate).toHaveBeenCalledTimes(1);
  });

  it('does not sweep for an account replaced during the organization read', async () => {
    mocks.auth.owner = { kind: 'account', userId: 'managed-user', epoch: 3 };
    mocks.readOrganization.mockImplementationOnce(async () => {
      await Promise.resolve();
      mocks.auth.owner = { kind: 'account', userId: 'another-user', epoch: 4 };
      return { status: 'value', value: null, isCurrent: () => true };
    });

    await adoptPushStartedActivity();

    expect(mocks.restoreFollowedSessionCards).not.toHaveBeenCalled();
    expect(mocks.sweepStrayActivities).not.toHaveBeenCalled();
    expect(mocks.endImmediate).not.toHaveBeenCalled();
  });
});
