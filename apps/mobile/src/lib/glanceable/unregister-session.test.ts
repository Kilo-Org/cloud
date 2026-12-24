import { beforeEach, describe, expect, it, vi } from 'vitest';

const trpcMock = vi.hoisted(() => ({
  unregisterActivityToken: { mutate: vi.fn() },
  lookupDeliveryRegistrations: { query: vi.fn() },
}));

/* eslint-disable import/first */
vi.mock('@/lib/trpc', () => ({
  trpcClient: { user: trpcMock },
}));
vi.mock('@/lib/auth/uts-api', () => ({
  kiloApiAccessToken: vi.fn(),
}));
vi.mock('@/lib/auth/uts-config', () => ({
  PROFILE_SCOPE: 'profile',
}));
vi.mock('@/lib/auth/trpc-unauthorized', () => ({
  isUnauthorizedTrpcError: () => false,
}));

import {
  _resetUnregisterSessionForTests,
  deleteActivityTokens,
  noteObservedRegistration,
  observedRegistrationVersions,
} from './unregister-session';
/* eslint-enable import/first */

const TOKEN = 'ExponentPushToken[shared]';

function serverRows(rows: { id: string; updatedAt: string; sessionId?: string | null }[]) {
  return {
    expo: null,
    activity: rows.map(row => ({
      token: TOKEN,
      sessionId: row.sessionId ?? null,
      id: row.id,
      updatedAt: row.updatedAt,
    })),
  };
}

describe('deleteActivityTokens', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetUnregisterSessionForTests();
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue(serverRows([]));
    trpcMock.unregisterActivityToken.mutate.mockResolvedValue({ success: true });
  });

  it('looks up every server registration on scope teardown even when a version is observed', async () => {
    noteObservedRegistration(TOKEN, undefined, { id: 'reg-aggregate', updatedAt: '1' });
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue(
      serverRows([
        { id: 'reg-aggregate', updatedAt: '1', sessionId: null },
        { id: 'reg-session', updatedAt: '2', sessionId: 'session-1' },
      ])
    );
    const records = [new Set([TOKEN])];

    const failed = await deleteActivityTokens([TOKEN], 'access-1', records);

    expect(failed).toEqual([]);
    expect(trpcMock.lookupDeliveryRegistrations.query).toHaveBeenCalledWith({
      activityTokens: [TOKEN],
    });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
      registrations: [
        { id: 'reg-aggregate', updatedAt: '1' },
        { id: 'reg-session', updatedAt: '2' },
      ],
    });
    expect(records[0]?.has(TOKEN)).toBe(false);
    expect(observedRegistrationVersions([TOKEN])).toEqual([]);
  });

  it('uses the exact in-memory observation for a single-session delete and leaves other sessions intact', async () => {
    noteObservedRegistration(TOKEN, 'session-1', { id: 'reg-session-1', updatedAt: '1' });
    noteObservedRegistration(TOKEN, 'session-2', { id: 'reg-session-2', updatedAt: '2' });
    const records = [new Set([TOKEN])];

    const failed = await deleteActivityTokens([TOKEN], 'access-1', records, 'session-1');

    expect(failed).toEqual([]);
    expect(trpcMock.lookupDeliveryRegistrations.query).not.toHaveBeenCalled();
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
      registrations: [{ id: 'reg-session-1', updatedAt: '1' }],
    });
    expect(observedRegistrationVersions([TOKEN])).toEqual([
      { token: TOKEN, sessionId: 'session-2', id: 'reg-session-2', updatedAt: '2' },
    ]);
  });

  it('filters a single-session lookup fallback to that session row', async () => {
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue(
      serverRows([
        { id: 'reg-aggregate', updatedAt: '1', sessionId: null },
        { id: 'reg-session-1', updatedAt: '2', sessionId: 'session-1' },
        { id: 'reg-session-2', updatedAt: '3', sessionId: 'session-2' },
      ])
    );
    const records = [new Set([TOKEN])];

    const failed = await deleteActivityTokens([TOKEN], 'access-1', records, 'session-1');

    expect(failed).toEqual([]);
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
      registrations: [{ id: 'reg-session-1', updatedAt: '2' }],
    });
  });

  it('forgets observations and clears record sets when the server holds no matching row', async () => {
    noteObservedRegistration(TOKEN, undefined, { id: 'reg-aggregate', updatedAt: '1' });
    const records = [new Set([TOKEN])];

    const failed = await deleteActivityTokens([TOKEN], 'access-1', records);

    expect(failed).toEqual([]);
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
    expect(records[0]?.has(TOKEN)).toBe(false);
    expect(observedRegistrationVersions([TOKEN])).toEqual([]);
  });

  it('keeps the token and its observation when the lookup fails', async () => {
    noteObservedRegistration(TOKEN, undefined, { id: 'reg-aggregate', updatedAt: '1' });
    trpcMock.lookupDeliveryRegistrations.query.mockRejectedValue(new Error('network'));
    const records = [new Set([TOKEN])];

    const failed = await deleteActivityTokens([TOKEN], 'access-1', records);

    expect(failed).toEqual([TOKEN]);
    expect(records[0]?.has(TOKEN)).toBe(true);
    expect(observedRegistrationVersions([TOKEN])).toEqual([
      { token: TOKEN, sessionId: null, id: 'reg-aggregate', updatedAt: '1' },
    ]);
  });

  it('keeps the token when the server reports the versioned delete did not succeed', async () => {
    noteObservedRegistration(TOKEN, undefined, { id: 'reg-aggregate', updatedAt: '1' });
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue(
      serverRows([{ id: 'reg-aggregate', updatedAt: '1', sessionId: null }])
    );
    trpcMock.unregisterActivityToken.mutate.mockResolvedValue({ success: false });
    const records = [new Set([TOKEN])];

    const failed = await deleteActivityTokens([TOKEN], 'access-1', records);

    expect(failed).toEqual([TOKEN]);
    expect(records[0]?.has(TOKEN)).toBe(true);
    expect(observedRegistrationVersions([TOKEN])).toEqual([
      { token: TOKEN, sessionId: null, id: 'reg-aggregate', updatedAt: '1' },
    ]);
  });
});
