import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const getWorkerDb = vi.hoisted(() => vi.fn());

vi.mock('@kilocode/db/client', () => ({ getWorkerDb }));

const {
  isSessionRetired,
  readCommittedSessionRetirement,
  sendWithSessionRetirementFence,
  sessionRetirementForCreation,
} = await import('./session-creation-fence');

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

const parentSession = 'ses_22222222222222222222222222';

function sessionIdsFrom(condition: SQL): string[] {
  const { params } = new PgDialect().sqlToQuery(condition);
  return params
    .flatMap(param => (Array.isArray(param) ? param : [param]))
    .filter((param): param is string => typeof param === 'string' && param.startsWith('ses_'));
}

/** A creation transaction that records its fence lock and retirement query. */
function creationTx(retired: readonly string[] = []) {
  const events: string[] = [];
  let queriedIds: string[] = [];
  let limit: number | undefined;
  let lockMode: string | undefined;
  const chain = {
    from: () => chain,
    where: (condition: SQL) => {
      queriedIds = sessionIdsFrom(condition);
      return chain;
    },
    limit: (value: number) => {
      limit = value;
      return chain;
    },
    for: async (mode: string) => {
      lockMode = mode;
      return retired.some(id => queriedIds.includes(id)) ? [{ sessionId: retired[0] }] : [];
    },
  };
  const tx = {
    execute: vi.fn(async () => {
      events.push('lock');
      return { rows: [] };
    }),
    select: vi.fn(() => {
      events.push('select');
      return chain;
    }),
  };
  return {
    tx,
    events,
    queriedIds: () => queriedIds,
    limit: () => limit,
    lockMode: () => lockMode,
  };
}

describe('sessionRetirementForCreation', () => {
  it('checks target and parent retirement IDs in one query under the fence', async () => {
    const harness = creationTx();

    await expect(
      sessionRetirementForCreation(harness.tx as never, {
        kiloUserId: user,
        sessionId: session,
        parentSessionId: parentSession,
      })
    ).resolves.toEqual({ kind: 'available' });

    expect(harness.events).toEqual(['lock', 'select']);
    expect(harness.tx.execute).toHaveBeenCalledTimes(1);
    expect(harness.tx.select).toHaveBeenCalledTimes(1);
    expect(harness.queriedIds().sort()).toEqual([session, parentSession].sort());
    expect(harness.limit()).toBe(1);
    expect(harness.lockMode()).toBe('key share');
  });

  it('deduplicates a parent that matches the target session ID', async () => {
    const harness = creationTx();

    await expect(
      sessionRetirementForCreation(harness.tx as never, {
        kiloUserId: user,
        sessionId: session,
        parentSessionId: session,
      })
    ).resolves.toEqual({ kind: 'available' });

    expect(harness.tx.select).toHaveBeenCalledTimes(1);
    expect(harness.queriedIds()).toEqual([session]);
  });

  it('returns retired when either the target or the parent has a committed row', async () => {
    for (const retired of [[session], [parentSession]]) {
      const harness = creationTx(retired);

      await expect(
        sessionRetirementForCreation(harness.tx as never, {
          kiloUserId: user,
          sessionId: session,
          parentSessionId: parentSession,
        })
      ).resolves.toEqual({ kind: 'retired' });
      expect(harness.tx.select).toHaveBeenCalledTimes(1);
    }

    const available = creationTx();
    await expect(
      sessionRetirementForCreation(available.tx as never, {
        kiloUserId: user,
        sessionId: session,
        parentSessionId: parentSession,
      })
    ).resolves.toEqual({ kind: 'available' });
  });
});

describe('isSessionRetired', () => {
  it('reads on the supplied handle without opening a new connection', async () => {
    getWorkerDb.mockReset();
    const tx = readChain(async () => [{ sessionId: session }]);

    await expect(isSessionRetired(tx as never, user, session)).resolves.toBe(true);
    await expect(isSessionRetired(readChain(async () => []) as never, user, session)).resolves.toBe(
      false
    );

    expect(getWorkerDb).not.toHaveBeenCalled();
  });
});

describe('sendWithSessionRetirementFence', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The settings statement, the advisory locks, then the retirement read. */
  function transactionBody(retired: readonly string[] = []) {
    let statements = 0;
    return {
      execute: async () => {
        statements += 1;
        return {
          rows: statements === 3 ? retired.map(id => ({ session_id: id })) : [],
        };
      },
    };
  }

  /** The failure a checkout reports: a plain driver error, with no Drizzle wrapper. */
  function connectionFault(): Error {
    return new Error('Connection terminated unexpectedly');
  }

  it('repeats a connection fault once before the fence releases the batch', async () => {
    const retired: string[] = [];
    const transaction = vi
      .fn()
      .mockRejectedValueOnce(connectionFault())
      .mockImplementationOnce(async (run: (tx: unknown) => Promise<void>) => {
        await run(transactionBody([session]));
      });

    await expect(
      sendWithSessionRetirementFence({ transaction } as never, user, [session], released =>
        retired.push(...released)
      )
    ).resolves.toBeUndefined();

    expect(transaction).toHaveBeenCalledTimes(2);
    // The batch is released once, with the committed retirement row.
    expect(retired).toEqual([session]);
    expect(loggedLines(warn)).toEqual([
      {
        event: 'db_operation_retry',
        operation: 'relay_retirement_fence',
        attempt: 1,
        errorClass: 'Error',
        sqlState: null,
        reason: 'connection_lost',
      },
    ]);
  });

  it('does not repeat a batch that the fence already released', async () => {
    const retired: string[] = [];
    const transaction = vi.fn(async (run: (tx: unknown) => Promise<void>) => {
      await run(transactionBody([session]));
      throw connectionFault();
    });
    const send = (released: ReadonlySet<string>): void => {
      retired.push(...released);
    };

    await expect(
      sendWithSessionRetirementFence({ transaction } as never, user, [session], send)
    ).rejects.toThrow('Connection terminated unexpectedly');

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(retired).toEqual([session]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not repeat a query fault', async () => {
    const transaction = vi.fn().mockRejectedValue(failedQuery({ code: '57014' }));

    await expect(
      sendWithSessionRetirementFence({ transaction } as never, user, [session], () => undefined)
    ).rejects.toThrow('Failed query');

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('rethrows a connection fault that survives the repeat', async () => {
    const failure = connectionFault();
    const transaction = vi.fn().mockRejectedValue(failure);
    const send = vi.fn();

    await expect(
      sendWithSessionRetirementFence({ transaction } as never, user, [session], send)
    ).rejects.toBe(failure);

    expect(transaction).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    expect(loggedLines(warn)).toHaveLength(1);
  });
});

describe('sendWithSessionRetirementFence personal lineage witness validation', () => {
  const root = 'root-session';
  const witness = [
    { id: session, parent: root },
    { id: root, parent: null },
  ];
  const lockedRow = (
    id: string,
    parent: string | null,
    overrides: Record<string, unknown> = {}
  ) => ({
    session_id: id,
    parent_session_id: parent,
    kilo_user_id: user,
    organization_id: null,
    ...overrides,
  });

  function witnessTransaction(rows: Record<string, unknown>[], retired: readonly string[] = []) {
    let statements = 0;
    return {
      execute: async () => {
        statements += 1;
        if (statements === 3) return { rows: retired.map(id => ({ session_id: id })) };
        if (statements === 4) return { rows };
        return { rows: [] };
      },
    };
  }

  it('validates every witness node in the retirement transaction before sending', async () => {
    const transaction = vi.fn(async (run: (tx: unknown) => Promise<void>) => {
      await run(witnessTransaction([lockedRow(session, root), lockedRow(root, null)]));
    });
    const send = vi.fn();
    const stale = vi.fn();

    await sendWithSessionRetirementFence({ transaction } as never, user, [session], send, {
      personalLineageWitnesses: [{ sessionId: session, witness }],
      onStalePersonalLineage: stale,
    });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(new Set());
    expect(stale).not.toHaveBeenCalled();
  });

  it('fails closed without sending when a witness owner, organization, or parent changed', async () => {
    for (const rows of [
      [lockedRow(session, root, { organization_id: 'org_1' }), lockedRow(root, null)],
      [lockedRow(session, root, { kilo_user_id: 'other-user' }), lockedRow(root, null)],
      [lockedRow(session, 'new-root'), lockedRow(root, null)],
      [lockedRow(session, root)],
    ]) {
      const transaction = vi.fn(async (run: (tx: unknown) => Promise<void>) => {
        await run(witnessTransaction(rows));
      });
      const send = vi.fn();
      const stale = vi.fn();

      await sendWithSessionRetirementFence({ transaction } as never, user, [session], send, {
        personalLineageWitnesses: [{ sessionId: session, witness }],
        onStalePersonalLineage: stale,
      });

      expect(send).not.toHaveBeenCalled();
      expect(stale).toHaveBeenCalledWith(new Set([session]));
    }
  });

  it('validates every distinct witness for one session before releasing the batch', async () => {
    const otherRoot = 'new-root-session';
    const otherWitness = [
      { id: session, parent: otherRoot },
      { id: otherRoot, parent: null },
    ];
    const transaction = vi.fn(async (run: (tx: unknown) => Promise<void>) => {
      await run(
        witnessTransaction([
          lockedRow(session, root),
          lockedRow(root, null),
          lockedRow(otherRoot, null),
        ])
      );
    });
    const send = vi.fn();
    const stale = vi.fn();

    await sendWithSessionRetirementFence({ transaction } as never, user, [session], send, {
      personalLineageWitnesses: [
        { sessionId: session, witness },
        { sessionId: session, witness: otherWitness },
      ],
      onStalePersonalLineage: stale,
    });

    expect(send).not.toHaveBeenCalled();
    expect(stale).toHaveBeenCalledWith(new Set([session]));
  });
});
