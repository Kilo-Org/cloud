import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { type SandboxGrantInput, identityStoreSandboxGrants } from '../../src/sandbox/store';
import type { AuthorityPorts } from '../../src/sso-authority/ports';

const ACCOUNT = 'subject-1';
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ENVIRONMENT = 'development' as const;

type Statement = { text: string; params: unknown[] };

function input(overrides: Partial<SandboxGrantInput> = {}): SandboxGrantInput {
  return {
    accountId: ACCOUNT,
    orgId: ORG,
    sessionId: 'session-1:0',
    authorizationId: 'auth-1',
    allocationId: 'alloc-1',
    scopes: ['kilo-api:profile.read'],
    ttlSeconds: 3600,
    requestedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function authorityPorts(authorityVersion?: number): AuthorityPorts {
  return {
    orgs: vi.fn(async () => ({
      outcome: 'ok' as const,
      organizations: [
        {
          id: ORG,
          name: 'Target',
          role: 'member' as const,
          ssoEnforcement: 'off' as const,
        },
      ],
      ...(authorityVersion === undefined ? {} : { authority_version: authorityVersion }),
    })),
    sso: vi.fn(async () => ({ outcome: 'retry' as const })),
  };
}

function scriptedTx(
  respond: (text: string, params: unknown[], index: number) => unknown[] = () => []
) {
  const dialect = new PgDialect();
  const statements: Statement[] = [];
  const inserts: { values: Record<string, unknown> }[] = [];
  const updates: { values: Record<string, unknown> }[] = [];
  const tx = {
    execute: async (query: SQL) => {
      const { sql, params } = dialect.sqlToQuery(query);
      const index = statements.length;
      statements.push({ text: sql, params });
      return { rows: respond(sql, params, index) };
    },
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        inserts.push({ values });
        return {
          onConflictDoNothing: () => ({
            returning: async () => [{ grantId: 'grant-1', expiresAt: 1_800_003_600 }],
          }),
        };
      },
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updates.push({ values });
        return {
          where: () => ({
            returning: async () => [{ accountId: ACCOUNT, orgId: null }],
          }),
        };
      },
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: async () => [],
        }),
      }),
    }),
  } as unknown as UtsDb;
  return { tx, statements, inserts, updates, dialect };
}

function storeWith(tx: UtsDb, ports: AuthorityPorts = authorityPorts()) {
  const drizzle = vi.fn();
  const transaction = vi.fn((work: (tx: UtsDb) => Promise<unknown>) => work(tx));
  const store = identityStoreSandboxGrants(
    { drizzle, transaction } as unknown as IdentityStore,
    ports,
    ENVIRONMENT
  );
  return { store, drizzle, transaction };
}

const invalidInput = { failure: 'permanent', sqlState: '22023' } as const;
const fenced = { failure: 'retryable', sqlState: '40001' } as const;

describe('sandbox grant store issue', () => {
  it('validates input before resolving authority or opening a transaction', async () => {
    const ports = authorityPorts();
    const { store, transaction } = storeWith(scriptedTx().tx, ports);

    for (const overrides of [
      { ttlSeconds: 0 },
      { ttlSeconds: 100_000 },
      { scopes: [] },
      { sessionId: 'missing-counter' },
      { authorizationId: '' },
    ]) {
      await expect(store.issue(input(overrides))).rejects.toMatchObject(invalidInput);
    }

    expect(ports.orgs).not.toHaveBeenCalled();
    expect(ports.sso).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('acquires both locks before one batched pre-check and refuses a hold', async () => {
    const { tx, statements, inserts } = scriptedTx((text, _params, index) => {
      if (index === 1) {
        return [
          {
            retired: false,
            held: true,
            stale: false,
            account_status: null,
            subject_reset: false,
          },
        ];
      }
      return [];
    });
    const { store } = storeWith(tx, authorityPorts(42));

    await expect(store.issue(input())).rejects.toMatchObject(fenced);

    expect(statements).toHaveLength(2);
    expect(inserts).toHaveLength(0);
    const locks = statements[0];
    expect(locks?.text).toContain('pg_advisory_xact_lock');
    expect(locks?.text).toContain('uts.sandbox_session:');
    expect(locks?.text).toContain('uts.subject:');
    expect(locks?.text).not.toContain('try_advisory');
    expect(locks?.text).not.toContain('uts.retired_sandbox_sessions');

    const precheck = statements[1];
    expect(precheck?.text).toContain('uts.retired_sandbox_sessions');
    expect(precheck?.text).toContain('uts.authority_holds');
    expect(precheck?.text).toContain('uts.subject_operations');
    expect(precheck?.text).toMatch(/source_version\s*>\s*\$\d+::bigint/);
    expect(precheck?.text).toContain('uts.accounts');
    expect(precheck?.text).toContain('LEFT JOIN');
    expect(precheck?.text).not.toContain('statement_timestamp');
  });

  it('refuses a stale authority version even when the account row is absent', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1
        ? [
            {
              retired: false,
              held: false,
              stale: true,
              account_status: null,
              subject_reset: false,
            },
          ]
        : []
    );
    const { store } = storeWith(tx, authorityPorts(42));

    await expect(store.issue(input())).rejects.toMatchObject(fenced);
    expect(statements).toHaveLength(2);
  });

  it('omits the subject_operations fence when the authority carries no version', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1
        ? [
            {
              retired: false,
              held: false,
              stale: false,
              account_status: 'blocked',
              subject_reset: false,
            },
          ]
        : []
    );
    const { store } = storeWith(tx, authorityPorts());

    await expect(store.issue(input())).resolves.toEqual({ outcome: 'account_inactive' });
    expect(statements[1]?.text).toContain('uts.authority_holds');
    expect(statements[1]?.text).not.toContain('uts.subject_operations');
  });

  it('preserves refusal precedence: retired, fenced, inactive, then reset', async () => {
    const retired = scriptedTx((_text, _params, index) =>
      index === 1
        ? [
            {
              retired: true,
              held: true,
              stale: true,
              account_status: 'blocked',
              subject_reset: true,
            },
          ]
        : []
    );
    await expect(storeWith(retired.tx, authorityPorts(42)).store.issue(input())).resolves.toEqual({
      outcome: 'session_conflict',
    });
    expect(retired.statements).toHaveLength(2);

    const inactive = scriptedTx((_text, _params, index) =>
      index === 1
        ? [
            {
              retired: false,
              held: false,
              stale: false,
              account_status: 'blocked',
              subject_reset: true,
            },
          ]
        : []
    );
    await expect(storeWith(inactive.tx, authorityPorts(42)).store.issue(input())).resolves.toEqual({
      outcome: 'account_inactive',
    });

    const reset = scriptedTx((_text, _params, index) =>
      index === 1
        ? [
            {
              retired: false,
              held: false,
              stale: false,
              account_status: 'active',
              subject_reset: true,
            },
          ]
        : []
    );
    await expect(storeWith(reset.tx, authorityPorts(42)).store.issue(input())).resolves.toEqual({
      outcome: 'subject_reset',
    });
  });

  it('inlines statement_timestamp() in the insert without a clock read', async () => {
    const { tx, statements, inserts, dialect } = scriptedTx((_text, _params, index) =>
      index === 1
        ? [
            {
              retired: false,
              held: false,
              stale: false,
              account_status: 'active',
              subject_reset: false,
            },
          ]
        : []
    );
    const { store } = storeWith(tx, authorityPorts(42));

    await expect(store.issue(input())).resolves.toEqual({
      outcome: 'issued',
      grantId: 'grant-1',
      expiresAt: 1_800_003_600,
    });
    expect(statements.some(statement => /select\s+statement_timestamp/i.test(statement.text))).toBe(
      false
    );
    const expiresAt = inserts[0]?.values.expiresAt as SQL;
    const rendered = dialect.sqlToQuery(expiresAt);
    expect(rendered.sql).toContain("date_trunc('second', statement_timestamp())");
    expect(rendered.sql).toContain('make_interval(secs =>');
    expect(rendered.params).toContain(3600);
  });
});

describe('sandbox grant store mint', () => {
  it('validates the scope before the binding read, authority lookup or transaction', async () => {
    const ports = authorityPorts();
    const { store, drizzle, transaction } = storeWith(scriptedTx().tx, ports);

    await expect(
      store.mint({ grantId: '0198a3f2-0000-7000-8000-000000000001', scope: 'Invalid Scope!' })
    ).rejects.toMatchObject(invalidInput);

    expect(drizzle).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(ports.orgs).not.toHaveBeenCalled();
  });
});

describe('sandbox grant store end', () => {
  const endInput = {
    sessionId: 'session-1:0',
    authorizationId: 'auth-1',
    allocationId: 'alloc-1',
    environment: ENVIRONMENT,
  };

  it('locks the grant in a MATERIALIZED CTE and skips duplicate retirement inserts', async () => {
    const { tx, statements, inserts, updates } = scriptedTx((_text, _params, index) =>
      index === 1
        ? [
            {
              retired: true,
              retired_authorization_id: 'auth-1',
              retired_allocation_id: 'alloc-1',
              grant_id: null,
              grant_authorization_id: null,
              grant_allocation_id: null,
              grant_status: null,
            },
          ]
        : []
    );
    const { store } = storeWith(tx);

    await expect(store.end(endInput)).resolves.toEqual([]);

    expect(statements).toHaveLength(2);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
    expect(statements[0]?.text).toContain('pg_advisory_xact_lock');
    const combined = statements[1];
    expect(combined?.text).toMatch(/WITH\s+locked_grant\s+AS\s+MATERIALIZED/i);
    expect(combined?.text).toContain('FOR UPDATE');
    expect(combined?.text).toContain('uts.retired_sandbox_sessions');
    expect(combined?.text).toMatch(/LEFT JOIN\s+locked_grant/i);
    expect(combined?.text).not.toContain('statement_timestamp');
  });

  it('inserts the retirement tombstone when absent and returns [] without a grant', async () => {
    const { tx, statements } = scriptedTx((_text, _params, index) =>
      index === 1
        ? [
            {
              retired: false,
              retired_authorization_id: null,
              retired_allocation_id: null,
              grant_id: null,
              grant_authorization_id: null,
              grant_allocation_id: null,
              grant_status: null,
            },
          ]
        : []
    );
    const { store } = storeWith(tx);

    await expect(store.end(endInput)).resolves.toEqual([]);

    expect(statements).toHaveLength(3);
    expect(statements[2]?.text).toMatch(/insert\s+into\s+"?uts"?\.?"?retired_sandbox_sessions/i);
  });

  it('returns null without writes when the retirement or grant binding mismatches', async () => {
    const mismatchedRetirement = scriptedTx((_text, _params, index) =>
      index === 1
        ? [
            {
              retired: true,
              retired_authorization_id: 'other-auth',
              retired_allocation_id: 'alloc-1',
              grant_id: null,
              grant_authorization_id: null,
              grant_allocation_id: null,
              grant_status: null,
            },
          ]
        : []
    );
    await expect(storeWith(mismatchedRetirement.tx).store.end(endInput)).resolves.toBeNull();
    expect(mismatchedRetirement.statements).toHaveLength(2);
    expect(mismatchedRetirement.inserts).toHaveLength(0);
    expect(mismatchedRetirement.updates).toHaveLength(0);

    const mismatchedGrant = scriptedTx((_text, _params, index) =>
      index === 1
        ? [
            {
              retired: false,
              retired_authorization_id: null,
              retired_allocation_id: null,
              grant_id: 'grant-1',
              grant_authorization_id: 'auth-1',
              grant_allocation_id: 'other-alloc',
              grant_status: 'active',
            },
          ]
        : []
    );
    await expect(storeWith(mismatchedGrant.tx).store.end(endInput)).resolves.toBeNull();
    expect(mismatchedGrant.statements).toHaveLength(2);
    expect(mismatchedGrant.inserts).toHaveLength(0);
    expect(mismatchedGrant.updates).toHaveLength(0);
  });

  it('ends an active grant with an inlined statement_timestamp() and audits once', async () => {
    const { tx, statements, inserts, updates, dialect } = scriptedTx((_text, _params, index) =>
      index === 1
        ? [
            {
              retired: true,
              retired_authorization_id: 'auth-1',
              retired_allocation_id: 'alloc-1',
              grant_id: 'grant-1',
              grant_authorization_id: 'auth-1',
              grant_allocation_id: 'alloc-1',
              grant_status: 'active',
            },
          ]
        : []
    );
    const { store } = storeWith(tx);

    await expect(store.end(endInput)).resolves.toEqual([]);

    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(1);
    const endedAt = updates[0]?.values.endedAt as SQL;
    expect(dialect.sqlToQuery(endedAt).sql).toContain('statement_timestamp()');
    expect(statements.some(statement => /select\s+statement_timestamp/i.test(statement.text))).toBe(
      false
    );
    expect(
      statements.some(statement => statement.params.includes('ai.kilo.uts.grant.revoked'))
    ).toBe(true);
  });
});
