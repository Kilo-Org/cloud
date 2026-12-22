import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const findKiloUserPepper = vi.hoisted(() => vi.fn());
const queryKiloUserPepperWithDeviceSession = vi.hoisted(() => vi.fn());

vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({
  findKiloUserPepper,
  queryKiloUserPepperWithDeviceSession,
}));

const { readKiloUserAuthWithDeviceSession, readKiloUserPepper } =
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
