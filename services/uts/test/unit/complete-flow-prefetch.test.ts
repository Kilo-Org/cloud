import { describe, expect, it, vi } from 'vitest';
import { accounts, browserSessions, signInFlows, signInMethods } from '../../src/db/schema';
import type { IdentityStore } from '../../src/db/client';
import { identityStoreProviderSignIn } from '../../src/signin/providers/store';
import type { CompleteFlowInput, ProviderIdentity } from '../../src/signin/providers/store';
import type { OrgAuthority, SsoAuthority } from '../../src/sso-authority/ports';

/**
 * The provider callback's pre-transaction reads: one shared account lookup, no probe of the
 * session being created, and independent authority checks that do not wait in a waterfall.
 */

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const ACTIVATION = '33333333-3333-4333-8333-333333333333';

type QueryKind = 'method' | 'browser_sessions' | 'link_session';
type MethodRow = { id: string; email: string | null; importedAt: string | null };
type SessionRow = { accountId: string; connection: string | null };

function fakeDb(
  queries: QueryKind[],
  resolve: (kind: QueryKind) => unknown[] | Promise<unknown[]>
) {
  return {
    select() {
      let kind: QueryKind = 'method';
      const query = {
        from(table: unknown) {
          kind =
            table === browserSessions
              ? 'browser_sessions'
              : table === signInFlows
                ? 'link_session'
                : 'method';
          return query;
        },
        innerJoin() {
          return query;
        },
        where() {
          queries.push(kind);
          return Promise.resolve(resolve(kind));
        },
      };
      return query;
    },
  };
}

function fakeStore(
  db: unknown,
  options: { flowRows?: unknown[]; onUpdate?: () => void; tx?: unknown } = {}
) {
  let active = 0;
  let txCalls = 0;
  const tx = options.tx ?? {
    update() {
      options.onUpdate?.();
      const query = {
        set() {
          return query;
        },
        where() {
          return query;
        },
        returning() {
          return Promise.resolve(options.flowRows ?? []);
        },
      };
      return query;
    },
  };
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
      return await work(tx);
    },
  } as unknown as IdentityStore;
  return { store, txCalls: () => txCalls };
}

function bytes(fill: number) {
  return new Uint8Array(32).fill(fill);
}

const WORKOS_IDENTITY: ProviderIdentity = {
  subject: 'subject-1',
  email: 'user@acme.example',
  emailProven: true,
  workosConnectionId: 'conn_identity',
  workosOrganizationId: 'org_identity',
};

function input(overrides: Partial<CompleteFlowInput> = {}): CompleteFlowInput {
  return {
    environment: 'development',
    stateHash: bytes(1),
    binderHash: bytes(2),
    provider: 'google',
    identity: {
      subject: 'subject-1',
      email: 'user@acme.example',
      emailProven: true,
      workosConnectionId: null,
      workosOrganizationId: null,
    },
    sessionTokenHash: bytes(3),
    network: {
      userAgent: 'test browser',
      clientIp: '192.0.2.10',
      asn: 64500,
      country: 'DE',
      city: 'Berlin',
    },
    ...overrides,
  };
}

const AUTHORITY_FIELDS = {
  appOrganizationId: ORG_ID,
  orgName: 'Acme',
  workosOrganizationId: 'org_identity',
  workosConnectionIds: ['conn_identity'],
  workosConnectionId: 'conn_identity',
  verifiedDomains: ['acme.example'],
  enforcement: 'required' as const,
};

function okAuthority(overrides: Partial<typeof AUTHORITY_FIELDS> = {}) {
  return { outcome: 'ok' as const, ...AUTHORITY_FIELDS, ...overrides };
}

function liveAuthority(): OrgAuthority {
  return { kind: 'ok', ...AUTHORITY_FIELDS };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('completeFlow pre-transaction prefetch', () => {
  const LINK_ACCOUNT = 'account-link';
  const LINK_CONNECTION = 'conn_link';
  const LINK_ORGANIZATION = 'org_link';
  const LINK_RETURN_TO = '/signin/done';
  const LINK_LIVE_SESSION = {
    id: SESSION_ID,
    accountId: LINK_ACCOUNT,
    importedAt: null,
    ssoConnectionId: LINK_CONNECTION,
    ssoOrganizationId: LINK_ORGANIZATION,
  };

  type LinkSessionRow = typeof LINK_LIVE_SESSION;

  function linkFlowTx(options: { accountId: string; live: LinkSessionRow; ownerId?: string }) {
    const flow = {
      workosConnectionId: null,
      workosOrganizationId: null,
      appOrganizationId: null,
      returnTo: LINK_RETURN_TO,
      intent: 'link' as const,
      linkSessionId: SESSION_ID,
      gatePassId: ACTIVATION,
      activation: null,
    };
    return {
      update() {
        const query = {
          set() {
            return query;
          },
          where() {
            return query;
          },
          returning() {
            return Promise.resolve([flow]);
          },
        };
        return query;
      },
      select(selection: Record<string, unknown>) {
        const keys = Object.keys(selection);
        let table: unknown;
        const query = {
          from(next: unknown) {
            table = next;
            return query;
          },
          innerJoin() {
            return query;
          },
          where() {
            return query;
          },
          for() {
            if (table === browserSessions && keys.includes('ssoConnectionId'))
              return Promise.resolve([options.live]);
            if (table === accounts && keys.includes('id'))
              return Promise.resolve([{ id: options.accountId }]);
            return Promise.resolve([]);
          },
          then<Result1 = unknown[], Result2 = never>(
            onFulfilled?: ((value: unknown[]) => Result1 | PromiseLike<Result1>) | null,
            onRejected?: ((reason: unknown) => Result2 | PromiseLike<Result2>) | null
          ) {
            if (table === browserSessions && keys.includes('accountId'))
              return Promise.resolve([{ accountId: options.accountId }]).then(
                onFulfilled,
                onRejected
              );
            if (table === signInMethods)
              return Promise.resolve([{ id: options.ownerId ?? options.accountId }]).then(
                onFulfilled,
                onRejected
              );
            return Promise.resolve([]).then(onFulfilled, onRejected);
          },
        };
        return query;
      },
    };
  }

  function linkFlowStore(options: {
    queries: QueryKind[];
    liveConnection: string | null;
    live: LinkSessionRow;
  }) {
    const method: MethodRow = { id: options.live.accountId, email: null, importedAt: null };
    const db = fakeDb(options.queries, kind => {
      if (kind === 'method') return [method];
      if (kind === 'link_session')
        return options.liveConnection === null ? [] : [{ connection: options.liveConnection }];
      return [];
    });
    return fakeStore(db, {
      tx: linkFlowTx({ accountId: options.live.accountId, live: options.live }),
    });
  }

  it('resolves the linking session connection authority for an SSO browser link flow', async () => {
    const queries: QueryKind[] = [];
    const sso = vi.fn<SsoAuthority>(async request =>
      request.kind === 'connection' && request.workosConnectionId === LINK_CONNECTION
        ? okAuthority({
            workosOrganizationId: LINK_ORGANIZATION,
            workosConnectionIds: [LINK_CONNECTION],
            workosConnectionId: LINK_CONNECTION,
          })
        : { outcome: 'not_found' as const }
    );
    const { store } = linkFlowStore({
      queries,
      liveConnection: LINK_CONNECTION,
      live: LINK_LIVE_SESSION,
    });
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso });

    const result = await provider.completeFlow(input());

    expect(result).toEqual({ outcome: 'linked', returnTo: LINK_RETURN_TO });
    expect(queries).toEqual(['method', 'link_session']);
    expect(sso).toHaveBeenCalledWith({
      kind: 'connection',
      workosConnectionId: LINK_CONNECTION,
    });
  });

  it('refuses a link flow whose browser session connection authority no longer matches', async () => {
    const queries: QueryKind[] = [];
    const sso = vi.fn<SsoAuthority>(async request =>
      request.kind === 'connection' && request.workosConnectionId === LINK_CONNECTION
        ? okAuthority({
            workosOrganizationId: LINK_ORGANIZATION,
            workosConnectionIds: ['conn_retired'],
            workosConnectionId: 'conn_retired',
          })
        : { outcome: 'not_found' as const }
    );
    const { store } = linkFlowStore({
      queries,
      liveConnection: LINK_CONNECTION,
      live: LINK_LIVE_SESSION,
    });
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso });

    const result = await provider.completeFlow(input());

    expect(result).toEqual({ outcome: 'no_session', returnTo: LINK_RETURN_TO });
    expect(queries).toEqual(['method', 'link_session']);
    expect(sso).toHaveBeenCalledWith({
      kind: 'connection',
      workosConnectionId: LINK_CONNECTION,
    });
  });

  it('fails retryably when a link flow session connection authority is unavailable', async () => {
    const queries: QueryKind[] = [];
    const sso = vi.fn<SsoAuthority>(async () => ({ outcome: 'retry' as const }));
    const { store } = linkFlowStore({
      queries,
      liveConnection: LINK_CONNECTION,
      live: LINK_LIVE_SESSION,
    });
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso });

    await expect(provider.completeFlow(input())).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(queries).toEqual(['method', 'link_session']);
    expect(sso).toHaveBeenCalledWith({
      kind: 'connection',
      workosConnectionId: LINK_CONNECTION,
    });
  });

  it('issues no browser_sessions probe on a non-CLI callback', async () => {
    const queries: QueryKind[] = [];
    const method: MethodRow = { id: 'acc-1', email: 'user@acme.example', importedAt: null };
    const sso = vi.fn(async () => ({ outcome: 'not_found' as const }));
    const { store, txCalls } = fakeStore(
      fakeDb(queries, kind => (kind === 'method' ? [method] : []))
    );
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso });

    const result = await provider.completeFlow(input({ sessionSso: null }));

    expect(result).toEqual({ outcome: 'invalid_state' });
    expect(queries).toEqual(['method']);
    expect(queries.filter(kind => kind === 'browser_sessions')).toHaveLength(0);
    expect(txCalls()).toBe(1);
  });

  it('shares one method/account join with imported membership', async () => {
    const queries: QueryKind[] = [];
    const method: MethodRow = {
      id: 'acc-1',
      email: 'user@acme.example',
      importedAt: '2024-01-01T00:00:00.000Z',
    };
    const admission = vi.fn(async () => ({ kind: 'member' as const, authorityVersion: 42 }));
    const orgs = vi.fn(async () => ({ outcome: 'ok' as const, organizations: [] }));
    const sso = vi.fn<SsoAuthority>(async request =>
      request.kind === 'connection' && request.workosConnectionId === 'conn_identity'
        ? okAuthority()
        : { outcome: 'not_found' as const }
    );
    const { store } = fakeStore(fakeDb(queries, kind => (kind === 'method' ? [method] : [])));
    const provider = identityStoreProviderSignIn(store, null, {
      freshSso: sso,
      orgs,
      signInOrgAdmission: admission,
    });

    const result = await provider.completeFlow(
      input({ provider: 'workos', identity: WORKOS_IDENTITY, sessionSso: null })
    );

    expect(result).toEqual({ outcome: 'invalid_state' });
    expect(queries.filter(kind => kind === 'method')).toHaveLength(1);
    expect(queries.filter(kind => kind === 'browser_sessions')).toHaveLength(0);
    expect(admission).toHaveBeenCalledTimes(1);
    expect(admission).toHaveBeenCalledWith({
      appUserId: 'acc-1',
      appOrganizationId: ORG_ID,
    });
    expect(orgs).not.toHaveBeenCalled();
  });

  it('does not consult Web membership for a non-imported account', async () => {
    const queries: QueryKind[] = [];
    const method: MethodRow = { id: 'acc-1', email: 'user@acme.example', importedAt: null };
    const admission = vi.fn(async () => ({ kind: 'denied' as const }));
    const orgs = vi.fn(async () => ({ outcome: 'ok' as const, organizations: [] }));
    const sso = vi.fn<SsoAuthority>(async request =>
      request.kind === 'connection' && request.workosConnectionId === 'conn_identity'
        ? okAuthority()
        : { outcome: 'not_found' as const }
    );
    const { store } = fakeStore(fakeDb(queries, kind => (kind === 'method' ? [method] : [])));
    const provider = identityStoreProviderSignIn(store, null, {
      freshSso: sso,
      orgs,
      signInOrgAdmission: admission,
    });

    const result = await provider.completeFlow(
      input({ provider: 'workos', identity: WORKOS_IDENTITY, sessionSso: null })
    );

    expect(result).toEqual({ outcome: 'invalid_state' });
    expect(queries.filter(kind => kind === 'method')).toHaveLength(1);
    expect(admission).not.toHaveBeenCalled();
    expect(orgs).not.toHaveBeenCalled();
  });

  it('reads a CLI session target once for both authority checks', async () => {
    const queries: QueryKind[] = [];
    const method: MethodRow = { id: 'acc-1', email: null, importedAt: null };
    const session: SessionRow = { accountId: 'session-acc', connection: 'conn_session' };
    const sso = vi.fn<SsoAuthority>(async request => {
      if (request.kind === 'connection' && request.workosConnectionId === 'conn_session')
        return okAuthority({
          workosOrganizationId: 'org_session',
          workosConnectionId: 'conn_session',
          workosConnectionIds: ['conn_session'],
        });
      if (request.kind === 'organization') return okAuthority();
      if (request.kind === 'connection') return okAuthority();
      return { outcome: 'not_found' as const };
    });
    const orgs = vi.fn(async () => ({
      outcome: 'ok' as const,
      organizations: [
        { id: ORG_ID, name: 'Acme', role: 'member' as const, ssoEnforcement: 'required' as const },
      ],
    }));
    const { store } = fakeStore(
      fakeDb(queries, kind => (kind === 'method' ? [method] : [session]))
    );
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso, orgs });

    const result = await provider.completeFlow(
      input({
        provider: 'workos',
        identity: { ...WORKOS_IDENTITY, email: null, emailProven: false },
        cliOrgSso: {
          sessionId: SESSION_ID,
          orgId: ORG_ID,
          activation: ACTIVATION,
          sessionTokenHash: bytes(4),
        },
      })
    );

    expect(result).toEqual({ outcome: 'invalid_state' });
    expect(queries.filter(kind => kind === 'method')).toHaveLength(1);
    expect(queries.filter(kind => kind === 'browser_sessions')).toHaveLength(1);
    expect(sso).toHaveBeenCalledWith({ kind: 'connection', workosConnectionId: 'conn_session' });
    expect(sso).toHaveBeenCalledWith({ kind: 'organization', appOrganizationId: ORG_ID });
    expect(orgs).toHaveBeenCalledTimes(1);
  });

  it('starts connection authority alongside the DB prefetch', async () => {
    const queries: QueryKind[] = [];
    const methodGate = deferred<unknown[]>();
    const connectionGate = deferred<Awaited<ReturnType<SsoAuthority>>>();
    const events: string[] = [];
    const admission = vi.fn(async () => {
      events.push('admission');
      return { kind: 'member' as const };
    });
    const sso = vi.fn<SsoAuthority>(request => {
      if (request.kind === 'connection') {
        events.push('connection-authority');
        return connectionGate.promise;
      }
      if (request.kind === 'domain') events.push(`domain-authority:${request.domain}`);
      return Promise.resolve({ outcome: 'not_found' as const });
    });
    const { store } = fakeStore(
      fakeDb(queries, kind => {
        events.push(`query:${kind}`);
        return kind === 'method' ? methodGate.promise : Promise.resolve([]);
      })
    );
    const provider = identityStoreProviderSignIn(store, null, {
      freshSso: sso,
      signInOrgAdmission: admission,
    });

    const pending = provider.completeFlow(
      input({ provider: 'workos', identity: WORKOS_IDENTITY, sessionSso: null })
    );

    expect(events).toEqual(['connection-authority', 'query:method']);

    methodGate.resolve([
      {
        id: 'acc-1',
        email: 'user@acme.example',
        importedAt: '2024-01-01T00:00:00.000Z',
      } satisfies MethodRow,
    ]);
    await flush();
    expect(events).toContain('domain-authority:acme.example');
    expect(admission).not.toHaveBeenCalled();

    connectionGate.resolve(okAuthority());
    await flush();
    expect(admission).toHaveBeenCalledTimes(1);

    await expect(pending).resolves.toEqual({ outcome: 'invalid_state' });
  });

  it('fails closed with a retry when a domain account has no live authority', async () => {
    const queries: QueryKind[] = [];
    const method: MethodRow = { id: 'acc-1', email: 'user@acme.example', importedAt: null };
    const { store, txCalls } = fakeStore(
      fakeDb(queries, kind => (kind === 'method' ? [method] : []))
    );
    const provider = identityStoreProviderSignIn(store, null, { freshSso: null });

    await expect(provider.completeFlow(input())).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(txCalls()).toBe(0);
  });

  it('returns authority_unavailable without consuming a WorkOS flow', async () => {
    const queries: QueryKind[] = [];
    const method: MethodRow = { id: 'acc-1', email: null, importedAt: null };
    const sso = vi.fn<SsoAuthority>(async () => ({ outcome: 'retry' as const }));
    const onUpdate = vi.fn();
    const { store } = fakeStore(
      fakeDb(queries, kind => (kind === 'method' ? [method] : [])),
      {
        onUpdate,
      }
    );
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso });

    const result = await provider.completeFlow(
      input({
        provider: 'workos',
        identity: {
          ...WORKOS_IDENTITY,
          email: null,
          emailProven: false,
          workosOrganizationId: null,
        },
        sessionSso: null,
      })
    );

    expect(result).toEqual({ outcome: 'authority_unavailable' });
    expect(queries).toEqual(['method']);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('reuses a supplied connection authority without a second live lookup', async () => {
    const queries: QueryKind[] = [];
    const method: MethodRow = { id: 'acc-1', email: null, importedAt: null };
    const sso = vi.fn<SsoAuthority>(async () => ({ outcome: 'not_found' as const }));
    const { store, txCalls } = fakeStore(
      fakeDb(queries, kind => (kind === 'method' ? [method] : []))
    );
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso });

    const result = await provider.completeFlow(
      input({
        provider: 'workos',
        identity: WORKOS_IDENTITY,
        authority: liveAuthority(),
        sessionSso: null,
      })
    );

    expect(result).toEqual({ outcome: 'invalid_state' });
    expect(sso).not.toHaveBeenCalled();
    expect(txCalls()).toBe(1);
  });

  it('resolves the connection authority live when none is supplied', async () => {
    const queries: QueryKind[] = [];
    const method: MethodRow = { id: 'acc-1', email: null, importedAt: null };
    const sso = vi.fn<SsoAuthority>(async () => ({ outcome: 'not_found' as const }));
    const { store } = fakeStore(fakeDb(queries, kind => (kind === 'method' ? [method] : [])));
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso });

    const result = await provider.completeFlow(
      input({ provider: 'workos', identity: WORKOS_IDENTITY, sessionSso: null })
    );

    expect(result).toEqual({ outcome: 'invalid_state' });
    expect(sso).toHaveBeenCalledWith({
      kind: 'connection',
      workosConnectionId: 'conn_identity',
    });
  });

  it('reuses a prefetched sign-in method without querying or opening a pre-transaction read', async () => {
    const queries: QueryKind[] = [];
    const method: MethodRow = { id: 'acc-1', email: 'user@acme.example', importedAt: null };
    const sso = vi.fn<SsoAuthority>(async () => ({ outcome: 'not_found' as const }));
    const { store, txCalls } = fakeStore(
      fakeDb(queries, kind => (kind === 'method' ? [method] : []))
    );
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso });

    const result = await provider.completeFlow(
      input({ prefetchedMethod: method, sessionSso: null })
    );

    expect(result).toEqual({ outcome: 'invalid_state' });
    expect(queries).toEqual([]);
    expect(txCalls()).toBe(1);
  });

  it('still reads a CLI session target for a prefetched method without joining the method again', async () => {
    const queries: QueryKind[] = [];
    const method: MethodRow = { id: 'acc-1', email: null, importedAt: null };
    const session: SessionRow = { accountId: 'session-acc', connection: null };
    const sso = vi.fn<SsoAuthority>(async () => ({ outcome: 'not_found' as const }));
    const orgs = vi.fn(async () => ({
      outcome: 'ok' as const,
      organizations: [
        { id: ORG_ID, name: 'Acme', role: 'member' as const, ssoEnforcement: 'required' as const },
      ],
    }));
    const { store } = fakeStore(
      fakeDb(queries, kind => (kind === 'method' ? [method] : [session]))
    );
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso, orgs });

    const result = await provider.completeFlow(
      input({
        provider: 'workos',
        prefetchedMethod: method,
        identity: { ...WORKOS_IDENTITY, email: null, emailProven: false },
        cliOrgSso: {
          sessionId: SESSION_ID,
          orgId: ORG_ID,
          activation: ACTIVATION,
          sessionTokenHash: bytes(4),
        },
      })
    );

    expect(result).toEqual({ outcome: 'invalid_state' });
    expect(queries).toEqual(['browser_sessions']);
    expect(orgs).toHaveBeenCalledTimes(1);
  });

  it('forwards authorityVersion from orgs and signInOrgAdmission into the WorkOS membership fence', async () => {
    const method: MethodRow = {
      id: 'acc-1',
      email: 'user@acme.example',
      importedAt: '2024-01-01T00:00:00.000Z',
    };
    const sso = vi.fn<SsoAuthority>(async request =>
      request.kind === 'connection' && request.workosConnectionId === 'conn_identity'
        ? okAuthority()
        : request.kind === 'domain' && request.domain === 'acme.example'
          ? okAuthority()
          : { outcome: 'not_found' as const }
    );
    const makeTx = () => {
      const executed: string[] = [];
      const selectQuery = {
        from: () => selectQuery,
        innerJoin: () => selectQuery,
        where: () => selectQuery,
        for: async () => [
          {
            id: 'method-1',
            accountId: 'acc-1',
            status: 'active',
            email: 'user@acme.example',
            workosConnectionId: 'conn_identity',
            verifiedEmail: 'user@acme.example',
            importedAt: '2024-01-01T00:00:00.000Z',
            recoveryAllowed: true,
            touchLastUsedAt: false,
          },
        ],
      };
      const updateQuery = {
        set: () => updateQuery,
        where: () => updateQuery,
        returning: async () => [
          {
            workosConnectionId: 'conn_identity',
            workosOrganizationId: 'org_identity',
            appOrganizationId: ORG_ID,
            returnTo: '/signin/done',
            intent: 'sign_in',
            linkSessionId: null,
            gatePassId: null,
            activation: null,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      };
      const tx = {
        select: () => selectQuery,
        update: () => updateQuery,
        execute: async (query: { queryChunks?: unknown[] }) => {
          const rendered = JSON.stringify(query);
          executed.push(rendered);
          if (rendered.includes('pg_try_advisory_xact_lock_shared')) {
            return { rows: [{ locked: true }] };
          }
          if (rendered.includes('uts.subject_operations')) {
            return { rows: [{ fenced: true }] };
          }
          return { rows: [] };
        },
      };
      return { tx, executed };
    };

    // Path 1: orgs directory supplies authority_version
    const orgsTx = makeTx();
    const orgs = vi.fn(async () => ({
      outcome: 'ok' as const,
      authority_version: 41,
      organizations: [
        { id: ORG_ID, name: 'Acme', role: 'member' as const, ssoEnforcement: 'required' as const },
      ],
    }));
    const orgsProvider = identityStoreProviderSignIn(
      fakeStore(
        fakeDb([], kind => (kind === 'method' ? [method] : [])),
        { tx: orgsTx.tx }
      ).store,
      null,
      { freshSso: sso, orgs }
    );
    await expect(
      orgsProvider.completeFlow(
        input({ provider: 'workos', identity: WORKOS_IDENTITY, sessionSso: null })
      )
    ).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(
      orgsTx.executed.some(q => q.includes('uts.subject_operations') && q.includes('"41"'))
    ).toBe(true);

    // Path 2: signInOrgAdmission supplies authorityVersion
    const admissionTx = makeTx();
    const admission = vi.fn(async () => ({ kind: 'member' as const, authorityVersion: 99 }));
    const admissionProvider = identityStoreProviderSignIn(
      fakeStore(
        fakeDb([], kind => (kind === 'method' ? [method] : [])),
        { tx: admissionTx.tx }
      ).store,
      null,
      { freshSso: sso, signInOrgAdmission: admission }
    );
    await expect(
      admissionProvider.completeFlow(
        input({ provider: 'workos', identity: WORKOS_IDENTITY, sessionSso: null })
      )
    ).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(
      admissionTx.executed.some(q => q.includes('uts.subject_operations') && q.includes('"99"'))
    ).toBe(true);
  });
});
