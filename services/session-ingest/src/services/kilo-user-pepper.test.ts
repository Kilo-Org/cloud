import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const findKiloUserPepper = vi.hoisted(() => vi.fn());
const queryKiloUserPepperWithDeviceSession = vi.hoisted(() => vi.fn());

vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({
  findKiloUserPepper,
  queryKiloUserPepperWithDeviceSession,
}));

const { invalidateKiloUserPepperCache, readKiloUserAuthWithDeviceSession, readKiloUserPepper } =
  await import('./kilo-user-pepper');

const connectionString = 'postgres://test';
const user = 'user-1';
const account = { pepper: 'pepper-current', blocked: false };

/** A failure shaped like Drizzle's wrapper, so the SQL and parameters are in the message. */
function failedQuery(cause: unknown): Error {
  return Object.assign(new Error(`Failed query: select 1\nparams: ${user}`), {
    name: 'DrizzleQueryError',
    cause,
  });
}

function loggedLines(spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
  return spy.mock.calls.map(call => call[0] as Record<string, unknown>);
}

describe('readKiloUserAuthWithDeviceSession', () => {
  const deviceSessionId = '11111111-1111-4111-8111-111111111111';
  const combined = { ...account, deviceSessionActive: true };
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    queryKiloUserPepperWithDeviceSession.mockReset();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([['ECONNRESET'], ['58000']])(
    'repeats a %s transport failure once and admits the second answer',
    async code => {
      queryKiloUserPepperWithDeviceSession
        .mockRejectedValueOnce(failedQuery({ code }))
        .mockResolvedValueOnce(combined);

      await expect(
        readKiloUserAuthWithDeviceSession(connectionString, user, deviceSessionId)
      ).resolves.toEqual(combined);

      expect(queryKiloUserPepperWithDeviceSession).toHaveBeenCalledTimes(2);
      expect(queryKiloUserPepperWithDeviceSession).toHaveBeenNthCalledWith(
        2,
        connectionString,
        user,
        deviceSessionId
      );
      expect(loggedLines(warn)).toEqual([
        expect.objectContaining({
          event: 'db_operation_retry',
          operation: 'kilo_user_pepper_read',
          attempt: 1,
          errorClass: 'DrizzleQueryError',
        }),
      ]);
      expect(error).not.toHaveBeenCalled();
    }
  );

  it('rejects a failure that survives the repeat and reports it once without SQL or parameters', async () => {
    const failure = failedQuery({ code: 'ECONNRESET' });
    queryKiloUserPepperWithDeviceSession.mockRejectedValue(failure);

    await expect(
      readKiloUserAuthWithDeviceSession(connectionString, user, deviceSessionId)
    ).rejects.toBe(failure);

    expect(queryKiloUserPepperWithDeviceSession).toHaveBeenCalledTimes(2);
    expect(loggedLines(error)).toEqual([
      {
        event: 'db_operation_failed',
        operation: 'kilo_user_pepper_read',
        attempt: 2,
        errorClass: 'DrizzleQueryError',
        sqlState: null,
        reason: 'connection_lost',
      },
    ]);
    expect(JSON.stringify([warn.mock.calls, error.mock.calls])).not.toContain(user);
  });

  it('returns a revoked device session unchanged, without a retry', async () => {
    const revoked = { ...account, deviceSessionActive: false };
    queryKiloUserPepperWithDeviceSession.mockResolvedValue(revoked);

    await expect(
      readKiloUserAuthWithDeviceSession(connectionString, user, deviceSessionId)
    ).resolves.toEqual(revoked);

    expect(queryKiloUserPepperWithDeviceSession).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('readKiloUserPepper', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    findKiloUserPepper.mockReset();
    invalidateKiloUserPepperCache();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns the account answer as read, without a retry', async () => {
    findKiloUserPepper.mockResolvedValue(account);

    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(account);

    expect(findKiloUserPepper).toHaveBeenCalledTimes(1);
    expect(findKiloUserPepper).toHaveBeenCalledWith(connectionString, user);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('caches an active account until the TTL expires', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    findKiloUserPepper.mockResolvedValue(account);

    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(account);
    now += 1_999;
    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(account);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(1);

    now += 1;
    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(account);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
  });

  it('does not cache missing, blocked, or failed lookups', async () => {
    const blocked = { pepper: null, blocked: true };
    const failure = failedQuery({ code: '57014' });
    findKiloUserPepper
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(blocked)
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(account);

    await expect(readKiloUserPepper(connectionString, user)).resolves.toBeUndefined();
    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(blocked);
    await expect(readKiloUserPepper(connectionString, user)).rejects.toBe(failure);
    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(account);
    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(account);

    expect(findKiloUserPepper).toHaveBeenCalledTimes(4);
  });

  async function expectInvalidatedInFlightLookupNotCached(invalidate: () => void): Promise<void> {
    let resolveLookup!: (value: typeof account) => void;
    const pendingLookup = new Promise<typeof account>(resolve => {
      resolveLookup = resolve;
    });
    findKiloUserPepper.mockReturnValueOnce(pendingLookup).mockResolvedValueOnce(account);

    const pendingRead = readKiloUserPepper(connectionString, user);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(1);
    invalidate();
    resolveLookup(account);

    await expect(pendingRead).resolves.toEqual(account);
    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(account);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
  }

  it('does not cache an in-flight lookup invalidated for the user while pending', async () => {
    await expectInvalidatedInFlightLookupNotCached(() => invalidateKiloUserPepperCache(user));
  });

  it('does not cache an in-flight lookup cleared globally while pending', async () => {
    await expectInvalidatedInFlightLookupNotCached(() => invalidateKiloUserPepperCache());
  });

  it('coalesces concurrent cold misses into one account lookup', async () => {
    let resolveLookup!: (value: typeof account) => void;
    const pendingLookup = new Promise<typeof account>(resolve => {
      resolveLookup = resolve;
    });
    findKiloUserPepper.mockReturnValueOnce(pendingLookup);

    const first = readKiloUserPepper(connectionString, user);
    const second = readKiloUserPepper(connectionString, user);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(1);

    resolveLookup(account);
    await expect(Promise.all([first, second])).resolves.toEqual([account, account]);
    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(account);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(1);
  });

  it('starts a fresh lookup after invalidation instead of joining the invalidated read', async () => {
    const staleAccount = { pepper: 'pepper-stale', blocked: false };
    const freshAccount = { pepper: 'pepper-fresh', blocked: false };
    let resolveStale!: (value: typeof staleAccount) => void;
    const pendingStale = new Promise<typeof staleAccount>(resolve => {
      resolveStale = resolve;
    });
    findKiloUserPepper.mockReturnValueOnce(pendingStale).mockResolvedValueOnce(freshAccount);

    const staleRead = readKiloUserPepper(connectionString, user);
    invalidateKiloUserPepperCache(user);
    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(freshAccount);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);

    resolveStale(staleAccount);
    await expect(staleRead).resolves.toEqual(staleAccount);
    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(freshAccount);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
  });

  it('propagates a failed shared lookup and cleans up for a later retry', async () => {
    const failure = failedQuery({ code: '57014' });
    findKiloUserPepper.mockRejectedValueOnce(failure).mockResolvedValueOnce(account);

    const first = readKiloUserPepper(connectionString, user);
    const second = readKiloUserPepper(connectionString, user);
    await expect(first).rejects.toBe(failure);
    await expect(second).rejects.toBe(failure);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(1);

    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(account);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
  });

  it('keeps cache entries separate by connection string', async () => {
    findKiloUserPepper.mockResolvedValue(account);

    await expect(readKiloUserPepper('postgres://a', user)).resolves.toEqual(account);
    await expect(readKiloUserPepper('postgres://b', user)).resolves.toEqual(account);
    await expect(readKiloUserPepper('postgres://a', user)).resolves.toEqual(account);

    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
  });

  it('invalidates only the named user and clears all entries when omitted', async () => {
    const otherUser = '00000000-0000-4000-8000-000000000002';
    findKiloUserPepper.mockImplementation(async (_connectionString, userId) => ({
      pepper: `pepper-${userId}`,
      blocked: false,
    }));

    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual({
      pepper: `pepper-${user}`,
      blocked: false,
    });
    await expect(readKiloUserPepper(connectionString, otherUser)).resolves.toEqual({
      pepper: `pepper-${otherUser}`,
      blocked: false,
    });
    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);

    invalidateKiloUserPepperCache(user);
    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual({
      pepper: `pepper-${user}`,
      blocked: false,
    });
    await expect(readKiloUserPepper(connectionString, otherUser)).resolves.toEqual({
      pepper: `pepper-${otherUser}`,
      blocked: false,
    });
    expect(findKiloUserPepper).toHaveBeenCalledTimes(3);

    invalidateKiloUserPepperCache();
    await expect(readKiloUserPepper(connectionString, otherUser)).resolves.toEqual({
      pepper: `pepper-${otherUser}`,
      blocked: false,
    });
    expect(findKiloUserPepper).toHaveBeenCalledTimes(4);
  });

  it('evicts the least recently used entry beyond the entry bound', async () => {
    const userId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
    findKiloUserPepper.mockImplementation(async (_connectionString, id) => ({
      pepper: `pepper-${id}`,
      blocked: false,
    }));

    for (let index = 0; index < 1_024; index += 1) {
      await readKiloUserPepper(connectionString, userId(index));
    }
    await readKiloUserPepper(connectionString, userId(0));
    await readKiloUserPepper(connectionString, userId(1024));
    expect(findKiloUserPepper).toHaveBeenCalledTimes(1_025);

    await readKiloUserPepper(connectionString, userId(0));
    expect(findKiloUserPepper).toHaveBeenCalledTimes(1_025);
    await readKiloUserPepper(connectionString, userId(1));
    expect(findKiloUserPepper).toHaveBeenCalledTimes(1_026);
  });

  it('returns a missing account and a blocked account unchanged', async () => {
    findKiloUserPepper.mockResolvedValueOnce(undefined).mockResolvedValueOnce({
      pepper: null,
      blocked: true,
    });

    await expect(readKiloUserPepper(connectionString, user)).resolves.toBeUndefined();
    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual({
      pepper: null,
      blocked: true,
    });

    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('repeats a connection termination once on a fresh connection', async () => {
    const failure = failedQuery({ code: 'ECONNRESET' });
    findKiloUserPepper.mockRejectedValueOnce(failure).mockResolvedValueOnce(account);

    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(account);

    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
    expect(loggedLines(warn)).toEqual([
      {
        event: 'db_operation_retry',
        operation: 'kilo_user_pepper_read',
        attempt: 1,
        errorClass: 'DrizzleQueryError',
        sqlState: null,
        reason: 'connection_lost',
      },
    ]);
    expect(error).not.toHaveBeenCalled();
  });

  it('repeats a connection termination that the driver reports as a message only', async () => {
    const failure = failedQuery(new Error('Connection terminated unexpectedly'));
    findKiloUserPepper.mockRejectedValueOnce(failure).mockResolvedValueOnce(account);

    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(account);

    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
    expect(loggedLines(warn)).toEqual([
      {
        event: 'db_operation_retry',
        operation: 'kilo_user_pepper_read',
        attempt: 1,
        errorClass: 'DrizzleQueryError',
        sqlState: null,
        reason: 'connection_lost',
      },
    ]);
    expect(error).not.toHaveBeenCalled();
  });

  it('repeats the connection layer failure class once', async () => {
    const failure = failedQuery({ code: '58000' });
    findKiloUserPepper.mockRejectedValueOnce(failure).mockResolvedValueOnce(account);

    await expect(readKiloUserPepper(connectionString, user)).resolves.toEqual(account);

    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
    expect(loggedLines(warn)).toEqual([
      {
        event: 'db_operation_retry',
        operation: 'kilo_user_pepper_read',
        attempt: 1,
        errorClass: 'DrizzleQueryError',
        sqlState: '58000',
        reason: 'driver_error',
      },
    ]);
  });

  it('reports a connection termination that survives the repeat, without SQL or parameters', async () => {
    const failure = failedQuery({ code: '08006' });
    findKiloUserPepper.mockRejectedValue(failure);

    await expect(readKiloUserPepper(connectionString, user)).rejects.toBe(failure);

    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
    expect(loggedLines(warn)).toHaveLength(1);
    expect(loggedLines(error)).toEqual([
      {
        event: 'db_operation_failed',
        operation: 'kilo_user_pepper_read',
        attempt: 2,
        errorClass: 'DrizzleQueryError',
        sqlState: '08006',
        reason: 'connection_lost',
      },
    ]);
    expect(JSON.stringify(loggedLines(error))).not.toContain('select 1');
    expect(JSON.stringify(loggedLines(error))).not.toContain(user);
  });

  it('does not repeat a statement timeout', async () => {
    const failure = failedQuery({ code: '57014' });
    findKiloUserPepper.mockRejectedValue(failure);

    await expect(readKiloUserPepper(connectionString, user)).rejects.toBe(failure);

    expect(findKiloUserPepper).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(loggedLines(error)).toEqual([
      {
        event: 'db_operation_failed',
        operation: 'kilo_user_pepper_read',
        attempt: 1,
        errorClass: 'DrizzleQueryError',
        sqlState: '57014',
        reason: 'statement_timeout',
      },
    ]);
  });

  it('does not repeat a connect timeout, which already spent the connection budget', async () => {
    const failure = failedQuery({ code: 'ETIMEDOUT' });
    findKiloUserPepper.mockRejectedValue(failure);

    await expect(readKiloUserPepper(connectionString, user)).rejects.toBe(failure);

    expect(findKiloUserPepper).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(loggedLines(error)).toEqual([
      {
        event: 'db_operation_failed',
        operation: 'kilo_user_pepper_read',
        attempt: 1,
        errorClass: 'DrizzleQueryError',
        sqlState: null,
        reason: 'connection_timeout',
      },
    ]);
  });

  it('does not repeat an unclassified error', async () => {
    const failure = new Error('boom');
    findKiloUserPepper.mockRejectedValue(failure);

    await expect(readKiloUserPepper(connectionString, user)).rejects.toBe(failure);

    expect(findKiloUserPepper).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(loggedLines(error)).toEqual([
      {
        event: 'db_operation_failed',
        operation: 'kilo_user_pepper_read',
        attempt: 1,
        errorClass: 'Error',
        sqlState: null,
        reason: 'unknown',
      },
    ]);
  });
});
