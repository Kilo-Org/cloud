import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  journal: vi.fn(),
  open: vi.fn(),
  settle: vi.fn(),
  lookup: vi.fn(),
  unregisterPush: vi.fn(),
  unregisterActivity: vi.fn(),
  unregisterTokens: vi.fn(),
}));

vi.mock('@kilocode/event-service', () => ({
  CONTROL_PLANE_DEADLINE_MS: 1000,
  withDeadline: (_ms: number, run: (signal: AbortSignal) => Promise<void>) =>
    run(new AbortController().signal),
}));
vi.mock('@/lib/glanceable/sink-registry', () => ({
  getGlanceableDelivery: () => ({ unregisterTokens: mocks.unregisterTokens }),
}));
vi.mock('@/lib/notifications', () => ({
  emitNotificationTokenUpdated: vi.fn(),
  getDevicePushTokenOutcome: () => Promise.resolve({ kind: 'token', token: 'expo-token' }),
}));
vi.mock('./push-registration-queue', () => ({
  readRecordedInstallationPushToken: () => Promise.resolve(null),
  retirePushRegistration: (run: () => Promise<void>) => run(),
}));
vi.mock('./delivery-journal', () => ({
  journalDeliveryVersions: mocks.journal,
  settleDeliveryVersions: mocks.settle,
  openDeliveryLookups: mocks.open,
}));
vi.mock('./uts-reconnect', () => ({
  createDeliveryRetirementClient: () => ({
    lookupDeliveryRegistrations: { query: mocks.lookup },
    unregisterPushToken: { mutate: mocks.unregisterPush },
    unregisterActivityToken: { mutate: mocks.unregisterActivity },
  }),
}));

// eslint-disable-next-line import/first -- the module under test loads after its mocks
import { retireManagedDelivery, retireSignedOutDelivery } from './managed-delivery-retirement';

const PUSH = { id: 'push', updatedAt: 'push-v1' };
const ACTIVITY = { id: 'row', updatedAt: 'row-v1', token: 'activity-token', sessionId: null };

function retirement(journal: Parameters<typeof retireManagedDelivery>[0]['journal'], lookups: boolean) {
  return {
    userId: 'u1',
    getToken: () => 'delivery-token',
    assertCurrent: vi.fn(),
    restoreUsing: vi.fn(),
    journal,
    lookups,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.order.length = 0;
  mocks.journal.mockImplementation(async (_userId: string, update: { resolves?: string }) => {
    await Promise.resolve();
    mocks.order.push(`journal:${update.resolves}`);
  });
  mocks.settle.mockResolvedValue(undefined);
  mocks.lookup.mockImplementation(async (input: { expoToken?: string }) => {
    await Promise.resolve();
    mocks.order.push('lookup');
    return input.expoToken === undefined
      ? { expo: null, activity: [ACTIVITY] }
      : { expo: PUSH, activity: [] };
  });
  mocks.unregisterPush.mockImplementation(async () => {
    await Promise.resolve();
    mocks.order.push('push');
    return { success: true, pendingRegistrationIds: [] };
  });
  mocks.unregisterActivity.mockImplementation(async () => {
    await Promise.resolve();
    mocks.order.push('activity');
    return { success: true, pendingRegistrationIds: [] };
  });
  mocks.unregisterTokens.mockImplementation(
    async (
      _lifetime: string,
      _token: undefined,
      attempt: { deleteTokens: (tokens: string[], dispatched: Set<string>) => Promise<void> }
    ) => {
      await attempt.deleteTokens(['activity-token'], new Set());
      return { ok: true, tokens: [] };
    }
  );
});

describe('retireManagedDelivery', () => {
  it('a sign-out resolves its lookups into journaled versions before any retire is sent', async () => {
    await retireManagedDelivery(
      retirement({ expoLookup: true, activityLookup: true, expo: [], activity: [] }, true)
    );

    expect(mocks.journal).toHaveBeenCalledWith('u1', { expo: [PUSH], resolves: 'expo' });
    expect(mocks.journal).toHaveBeenCalledWith('u1', {
      activity: [ACTIVITY],
      resolves: 'activity',
    });
    expect(mocks.order.indexOf('journal:expo')).toBeGreaterThanOrEqual(0);
    expect(mocks.order.indexOf('journal:expo')).toBeLessThan(mocks.order.indexOf('push'));
    expect(mocks.order.indexOf('journal:activity')).toBeGreaterThanOrEqual(0);
    expect(mocks.order.indexOf('journal:activity')).toBeLessThan(
      mocks.order.indexOf('activity')
    );
    expect(mocks.settle).toHaveBeenCalledWith('u1', { expo: [PUSH] });
    expect(mocks.settle).toHaveBeenCalledWith('u1', { activity: [ACTIVITY] });
  });

  it('a later replay retires only the journaled versions and leaves the lookups for a start', async () => {
    await retireManagedDelivery(
      retirement(
        { expoLookup: true, activityLookup: true, expo: [PUSH], activity: [ACTIVITY] },
        false
      )
    );

    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.unregisterTokens).not.toHaveBeenCalled();
    expect(mocks.journal).not.toHaveBeenCalled();
    expect(mocks.unregisterPush).toHaveBeenCalledWith(
      { registration: PUSH },
      expect.anything()
    );
    expect(mocks.unregisterActivity).toHaveBeenCalledWith(
      { registrations: [{ id: 'row', updatedAt: 'row-v1' }] },
      expect.anything()
    );
  });

  it('keeps a journaled version the server did not retire', async () => {
    mocks.unregisterPush.mockResolvedValue({ success: false, pendingRegistrationIds: ['push'] });
    mocks.unregisterActivity.mockResolvedValue({
      success: false,
      pendingRegistrationIds: ['row'],
    });

    await retireManagedDelivery(retirement({ expo: [PUSH], activity: [ACTIVITY] }, false));

    expect(mocks.settle).not.toHaveBeenCalledWith('u1', { expo: [PUSH] });
    expect(mocks.settle).toHaveBeenCalledWith('u1', { activity: [] });
  });

  it('sends no retire when the journal cannot hold what a lookup observed', async () => {
    mocks.journal.mockRejectedValue(new Error('keychain locked'));

    await expect(
      retireManagedDelivery(
        retirement({ expoLookup: true, activityLookup: true, expo: [], activity: [] }, true)
      )
    ).rejects.toThrow('keychain locked');
    expect(mocks.unregisterPush).not.toHaveBeenCalled();
    expect(mocks.unregisterActivity).not.toHaveBeenCalled();
  });
});

describe('retireSignedOutDelivery', () => {
  const owner = { userId: 'u1', getToken: () => 'delivery-token', assertCurrent: vi.fn() };

  it('owes the lookups in the journal before it looks anything up', async () => {
    mocks.open.mockImplementation(async () => {
      await Promise.resolve();
      mocks.order.push('open');
      return { expoLookup: true, activityLookup: true, expo: [], activity: [] };
    });

    await retireSignedOutDelivery(owner);

    expect(mocks.open).toHaveBeenCalledWith('u1');
    expect(mocks.order[0]).toBe('open');
    expect(mocks.order).toEqual(expect.arrayContaining(['lookup', 'push', 'activity']));
  });

  it('sends nothing and never rejects when the journal cannot be written', async () => {
    mocks.open.mockRejectedValue(new Error('keychain locked'));

    await expect(retireSignedOutDelivery(owner)).resolves.toBeUndefined();
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.unregisterPush).not.toHaveBeenCalled();
  });
});
