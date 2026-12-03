import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  record: null as Record<string, unknown> | null,
  readRecord: vi.fn(),
  writeRecord: vi.fn(),
}));

vi.mock('./uts-grant-store', () => ({
  readRecord: store.readRecord,
  writeRecord: store.writeRecord,
}));

// eslint-disable-next-line import/first -- the module under test loads after its mocks
import { journalDeliveryVersions } from './delivery-journal';

const grant = { kind: 'grant', key: 'key', refreshToken: 'refresh', boundUserId: 'u1' };
const activity = (id: string, updatedAt: string) => ({ id, updatedAt, token: `token-${id}` });

describe('journalDeliveryVersions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.record = { ...grant };
    store.readRecord.mockImplementation(async () => {
      await Promise.resolve();
      return store.record;
    });
    store.writeRecord.mockImplementation(async (record: Record<string, unknown>) => {
      await Promise.resolve();
      store.record = record;
    });
  });

  it('opens a journal that owes only the given versions', async () => {
    // A lookup row also names its session; the journal keeps only the version.
    const observed = { ...activity('a', '1'), sessionId: 's' };
    await expect(journalDeliveryVersions('u1', { activity: [observed] })).resolves.toBe(true);

    expect(store.record).toEqual({
      ...grant,
      deliveryCleanup: { expo: null, activity: [activity('a', '1')] },
    });
  });

  it('keeps the version first journaled for a row and appends new rows', async () => {
    store.record = { ...grant, deliveryCleanup: { expo: null, activity: [activity('a', '1')] } };

    await journalDeliveryVersions('u1', { activity: [activity('a', '2'), activity('b', '3')] });
    await journalDeliveryVersions('u1', { expo: { id: 'p', updatedAt: '4' } });

    expect(store.record).toEqual({
      ...grant,
      deliveryCleanup: {
        expo: { id: 'p', updatedAt: '4' },
        activity: [activity('a', '1'), activity('b', '3')],
      },
    });
  });

  it('refuses another account grant and a journal still retiring the whole scope', async () => {
    store.record = { ...grant, boundUserId: 'u2' };
    await expect(journalDeliveryVersions('u1', { activity: [activity('a', '1')] })).resolves.toBe(
      false
    );

    store.record = { ...grant, deliveryCleanup: {} };
    await expect(journalDeliveryVersions('u1', { activity: [activity('a', '1')] })).resolves.toBe(
      false
    );
    await expect(
      journalDeliveryVersions('u1', { expo: { id: 'p', updatedAt: '1' } })
    ).resolves.toBe(false);
    expect(store.writeRecord).not.toHaveBeenCalled();
  });
});
