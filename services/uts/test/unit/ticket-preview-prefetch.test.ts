import {
  UTS_PREVIEW_TICKET_AUDIENCE,
  UTS_SANDBOX_WORKLOAD,
  previewTicketResource,
} from '@kilocode/uts-contracts';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, type IdentityStore } from '../../src/db/client';
import type * as DbClient from '../../src/db/client';
import {
  accounts,
  browserSessions,
  deviceSessions,
  previewSessions,
  refreshGrants,
  tickets,
} from '../../src/db/schema';
import type { OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';
import type * as TicketPredicates from '../../src/tickets/predicates';
import type * as TokenCredentials from '../../src/token/credentials';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const TICKET = 'a'.repeat(43);
const CREDENTIAL = 'kilo_pvs_' + 'b'.repeat(43);
const TARGET = {
  targetId: 'workspace_11111111-1111-4111-8111-111111111111',
  port: 3000,
};

const mocks = vi.hoisted(() => ({
  store: undefined as unknown as IdentityStore,
  lastSession: undefined as undefined | { release: ReturnType<typeof vi.fn> },
  inspectPreviewEntry: vi.fn(),
  issuePreviewSession: vi.fn(),
  verifyPreviewSession: vi.fn(),
  redeemTicket: vi.fn(),
  randomCredential: vi.fn(),
  sha256: vi.fn(),
  ticketEligibility: vi.fn(),
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return {
    ...actual,
    createIdentityStoreSession: () => {
      const session = {
        scope: async <Result>(work: () => Promise<Result>) => work(),
        access: async <Result>(work: (store: IdentityStore) => Promise<Result>) =>
          work(mocks.store),
        track: <Result>(work: Promise<Result>) => work,
        release: vi.fn(),
      };
      mocks.lastSession = session;
      return session;
    },
  };
});
vi.mock('../../src/local-credentials/preview-session-store', () => ({
  inspectPreviewEntry: mocks.inspectPreviewEntry,
  issuePreviewSession: mocks.issuePreviewSession,
  verifyPreviewSession: mocks.verifyPreviewSession,
}));
vi.mock('../../src/tickets/redeem', () => ({
  redeemTicket: mocks.redeemTicket,
}));
vi.mock('../../src/token/credentials', async importOriginal => {
  const actual = await importOriginal<typeof TokenCredentials>();
  mocks.randomCredential.mockImplementation(actual.randomCredential);
  mocks.sha256.mockImplementation(actual.sha256);
  return { ...actual, randomCredential: mocks.randomCredential, sha256: mocks.sha256 };
});
vi.mock('../../src/tickets/predicates', async importOriginal => {
  const actual = await importOriginal<typeof TicketPredicates>();
  mocks.ticketEligibility.mockImplementation(actual.ticketEligibility);
  return { ...actual, ticketEligibility: mocks.ticketEligibility };
});

import { handlePreviewSessionRequest } from '../../src/local-credentials/preview-sessions';
import { identityStoreTickets } from '../../src/tickets/store';

type QueryRecord = { from: string; joins: string[] };

function tableName(table: unknown): string {
  if (table === tickets) return 'tickets';
  if (table === browserSessions) return 'browser_sessions';
  if (table === refreshGrants) return 'refresh_grants';
  if (table === previewSessions) return 'preview_sessions';
  if (table === deviceSessions) return 'device_sessions';
  if (table === accounts) return 'accounts';
  throw new Error('unexpected table');
}

const dialect = new PgDialect();

function fakeDb(queries: QueryRecord[], rows: unknown[], whereSql?: string[]) {
  return {
    select() {
      const record: QueryRecord = { from: '', joins: [] };
      const query = {
        from(table: unknown) {
          record.from = tableName(table);
          return query;
        },
        innerJoin(table: unknown) {
          record.joins.push(`inner:${tableName(table)}`);
          return query;
        },
        leftJoin(table: unknown) {
          record.joins.push(`left:${tableName(table)}`);
          return query;
        },
        where(condition: unknown) {
          if (whereSql !== undefined && condition !== undefined) {
            const compiled = dialect.sqlToQuery(condition as never);
            whereSql.push(
              `${compiled.sql} ${JSON.stringify(compiled.params)}`.toLowerCase().replaceAll('"', '')
            );
          }
          queries.push(record);
          return Promise.resolve(rows);
        },
      };
      return query;
    },
  };
}

function fakeStore(db: unknown) {
  let active = 0;
  let txCalls = 0;
  const store = {
    drizzle: async (work: (db: unknown) => Promise<unknown>) => {
      active++;
      try {
        return await work(db);
      } finally {
        active--;
      }
    },
    transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      txCalls++;
      if (active !== 0)
        throw new Error('transaction started with pre-transaction queries outstanding');
      return await work({});
    },
  } as unknown as IdentityStore;
  return { store, txCalls: () => txCalls };
}

function bytes(fill: number) {
  return new Uint8Array(32).fill(fill);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function orgsList() {
  return {
    outcome: 'ok' as const,
    organizations: [
      { id: ORG_ID, name: 'Acme', role: 'member' as const, ssoEnforcement: 'optional' as const },
    ],
  };
}

function connectionAuthority(connection: string) {
  return {
    outcome: 'ok' as const,
    appOrganizationId: ORG_ID,
    orgName: 'Acme',
    workosOrganizationId: 'org_identity',
    workosConnectionIds: [connection],
    workosConnectionId: connection,
    verifiedDomains: ['acme.example'],
    enforcement: 'optional' as const,
  };
}

function deps(orgs: OrgsDirectory, sso: SsoAuthority) {
  return {
    config: { environment: 'development' },
    context: {},
    callers: async () => ({ status: 'verified', workload: UTS_SANDBOX_WORKLOAD }),
    connectionString: 'postgres://test',
    ports: { orgs, sso },
  } as never;
}

function previewRequest(body: unknown, verify = false) {
  return new Request(
    verify
      ? 'https://uts.example/internal/preview-sessions/verify'
      : 'https://uts.example/internal/preview-sessions',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }
  );
}

beforeEach(() => {
  mocks.lastSession = undefined;
  mocks.inspectPreviewEntry.mockReset().mockResolvedValue({ userId: 'acc-1' });
  mocks.issuePreviewSession.mockReset().mockResolvedValue(12345);
  mocks.verifyPreviewSession.mockReset().mockResolvedValue({
    ...TARGET,
    host: 'acme.example',
    provider: 'provider',
    logicalSandboxId: 'sandbox',
    allocationRef: 'alloc',
    userId: 'acc-1',
    expiresAt: 12345,
    parentSid: '22222222-2222-4222-8222-222222222222',
    parentIssuedAt: 12345,
  });
  mocks.redeemTicket.mockReset().mockResolvedValue({ outcome: 'redeemed' });
  mocks.randomCredential.mockClear();
  mocks.sha256.mockClear();
  mocks.ticketEligibility.mockClear();
});

describe('ticket and preview-session authority prefetch', () => {
  it('redeems with one joined query and concurrent authority reads', async () => {
    const queries: QueryRecord[] = [];
    const events: string[] = [];
    const orgsGate = deferred<ReturnType<typeof orgsList>>();
    const connectionGate = deferred<ReturnType<typeof connectionAuthority>>();
    const orgs = vi.fn<OrgsDirectory>(() => {
      events.push('orgs:start');
      return orgsGate.promise;
    });
    const sso = vi.fn<SsoAuthority>(() => {
      events.push('connection:start');
      return connectionGate.promise;
    });
    const { store, txCalls } = fakeStore(
      fakeDb(queries, [
        {
          accountId: 'acc-1',
          orgId: ORG_ID,
          connection: 'conn_ticket',
          status: 'issued',
          unexpired: true,
          audience: 'aud',
          purpose: 'preview',
          resource: null,
        },
      ])
    );
    const ticketStore = identityStoreTickets(store, { orgs, sso });

    const pending = ticketStore.redeem('development', bytes(1), 'aud', 'preview', null);
    await flush();

    expect(queries).toEqual([
      {
        from: 'tickets',
        joins: ['left:browser_sessions', 'left:refresh_grants', 'inner:accounts'],
      },
    ]);
    expect(events).toEqual(['orgs:start', 'connection:start']);

    orgsGate.resolve(orgsList());
    await flush();
    expect(mocks.redeemTicket).not.toHaveBeenCalled();

    connectionGate.resolve(connectionAuthority('conn_ticket'));
    await expect(pending).resolves.toEqual({ outcome: 'redeemed' });
    expect(txCalls()).toBe(1);
    const redeemArgs = mocks.redeemTicket.mock.calls[0] ?? [];
    expect(redeemArgs[6]).toMatchObject({ kind: 'member', organization: { id: ORG_ID } });
    expect(redeemArgs[7]).toMatchObject({ kind: 'ok', workosConnectionId: 'conn_ticket' });
  });

  it('answers unknown tickets without authority RPCs or a transaction', async () => {
    const queries: QueryRecord[] = [];
    const orgs = vi.fn<OrgsDirectory>();
    const sso = vi.fn<SsoAuthority>();
    const { store, txCalls } = fakeStore(fakeDb(queries, []));
    const ticketStore = identityStoreTickets(store, { orgs, sso });

    await expect(
      ticketStore.redeem('development', bytes(1), 'aud', 'preview', null)
    ).resolves.toEqual({ outcome: 'unknown' });

    expect(queries).toHaveLength(1);
    expect(txCalls()).toBe(0);
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
  });

  it('short-circuits expired unconsumed tickets before authority RPCs and transactions', async () => {
    const queries: QueryRecord[] = [];
    const orgs = vi.fn<OrgsDirectory>();
    const sso = vi.fn<SsoAuthority>();
    const { store, txCalls } = fakeStore(
      fakeDb(queries, [
        {
          accountId: 'acc-1',
          orgId: ORG_ID,
          connection: 'conn_ticket',
          status: 'issued',
          unexpired: false,
          audience: 'aud',
          purpose: 'preview',
          resource: null,
        },
      ])
    );
    const ticketStore = identityStoreTickets(store, { orgs, sso });

    await expect(
      ticketStore.redeem('development', bytes(1), 'aud', 'preview', null)
    ).resolves.toEqual({ outcome: 'unknown' });

    expect(queries).toHaveLength(1);
    expect(txCalls()).toBe(0);
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
    expect(mocks.redeemTicket).not.toHaveBeenCalled();
  });

  it('skips authority RPCs for consumed and mismatched tickets but still records audit in a transaction', async () => {
    const cases = [
      {
        label: 'consumed',
        row: {
          status: 'consumed',
          unexpired: false,
          audience: 'aud',
          purpose: 'preview',
          resource: null,
        },
      },
      {
        label: 'audience mismatch',
        row: {
          status: 'issued',
          unexpired: true,
          audience: 'other-aud',
          purpose: 'preview',
          resource: null,
        },
      },
      {
        label: 'purpose mismatch',
        row: {
          status: 'issued',
          unexpired: true,
          audience: 'aud',
          purpose: 'stream',
          resource: null,
        },
      },
      {
        label: 'resource mismatch',
        row: {
          status: 'issued',
          unexpired: true,
          audience: 'aud',
          purpose: 'preview',
          resource: 'other-resource',
        },
      },
    ] as const;
    for (const { row } of cases) {
      mocks.redeemTicket.mockClear();
      const queries: QueryRecord[] = [];
      const orgs = vi.fn<OrgsDirectory>();
      const sso = vi.fn<SsoAuthority>();
      const { store, txCalls } = fakeStore(
        fakeDb(queries, [
          {
            accountId: 'acc-1',
            orgId: ORG_ID,
            connection: 'conn_ticket',
            ...row,
          },
        ])
      );
      const ticketStore = identityStoreTickets(store, { orgs, sso });

      await ticketStore.redeem('development', bytes(1), 'aud', 'preview', null);

      expect(queries).toHaveLength(1);
      expect(txCalls()).toBe(1);
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).not.toHaveBeenCalled();
      expect(mocks.redeemTicket).toHaveBeenCalledTimes(1);
      const args = mocks.redeemTicket.mock.calls[0] ?? [];
      expect(args[6]).toBeNull();
      expect(args[7]).toBeNull();
    }
  });

  it('filters non-live, wrong-client and non-root grants in presentedGrant before RPCs', async () => {
    const queries: QueryRecord[] = [];
    const whereSql: string[] = [];
    const orgs = vi.fn<OrgsDirectory>();
    const sso = vi.fn<SsoAuthority>();
    const { store, txCalls } = fakeStore(fakeDb(queries, [], whereSql));
    const ticketStore = identityStoreTickets(store, { orgs, sso });

    await expect(
      ticketStore.issue({
        environment: 'development',
        tokenHash: bytes(1),
        grantId: '33333333-3333-4333-8333-333333333333',
        clientId: 'kilo-mobile',
        proof: { jkt: bytes(2) } as never,
        ticketHash: bytes(3),
        purpose: 'preview',
        audience: 'cloud-agent-stream',
        resource: null,
      })
    ).resolves.toEqual({ outcome: 'invalid_grant' });

    expect(queries).toEqual([
      { from: 'refresh_grants', joins: ['inner:accounts', 'inner:device_sessions'] },
    ]);
    expect(txCalls()).toBe(0);
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
    expect(whereSql).toHaveLength(1);
    const sqlText = whereSql[0] ?? '';
    expect(sqlText).toContain('refresh_grants.token_hash =');
    expect(sqlText).toContain('refresh_grants.id =');
    expect(sqlText).toContain('refresh_grants.client_id =');
    expect(sqlText).toContain('refresh_grants.status =');
    expect(sqlText).toContain('device_sessions.status =');
    expect(sqlText).toContain('accounts.status =');
    expect(sqlText).toContain('refresh_grants.expires_at > now()');
    expect(sqlText).toContain('refresh_grants.idle_expires_at > now()');
    expect(sqlText).toContain('refresh_grants.parent_grant_id is null');
  });

  it('rejects disallowed scoped ticket targets before queries or transactions', async () => {
    const queries: QueryRecord[] = [];
    const orgs = vi.fn<OrgsDirectory>();
    const sso = vi.fn<SsoAuthority>();
    const { store, txCalls } = fakeStore(fakeDb(queries, []));
    const ticketStore = identityStoreTickets(store, { orgs, sso });
    const base = {
      environment: 'development' as const,
      tokenHash: bytes(1),
      grantId: '33333333-3333-4333-8333-333333333333',
      clientId: 'kilo-mobile',
      proof: { jkt: bytes(2) } as never,
      ticketHash: bytes(3),
      purpose: 'stream' as const,
      audience: 'cloud-agent-stream',
      resource: null,
      orgId: null,
    };

    await expect(
      ticketStore.issueForScope({ ...base, scope: 'kilo-api:other', clientId: 'other-client' })
    ).resolves.toEqual({ outcome: 'invalid_target' });

    expect(queries).toHaveLength(0);
    expect(txCalls()).toBe(0);
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
  });

  it('derives the allowed scoped target from the contract mapping', async () => {
    const allowed = {
      clientId: 'kilo-mobile',
      audience: 'cloud-agent-stream',
      purpose: 'stream',
      scope: 'kilo-api:cloud-agent.sessions.read',
    };
    const terminal = {
      clientId: 'kilo-mobile',
      audience: 'cloud-agent-terminal',
      purpose: 'terminal',
      scope: 'kilo-api:cloud-agent.sessions.write',
    };
    const admitted = [allowed, terminal];
    const variants = [
      allowed,
      terminal,
      { ...allowed, clientId: 'other-client' },
      { ...allowed, audience: 'cloud-agent-terminal' },
      { ...allowed, purpose: 'preview' },
      { ...allowed, scope: 'kilo-api:other' },
      { ...terminal, clientId: 'kilo-cli' },
      { ...terminal, scope: 'kilo-api:cloud-agent.sessions.read' },
      { ...terminal, purpose: 'stream' },
    ];
    for (const variant of variants) {
      const queries: QueryRecord[] = [];
      const orgs = vi.fn<OrgsDirectory>();
      const sso = vi.fn<SsoAuthority>();
      const { store } = fakeStore(fakeDb(queries, []));
      const ticketStore = identityStoreTickets(store, { orgs, sso });
      const result = await ticketStore.issueForScope({
        environment: 'development',
        tokenHash: bytes(1),
        grantId: '33333333-3333-4333-8333-333333333333',
        proof: { jkt: bytes(2) } as never,
        ticketHash: bytes(3),
        resource: null,
        orgId: null,
        ...variant,
      } as never);
      if (admitted.includes(variant)) {
        expect(queries).toHaveLength(1);
        expect(result).toEqual({ outcome: 'invalid_grant' });
      } else {
        expect(queries).toHaveLength(0);
        expect(result).toEqual({ outcome: 'invalid_target' });
      }
    }
  });

  it('keeps a null ticket SSO connection and null organization off the Web ports', async () => {
    const queries: QueryRecord[] = [];
    const orgs = vi.fn<OrgsDirectory>();
    const sso = vi.fn<SsoAuthority>();
    const { store } = fakeStore(
      fakeDb(queries, [
        {
          accountId: 'acc-1',
          orgId: null,
          connection: null,
          status: 'issued',
          unexpired: true,
          audience: 'aud',
          purpose: 'preview',
          resource: null,
        },
      ])
    );
    const ticketStore = identityStoreTickets(store, { orgs, sso });

    await ticketStore.redeem('development', bytes(1), 'aud', 'preview', null);

    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
    const redeemArgs = mocks.redeemTicket.mock.calls[0] ?? [];
    expect(redeemArgs[6]).toBeNull();
    expect(redeemArgs[7]).toBeNull();
  });

  it('inspects and issues preview sessions with one joined ticket query each', async () => {
    for (const mode of ['inspect', 'issue'] as const) {
      mocks.inspectPreviewEntry.mockClear();
      mocks.issuePreviewSession.mockClear();
      mocks.randomCredential.mockClear();
      mocks.sha256.mockClear();
      const queries: QueryRecord[] = [];
      const events: string[] = [];
      const orgsGate = deferred<ReturnType<typeof orgsList>>();
      const connectionGate = deferred<ReturnType<typeof connectionAuthority>>();
      const orgs = vi.fn<OrgsDirectory>(() => {
        events.push('orgs:start');
        expect(mocks.lastSession?.release).toHaveBeenCalled();
        return orgsGate.promise;
      });
      const sso = vi.fn<SsoAuthority>(() => {
        events.push('connection:start');
        expect(mocks.lastSession?.release).toHaveBeenCalled();
        return connectionGate.promise;
      });
      const { store, txCalls } = fakeStore(
        fakeDb(queries, [
          {
            accountId: 'acc-1',
            orgId: ORG_ID,
            connection: 'conn_ticket',
            status: 'issued',
            unexpired: true,
            audience: UTS_PREVIEW_TICKET_AUDIENCE,
            purpose: 'preview',
            resource: previewTicketResource(TARGET),
          },
        ])
      );
      mocks.store = store;
      const body =
        mode === 'inspect'
          ? { ticket: TICKET, target: TARGET }
          : {
              ticket: TICKET,
              binding: {
                ...TARGET,
                host: 'acme.example',
                provider: 'p',
                logicalSandboxId: 's',
                allocationRef: 'a',
              },
            };

      const pending = handlePreviewSessionRequest(previewRequest(body), deps(orgs, sso));
      await flush();

      expect(queries).toEqual([
        {
          from: 'tickets',
          joins: ['left:browser_sessions', 'left:refresh_grants', 'inner:accounts'],
        },
      ]);
      expect(events).toEqual(['orgs:start', 'connection:start']);

      orgsGate.resolve(orgsList());
      await flush();
      expect(mocks.inspectPreviewEntry).not.toHaveBeenCalled();
      expect(mocks.issuePreviewSession).not.toHaveBeenCalled();

      connectionGate.resolve(connectionAuthority('conn_ticket'));
      await pending;
      expect(txCalls()).toBe(1);

      if (mode === 'inspect') {
        const args = mocks.inspectPreviewEntry.mock.calls[0] ?? [];
        expect(args[3]).toMatchObject({ kind: 'member', organization: { id: ORG_ID } });
        expect(args[4]).toMatchObject({ kind: 'ok', workosConnectionId: 'conn_ticket' });
        expect(args[6]).toEqual({ accountId: 'acc-1', orgId: ORG_ID });
        expect(mocks.randomCredential).not.toHaveBeenCalled();
        expect(mocks.sha256).toHaveBeenCalledTimes(1);
      } else {
        const args = mocks.issuePreviewSession.mock.calls[0] ?? [];
        expect(args[5]).toMatchObject({ kind: 'member', organization: { id: ORG_ID } });
        expect(args[6]).toMatchObject({ kind: 'ok', workosConnectionId: 'conn_ticket' });
        expect(mocks.randomCredential).toHaveBeenCalledTimes(1);
        expect(mocks.sha256).toHaveBeenCalledTimes(2);
      }
    }
  });

  it('verifies preview sessions with one joined query and concurrent authority reads', async () => {
    const queries: QueryRecord[] = [];
    const events: string[] = [];
    const orgsGate = deferred<ReturnType<typeof orgsList>>();
    const connectionGate = deferred<ReturnType<typeof connectionAuthority>>();
    const orgs = vi.fn<OrgsDirectory>(() => {
      events.push('orgs:start');
      expect(mocks.lastSession?.release).toHaveBeenCalled();
      return orgsGate.promise;
    });
    const sso = vi.fn<SsoAuthority>(() => {
      events.push('connection:start');
      expect(mocks.lastSession?.release).toHaveBeenCalled();
      return connectionGate.promise;
    });
    const { store, txCalls } = fakeStore(
      fakeDb(queries, [
        {
          accountId: 'acc-1',
          orgId: ORG_ID,
          sessionId: '22222222-2222-4222-8222-222222222222',
          connection: 'conn_session',
        },
      ])
    );
    mocks.store = store;

    const pending = handlePreviewSessionRequest(
      previewRequest({ credential: CREDENTIAL, host: 'acme.example' }, true),
      deps(orgs, sso)
    );
    await flush();

    expect(queries).toEqual([
      {
        from: 'preview_sessions',
        joins: ['inner:tickets', 'left:browser_sessions', 'inner:accounts'],
      },
    ]);
    expect(events).toEqual(['orgs:start', 'connection:start']);

    orgsGate.resolve(orgsList());
    await flush();
    expect(mocks.verifyPreviewSession).not.toHaveBeenCalled();

    connectionGate.resolve(connectionAuthority('conn_session'));
    await pending;
    expect(txCalls()).toBe(1);
    const args = mocks.verifyPreviewSession.mock.calls[0] ?? [];
    expect(args[3]).toMatchObject({ kind: 'member', organization: { id: ORG_ID } });
    expect(args[4]).toEqual({ accountId: 'acc-1', orgId: ORG_ID });
    expect(args[5]).toMatchObject({ kind: 'ok', workosConnectionId: 'conn_session' });
  });

  it('short-circuits missing preview targets before authority RPCs or transactions', async () => {
    for (const mode of ['inspect', 'issue', 'verify'] as const) {
      mocks.inspectPreviewEntry.mockClear();
      mocks.issuePreviewSession.mockClear();
      mocks.verifyPreviewSession.mockClear();
      const queries: QueryRecord[] = [];
      const orgs = vi.fn<OrgsDirectory>();
      const sso = vi.fn<SsoAuthority>();
      const { store, txCalls } = fakeStore(fakeDb(queries, []));
      mocks.store = store;
      const body =
        mode === 'inspect'
          ? { ticket: TICKET, target: TARGET }
          : mode === 'issue'
            ? {
                ticket: TICKET,
                binding: {
                  ...TARGET,
                  host: 'acme.example',
                  provider: 'p',
                  logicalSandboxId: 's',
                  allocationRef: 'a',
                },
              }
            : { credential: CREDENTIAL, host: 'acme.example' };

      const response = await handlePreviewSessionRequest(
        previewRequest(body, mode === 'verify'),
        deps(orgs, sso)
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: 'access_denied' });
      expect(mocks.lastSession?.release).not.toHaveBeenCalled();
      expect(queries).toHaveLength(1);
      expect(txCalls()).toBe(0);
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).not.toHaveBeenCalled();
      expect(mocks.inspectPreviewEntry).not.toHaveBeenCalled();
      expect(mocks.issuePreviewSession).not.toHaveBeenCalled();
      expect(mocks.verifyPreviewSession).not.toHaveBeenCalled();
    }
  });

  it('short-circuits consumed, expired, and mismatched preview tickets before authority RPCs or transactions', async () => {
    const eligible = {
      accountId: 'acc-1',
      orgId: ORG_ID,
      connection: 'conn_ticket',
      status: 'issued',
      unexpired: true,
      audience: UTS_PREVIEW_TICKET_AUDIENCE,
      purpose: 'preview',
      resource: previewTicketResource(TARGET),
    };
    const cases = [
      { label: 'consumed', override: { status: 'consumed' } },
      { label: 'expired', override: { unexpired: false } },
      { label: 'audience mismatch', override: { audience: 'other-audience' } },
      { label: 'purpose mismatch', override: { purpose: 'stream' } },
      { label: 'resource mismatch', override: { resource: 'other-resource' } },
    ] as const;
    for (const { override } of cases) {
      for (const mode of ['inspect', 'issue'] as const) {
        mocks.inspectPreviewEntry.mockClear();
        mocks.issuePreviewSession.mockClear();
        mocks.randomCredential.mockClear();
        mocks.sha256.mockClear();
        const queries: QueryRecord[] = [];
        const orgs = vi.fn<OrgsDirectory>();
        const sso = vi.fn<SsoAuthority>();
        const { store, txCalls } = fakeStore(fakeDb(queries, [{ ...eligible, ...override }]));
        mocks.store = store;
        const body =
          mode === 'inspect'
            ? { ticket: TICKET, target: TARGET }
            : {
                ticket: TICKET,
                binding: {
                  ...TARGET,
                  host: 'acme.example',
                  provider: 'p',
                  logicalSandboxId: 's',
                  allocationRef: 'a',
                },
              };

        const response = await handlePreviewSessionRequest(previewRequest(body), deps(orgs, sso));

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toEqual({ error: 'access_denied' });
        expect(queries).toHaveLength(1);
        expect(txCalls()).toBe(0);
        expect(orgs).not.toHaveBeenCalled();
        expect(sso).not.toHaveBeenCalled();
        expect(mocks.inspectPreviewEntry).not.toHaveBeenCalled();
        expect(mocks.issuePreviewSession).not.toHaveBeenCalled();
        expect(mocks.randomCredential).not.toHaveBeenCalled();
        expect(mocks.sha256).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('delegates preview ticket eligibility to the shared ticket predicate', async () => {
    const eligible = {
      accountId: 'acc-1',
      orgId: ORG_ID,
      connection: 'conn_ticket',
      status: 'issued',
      unexpired: true,
      audience: UTS_PREVIEW_TICKET_AUDIENCE,
      purpose: 'preview',
      resource: previewTicketResource(TARGET),
    };
    for (const mode of ['inspect', 'issue'] as const) {
      mocks.inspectPreviewEntry.mockClear();
      mocks.issuePreviewSession.mockClear();
      mocks.ticketEligibility.mockClear();
      const queries: QueryRecord[] = [];
      const orgs = vi.fn<OrgsDirectory>();
      const sso = vi.fn<SsoAuthority>();
      const { store, txCalls } = fakeStore(fakeDb(queries, [eligible]));
      mocks.store = store;
      mocks.ticketEligibility.mockReturnValueOnce({
        outcome: 'mismatch',
        detail: 'resource mismatch',
      });
      const body =
        mode === 'inspect'
          ? { ticket: TICKET, target: TARGET }
          : {
              ticket: TICKET,
              binding: {
                ...TARGET,
                host: 'acme.example',
                provider: 'p',
                logicalSandboxId: 's',
                allocationRef: 'a',
              },
            };

      const response = await handlePreviewSessionRequest(previewRequest(body), deps(orgs, sso));

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: 'access_denied' });
      expect(queries).toHaveLength(1);
      expect(txCalls()).toBe(0);
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).not.toHaveBeenCalled();
      expect(mocks.inspectPreviewEntry).not.toHaveBeenCalled();
      expect(mocks.issuePreviewSession).not.toHaveBeenCalled();
      expect(mocks.ticketEligibility).toHaveBeenCalledWith(eligible, {
        audience: UTS_PREVIEW_TICKET_AUDIENCE,
        purpose: 'preview',
        resource: previewTicketResource(TARGET),
      });
    }
  });

  it('refuses preview requests when the store returns no result', async () => {
    const eligible = {
      accountId: 'acc-1',
      orgId: ORG_ID,
      connection: 'conn_ticket',
      status: 'issued',
      unexpired: true,
      audience: UTS_PREVIEW_TICKET_AUDIENCE,
      purpose: 'preview',
      resource: previewTicketResource(TARGET),
    };
    const previewTarget = {
      accountId: 'acc-1',
      orgId: ORG_ID,
      sessionId: '22222222-2222-4222-8222-222222222222',
      connection: 'conn_session',
    };
    for (const mode of ['inspect', 'issue', 'verify'] as const) {
      if (mode === 'inspect') mocks.inspectPreviewEntry.mockReturnValueOnce(null);
      if (mode === 'issue') mocks.issuePreviewSession.mockReturnValueOnce(null);
      if (mode === 'verify') mocks.verifyPreviewSession.mockReturnValueOnce(null);
      const queries: QueryRecord[] = [];
      const orgs = vi.fn<OrgsDirectory>(async () => orgsList());
      const sso = vi.fn<SsoAuthority>(async () => connectionAuthority('conn_ticket'));
      const row = mode === 'verify' ? previewTarget : eligible;
      const { store } = fakeStore(fakeDb(queries, [row]));
      mocks.store = store;
      const body =
        mode === 'inspect'
          ? { ticket: TICKET, target: TARGET }
          : mode === 'issue'
            ? {
                ticket: TICKET,
                binding: {
                  ...TARGET,
                  host: 'acme.example',
                  provider: 'p',
                  logicalSandboxId: 's',
                  allocationRef: 'a',
                },
              }
            : { credential: CREDENTIAL, host: 'acme.example' };

      const response = await handlePreviewSessionRequest(
        previewRequest(body, mode === 'verify'),
        deps(orgs, sso)
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: 'access_denied' });
    }
  });

  it('runs personal preview inspect and verify via drizzle without a transaction', async () => {
    const personalTicket = {
      accountId: 'acc-1',
      orgId: null,
      connection: null,
      status: 'issued',
      unexpired: true,
      audience: UTS_PREVIEW_TICKET_AUDIENCE,
      purpose: 'preview',
      resource: previewTicketResource(TARGET),
    };

    const inspectQueries: QueryRecord[] = [];
    const inspectOrgs = vi.fn<OrgsDirectory>();
    const inspectSso = vi.fn<SsoAuthority>();
    const inspect = fakeStore(fakeDb(inspectQueries, [personalTicket]));
    mocks.store = inspect.store;
    const inspectResponse = await handlePreviewSessionRequest(
      previewRequest({ ticket: TICKET, target: TARGET }),
      deps(inspectOrgs, inspectSso)
    );
    expect(inspectResponse.status).toBe(200);
    expect(mocks.lastSession?.release).not.toHaveBeenCalled();
    expect(inspectQueries).toHaveLength(1);
    expect(inspect.txCalls()).toBe(0);
    expect(inspectOrgs).not.toHaveBeenCalled();
    expect(inspectSso).not.toHaveBeenCalled();
    const inspectArgs = mocks.inspectPreviewEntry.mock.calls[0] ?? [];
    expect(inspectArgs[3]).toBeNull();
    expect(inspectArgs[6]).toEqual({ accountId: 'acc-1', orgId: null });

    mocks.verifyPreviewSession.mockClear();
    const verifyQueries: QueryRecord[] = [];
    const verifyOrgs = vi.fn<OrgsDirectory>();
    const verifySso = vi.fn<SsoAuthority>();
    const verify = fakeStore(
      fakeDb(verifyQueries, [
        { accountId: 'acc-1', orgId: null, sessionId: null, connection: null },
      ])
    );
    mocks.store = verify.store;
    const verifyResponse = await handlePreviewSessionRequest(
      previewRequest({ credential: CREDENTIAL, host: 'acme.example' }, true),
      deps(verifyOrgs, verifySso)
    );
    expect(verifyResponse.status).toBe(200);
    expect(mocks.lastSession?.release).not.toHaveBeenCalled();
    expect(verifyQueries).toHaveLength(1);
    expect(verify.txCalls()).toBe(0);
    expect(verifyOrgs).not.toHaveBeenCalled();
    expect(verifySso).not.toHaveBeenCalled();
    const verifyArgs = mocks.verifyPreviewSession.mock.calls[0] ?? [];
    expect(verifyArgs[3]).toBeNull();
    expect(verifyArgs[4]).toEqual({ accountId: 'acc-1', orgId: null });
  });

  it('treats a preview session without its parent browser session as undefined SSO', async () => {
    const queries: QueryRecord[] = [];
    const orgs = vi.fn<OrgsDirectory>(async () => orgsList());
    const sso = vi.fn<SsoAuthority>();
    const { store } = fakeStore(
      fakeDb(queries, [{ accountId: 'acc-1', orgId: ORG_ID, sessionId: null, connection: null }])
    );
    mocks.store = store;

    await handlePreviewSessionRequest(
      previewRequest({ credential: CREDENTIAL, host: 'acme.example' }, true),
      deps(orgs, sso)
    );

    expect(sso).not.toHaveBeenCalled();
    const args = mocks.verifyPreviewSession.mock.calls[0] ?? [];
    expect(args[3]).toMatchObject({ kind: 'member', organization: { id: ORG_ID } });
    expect(args[4]).toEqual({ accountId: 'acc-1', orgId: ORG_ID });
    expect(args[5]).toBeUndefined();
  });

  it('treats a present parent browser session with a null connection as null SSO', async () => {
    const queries: QueryRecord[] = [];
    const orgs = vi.fn<OrgsDirectory>(async () => orgsList());
    const sso = vi.fn<SsoAuthority>();
    const { store } = fakeStore(
      fakeDb(queries, [
        {
          accountId: 'acc-1',
          orgId: ORG_ID,
          sessionId: '22222222-2222-4222-8222-222222222222',
          connection: null,
        },
      ])
    );
    mocks.store = store;

    await handlePreviewSessionRequest(
      previewRequest({ credential: CREDENTIAL, host: 'acme.example' }, true),
      deps(orgs, sso)
    );

    expect(sso).not.toHaveBeenCalled();
    const args = mocks.verifyPreviewSession.mock.calls[0] ?? [];
    expect(args[5]).toBeNull();
  });

  it('logs IdentityStoreError attribution when preview inspect entry fails', async () => {
    const eligible = {
      accountId: 'acc-1',
      orgId: ORG_ID,
      connection: 'conn_ticket',
      status: 'issued',
      unexpired: true,
      audience: UTS_PREVIEW_TICKET_AUDIENCE,
      purpose: 'preview',
      resource: previewTicketResource(TARGET),
    };
    mocks.inspectPreviewEntry.mockRejectedValue(
      new IdentityStoreError('permanent', {
        sqlState: '23505',
        constraint: 'preview_sessions_pkey',
        table: 'preview_sessions',
        systemCode: undefined,
      })
    );
    const orgs = vi.fn<OrgsDirectory>(async () => orgsList());
    const sso = vi.fn<SsoAuthority>(async () => connectionAuthority('conn_ticket'));
    const { store } = fakeStore(fakeDb([], [eligible]));
    mocks.store = store;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await handlePreviewSessionRequest(
      previewRequest({ ticket: TICKET, target: TARGET }),
      deps(orgs, sso)
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'temporarily_unavailable' });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
      event: 'uts.local_credentials.preview_session_failed',
      operation: 'inspect',
      stage: 'inspect_entry',
      error: 'IdentityStoreError',
      failure: 'permanent',
      sqlState: '23505',
      constraint: 'preview_sessions_pkey',
      table: 'preview_sessions',
    });
    errorSpy.mockRestore();
  });

  it('logs IdentityStoreError attribution when preview session issuance fails', async () => {
    const eligible = {
      accountId: 'acc-1',
      orgId: ORG_ID,
      connection: 'conn_ticket',
      status: 'issued',
      unexpired: true,
      audience: UTS_PREVIEW_TICKET_AUDIENCE,
      purpose: 'preview',
      resource: previewTicketResource(TARGET),
    };
    mocks.issuePreviewSession.mockRejectedValue(
      new IdentityStoreError('retryable', {
        sqlState: '08006',
        constraint: undefined,
        table: undefined,
        systemCode: 'ECONNREFUSED',
      })
    );
    const orgs = vi.fn<OrgsDirectory>(async () => orgsList());
    const sso = vi.fn<SsoAuthority>(async () => connectionAuthority('conn_ticket'));
    const { store } = fakeStore(fakeDb([], [eligible]));
    mocks.store = store;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await handlePreviewSessionRequest(
      previewRequest({
        ticket: TICKET,
        binding: {
          ...TARGET,
          host: 'acme.example',
          provider: 'p',
          logicalSandboxId: 's',
          allocationRef: 'a',
        },
      }),
      deps(orgs, sso)
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'temporarily_unavailable' });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
      event: 'uts.local_credentials.preview_session_failed',
      operation: 'issue',
      stage: 'issue_session',
      error: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '08006',
      systemCode: 'ECONNREFUSED',
    });
    errorSpy.mockRestore();
  });

  it('logs target lookup failures while verifying preview sessions', async () => {
    const lookupError = new IdentityStoreError('permanent', {
      sqlState: '42501',
      constraint: undefined,
      table: 'preview_sessions',
      systemCode: undefined,
    });
    const store = {
      drizzle: vi.fn().mockRejectedValue(lookupError),
      transaction: vi.fn(),
    } as unknown as IdentityStore;
    mocks.store = store;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await handlePreviewSessionRequest(
      previewRequest({ credential: CREDENTIAL, host: 'acme.example' }, true),
      deps(vi.fn<OrgsDirectory>(), vi.fn<SsoAuthority>())
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'temporarily_unavailable' });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
      event: 'uts.local_credentials.preview_session_failed',
      operation: 'verify',
      stage: 'target_lookup',
      error: 'IdentityStoreError',
      failure: 'permanent',
      sqlState: '42501',
      table: 'preview_sessions',
    });
    errorSpy.mockRestore();
  });

  it('logs authority failures without raw error messages or identifiers', async () => {
    const rawMessage = `upstream failure for ${ORG_ID} at db.example.test`;
    const eligible = {
      accountId: 'acc-1',
      orgId: ORG_ID,
      connection: 'conn_ticket',
      status: 'issued',
      unexpired: true,
      audience: UTS_PREVIEW_TICKET_AUDIENCE,
      purpose: 'preview',
      resource: previewTicketResource(TARGET),
    };
    const orgs = vi.fn<OrgsDirectory>(async () => {
      throw new Error(rawMessage);
    });
    const sso = vi.fn<SsoAuthority>(async () => connectionAuthority('conn_ticket'));
    const { store } = fakeStore(fakeDb([], [eligible]));
    mocks.store = store;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await handlePreviewSessionRequest(
      previewRequest({ ticket: TICKET, target: TARGET }),
      deps(orgs, sso)
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'temporarily_unavailable' });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const line = String(errorSpy.mock.calls[0]?.[0]);
    expect(line).not.toContain(rawMessage);
    expect(line).not.toContain(ORG_ID);
    expect(JSON.parse(line)).toEqual({
      event: 'uts.local_credentials.preview_session_failed',
      operation: 'inspect',
      stage: 'authority',
      error: 'Error',
    });
    errorSpy.mockRestore();
  });

  it('logs unknown attribution for non-Error crypto failures without raw values', async () => {
    const rawValue = 'credential detail that must not be logged';
    mocks.sha256.mockRejectedValueOnce(rawValue);
    const orgs = vi.fn<OrgsDirectory>();
    const sso = vi.fn<SsoAuthority>();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await handlePreviewSessionRequest(
      previewRequest({
        ticket: TICKET,
        binding: {
          ...TARGET,
          host: 'acme.example',
          provider: 'p',
          logicalSandboxId: 's',
          allocationRef: 'a',
        },
      }),
      deps(orgs, sso)
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'temporarily_unavailable' });
    expect(orgs).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const line = String(errorSpy.mock.calls[0]?.[0]);
    expect(line).not.toContain(rawValue);
    expect(JSON.parse(line)).toEqual({
      event: 'uts.local_credentials.preview_session_failed',
      operation: 'issue',
      stage: 'crypto',
      error: 'unknown',
    });
    errorSpy.mockRestore();
  });
});
