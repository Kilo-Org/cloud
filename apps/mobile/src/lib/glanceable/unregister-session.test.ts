import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetUnregisterSessionForTests,
  deleteActivityTokens,
  noteObservedRegistration,
} from './unregister-session';

const { lookup, unregister } = vi.hoisted(() => ({
  lookup: vi.fn<(input: { activityTokens: string[] }) => Promise<unknown>>(),
  unregister:
    vi.fn<
      (input: {
        registrations: unknown[];
      }) => Promise<{ success: boolean; pendingRegistrationIds?: string[] }>
    >(),
}));

vi.mock('@/lib/auth/uts-api', () => ({ kiloApiAccessToken: vi.fn() }));
vi.mock('@/lib/auth/trpc-unauthorized', () => ({ isUnauthorizedTrpcError: () => false }));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    user: {
      lookupDeliveryRegistrations: { query: lookup },
      unregisterActivityToken: { mutate: unregister },
    },
  },
}));

const TOKEN = 'device-token';

function row(sessionId: string, updatedAt: string) {
  return { id: `row-${sessionId}`, updatedAt, token: TOKEN, sessionId };
}

beforeEach(() => {
  _resetUnregisterSessionForTests();
  lookup.mockReset();
  unregister.mockReset().mockResolvedValue({ success: true });
});

describe('deleteActivityTokens', () => {
  it('reads the current version again after the server refused the observed one', async () => {
    noteObservedRegistration(TOKEN, 'ses_1', { id: 'row-ses_1', updatedAt: '1' });
    unregister.mockResolvedValueOnce({ success: false });
    lookup.mockResolvedValue({ activity: [row('ses_1', '2')] });

    await expect(deleteActivityTokens([TOKEN], 'auth', [], 'ses_1')).resolves.toEqual([TOKEN]);
    await expect(deleteActivityTokens([TOKEN], 'auth', [], 'ses_1')).resolves.toEqual([]);

    expect(unregister.mock.calls.map(([input]) => input.registrations)).toEqual([
      [{ id: 'row-ses_1', updatedAt: '1' }],
      [{ id: 'row-ses_1', updatedAt: '2' }],
    ]);
  });

  it('retires every session row of a token, including one this process never observed', async () => {
    noteObservedRegistration(TOKEN, 'ses_1', { id: 'row-ses_1', updatedAt: '1' });
    lookup.mockResolvedValue({ activity: [row('ses_1', '1'), row('ses_2', '1')] });
    const recorded = new Set([TOKEN]);

    await expect(deleteActivityTokens([TOKEN], 'auth', [recorded])).resolves.toEqual([]);

    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [
        { id: 'row-ses_1', updatedAt: '1' },
        { id: 'row-ses_2', updatedAt: '1' },
      ],
    });
    expect(recorded.size).toBe(0);
  });

  it('issues no request when there are no tokens', async () => {
    await expect(deleteActivityTokens([], 'auth', [])).resolves.toEqual([]);

    expect(lookup).not.toHaveBeenCalled();
    expect(unregister).not.toHaveBeenCalled();
  });

  it('batches lookups by 100 and retires tokens the server no longer holds', async () => {
    const tokens = Array.from({ length: 101 }, (_value, index) => `token-${index}`);
    const recorded = new Set(tokens);
    lookup.mockResolvedValue({ activity: [] });

    await expect(deleteActivityTokens(tokens, 'auth', [recorded], 'ses_1')).resolves.toEqual([]);

    expect(lookup.mock.calls.map(([input]) => input.activityTokens)).toEqual([
      tokens.slice(0, 100),
      tokens.slice(100),
    ]);
    expect(unregister).not.toHaveBeenCalled();
    expect(recorded.size).toBe(0);
  });

  it('batches lookups for unobserved tokens and retires registrations together', async () => {
    noteObservedRegistration('observed', 'ses_1', { id: 'row-observed', updatedAt: '1' });
    lookup.mockResolvedValue({
      activity: [
        { id: 'row-a', updatedAt: '1', token: 'token-a', sessionId: 'ses_1' },
        { id: 'row-b', updatedAt: '1', token: 'token-b', sessionId: 'ses_1' },
      ],
    });
    const recorded = new Set(['token-a', 'observed', 'token-b']);

    await expect(
      deleteActivityTokens(['token-a', 'observed', 'token-b'], 'auth', [recorded], 'ses_1')
    ).resolves.toEqual([]);

    expect(lookup).toHaveBeenCalledExactlyOnceWith({ activityTokens: ['token-a', 'token-b'] });
    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [
        { id: 'row-a', updatedAt: '1' },
        { id: 'row-observed', updatedAt: '1' },
        { id: 'row-b', updatedAt: '1' },
      ],
    });
    expect([...recorded]).toEqual([]);
  });

  it('filters lookup rows by session and maps canonical tokens back to their input', async () => {
    const upper = 'ABCDEF0123456789ABCDEF0123456789';
    const lower = upper.toLowerCase();
    lookup.mockResolvedValue({
      activity: [
        { id: 'row-other', updatedAt: '1', token: lower, sessionId: 'ses_other' },
        { id: 'row-mine', updatedAt: '1', token: lower, sessionId: 'ses_1' },
      ],
    });

    await expect(deleteActivityTokens([upper], 'auth', [], 'ses_1')).resolves.toEqual([]);

    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'row-mine', updatedAt: '1' }],
    });
  });

  it('deduplicates one row across case-variant spellings and retains every owner on failure', async () => {
    const upper = 'ABCDEF0123456789ABCDEF0123456789';
    const lower = upper.toLowerCase();
    const recorded = new Set([upper, lower]);
    lookup.mockResolvedValue({
      activity: [{ id: 'row-shared', updatedAt: '1', token: lower, sessionId: 'ses_1' }],
    });
    unregister.mockResolvedValueOnce({
      success: false,
      pendingRegistrationIds: ['row-shared'],
    });

    await expect(
      deleteActivityTokens([upper, lower], 'auth', [recorded], 'ses_1')
    ).resolves.toEqual([upper, lower]);

    expect(lookup).toHaveBeenCalledExactlyOnceWith({ activityTokens: [upper] });
    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'row-shared', updatedAt: '1' }],
    });
    expect([...recorded]).toEqual([upper, lower]);
  });

  it('prefers the freshly looked-up version when case-variant spellings name the same row', async () => {
    const upper = 'ABCDEF0123456789ABCDEF0123456789';
    const lower = upper.toLowerCase();
    const recorded = new Set([upper, lower]);
    noteObservedRegistration(upper, 'ses_1', { id: 'row-shared', updatedAt: '1' });
    lookup.mockResolvedValue({
      activity: [{ id: 'row-shared', updatedAt: '2', token: lower, sessionId: 'ses_1' }],
    });

    await expect(
      deleteActivityTokens([upper, lower], 'auth', [recorded], 'ses_1')
    ).resolves.toEqual([]);

    expect(lookup).toHaveBeenCalledExactlyOnceWith({ activityTokens: [lower] });
    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'row-shared', updatedAt: '2' }],
    });
    expect(recorded.size).toBe(0);
  });

  it('keeps the newer observed version when a stale lookup answers an older one', async () => {
    const upper = 'ABCDEF0123456789ABCDEF0123456789';
    const lower = upper.toLowerCase();
    const recorded = new Set([upper, lower]);
    noteObservedRegistration(upper, 'ses_1', { id: 'row-shared', updatedAt: '3' });
    lookup.mockResolvedValue({
      activity: [{ id: 'row-shared', updatedAt: '2', token: lower, sessionId: 'ses_1' }],
    });

    await expect(
      deleteActivityTokens([upper, lower], 'auth', [recorded], 'ses_1')
    ).resolves.toEqual([]);

    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'row-shared', updatedAt: '3' }],
    });
    expect(recorded.size).toBe(0);
  });

  it('filters invalid tokens out of the lookup batch and keeps only them for retry', async () => {
    const tooLong = 'a'.repeat(1025);
    const recorded = new Set(['', tooLong, 'token-ok']);
    lookup.mockResolvedValue({
      activity: [{ id: 'row-ok', updatedAt: '1', token: 'token-ok', sessionId: 'ses_1' }],
    });

    await expect(
      deleteActivityTokens(['', tooLong, 'token-ok'], 'auth', [recorded], 'ses_1')
    ).resolves.toEqual(['', tooLong]);

    expect(lookup).toHaveBeenCalledExactlyOnceWith({ activityTokens: ['token-ok'] });
    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'row-ok', updatedAt: '1' }],
    });
    expect([...recorded]).toEqual(['', tooLong]);
  });

  it('batches unregisters by 200 registrations', async () => {
    const tokens = Array.from({ length: 201 }, (_value, index) => `observed-${index}`);
    for (const token of tokens) {
      noteObservedRegistration(token, 'ses_1', { id: `row-${token}`, updatedAt: '1' });
    }

    await expect(deleteActivityTokens(tokens, 'auth', [], 'ses_1')).resolves.toEqual([]);

    expect(unregister).toHaveBeenCalledTimes(2);
    expect(
      unregister.mock.calls.map(([input]) => (input.registrations as unknown[]).length)
    ).toEqual([200, 1]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('keeps only tokens with pending registrations after a partial failure', async () => {
    noteObservedRegistration('token-a', 'ses_1', { id: 'row-a', updatedAt: '1' });
    noteObservedRegistration('token-b', 'ses_1', { id: 'row-b', updatedAt: '1' });
    const recorded = new Set(['token-a', 'token-b']);
    unregister.mockResolvedValueOnce({
      success: false,
      pendingRegistrationIds: ['row-b'],
    });

    await expect(
      deleteActivityTokens(['token-a', 'token-b'], 'auth', [recorded], 'ses_1')
    ).resolves.toEqual(['token-b']);

    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [
        { id: 'row-a', updatedAt: '1' },
        { id: 'row-b', updatedAt: '1' },
      ],
    });
    expect([...recorded]).toEqual(['token-b']);
  });

  it('keeps every token when a refusal names pending ids that match no registration', async () => {
    noteObservedRegistration('token-a', 'ses_1', { id: 'row-a', updatedAt: '1' });
    noteObservedRegistration('token-b', 'ses_1', { id: 'row-b', updatedAt: '1' });
    const recorded = new Set(['token-a', 'token-b']);
    unregister.mockResolvedValueOnce({
      success: false,
      pendingRegistrationIds: ['row-elsewhere'],
    });

    await expect(
      deleteActivityTokens(['token-a', 'token-b'], 'auth', [recorded], 'ses_1')
    ).resolves.toEqual(['token-a', 'token-b']);

    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [
        { id: 'row-a', updatedAt: '1' },
        { id: 'row-b', updatedAt: '1' },
      ],
    });
    expect([...recorded]).toEqual(['token-a', 'token-b']);
  });

  it('keeps every token in the batch when a refusal omits pending registrations', async () => {
    noteObservedRegistration('token-a', 'ses_1', { id: 'row-a', updatedAt: '1' });
    noteObservedRegistration('token-b', 'ses_1', { id: 'row-b', updatedAt: '1' });
    const recorded = new Set(['token-a', 'token-b']);
    unregister.mockResolvedValueOnce({ success: false });

    await expect(
      deleteActivityTokens(['token-a', 'token-b'], 'auth', [recorded], 'ses_1')
    ).resolves.toEqual(['token-a', 'token-b']);
    expect([...recorded]).toEqual(['token-a', 'token-b']);

    lookup.mockResolvedValue({
      activity: [
        { id: 'row-a', updatedAt: '2', token: 'token-a', sessionId: 'ses_1' },
        { id: 'row-b', updatedAt: '2', token: 'token-b', sessionId: 'ses_1' },
      ],
    });
    await expect(
      deleteActivityTokens(['token-a', 'token-b'], 'auth', [recorded], 'ses_1')
    ).resolves.toEqual([]);
    expect(lookup).toHaveBeenCalledWith({ activityTokens: ['token-a', 'token-b'] });
    expect(unregister).toHaveBeenLastCalledWith({
      registrations: [
        { id: 'row-a', updatedAt: '2' },
        { id: 'row-b', updatedAt: '2' },
      ],
    });
  });

  it('retains and returns the whole chunk when a lookup batch throws', async () => {
    const recorded = new Set(['token-a', 'token-b']);
    lookup.mockRejectedValueOnce(new Error('lookup failed'));

    await expect(deleteActivityTokens(['token-a', 'token-b'], 'auth', [recorded])).resolves.toEqual(
      ['token-a', 'token-b']
    );

    expect(unregister).not.toHaveBeenCalled();
    expect([...recorded]).toEqual(['token-a', 'token-b']);
  });

  it('retains and returns the whole chunk when an unregister batch throws', async () => {
    const recorded = new Set(['token-a', 'token-b']);
    lookup.mockResolvedValueOnce({
      activity: [
        { id: 'row-a', updatedAt: '1', token: 'token-a', sessionId: null },
        { id: 'row-b', updatedAt: '1', token: 'token-b', sessionId: null },
      ],
    });
    unregister.mockRejectedValueOnce(new Error('delete failed'));

    await expect(deleteActivityTokens(['token-a', 'token-b'], 'auth', [recorded])).resolves.toEqual(
      ['token-a', 'token-b']
    );

    expect(lookup).toHaveBeenCalledExactlyOnceWith({ activityTokens: ['token-a', 'token-b'] });
    expect([...recorded]).toEqual(['token-a', 'token-b']);
  });
});
