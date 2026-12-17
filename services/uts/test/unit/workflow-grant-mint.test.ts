import type {
  UtsOrgsListRequest,
  UtsOrgsListResponse,
  UtsSsoResolveRequest,
  UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { type IdentityStore, type UtsDb } from '../../src/db/client';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import {
  identityStoreWorkflowGrants,
  type MintWorkflowTokenInput,
  type MintWorkflowTokenResult,
} from '../../src/workflow-grants/store';

/**
 * The workflow-token mint hot path: one binding lookup carries the SSO connection, the org and
 * connection authority reads start together, and an org-bound mint fences under the shared
 * subject lock in one statement without re-acquiring the lock or a second grant lookup.
 */

type Row = Record<string, unknown>;
type SelectRecord = { context: 'db' | 'tx'; table: string; columns: string[] };
type ExecuteRecord = { context: 'db' | 'tx'; text: string; values: unknown[] };

type QueryBuilder = PromiseLike<unknown[]> & {
  from(table: unknown): QueryBuilder;
  innerJoin(...args: unknown[]): QueryBuilder;
  leftJoin(...args: unknown[]): QueryBuilder;
  where(...args: unknown[]): QueryBuilder;
  for(...args: unknown[]): QueryBuilder;
  limit(...args: unknown[]): QueryBuilder;
};

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
const ORG_ID = '00000000-0000-4000-8000-000000000002';
const GRANT_ID = '00000000-0000-4000-8000-000000000003';
const CONNECTION = 'conn_workflow_grant';
const WORKOS_ORGANIZATION = 'org_workflow_grant';
const VERSION = 41;
const SCOPE = 'cloud-agent-next:sessions.read';

const mintInput: MintWorkflowTokenInput = {
  environment: 'development',
  workload: 'web',
  grantId: GRANT_ID,
  scope: SCOPE,
  purposes: ['code-review'],
  lifetimeSeconds: 300,
};

function bindingRow(overrides: Row = {}): Row {
  return {
    accountId: ACCOUNT_ID,
    orgId: ORG_ID,
    ssoConnectionId: CONNECTION,
    connection: CONNECTION,
    organization: WORKOS_ORGANIZATION,
    ...overrides,
  };
}

function grantRow(overrides: Row = {}): Row {
  return {
    accountId: ACCOUNT_ID,
    orgId: ORG_ID,
    purpose: 'code-review',
    requestingWorkload: 'web',
    scopes: [SCOPE],
    ssoConnectionId: CONNECTION,
    ssoOrganizationId: WORKOS_ORGANIZATION,
    grantStatus: 'active',
    accountStatus: 'active',
    notRevoked: true,
    bound: false,
    ...overrides,
  };
}

function ssoOk(): UtsSsoResolveResponse {
  return {
    outcome: 'ok',
    appOrganizationId: ORG_ID,
    orgName: 'Acme',
    workosOrganizationId: WORKOS_ORGANIZATION,
    workosConnectionIds: [CONNECTION],
    workosConnectionId: CONNECTION,
    verifiedDomains: ['acme.example'],
    enforcement: 'off',
  };
}

type PortsOptions = {
  authorityVersion?: number;
  member?: boolean;
  ssoResponse?: UtsSsoResolveResponse;
  afterOrgsWait?: (ssoCalls: number) => void;
};

function authorityPorts(options: PortsOptions = {}) {
  const sso = vi.fn(async (_input: UtsSsoResolveRequest): Promise<UtsSsoResolveResponse> => {
    return options.ssoResponse ?? ssoOk();
  });
  const orgs = vi.fn(async (_input: UtsOrgsListRequest): Promise<UtsOrgsListResponse> => {
    await Promise.resolve();
    options.afterOrgsWait?.(sso.mock.calls.length);
    return {
      outcome: 'ok',
      organizations:
        options.member === false
          ? []
          : [{ id: ORG_ID, name: 'Acme', role: 'owner', ssoEnforcement: 'off' }],
      ...(options.authorityVersion === undefined
        ? {}
        : { authority_version: options.authorityVersion }),
    };
  });
  const ports: AuthorityPorts = { orgs, sso };
  return { ports, orgs, sso };
}

function project(row: Row, columns: string[]): Row {
  const projected: Row = {};
  for (const column of columns) {
    if (column in row) projected[column] = row[column];
  }
  return projected;
}

const dialect = new PgDialect();

function renderSql(query: unknown): { text: string; values: unknown[] } {
  const rendered = dialect.sqlToQuery(query as SQL);
  return { text: rendered.sql, values: rendered.params };
}

function fakeStore(fixture: { binding: Row | null; grant: Row | null; fenced: boolean }) {
  const dbSelects: SelectRecord[] = [];
  const txSelects: SelectRecord[] = [];
  const executes: ExecuteRecord[] = [];

  const resolveRows = (context: 'db' | 'tx', call: SelectRecord): unknown[] => {
    if (call.table !== 'workflow_grants') return [];
    if (context === 'db') {
      return fixture.binding === null ? [] : [project(fixture.binding, call.columns)];
    }
    return fixture.grant === null ? [] : [project(fixture.grant, call.columns)];
  };

  const makeSelect =
    (context: 'db' | 'tx') =>
    (columns: Record<string, unknown>): QueryBuilder => {
      const call: SelectRecord = { context, table: '', columns: Object.keys(columns) };
      (context === 'db' ? dbSelects : txSelects).push(call);
      const builder: QueryBuilder = {
        from(table) {
          call.table = getTableName(table as Parameters<typeof getTableName>[0]);
          return builder;
        },
        innerJoin() {
          return builder;
        },
        leftJoin() {
          return builder;
        },
        where() {
          return builder;
        },
        for() {
          return builder;
        },
        limit() {
          return builder;
        },
        then<TResult1 = unknown[], TResult2 = never>(
          onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
        ): PromiseLike<TResult1 | TResult2> {
          return Promise.resolve(resolveRows(context, call)).then(onfulfilled, onrejected);
        },
      };
      return builder;
    };

  const makeExecute = (context: 'db' | 'tx') => async (query: unknown) => {
    const { text, values } = renderSql(query);
    executes.push({ context, text, values });
    if (text.includes('pg_try_advisory_xact_lock_shared')) {
      return { rows: [{ locked: true }] };
    }
    if (text.includes('authority_holds') || text.includes('subject_operations')) {
      return { rows: [{ fenced: fixture.fenced }] };
    }
    return { rows: [] };
  };

  const db = { select: makeSelect('db'), execute: makeExecute('db') };
  const tx = { select: makeSelect('tx'), execute: makeExecute('tx') };
  const store = {
    async drizzle<Result>(work: (handle: UtsDb) => PromiseLike<Result>): Promise<Result> {
      return await work(db as unknown as UtsDb);
    },
    async transaction<Result>(work: (handle: UtsDb) => PromiseLike<Result>): Promise<Result> {
      return await work(tx as unknown as UtsDb);
    },
  } as unknown as IdentityStore;
  return { store, dbSelects, txSelects, executes };
}

function auditsOf(executes: ExecuteRecord[]) {
  return executes.flatMap(entry => {
    const envelopeJson = entry.values.find(
      value => typeof value === 'string' && value.includes('"specversion"')
    );
    if (typeof envelopeJson !== 'string') return [];
    const envelope = JSON.parse(envelopeJson) as {
      type: string;
      data: { outcome: string; outcomeDetail?: string };
    };
    const attributesJson = entry.values.find(
      value => typeof value === 'string' && value.includes('"grantType"')
    );
    const attributes =
      typeof attributesJson === 'string'
        ? (JSON.parse(attributesJson) as Record<string, unknown>)
        : null;
    return [{ type: envelope.type, data: envelope.data, attributes }];
  });
}

describe('workflow-token mint', () => {
  it('resolves binding once, runs authority reads together, and fences under lock', async () => {
    let ssoStartedWhileOrgsPending = false;
    const { ports, orgs, sso } = authorityPorts({
      authorityVersion: VERSION,
      afterOrgsWait: ssoCalls => {
        ssoStartedWhileOrgsPending = ssoCalls > 0;
      },
    });
    const fixture = fakeStore({ binding: bindingRow(), grant: grantRow(), fenced: false });
    const grants = identityStoreWorkflowGrants(fixture.store, ports);

    await expect(grants.mint(mintInput)).resolves.toMatchObject({
      outcome: 'issued',
      subjectId: ACCOUNT_ID,
      orgId: ORG_ID,
    });

    expect(ssoStartedWhileOrgsPending).toBe(true);
    expect(orgs).toHaveBeenCalledTimes(1);
    expect(orgs).toHaveBeenCalledWith({ appUserId: ACCOUNT_ID, appOrganizationId: ORG_ID });
    expect(sso).toHaveBeenCalledTimes(1);
    expect(sso).toHaveBeenCalledWith({ kind: 'connection', workosConnectionId: CONNECTION });

    expect(fixture.dbSelects).toHaveLength(1);
    expect(fixture.dbSelects[0]).toMatchObject({ context: 'db', table: 'workflow_grants' });
    expect(fixture.dbSelects[0]?.columns).toEqual(
      expect.arrayContaining(['accountId', 'orgId', 'ssoConnectionId'])
    );
    expect(fixture.txSelects.map(select => select.table)).toEqual(['workflow_grants']);

    expect(
      fixture.executes.filter(entry => entry.text.includes('pg_try_advisory_xact_lock_shared'))
    ).toEqual([]);
    const sharedLocks = fixture.executes.filter(entry =>
      entry.text.includes('pg_advisory_xact_lock_shared')
    );
    expect(sharedLocks).toHaveLength(1);
    expect(sharedLocks[0]?.values).toContain(ACCOUNT_ID);

    const fences = fixture.executes.filter(entry => entry.text.includes('authority_holds'));
    expect(fences).toHaveLength(1);
    expect(fixture.executes.indexOf(sharedLocks[0]!)).toBeLessThan(
      fixture.executes.indexOf(fences[0]!)
    );
    expect(fences[0]?.text).toContain('authority_holds');
    expect(fences[0]?.text).toContain('subject_operations');
    expect(fences[0]?.text).toContain('source_version');
    expect(fences[0]?.values).toContain(String(VERSION));

    const audits = auditsOf(fixture.executes);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.type).toBe('ai.kilo.uts.workflow_token.issued');
    expect(audits[0]?.data).toMatchObject({ outcome: 'success' });
    expect(audits[0]?.attributes).toMatchObject({
      grantType: 'workflow_grant',
      grantId: GRANT_ID,
      org: ORG_ID,
      scopes: [SCOPE],
    });
  });

  it.each([
    { name: 'prepared hold and newer subject operation', version: VERSION, checksOperations: true },
    {
      name: 'prepared hold without an authority version',
      version: undefined,
      checksOperations: false,
    },
  ])('throws a retryable 40001 fence on $name', async ({ version, checksOperations }) => {
    const { ports } = authorityPorts({ authorityVersion: version });
    const fixture = fakeStore({ binding: bindingRow(), grant: grantRow(), fenced: true });
    const grants = identityStoreWorkflowGrants(fixture.store, ports);

    await expect(grants.mint(mintInput)).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });

    const fences = fixture.executes.filter(entry => entry.text.includes('authority_holds'));
    expect(fences).toHaveLength(1);
    expect(fences[0]?.text.includes('subject_operations')).toBe(checksOperations);
    if (version !== undefined) expect(fences[0]?.values).toContain(String(version));
    expect(auditsOf(fixture.executes)).toEqual([]);
  });

  it('locks a personal binding without running an org authority fence', async () => {
    const { ports, orgs, sso } = authorityPorts({ authorityVersion: VERSION });
    const fixture = fakeStore({
      binding: bindingRow({ orgId: null }),
      grant: grantRow({ orgId: null }),
      fenced: false,
    });
    const grants = identityStoreWorkflowGrants(fixture.store, ports);

    await expect(grants.mint(mintInput)).resolves.toMatchObject({ outcome: 'issued', orgId: null });

    expect(orgs).not.toHaveBeenCalled();
    expect(sso).toHaveBeenCalledTimes(1);
    expect(
      fixture.executes.filter(entry => entry.text.includes('pg_advisory_xact_lock_shared'))
    ).toHaveLength(1);
    expect(
      fixture.executes.filter(
        entry => entry.text.includes('authority_holds') || entry.text.includes('subject_operations')
      )
    ).toEqual([]);
  });

  it('denies an unknown grant without authority reads, locks, or fences', async () => {
    const { ports, orgs, sso } = authorityPorts({ authorityVersion: VERSION });
    const fixture = fakeStore({ binding: null, grant: grantRow(), fenced: false });
    const grants = identityStoreWorkflowGrants(fixture.store, ports);

    await expect(grants.mint(mintInput)).resolves.toEqual({ outcome: 'grant_inactive' });

    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
    expect(fixture.dbSelects).toHaveLength(1);
    expect(fixture.txSelects).toEqual([]);
    expect(
      fixture.executes.filter(
        entry =>
          entry.text.includes('advisory_xact_lock') ||
          entry.text.includes('authority_holds') ||
          entry.text.includes('subject_operations')
      )
    ).toEqual([]);

    const audits = auditsOf(fixture.executes);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.type).toBe('ai.kilo.uts.workflow_token.denied');
    expect(audits[0]?.data).toMatchObject({ outcome: 'denied', outcomeDetail: 'grant_inactive' });
    expect(audits[0]?.attributes).toMatchObject({
      grantType: 'workflow_grant',
      grantId: GRANT_ID,
      purpose: null,
      scopes: [SCOPE],
      org: null,
    });
  });

  it('still validates input when no grant binding exists', async () => {
    const { ports, orgs, sso } = authorityPorts();
    const fixture = fakeStore({ binding: null, grant: null, fenced: false });
    const grants = identityStoreWorkflowGrants(fixture.store, ports);

    await expect(grants.mint({ ...mintInput, lifetimeSeconds: 59 })).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'permanent',
      sqlState: '22023',
    });
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
    expect(fixture.executes).toEqual([]);
  });

  const outcomes: Array<{
    name: string;
    binding?: Row | null;
    grant?: Row;
    ports?: PortsOptions;
    input?: Partial<MintWorkflowTokenInput>;
    expected: Exclude<MintWorkflowTokenResult['outcome'], 'issued'>;
    audited?: boolean;
  }> = [
    {
      name: 'a source-bound grant',
      grant: grantRow({ bound: true }),
      expected: 'grant_inactive',
      audited: false,
    },
    {
      name: 'a revoked grant',
      grant: grantRow({ grantStatus: 'revoked' }),
      expected: 'grant_inactive',
    },
    {
      name: 'an inactive account',
      grant: grantRow({ accountStatus: 'blocked' }),
      expected: 'account_inactive',
    },
    {
      name: 'a different workload',
      grant: grantRow({ requestingWorkload: 'cli' }),
      expected: 'wrong_workload',
    },
    {
      name: 'a scope the grant does not hold',
      grant: grantRow({ scopes: ['kilo-api:profile.read'] }),
      expected: 'scope_not_granted',
    },
    {
      name: 'a purpose the caller does not allow',
      input: { purposes: ['another-purpose'] },
      expected: 'purpose_not_allowed',
    },
    {
      name: 'a removed organization membership',
      ports: { member: false },
      expected: 'membership_denied',
    },
    {
      name: 'a dead original connection',
      ports: { ssoResponse: { outcome: 'not_found' } },
      expected: 'grant_inactive',
    },
  ];

  it.each(outcomes)('preserves the $name denial outcome and audit event', async outcome => {
    const { ports } = authorityPorts({ authorityVersion: VERSION, ...outcome.ports });
    const fixture = fakeStore({
      binding: outcome.binding === undefined ? bindingRow() : outcome.binding,
      grant: outcome.grant ?? grantRow(),
      fenced: false,
    });
    const grants = identityStoreWorkflowGrants(fixture.store, ports);

    await expect(grants.mint({ ...mintInput, ...outcome.input })).resolves.toEqual({
      outcome: outcome.expected,
    });

    const audits = auditsOf(fixture.executes);
    if (outcome.audited === false) {
      expect(audits).toEqual([]);
      return;
    }
    expect(audits).toHaveLength(1);
    expect(audits[0]?.type).toBe('ai.kilo.uts.workflow_token.denied');
    expect(audits[0]?.data).toMatchObject({
      outcome: 'denied',
      outcomeDetail: outcome.expected,
    });
    expect(audits[0]?.attributes).toMatchObject({
      grantType: 'workflow_grant',
      grantId: GRANT_ID,
      purpose: 'code-review',
      scopes: [SCOPE],
      org: ORG_ID,
    });
  });
});
