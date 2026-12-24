import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AuthorityHoldReference } from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../../src/db/client';
import { authorityHoldEffects, authorityHolds } from '../../src/db/schema';
import type { FeedEntry } from '../../src/revocation/entries';
import { authorityHold } from '../../src/subjects/hold-store';

const containCredentialRecovery = vi.hoisted(() => vi.fn());
const feedEntriesOfTransaction = vi.hoisted(() => vi.fn());
vi.mock('../../src/subjects/credential-authority', () => ({ containCredentialRecovery }));
vi.mock('../../src/revocation/store', () => ({ feedEntriesOfTransaction }));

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
  const updates: { table: unknown; values: Record<string, unknown> }[] = [];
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
      if (text.includes('credential_import_version is not null')) {
        events.push('recovery-check');
        return { rows: [{ required: true }] };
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
    update(table: unknown) {
      let values: Record<string, unknown> = {};
      const builder = {
        set(next: Record<string, unknown>) {
          values = next;
          return builder;
        },
        where() {
          events.push('update');
          updates.push({ table, values });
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
    updates,
    get drizzleCalls() {
      return drizzleCalls;
    },
    get transactionCalls() {
      return transactionCalls;
    },
  };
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

describe('authority hold commit recovery quarantine', () => {
  const entry: FeedEntry = {
    kind: 'subject',
    id: SUBJECT,
    revokedBefore: 1_800_000_000_000,
    revokedAt: 1_800_000_000_000,
    expiresAt: 1_800_004_200_000,
  };

  it('quarantines and commits the hold before refusing with feed entries', async () => {
    containCredentialRecovery.mockResolvedValue(undefined);
    feedEntriesOfTransaction.mockResolvedValue([entry]);
    const hold = fixture({
      txHeld: {
        state: 'prepared',
        count: 1,
        status: 'active',
        lastVersion: '1',
        predecessorVersion: '0',
      },
    });

    await expect(
      authorityHold(
        hold.store,
        {
          environment: 'development',
          workload: 'web',
          action: 'commit',
          request: reference(),
        },
        false
      )
    ).resolves.toEqual({
      outcome: 'refused',
      error: 'credential_recovery_required',
      feedEntries: [entry],
    });

    expect(containCredentialRecovery).toHaveBeenCalledWith(
      expect.anything(),
      SUBJECT,
      'credential_change',
      'development',
      'credential',
      { blockedAt: 'now' }
    );
    expect(hold.updates).toContainEqual({
      table: authorityHolds,
      values: {
        state: 'committed',
        resolvedAt: expect.anything(),
        savedStatus: null,
        savedBlockedAt: null,
      },
    });
    expect(hold.updates).toContainEqual({
      table: authorityHoldEffects,
      values: { settledResult: expect.anything() },
    });
    expect(hold.events).toContain('audit');
    feedEntriesOfTransaction.mockReset();
    containCredentialRecovery.mockReset();
  });

  it('lists the hold-commit recovery migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.resolve(__dirname, '../../drizzle/meta/_journal.json'), 'utf8')
    ) as { entries: { idx: number; tag: string; when: number }[] };
    const entry = journal.entries.find(row => row.idx === 168);
    expect(entry).toMatchObject({ idx: 168, tag: '0168_hold_commit_recovery_quarantine' });
    const previous = journal.entries.find(row => row.idx === 167);
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(
      path.resolve(__dirname, '../../drizzle/0168_hold_commit_recovery_quarantine.sql'),
      'utf8'
    );
    expect(sql).toContain('CREATE OR REPLACE FUNCTION uts.guard_hold_progress()');
    expect(sql).toContain('CREATE OR REPLACE FUNCTION uts.guard_account_status_operation()');
  });
});
