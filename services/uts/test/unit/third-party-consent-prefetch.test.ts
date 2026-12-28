import {
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  type UtsOrgsListResponse,
  type UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore } from '../../src/db/client';
import { browserSessions } from '../../src/db/schema';
import { identityStoreThirdParty } from '../../src/third-party/store';
import type { OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';

/**
 * Consent pre-reads share one browser-session target between the organization authority and the
 * session's connection authority, start both Web reads together, and skip the session query
 * altogether when no SSO port exists.
 */

const ORG_ID = '11111111-1111-4111-8111-111111111111';

const statements = vi.hoisted(() => ({
  checkOrgConsentSso: vi.fn(),
  grantConsent: vi.fn(),
  withdrawConsent: vi.fn(),
}));

vi.mock('../../src/third-party/consent-store', () => statements);

type QueryKind = 'browser_sessions';
type SessionRow = { accountId: string | null; connection: string | null };

function fakeDb(queries: QueryKind[], rows: SessionRow[]) {
  return {
    select() {
      let kind: QueryKind = 'browser_sessions';
      const query = {
        from(table: unknown) {
          if (table !== browserSessions) throw new Error('unexpected table');
          kind = 'browser_sessions';
          return query;
        },
        where() {
          queries.push(kind);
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

function orgsList(): UtsOrgsListResponse {
  return {
    outcome: 'ok',
    organizations: [{ id: ORG_ID, name: 'Acme', role: 'member', ssoEnforcement: 'optional' }],
  };
}

function authority(connection: string): UtsSsoResolveResponse {
  return {
    outcome: 'ok',
    appOrganizationId: ORG_ID,
    orgName: 'Acme',
    workosOrganizationId: 'org_identity',
    workosConnectionIds: [connection],
    workosConnectionId: connection,
    verifiedDomains: ['acme.example'],
    enforcement: 'optional',
  };
}

const grantInput = (overrides: Record<string, unknown> = {}) => ({
  environment: 'development' as const,
  sessionTokenHash: bytes(1),
  clientId: 'client-1',
  orgId: ORG_ID,
  scopes: ['openid'],
  ...overrides,
});

beforeEach(() => {
  statements.checkOrgConsentSso.mockReset().mockResolvedValue('allowed');
  statements.grantConsent.mockReset().mockResolvedValue({
    outcome: 'granted',
    consentId: 'consent-1',
  });
  statements.withdrawConsent.mockReset();
});

describe('third-party consent pre-reads', () => {
  it('grantConsent reads the session once and starts both checks concurrently', async () => {
    const queries: QueryKind[] = [];
    const events: string[] = [];
    const orgsGate = deferred<UtsOrgsListResponse>();
    const connectionGate = deferred<UtsSsoResolveResponse>();
    const orgs = vi.fn<OrgsDirectory>(() => {
      events.push('orgs:start');
      return orgsGate.promise;
    });
    const sso = vi.fn<SsoAuthority>(request => {
      if (request.kind === 'connection') {
        events.push('connection:start');
        return connectionGate.promise;
      }
      return Promise.resolve({ outcome: 'not_found' as const });
    });
    const { store } = fakeStore(
      fakeDb(queries, [{ accountId: 'acc-1', connection: 'conn_session' }])
    );
    const thirdParty = identityStoreThirdParty(store, orgs, sso);

    const pending = thirdParty.grantConsent(grantInput());
    await flush();

    expect(queries).toEqual(['browser_sessions']);
    expect(events).toEqual(['orgs:start', 'connection:start']);

    orgsGate.resolve(orgsList());
    await flush();
    expect(statements.grantConsent).not.toHaveBeenCalled();

    connectionGate.resolve(authority('conn_session'));
    await expect(pending).resolves.toEqual({ outcome: 'granted', consentId: 'consent-1' });

    expect(statements.grantConsent).toHaveBeenCalledTimes(1);
    const [, , resolvedAuthority, sessionSso] = statements.grantConsent.mock.calls[0] ?? [];
    expect(resolvedAuthority).toMatchObject({ kind: 'member', organization: { id: ORG_ID } });
    expect(sessionSso).toMatchObject({ kind: 'ok', workosConnectionId: 'conn_session' });
  });

  it('checkOrgConsentSso reads the session once and starts both checks concurrently', async () => {
    const queries: QueryKind[] = [];
    const events: string[] = [];
    const orgsGate = deferred<UtsOrgsListResponse>();
    const connectionGate = deferred<UtsSsoResolveResponse>();
    const orgs = vi.fn<OrgsDirectory>(() => {
      events.push('orgs:start');
      return orgsGate.promise;
    });
    const sso = vi.fn<SsoAuthority>(request => {
      if (request.kind === 'connection') {
        events.push('connection:start');
        return connectionGate.promise;
      }
      return Promise.resolve({ outcome: 'not_found' as const });
    });
    const { store } = fakeStore(
      fakeDb(queries, [{ accountId: 'acc-1', connection: 'conn_session' }])
    );
    const thirdParty = identityStoreThirdParty(store, orgs, sso);

    const pending = thirdParty.checkOrgConsentSso!(bytes(1), ORG_ID);
    await flush();

    expect(queries).toEqual(['browser_sessions']);
    expect(events).toEqual(['orgs:start', 'connection:start']);

    orgsGate.resolve(orgsList());
    await flush();
    expect(statements.checkOrgConsentSso).not.toHaveBeenCalled();

    connectionGate.resolve(authority('conn_session'));
    await expect(pending).resolves.toBe('allowed');

    expect(statements.checkOrgConsentSso).toHaveBeenCalledTimes(1);
    const [, , , resolvedAuthority, sessionSso] = statements.checkOrgConsentSso.mock.calls[0] ?? [];
    expect(resolvedAuthority).toMatchObject({ kind: 'member', organization: { id: ORG_ID } });
    expect(sessionSso).toMatchObject({ kind: 'ok', workosConnectionId: 'conn_session' });
  });

  it('skips the session lookup and Web ports without an SSO port', async () => {
    for (const method of ['grantConsent', 'checkOrgConsentSso'] as const) {
      const queries: QueryKind[] = [];
      const orgs = vi.fn<OrgsDirectory>(async () => orgsList());
      const { store, txCalls } = fakeStore(
        fakeDb(queries, [{ accountId: 'acc-1', connection: 'conn_session' }])
      );
      const thirdParty = identityStoreThirdParty(store, orgs, null);

      const result =
        method === 'grantConsent'
          ? await thirdParty.grantConsent(grantInput())
          : await thirdParty.checkOrgConsentSso!(bytes(1), ORG_ID);

      expect(result).toEqual(
        method === 'grantConsent' ? { outcome: 'granted', consentId: 'consent-1' } : 'allowed'
      );
      expect(queries).toEqual([]);
      expect(orgs).not.toHaveBeenCalled();
      expect(txCalls()).toBe(method === 'grantConsent' ? 1 : 0);
      const call =
        method === 'grantConsent'
          ? statements.grantConsent.mock.calls.at(-1)
          : statements.checkOrgConsentSso.mock.calls.at(-1);
      expect(method === 'grantConsent' ? call?.[2] : call?.[3]).toBeNull();
      expect(method === 'grantConsent' ? call?.[3] : call?.[4]).toBeUndefined();
    }
  });

  it('reads the session once and passes null authorities when no live session exists', async () => {
    for (const method of ['grantConsent', 'checkOrgConsentSso'] as const) {
      const queries: QueryKind[] = [];
      const orgs = vi.fn<OrgsDirectory>(async () => orgsList());
      const sso = vi.fn<SsoAuthority>(async () => authority('conn_session'));
      const { store } = fakeStore(fakeDb(queries, []));
      const thirdParty = identityStoreThirdParty(store, orgs, sso);

      if (method === 'grantConsent') await thirdParty.grantConsent(grantInput());
      else await thirdParty.checkOrgConsentSso!(bytes(1), ORG_ID);

      expect(queries).toEqual(['browser_sessions']);
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).not.toHaveBeenCalled();
      const call =
        method === 'grantConsent'
          ? statements.grantConsent.mock.calls.at(-1)
          : statements.checkOrgConsentSso.mock.calls.at(-1);
      expect(method === 'grantConsent' ? call?.[2] : call?.[3]).toBeNull();
      expect(method === 'grantConsent' ? call?.[3] : call?.[4]).toBeNull();
    }
  });

  it('skips connection authority for a session without a connection', async () => {
    const queries: QueryKind[] = [];
    const orgs = vi.fn<OrgsDirectory>(async () => orgsList());
    const sso = vi.fn<SsoAuthority>(async () => authority('conn_session'));
    const { store } = fakeStore(fakeDb(queries, [{ accountId: 'acc-1', connection: null }]));
    const thirdParty = identityStoreThirdParty(store, orgs, sso);

    await thirdParty.grantConsent(grantInput());

    expect(queries).toEqual(['browser_sessions']);
    expect(orgs).toHaveBeenCalledTimes(1);
    expect(sso).not.toHaveBeenCalled();
    expect(statements.grantConsent.mock.calls[0]?.[3]).toBeNull();
  });

  it('skips organization authority for personal consent', async () => {
    const queries: QueryKind[] = [];
    const orgs = vi.fn<OrgsDirectory>(async () => orgsList());
    const sso = vi.fn<SsoAuthority>(async () => authority('conn_session'));
    const { store } = fakeStore(
      fakeDb(queries, [{ accountId: 'acc-1', connection: 'conn_session' }])
    );
    const thirdParty = identityStoreThirdParty(store, orgs, sso);

    await thirdParty.grantConsent(grantInput({ orgId: null }));

    expect(queries).toEqual(['browser_sessions']);
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).toHaveBeenCalledWith({ kind: 'connection', workosConnectionId: 'conn_session' });
    expect(statements.grantConsent.mock.calls[0]?.[2]).toBeNull();
    expect(statements.grantConsent.mock.calls[0]?.[3]).toMatchObject({ kind: 'ok' });
  });

  it('requests the live organization authority for proof-carrying scopes', async () => {
    const queries: QueryKind[] = [];
    const orgs = vi.fn<OrgsDirectory>(async () => orgsList());
    const sso = vi.fn<SsoAuthority>(async request => {
      if (request.kind === 'connection') return authority('conn_session');
      if (request.kind === 'organization') return authority('conn_org');
      return { outcome: 'not_found' as const };
    });
    const { store } = fakeStore(
      fakeDb(queries, [{ accountId: 'acc-1', connection: 'conn_session' }])
    );
    const thirdParty = identityStoreThirdParty(store, orgs, sso);

    await thirdParty.grantConsent(
      grantInput({ scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE] })
    );

    expect(queries).toEqual(['browser_sessions']);
    expect(sso).toHaveBeenCalledWith({ kind: 'organization', appOrganizationId: ORG_ID });
    const resolvedAuthority = statements.grantConsent.mock.calls[0]?.[2];
    expect(resolvedAuthority).toMatchObject({
      kind: 'member',
      sso: { kind: 'ok', workosConnectionId: 'conn_org' },
    });
  });
});
