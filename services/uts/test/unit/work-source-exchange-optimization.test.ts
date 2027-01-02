import {
  UTS_ENDPOINTS,
  UTS_EXCHANGE_POLICY,
  type WorkGrantExchangeRule,
} from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, SHARED_OPERATION_DEADLINE_MS } from '../../src/db/client';
import type * as DbClient from '../../src/db/client';
import { newExchangeWindows } from '../../src/exchange/limits';
import type { AuthorityPorts, OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';
import { exchangeWorkSource, handleWorkSourceDerive } from '../../src/workflow-grants/work-source';
import { workSources } from '../../src/workflow-grants/work-source-store';

/**
 * Exchange runs its pre-read, authority resolution, link validation, principal resolution and
 * membership checks before opening one transaction on the request's single connection. Derived
 * grants lock parent before child, and direct store callers without callbacks keep receiving the
 * validate_link and resolve_principal outcomes.
 */

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const RESOLVED_ID = '33333333-3333-4333-8333-333333333333';
const PARENT_ID = '44444444-4444-4444-8444-444444444444';
const PARENT_ACCOUNT_ID = '88888888-8888-4888-8888-888888888888';
const GRANT_ID = '55555555-5555-4555-8555-555555555555';
const CONNECTION_ID = 'conn_live';
const WORKOS_ORG = 'workos_org_live';
const dialect = new PgDialect();

const actor = 'security-auto-analysis';
const scope = 'cloud-agent-next:security-analysis.control';
const target = `finding:${'66666666-6666-4666-8666-666666666666'}:${'a'.repeat(64)}`;
const root = 'security-config:77777777-7777-4777-8777-777777777777';

const rule = (() => {
  const found = UTS_EXCHANGE_POLICY[actor]?.find(
    (entry): entry is WorkGrantExchangeRule =>
      entry.source !== 'access_token' && entry.targetScope === scope
  );
  if (found === undefined) throw new Error('Missing security exchange rule');
  return found;
})();

const mocks = vi.hoisted(() => ({
  withIdentityStore: vi.fn(),
  workSourceExchangeCandidate: vi.fn(),
  workSourceChain: vi.fn(),
  liveHandleAuthorityTarget: vi.fn(),
  admitWorkflowAuthorizer: vi.fn(),
  insertWorkflowGrant: vi.fn(),
  revokeWorkflowGrant: vi.fn(),
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return { ...actual, withIdentityStore: mocks.withIdentityStore };
});

vi.mock('../../src/sso-authority/prefetch', () => ({
  liveHandleAuthorityTarget: mocks.liveHandleAuthorityTarget,
  workSourceChain: mocks.workSourceChain,
  workSourceExchangeCandidate: mocks.workSourceExchangeCandidate,
}));

vi.mock('../../src/workflow-grants/store', () => ({
  admitWorkflowAuthorizer: mocks.admitWorkflowAuthorizer,
  insertWorkflowGrant: mocks.insertWorkflowGrant,
  revokeWorkflowGrant: mocks.revokeWorkflowGrant,
}));

function candidate(
  overrides: {
    source?: {
      orgId?: string | null;
      principal?: string;
      ssoConnectionId?: string | null;
      ssoOrganizationId?: string | null;
      parentGrantId?: string | null;
      root?: string | null;
    };
    parent?: {
      orgId?: string | null;
      principal?: string;
      ssoConnectionId?: string | null;
      ssoOrganizationId?: string | null;
    } | null;
    accountId?: string;
    parentAccountId?: string;
  } = {}
) {
  const source = {
    orgId: ORG_ID,
    principal: 'security_actor',
    ssoConnectionId: CONNECTION_ID,
    ssoOrganizationId: WORKOS_ORG,
    parentGrantId: PARENT_ID,
    root,
    ...overrides.source,
  };
  const parentFields =
    overrides.parent === null
      ? null
      : {
          orgId: source.orgId,
          principal: source.principal,
          ssoConnectionId: source.ssoConnectionId,
          ssoOrganizationId: source.ssoOrganizationId,
          ...overrides.parent,
        };
  const accountId = overrides.accountId ?? ACCOUNT_ID;
  const parentAccountId = overrides.parentAccountId ?? ACCOUNT_ID;
  const binding = {
    accountId,
    orgId: source.orgId,
    ssoConnectionId: source.ssoConnectionId,
    primaryEmail: 'alice@example.com',
  };
  const parentBinding = {
    accountId: parentAccountId,
    orgId: parentFields?.orgId ?? source.orgId,
    ssoConnectionId: parentFields?.ssoConnectionId ?? source.ssoConnectionId,
    primaryEmail: parentAccountId === accountId ? 'alice@example.com' : 'parent@example.com',
  };
  const hasParent = source.parentGrantId !== null && overrides.parent !== null;
  return {
    source,
    parent: hasParent ? parentFields : null,
    chain: hasParent ? [binding, parentBinding] : [binding],
  };
}

function childRow(overrides: Record<string, unknown> = {}) {
  return {
    target,
    orgId: ORG_ID,
    authorizer: ACCOUNT_ID,
    createdAt: '2026-01-01T00:00:00.000Z',
    principal: 'security_actor',
    parentGrantId: PARENT_ID,
    root,
    ssoConnectionId: CONNECTION_ID,
    ssoOrganizationId: WORKOS_ORG,
    ...overrides,
  };
}

function parentRow(overrides: Record<string, unknown> = {}) {
  return childRow({
    target: root,
    parentGrantId: null,
    root: null,
    ...overrides,
  });
}

let connections: string[] = [];
let deadlines: (number | undefined)[] = [];
let txCalls = 0;
let lockRows: unknown[] = [];
let eligibleRows: unknown[] = [];
let lockIndex = 0;
let selectLogs: {
  joins: string[];
  where: { sql: string; params: unknown[] } | null;
  lockMode: string | null;
}[] = [];
let executeLogs: { sql: string; params: unknown[]; text: string }[] = [];
let fenceMode: 'ok' | 'contended' | 'fenced' = 'ok';

function compile(value: unknown): { sql: string; params: unknown[] } {
  if (value !== null && typeof value === 'object' && 'queryChunks' in value)
    return dialect.sqlToQuery(value as SQL);
  return { sql: String(value), params: [] };
}

function statementText(query: unknown): { sql: string; params: unknown[]; text: string } {
  const compiled = compile(query);
  const text = `${compiled.sql} ${compiled.params
    .map(param => (typeof param === 'string' ? param : JSON.stringify(param)))
    .join(' ')}`;
  return { ...compiled, text };
}

function builder() {
  let locked = false;
  let limited = false;
  const record: {
    joins: string[];
    where: { sql: string; params: unknown[] } | null;
    lockMode: string | null;
  } = { joins: [], where: null, lockMode: null };
  const query = {
    from() {
      record.joins.push('from');
      return query;
    },
    innerJoin() {
      record.joins.push('inner');
      return query;
    },
    leftJoin() {
      record.joins.push('left');
      return query;
    },
    where(condition?: unknown) {
      if (condition !== undefined) record.where = compile(condition);
      return query;
    },
    orderBy() {
      return query;
    },
    limit() {
      limited = true;
      return query;
    },
    for(mode?: string) {
      locked = true;
      record.lockMode = mode ?? null;
      return query;
    },
    then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
      selectLogs.push({ ...record });
      let rows: unknown[];
      if (locked) {
        const row = lockRows[lockIndex];
        lockIndex += 1;
        rows = row === undefined ? [] : [row];
      } else if (limited) {
        rows = [];
      } else {
        rows = eligibleRows;
      }
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
  return query;
}

function fakeTx() {
  return {
    select: () => builder(),
    insert: () => ({ values: async () => undefined }),
    execute: async (query: unknown) => {
      const statement = statementText(query);
      executeLogs.push(statement);
      if (statement.text.includes('pg_try_advisory_xact_lock_shared')) {
        return { rows: [{ locked: fenceMode !== 'contended' }] };
      }
      if (statement.text.includes('fenced')) return { rows: [{ fenced: fenceMode === 'fenced' }] };
      return { rows: [] };
    },
  };
}

const okOrgs = (role: 'owner' | 'member') => ({
  outcome: 'ok' as const,
  organizations: [{ id: ORG_ID, name: 'Acme', role, ssoEnforcement: 'off' as const }],
});

const okSso = () => ({
  outcome: 'ok' as const,
  appOrganizationId: ORG_ID,
  orgName: 'Acme',
  workosOrganizationId: WORKOS_ORG,
  workosConnectionIds: [CONNECTION_ID],
  workosConnectionId: CONNECTION_ID,
  verifiedDomains: ['acme.example'],
  enforcement: 'off' as const,
});

function ports(role: 'owner' | 'member' = 'owner') {
  const orgs = vi.fn<OrgsDirectory>(async () => okOrgs(role));
  const sso = vi.fn<SsoAuthority>(async () => okSso());
  const value: AuthorityPorts = { orgs, sso };
  return { value, orgs, sso };
}

function exchangeRequestInput(
  service: Parameters<typeof exchangeWorkSource>[0]['service'],
  overrides: Partial<Parameters<typeof exchangeWorkSource>[0]> = {}
): Parameters<typeof exchangeWorkSource>[0] {
  return {
    config: {
      environment: 'development',
      endpoints: UTS_ENDPOINTS.development,
    } as never,
    now: Math.floor(Date.now() / 1000),
    clock: Date.now,
    maximumLifetime: 300,
    actor,
    rule,
    grantId: GRANT_ID,
    target,
    service,
    sign: async () => ({ status: 'signed' as const, tokens: ['signed.token'] }),
    ...overrides,
  };
}

function workStore(
  authorityPorts: AuthorityPorts,
  options: { personalDomainSsoMode?: 'observe' | 'enforce' } = {}
) {
  const store = workSources(
    'postgres://exchange',
    { waitUntil: () => undefined },
    authorityPorts,
    options
  );
  let exchangeCalls = 0;
  return {
    store: {
      ...store,
      exchange: async (input: Parameters<typeof store.exchange>[0]) => {
        exchangeCalls += 1;
        return await store.exchange(input);
      },
    },
    exchangeCalls: () => exchangeCalls,
  };
}

beforeEach(() => {
  connections = [];
  deadlines = [];
  txCalls = 0;
  lockRows = [];
  eligibleRows = [{ id: RESOLVED_ID }];
  lockIndex = 0;
  selectLogs = [];
  executeLogs = [];
  fenceMode = 'ok';
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.withIdentityStore.mockImplementation(
    async (
      connectionString: string,
      _context: unknown,
      work: (store: unknown) => Promise<unknown>,
      options?: { operationDeadlineMillis?: number }
    ) => {
      connections.push(connectionString);
      deadlines.push(options?.operationDeadlineMillis);
      return await work({
        drizzle: async (operation: (db: unknown) => Promise<unknown>) => await operation({}),
        transaction: async (operation: (tx: unknown) => Promise<unknown>) => {
          txCalls += 1;
          return await operation(fakeTx());
        },
      });
    }
  );
});

describe('work source exchange optimization', () => {
  it('issues a derived security exchange through one connection, one transaction and deduped authority lookups', async () => {
    mocks.workSourceExchangeCandidate.mockResolvedValue(candidate());
    lockRows = [parentRow(), childRow()];
    const { value, orgs, sso } = ports('owner');
    const order: string[] = [];
    const validateLink = vi.fn(async () => {
      order.push('validateLink');
      return 'valid' as const;
    });
    const resolvePrincipal = vi.fn(async () => {
      order.push('resolvePrincipal');
      return { status: 'resolved' as const, subject: RESOLVED_ID };
    });
    const { store, exchangeCalls } = workStore(value);

    const response = await exchangeWorkSource(
      exchangeRequestInput({ store, validateLink, resolvePrincipal })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ access_token: 'signed.token', scope });
    expect(connections).toEqual(['postgres://exchange']);
    expect(deadlines).toEqual([SHARED_OPERATION_DEADLINE_MS]);
    expect(txCalls).toBe(1);
    expect(exchangeCalls()).toBe(1);
    expect(mocks.workSourceExchangeCandidate).toHaveBeenCalledTimes(1);
    expect(lockIndex).toBe(2);
    expect(order).toEqual(['validateLink', 'resolvePrincipal']);
    // Two chain entries share one binding, so each authority read is one organization call and
    // one session-connection call. The callbacks run between the initial check and the refresh,
    // which repeats the deduped authority read and re-reads the resolved membership.
    expect(orgs).toHaveBeenCalledTimes(3);
    expect(sso).toHaveBeenCalledTimes(2);
  });

  it('batches parent, authorizer and effective-subject fences in one authority probe without a parentSource join', async () => {
    mocks.workSourceExchangeCandidate.mockResolvedValue(
      candidate({ parentAccountId: PARENT_ACCOUNT_ID })
    );
    lockRows = [parentRow({ authorizer: PARENT_ACCOUNT_ID }), childRow()];
    const { value } = ports('owner');
    const validateLink = vi.fn(async () => 'valid' as const);
    const resolvePrincipal = vi.fn(async () => ({
      status: 'resolved' as const,
      subject: RESOLVED_ID,
    }));
    const { store } = workStore(value);

    const response = await exchangeWorkSource(
      exchangeRequestInput({ store, validateLink, resolvePrincipal })
    );

    expect(response.status).toBe(200);
    expect(selectLogs.every(entry => !entry.joins.includes('left'))).toBe(true);
    const sharedLockStatements = executeLogs.filter(entry =>
      entry.text.includes('pg_try_advisory_xact_lock_shared')
    );
    expect(sharedLockStatements).toHaveLength(1);
    const fencedStatements = executeLogs.filter(entry => entry.text.includes('fenced'));
    expect(fencedStatements).toHaveLength(1);
    for (const subject of [ACCOUNT_ID, PARENT_ACCOUNT_ID, RESOLVED_ID]) {
      expect(sharedLockStatements[0]?.text).toContain(subject);
      expect(fencedStatements[0]?.text).toContain(subject);
    }
  });

  it('returns null for a derived grant chain before authority reads or a transaction', async () => {
    const binding = {
      accountId: ACCOUNT_ID,
      orgId: ORG_ID,
      ssoConnectionId: CONNECTION_ID,
      primaryEmail: 'alice@example.com',
    };
    mocks.workSourceChain.mockResolvedValue([binding, { ...binding }]);
    const { value, orgs, sso } = ports('owner');
    const { store } = workStore(value);

    const result = await store.derive({
      environment: 'development',
      grantId: GRANT_ID,
      actor,
      rule,
      target,
    });

    expect(result).toBeNull();
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
    expect(txCalls).toBe(0);
  });

  it('locks a root derive once, skips the shared fence lock, and folds liveness filters into FOR UPDATE', async () => {
    const binding = {
      accountId: ACCOUNT_ID,
      orgId: ORG_ID,
      ssoConnectionId: CONNECTION_ID,
      primaryEmail: 'alice@example.com',
    };
    mocks.workSourceChain.mockResolvedValue([binding]);
    lockRows = [
      {
        accountId: ACCOUNT_ID,
        purpose: rule.purpose,
        orgId: ORG_ID,
        clientId: 'client',
        audience: rule.subjectAudience,
        principal: 'security_actor',
        ssoConnectionId: CONNECTION_ID,
        ssoOrganizationId: WORKOS_ORG,
        target: root,
      },
    ];
    eligibleRows = [];
    const { value, orgs, sso } = ports('member');
    const { store } = workStore(value);

    const result = await store.derive({
      environment: 'development',
      grantId: GRANT_ID,
      actor,
      rule,
      target,
    });

    expect(result).toBeNull();
    expect(orgs).toHaveBeenCalledTimes(1);
    expect(sso).toHaveBeenCalledTimes(1);
    expect(txCalls).toBe(1);
    expect(selectLogs).toHaveLength(1);
    expect(selectLogs[0]?.lockMode).toBe('update');
    expect(selectLogs[0]?.joins).not.toContain('left');
    expect(selectLogs[0]?.joins.filter(join => join === 'inner')).toHaveLength(2);
    const where = selectLogs[0]?.where;
    expect(where?.sql).toMatch(/revocations/);
    expect(where?.sql).toMatch(/allowed_scopes/);
    expect(where?.params).toEqual(
      expect.arrayContaining(['development', actor, rule.purpose, rule.targetScope])
    );
    expect(
      executeLogs.filter(entry => entry.text.includes('pg_try_advisory_xact_lock_shared'))
    ).toHaveLength(0);
    expect(executeLogs.filter(entry => entry.text.includes('fenced'))).toHaveLength(1);
    expect(executeLogs).toHaveLength(2);
  });

  it('batches the root live-source authority fence into one shared lock and probe', async () => {
    const binding = {
      accountId: ACCOUNT_ID,
      orgId: ORG_ID,
      ssoConnectionId: CONNECTION_ID,
      primaryEmail: 'alice@example.com',
    };
    mocks.workSourceChain.mockResolvedValue([binding]);
    lockRows = [childRow({ parentGrantId: null, root: null })];
    const { value } = ports('owner');
    const { store } = workStore(value);

    const result = await store.findRoot({
      environment: 'development',
      grantId: GRANT_ID,
      actor,
      rule,
    });

    expect(result).toEqual({ target, org_id: ORG_ID });
    expect(selectLogs).toHaveLength(1);
    expect(selectLogs[0]?.joins).not.toContain('left');
    expect(
      executeLogs.filter(entry => entry.text.includes('pg_try_advisory_xact_lock_shared'))
    ).toHaveLength(1);
    expect(executeLogs.filter(entry => entry.text.includes('fenced'))).toHaveLength(1);
  });

  it.each(['contended', 'fenced'] as const)(
    'rejects findRoot with a retryable conflict when the authority fence is %s and recovers on retry',
    async mode => {
      const binding = {
        accountId: ACCOUNT_ID,
        orgId: ORG_ID,
        ssoConnectionId: CONNECTION_ID,
        primaryEmail: 'alice@example.com',
      };
      mocks.workSourceChain.mockResolvedValue([binding]);
      lockRows = [childRow({ parentGrantId: null, root: null })];
      const { value } = ports('owner');
      const { store } = workStore(value);
      const lookup = {
        environment: 'development' as const,
        grantId: GRANT_ID,
        actor,
        rule,
      };

      fenceMode = mode;
      const failure = await store.findRoot(lookup).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(IdentityStoreError);
      expect(failure).toMatchObject({ failure: 'retryable', sqlState: '40001' });

      fenceMode = 'ok';
      lockIndex = 0;
      await expect(store.findRoot(lookup)).resolves.toEqual({ target, org_id: ORG_ID });
    }
  );

  it('serves derive as 503 with Retry-After on a fenced root without downstream callbacks, then 200 on retry', async () => {
    const binding = {
      accountId: ACCOUNT_ID,
      orgId: ORG_ID,
      ssoConnectionId: CONNECTION_ID,
      primaryEmail: 'alice@example.com',
    };
    mocks.workSourceChain.mockResolvedValue([binding]);
    lockRows = [childRow({ target: root, parentGrantId: null, root: null })];
    const { value } = ports('owner');
    const { store } = workStore(value);
    const derive = vi.fn(async () => GRANT_ID);
    const validateLink = vi.fn(async () => 'valid' as const);
    const windows = newExchangeWindows();
    const deps = {
      config: {
        environment: 'development',
        endpoints: UTS_ENDPOINTS.development,
      } as never,
      callers: async () => ({ status: 'verified' as const, workload: actor }),
      store: { ...store, derive },
      validateLink,
      windows,
    };
    const request = () =>
      new Request('https://uts.example/oauth/work-grant/derive', {
        method: 'POST',
        body: JSON.stringify({ grant_id: GRANT_ID, target, scope }),
      });

    fenceMode = 'fenced';
    const unavailable = await handleWorkSourceDerive(request(), deps);
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('Retry-After')).not.toBeNull();
    expect(await unavailable.json()).toMatchObject({ error: 'temporarily_unavailable' });
    expect(validateLink).not.toHaveBeenCalled();
    expect(derive).not.toHaveBeenCalled();

    fenceMode = 'ok';
    lockIndex = 0;
    const recovered = await handleWorkSourceDerive(request(), deps);
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({ grant_id: GRANT_ID });
    expect(validateLink).toHaveBeenCalledTimes(1);
    expect(derive).toHaveBeenCalledTimes(1);
  });

  it.each(['contended', 'fenced'] as const)(
    'serves exchange as 503 with Retry-After when the authority fence is %s, then 200 on retry',
    async mode => {
      mocks.workSourceExchangeCandidate.mockResolvedValue(candidate());
      lockRows = [parentRow(), childRow()];
      const { value } = ports('owner');
      const validateLink = vi.fn(async () => 'valid' as const);
      const resolvePrincipal = vi.fn(async () => ({
        status: 'resolved' as const,
        subject: RESOLVED_ID,
      }));
      const sign = vi.fn(async () => ({ status: 'signed' as const, tokens: ['signed.token'] }));
      const { store } = workStore(value);
      const input = () => exchangeRequestInput({ store, validateLink, resolvePrincipal }, { sign });

      fenceMode = mode;
      const unavailable = await exchangeWorkSource(input());
      expect(unavailable.status).toBe(503);
      expect(unavailable.headers.get('Retry-After')).not.toBeNull();
      expect(await unavailable.json()).toMatchObject({ error: 'temporarily_unavailable' });
      expect(sign).not.toHaveBeenCalled();

      fenceMode = 'ok';
      lockIndex = 0;
      const recovered = await exchangeWorkSource(input());
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toMatchObject({ access_token: 'signed.token', scope });
      expect(sign).toHaveBeenCalledTimes(1);
    }
  );

  it('returns invalid_grant for a missing or revoked candidate before callbacks, RPCs or a transaction', async () => {
    mocks.workSourceExchangeCandidate.mockResolvedValue(null);
    const { value, orgs, sso } = ports('owner');
    const validateLink = vi.fn(async () => 'valid' as const);
    const resolvePrincipal = vi.fn(async () => ({
      status: 'resolved' as const,
      subject: RESOLVED_ID,
    }));
    const { store } = workStore(value);

    const response = await exchangeWorkSource(
      exchangeRequestInput({ store, validateLink, resolvePrincipal })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
    expect(connections).toEqual(['postgres://exchange']);
    expect(txCalls).toBe(0);
    expect(validateLink).not.toHaveBeenCalled();
    expect(resolvePrincipal).not.toHaveBeenCalled();
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
  });

  it('returns invalid_grant for an authority-denied grant before callbacks or a transaction', async () => {
    mocks.workSourceExchangeCandidate.mockResolvedValue(candidate());
    lockRows = [parentRow(), childRow()];
    const { value, orgs, sso } = ports('member');
    const validateLink = vi.fn(async () => 'valid' as const);
    const resolvePrincipal = vi.fn(async () => ({
      status: 'resolved' as const,
      subject: RESOLVED_ID,
    }));
    const { store } = workStore(value);

    const response = await exchangeWorkSource(
      exchangeRequestInput({ store, validateLink, resolvePrincipal })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
    expect(txCalls).toBe(0);
    expect(validateLink).not.toHaveBeenCalled();
    expect(resolvePrincipal).not.toHaveBeenCalled();
    expect(orgs).toHaveBeenCalledTimes(1);
    expect(sso).toHaveBeenCalledTimes(1);
  });

  it('short-circuits an unavailable link or principal answer with 503 and no transaction', async () => {
    mocks.workSourceExchangeCandidate.mockResolvedValue(candidate());
    lockRows = [parentRow(), childRow()];
    const { value, orgs } = ports('owner');
    const unavailableLink = vi.fn(async () => 'unavailable' as const);
    const resolvePrincipal = vi.fn(async () => ({
      status: 'resolved' as const,
      subject: RESOLVED_ID,
    }));
    const firstStore = workStore(value);

    const first = await exchangeWorkSource(
      exchangeRequestInput({
        store: firstStore.store,
        validateLink: unavailableLink,
        resolvePrincipal,
      })
    );

    expect(first.status).toBe(503);
    expect(resolvePrincipal).not.toHaveBeenCalled();
    expect(txCalls).toBe(0);
    expect(orgs).toHaveBeenCalledTimes(1);

    const availableLink = vi.fn(async () => 'valid' as const);
    const unavailablePrincipal = vi.fn(async () => ({ status: 'unavailable' as const }));
    const secondStore = workStore(value);
    const second = await exchangeWorkSource(
      exchangeRequestInput({
        store: secondStore.store,
        validateLink: availableLink,
        resolvePrincipal: unavailablePrincipal,
      })
    );

    expect(second.status).toBe(503);
    expect(availableLink).toHaveBeenCalledTimes(1);
    expect(unavailablePrincipal).toHaveBeenCalledTimes(1);
    expect(txCalls).toBe(0);
  });

  it('keeps validate_link and resolve_principal outcomes for direct store callers without callbacks', async () => {
    mocks.workSourceExchangeCandidate.mockResolvedValue(candidate());
    lockRows = [parentRow(), childRow()];
    const { value } = ports('owner');
    const { store } = workStore(value);
    const lookup = {
      environment: 'development' as const,
      grantId: GRANT_ID,
      actor,
      rule,
      target,
    };

    const pendingLink = await store.exchange({
      ...lookup,
      resolvedSubject: null,
      linkValidated: false,
    });
    expect(pendingLink).toEqual({
      outcome: 'validate_link',
      parent_grant_id: PARENT_ID,
      root,
      org_id: ORG_ID,
    });
    expect(txCalls).toBe(1);
    expect(lockIndex).toBe(2);

    txCalls = 0;
    lockIndex = 0;
    const pendingPrincipal = await store.exchange({
      ...lookup,
      resolvedSubject: null,
      linkValidated: true,
    });
    expect(pendingPrincipal).toEqual({ outcome: 'resolve_principal', org_id: ORG_ID });
    expect(txCalls).toBe(1);
    expect(lockIndex).toBe(2);

    txCalls = 0;
    lockIndex = 0;
    const issued = await store.exchange({
      ...lookup,
      resolvedSubject: RESOLVED_ID,
      linkValidated: true,
    });
    expect(issued).toMatchObject({
      outcome: 'issued',
      subject_id: RESOLVED_ID,
      org_id: ORG_ID,
      parent_grant_id: PARENT_ID,
    });
    expect(txCalls).toBe(1);
    expect(lockIndex).toBe(2);
  });

  it('refreshes authority after validation callbacks and refuses an organization that changed during them', async () => {
    mocks.workSourceExchangeCandidate.mockResolvedValue(candidate());
    lockRows = [parentRow(), childRow()];
    let required = false;
    const orgs = vi.fn<OrgsDirectory>(async () => ({
      outcome: 'ok' as const,
      organizations: [
        {
          id: ORG_ID,
          name: 'Acme',
          role: 'owner' as const,
          ssoEnforcement: required ? ('required' as const) : ('off' as const),
        },
      ],
    }));
    const sso = vi.fn<SsoAuthority>(async input =>
      input.kind === 'organization'
        ? {
            outcome: 'ok' as const,
            appOrganizationId: ORG_ID,
            orgName: 'Acme',
            workosOrganizationId: WORKOS_ORG,
            workosConnectionIds: ['conn_rotated'],
            workosConnectionId: 'conn_rotated',
            verifiedDomains: ['acme.example'],
            enforcement: 'required' as const,
          }
        : okSso()
    );
    const validateLink = vi.fn(async () => {
      required = true;
      return 'valid' as const;
    });
    const resolvePrincipal = vi.fn(async () => ({
      status: 'resolved' as const,
      subject: RESOLVED_ID,
    }));
    const { store } = workStore({ orgs, sso });

    const response = await exchangeWorkSource(
      exchangeRequestInput({ store, validateLink, resolvePrincipal })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
    expect(validateLink).toHaveBeenCalledTimes(1);
    expect(resolvePrincipal).toHaveBeenCalledTimes(1);
    expect(txCalls).toBe(0);
  });

  it('refreshes membership after principal resolution before issuing', async () => {
    mocks.workSourceExchangeCandidate.mockResolvedValue(candidate());
    lockRows = [parentRow(), childRow()];
    let resolved = false;
    const orgs = vi.fn<OrgsDirectory>(async input =>
      input.appUserId === RESOLVED_ID && resolved
        ? { outcome: 'not_found' as const }
        : okOrgs('owner')
    );
    const sso = vi.fn<SsoAuthority>(async () => okSso());
    const validateLink = vi.fn(async () => 'valid' as const);
    const resolvePrincipal = vi.fn(async () => {
      resolved = true;
      return { status: 'resolved' as const, subject: RESOLVED_ID };
    });
    const { store } = workStore({ orgs, sso });

    const response = await exchangeWorkSource(
      exchangeRequestInput({ store, validateLink, resolvePrincipal })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
    expect(resolvePrincipal).toHaveBeenCalledTimes(1);
    expect(txCalls).toBe(0);
  });

  it('re-resolves personal-domain SSO policy after link validation under enforce', async () => {
    mocks.workSourceExchangeCandidate.mockResolvedValue(
      candidate({
        source: {
          orgId: null,
          principal: 'session',
          ssoConnectionId: null,
          ssoOrganizationId: null,
          parentGrantId: PARENT_ID,
          root,
        },
        parent: {
          orgId: null,
          principal: 'session',
          ssoConnectionId: null,
          ssoOrganizationId: null,
        },
      })
    );
    let required = false;
    const sso = vi.fn<SsoAuthority>(async input =>
      input.kind === 'domain'
        ? {
            outcome: 'ok' as const,
            appOrganizationId: ORG_ID,
            orgName: 'Acme',
            workosOrganizationId: WORKOS_ORG,
            workosConnectionIds: required ? ['conn_rotated'] : [],
            workosConnectionId: required ? 'conn_rotated' : null,
            verifiedDomains: ['acme.example'],
            enforcement: required ? ('required' as const) : ('optional' as const),
          }
        : okSso()
    );
    const orgs = vi.fn<OrgsDirectory>(async () => okOrgs('owner'));
    const validateLink = vi.fn(async () => {
      required = true;
      return 'valid' as const;
    });
    const { store } = workStore({ orgs, sso }, { personalDomainSsoMode: 'enforce' });

    const response = await exchangeWorkSource(
      exchangeRequestInput({ store, validateLink, resolvePrincipal: vi.fn() })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
    expect(validateLink).toHaveBeenCalledTimes(1);
    expect(orgs).not.toHaveBeenCalled();
    expect(txCalls).toBe(0);
  });

  it('evaluates personal-domain SSO telemetry once per grant per exchange', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mocks.workSourceExchangeCandidate.mockResolvedValue(
        candidate({
          source: {
            orgId: null,
            principal: 'session',
            ssoConnectionId: null,
            ssoOrganizationId: null,
            parentGrantId: null,
            root: null,
          },
          parent: null,
        })
      );
      lockRows = [
        childRow({
          orgId: null,
          principal: 'session',
          parentGrantId: null,
          root: null,
          ssoConnectionId: null,
          ssoOrganizationId: null,
        }),
      ];
      const orgs = vi.fn<OrgsDirectory>(async () => okOrgs('owner'));
      const sso = vi.fn<SsoAuthority>(async input =>
        input.kind === 'domain'
          ? {
              outcome: 'ok' as const,
              appOrganizationId: ORG_ID,
              orgName: 'Acme',
              workosOrganizationId: WORKOS_ORG,
              workosConnectionIds: [CONNECTION_ID],
              workosConnectionId: CONNECTION_ID,
              verifiedDomains: ['acme.example'],
              enforcement: 'required' as const,
            }
          : { outcome: 'not_found' as const }
      );
      const { store } = workStore({ orgs, sso }, { personalDomainSsoMode: 'observe' });

      const response = await exchangeWorkSource(
        exchangeRequestInput({ store, validateLink: vi.fn(), resolvePrincipal: vi.fn() })
      );

      expect(response.status).toBe(200);
      expect(txCalls).toBe(1);
      expect(lockIndex).toBe(1);
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'workflow_grant',
        mode: 'observe',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('logs personal-domain SSO telemetry once per grant when a link callback runs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mocks.workSourceExchangeCandidate.mockResolvedValue(
        candidate({
          source: {
            orgId: null,
            principal: 'session',
            ssoConnectionId: null,
            ssoOrganizationId: null,
            parentGrantId: PARENT_ID,
            root,
          },
          parent: {
            orgId: null,
            principal: 'session',
            ssoConnectionId: null,
            ssoOrganizationId: null,
          },
        })
      );
      lockRows = [
        parentRow({
          orgId: null,
          principal: 'session',
          parentGrantId: null,
          root: null,
          ssoConnectionId: null,
          ssoOrganizationId: null,
        }),
        childRow({
          orgId: null,
          principal: 'session',
          ssoConnectionId: null,
          ssoOrganizationId: null,
        }),
      ];
      const orgs = vi.fn<OrgsDirectory>(async () => okOrgs('owner'));
      const sso = vi.fn<SsoAuthority>(async input =>
        input.kind === 'domain'
          ? {
              outcome: 'ok' as const,
              appOrganizationId: ORG_ID,
              orgName: 'Acme',
              workosOrganizationId: WORKOS_ORG,
              workosConnectionIds: [CONNECTION_ID],
              workosConnectionId: CONNECTION_ID,
              verifiedDomains: ['acme.example'],
              enforcement: 'required' as const,
            }
          : { outcome: 'not_found' as const }
      );
      const { store } = workStore({ orgs, sso }, { personalDomainSsoMode: 'observe' });
      const validateLink = vi.fn(async () => 'valid' as const);

      const response = await exchangeWorkSource(
        exchangeRequestInput({ store, validateLink, resolvePrincipal: vi.fn() })
      );

      expect(response.status).toBe(200);
      expect(validateLink).toHaveBeenCalledTimes(1);
      expect(orgs).not.toHaveBeenCalled();
      // The refresh after the callback re-reads the domain policy, but telemetry logs once per
      // grant from the decision that governed the exchange.
      expect(sso).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(2);
      const events = warn.mock.calls.map(call => JSON.parse(String(call[0])));
      expect(
        events.every(
          event =>
            event.event === 'uts.grant.personal_domain_sso_mismatch' &&
            event.flow === 'workflow_grant' &&
            event.mode === 'observe'
        )
      ).toBe(true);
      expect(new Set(events.map(event => event.grantRef)).size).toBe(2);
    } finally {
      warn.mockRestore();
    }
  });
});
