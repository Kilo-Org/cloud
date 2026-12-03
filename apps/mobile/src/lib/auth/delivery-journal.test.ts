import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  value: null as string | null,
  readDeliveryJournalValue: vi.fn(),
  writeDeliveryJournalValue: vi.fn(),
}));

vi.mock('./uts-grant-store', () => ({
  readDeliveryJournalValue: store.readDeliveryJournalValue,
  writeDeliveryJournalValue: store.writeDeliveryJournalValue,
}));

/* eslint-disable import/first */
import {
  journalDeliveryVersions,
  openDeliveryLookups,
  readDeliveryJournal,
  settleDeliveryVersions,
} from './delivery-journal';
/* eslint-enable import/first */

const activity = (id: string, updatedAt: string) => ({ id, updatedAt, token: `token-${id}` });
const stored = () => (store.value === null ? null : (JSON.parse(store.value) as unknown));

describe('delivery journal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.value = null;
    store.readDeliveryJournalValue.mockImplementation(async () => {
      await Promise.resolve();
      return store.value;
    });
    store.writeDeliveryJournalValue.mockImplementation(async (value: string | null) => {
      await Promise.resolve();
      store.value = value;
    });
  });

  it('holds each account its own exact versions and never a bare token', async () => {
    // A lookup row also names its session; the journal keeps only the version.
    const observed = { ...activity('a', '1'), sessionId: 's' };
    await journalDeliveryVersions('u1', { activity: [observed] });
    await journalDeliveryVersions('u2', { expo: [{ id: 'p', updatedAt: '4' }] });
    await journalDeliveryVersions('u1', { activity: [activity('a', '1'), activity('a', '2')] });

    expect(stored()).toEqual({
      u1: { expo: [], activity: [activity('a', '1'), activity('a', '2')] },
      u2: { expo: [{ id: 'p', updatedAt: '4' }], activity: [] },
    });
  });

  it('keeps an append made while a replay settles, and drops only what the replay completed', async () => {
    await journalDeliveryVersions('u1', { activity: [activity('a', '1'), activity('b', '1')] });

    await Promise.all([
      settleDeliveryVersions('u1', { activity: [activity('a', '1')] }),
      journalDeliveryVersions('u1', { activity: [activity('c', '1')] }),
      settleDeliveryVersions('u1', { activity: [{ id: 'b', updatedAt: '0' }] }),
    ]);

    await expect(readDeliveryJournal('u1')).resolves.toEqual({
      expo: [],
      activity: [activity('b', '1'), activity('c', '1')],
    });
  });

  it('owes lookups until the observed versions resolve them, then forgets a settled account', async () => {
    await openDeliveryLookups('u1');
    expect(stored()).toEqual({
      u1: { expoLookup: true, activityLookup: true, expo: [], activity: [] },
    });

    await journalDeliveryVersions('u1', { expo: [], resolves: 'expo' });
    await journalDeliveryVersions('u1', { activity: [activity('a', '1')], resolves: 'activity' });
    expect(stored()).toEqual({ u1: { expo: [], activity: [activity('a', '1')] } });

    await settleDeliveryVersions('u1', { activity: [activity('a', '1')] });
    expect(store.value).toBeNull();
  });

  it('rejects when the journal cannot be written, so the caller sends nothing', async () => {
    store.writeDeliveryJournalValue.mockRejectedValueOnce(new Error('keychain locked'));

    await expect(
      journalDeliveryVersions('u1', { activity: [activity('a', '1')] })
    ).rejects.toThrow('keychain locked');
    await expect(readDeliveryJournal('u1')).resolves.toBeUndefined();
  });

  it('reads a payload this build cannot parse as owing nothing', async () => {
    store.value = '{"u1":{"activity":"token-only"}}';

    await expect(readDeliveryJournal('u1')).resolves.toBeUndefined();
    await journalDeliveryVersions('u1', { activity: [activity('a', '1')] });
    expect(stored()).toEqual({ u1: { expo: [], activity: [activity('a', '1')] } });
  });
});
