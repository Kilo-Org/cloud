import { describe, expect, it, vi } from 'vitest';
import { browserSessions } from '../../src/db/schema';
import type { IdentityStore } from '../../src/db/client';
import { identityStoreProviderSignIn } from '../../src/signin/providers/store';
import type { SsoAuthority } from '../../src/sso-authority/ports';

/**
 * The provider callback's pre-transaction reads: one shared account lookup, no probe of the
 * session being created, and independent authority checks that do not wait in a waterfall.
 */

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const ACTIVATION = '33333333-3333-4333-8333-333333333333';

type QueryKind = 'method' | 'browser_sessions';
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
          kind = table === browserSessions ? 'browser_sessions' : 'method';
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

function fakeStore(db: unknown, options: { flowRows?: unknown[]; onUpdate?: () => void } = {}) {
  let active = 0;
  let txCalls = 0;
  const tx = {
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

function input(overrides: Record<string, unknown> = {}) {
  return {
    environment: 'development' as const,
    stateHash: bytes(1),
    binderHash: bytes(2),
    provider: 'google' as const,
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

function okAuthority(overrides: Record<string, unknown> = {}) {
  return {
    outcome: 'ok' as const,
    appOrganizationId: ORG_ID,
    orgName: 'Acme',
    workosOrganizationId: 'org_identity',
    workosConnectionIds: ['conn_identity'],
    workosConnectionId: 'conn_identity',
    verifiedDomains: ['acme.example'],
    enforcement: 'required' as const,
    ...overrides,
  };
}

function liveAuthority(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'ok' as const,
    appOrganizationId: ORG_ID,
    orgName: 'Acme',
    workosOrganizationId: 'org_identity',
    workosConnectionIds: ['conn_identity'],
    workosConnectionId: 'conn_identity',
    verifiedDomains: ['acme.example'],
    enforcement: 'required' as const,
    ...overrides,
  };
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
  it('issues no browser_sessions probe on a non-CLI callback', async () => {
    const queries: QueryKind[] = [];
    const method: MethodRow = { id: 'acc-1', email: 'user@acme.example', importedAt: null };
    const sso = vi.fn(async () => ({ outcome: 'not_found' as const }));
    const { store, txCalls } = fakeStore(
      fakeDb(queries, kind => (kind === 'method' ? [method] : []))
    );
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso });

    const result = await provider.completeFlow(input() as never);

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
    const admission = vi.fn(async () => 'member' as const);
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
      input({
        provider: 'workos',
        identity: {
          subject: 'subject-1',
          email: 'user@acme.example',
          emailProven: true,
          workosConnectionId: 'conn_identity',
          workosOrganizationId: 'org_identity',
        },
      }) as never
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
    const admission = vi.fn(async () => 'denied' as const);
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
      input({
        provider: 'workos',
        identity: {
          subject: 'subject-1',
          email: 'user@acme.example',
          emailProven: true,
          workosConnectionId: 'conn_identity',
          workosOrganizationId: 'org_identity',
        },
      }) as never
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
        identity: {
          subject: 'subject-1',
          email: null,
          emailProven: false,
          workosConnectionId: 'conn_identity',
          workosOrganizationId: 'org_identity',
        },
        cliOrgSso: {
          sessionId: SESSION_ID,
          orgId: ORG_ID,
          activation: ACTIVATION,
          sessionTokenHash: bytes(4),
        },
      }) as never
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
      return 'member' as const;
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
      input({
        provider: 'workos',
        identity: {
          subject: 'subject-1',
          email: 'user@acme.example',
          emailProven: true,
          workosConnectionId: 'conn_identity',
          workosOrganizationId: 'org_identity',
        },
      }) as never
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

    await expect(provider.completeFlow(input() as never)).rejects.toMatchObject({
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
          subject: 'subject-1',
          email: null,
          emailProven: false,
          workosConnectionId: 'conn_identity',
          workosOrganizationId: null,
        },
      }) as never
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
        identity: {
          subject: 'subject-1',
          email: 'user@acme.example',
          emailProven: true,
          workosConnectionId: 'conn_identity',
          workosOrganizationId: 'org_identity',
        },
        authority: liveAuthority(),
      }) as never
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
      input({
        provider: 'workos',
        identity: {
          subject: 'subject-1',
          email: 'user@acme.example',
          emailProven: true,
          workosConnectionId: 'conn_identity',
          workosOrganizationId: 'org_identity',
        },
      }) as never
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

    const result = await provider.completeFlow(input({ prefetchedMethod: method }) as never);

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
        identity: {
          subject: 'subject-1',
          email: null,
          emailProven: false,
          workosConnectionId: 'conn_identity',
          workosOrganizationId: 'org_identity',
        },
        cliOrgSso: {
          sessionId: SESSION_ID,
          orgId: ORG_ID,
          activation: ACTIVATION,
          sessionTokenHash: bytes(4),
        },
      }) as never
    );

    expect(result).toEqual({ outcome: 'invalid_state' });
    expect(queries).toEqual(['browser_sessions']);
    expect(orgs).toHaveBeenCalledTimes(1);
  });
});
