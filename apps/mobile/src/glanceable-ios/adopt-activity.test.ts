import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type GlanceableAgentsSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';

import { type SessionRestoreScope, type SessionRestoreScopeReader } from './session-follow-restore';

const mocks = vi.hoisted(() => ({
  sweepStrayActivities: vi.fn(),
  adoptNativeActivity: vi.fn(),
  getLastGlanceableSnapshot: vi.fn<() => GlanceableAgentsSnapshot | null>(),
  restorePersistedGlanceable: vi.fn().mockResolvedValue(undefined),
  getItemAsync: vi.fn<(key: string) => Promise<string | null>>(),
  restoreFollowedSessionCards: vi.fn<(read: SessionRestoreScopeReader) => Promise<void>>(),
}));

// The adoption hands the token to the delivery; that native graph is never
// needed here.
vi.mock('@/lib/glanceable/delivery-registration', () => ({}));
vi.mock('expo-secure-store', () => ({ getItemAsync: mocks.getItemAsync }));
vi.mock('@/lib/glanceable/persist', () => ({
  getLastGlanceableSnapshot: mocks.getLastGlanceableSnapshot,
  getGlanceableSnapshotForSignedInScope: mocks.getLastGlanceableSnapshot,
  restorePersistedGlanceable: mocks.restorePersistedGlanceable,
}));
vi.mock('./ios-sink', () => ({
  adoptNativeActivity: mocks.adoptNativeActivity,
  sweepStrayActivities: mocks.sweepStrayActivities,
}));
vi.mock('./session-follow-restore', () => ({
  restoreFollowedSessionCards: mocks.restoreFollowedSessionCards,
}));

const { adoptPushStartedActivity, restoreStoredSessionCards } = await import('./adopt-activity');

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
  mocks.getLastGlanceableSnapshot.mockReturnValue(null);
  mocks.getItemAsync.mockResolvedValue('stored-legacy-token');
  mocks.restorePersistedGlanceable.mockResolvedValue(undefined);
});

describe('adoptPushStartedActivity', () => {
  it('sweeps the surface at launch even when nothing can be adopted', async () => {
    await adoptPushStartedActivity();

    expect(mocks.restorePersistedGlanceable).toHaveBeenCalledTimes(1);
    expect(mocks.sweepStrayActivities).toHaveBeenCalledTimes(1);
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('never rebuilds cards from a stored legacy credential', async () => {
    await adoptPushStartedActivity();
    expect(await restoredScope()).toEqual({ kind: 'signedOut' });

    await restoreStoredSessionCards();
    expect(await restoredScope()).toEqual({ kind: 'signedOut' });
    expect(mocks.getItemAsync).not.toHaveBeenCalled();
  });

  it('adopts no card for a stored legacy credential, even with a snapshot', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);

    await adoptPushStartedActivity();

    expect(mocks.sweepStrayActivities).toHaveBeenCalledTimes(1);
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
    expect(await restoredScope()).toEqual({ kind: 'signedOut' });
    expect(mocks.getItemAsync).not.toHaveBeenCalled();
  });
});
