import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetUnregisterSessionForTests,
  deleteActivityTokens,
  noteObservedRegistration,
} from './unregister-session';

const { lookup, unregister } = vi.hoisted(() => ({
  lookup: vi.fn<(input: { activityTokens: string[] }) => Promise<unknown>>(),
  unregister: vi.fn<(input: { registrations: unknown[] }) => Promise<{ success: boolean }>>(),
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
});
