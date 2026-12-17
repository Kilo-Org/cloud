import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import {
  accounts,
  browserSessions,
  deviceSessions,
  refreshGrants,
  tickets,
} from '../../src/db/schema';
import { noPersonalGrantSso } from '../../src/grants/personal-sso';
import type { DpopProof } from '../../src/oauth/dpop';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { issueGrantTicket, issueScopedGrantTicket } from '../../src/tickets/issue';
import { redeemTicket } from '../../src/tickets/redeem';
import {
  identityStoreTickets,
  type IssueScopeTicketInput,
  type IssueTicketInput,
} from '../../src/tickets/store';

vi.mock('../../src/tickets/issue', () => ({
  issueGrantTicket: vi.fn(),
  issueScopedGrantTicket: vi.fn(),
}));

vi.mock('../../src/tickets/redeem', () => ({
  redeemTicket: vi.fn(async () => ({ outcome: 'unknown' })),
}));

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONNECTION = 'conn_source';
const originalHash = new Uint8Array(32).fill(7);
const tokenHash = new Uint8Array(32).fill(2);
const proof: DpopProof = { jkt: new Uint8Array(32).fill(1), jti: 'jti-1', iat: 1 };

const dialect = new PgDialect();

type RecordedQuery = {
  selection: Record<string, unknown>;
  from: unknown;
  joins: { kind: 'inner' | 'left'; table: unknown; on: unknown }[];
  where: unknown;
};

function sqlText(value: unknown): string {
  const wrapper = value as { getSQL?: () => unknown };
  return dialect.sqlToQuery((wrapper.getSQL?.() ?? value) as SQL).sql;
}

function fakeDb(resolve: (query: RecordedQuery) => unknown[], queries: RecordedQuery[]) {
  const db = {
    select(selection: Record<string, unknown>) {
      const query: RecordedQuery = { selection, from: undefined, joins: [], where: undefined };
      const builder = {
        from(table: unknown) {
          query.from = table;
          return builder;
        },
        innerJoin(table: unknown, on: unknown) {
          query.joins.push({ kind: 'inner', table, on });
          return builder;
        },
        leftJoin(table: unknown, on: unknown) {
          query.joins.push({ kind: 'left', table, on });
          return builder;
        },
        where(condition: unknown) {
          query.where = condition;
          return builder;
        },
        then<TResult1 = unknown[], TResult2 = never>(
          onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
        ): PromiseLike<TResult1 | TResult2> {
          queries.push(query);
          return Promise.resolve(resolve(query)).then(onfulfilled, onrejected);
        },
      };
      return builder;
    },
  };
  return db as unknown as UtsDb;
}

function harness(resolve: (query: RecordedQuery) => unknown[]) {
  const drizzleQueries: RecordedQuery[] = [];
  const txQueries: RecordedQuery[] = [];
  const counts = { transactions: 0, drizzle: 0 };
  const store = {
    async drizzle<Result>(work: (db: UtsDb) => PromiseLike<Result>): Promise<Result> {
      counts.drizzle++;
      return await work(fakeDb(resolve, drizzleQueries));
    },
    async transaction<Result>(work: (tx: UtsDb) => PromiseLike<Result>): Promise<Result> {
      counts.transactions++;
      return await work(fakeDb(() => [], txQueries));
    },
  };
  return {
    store: store as unknown as IdentityStore,
    drizzleQueries,
    txQueries,
    counts,
  };
}

function authorityPorts() {
  const orgs = vi.fn<AuthorityPorts['orgs']>(async () => ({
    outcome: 'ok',
    organizations: [{ id: ORG, name: 'Org', role: 'member', ssoEnforcement: 'off' }],
  }));
  const sso = vi.fn<AuthorityPorts['sso']>(async () => ({
    outcome: 'ok',
    appOrganizationId: ORG,
    orgName: 'Org',
    workosOrganizationId: 'workos_org',
    workosConnectionIds: [CONNECTION],
    workosConnectionId: CONNECTION,
    verifiedDomains: [],
    enforcement: 'off',
  }));
  return { ports: { orgs, sso }, orgs, sso };
}

function issueInput(overrides: Partial<IssueTicketInput> = {}): IssueTicketInput {
  return {
    environment: 'development',
    tokenHash,
    grantId: 'grant-1',
    clientId: 'kilo-cli',
    proof,
    ticketHash: originalHash,
    purpose: 'stream',
    audience: 'gateway',
    resource: null,
    ...overrides,
  };
}

function presentedGrantRow(overrides: Record<string, unknown> = {}) {
  return {
    accountId: 'acct-1',
    orgId: ORG,
    keyMatches: false,
    ssoConnectionId: null,
    primaryEmail: null,
    ...overrides,
  };
}

function presentedTicketRow(overrides: Record<string, unknown> = {}) {
  return {
    accountId: 'acct-1',
    orgId: ORG,
    status: 'issued',
    unexpired: true,
    alreadyReuseAudited: false,
    audience: 'cloud-agent-preview',
    purpose: 'preview',
    resource: '/fixture',
    connection: CONNECTION,
    ...overrides,
  };
}

beforeEach(() => {
  vi.mocked(issueGrantTicket).mockReset();
  vi.mocked(issueGrantTicket).mockResolvedValue({
    outcome: 'issued',
    expiresAt: new Date('2026-01-01T00:00:00Z'),
  });
  vi.mocked(issueScopedGrantTicket).mockReset();
  vi.mocked(issueScopedGrantTicket).mockResolvedValue({ outcome: 'invalid_target' });
  vi.mocked(redeemTicket).mockReset();
  vi.mocked(redeemTicket).mockResolvedValue({ outcome: 'unknown' });
});

describe('presentedGrant prefetch filters', () => {
  it('joins device sessions and filters immutable and live grant predicates before authority reads', async () => {
    const { store, drizzleQueries } = harness(() => [presentedGrantRow()]);
    const { ports, orgs, sso } = authorityPorts();
    const ticketsStore = identityStoreTickets(store, ports);

    await ticketsStore.issue(issueInput());

    expect(drizzleQueries).toHaveLength(1);
    const query = drizzleQueries[0]!;
    expect(query.from).toBe(refreshGrants);
    expect(query.joins).toHaveLength(2);
    expect(query.joins[0]).toMatchObject({ kind: 'inner', table: deviceSessions });
    expect(query.joins[1]).toMatchObject({ kind: 'inner', table: accounts });
    const sql = sqlText(query.where).toLowerCase();
    expect(sql).toContain('"refresh_grants"."token_hash" =');
    expect(sql).toContain('"refresh_grants"."client_id" =');
    expect(sql).toContain('"refresh_grants"."status" =');
    expect(sql).toContain('"device_sessions"."status" =');
    expect(sql).toMatch(/"refresh_grants"\."expires_at" > now\(\)/);
    expect(sql).toMatch(/"refresh_grants"\."idle_expires_at" > now\(\)/);
    expect(sql).toContain('"refresh_grants"."parent_grant_id" is null');
    expect(Object.keys(query.selection)).toEqual(
      expect.arrayContaining([
        'accountId',
        'orgId',
        'keyMatches',
        'ssoConnectionId',
        'primaryEmail',
      ])
    );
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
  });

  it.each(['issue' as const, 'organization' as const])(
    'returns invalid_grant without authority reads or a transaction when %s finds no live grant',
    async mode => {
      const { store, counts } = harness(() => []);
      const { ports, orgs, sso } = authorityPorts();
      const ticketsStore = identityStoreTickets(store, ports);
      const input = issueInput();

      const result =
        mode === 'organization'
          ? await ticketsStore.issueForScope({ ...input, scope: 'scope', orgId: ORG })
          : await ticketsStore.issue(input);

      expect(result).toEqual({ outcome: 'invalid_grant' });
      expect(counts).toEqual({ drizzle: 1, transactions: 0 });
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).not.toHaveBeenCalled();
      expect(issueGrantTicket).not.toHaveBeenCalled();
      expect(issueScopedGrantTicket).not.toHaveBeenCalled();
    }
  );

  it('keeps the wrong-DPoP mismatch path in a transaction without any Web authority read', async () => {
    const { store, counts } = harness(() => [presentedGrantRow({ keyMatches: false })]);
    const { ports, orgs, sso } = authorityPorts();
    const ticketsStore = identityStoreTickets(store, ports);
    const input = issueInput();

    await expect(ticketsStore.issue(input)).resolves.toMatchObject({ outcome: 'issued' });

    expect(counts).toEqual({ drizzle: 1, transactions: 1 });
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
    expect(issueGrantTicket).toHaveBeenCalledWith(
      expect.anything(),
      input,
      null,
      noPersonalGrantSso
    );
  });

  it('reaches issueScopedGrantTicket for a live grant matching the presented client id', async () => {
    const { store, counts } = harness(() => [presentedGrantRow({ orgId: null, keyMatches: true })]);
    const { ports, orgs, sso } = authorityPorts();
    const ticketsStore = identityStoreTickets(store, ports);
    const input: IssueScopeTicketInput = {
      ...issueInput({ clientId: 'kilo-cli' }),
      scope: 'kilo-api:cloud-agent.sessions.read',
      orgId: null,
    };

    await expect(ticketsStore.issueForScope(input)).resolves.toEqual({
      outcome: 'invalid_target',
    });

    expect(counts).toEqual({ drizzle: 1, transactions: 1 });
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
    expect(issueScopedGrantTicket).toHaveBeenCalledWith(
      expect.anything(),
      input,
      null,
      expect.anything()
    );
  });
});

describe('redeem prefetch and authority order', () => {
  it('reads the ticket once with source joins and resolves both authorities concurrently', async () => {
    const { store, drizzleQueries, counts } = harness(() => [presentedTicketRow()]);
    const orgGate = Promise.withResolvers<Awaited<ReturnType<AuthorityPorts['orgs']>>>();
    const ssoGate = Promise.withResolvers<Awaited<ReturnType<AuthorityPorts['sso']>>>();
    let orgCalls = 0;
    let ssoCalls = 0;
    const ports: AuthorityPorts = {
      orgs: () => {
        orgCalls++;
        return orgGate.promise;
      },
      sso: () => {
        ssoCalls++;
        return ssoGate.promise;
      },
    };
    const ticketsStore = identityStoreTickets(store, ports);

    const pending = ticketsStore.redeem(
      'development',
      originalHash,
      'cloud-agent-preview',
      'preview',
      '/fixture'
    );
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(orgCalls).toBe(1);
    expect(ssoCalls).toBe(1);
    expect(counts.transactions).toBe(0);

    orgGate.resolve({
      outcome: 'ok',
      organizations: [{ id: ORG, name: 'Org', role: 'member', ssoEnforcement: 'off' }],
    });
    ssoGate.resolve({
      outcome: 'ok',
      appOrganizationId: ORG,
      orgName: 'Org',
      workosOrganizationId: 'workos_org',
      workosConnectionIds: [CONNECTION],
      workosConnectionId: CONNECTION,
      verifiedDomains: [],
      enforcement: 'off',
    });
    await pending;

    expect(counts).toEqual({ drizzle: 1, transactions: 1 });
    expect(drizzleQueries).toHaveLength(1);
    const query = drizzleQueries[0]!;
    expect(query.from).toBe(tickets);
    expect(query.joins.map(join => [join.kind, join.table])).toEqual([
      ['left', browserSessions],
      ['left', refreshGrants],
    ]);
    expect(Object.keys(query.selection)).toEqual(
      expect.arrayContaining([
        'accountId',
        'orgId',
        'status',
        'unexpired',
        'alreadyReuseAudited',
        'audience',
        'purpose',
        'resource',
        'connection',
      ])
    );
    expect(sqlText(query.selection.connection).toLowerCase()).toMatch(/coalesce\(/);
    expect(sqlText(query.selection.unexpired).toLowerCase()).toContain('now()');
    expect(sqlText(query.selection.alreadyReuseAudited).toLowerCase()).toContain('coalesce(');
    expect(redeemTicket).toHaveBeenCalledTimes(1);
    expect(redeemTicket).toHaveBeenCalledWith(
      expect.anything(),
      'development',
      expect.any(Buffer),
      'cloud-agent-preview',
      'preview',
      '/fixture',
      expect.objectContaining({ kind: 'member' }),
      expect.objectContaining({ kind: 'ok' })
    );
  });

  const shortCircuits: [string, unknown[]][] = [
    ['an unknown ticket', []],
    ['an expired issued ticket', [presentedTicketRow({ unexpired: false })]],
    [
      'a consumed ticket already reuse-audited',
      [presentedTicketRow({ status: 'consumed', alreadyReuseAudited: true })],
    ],
  ];
  it.each(shortCircuits)(
    'returns unknown with no authority reads and no transaction for %s',
    async (_name, rows) => {
      const { store, counts, drizzleQueries } = harness(() => rows);
      const { ports, orgs, sso } = authorityPorts();
      const ticketsStore = identityStoreTickets(store, ports);

      await expect(
        ticketsStore.redeem(
          'development',
          originalHash,
          'cloud-agent-preview',
          'preview',
          '/fixture'
        )
      ).resolves.toEqual({ outcome: 'unknown' });

      expect(drizzleQueries).toHaveLength(1);
      expect(counts).toEqual({ drizzle: 1, transactions: 0 });
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).not.toHaveBeenCalled();
      expect(redeemTicket).not.toHaveBeenCalled();
    }
  );

  it('skips authority reads but still opens a transaction for un-audited consumed tickets', async () => {
    const { store, counts } = harness(() => [
      presentedTicketRow({ status: 'consumed', alreadyReuseAudited: false }),
    ]);
    const { ports, orgs, sso } = authorityPorts();
    const ticketsStore = identityStoreTickets(store, ports);

    await ticketsStore.redeem(
      'development',
      originalHash,
      'cloud-agent-preview',
      'preview',
      '/fixture'
    );

    expect(counts).toEqual({ drizzle: 1, transactions: 1 });
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
    expect(redeemTicket).toHaveBeenCalledWith(
      expect.anything(),
      'development',
      expect.any(Buffer),
      'cloud-agent-preview',
      'preview',
      '/fixture',
      null,
      undefined
    );
  });

  const mismatches: [string, Record<string, unknown>][] = [
    ['audience mismatch', { audience: 'other-audience' }],
    ['purpose mismatch', { purpose: 'stream' }],
    ['resource mismatch', { resource: '/other' }],
  ];
  it.each(mismatches)(
    'skips authority reads but still audits %s in a transaction',
    async (_name, overrides) => {
      const { store, counts } = harness(() => [presentedTicketRow(overrides)]);
      const { ports, orgs, sso } = authorityPorts();
      const ticketsStore = identityStoreTickets(store, ports);

      await ticketsStore.redeem(
        'development',
        originalHash,
        'cloud-agent-preview',
        'preview',
        '/fixture'
      );

      expect(counts).toEqual({ drizzle: 1, transactions: 1 });
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).not.toHaveBeenCalled();
      expect(redeemTicket).toHaveBeenCalledTimes(1);
    }
  );

  it('passes a null session authority when no source SSO connection is stored', async () => {
    const { store } = harness(() => [presentedTicketRow({ connection: null })]);
    const { ports, orgs, sso } = authorityPorts();
    const ticketsStore = identityStoreTickets(store, ports);

    await ticketsStore.redeem(
      'development',
      originalHash,
      'cloud-agent-preview',
      'preview',
      '/fixture'
    );

    expect(orgs).toHaveBeenCalledTimes(1);
    expect(sso).not.toHaveBeenCalled();
    expect(redeemTicket).toHaveBeenCalledWith(
      expect.anything(),
      'development',
      expect.any(Buffer),
      'cloud-agent-preview',
      'preview',
      '/fixture',
      expect.objectContaining({ kind: 'member' }),
      null
    );
  });
});
