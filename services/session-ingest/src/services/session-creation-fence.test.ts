import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getWorkerDb = vi.hoisted(() => vi.fn());

vi.mock('@kilocode/db/client', () => ({ getWorkerDb }));

const { readCommittedSessionRetirement } = await import('./session-creation-fence');

const env = { HYPERDRIVE: { connectionString: 'postgres://test' } } as never;
const user = 'user-1';
const session = 'ses_11111111111111111111111111';

/** The read chain `isSessionRetired` builds, with a chosen terminal outcome. */
function readChain(outcome: () => Promise<unknown>) {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: () => chain,
    for: () => outcome(),
  };
  return { select: () => chain };
}

/** A failure shaped like Drizzle's wrapper, so the SQL and parameters are in the message. */
function failedQuery(cause: unknown): Error {
  return Object.assign(new Error(`Failed query: select 1\nparams: ${user},${session}`), {
    name: 'DrizzleQueryError',
    cause,
  });
}

function loggedLines(spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
  return spy.mock.calls.map(call => call[0] as Record<string, unknown>);
}

describe('readCommittedSessionRetirement', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    getWorkerDb.mockReset();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('repeats a connection failure once on a fresh connection', async () => {
    const failure = failedQuery({ code: 'ECONNRESET' });
    getWorkerDb
      .mockReturnValueOnce(readChain(async () => Promise.reject(failure)))
      .mockReturnValueOnce(readChain(async () => [{ sessionId: session }]));

    await expect(readCommittedSessionRetirement(env, user, session)).resolves.toBe(true);

    expect(getWorkerDb).toHaveBeenCalledTimes(2);
    expect(loggedLines(warn)).toEqual([
      {
        event: 'db_operation_retry',
        operation: 'session_retirement_read',
        attempt: 1,
        errorClass: 'DrizzleQueryError',
        sqlState: null,
        reason: 'connection_lost',
      },
    ]);
    expect(error).not.toHaveBeenCalled();
  });

  it('repeats the connection layer failure once on a fresh connection', async () => {
    const failure = failedQuery({ code: '58000' });
    getWorkerDb
      .mockReturnValueOnce(readChain(async () => Promise.reject(failure)))
      .mockReturnValueOnce(readChain(async () => []));

    await expect(readCommittedSessionRetirement(env, user, session)).resolves.toBe(false);

    expect(getWorkerDb).toHaveBeenCalledTimes(2);
    expect(loggedLines(warn)).toEqual([
      {
        event: 'db_operation_retry',
        operation: 'session_retirement_read',
        attempt: 1,
        errorClass: 'DrizzleQueryError',
        sqlState: '58000',
        reason: 'driver_error',
      },
    ]);
    expect(error).not.toHaveBeenCalled();
  });

  it('reports a connection layer failure that survives the retry', async () => {
    const failure = failedQuery({ code: '58000' });
    getWorkerDb.mockReturnValue(readChain(async () => Promise.reject(failure)));

    await expect(readCommittedSessionRetirement(env, user, session)).rejects.toBe(failure);

    expect(getWorkerDb).toHaveBeenCalledTimes(2);
    expect(loggedLines(error)).toEqual([
      {
        event: 'db_operation_failed',
        operation: 'session_retirement_read',
        attempt: 2,
        errorClass: 'DrizzleQueryError',
        sqlState: '58000',
        reason: 'driver_error',
      },
    ]);
  });

  it('reports both attempts when the retry also fails, and rethrows', async () => {
    const failure = failedQuery({ code: '08006' });
    getWorkerDb.mockReturnValue(readChain(async () => Promise.reject(failure)));

    await expect(readCommittedSessionRetirement(env, user, session)).rejects.toBe(failure);

    expect(getWorkerDb).toHaveBeenCalledTimes(2);
    expect(loggedLines(warn)).toHaveLength(1);
    expect(loggedLines(error)).toEqual([
      {
        event: 'db_operation_failed',
        operation: 'session_retirement_read',
        attempt: 2,
        errorClass: 'DrizzleQueryError',
        sqlState: '08006',
        reason: 'connection_lost',
      },
    ]);
  });

  it('does not repeat a query fault and reports it once', async () => {
    const failure = failedQuery({ code: '57014' });
    getWorkerDb.mockReturnValue(readChain(async () => Promise.reject(failure)));

    await expect(readCommittedSessionRetirement(env, user, session)).rejects.toBe(failure);

    expect(getWorkerDb).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(loggedLines(error)).toEqual([
      {
        event: 'db_operation_failed',
        operation: 'session_retirement_read',
        attempt: 1,
        errorClass: 'DrizzleQueryError',
        sqlState: '57014',
        reason: 'statement_timeout',
      },
    ]);
  });

  it('does not repeat a connect timeout and reports it once', async () => {
    const failure = failedQuery({ code: 'ETIMEDOUT' });
    getWorkerDb.mockReturnValue(readChain(async () => Promise.reject(failure)));

    await expect(readCommittedSessionRetirement(env, user, session)).rejects.toBe(failure);

    expect(getWorkerDb).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(loggedLines(error)).toEqual([
      {
        event: 'db_operation_failed',
        operation: 'session_retirement_read',
        attempt: 1,
        errorClass: 'DrizzleQueryError',
        sqlState: null,
        reason: 'connection_timeout',
      },
    ]);
  });

  it('keeps the SQL, parameters and identifiers out of the failure line', async () => {
    getWorkerDb.mockReturnValue(
      readChain(async () => Promise.reject(failedQuery({ code: 'ECONNRESET' })))
    );

    await expect(readCommittedSessionRetirement(env, user, session)).rejects.toThrow();

    const serialized = JSON.stringify([...loggedLines(warn), ...loggedLines(error)]);
    expect(serialized).not.toContain('Failed query');
    expect(serialized).not.toContain('select');
    expect(serialized).not.toContain('params');
    expect(serialized).not.toContain(user);
    expect(serialized).not.toContain(session);
  });
});
