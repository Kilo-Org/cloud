import { UTS_SANDBOX_WORKLOAD } from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClient from '../../src/db/client';
import type { IdentityStore } from '../../src/db/client';
import { browserSessions, previewSessions, refreshGrants, tickets } from '../../src/db/schema';
import type { OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const TICKET = 'a'.repeat(43);
const CREDENTIAL = 'kilo_pvs_' + 'b'.repeat(43);
const TARGET = {
  targetId: 'workspace_11111111-1111-4111-8111-111111111111',
  port: 3000,
};

const mocks = vi.hoisted(() => ({
  store: undefined as unknown as IdentityStore,
  inspectPreviewEntry: vi.fn(),
  issuePreviewSession: vi.fn(),
  verifyPreviewSession: vi.fn(),
  redeemTicket: vi.fn(),
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return {
    ...actual,
    withIdentityStore: async (
      _connectionString: string,
      _context: unknown,
      work: (store: IdentityStore) => Promise<unknown>
    ) => work(mocks.store),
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

import { handlePreviewSessionRequest } from '../../src/local-credentials/preview-sessions';
import { identityStoreTickets } from '../../src/tickets/store';

type QueryRecord = { from: string; joins: string[] };

function tableName(table: unknown): string {
  if (table === tickets) return 'tickets';
  if (table === browserSessions) return 'browser_sessions';
  if (table === refreshGrants) return 'refresh_grants';
  if (table === previewSessions) return 'preview_sessions';
  throw new Error('unexpected table');
}

function fakeDb(queries: QueryRecord[], rows: unknown[]) {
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
        where() {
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
      fakeDb(queries, [{ accountId: 'acc-1', orgId: ORG_ID, connection: 'conn_ticket' }])
    );
    const ticketStore = identityStoreTickets(store, { orgs, sso });

    const pending = ticketStore.redeem('development', bytes(1), 'aud', 'preview', null);
    await flush();

    expect(queries).toEqual([
      {
        from: 'tickets',
        joins: ['left:browser_sessions', 'left:refresh_grants'],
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

  it('keeps a null ticket SSO connection and null organization off the Web ports', async () => {
    const queries: QueryRecord[] = [];
    const orgs = vi.fn<OrgsDirectory>();
    const sso = vi.fn<SsoAuthority>();
    const { store } = fakeStore(
      fakeDb(queries, [{ accountId: 'acc-1', orgId: null, connection: null }])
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
        fakeDb(queries, [{ accountId: 'acc-1', orgId: ORG_ID, connection: 'conn_ticket' }])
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
          joins: ['left:browser_sessions', 'left:refresh_grants'],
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
        expect(args[5]).toEqual({ accountId: 'acc-1', orgId: ORG_ID });
      } else {
        const args = mocks.issuePreviewSession.mock.calls[0] ?? [];
        expect(args[5]).toMatchObject({ kind: 'member', organization: { id: ORG_ID } });
        expect(args[6]).toMatchObject({ kind: 'ok', workosConnectionId: 'conn_ticket' });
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
        joins: ['inner:tickets', 'left:browser_sessions'],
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

  it('short-circuits missing preview bindings without transactions or store queries', async () => {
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
      expect(queries).toHaveLength(1);
      expect(txCalls()).toBe(0);
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).not.toHaveBeenCalled();
      expect(mocks.inspectPreviewEntry).not.toHaveBeenCalled();
      expect(mocks.issuePreviewSession).not.toHaveBeenCalled();
      expect(mocks.verifyPreviewSession).not.toHaveBeenCalled();
    }
  });

  it('runs personal preview inspect and verify outside a transaction', async () => {
    for (const mode of ['inspect', 'verify'] as const) {
      mocks.inspectPreviewEntry.mockClear();
      mocks.verifyPreviewSession.mockClear();
      const queries: QueryRecord[] = [];
      const orgs = vi.fn<OrgsDirectory>();
      const sso = vi.fn<SsoAuthority>();
      const row =
        mode === 'inspect'
          ? { accountId: 'acc-1', orgId: null, connection: null }
          : { accountId: 'acc-1', orgId: null, sessionId: null, connection: null };
      const { store, txCalls } = fakeStore(fakeDb(queries, [row]));
      mocks.store = store;

      await handlePreviewSessionRequest(
        previewRequest(
          mode === 'inspect'
            ? { ticket: TICKET, target: TARGET }
            : { credential: CREDENTIAL, host: 'acme.example' },
          mode === 'verify'
        ),
        deps(orgs, sso)
      );

      expect(txCalls()).toBe(0);
      expect(queries).toHaveLength(1);
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).not.toHaveBeenCalled();
      if (mode === 'inspect') {
        const args = mocks.inspectPreviewEntry.mock.calls[0] ?? [];
        expect(args[3]).toBeNull();
        expect(args[4]).toBeNull();
        expect(args[5]).toEqual({ accountId: 'acc-1', orgId: null });
      } else {
        const args = mocks.verifyPreviewSession.mock.calls[0] ?? [];
        expect(args[3]).toBeNull();
        expect(args[4]).toEqual({ accountId: 'acc-1', orgId: null });
        expect(args[5]).toBeUndefined();
      }
    }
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
});
