import { utsScopeEntry } from '@kilocode/uts-contracts';
import { getTableName, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../../src/db/client';
import { newExchangeWindows } from '../../src/exchange/limits';
import type * as SsoAuthorityPorts from '../../src/sso-authority/ports';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import {
  handleWorkflowTokenRequest,
  type WorkflowTokenDeps,
} from '../../src/workflow-grants/routes';
import { identityStoreWorkflowGrants } from '../../src/workflow-grants/store';

const mocks = vi.hoisted(() => ({
  resolveOrgAuthorityOrNull: vi.fn(),
  ssoAuthorityForConnection: vi.fn(),
}));

vi.mock('../../src/sso-authority/ports', async importOriginal => {
  const actual = await importOriginal<typeof SsoAuthorityPorts>();
  return {
    ...actual,
    resolveOrgAuthorityOrNull: mocks.resolveOrgAuthorityOrNull,
    ssoAuthorityForConnection: mocks.ssoAuthorityForConnection,
  };
});

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GRANT_ID = '22222222-2222-4222-8222-222222222222';
const CONNECTION = 'conn_workflow';
const SCOPE = 'cloud-agent-next:slack.session.launch';
const WORKLOAD = 'cloud-agent-next';
const ROUTE_WORKLOAD = 'web';
const ROUTE_PURPOSE = 'code-review';
const ROUTE_SCOPE = 'cloud-agent-next:sessions.read';

const dialect = new PgDialect();

type SelectQuery = {
  phase: 'drizzle' | 'transaction';
  table: string;
  keys: string[];
  joins: number;
  sql: string;
};

type ExecuteQuery = { phase: 'drizzle' | 'transaction'; sql: string; params: unknown[] };

type BindingRow = { accountId: string; orgId: string | null; ssoConnectionId: string | null };

type GrantRow = {
  accountId: string;
  orgId: string | null;
  purpose: string;
  requestingWorkload: string;
  scopes: string[];
  factory: null;
  serverMigration: boolean;
  ssoConnectionId: string | null;
  ssoOrganizationId: string | null;
  grantStatus: string;
  accountStatus: string;
  notRevoked: boolean;
  bound: boolean;
};

const state = {
  queries: [] as SelectQuery[],
  executes: [] as ExecuteQuery[],
  binding: undefined as BindingRow | undefined,
  grant: undefined as GrantRow | undefined,
};

/** Deterministic local fault seed for the stub database; no live system receives faults. */
const seededFaults = {
  preparedHold: false,
  exclusiveSubjectLock: false,
};

function reset() {
  state.queries.length = 0;
  state.executes.length = 0;
  state.binding = undefined;
  state.grant = undefined;
  seededFaults.preparedHold = false;
  seededFaults.exclusiveSubjectLock = false;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

function makeDb(phase: SelectQuery['phase']): UtsDb {
  return {
    select(fields?: unknown) {
      const keys =
        fields !== null && typeof fields === 'object'
          ? Object.keys(fields as Record<string, unknown>)
          : [];
      let table = '';
      let condition: SQL | undefined;
      let joins = 0;
      const builder = {
        from(source: unknown) {
          table = getTableName(source as never);
          return builder;
        },
        innerJoin() {
          joins += 1;
          return builder;
        },
        leftJoin() {
          joins += 1;
          return builder;
        },
        where(where: SQL) {
          condition = where;
          return builder;
        },
        then<Result = Record<string, unknown>[]>(
          onFulfilled?: (value: Record<string, unknown>[]) => Result,
          onRejected?: (reason: unknown) => unknown
        ) {
          const compiled = dialect.sqlToQuery(condition ?? sql`true`);
          state.queries.push({ phase, table, keys, joins, sql: compiled.sql });
          let rows: Record<string, unknown>[] = [];
          if (table === 'workflow_grants' && joins === 0 && keys.includes('ssoConnectionId')) {
            rows = state.binding === undefined ? [] : [{ ...state.binding }];
          } else if (table === 'workflow_grants') {
            rows = state.grant === undefined ? [] : [{ ...state.grant }];
          }
          return Promise.resolve(rows).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    async execute(query: SQL) {
      const compiled = dialect.sqlToQuery(query);
      state.executes.push({ phase, sql: compiled.sql, params: compiled.params });
      if (compiled.sql.includes('pg_try_advisory_xact_lock_shared'))
        return { rows: [{ locked: !seededFaults.exclusiveSubjectLock }] };
      if (compiled.sql.includes('pg_advisory_xact_lock_shared')) {
        if (seededFaults.exclusiveSubjectLock)
          throw new IdentityStoreError('retryable', {
            sqlState: '55P03',
            constraint: undefined,
            table: undefined,
            systemCode: undefined,
          });
        return { rows: [] };
      }
      if (compiled.sql.includes('fenced')) return { rows: [{ fenced: seededFaults.preparedHold }] };
      return { rows: [] };
    },
  } as unknown as UtsDb;
}

function fakeStore(): IdentityStore {
  const db = makeDb('drizzle');
  const tx = makeDb('transaction');
  return {
    drizzle: async (work: (db: UtsDb) => Promise<unknown>) => work(db),
    transaction: async (work: (tx: UtsDb) => Promise<unknown>) => work(tx),
  } as unknown as IdentityStore;
}

function member(orgId: string): OrgAuthorityAnswer {
  return {
    kind: 'member',
    organization: { id: orgId, name: 'Org', role: 'owner', ssoEnforcement: 'off' },
    sso: { kind: 'not_checked' },
  };
}

function liveSso(orgId: string, connection: string) {
  return {
    kind: 'ok' as const,
    appOrganizationId: orgId,
    orgName: 'Org',
    workosOrganizationId: orgId,
    workosConnectionIds: [connection],
    workosConnectionId: connection,
    verifiedDomains: [],
    enforcement: 'off' as const,
  };
}

const ports = {
  orgs: async () => ({ outcome: 'ok', organizations: [] }),
  sso: async () => ({ outcome: 'retry' }),
} as unknown as Parameters<typeof identityStoreWorkflowGrants>[1];

const mintInput = {
  environment: 'development',
  workload: WORKLOAD,
  grantId: GRANT_ID,
  scope: SCOPE,
  purposes: [WORKLOAD],
  lifetimeSeconds: 300,
} as const;

function grantRow(overrides: Partial<GrantRow> = {}): GrantRow {
  return {
    accountId: ACCOUNT,
    orgId: ORG,
    purpose: WORKLOAD,
    requestingWorkload: WORKLOAD,
    scopes: [SCOPE],
    factory: null,
    serverMigration: false,
    ssoConnectionId: CONNECTION,
    ssoOrganizationId: ORG,
    grantStatus: 'active',
    accountStatus: 'active',
    notRevoked: true,
    bound: false,
    ...overrides,
  };
}

const PERSONAL_BINDING: BindingRow = { accountId: ACCOUNT, orgId: null, ssoConnectionId: null };

function personalGrant(overrides: Partial<GrantRow> = {}): GrantRow {
  return grantRow({
    orgId: null,
    ssoConnectionId: null,
    ssoOrganizationId: null,
    ...overrides,
  });
}

function transactionExecutes(): ExecuteQuery[] {
  return state.executes.filter(execute => execute.phase === 'transaction');
}

function transactionQueries(): SelectQuery[] {
  return state.queries.filter(query => query.phase === 'transaction');
}

function workflowTokenAudits(): string[] {
  const audits: string[] = [];
  for (const execute of state.executes) {
    if (!execute.sql.includes('audit_events')) continue;
    for (const param of execute.params) {
      if (typeof param === 'string' && param.startsWith('ai.kilo.uts.workflow_token.'))
        audits.push(param);
    }
  }
  return audits;
}

describe('workflow grant mint prefetch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    reset();
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue(member(ORG));
    mocks.ssoAuthorityForConnection.mockResolvedValue(liveSso(ORG, CONNECTION));
  });

  it('reads the binding once and prefetches authority and SSO concurrently without a duplicate lock', async () => {
    state.binding = { accountId: ACCOUNT, orgId: ORG, ssoConnectionId: CONNECTION };
    state.grant = grantRow();
    const authority = deferred<OrgAuthorityAnswer>();
    mocks.resolveOrgAuthorityOrNull.mockReturnValue(authority.promise);

    const grants = identityStoreWorkflowGrants(fakeStore(), ports);
    const minted = grants.mint(mintInput);
    await flush();
    await flush();

    const bindingQueries = state.queries.filter(
      query => query.table === 'workflow_grants' && query.phase === 'drizzle'
    );
    expect(bindingQueries).toHaveLength(1);
    expect(bindingQueries[0].keys).toContain('ssoConnectionId');
    expect(mocks.ssoAuthorityForConnection).toHaveBeenCalledTimes(1);
    expect(mocks.ssoAuthorityForConnection).toHaveBeenCalledWith(ports.sso, CONNECTION);

    authority.resolve(member(ORG));
    const result = await minted;
    expect(result.outcome).toBe('issued');

    const txExecutes = state.executes.filter(execute => execute.phase === 'transaction');
    expect(txExecutes.some(execute => execute.sql.includes('pg_advisory_xact_lock_shared'))).toBe(
      false
    );
    expect(
      txExecutes.some(execute => execute.sql.includes('pg_try_advisory_xact_lock_shared'))
    ).toBe(true);
  });

  it('enforces the shared subject lock and prepared-hold fence for a personal grant', async () => {
    state.binding = PERSONAL_BINDING;
    state.grant = personalGrant();
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue(null);
    mocks.ssoAuthorityForConnection.mockResolvedValue({ kind: 'absent' });

    const grants = identityStoreWorkflowGrants(fakeStore(), ports);
    const result = await grants.mint(mintInput);

    expect(result.outcome).toBe('issued');
    expect(mocks.ssoAuthorityForConnection).not.toHaveBeenCalled();
    const txExecutes = transactionExecutes();
    expect(txExecutes.some(execute => execute.sql.includes('pg_advisory_xact_lock_shared'))).toBe(
      false
    );
    expect(
      txExecutes.some(execute => execute.sql.includes('pg_try_advisory_xact_lock_shared'))
    ).toBe(true);
    expect(
      txExecutes.some(
        execute => execute.sql.includes('fenced') && execute.sql.includes('authority_holds')
      )
    ).toBe(true);
    expect(txExecutes.some(execute => execute.sql.includes('subject_operations'))).toBe(false);
  });

  it('seeded fault: a prepared authority hold refuses a personal mint retryably with no denied audit', async () => {
    state.binding = PERSONAL_BINDING;
    state.grant = personalGrant({ accountStatus: 'blocked' });
    seededFaults.preparedHold = true;
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue(null);
    mocks.ssoAuthorityForConnection.mockResolvedValue({ kind: 'absent' });

    const grants = identityStoreWorkflowGrants(fakeStore(), ports);

    await expect(grants.mint(mintInput)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(transactionQueries()).toEqual([]);
    expect(
      transactionExecutes().some(execute =>
        execute.sql.includes('pg_try_advisory_xact_lock_shared')
      )
    ).toBe(true);
    expect(workflowTokenAudits()).toEqual([]);
  });

  it('seeded fault: an exclusive subject lock refuses a personal mint fast with retryable 40001', async () => {
    state.binding = PERSONAL_BINDING;
    state.grant = personalGrant();
    seededFaults.exclusiveSubjectLock = true;
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue(null);
    mocks.ssoAuthorityForConnection.mockResolvedValue({ kind: 'absent' });

    const grants = identityStoreWorkflowGrants(fakeStore(), ports);

    await expect(grants.mint(mintInput)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    // The try-lock refuses before reading the grant row or writing an audit event.
    expect(transactionQueries()).toEqual([]);
    expect(workflowTokenAudits()).toEqual([]);
  });

  it('recovers personal minting after a transient prepared hold clears', async () => {
    state.binding = PERSONAL_BINDING;
    state.grant = personalGrant({ accountStatus: 'blocked' });
    seededFaults.preparedHold = true;
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue(null);
    mocks.ssoAuthorityForConnection.mockResolvedValue({ kind: 'absent' });

    const grants = identityStoreWorkflowGrants(fakeStore(), ports);
    await expect(grants.mint(mintInput)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(workflowTokenAudits()).toEqual([]);

    // The hold aborts (or commits restoring active): the prepared row is gone and status is active.
    seededFaults.preparedHold = false;
    state.grant = personalGrant({ accountStatus: 'active' });
    await expect(grants.mint(mintInput)).resolves.toMatchObject({ outcome: 'issued' });
    expect(workflowTokenAudits()).toEqual(['ai.kilo.uts.workflow_token.issued']);
  });

  it('keeps a genuinely blocked personal account terminal when no prepared hold exists', async () => {
    state.binding = PERSONAL_BINDING;
    state.grant = personalGrant({ accountStatus: 'blocked' });
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue(null);
    mocks.ssoAuthorityForConnection.mockResolvedValue({ kind: 'absent' });

    const grants = identityStoreWorkflowGrants(fakeStore(), ports);
    const result = await grants.mint(mintInput);

    expect(result).toEqual({ outcome: 'account_inactive' });
    expect(workflowTokenAudits()).toEqual(['ai.kilo.uts.workflow_token.denied']);
  });

  it('answers 503 under a prepared hold and 403 for a genuinely blocked personal grant', async () => {
    state.binding = PERSONAL_BINDING;
    state.grant = personalGrant({
      accountStatus: 'blocked',
      purpose: ROUTE_PURPOSE,
      requestingWorkload: ROUTE_WORKLOAD,
      scopes: [ROUTE_SCOPE],
    });
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue(null);
    mocks.ssoAuthorityForConnection.mockResolvedValue({ kind: 'absent' });

    const grants = identityStoreWorkflowGrants(fakeStore(), ports);
    const deps = (): WorkflowTokenDeps => ({
      config: {
        environment: 'development',
        endpoints: { issuer: 'https://uts.test' },
      } as unknown as WorkflowTokenDeps['config'],
      callers: async () => ({ status: 'verified' as const, workload: ROUTE_WORKLOAD }),
      scopes: utsScopeEntry,
      sign: async () => {
        throw new Error('unexpected signer call');
      },
      grants: work => work(grants),
      policies: {
        status: 'on',
        policies: [{ workload: ROUTE_WORKLOAD, purpose: ROUTE_PURPOSE, scopes: [ROUTE_SCOPE] }],
      },
      nowSeconds: () => 1_700_000_000,
      windows: newExchangeWindows(),
    });
    const request = () =>
      new Request('https://uts.test/internal/workflow-tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_id: GRANT_ID, scope: ROUTE_SCOPE }),
      });

    seededFaults.preparedHold = true;
    const held = await handleWorkflowTokenRequest(request(), deps());
    expect(held.status).toBe(503);
    expect(held.headers.get('Retry-After')).toBe('2');
    expect(await held.json()).toEqual({ error: 'temporarily_unavailable' });
    expect(workflowTokenAudits()).toEqual([]);

    seededFaults.preparedHold = false;
    const blocked = await handleWorkflowTokenRequest(request(), deps());
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({
      error: 'access_denied',
      error_description: 'account_inactive',
    });
    expect(workflowTokenAudits()).toEqual(['ai.kilo.uts.workflow_token.denied']);
  });

  it('skips both authority prefetches when the grant binding is absent', async () => {
    state.binding = undefined;

    const grants = identityStoreWorkflowGrants(fakeStore(), ports);
    const result = await grants.mint(mintInput);

    expect(result.outcome).toBe('grant_inactive');
    expect(mocks.resolveOrgAuthorityOrNull).not.toHaveBeenCalled();
    expect(mocks.ssoAuthorityForConnection).not.toHaveBeenCalled();
  });
});
