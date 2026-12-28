import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  type SelectedOrganizationMcpCurrentRequest,
} from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClientModule from '../../src/db/client';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { selectedOrganizationMcpCurrent } from '../../src/subjects/selected-organization-mcp';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONNECTION = 'conn_target';
const WORKOS_ORGANIZATION = 'org_target';
const BROWSER_SESSION = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const GRANT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CLIENT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SUBJECT = 'dev:subject';

type Query = { kind: 'select' | 'execute'; table: string; sql: string; tables: string[] };

const state = vi.hoisted(() => ({
  events: [] as string[],
  dbOpened: 0,
  transactionCalls: 0,
  locked: true,
  held: false,
  authorityVersionRows: [] as Record<string, unknown>[],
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
  const respondSelect = (table: string): Record<string, unknown>[] => {
    if (table === 'subject_operations') return state.authorityVersionRows;
    if (table === 'third_party_grant_families') return state.grantRows;
    return [];
  };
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
        let table = tables[0] ?? '';
        if (tables.includes('subject_operations')) table = 'subject_operations';
        else if (tables.includes('family')) table = 'third_party_grant_families';
        else if (tables.includes('browser_sessions')) table = 'browser_sessions';
        state.queries.push({ kind: 'select', table, sql: compiled.sql, tables: [...tables] });
        return Promise.resolve(respondSelect(table)).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }
  const tx = {
    execute: async (query: SQL) => {
      const compiled = dialect.sqlToQuery(query);
      state.queries.push({ kind: 'execute', table: '', sql: compiled.sql, tables: [] });
      if (compiled.sql.toLowerCase().includes('pg_try_advisory_xact_lock_shared')) {
        return { rows: [{ locked: state.locked }] };
      }
      if (compiled.sql.includes('authority_holds')) {
        const versionFenced =
          compiled.sql.includes('subject_operations') && state.authorityVersionRows.length > 0;
        return { rows: [{ fenced: state.held || versionFenced }] };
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

const listed = (ssoEnforcement: 'required' | 'optional' | 'off') => ({
  id: ORG,
  name: 'Target',
  role: 'member' as const,
  ssoEnforcement,
});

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

const request: SelectedOrganizationMcpCurrentRequest = {
  subject: SUBJECT,
  grantId: GRANT,
  clientId: CLIENT,
  organizationId: ORG,
  scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
};

const readyEnv = { IDENTITY_STORE: { connectionString: 'postgres://unused' } };
const ctx = { waitUntil: () => undefined };

function port() {
  const current = selectedOrganizationMcpCurrent(readyEnv, ctx, ports());
  if (current === undefined) throw new Error('expected a ready MCP current port');
  return current;
}

function setMemberAuthority(authorityVersion = 5) {
  state.orgsResponse = {
    outcome: 'ok',
    organizations: [listed('optional')],
    authority_version: authorityVersion,
  };
  state.ssoResponse = ssoAnswer;
}

function setLiveGrant() {
  state.grantRows = [
    {
      browserId: BROWSER_SESSION,
      connection: CONNECTION,
      organization: WORKOS_ORGANIZATION,
      activation: 'activation',
      sessionConnection: CONNECTION,
      sessionOrganization: WORKOS_ORGANIZATION,
      sessionActivation: 'activation',
      sessionAuthTimeMatches: true,
      sessionAmr: ['sso'],
    },
  ];
}

beforeEach(() => {
  state.events.length = 0;
  state.dbOpened = 0;
  state.transactionCalls = 0;
  state.locked = true;
  state.held = false;
  state.authorityVersionRows = [];
  state.grantRows = [];
  state.queries.length = 0;
  state.orgsResponse = {};
  state.ssoResponse = {};
});

describe('selectedOrganizationMcpCurrent', () => {
  it('is undefined while the identity store is unprovisioned', () => {
    expect(selectedOrganizationMcpCurrent({}, ctx, ports())).toBeUndefined();
  });

  it('answers a non-matching scope without invoking authority ports or opening a connection', async () => {
    setMemberAuthority();
    setLiveGrant();
    await expect(
      port()({
        ...request,
        scope: 'kilo-mcp:catalog.invoke' as SelectedOrganizationMcpCurrentRequest['scope'],
      })
    ).resolves.toEqual({ current: false });
    expect(state.events).toEqual([]);
    expect(state.dbOpened).toBe(0);
  });

  it('resolves org authority before opening the database connection', async () => {
    setMemberAuthority();
    setLiveGrant();

    await expect(port()(request)).resolves.toEqual({ current: true });

    expect(state.dbOpened).toBe(1);
    const dbOpen = state.events.indexOf('db-open');
    expect(dbOpen).toBeGreaterThan(-1);
    expect(state.events.indexOf('orgs')).toBeLessThan(dbOpen);
    expect(state.events.indexOf('sso')).toBeLessThan(dbOpen);
  });

  it('returns not current when the session activation differs from the grant', async () => {
    setMemberAuthority();
    setLiveGrant();
    state.grantRows[0]!.sessionActivation = 'other-activation';

    await expect(port()(request)).resolves.toEqual({ current: false });
  });

  it('skips the database on a not_member authority', async () => {
    state.orgsResponse = { outcome: 'ok', organizations: [], authority_version: 5 };
    state.ssoResponse = ssoAnswer;

    await expect(port()(request)).resolves.toEqual({ current: false });

    expect(state.events).toContain('orgs');
    expect(state.dbOpened).toBe(0);
    expect(state.transactionCalls).toBe(0);
    expect(state.queries).toEqual([]);
  });

  it('skips the database when no organization authority is available', async () => {
    await expect(
      port()({ ...request, organizationId: null as unknown as string })
    ).resolves.toEqual({ current: false });
    expect(state.dbOpened).toBe(0);
    expect(state.events).toEqual([]);
  });

  it('acquires the shared subject lock, fuses hold and version fencing, and joins the browser session in the grant check', async () => {
    setMemberAuthority(5);
    setLiveGrant();

    await expect(port()(request)).resolves.toEqual({ current: true });

    expect(state.transactionCalls).toBe(1);
    const lock = state.queries.findIndex(query =>
      query.sql.toLowerCase().includes('pg_try_advisory_xact_lock_shared')
    );
    const fence = state.queries.findIndex(
      query =>
        query.kind === 'execute' &&
        query.sql.includes('authority_holds') &&
        query.sql.includes('subject_operations')
    );
    const grants = state.queries.filter(query => query.table === 'third_party_grant_families');
    const grant = state.queries.findIndex(
      query =>
        query.table === 'third_party_grant_families' &&
        query.tables.some(name => name === 'browser' || name === 'browser_sessions')
    );
    expect(lock).toBeGreaterThan(-1);
    expect(fence).toBeGreaterThan(lock);
    expect(grant).toBeGreaterThan(fence);
    expect(grants).toHaveLength(1);
    expect(
      state.queries.filter(query => query.kind === 'select' && query.table === 'subject_operations')
    ).toHaveLength(0);
    expect(state.queries.filter(query => query.table === 'browser_sessions')).toHaveLength(0);
  });

  it('returns not current when a newer subject operation fences the authority version', async () => {
    setMemberAuthority(5);
    setLiveGrant();
    state.authorityVersionRows = [{ operationId: 'newer-operation' }];

    await expect(port()(request)).resolves.toEqual({ current: false });

    expect(state.transactionCalls).toBe(1);
    expect(
      state.queries.some(
        query => query.kind === 'execute' && query.sql.includes('subject_operations')
      )
    ).toBe(true);
    expect(
      state.queries.filter(query => query.kind === 'select' && query.table === 'subject_operations')
    ).toHaveLength(0);
    expect(
      state.queries.filter(query => query.table === 'third_party_grant_families')
    ).toHaveLength(0);
    expect(state.queries.filter(query => query.table === 'browser_sessions')).toHaveLength(0);
  });

  it('returns not current for a held subject before the authority fence or grant read', async () => {
    setMemberAuthority(5);
    setLiveGrant();
    state.held = true;

    await expect(port()(request)).resolves.toEqual({ current: false });

    expect(state.queries.filter(query => query.table === 'subject_operations')).toHaveLength(0);
    expect(
      state.queries.filter(query => query.table === 'third_party_grant_families')
    ).toHaveLength(0);
  });

  it('still enters the transaction for unavailable authority and answers missing grants not current', async () => {
    state.orgsResponse = { outcome: 'retry' };
    state.ssoResponse = ssoAnswer;

    await expect(port()(request)).resolves.toEqual({ current: false });

    expect(state.dbOpened).toBe(1);
    expect(state.transactionCalls).toBe(1);
    expect(state.queries.filter(query => query.sql.includes('subject_operations'))).toHaveLength(0);
    expect(
      state.queries.filter(query => query.table === 'third_party_grant_families')
    ).toHaveLength(1);
  });

  it('throws a retryable 40001 for unavailable authority with an active local grant', async () => {
    state.orgsResponse = { outcome: 'retry' };
    state.ssoResponse = ssoAnswer;
    setLiveGrant();

    await expect(port()(request)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
  });
});
