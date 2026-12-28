import {
  BITBUCKET_CODE_REVIEW_SCOPES,
  UTS_DIRECT_WORKFLOW_CLAIM_KEYS,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { getTableName, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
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
  joinTables: string[];
  lock?: { strength: string; of: string[] };
  lockTargets?: string[];
  sql: string;
};

type ExecuteQuery = { phase: 'drizzle' | 'transaction'; sql: string; params: unknown[] };

type BindingRow = {
  accountId: string;
  orgId: string | null;
  ssoConnectionId: string | null;
  primaryEmail?: string | null;
};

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
  createdAt: string;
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
  /** The organization's code reviewer bot is blocked, tombstoned or revoked. */
  reviewerBotRevoked: false,
  grantRevocationLock: null as {
    wait: Promise<void>;
    waiting: Promise<void>;
    markWaiting: () => void;
    release: () => void;
    observed: boolean;
  } | null,
};

function reset() {
  state.queries.length = 0;
  state.executes.length = 0;
  state.binding = undefined;
  state.grant = undefined;
  seededFaults.preparedHold = false;
  seededFaults.exclusiveSubjectLock = false;
  seededFaults.reviewerBotRevoked = false;
  seededFaults.grantRevocationLock = null;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function holdWorkflowGrantRowLock() {
  const wait = deferred<void>();
  const waiting = deferred<void>();
  const lock = {
    wait: wait.promise,
    waiting: waiting.promise,
    markWaiting: () => waiting.resolve(undefined),
    release: () => wait.resolve(undefined),
    observed: false,
  };
  seededFaults.grantRevocationLock = lock;
  return {
    waiting: lock.waiting,
    observed: () => lock.observed,
    commitRevoked: () => {
      if (state.grant !== undefined) state.grant = { ...state.grant, grantStatus: 'revoked' };
      seededFaults.grantRevocationLock = null;
      lock.release();
    },
    rollback: () => {
      seededFaults.grantRevocationLock = null;
      lock.release();
    },
  };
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
      const joinTables: string[] = [];
      let lock: SelectQuery['lock'];
      let lockTargets: string[] | undefined;
      const builder = {
        from(source: unknown) {
          table = getTableName(source as never);
          return builder;
        },
        innerJoin(source: unknown) {
          joins += 1;
          joinTables.push(getTableName(source as never));
          return builder;
        },
        leftJoin(source: unknown) {
          joins += 1;
          joinTables.push(getTableName(source as never));
          return builder;
        },
        where(where: SQL) {
          condition = where;
          return builder;
        },
        for(strength: string, config?: { of?: unknown }) {
          const of = config?.of;
          const targets = Array.isArray(of) ? of : of === undefined ? [] : [of];
          lock = {
            strength,
            of: targets.map(target => getTableName(target as never)),
          };
          // Mirror PostgreSQL: `FOR SHARE OF` accepts only unqualified relation names.
          lockTargets = targets.map(target => dialect.sqlToQuery(sql`${target as SQLWrapper}`).sql);
          return builder;
        },
        then<Result = Record<string, unknown>[]>(
          onFulfilled?: (value: Record<string, unknown>[]) => Result,
          onRejected?: (reason: unknown) => unknown
        ) {
          const compiled = dialect.sqlToQuery(condition ?? sql`true`);
          state.queries.push({
            phase,
            table,
            keys,
            joins,
            joinTables,
            lock,
            lockTargets,
            sql: compiled.sql,
          });
          const run = async (): Promise<Record<string, unknown>[]> => {
            if (lockTargets?.some(target => target.includes('.')))
              throw new IdentityStoreError('permanent', {
                sqlState: '42601',
                constraint: undefined,
                table: undefined,
                systemCode: undefined,
              });
            if (
              table === 'workflow_grants' &&
              phase === 'drizzle' &&
              keys.includes('ssoConnectionId')
            ) {
              return state.binding === undefined ? [] : [{ ...state.binding }];
            }
            if (table === 'workflow_grants') {
              const held = seededFaults.grantRevocationLock;
              const locksGrant =
                lock !== undefined &&
                lock.strength === 'share' &&
                lock.of.includes('workflow_grants');
              if (held !== null && locksGrant) {
                held.observed = true;
                held.markWaiting();
                await held.wait;
              }
              return state.grant === undefined ? [] : [{ ...state.grant }];
            }
            return [];
          };
          return run().then(onFulfilled, onRejected);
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
      if (compiled.sql.includes(' as live'))
        return { rows: [{ live: !seededFaults.reviewerBotRevoked }] };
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
    createdAt: '2026-01-01T00:00:00.000Z',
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

  it('locks the transactional workflow_grant row FOR SHARE OF workflow_grants across the joins', async () => {
    state.binding = { accountId: ACCOUNT, orgId: ORG, ssoConnectionId: CONNECTION };
    state.grant = grantRow();

    const grants = identityStoreWorkflowGrants(fakeStore(), ports);
    await expect(grants.mint(mintInput)).resolves.toMatchObject({ outcome: 'issued' });

    const grantQuery = transactionQueries().find(query => query.table === 'workflow_grants');
    expect(grantQuery).toBeDefined();
    expect(grantQuery?.joinTables).toEqual(['accounts', 'work_sources']);
    // PostgreSQL rejects FOR SHARE over the nullable work_sources side, so lock only the grant;
    // it also rejects schema-qualified names in the OF list, so the target must stay unqualified.
    expect(grantQuery?.lock).toEqual({ strength: 'share', of: ['workflow_grants'] });
    expect(grantQuery?.lockTargets).toEqual(['"workflow_grants"']);
  });

  it('seeded fault: a concurrent revocation holding the workflow_grants row lock blocks minting until commit', async () => {
    state.binding = { accountId: ACCOUNT, orgId: ORG, ssoConnectionId: CONNECTION };
    state.grant = grantRow();
    const revocation = holdWorkflowGrantRowLock();

    const grants = identityStoreWorkflowGrants(fakeStore(), ports);
    const minted = grants.mint(mintInput);
    await Promise.race([revocation.waiting, minted.then(() => 'mint settled')]);

    // The revocation commits status = 'revoked' while still holding its exclusive row lock.
    revocation.commitRevoked();
    await expect(minted).resolves.toEqual({ outcome: 'grant_inactive' });
    expect(revocation.observed()).toBe(true);
    expect(workflowTokenAudits()).toEqual(['ai.kilo.uts.workflow_token.denied']);
  });

  it('seeded fault: minting resumes and issues after a concurrent revocation rolls back', async () => {
    state.binding = { accountId: ACCOUNT, orgId: ORG, ssoConnectionId: CONNECTION };
    state.grant = grantRow();
    const revocation = holdWorkflowGrantRowLock();

    const grants = identityStoreWorkflowGrants(fakeStore(), ports);
    const minted = grants.mint(mintInput);
    await Promise.race([revocation.waiting, minted.then(() => 'mint settled')]);

    revocation.rollback();
    await expect(minted).resolves.toMatchObject({ outcome: 'issued' });
    expect(revocation.observed()).toBe(true);
    expect(workflowTokenAudits()).toEqual(['ai.kilo.uts.workflow_token.issued']);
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

  it('signs exactly the direct workflow claim keys on a successful mint', async () => {
    state.binding = { accountId: ACCOUNT, orgId: ORG, ssoConnectionId: CONNECTION };
    state.grant = grantRow({
      purpose: ROUTE_PURPOSE,
      requestingWorkload: ROUTE_WORKLOAD,
      scopes: [ROUTE_SCOPE],
    });
    const grants = identityStoreWorkflowGrants(fakeStore(), ports);
    const signed: Record<string, unknown>[] = [];
    const deps: WorkflowTokenDeps = {
      config: {
        environment: 'development',
        endpoints: { issuer: 'https://uts.test' },
      } as unknown as WorkflowTokenDeps['config'],
      callers: async () => ({ status: 'verified' as const, workload: ROUTE_WORKLOAD }),
      scopes: utsScopeEntry,
      sign: async (_grantId, claims) => {
        signed.push(...claims.map(claim => ({ ...claim }) as unknown as Record<string, unknown>));
        return { status: 'signed' as const, tokens: ['minted-token'] };
      },
      grants: work => work(grants),
      policies: {
        status: 'on',
        policies: [{ workload: ROUTE_WORKLOAD, purpose: ROUTE_PURPOSE, scopes: [ROUTE_SCOPE] }],
      },
      nowSeconds: () => 1_700_000_000,
      windows: newExchangeWindows(),
    };
    const response = await handleWorkflowTokenRequest(
      new Request('https://uts.test/internal/workflow-tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_id: GRANT_ID, scope: ROUTE_SCOPE }),
      }),
      deps
    );
    expect(response.status).toBe(200);
    expect(signed).toHaveLength(1);
    expect(Object.keys(signed[0]).sort()).toEqual([...UTS_DIRECT_WORKFLOW_CLAIM_KEYS].sort());
  });

  it('names, locks and re-checks the code reviewer bot of a Bitbucket review token', async () => {
    const scope = BITBUCKET_CODE_REVIEW_SCOPES.pullRequest;
    const bot = `bot-code-review-${ORG}`;
    state.binding = { accountId: ACCOUNT, orgId: ORG, ssoConnectionId: CONNECTION };
    state.grant = grantRow({ purpose: 'git-forge', requestingWorkload: 'web', scopes: [scope] });
    let botIsMember = true;
    const orgs = vi.fn(async () => ({
      outcome: 'ok' as const,
      organizations: botIsMember
        ? [{ id: ORG, name: 'Org', role: 'member' as const, ssoEnforcement: 'off' as const }]
        : [],
      authority_version: 42,
    }));
    const mint = () =>
      identityStoreWorkflowGrants(fakeStore(), { ...ports, orgs }).mint({
        ...mintInput,
        workload: 'web',
        scope,
        purposes: ['git-forge'],
      });

    await expect(mint()).resolves.toMatchObject({ outcome: 'issued', subjectId: bot });
    const executes = transactionExecutes();
    expect(
      executes.some(
        execute =>
          execute.sql.includes('pg_try_advisory_xact_lock_shared') && execute.params.includes(bot)
      )
    ).toBe(true);
    expect(orgs).toHaveBeenCalledWith(
      expect.objectContaining({ appUserId: bot, appOrganizationId: ORG })
    );
    const fence = executes.find(
      execute => execute.sql.includes('fenced') && execute.params.includes(bot)
    );
    expect(fence?.params).toContain('42');
    const issued = executes.find(execute =>
      execute.params.includes('ai.kilo.uts.workflow_token.issued')
    );
    expect(issued?.params).toContain(bot);

    state.executes.length = 0;
    seededFaults.reviewerBotRevoked = true;
    await expect(mint()).resolves.toEqual({ outcome: 'account_inactive' });
    expect(workflowTokenAudits()).toEqual(['ai.kilo.uts.workflow_token.denied']);

    // Web removed the bot from the organization and wrote no local revocation.
    seededFaults.reviewerBotRevoked = false;
    botIsMember = false;
    await expect(mint()).resolves.toEqual({ outcome: 'membership_denied' });
  });

  it('skips both authority prefetches when the grant binding is absent', async () => {
    state.binding = undefined;

    const grants = identityStoreWorkflowGrants(fakeStore(), ports);
    const result = await grants.mint(mintInput);

    expect(result.outcome).toBe('grant_inactive');
    expect(mocks.resolveOrgAuthorityOrNull).not.toHaveBeenCalled();
    expect(mocks.ssoAuthorityForConnection).not.toHaveBeenCalled();
  });

  it('honors personal-domain SSO mode when minting a personal workflow grant (observe allows with telemetry, enforce blocks)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const domainPorts = {
      orgs: async () => ({ outcome: 'ok' as const, organizations: [] }),
      sso: vi.fn(async () => ({
        outcome: 'ok' as const,
        appOrganizationId: ORG,
        orgName: 'Acme',
        workosOrganizationId: 'org_workos_1',
        workosConnectionIds: [CONNECTION],
        workosConnectionId: CONNECTION,
        verifiedDomains: ['acme.example'],
        enforcement: 'required' as const,
      })),
    };
    state.binding = { ...PERSONAL_BINDING, primaryEmail: 'alice@acme.example' };
    state.grant = personalGrant();
    try {
      const observedGrants = identityStoreWorkflowGrants(fakeStore(), domainPorts, {
        personalDomainSsoMode: 'observe',
      });
      await expect(observedGrants.mint(mintInput)).resolves.toMatchObject({ outcome: 'issued' });
      expect(domainPorts.sso).toHaveBeenCalledWith(
        { kind: 'domain', domain: 'acme.example' },
        { allowCachedDomainMiss: true }
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'workflow_grant',
        mode: 'observe',
        hasProof: false,
        orgId: ORG,
      });

      warn.mockClear();
      const enforcedGrants = identityStoreWorkflowGrants(fakeStore(), domainPorts, {
        personalDomainSsoMode: 'enforce',
      });
      await expect(enforcedGrants.mint(mintInput)).resolves.toEqual({ outcome: 'grant_inactive' });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'workflow_grant',
        mode: 'enforce',
        hasProof: false,
        orgId: ORG,
      });
    } finally {
      warn.mockRestore();
    }
  });
});
