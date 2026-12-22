import {
  SESSION_INGEST_RUNTIME_ACTOR,
  SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS,
  type UtsOrgsListResponse,
} from '@kilocode/uts-contracts';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { PgDialect } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore, WaitUntil } from '../../src/db/client';
import {
  identityStoreRuntimeTokens,
  runtimeTokenStore,
  type RuntimeTokenInput,
} from '../../src/session-ingest-runtime/store';
import type { AuthorityPorts } from '../../src/sso-authority/ports';

// Distinct values from the contract's current literals prove the store reads the shared
// contract constants instead of keeping its own copies of the workload and lifetime cap.
vi.mock('@kilocode/uts-contracts', async importOriginal => {
  const actual = await importOriginal<typeof UtsContracts>();
  return {
    ...actual,
    SESSION_INGEST_RUNTIME_ACTOR: 'shared-contract-actor',
    SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS: 42,
  };
});

const ORG = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = 'runtime-owner-1';
const PARENT = '0f1e2d3c-4b5a-4968-8776-655443322110';
const ROOT = 'ses_0123456789abcdefghijklmnop';

const baseInput: RuntimeTokenInput = {
  environment: 'development',
  workload: SESSION_INGEST_RUNTIME_ACTOR,
  parentId: PARENT,
  rootSessionId: ROOT,
  orgId: null,
  maxLifetimeSeconds: SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS,
};

const dialect = new PgDialect();

function compiled(query: unknown): { sql: string; params: unknown[] } {
  const result = dialect.sqlToQuery(query as Parameters<typeof dialect.sqlToQuery>[0]);
  return { sql: result.sql, params: [...result.params] };
}

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    account_id: ACCOUNT,
    environment: 'development',
    root_session_id: ROOT,
    org_id: null,
    account_status: 'active',
    ended_at: null,
    parent_expired: false,
    revoked: false,
    fenced: false,
    issued_at: 1_700_000_000,
    expires_at: 1_700_000_300,
    deadline_passed: false,
    ...overrides,
  };
}

type Binding = { accountId: string; orgId: string | null };

type HarnessOptions = {
  binding?: Binding | null;
  locatedAccountId?: string | null;
  row?: Record<string, unknown> | null;
};

function harness(options: HarnessOptions = {}) {
  let drizzleCalls = 0;
  let transactionCalls = 0;
  const queries: { sql: string; params: unknown[] }[] = [];
  const tx = {
    async execute(query: unknown) {
      const record = compiled(query);
      queries.push(record);
      const text = record.sql;
      if (text.includes('with located as')) {
        return {
          rows:
            options.locatedAccountId === null || options.locatedAccountId === undefined
              ? []
              : [{ account_id: options.locatedAccountId }],
        };
      }
      if (text.includes('with locked as materialized')) {
        return { rows: options.row === null || options.row === undefined ? [] : [options.row] };
      }
      if (text.includes('pg_advisory_xact_lock_shared')) return { rows: [] };
      if (text.includes('INSERT INTO') && text.includes('audit_events')) return { rows: [] };
      throw new Error(`unexpected query: ${text}`);
    },
  };
  const store = {
    async drizzle(work: (db: unknown) => Promise<unknown>) {
      drizzleCalls++;
      return work({
        select: () => ({
          from: () => ({
            where: async () => (options.binding ? [options.binding] : []),
          }),
        }),
      });
    },
    async transaction(work: (tx: unknown) => Promise<unknown>) {
      transactionCalls++;
      return work(tx);
    },
  } as unknown as IdentityStore;
  return {
    store,
    queries,
    get drizzleCalls() {
      return drizzleCalls;
    },
    get transactionCalls() {
      return transactionCalls;
    },
  };
}

function makePorts(response: UtsOrgsListResponse, ssoResponse: unknown = { outcome: 'retry' }) {
  const orgs = vi.fn(async () => response);
  const sso = vi.fn(async () => ssoResponse);
  return {
    ports: {
      orgs: orgs as unknown as AuthorityPorts['orgs'],
      sso: sso as unknown as AuthorityPorts['sso'],
    },
    orgs,
    sso,
  };
}

function orgResponse(
  memberships: { id: string; ssoEnforcement: 'off' | 'optional' | 'required' }[],
  authorityVersion?: number
): UtsOrgsListResponse {
  return {
    outcome: 'ok',
    organizations: memberships.map(item => ({
      id: item.id,
      name: 'Organization',
      role: 'member' as const,
      ssoEnforcement: item.ssoEnforcement,
    })),
    ...(authorityVersion === undefined ? {} : { authority_version: authorityVersion }),
  };
}

const irrelevantPorts = makePorts(orgResponse([]));

describe('identityStoreRuntimeTokens', () => {
  it('validates the lifetime before any database or network call', async () => {
    for (const maxLifetimeSeconds of [
      0,
      SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS + 1,
      1.5,
      Number.NaN,
    ]) {
      const h = harness({ locatedAccountId: ACCOUNT, row: row() });
      const mint = identityStoreRuntimeTokens(h.store, irrelevantPorts.ports);
      await expect(mint({ ...baseInput, maxLifetimeSeconds })).rejects.toMatchObject({
        name: 'IdentityStoreError',
        failure: 'permanent',
        sqlState: '22023',
      });
      expect(h.drizzleCalls).toBe(0);
      expect(h.transactionCalls).toBe(0);
      expect(h.queries).toEqual([]);
    }
  });

  it('skips the pre-transaction parent query entirely for personal parents', async () => {
    const h = harness({ locatedAccountId: ACCOUNT, row: row() });
    const ports = makePorts(orgResponse([]));
    const mint = identityStoreRuntimeTokens(h.store, ports.ports);
    const result = await mint(baseInput);
    if (result.outcome !== 'issued') throw new Error(`expected issued, got ${result.outcome}`);
    expect(h.drizzleCalls).toBe(0);
    expect(ports.orgs).not.toHaveBeenCalled();
    expect(ports.sso).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      outcome: 'issued',
      accountId: ACCOUNT,
      expiresAt: 1_700_000_300,
      issuedAt: 1_700_000_000,
    });
  });

  it('locks the subject before row locks within three statements', async () => {
    const h = harness({ locatedAccountId: ACCOUNT, row: row() });
    const mint = identityStoreRuntimeTokens(h.store, irrelevantPorts.ports);
    expect((await mint(baseInput)).outcome).toBe('issued');
    expect(h.queries).toHaveLength(3);
    const [lock, consolidated, audit] = h.queries;
    expect(lock.sql).toContain('pg_advisory_xact_lock_shared');
    expect(lock.sql).toContain("'uts.subject:'");
    expect(lock.sql).toContain('session_ingest_runtime_parents');
    expect(lock.sql).not.toContain('for share');
    expect(consolidated.sql).toContain('with locked as materialized');
    expect(consolidated.sql).toContain('for share of a, p');
    expect(consolidated.sql).not.toContain('pg_try_advisory_xact_lock_shared');
    expect(consolidated.sql).not.toContain('subject_operations');
    expect(audit.sql).toContain('audit_events');
  });

  it('locks directly from the prefetched binding for organization parents', async () => {
    const h = harness({ binding: { accountId: ACCOUNT, orgId: ORG }, row: row({ org_id: ORG }) });
    const ports = makePorts(orgResponse([{ id: ORG, ssoEnforcement: 'optional' }]));
    const mint = identityStoreRuntimeTokens(h.store, ports.ports);
    const result = await mint({ ...baseInput, orgId: ORG });
    expect(result.outcome).toBe('issued');
    expect(h.drizzleCalls).toBe(1);
    expect(h.queries).toHaveLength(3);
    expect(h.queries[0].sql).toContain('pg_advisory_xact_lock_shared');
    expect(h.queries[0].sql).not.toContain('with located as');
    expect(h.queries[1].sql).toContain('for share of a, p');
  });

  it('denies a member of an SSO-required organization without calling ports.sso', async () => {
    const h = harness({ binding: { accountId: ACCOUNT, orgId: ORG }, row: row({ org_id: ORG }) });
    const ports = makePorts(orgResponse([{ id: ORG, ssoEnforcement: 'required' }]));
    const mint = identityStoreRuntimeTokens(h.store, ports.ports);
    const result = await mint({ ...baseInput, orgId: ORG });
    expect(result).toEqual({ outcome: 'membership_denied' });
    expect(ports.orgs).toHaveBeenCalledTimes(1);
    expect(ports.orgs).toHaveBeenCalledWith({ appUserId: ACCOUNT, appOrganizationId: ORG });
    expect(ports.sso).not.toHaveBeenCalled();
    expect(h.queries).toHaveLength(3);
  });

  it('returns unknown_parent without an audit event when the parent does not exist', async () => {
    const personal = harness({ locatedAccountId: null });
    const personalMint = identityStoreRuntimeTokens(personal.store, irrelevantPorts.ports);
    expect(await personalMint(baseInput)).toEqual({ outcome: 'unknown_parent' });
    expect(personal.queries).toHaveLength(1);
    expect(personal.queries.some(query => query.sql.includes('audit_events'))).toBe(false);

    const org = harness({ binding: { accountId: ACCOUNT, orgId: ORG }, row: null });
    const orgMint = identityStoreRuntimeTokens(org.store, irrelevantPorts.ports);
    expect(await orgMint({ ...baseInput, orgId: ORG })).toEqual({ outcome: 'unknown_parent' });
    expect(org.queries).toHaveLength(2);
    expect(org.queries.some(query => query.sql.includes('audit_events'))).toBe(false);
  });

  const denials: {
    name: string;
    state: Record<string, unknown>;
    expected: { outcome: string };
    overrides?: Partial<RuntimeTokenInput>;
  }[] = [
    {
      name: 'ended parent',
      state: row({ ended_at: '2026-01-01T00:00:00.000Z' }),
      expected: { outcome: 'parent_ended' },
    },
    {
      name: 'expired parent',
      state: row({ parent_expired: true }),
      expected: { outcome: 'parent_ended' },
    },
    {
      name: 'workload',
      state: row(),
      expected: { outcome: 'binding_mismatch' },
      overrides: { workload: 'kilo-mcp' },
    },
    {
      name: 'environment',
      state: row({ environment: 'production' }),
      expected: { outcome: 'binding_mismatch' },
    },
    {
      name: 'root session',
      state: row({ root_session_id: 'ses_abcdefghijklmnopqrstuvwxyz' }),
      expected: { outcome: 'binding_mismatch' },
    },
    {
      name: 'blocked account',
      state: row({ account_status: 'blocked' }),
      expected: { outcome: 'account_inactive' },
    },
    {
      name: 'revoked account',
      state: row({ revoked: true }),
      expected: { outcome: 'account_inactive' },
    },
    {
      name: 'deadline',
      state: row({ deadline_passed: true }),
      expected: { outcome: 'parent_ended' },
    },
    {
      name: 'expiry at issued time',
      state: row({ expires_at: 1_700_000_000 }),
      expected: { outcome: 'parent_ended' },
    },
  ];
  it.each(denials)('returns the exact denial for a $name', async denial => {
    const h = harness({ locatedAccountId: ACCOUNT, row: denial.state });
    const mint = identityStoreRuntimeTokens(h.store, irrelevantPorts.ports);
    expect(await mint({ ...baseInput, ...denial.overrides })).toEqual(denial.expected);
    expect(h.queries).toHaveLength(3);
    expect(h.queries[2].sql).toContain('audit_events');
  });

  it('returns membership_denied when the account is not a member of the organization', async () => {
    const h = harness({ binding: { accountId: ACCOUNT, orgId: ORG }, row: row({ org_id: ORG }) });
    const ports = makePorts(orgResponse([]));
    const mint = identityStoreRuntimeTokens(h.store, ports.ports);
    expect(await mint({ ...baseInput, orgId: ORG })).toEqual({ outcome: 'membership_denied' });
    expect(ports.sso).not.toHaveBeenCalled();
  });

  const fencedCases: {
    name: string;
    state: Record<string, unknown>;
    authorityVersion?: number;
  }[] = [
    { name: 'prepared hold', state: row({ fenced: true }) },
    {
      name: 'version fence',
      state: row({ fenced: true }),
      authorityVersion: 7,
    },
  ];
  it.each(fencedCases)('refuses $name retryable with no audit event', async fenced => {
    const h = harness({
      binding: { accountId: ACCOUNT, orgId: ORG },
      row: { ...fenced.state, org_id: ORG },
    });
    const ports = makePorts(
      orgResponse([{ id: ORG, ssoEnforcement: 'off' }], fenced.authorityVersion)
    );
    const mint = identityStoreRuntimeTokens(h.store, ports.ports);
    await expect(mint({ ...baseInput, orgId: ORG })).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(h.queries).toHaveLength(2);
    expect(h.queries.some(query => query.sql.includes('audit_events'))).toBe(false);
  });

  it('checks the version fence only when the prefetched membership carries a version', async () => {
    const versioned = harness({
      binding: { accountId: ACCOUNT, orgId: ORG },
      row: row({ org_id: ORG }),
    });
    const versionedPorts = makePorts(orgResponse([{ id: ORG, ssoEnforcement: 'off' }], 7));
    const versionedMint = identityStoreRuntimeTokens(versioned.store, versionedPorts.ports);
    expect((await versionedMint({ ...baseInput, orgId: ORG })).outcome).toBe('issued');
    expect(versioned.queries[1].sql).toContain('subject_operations');
    expect(versioned.queries[1].params).toContain('7');

    const unversioned = harness({
      binding: { accountId: ACCOUNT, orgId: ORG },
      row: row({ org_id: ORG }),
    });
    const unversionedPorts = makePorts(orgResponse([{ id: ORG, ssoEnforcement: 'off' }]));
    const unversionedMint = identityStoreRuntimeTokens(unversioned.store, unversionedPorts.ports);
    expect((await unversionedMint({ ...baseInput, orgId: ORG })).outcome).toBe('issued');
    expect(unversioned.queries[1].sql).not.toContain('subject_operations');
  });

  it('refuses retryable with no audit event when the membership read is unavailable', async () => {
    const h = harness({ binding: { accountId: ACCOUNT, orgId: ORG }, row: row({ org_id: ORG }) });
    const ports = makePorts({ outcome: 'retry' });
    const mint = identityStoreRuntimeTokens(h.store, ports.ports);
    await expect(mint({ ...baseInput, orgId: ORG })).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(ports.sso).not.toHaveBeenCalled();
    expect(h.queries).toHaveLength(2);
    expect(h.queries.some(query => query.sql.includes('audit_events'))).toBe(false);
  });

  it('releases the lookup connection before awaiting org membership and not otherwise', async () => {
    const h = harness({ binding: { accountId: ACCOUNT, orgId: ORG }, row: row({ org_id: ORG }) });
    const ports = makePorts(orgResponse([{ id: ORG, ssoEnforcement: 'off' }]));
    let releases = 0;
    let releasedBeforeOrgs = -1;
    const orgs = async (...args: Parameters<typeof ports.orgs>) => {
      releasedBeforeOrgs = releases;
      return ports.orgs(...args);
    };
    const mint = identityStoreRuntimeTokens(
      h.store,
      { ...ports.ports, orgs: orgs as unknown as AuthorityPorts['orgs'] },
      () => {
        releases++;
      }
    );
    const result = await mint({ ...baseInput, orgId: ORG });
    expect(result.outcome).toBe('issued');
    expect(releases).toBe(1);
    expect(releasedBeforeOrgs).toBe(1);
    expect(h.transactionCalls).toBe(1);

    const personal = harness({ locatedAccountId: ACCOUNT, row: row() });
    let personalReleases = 0;
    const personalMint = identityStoreRuntimeTokens(personal.store, irrelevantPorts.ports, () => {
      personalReleases++;
    });
    expect((await personalMint(baseInput)).outcome).toBe('issued');
    expect(personalReleases).toBe(0);
    expect(personal.drizzleCalls).toBe(0);
    expect(personal.transactionCalls).toBe(1);
  });
});

describe('runtimeTokenStore connection scopes', () => {
  let activeClients: Set<number>;
  let nextClientId: number;
  let binding: Binding | null;
  let rowState: Record<string, unknown> | null;

  beforeEach(() => {
    activeClients = new Set();
    nextClientId = 0;
    binding = null;
    rowState = null;
    vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
      const id = ++nextClientId;
      (this as unknown as { connectionId: number }).connectionId = id;
      activeClients.add(id);
    });
    vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
      const id = (this as unknown as { connectionId?: number }).connectionId;
      if (id !== undefined) activeClients.delete(id);
    });
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async function (
      this: pg.Client,
      arg: unknown
    ) {
      if (typeof arg === 'string') {
        return {
          command: arg.trim().startsWith('COMMIT') ? 'COMMIT' : 'SELECT',
          rowCount: 0,
          rows: [],
          fields: [],
        };
      }
      const query = arg as {
        text?: string;
        values?: readonly unknown[];
        rowMode?: string;
      };
      const text = query.text ?? '';
      const bindingQuery =
        text.includes('"session_ingest_runtime_parents"') &&
        !text.includes('with located') &&
        !text.includes('with locked') &&
        !text.includes('audit_events');
      if (bindingQuery) {
        const values = binding === null ? null : [binding.accountId, binding.orgId];
        return {
          command: 'SELECT',
          rowCount: values === null ? 0 : 1,
          rows:
            values === null
              ? []
              : [query.rowMode === 'array' ? values : { account_id: values[0], org_id: values[1] }],
          fields: [],
        };
      }
      if (text.includes('with located as')) {
        return { command: 'SELECT', rowCount: 1, rows: [{ account_id: ACCOUNT }], fields: [] };
      }
      if (text.includes('with locked as materialized')) {
        return {
          command: 'SELECT',
          rowCount: 1,
          rows: [rowState ?? row({ ...(binding === null ? {} : { org_id: binding.orgId }) })],
          fields: [],
        };
      }
      return { command: 'SELECT', rowCount: 0, rows: [], fields: [] };
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('releases the lookup client after runtimeParentBinding before org membership HTTP', async () => {
    binding = { accountId: ACCOUNT, orgId: ORG };
    rowState = row({ org_id: ORG });
    let activeDuringOrgs = -1;
    const orgs = vi.fn(async () => {
      activeDuringOrgs = activeClients.size;
      return orgResponse([{ id: ORG, ssoEnforcement: 'off' }]);
    });
    const sso = vi.fn(async () => ({ outcome: 'retry' }));
    const context: WaitUntil = { waitUntil: () => undefined };
    const mint = runtimeTokenStore('unused', context, {
      orgs: orgs as unknown as AuthorityPorts['orgs'],
      sso: sso as unknown as AuthorityPorts['sso'],
    });
    const result = await mint({ ...baseInput, orgId: ORG });
    expect(result.outcome).toBe('issued');
    expect(orgs).toHaveBeenCalledTimes(1);
    expect(sso).not.toHaveBeenCalled();
    expect(activeDuringOrgs).toBe(0);
    expect(nextClientId).toBe(2);
    expect(activeClients.size).toBe(0);
  });

  it('reuses one client for a personal parent with no org lookup', async () => {
    rowState = row();
    const orgs = vi.fn(async () => orgResponse([]));
    const sso = vi.fn(async () => ({ outcome: 'retry' }));
    const context: WaitUntil = { waitUntil: () => undefined };
    const mint = runtimeTokenStore('unused', context, {
      orgs: orgs as unknown as AuthorityPorts['orgs'],
      sso: sso as unknown as AuthorityPorts['sso'],
    });
    const result = await mint(baseInput);
    expect(result.outcome).toBe('issued');
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
    expect(nextClientId).toBe(1);
    expect(activeClients.size).toBe(0);
  });

  it('isolates the connection session across concurrent invocations', async () => {
    rowState = row();
    const context: WaitUntil = { waitUntil: () => undefined };
    const mint = runtimeTokenStore('unused', context, irrelevantPorts.ports);
    const results = await Promise.all([mint(baseInput), mint(baseInput)]);
    expect(results.map(result => result.outcome)).toEqual(['issued', 'issued']);
    expect(nextClientId).toBe(2);
    expect(activeClients.size).toBe(0);
  });
});
