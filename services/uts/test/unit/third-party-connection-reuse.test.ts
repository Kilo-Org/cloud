import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createIdentityStoreSession,
  type IdentityStore,
  type WaitUntil,
} from '../../src/db/client';
import { clientMetadataFetchBudget } from '../../src/third-party/metadata';
import { thirdPartyClients } from '../../src/third-party/clients';
import { consentStep, handleAppsPage } from '../../src/third-party/consent';
import {
  identityStoreThirdParty,
  thirdPartyAccess,
  type ThirdPartyAccess,
  type ThirdPartyStore,
} from '../../src/third-party/store';
import { authorizationFormBinding } from '../../src/signin/requests';
import type { OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const CLIENT_ID = 'https://client.example.com/oauth/client.json';

let clients: { id: number; ended: boolean }[] = [];
let queries: { clientId: number; text: string }[] = [];
let nextClientId = 0;
let rowsFor: (text: string) => unknown[] = () => [];

function queryText(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  return (arg as { text?: string }).text ?? '';
}

function waitUntilCollector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

async function drain(promises: Promise<unknown>[]): Promise<void> {
  while (promises.length > 0) {
    const batch = promises.splice(0);
    await Promise.all(batch);
  }
}

function anyConnectionHeld(): boolean {
  return clients.some(client => !client.ended);
}

function orgsList() {
  return {
    outcome: 'ok' as const,
    organizations: [
      { id: ORG_ID, name: 'Acme', role: 'member' as const, ssoEnforcement: 'optional' as const },
    ],
  };
}

function connectionTrackingAccess(methods: Partial<ThirdPartyStore>) {
  let held = false;
  const events: string[] = [];
  const store = methods as ThirdPartyStore;
  const access = Object.assign(
    async (work: (store: ThirdPartyStore) => Promise<unknown>) => {
      events.push('query');
      held = true;
      return await work(store);
    },
    {
      release: () => {
        events.push('release');
        held = false;
      },
    }
  ) as unknown as ThirdPartyAccess;
  return { access, events, isHeld: () => held };
}

beforeEach(() => {
  clients = [];
  queries = [];
  nextClientId = 0;
  rowsFor = () => [];
  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
    const id = ++nextClientId;
    (this as unknown as { connectionId: number }).connectionId = id;
    clients.push({ id, ended: false });
  });
  vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
    const id = (this as unknown as { connectionId?: number }).connectionId;
    const client = clients.find(entry => entry.id === id);
    if (client !== undefined) client.ended = true;
  });
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    arg: unknown
  ) {
    const clientId = (this as unknown as { connectionId?: number }).connectionId ?? 0;
    const text = queryText(arg);
    queries.push({ clientId, text });
    const rows = rowsFor(text);
    return Promise.resolve({ command: 'SELECT', rowCount: rows.length, rows, fields: [] });
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('third-party identity-store connection reuse', () => {
  it('opens no connection when a call executes no database statement', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const thirdParty = thirdPartyAccess('unused', context, null, null, session);

    const result = await session.scope(async () => {
      const early = await thirdParty(() => Promise.resolve('ok'));
      const invalid = await thirdParty(store =>
        store.findConsent({
          accountId: 'acc-1',
          clientId: 'client-1',
          orgId: null,
          scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
        })
      );
      return { early, invalid };
    });

    expect(result).toEqual({ early: 'ok', invalid: null });
    expect(clients).toEqual([]);
    expect(queries).toEqual([]);
    await drain(promises);
  });

  it('reuses one connection across sequential statements in a scope', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const thirdParty = thirdPartyAccess('unused', context, null, null, session);

    await session.scope(async () => {
      await thirdParty(store => store.readClient('client-a'));
      await thirdParty(store => store.readClient('client-b'));
      await thirdParty(async store => {
        await store.readClient('client-c');
        await store.readClient('client-d');
      });
    });
    await drain(promises);

    expect(clients.map(client => client.id)).toEqual([1]);
    expect(queries.map(query => query.clientId)).toEqual([1, 1, 1, 1]);
    expect(clients[0]?.ended).toBe(true);
  });

  it('releases the held connection before reading the organizations directory', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const heldAtDirectory: boolean[] = [];
    const orgs = vi.fn<OrgsDirectory>(async () => {
      // Let any query that was started concurrently open its connection first.
      await new Promise(resolve => setTimeout(resolve, 0));
      heldAtDirectory.push(anyConnectionHeld());
      return orgsList();
    });
    rowsFor = text => (text.includes('WITH gate') ? [{ has_passkey: false }] : []);

    await session.scope(async () => {
      const thirdParty = thirdPartyAccess('unused', context, orgs, null, session);
      await thirdParty(store => store.readClient('client-a'));
      const view = await thirdParty(store =>
        store.readConsentView({
          accountId: 'acc-1',
          clientId: 'client-1',
          browserSessionId: 'session-1',
          rpId: 'app.kilo.ai',
          scopes: ['openid'],
          organizations: true,
          freshGateStepUp: false,
          passkey: false,
          exactConsentedOrganizations: false,
        })
      );
      expect(view.organizations).toHaveLength(1);

      const organizations = await thirdParty(store =>
        store.consentOrganizations('acc-1', 'client-1')
      );
      expect(organizations).toHaveLength(1);
    });
    await drain(promises);

    expect(heldAtDirectory).toEqual([false, false]);
    expect(orgs).toHaveBeenCalledTimes(2);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('releases the held connection before fetching client metadata over HTTP', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const thirdParty = thirdPartyAccess('unused', context, null, null, session);
    let heldAtFetch = false;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const resolve = thirdPartyClients({
      store: thirdParty,
      fetcher: async () => {
        heldAtFetch = anyConnectionHeld();
        return new Response(null, { status: 500 });
      },
      now: Date.now,
      failures: new Map(),
      budget: clientMetadataFetchBudget(),
      fetchRetryAfter: () => null,
      publish: async () => 'published',
    });

    const resolution = await session.scope(() => resolve(CLIENT_ID, null));
    await drain(promises);

    expect(heldAtFetch).toBe(false);
    expect(resolution.kind).toBe('unavailable');
    expect(clients).toHaveLength(1);
    expect(clients[0]?.ended).toBe(true);
    warn.mockRestore();
  });

  it('releases the held connection before publishing revoked feed entries', async () => {
    const { access, events, isHeld } = connectionTrackingAccess({
      readClient: async () => ({
        status: 'active',
        record: {
          clientId: CLIENT_ID,
          name: 'Example',
          redirectUris: ['https://client.example.com/callback'],
          authorizationCode: true,
          deviceGrant: false,
        },
        etag: '"v1"',
        fetchedAt: '2026-01-01 00:00:00+00',
        fresh: false,
      }),
      revokeClientFamilies: async () => [],
    });
    const heldAtFetch: boolean[] = [];
    const heldAtPublish: boolean[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const resolve = thirdPartyClients({
      store: access,
      fetcher: async () => {
        events.push('fetch');
        heldAtFetch.push(isHeld());
        return Response.json({
          client_id: 'https://other.example.com/oauth/client.json',
          client_name: 'Other',
          redirect_uris: ['https://other.example.com/callback'],
        });
      },
      now: Date.now,
      failures: new Map(),
      budget: clientMetadataFetchBudget(),
      fetchRetryAfter: () => null,
      publish: async () => {
        events.push('publish');
        heldAtPublish.push(isHeld());
        return 'published';
      },
    });

    const resolution = await resolve(CLIENT_ID, null);

    expect(resolution.kind).toBe('refused');
    expect(heldAtFetch).toEqual([false]);
    expect(heldAtPublish).toEqual([false]);
    expect(events).toEqual(['query', 'release', 'fetch', 'query', 'release', 'publish']);
    warn.mockRestore();
  });
});

describe('consent paths release the held connection before external HTTP calls', () => {
  const cookie = 'C'.repeat(43);
  const origin = 'https://issuer.example';

  it('releases before publishing feed entries when withdrawing on the apps page', async () => {
    const { access, events, isHeld } = connectionTrackingAccess({
      withdrawConsent: async () => ({
        outcome: 'withdrawn',
        remainingForClient: 0,
        endedFamilies: 1,
        feedEntries: [],
      }),
      listConsents: async () => ({
        accountId: 'account-a',
        primaryEmail: 'person@example.test',
        consents: [],
        nextCursor: null,
      }),
    });
    const heldAtPublish: boolean[] = [];
    const request = new Request(`${origin}/signin/apps`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: origin,
        Cookie: `__Host-uts_session=${cookie}`,
      },
      body: new URLSearchParams({
        consent_id: '7d0a4c2e-5b6f-4e1a-9c3d-2f8e1b7a6c50',
        expected_account: 'account-a',
      }).toString(),
    });

    const response = await handleAppsPage(request, {
      config: { environment: 'development', relyingParty: { rpId: 'app.kilo.ai' } } as never,
      thirdParty: access,
      scopes: ((scope: string) => utsScopeEntry(scope)) as never,
      methods: {} as never,
      publish: async () => {
        events.push('publish');
        heldAtPublish.push(isHeld());
        return 'published';
      },
    });

    expect(response.status).toBe(200);
    expect(heldAtPublish).toEqual([false]);
    expect(events.indexOf('release')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('release')).toBeLessThan(events.indexOf('publish'));
  });

  it('releases before creating a Service Account from the consent screen', async () => {
    const { access, events, isHeld } = connectionTrackingAccess({
      checkOrgConsentSso: async () => 'allowed',
    });
    const sessionId = '0b8e6f2a-3c4d-4e5f-8a9b-1c2d3e4f5a6b';
    const authorizeUrl = `${origin}/authorize?client_id=${encodeURIComponent(CLIENT_ID)}&response_type=code`;
    const session = {
      sessionId,
      accountId: 'account-a',
      primaryEmail: 'person@example.test',
      authTime: new Date(),
      amr: ['passkey' as const],
    };
    const confirmation = await authorizationFormBinding(sessionId, new Request(authorizeUrl));
    const request = new Request(authorizeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: origin,
        Cookie: `__Host-uts_session=${cookie}`,
      },
      body: new URLSearchParams({
        confirmation,
        decision: 'allow',
        organization: ORG_ID,
        consent: KILO_GATEWAY_INFERENCE_SCOPE,
        service_account_id: '__create__',
        new_service_account_name: 'Build Bot',
      }).toString(),
    });
    const heldAtCreate: boolean[] = [];
    const pending = {
      client: {
        kind: 'third_party',
        clientId: CLIENT_ID,
        name: 'Example',
        redirectKind: 'https',
      },
      redirectUri: 'https://client.example.com/callback',
      scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
      audiences: ['kilo-gateway'],
      orgHint: null,
    };

    const result = await consentStep(
      {
        config: { environment: 'development', relyingParty: { rpId: 'app.kilo.ai' } } as never,
        thirdParty: access,
        scopes: ((scope: string) => utsScopeEntry(scope)) as never,
        orgs: async () => ({
          outcome: 'ok' as const,
          organizations: [
            {
              id: ORG_ID,
              name: 'Acme',
              role: 'admin' as const,
              ssoEnforcement: 'optional' as const,
            },
          ],
        }),
        createServiceAccount: async () => {
          events.push('create');
          heldAtCreate.push(isHeld());
          return { outcome: 'forbidden' };
        },
      },
      {} as never
    )(request, pending as never, session);

    expect(result).toEqual({ status: 'denied' });
    expect(heldAtCreate).toEqual([false]);
    expect(events.indexOf('release')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('release')).toBeLessThan(events.indexOf('create'));
  });
});

describe('third-party store releases before authority HTTP calls', () => {
  function prefetchStore(connection: string | null): {
    store: IdentityStore;
    events: string[];
  } {
    const events: string[] = [];
    const db = {
      select() {
        const query = {
          from() {
            return query;
          },
          where() {
            return Promise.resolve([{ accountId: 'acc-1', connection }]);
          },
        };
        return query;
      },
    };
    const store = {
      drizzle: async (work: (db: unknown) => Promise<unknown>) => {
        events.push('query');
        return await work(db);
      },
      transaction: async () => {
        events.push('transaction');
        throw new Error('stop-after-prefetch');
      },
    } as unknown as IdentityStore;
    return { store, events };
  }

  it('releases before the organization and connection authority reads', async () => {
    const { store, events } = prefetchStore('conn_session');
    const orgs = vi.fn<OrgsDirectory>(async () => {
      events.push('orgs');
      return orgsList();
    });
    const sso = vi.fn<SsoAuthority>(async request => {
      events.push(`sso:${request.kind}`);
      return {
        outcome: 'ok',
        appOrganizationId: ORG_ID,
        orgName: 'Acme',
        workosOrganizationId: 'org_acme',
        workosConnectionIds: ['conn_session'],
        workosConnectionId: 'conn_session',
        verifiedDomains: ['acme.example'],
        enforcement: 'optional',
      };
    });
    const thirdParty = identityStoreThirdParty(store, orgs, sso, () => events.push('release'));

    await expect(
      thirdParty.grantConsent({
        environment: 'development',
        sessionTokenHash: new Uint8Array(32).fill(1),
        clientId: 'client-1',
        orgId: ORG_ID,
        scopes: ['openid'],
      })
    ).rejects.toThrow('stop-after-prefetch');

    const releaseAt = events.indexOf('release');
    expect(releaseAt).toBeGreaterThanOrEqual(0);
    expect(releaseAt).toBeLessThan(events.indexOf('orgs'));
    expect(releaseAt).toBeLessThan(events.indexOf('sso:connection'));
    expect(events.indexOf('query')).toBeLessThan(releaseAt);
  });

  it('releases before resolving a stored session connection authority', async () => {
    const { store, events } = prefetchStore('conn_session');
    const sso = vi.fn<SsoAuthority>(async request => {
      events.push(`sso:${request.kind}`);
      return {
        outcome: 'ok',
        appOrganizationId: ORG_ID,
        orgName: 'Acme',
        workosOrganizationId: 'org_acme',
        workosConnectionIds: ['conn_session'],
        workosConnectionId: 'conn_session',
        verifiedDomains: ['acme.example'],
        enforcement: 'optional',
      };
    });
    const thirdParty = identityStoreThirdParty(store, null, sso, () => events.push('release'));

    await expect(
      thirdParty.withdrawConsent({
        environment: 'development',
        sessionTokenHash: new Uint8Array(32).fill(1),
        consentId: 'consent-1',
      })
    ).rejects.toThrow('stop-after-prefetch');

    const releaseAt = events.indexOf('release');
    expect(releaseAt).toBeGreaterThan(events.indexOf('query'));
    expect(releaseAt).toBeLessThan(events.indexOf('sso:connection'));
  });

  it('releases before resolving the connection authority of a consent listing', async () => {
    const events: string[] = [];
    const db = {
      select() {
        const query = {
          from() {
            return query;
          },
          innerJoin() {
            return query;
          },
          leftJoin() {
            return query;
          },
          where() {
            return query;
          },
          orderBy() {
            return query;
          },
          as() {
            return query;
          },
          limit() {
            return Promise.resolve([
              {
                accountId: 'acc-1',
                primaryEmail: 'user@acme.example',
                ssoConnectionId: 'conn_session',
                ssoOrganizationId: 'org_acme',
                consent: {
                  consentId: '33333333-3333-4333-8333-333333333333',
                  clientId: 'client-1',
                  clientName: 'Client',
                  scopes: ['openid'],
                  orgId: null,
                  grantedAt: '2026-01-01T00:00:00.000000Z',
                },
              },
            ]);
          },
        };
        return query;
      },
    };
    const store = {
      drizzle: async (work: (db: unknown) => Promise<unknown>) => {
        events.push('query');
        return await work(db);
      },
      transaction: async () => {
        throw new Error('listConsents must not open a transaction');
      },
    } as unknown as IdentityStore;
    const sso = vi.fn<SsoAuthority>(async () => {
      events.push('sso:connection');
      return {
        outcome: 'ok',
        appOrganizationId: ORG_ID,
        orgName: 'Acme',
        workosOrganizationId: 'org_acme',
        workosConnectionIds: ['conn_session'],
        workosConnectionId: 'conn_session',
        verifiedDomains: ['acme.example'],
        enforcement: 'optional',
      };
    });
    const thirdParty = identityStoreThirdParty(store, null, sso, () => events.push('release'));

    const listing = await thirdParty.listConsents(new Uint8Array(32).fill(1), null);

    expect(listing?.consents).toHaveLength(1);
    expect(events).toEqual(['query', 'release', 'sso:connection']);
  });

  it('releases before reading a selected organization authority', async () => {
    const events: string[] = [];
    const store = {
      drizzle: async () => {
        throw new Error('findConsent should read authority before any query here');
      },
      transaction: async () => {
        events.push('transaction');
        throw new Error('stop-after-authority');
      },
    } as unknown as IdentityStore;
    const orgs = vi.fn<OrgsDirectory>(async () => {
      events.push('orgs');
      return orgsList();
    });
    const sso = vi.fn<SsoAuthority>(async request => {
      events.push(`sso:${request.kind}`);
      return {
        outcome: 'ok',
        appOrganizationId: ORG_ID,
        orgName: 'Acme',
        workosOrganizationId: 'org_acme',
        workosConnectionIds: ['conn_org'],
        workosConnectionId: 'conn_org',
        verifiedDomains: ['acme.example'],
        enforcement: 'required',
      };
    });
    const thirdParty = identityStoreThirdParty(store, orgs, sso, () => events.push('release'));

    await expect(
      thirdParty.findConsent({
        accountId: 'acc-1',
        clientId: 'client-1',
        orgId: ORG_ID,
        scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
        selectedOrganizationBrowser: { sessionId: 'session-1', authTime: new Date() },
      })
    ).rejects.toThrow('stop-after-authority');

    const releaseAt = events.indexOf('release');
    expect(releaseAt).toBeGreaterThanOrEqual(0);
    expect(releaseAt).toBeLessThan(events.indexOf('orgs'));
    expect(releaseAt).toBeLessThan(events.indexOf('sso:organization'));
    expect(events.indexOf('release')).toBeLessThan(events.indexOf('transaction'));
  });
});
