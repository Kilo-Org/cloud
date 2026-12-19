import {
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  type UtsOrgsListResponse,
  type UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createIdentityStoreSession,
  IdentityStoreError,
  type WaitUntil,
} from '../../src/db/client';
import type { OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';
import { thirdPartyAccess } from '../../src/third-party/store';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';

const statements = vi.hoisted(() => ({
  checkOrgConsentSso: vi.fn(),
  grantConsent: vi.fn(),
  withdrawConsent: vi.fn(),
}));
vi.mock('../../src/third-party/consent-store', () => statements);

const authorityTarget = vi.hoisted(() => vi.fn());
vi.mock('../../src/sso-authority/prefetch', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/sso-authority/prefetch')>();
  return { ...actual, sessionAuthorityTarget: authorityTarget };
});

const harness = vi.hoisted(() => ({
  clients: [] as { id: number; ended: boolean }[],
  queries: [] as { clientId: number; text: string; command: string }[],
  nextId: 0,
}));

vi.mock('pg', async importOriginal => {
  const actual = await importOriginal<typeof import('pg')>();
  class FakeClient {
    readonly id = ++harness.nextId;
    on() {}
    async connect() {
      harness.clients.push({ id: this.id, ended: false });
    }
    async end() {
      const client = harness.clients.find(entry => entry.id === this.id);
      if (client !== undefined) client.ended = true;
    }
    async query(input: string | { text?: string }) {
      const text = typeof input === 'string' ? input : (input.text ?? '');
      const command = /^\s*BEGIN/i.test(text)
        ? 'BEGIN'
        : /^\s*COMMIT/i.test(text)
          ? 'COMMIT'
          : /^\s*ROLLBACK/i.test(text)
            ? 'ROLLBACK'
            : 'SELECT';
      harness.queries.push({ clientId: this.id, text, command });
      return { command, rowCount: 0, rows: [], fields: [] };
    }
  }
  return {
    ...actual,
    default: { ...actual.default, Client: FakeClient },
    Client: FakeClient,
  };
});

function fakeDb() {
  const query = {
    select() {
      return query;
    },
    from() {
      return query;
    },
    where() {
      return query;
    },
    innerJoin() {
      return query;
    },
    leftJoin() {
      return query;
    },
    orderBy() {
      return query;
    },
    limit() {
      return Promise.resolve([]);
    },
    as() {
      return query;
    },
    then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
      return Promise.resolve([]).then(onFulfilled, onRejected);
    },
  };
  return query;
}

vi.mock('drizzle-orm/node-postgres', async importOriginal => {
  const actual = await importOriginal<typeof import('drizzle-orm/node-postgres')>();
  return { ...actual, drizzle: () => fakeDb() };
});

function waitUntilCollector(): {
  context: WaitUntil;
  promises: Promise<unknown>[];
  drain: () => Promise<void>;
} {
  const promises: Promise<unknown>[] = [];
  return {
    context: { waitUntil: promise => void promises.push(promise) },
    promises,
    drain: async () => {
      while (promises.length > 0) await Promise.all(promises.splice(0));
    },
  };
}

function activeClients(): number {
  return harness.clients.filter(client => !client.ended).length;
}

function orgsList(): UtsOrgsListResponse {
  return {
    outcome: 'ok',
    organizations: [{ id: ORG_ID, name: 'Acme', role: 'member', ssoEnforcement: 'optional' }],
  };
}

function ssoAuthority(connection: string): UtsSsoResolveResponse {
  return {
    outcome: 'ok',
    appOrganizationId: ORG_ID,
    orgName: 'Acme',
    workosOrganizationId: 'org_acme',
    workosConnectionIds: [connection],
    workosConnectionId: connection,
    verifiedDomains: ['acme.example'],
    enforcement: 'optional',
  };
}

function grantInput(orgId: string | null = null) {
  return {
    environment: 'development' as const,
    sessionTokenHash: new Uint8Array(32).fill(1),
    clientId: 'client-1',
    orgId,
    scopes: ['openid'],
  };
}

beforeEach(() => {
  harness.clients = [];
  harness.queries = [];
  harness.nextId = 0;
  authorityTarget.mockReset();
  statements.checkOrgConsentSso.mockReset().mockResolvedValue('allowed');
  statements.grantConsent.mockReset().mockResolvedValue({
    outcome: 'granted',
    consentId: 'consent-1',
  });
  statements.withdrawConsent.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('thirdPartyAccess identity-store connection reuse', () => {
  it('opens no pg client when a call returns before executing a statement', async () => {
    const { context, drain } = waitUntilCollector();
    const access = thirdPartyAccess('unused', context, null, null);

    await expect(
      access(store => store.consentOrganizations(ACCOUNT_ID, 'client-1'))
    ).rejects.toBeInstanceOf(IdentityStoreError);
    await expect(
      access(store =>
        store.findConsent({
          accountId: ACCOUNT_ID,
          clientId: 'client-1',
          orgId: null,
          scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
        })
      )
    ).resolves.toBeNull();

    await drain();
    expect(harness.clients).toEqual([]);
    expect(harness.queries).toEqual([]);
  });

  it('opens no connection before the organizations HTTP read and releases before it', async () => {
    const { context, drain } = waitUntilCollector();
    const activeDuringHttp: number[] = [];
    const orgs = vi.fn<OrgsDirectory>(async () => {
      activeDuringHttp.push(activeClients());
      return orgsList();
    });
    const access = thirdPartyAccess('unused', context, orgs, null);

    const organizations = await access(store => store.consentOrganizations(ACCOUNT_ID, 'client-1'));

    expect(organizations).toEqual([{ id: ORG_ID, name: 'Acme', lastConsented: false }]);
    expect(activeDuringHttp).toEqual([0]);
    await drain();
    expect(harness.clients.map(client => client.id)).toEqual([1]);
    expect(harness.clients.every(client => client.ended)).toBe(true);
  });

  it('releases the connection before resolving the live SSO authority and reuses it when no HTTP runs', async () => {
    const { context, drain } = waitUntilCollector();
    authorityTarget.mockResolvedValue({ accountId: ACCOUNT_ID, connection: 'conn-1' });
    const activeDuringHttp: number[] = [];
    const sso = vi.fn<SsoAuthority>(async () => {
      activeDuringHttp.push(activeClients());
      return ssoAuthority('conn-1');
    });
    const access = thirdPartyAccess('unused', context, null, sso);

    await expect(access(store => store.grantConsent(grantInput()))).resolves.toEqual({
      outcome: 'granted',
      consentId: 'consent-1',
    });

    expect(activeDuringHttp).toEqual([0]);
    await drain();
    expect(harness.clients.map(client => client.id)).toEqual([1, 2]);
    expect(harness.clients.every(client => client.ended)).toBe(true);
    expect(harness.queries.map(query => ({ id: query.clientId, command: query.command }))).toEqual([
      { id: 2, command: 'BEGIN' },
      { id: 2, command: 'COMMIT' },
    ]);

    harness.clients = [];
    harness.queries = [];
    harness.nextId = 0;
    authorityTarget.mockResolvedValue({ accountId: ACCOUNT_ID, connection: null });
    const noHttpSso = vi.fn<SsoAuthority>();
    const reuseAccess = thirdPartyAccess('unused', context, null, noHttpSso);

    await expect(reuseAccess(store => store.grantConsent(grantInput()))).resolves.toEqual({
      outcome: 'granted',
      consentId: 'consent-1',
    });

    expect(noHttpSso).not.toHaveBeenCalled();
    await drain();
    expect(harness.clients.map(client => client.id)).toEqual([1]);
    expect(harness.queries.map(query => ({ id: query.clientId, command: query.command }))).toEqual([
      { id: 1, command: 'BEGIN' },
      { id: 1, command: 'COMMIT' },
    ]);
    expect(harness.clients.every(client => client.ended)).toBe(true);
  });

  it('shares one held connection in a request session scope and releases it before HTTP', async () => {
    const { context, drain } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const activeDuringHttp: number[] = [];
    const orgs = vi.fn<OrgsDirectory>(async () => {
      activeDuringHttp.push(activeClients());
      return orgsList();
    });
    const access = thirdPartyAccess('unused', context, orgs, null, session);

    await session.scope(async () => {
      await expect(access(store => store.readClient('client-1'))).resolves.toBeNull();
      expect(harness.clients).toEqual([{ id: 1, ended: false }]);

      await expect(
        access(store => store.consentOrganizations(ACCOUNT_ID, 'client-1'))
      ).resolves.toHaveLength(1);
      expect(activeDuringHttp).toEqual([0]);
      expect(harness.clients).toEqual([
        { id: 1, ended: true },
        { id: 2, ended: false },
      ]);
    });

    await drain();
    expect(harness.clients.map(client => client.id)).toEqual([1, 2]);
    expect(harness.clients.every(client => client.ended)).toBe(true);
  });
});
