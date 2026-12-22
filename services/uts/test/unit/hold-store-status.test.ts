import type { AuthorityHoldReference } from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../../src/db/client';
import { accounts, authorityHolds, revocations } from '../../src/db/schema';
import { authorityHold } from '../../src/subjects/hold-store';

const dialect = new PgDialect();
const SUBJECT = '11111111-1111-4111-8111-111111111111';
const INTENT = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
const DIGEST = Buffer.alloc(32, 0xab);

type HeldRow = {
  state: string;
  count: number;
  status?: string | null;
  lastVersion?: string;
  predecessorVersion?: string;
  recoveryFeedEntries?: unknown;
};

function reference(): AuthorityHoldReference {
  return {
    intent_id: INTENT.toLowerCase(),
    subject: SUBJECT,
    batch_digest: DIGEST.toString('hex'),
  };
}

function fixture(options: { statusHeld?: HeldRow; txHeld?: HeldRow } = {}) {
  const events: string[] = [];
  const statusConditions: SQL[] = [];
  let drizzleCalls = 0;
  let transactionCalls = 0;

  function selectBuilder(
    event: string,
    held: HeldRow | undefined,
    onCondition?: (condition: SQL) => void
  ) {
    let table: unknown;
    let condition: SQL | undefined;
    const builder = {
      from(value: unknown) {
        table = value;
        return builder;
      },
      where(value: SQL) {
        condition = value;
        return builder;
      },
      then<TResult1 = unknown[], TResult2 = never>(
        onFulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ): Promise<TResult1 | TResult2> {
        if (table === authorityHolds && condition) onCondition?.(condition);
        events.push(event);
        const rows = table === authorityHolds && held ? [held] : [];
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  const readDb = {
    select() {
      events.push('status-select-start');
      return selectBuilder('status-select', options.statusHeld, condition =>
        statusConditions.push(condition)
      );
    },
  } as unknown as UtsDb;

  const tx = {
    async execute(query: SQL) {
      const text = dialect.sqlToQuery(query).sql.trim().toLowerCase();
      if (text.includes('pg_advisory_xact_lock')) {
        events.push('lock');
        return { rows: [] };
      }
      if (text.startsWith('update')) {
        events.push('update');
        return { rows: [] };
      }
      if (text.startsWith('insert')) {
        events.push('audit');
        return { rows: [] };
      }
      throw new Error(`unexpected execute: ${text}`);
    },
    select() {
      return selectBuilder('tx-select', options.txHeld);
    },
    update() {
      const builder = {
        set() {
          return builder;
        },
        where() {
          events.push('update');
          return Promise.resolve({ rowCount: 0 });
        },
      };
      return builder;
    },
  } as unknown as UtsDb;

  const store = {
    async drizzle<Result>(work: (db: UtsDb) => PromiseLike<Result>): Promise<Result> {
      drizzleCalls += 1;
      events.push('drizzle');
      return await work(readDb);
    },
    async transaction<Result>(work: (db: UtsDb) => Promise<Result>): Promise<Result> {
      transactionCalls += 1;
      events.push('transaction');
      return await work(tx);
    },
  } as unknown as IdentityStore;

  return {
    store,
    events,
    statusConditions,
    get drizzleCalls() {
      return drizzleCalls;
    },
    get transactionCalls() {
      return transactionCalls;
    },
  };
}

function recoveryFixture(held: Partial<HeldRow> = {}, accountStatus?: string) {
  const updates: { table: unknown; values: Record<string, unknown> }[] = [];
  const executed: { sql: string; params: unknown[] }[] = [];
  const txHeld: HeldRow = {
    state: 'prepared',
    count: 1,
    status: 'active',
    lastVersion: '101',
    predecessorVersion: '100',
    ...held,
  };
  const feedRows = [
    {
      kind: 'subject',
      id: SUBJECT,
      revoked_before: 1_800_000_000_000,
      revoked_at: 1_800_000_000_100,
      expires_at: 1_800_000_060_000,
    },
    {
      kind: 'blocked_account',
      id: SUBJECT,
      revoked_before: null,
      revoked_at: 1_800_000_000_100,
      expires_at: 1_800_000_060_000,
    },
  ];

  function selectBuilder() {
    let table: unknown;
    let condition: SQL | undefined;
    const builder = {
      from(value: unknown) {
        table = value;
        return builder;
      },
      where(value: SQL) {
        condition = value;
        return builder;
      },
      orderBy() {
        return builder;
      },
      for() {
        return builder;
      },
      limit() {
        return builder;
      },
      then<TResult1 = unknown[], TResult2 = never>(
        onFulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ): Promise<TResult1 | TResult2> {
        void condition;
        const rows =
          table === authorityHolds
            ? [txHeld]
            : table === revocations
              ? feedRows
              : table === accounts && accountStatus !== undefined
                ? [{ status: accountStatus }]
                : [];
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  function updateBuilder(table: unknown, operator: 'update' | 'delete') {
    let values: Record<string, unknown> = {};
    let returning = false;
    const builder = {
      set(value: Record<string, unknown>) {
        values = value;
        return builder;
      },
      where() {
        return builder;
      },
      returning() {
        returning = true;
        return builder;
      },
      then<TResult1 = unknown, TResult2 = never>(
        onFulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ): Promise<TResult1 | TResult2> {
        if (operator === 'update') updates.push({ table, values });
        const result = returning ? [] : { rowCount: 0 };
        return Promise.resolve(result).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  const tx = {
    async execute(query: SQL) {
      const rendered = dialect.sqlToQuery(query);
      const text = rendered.sql.trim().toLowerCase();
      executed.push({ sql: rendered.sql, params: rendered.params });
      if (text.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (text.includes('as required')) return { rows: [{ required: true }] };
      if (text.includes('has_column_privilege') || text.includes('has_table_privilege')) {
        return { rows: [{ allowed: false }] };
      }
      if (text.includes('returning revoked_before')) {
        return { rows: [{ cutoff: '2026-01-01T00:00:00.000+00:00' }] };
      }
      return { rows: [] };
    },
    select() {
      return selectBuilder();
    },
    update(table: unknown) {
      return updateBuilder(table, 'update');
    },
    delete(table: unknown) {
      return updateBuilder(table, 'delete');
    },
  } as unknown as UtsDb;

  const store = {
    async drizzle<Result>(work: (db: UtsDb) => PromiseLike<Result>): Promise<Result> {
      return await work(tx);
    },
    async transaction<Result>(work: (db: UtsDb) => Promise<Result>): Promise<Result> {
      return await work(tx);
    },
  } as unknown as IdentityStore;

  return { store, updates, executed };
}

function status(store: IdentityStore, workload = 'web') {
  return authorityHold(
    store,
    {
      environment: 'development',
      workload,
      action: 'status',
      request: reference(),
    },
    false
  );
}

describe('authority hold status', () => {
  it('quarantines an active account left without credentials and commits its recovery hold', async () => {
    const recovery = recoveryFixture();

    const answer = await authorityHold(
      recovery.store,
      {
        environment: 'development',
        workload: 'web',
        action: 'commit',
        request: reference(),
      },
      false
    );

    expect(answer).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(answer).toHaveProperty('feedEntries');
    expect(recovery.updates).toContainEqual(
      expect.objectContaining({
        table: accounts,
        values: expect.objectContaining({
          status: 'blocked',
          credentialRecoveryRequired: true,
        }),
      })
    );
    expect(recovery.updates).toContainEqual(
      expect.objectContaining({
        table: authorityHolds,
        values: expect.objectContaining({
          state: 'committed',
          savedStatus: null,
          savedBlockedAt: null,
          recoveryFeedEntries: expect.arrayContaining([
            expect.objectContaining({ kind: 'subject', id: SUBJECT }),
          ]),
        }),
      })
    );
    const audit = recovery.executed.find(
      query =>
        query.sql.toLowerCase().includes('audit_events') &&
        query.params.some(
          param =>
            typeof param === 'string' &&
            param.includes('ai.kilo.uts.authority_hold.committed') &&
            param.includes('"recoveryRequired":true')
        )
    );
    expect(audit).toBeDefined();
  });

  it('reproduces the recovery refusal and republishes live entries on a retry', async () => {
    const stored = [
      {
        kind: 'subject',
        id: SUBJECT,
        revoked_before: 1_800_000_000_000,
        revoked_at: 1_800_000_000_100,
        expires_at: 1_800_000_060_000,
      },
      {
        kind: 'blocked_account',
        id: SUBJECT,
        revoked_before: null,
        revoked_at: 1_800_000_000_100,
        expires_at: 1_800_000_060_000,
      },
    ];
    const expected = {
      outcome: 'refused',
      error: 'credential_recovery_required',
      feedEntries: [
        {
          kind: 'subject',
          id: SUBJECT,
          revokedBefore: 1_800_000_000_000,
          revokedAt: 1_800_000_000_100,
          expiresAt: 1_800_000_060_000,
        },
        {
          kind: 'blocked_account',
          id: SUBJECT,
          revokedBefore: null,
          revokedAt: 1_800_000_000_100,
          expiresAt: 1_800_000_060_000,
        },
      ],
    };
    const retry = recoveryFixture({
      state: 'committed',
      status: null,
      recoveryFeedEntries: stored,
    });
    await expect(status(retry.store)).resolves.toEqual(expected);
    await expect(
      authorityHold(
        retry.store,
        {
          environment: 'development',
          workload: 'web',
          action: 'commit',
          request: reference(),
        },
        false
      )
    ).resolves.toEqual(expected);
  });

  it('drops stale blocked_account entries on a retry once the account is active', async () => {
    const stored = [
      {
        kind: 'subject',
        id: SUBJECT,
        revoked_before: 1_800_000_000_000,
        revoked_at: 1_800_000_000_100,
        expires_at: 1_800_000_060_000,
      },
      {
        kind: 'blocked_account',
        id: SUBJECT,
        revoked_before: null,
        revoked_at: 1_800_000_000_100,
        expires_at: 1_800_000_060_000,
      },
    ];
    const expected = {
      outcome: 'refused',
      error: 'credential_recovery_required',
      feedEntries: [
        {
          kind: 'subject',
          id: SUBJECT,
          revokedBefore: 1_800_000_000_000,
          revokedAt: 1_800_000_000_100,
          expiresAt: 1_800_000_060_000,
        },
      ],
    };
    const retry = recoveryFixture(
      { state: 'committed', status: null, recoveryFeedEntries: stored },
      'active'
    );
    await expect(status(retry.store)).resolves.toEqual(expected);
    await expect(
      authorityHold(
        retry.store,
        {
          environment: 'development',
          workload: 'web',
          action: 'commit',
          request: reference(),
        },
        false
      )
    ).resolves.toEqual(expected);
  });

  it('reads the hold with a single read-only query and no transaction or advisory lock', async () => {
    const hold = fixture({
      statusHeld: { state: 'prepared', count: 2 },
    });

    await expect(status(hold.store)).resolves.toEqual({
      outcome: 'prepared',
      intent_id: INTENT.toLowerCase(),
      batch_digest: DIGEST.toString('hex'),
      applied_count: 2,
    });

    expect(hold.drizzleCalls).toBe(1);
    expect(hold.transactionCalls).toBe(0);
    expect(hold.events).toEqual(['drizzle', 'status-select-start', 'status-select']);
    expect(hold.events).not.toContain('lock');
    expect(hold.statusConditions).toHaveLength(1);
    const rendered = dialect.sqlToQuery(hold.statusConditions[0]!);
    expect(rendered.sql).toContain('"authority_holds"');
    expect(rendered.sql).not.toContain('pg_advisory_xact_lock');
    expect(rendered.params).toEqual([INTENT.toLowerCase(), SUBJECT, DIGEST]);
  });

  it('refuses an unknown intent without starting a transaction or taking a lock', async () => {
    const hold = fixture();

    await expect(status(hold.store)).resolves.toEqual({
      outcome: 'refused',
      error: 'intent_unknown',
    });

    expect(hold.drizzleCalls).toBe(1);
    expect(hold.transactionCalls).toBe(0);
    expect(hold.events).not.toContain('transaction');
    expect(hold.events).not.toContain('lock');
  });

  it('rejects a non-web workload before querying the store', async () => {
    const hold = fixture({
      statusHeld: { state: 'prepared', count: 0 },
    });

    await expect(status(hold.store, 'other')).rejects.toBeInstanceOf(IdentityStoreError);
    expect(hold.drizzleCalls).toBe(0);
    expect(hold.transactionCalls).toBe(0);
    expect(hold.events).toEqual([]);
  });

  it('keeps mutating actions inside a transaction under the exclusive subject lock', async () => {
    const aborted = fixture({
      txHeld: {
        state: 'prepared',
        count: 0,
        status: null,
        lastVersion: '1',
        predecessorVersion: '1',
      },
    });

    await expect(
      authorityHold(
        aborted.store,
        {
          environment: 'development',
          workload: 'web',
          action: 'abort',
          request: reference(),
        },
        false
      )
    ).resolves.toEqual({
      outcome: 'aborted',
      intent_id: INTENT.toLowerCase(),
      batch_digest: DIGEST.toString('hex'),
      applied_count: 0,
    });
    expect(aborted.drizzleCalls).toBe(0);
    expect(aborted.transactionCalls).toBe(1);
    expect(aborted.events.slice(0, 3)).toEqual(['transaction', 'lock', 'tx-select']);
    expect(aborted.events).toContain('update');
    expect(aborted.events).toContain('audit');

    const committed = fixture({
      txHeld: {
        state: 'committed',
        count: 3,
        status: null,
        lastVersion: '3',
        predecessorVersion: '0',
      },
    });
    await expect(
      authorityHold(
        committed.store,
        {
          environment: 'development',
          workload: 'web',
          action: 'commit',
          request: reference(),
        },
        false
      )
    ).resolves.toEqual({
      outcome: 'committed',
      intent_id: INTENT.toLowerCase(),
      batch_digest: DIGEST.toString('hex'),
      applied_count: 3,
    });
    expect(committed.drizzleCalls).toBe(0);
    expect(committed.transactionCalls).toBe(1);
    expect(committed.events.slice(0, 3)).toEqual(['transaction', 'lock', 'tx-select']);
  });
});
