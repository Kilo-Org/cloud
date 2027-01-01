import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetUnregisterSessionForTests,
  deleteActivityTokens,
  noteObservedRegistration,
  observedRegistrationVersions,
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

  it('keeps tokens and records when continuation stops before lookup', async () => {
    lookup.mockResolvedValue({ activity: [row('ses_1', '1')] });
    const recorded = new Set([TOKEN]);

    const result = await deleteActivityTokens([TOKEN], 'auth', [recorded], undefined, () => false);

    expect(result).toEqual([TOKEN]);
    expect(lookup).not.toHaveBeenCalled();
    expect(unregister).not.toHaveBeenCalled();
    expect(recorded).toEqual(new Set([TOKEN]));
  });

  it('keeps tokens and records when continuation stops after lookup', async () => {
    let checks = 0;
    lookup.mockImplementation(async () => {
      await Promise.resolve();
      return { activity: [row('ses_1', '1')] };
    });
    const recorded = new Set([TOKEN]);

    const result = await deleteActivityTokens([TOKEN], 'auth', [recorded], undefined, () => {
      checks += 1;
      return checks === 1;
    });

    expect(result).toEqual([TOKEN]);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(unregister).not.toHaveBeenCalled();
    expect(recorded).toEqual(new Set([TOKEN]));
  });

  it('keeps observations and records when continuation stops after unregister resolves', async () => {
    noteObservedRegistration(TOKEN, 'ses_1', { id: 'row-ses_1', updatedAt: '1' });
    let checks = 0;
    const recorded = new Set([TOKEN]);

    const result = await deleteActivityTokens([TOKEN], 'auth', [recorded], 'ses_1', () => {
      checks += 1;
      return checks === 1;
    });

    expect(result).toEqual([TOKEN]);
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(recorded).toEqual(new Set([TOKEN]));
    expect(observedRegistrationVersions([TOKEN])).toEqual([
      { token: TOKEN, sessionId: 'ses_1', id: 'row-ses_1', updatedAt: '1' },
    ]);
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
