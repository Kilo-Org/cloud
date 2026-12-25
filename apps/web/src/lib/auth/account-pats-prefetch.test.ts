import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { CredentialRow } from '@kilocode/web-shared/lib/uts-bff/credential-wire';

const mockListPatsForRender =
  jest.fn<(options: { signal?: AbortSignal }) => Promise<CredentialRow[] | null>>();

jest.mock('@kilocode/web-shared/lib/uts-bff/credential-management', () => ({
  listPatsForRender: mockListPatsForRender,
}));

const ROW: CredentialRow = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Laptop',
  org: null,
  scope: 'kilo-gateway:inference',
  last_four: 'abcd',
  expires_at: '2027-01-01T00:00:00Z',
  last_used_at: null,
};

const options = {
  userId: 'user-1',
  auth: { user: { id: 'user-1' } },
  sessionRef: 'session-reference',
  cookieHeader: null,
};

describe('prefetchAccountPats', () => {
  afterEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  it('aborts the losing list and returns null after the timeout', async () => {
    jest.useFakeTimers();
    const { prefetchAccountPats } = await import('./account-pats-prefetch');
    const pending = Promise.withResolvers<CredentialRow[] | null>();
    let receivedSignal: AbortSignal | undefined;
    mockListPatsForRender.mockImplementation(({ signal }) => {
      receivedSignal = signal;
      return pending.promise;
    });

    const prefetch = prefetchAccountPats({ ...options, timeoutMs: 1500 });
    await jest.advanceTimersByTimeAsync(1500);

    await expect(prefetch).resolves.toBeNull();
    expect(receivedSignal?.aborted).toBe(true);
    pending.resolve([ROW]);
  });

  it('returns the listed rows and clears its timer', async () => {
    jest.useFakeTimers();
    const { prefetchAccountPats } = await import('./account-pats-prefetch');
    let receivedSignal: AbortSignal | undefined;
    mockListPatsForRender.mockImplementation(async ({ signal }) => {
      receivedSignal = signal;
      return [ROW];
    });

    await expect(prefetchAccountPats(options)).resolves.toEqual({
      keys: [ROW],
      fetchedAt: expect.any(Number),
    });
    expect(receivedSignal?.aborted).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('returns null when the list rejects', async () => {
    const { prefetchAccountPats } = await import('./account-pats-prefetch');
    mockListPatsForRender.mockRejectedValue(new Error('unavailable'));
    await expect(prefetchAccountPats(options)).resolves.toBeNull();
  });

  it('skips the list without a session reference', async () => {
    const { prefetchAccountPats } = await import('./account-pats-prefetch');
    await expect(prefetchAccountPats({ ...options, sessionRef: null })).resolves.toBeNull();
    expect(mockListPatsForRender).not.toHaveBeenCalled();
  });
});
