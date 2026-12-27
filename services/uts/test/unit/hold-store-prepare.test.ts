import type { AuthorityHoldPrepare } from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { accounts, webAuthorityReadiness } from '../../src/db/schema';
import { authorityHold } from '../../src/subjects/hold-store';

const dialect = new PgDialect();
const SUBJECT = '11111111-1111-4111-8111-111111111111';
const INTENT = '22222222-2222-4222-8222-222222222222';
const OPERATION = '33333333-3333-4333-8333-333333333333';
const DIGEST = Buffer.alloc(32, 0xab);

type ContextRow = {
  prior_subject: string | null;
  prior_state: string | null;
  prior_count: number | null;
  prior_digest: Buffer | null;
  prior_matches: boolean;
  heartbeat_stale: boolean;
  pending_present: boolean;
  collision_present: boolean;
  // pg's int8 parser yields bigint for raw execute rows, even before the SQL text cast.
  committed_last_version: string | bigint | null;
  prior_recovery_required: boolean | null;
};

function context(overrides: Partial<ContextRow> = {}): ContextRow {
  return {
    prior_subject: null,
    prior_state: null,
    prior_count: null,
    prior_digest: null,
    prior_matches: false,
    heartbeat_stale: false,
    pending_present: false,
    collision_present: false,
    committed_last_version: null,
    prior_recovery_required: null,
    ...overrides,
  };
}

type AccountRow = { copyVersion: string | null; versionConflict: boolean };

/**
 * Recording transaction double. The consolidated prepare lookup is answered from `contextRow`;
 * the single accounts lookup is answered with the presence or absence of `account`.
 */
function fixture(
  options: {
    context?: Partial<ContextRow>;
    account?: AccountRow;
    readiness?: unknown[];
  } = {}
) {
  const events: string[] = [];
  const contextStatements: string[] = [];
  const accountSelects: { forClause: unknown; sql: string }[] = [];
  const contextRow = context(options.context);
  const readiness = options.readiness ?? [{ environment: 'development' }];

  function selectBuilder(_fields: Record<string, unknown>) {
    let table: unknown;
    let condition: SQL | undefined;
    let forClause: unknown;
    const builder = {
      from(value: unknown) {
        table = value;
        return builder;
      },
      where(value: SQL) {
        condition = value;
        return builder;
      },
      for(value: unknown) {
        forClause = value;
        return builder;
      },
      then<TResult1 = unknown[], TResult2 = never>(
        onFulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ): Promise<TResult1 | TResult2> {
        let rows: unknown[] = [];
        if (table === accounts) {
          accountSelects.push({
            forClause,
            sql: condition ? dialect.sqlToQuery(condition).sql : '',
          });
          events.push('accounts');
          rows = options.account === undefined ? [] : [options.account];
        } else if (table === webAuthorityReadiness) {
          rows = readiness;
        }
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  const tx = {
    async execute(query: SQL) {
      const rendered = dialect.sqlToQuery(query);
      const text = rendered.sql;
      const lower = text.trim().toLowerCase();
      if (lower.includes('pg_advisory_xact_lock')) {
        events.push('lock');
        return { rows: [] };
      }
      if (lower.startsWith('select') && text.includes('prior_subject')) {
        contextStatements.push(text);
        events.push('context');
        return { rows: [contextRow] };
      }
      if (lower.startsWith('insert into') && text.includes('"authority_holds"')) {
        events.push('insert-hold');
        return { rows: [{ digest: DIGEST }] };
      }
      if (lower.startsWith('insert into')) {
        events.push('insert');
        return { rows: [] };
      }
      if (lower.startsWith('update')) {
        events.push('mask');
        return { rows: [] };
      }
      throw new Error(`unexpected execute: ${text}`);
    },
    select(fields: Record<string, unknown>) {
      return selectBuilder(fields);
    },
    update() {
      const builder = {
        set() {
          return builder;
        },
        where() {
          return Promise.resolve({ rowCount: 0 });
        },
      };
      return builder;
    },
  } as unknown as UtsDb;

  const store = {
    transaction: async <T>(work: (db: UtsDb) => Promise<T>) => await work(tx),
  } as unknown as IdentityStore;

  return { store, events, contextStatements, accountSelects };
}

function request(): AuthorityHoldPrepare {
  return {
    intent_id: INTENT,
    subject: SUBJECT,
    predecessor_version: 1,
    mutation_digest: 'a'.repeat(64),
    effects: [
      {
        kind: 'email',
        body: {
          operation_id: OPERATION,
          actor: 'system:test',
          subject: SUBJECT,
          source_version: 2,
          primary_email: 'alice@example.test',
        },
      },
    ],
  };
}

function prepare(
  store: IdentityStore,
  options: { requireFreshHold?: boolean } = {}
): Promise<unknown> {
  return authorityHold(
    store,
    {
      environment: 'development',
      workload: 'web',
      action: 'prepare',
      request: request(),
    },
    options.requireFreshHold ?? false
  );
}

describe('authority hold prepare', () => {
  it('consolidates pre-lock reads into one statement and locks accounts once FOR UPDATE', async () => {
    const { store, events, contextStatements, accountSelects } = fixture({
      account: { copyVersion: '1', versionConflict: false },
    });

    const answer = await prepare(store);

    expect(answer).toEqual({
      outcome: 'prepared',
      intent_id: INTENT,
      batch_digest: DIGEST.toString('hex'),
      applied_count: 0,
    });
    expect(contextStatements).toHaveLength(1);
    const contextSql = contextStatements[0]!;
    expect(contextSql).toMatch(/\.state = 'prepared'/);
    expect(contextSql).toMatch(/\.state = 'committed'/);
    expect(contextSql).not.toMatch(/\.state\s+in\s*\(/i);
    // The prepare subquery reuses the canonical freshness predicate, including its
    // table-qualified freshness condition, so hold admission cannot drift from readiness reads.
    expect(contextSql).toMatch(
      /"web_authority_readiness"\."environment" = \$\d+ AND (?:"\w+"\.)?"web_authority_readiness"\."fresh_until" > clock_timestamp\(\)/
    );
    expect(contextSql).toContain('authority_hold_effects');
    expect(contextSql).toContain('subject_operations');
    expect(contextSql).toContain('last_version::text');

    expect(accountSelects).toHaveLength(1);
    expect(accountSelects[0]?.forClause).toBe('update');

    expect(events.indexOf('lock')).toBeLessThan(events.indexOf('context'));
    expect(events.indexOf('context')).toBeLessThan(events.indexOf('accounts'));
    expect(events.indexOf('accounts')).toBeLessThan(events.indexOf('insert-hold'));
  });

  it('short-circuits before reading accounts on early refusals and replays', async () => {
    const replayDigest = Buffer.alloc(32, 0x11);
    const cases: {
      name: string;
      context: Partial<ContextRow>;
      requireFreshHold?: boolean;
      expected: unknown;
    }[] = [
      {
        name: 'heartbeat_stale outranks a prior replay',
        context: {
          heartbeat_stale: true,
          prior_subject: SUBJECT,
          prior_state: 'prepared',
          prior_count: 0,
          prior_digest: replayDigest,
          prior_matches: true,
        },
        requireFreshHold: true,
        expected: { outcome: 'refused', error: 'heartbeat_stale' },
      },
      {
        name: 'matching prior intent replays',
        context: {
          prior_subject: SUBJECT,
          prior_state: 'prepared',
          prior_count: 0,
          prior_digest: replayDigest,
          prior_matches: true,
        },
        expected: {
          outcome: 'prepared',
          intent_id: INTENT,
          batch_digest: replayDigest.toString('hex'),
          applied_count: 0,
        },
      },
      {
        name: 'committed recovery hold replays the recovery refusal',
        context: {
          prior_subject: SUBJECT,
          prior_state: 'committed',
          prior_count: 1,
          prior_digest: replayDigest,
          prior_matches: true,
          prior_recovery_required: true,
        },
        expected: { outcome: 'refused', error: 'credential_recovery_required' },
      },
      {
        name: 'mismatched prior intent conflicts',
        context: {
          prior_subject: SUBJECT,
          prior_state: 'prepared',
          prior_count: 0,
          prior_digest: replayDigest,
          prior_matches: false,
        },
        expected: { outcome: 'refused', error: 'intent_conflict' },
      },
      {
        name: 'pending hold conflicts ahead of account version checks',
        context: {
          pending_present: true,
          committed_last_version: '5',
        },
        expected: { outcome: 'refused', error: 'intent_conflict' },
      },
      {
        name: 'operation id collision conflicts ahead of account version checks',
        context: {
          collision_present: true,
          committed_last_version: '5',
        },
        expected: { outcome: 'refused', error: 'intent_conflict' },
      },
      {
        name: 'a committed hold past the predecessor conflicts without reading accounts',
        context: { committed_last_version: '5' },
        expected: { outcome: 'refused', error: 'version_conflict' },
      },
      {
        name: 'a committed hold past the predecessor as bigint conflicts without reading accounts',
        context: { committed_last_version: 5n },
        expected: { outcome: 'refused', error: 'version_conflict' },
      },
    ];

    for (const testCase of cases) {
      const { store, accountSelects } = fixture({ context: testCase.context });
      await expect(
        prepare(store, { requireFreshHold: testCase.requireFreshHold ?? false }),
        testCase.name
      ).resolves.toEqual(testCase.expected);
      expect(accountSelects, testCase.name).toHaveLength(0);
    }
  });

  it('applies account version conflicts and the reconciled-snapshot copyVersion exception', async () => {
    const conflicted = fixture({ account: { copyVersion: '1', versionConflict: true } });
    await expect(prepare(conflicted.store)).resolves.toEqual({
      outcome: 'refused',
      error: 'version_conflict',
    });
    expect(conflicted.accountSelects).toHaveLength(1);

    const staleSnapshot = fixture({
      context: { committed_last_version: '0' },
      account: { copyVersion: '0', versionConflict: false },
    });
    await expect(prepare(staleSnapshot.store)).resolves.toEqual({
      outcome: 'refused',
      error: 'version_conflict',
    });
    expect(staleSnapshot.accountSelects).toHaveLength(1);

    const reconciled = fixture({
      context: { committed_last_version: '0' },
      account: { copyVersion: '1', versionConflict: false },
    });
    await expect(prepare(reconciled.store)).resolves.toMatchObject({ outcome: 'prepared' });
    expect(reconciled.accountSelects).toHaveLength(1);

    // A committed hold at exactly predecessor_version proceeds even when the raw driver value is
    // a bigint and account.copyVersion does not match.
    const equalCommitted = fixture({
      context: { committed_last_version: 1n },
      account: { copyVersion: '0', versionConflict: false },
    });
    await expect(prepare(equalCommitted.store)).resolves.toMatchObject({ outcome: 'prepared' });
    expect(equalCommitted.accountSelects).toHaveLength(1);
  });
});
