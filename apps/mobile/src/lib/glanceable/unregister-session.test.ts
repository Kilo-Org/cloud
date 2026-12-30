import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetUnregisterSessionForTests,
  deleteActivityTokens,
  deleteSessionActivityTokens,
  noteObservedRegistration,
} from './unregister-session';

const { lookup, unregister } = vi.hoisted(() => ({
  lookup: vi.fn<(input: { activityTokens: string[] }) => Promise<unknown>>(),
  unregister: vi.fn<
    (input: { registrations: unknown[] }) => Promise<{
      success: boolean;
      pendingRegistrationIds?: string[];
    }>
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

function rowFor(token: string, sessionId: string | null, updatedAt: string) {
  return { id: `row-${token}-${sessionId ?? ''}`, updatedAt, token, sessionId };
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

  it('batches multi-token lookups and deletes into single array requests', async () => {
    const tokens = ['token-a', 'token-b'];
    lookup.mockResolvedValue({
      activity: [rowFor('token-a', null, '1'), rowFor('token-b', null, '1')],
    });
    const recorded = new Set(tokens);
    const other = new Set(['token-b', 'keep']);

    await expect(deleteActivityTokens(tokens, 'auth', [recorded, other])).resolves.toEqual([]);

    expect(lookup).toHaveBeenCalledExactlyOnceWith({ activityTokens: tokens });
    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [
        { id: 'row-token-a-', updatedAt: '1' },
        { id: 'row-token-b-', updatedAt: '1' },
      ],
    });
    expect(recorded.size).toBe(0);
    expect(other).toEqual(new Set(['keep']));
  });

  it('retains only the tokens owning pending registration ids', async () => {
    const tokens = ['ok-token', 'pending-token'];
    lookup.mockResolvedValue({
      activity: [rowFor('ok-token', null, '1'), rowFor('pending-token', null, '1')],
    });
    unregister.mockResolvedValue({
      success: false,
      pendingRegistrationIds: ['row-pending-token-'],
    });
    const recorded = new Set(tokens);

    await expect(deleteActivityTokens(tokens, 'auth', [recorded])).resolves.toEqual([
      'pending-token',
    ]);

    expect(recorded).toEqual(new Set(['pending-token']));
  });

  it('associates case-insensitive APNs aliases with one deduplicated registration', async () => {
    const lower = 'a'.repeat(64);
    const upper = lower.toUpperCase();
    lookup.mockResolvedValue({
      activity: [
        {
          id: 'row-apns',
          updatedAt: '1',
          token: lower,
          sessionId: null,
        },
      ],
    });
    const record = new Set([lower, upper]);
    const records = [record];

    await expect(deleteActivityTokens([lower, upper], 'auth', records)).resolves.toEqual([]);

    expect(lookup).toHaveBeenCalledExactlyOnceWith({ activityTokens: [lower, upper] });
    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'row-apns', updatedAt: '1' }],
    });
    expect(record.size).toBe(0);
  });

  it('splits lookups at 100 tokens and unregisters at 200 registrations', async () => {
    const tokens = Array.from({ length: 201 }, (_, index) => `token-${index}`);
    lookup.mockImplementation(({ activityTokens }: { activityTokens: string[] }) =>
      Promise.resolve({
        activity: activityTokens.map(token => rowFor(token, null, '1')),
      })
    );
    const recorded = new Set(tokens);

    await expect(deleteActivityTokens(tokens, 'auth', [recorded])).resolves.toEqual([]);

    expect(lookup.mock.calls.map(([input]) => input.activityTokens.length)).toEqual([100, 100, 1]);
    expect(unregister.mock.calls.map(([input]) => input.registrations.length)).toEqual([200, 1]);
    expect(recorded.size).toBe(0);
  });

  it('keeps a token with more than 200 rows outstanding until every chunk succeeds', async () => {
    const token = 'many-rows';
    lookup.mockResolvedValue({
      activity: Array.from({ length: 201 }, (_, index) => ({
        id: `row-${index}`,
        updatedAt: '1',
        token,
        sessionId: null,
      })),
    });
    unregister.mockResolvedValueOnce({ success: true }).mockRejectedValueOnce(new Error('network'));
    const recorded = new Set([token]);

    await expect(deleteActivityTokens([token], 'auth', [recorded])).resolves.toEqual([token]);

    expect(unregister.mock.calls.map(([input]) => input.registrations.length)).toEqual([200, 1]);
    expect(recorded).toEqual(new Set([token]));
  });
});

describe('deleteSessionActivityTokens', () => {
  it('deletes only the exact session row and leaves the aggregate and other sessions alone', async () => {
    lookup.mockResolvedValue({
      activity: [
        rowFor(TOKEN, null, '1'),
        rowFor(TOKEN, 'ses_1', '1'),
        rowFor(TOKEN, 'ses_2', '1'),
      ],
    });
    const recorded = new Set([TOKEN]);

    await expect(
      deleteSessionActivityTokens([{ token: TOKEN, sessionId: 'ses_1' }], 'auth', [recorded])
    ).resolves.toEqual([]);

    expect(lookup).toHaveBeenCalledExactlyOnceWith({ activityTokens: [TOKEN] });
    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: `row-${TOKEN}-ses_1`, updatedAt: '1' }],
    });
    // The aggregate row and the other session still share this token.
    expect(recorded).toEqual(new Set([TOKEN]));
  });

  it('batches several sessions sharing one device token into one lookup and one delete', async () => {
    lookup.mockResolvedValue({
      activity: [
        rowFor(TOKEN, null, '1'),
        rowFor(TOKEN, 'ses_1', '1'),
        rowFor(TOKEN, 'ses_2', '1'),
        rowFor(TOKEN, 'ses_3', '1'),
        rowFor(TOKEN, 'ses_9', '1'),
      ],
    });
    const recorded = new Set([TOKEN]);

    await expect(
      deleteSessionActivityTokens(
        [
          { token: TOKEN, sessionId: 'ses_1' },
          { token: TOKEN, sessionId: 'ses_2' },
          { token: TOKEN, sessionId: 'ses_3' },
        ],
        'auth',
        [recorded]
      )
    ).resolves.toEqual([]);

    expect(lookup).toHaveBeenCalledExactlyOnceWith({ activityTokens: [TOKEN] });
    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [
        { id: `row-${TOKEN}-ses_1`, updatedAt: '1' },
        { id: `row-${TOKEN}-ses_2`, updatedAt: '1' },
        { id: `row-${TOKEN}-ses_3`, updatedAt: '1' },
      ],
    });
    // The aggregate row and the still-followed session-9 keep the token tracked.
    expect(recorded).toEqual(new Set([TOKEN]));
  });

  it('reports only the failed target pair and keeps its token recorded', async () => {
    lookup.mockResolvedValue({
      activity: [rowFor(TOKEN, 'ses_1', '1'), rowFor(TOKEN, 'ses_2', '1')],
    });
    unregister.mockResolvedValueOnce({
      success: false,
      pendingRegistrationIds: [`row-${TOKEN}-ses_1`],
    });
    const recorded = new Set([TOKEN]);

    await expect(
      deleteSessionActivityTokens(
        [
          { token: TOKEN, sessionId: 'ses_1' },
          { token: TOKEN, sessionId: 'ses_2' },
        ],
        'auth',
        [recorded]
      )
    ).resolves.toEqual([{ token: TOKEN, sessionId: 'ses_1' }]);

    expect(recorded).toEqual(new Set([TOKEN]));
  });

  it('treats a missing row as already retired without sending a delete', async () => {
    lookup.mockResolvedValue({ activity: [] });
    const recorded = new Set([TOKEN]);

    await expect(
      deleteSessionActivityTokens([{ token: TOKEN, sessionId: 'ses_1' }], 'auth', [recorded])
    ).resolves.toEqual([]);

    expect(unregister).not.toHaveBeenCalled();
    expect(recorded.size).toBe(0);
  });

  it('matches case-insensitive APNs token aliases for the requested session', async () => {
    const lower = 'a'.repeat(64);
    const upper = lower.toUpperCase();
    lookup.mockResolvedValue({
      activity: [{ id: 'row-apns-ses_1', updatedAt: '1', token: lower, sessionId: 'ses_1' }],
    });
    const recorded = new Set([upper]);

    await expect(
      deleteSessionActivityTokens([{ token: upper, sessionId: 'ses_1' }], 'auth', [recorded])
    ).resolves.toEqual([]);

    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'row-apns-ses_1', updatedAt: '1' }],
    });
    expect(recorded.size).toBe(0);
  });

  it('forgets conflicting observations so the next attempt re-reads current versions', async () => {
    noteObservedRegistration(TOKEN, 'ses_1', { id: 'row-shared', updatedAt: '1' });
    noteObservedRegistration(TOKEN, 'ses_2', { id: 'row-shared', updatedAt: '2' });
    const targets = [
      { token: TOKEN, sessionId: 'ses_1' },
      { token: TOKEN, sessionId: 'ses_2' },
    ];
    const recorded = new Set([TOKEN]);

    await expect(deleteSessionActivityTokens(targets, 'auth', [recorded])).resolves.toEqual(
      targets
    );
    expect(lookup).not.toHaveBeenCalled();
    expect(unregister).not.toHaveBeenCalled();

    lookup.mockResolvedValueOnce({
      activity: [rowFor(TOKEN, 'ses_1', '3'), rowFor(TOKEN, 'ses_2', '3')],
    });
    await expect(deleteSessionActivityTokens(targets, 'auth', [recorded])).resolves.toEqual([]);

    expect(lookup).toHaveBeenCalledExactlyOnceWith({ activityTokens: [TOKEN] });
    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [
        { id: `row-${TOKEN}-ses_1`, updatedAt: '3' },
        { id: `row-${TOKEN}-ses_2`, updatedAt: '3' },
      ],
    });
  });

  it('verifies an observed-only delete and drops the token once no rows remain', async () => {
    noteObservedRegistration(TOKEN, 'ses_1', { id: 'row-ses_1', updatedAt: '1' });
    lookup.mockResolvedValueOnce({ activity: [] });
    const recorded = new Set([TOKEN]);

    await expect(
      deleteSessionActivityTokens([{ token: TOKEN, sessionId: 'ses_1' }], 'auth', [recorded])
    ).resolves.toEqual([]);

    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'row-ses_1', updatedAt: '1' }],
    });
    expect(lookup).toHaveBeenCalledExactlyOnceWith({ activityTokens: [TOKEN] });
    expect(recorded.size).toBe(0);
  });

  it('keeps an observed-only token recorded while another row still shares it', async () => {
    noteObservedRegistration(TOKEN, 'ses_1', { id: 'row-ses_1', updatedAt: '1' });
    lookup.mockResolvedValueOnce({ activity: [rowFor(TOKEN, null, '1')] });
    const recorded = new Set([TOKEN]);

    await expect(
      deleteSessionActivityTokens([{ token: TOKEN, sessionId: 'ses_1' }], 'auth', [recorded])
    ).resolves.toEqual([]);

    expect(recorded).toEqual(new Set([TOKEN]));
  });
});
