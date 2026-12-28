import {
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  type SelectedOrganizationMobileCurrentRequest,
} from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClientModule from '../../src/db/client';
import { deviceSessions, refreshGrants } from '../../src/db/schema';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { refreshGrantLivenessSql } from '../../src/subjects/predicates';
import { selectedOrganizationMobileCurrent } from '../../src/subjects/selected-organization';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONNECTION = 'conn_target';
const WORKOS_ORGANIZATION = 'org_target';
const GRANT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SUBJECT = 'dev:subject';

type Query = { kind: 'select' | 'execute'; table: string; sql: string };

const state = vi.hoisted(() => ({
  events: [] as string[],
  dbOpened: 0,
  transactionCalls: 0,
  locked: true,
  fenced: false,
  grantRows: [] as Record<string, unknown>[],
  queries: [] as Query[],
  orgsResponse: {} as unknown,
  ssoResponse: {} as unknown,
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const { getTableName, sql } = await import('drizzle-orm');
  const dialect = new PgDialect();
  function selectBuilder() {
    let condition: SQL | undefined;
    const tables: string[] = [];
    const add = (source: unknown) => {
      tables.push(String(getTableName(source as never)));
    };
    const builder = {
      from(source: unknown) {
        add(source);
        return builder;
      },
      innerJoin(source: unknown) {
        add(source);
        return builder;
      },
      leftJoin(source: unknown) {
        add(source);
        return builder;
      },
      where(where: SQL) {
        condition = where;
        return builder;
      },
      limit() {
        return builder;
      },
      for() {
        return builder;
      },
      then<Result = Record<string, unknown>[]>(
        onFulfilled?: (value: Record<string, unknown>[]) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        const compiled = dialect.sqlToQuery(condition ?? sql`true`);
        const table = tables.includes('refresh_grants') ? 'refresh_grants' : (tables[0] ?? '');
        state.queries.push({ kind: 'select', table, sql: compiled.sql });
        const rows = table === 'refresh_grants' ? state.grantRows : [];
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }
  const tx = {
    execute: async (query: SQL) => {
      const compiled = dialect.sqlToQuery(query);
      state.queries.push({ kind: 'execute', table: '', sql: compiled.sql });
      if (compiled.sql.toLowerCase().includes('pg_try_advisory_xact_lock_shared')) {
        return { rows: [{ locked: state.locked }] };
      }
      if (compiled.sql.includes('authority_holds')) {
        return { rows: [{ fenced: state.fenced }] };
      }
      return { rows: [] };
    },
    select: selectBuilder,
  };
  return {
    ...actual,
    withIdentityStore: async (
      _connection: string,
      _context: unknown,
      work: (store: {
        transaction: <Result>(fn: (tx: unknown) => Promise<Result>) => Promise<Result>;
      }) => Promise<unknown>
    ) => {
      state.events.push('db-open');
      state.dbOpened++;
      const store = {
        transaction: async <Result>(fn: (tx: unknown) => Promise<Result>) => {
          state.transactionCalls++;
          return fn(tx);
        },
      };
      return work(store);
    },
  };
});

const listed = {
  id: ORG,
  name: 'Target',
  role: 'member' as const,
  ssoEnforcement: 'optional' as const,
};

const ssoAnswer = {
  outcome: 'ok' as const,
  appOrganizationId: ORG,
  orgName: 'Target',
  workosOrganizationId: WORKOS_ORGANIZATION,
  workosConnectionIds: [CONNECTION],
  workosConnectionId: CONNECTION,
  verifiedDomains: ['target.example'],
  enforcement: 'optional' as const,
};

function ports(calls: string[] = state.events): AuthorityPorts {
  return {
    orgs: async () => {
      calls.push('orgs');
      return state.orgsResponse as Awaited<ReturnType<AuthorityPorts['orgs']>>;
    },
    sso: async () => {
      calls.push('sso');
      return state.ssoResponse as Awaited<ReturnType<AuthorityPorts['sso']>>;
    },
  };
}

const request: SelectedOrganizationMobileCurrentRequest = {
  subject: SUBJECT,
  grantId: GRANT,
  clientId: KILO_MOBILE_CLIENT_ID,
  organizationId: ORG,
  scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
};

const readyEnv = { IDENTITY_STORE: { connectionString: 'postgres://unused' } };
const ctx = { waitUntil: () => undefined };

function port() {
  const current = selectedOrganizationMobileCurrent(readyEnv, ctx, ports());
  if (current === undefined) throw new Error('expected a ready mobile current port');
  return current;
}

function setMemberAuthority(authorityVersion: number | null = 5) {
  state.orgsResponse = {
    outcome: 'ok',
    organizations: [listed],
    ...(authorityVersion === null ? {} : { authority_version: authorityVersion }),
  };
  state.ssoResponse = ssoAnswer;
}

function setLiveGrant() {
  state.grantRows = [{ connection: CONNECTION, organization: WORKOS_ORGANIZATION }];
}

beforeEach(() => {
  state.events.length = 0;
  state.dbOpened = 0;
  state.transactionCalls = 0;
  state.locked = true;
  state.fenced = false;
  state.grantRows = [];
  state.queries.length = 0;
  state.orgsResponse = {};
  state.ssoResponse = {};
});

describe('selectedOrganizationMobileCurrent', () => {
  it('combines the prepared hold and version fence in one statement after the shared lock', async () => {
    setMemberAuthority(5);
    setLiveGrant();

    await expect(port()(request)).resolves.toEqual({ current: true });

    const lockIndex = state.queries.findIndex(query =>
      query.sql.toLowerCase().includes('pg_try_advisory_xact_lock_shared')
    );
    const fenceQueries = state.queries.filter(query => query.sql.includes('authority_holds'));
    const subjectOperationQueries = state.queries.filter(
      query => query.table === 'subject_operations'
    );
    const grantIndex = state.queries.findIndex(query => query.table === 'refresh_grants');
    expect(lockIndex).toBeGreaterThan(-1);
    expect(fenceQueries).toHaveLength(1);
    expect(fenceQueries[0]!.sql).toContain('subject_operations');
    expect(subjectOperationQueries).toHaveLength(0);
    const fenceIndex = state.queries.indexOf(fenceQueries[0]!);
    expect(fenceIndex).toBeGreaterThan(lockIndex);
    expect(grantIndex).toBeGreaterThan(fenceIndex);
  });

  it('does not probe subject_operations without an authority version', async () => {
    setMemberAuthority(null);
    setLiveGrant();

    await expect(port()(request)).resolves.toEqual({ current: true });

    const fenceQueries = state.queries.filter(query => query.sql.includes('authority_holds'));
    expect(fenceQueries).toHaveLength(1);
    expect(fenceQueries[0]!.sql).not.toContain('subject_operations');
    expect(state.queries.filter(query => query.table === 'subject_operations')).toHaveLength(0);
  });

  it('returns not current without throwing on a contended lock', async () => {
    setMemberAuthority(5);
    setLiveGrant();
    state.locked = false;

    await expect(port()(request)).resolves.toEqual({ current: false });

    expect(state.queries.some(query => query.sql.includes('authority_holds'))).toBe(false);
    expect(state.queries.some(query => query.table === 'refresh_grants')).toBe(false);
  });

  it('returns not current for a fenced subject before reading refresh grants', async () => {
    setMemberAuthority(5);
    setLiveGrant();
    state.fenced = true;

    await expect(port()(request)).resolves.toEqual({ current: false });

    expect(state.queries.some(query => query.sql.includes('authority_holds'))).toBe(true);
    expect(state.queries.some(query => query.table === 'refresh_grants')).toBe(false);
  });

  it('returns not current for a missing grant or mismatched proof without throwing', async () => {
    setMemberAuthority(5);
    await expect(port()(request)).resolves.toEqual({ current: false });

    setLiveGrant();
    state.grantRows = [{ connection: 'conn_other', organization: WORKOS_ORGANIZATION }];
    await expect(port()(request)).resolves.toEqual({ current: false });
  });

  it('still probes only the prepared hold for unavailable authority', async () => {
    state.orgsResponse = { outcome: 'retry' };
    state.ssoResponse = ssoAnswer;

    await expect(port()(request)).resolves.toEqual({ current: false });

    expect(state.dbOpened).toBe(1);
    expect(state.transactionCalls).toBe(1);
    const fenceQueries = state.queries.filter(query => query.sql.includes('authority_holds'));
    expect(fenceQueries).toHaveLength(1);
    expect(fenceQueries[0]!.sql).not.toContain('subject_operations');
    expect(state.queries.some(query => query.table === 'refresh_grants')).toBe(true);
  });

  it('uses the shared refresh-grant liveness predicate for the mobile org check', async () => {
    setMemberAuthority(5);
    setLiveGrant();

    await expect(port()(request)).resolves.toEqual({ current: true });

    const dialect = new PgDialect();
    const shared = dialect.sqlToQuery(
      refreshGrantLivenessSql({
        status: refreshGrants.status,
        deviceStatus: deviceSessions.status,
        expiresAt: refreshGrants.expiresAt,
        idleExpiresAt: refreshGrants.idleExpiresAt,
      })
    ).sql;
    const grantQuery = state.queries.find(query => query.table === 'refresh_grants');
    expect(grantQuery).toBeDefined();
    expect(grantQuery!.sql).toContain(shared);
    expect(grantQuery!.sql).not.toContain('least(');
  });
});
