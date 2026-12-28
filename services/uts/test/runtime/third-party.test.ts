import { createHash } from 'node:crypto';
import {
  DeviceAuthorizationResponseSchema,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_ENDPOINT_PATHS,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MCP_CATALOG_CONSENT_TEXT,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  TokenResponseSchema,
  UTS_DYNAMIC_THIRD_PARTY_CLIENT_ID_PREFIX,
  UTS_GRANT_TYPES,
  UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS,
  UTS_RESOURCE_PREFIX,
  isDynamicThirdPartyClientId,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { handleAuthorize, type PendingAuthorization } from '../../src/oauth/authorize';
import { paramsOf } from '../../src/oauth/params';
import type { FeedEntry } from '../../src/revocation/entries';
import { handleDeviceAuthorization } from '../../src/signin/device/authorization';
import { plainReturnPath, readDeviceRenewal } from '../../src/signin/device/continuation';
import { deviceCodeGrant } from '../../src/signin/device/grant';
import { handleDeviceDecision, handleDevicePage } from '../../src/signin/device/verification';
import { PERSONAL_ORG_VALUE, appsPage, confirmAppPage } from '../../src/signin/pages';
import { readSignInConfig } from '../../src/signin/providers/config';
import type { StartFlowInput } from '../../src/signin/providers/store';
import { authorizationFormBinding } from '../../src/signin/requests';
import type { BrowserSession } from '../../src/signin/store';
import type { ScopeRegistry } from '../../src/scopes/policy';
import {
  type ClientResolution,
  FAILED_FETCH_PAUSE_MS,
  type ThirdPartyClientsDeps,
  publicClientRefusalDescription,
  publicUnknownClientDescription,
  thirdPartyClients,
} from '../../src/third-party/clients';
import { consentStep, handleAppsPage } from '../../src/third-party/consent';
import {
  DCR_MAX_REDIRECT_URIS,
  DCR_MAX_REDIRECT_URI_LENGTH,
  clientRegistrationBudget,
  handleClientRegistration,
} from '../../src/third-party/register';
import {
  type ClientMetadataFetchBudget,
  type MetadataFetcher,
  CLIENT_ID_MISMATCH_REASON,
  CLIENT_METADATA_NOT_CACHEABLE_REASON,
  clientMetadataFetchBudget,
} from '../../src/third-party/metadata';
import type { CachedClient, ThirdPartyAccess, ThirdPartyStore } from '../../src/third-party/store';
import { getSignerStub } from '../../src/dos/stubs';
import { signerForGrant } from '../../src/keys/signer-choice';
import { fixtureRpcAuth } from './support';
import { signerAccess } from '../../src/token/mint';
import { signInInput } from '../secrets-support';
import {
  fakeGrants,
  oauthDeps,
  recordingPublisher,
  storeFailure,
  testScopes,
} from './oauth-support';
import {
  ORIGIN,
  deviceDeps,
  fakeSignIn,
  pageForm,
  pageJson,
  ssoStartMethods,
} from './signin-support';
import { config, env, noSignInMethods } from './test-env';

/**
 * Third-party clients (design 5.9): the metadata resolver with a fake store and fetcher, the
 * consent screen inside the sign-in hand-off, and the apps page that withdraws a consent.
 */

const CLIENT_ID = 'https://client.example.com/oauth/client.json';
const [REGISTERED_ID] = UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS;
const REGISTERED_REDIRECT = 'http://127.0.0.1:49152/callback';
const REDIRECT = 'https://client.example.com/callback';
const COOKIE = 'C'.repeat(43);
const CONSENT_ID = '7d0a4c2e-5b6f-4e1a-9c3d-2f8e1b7a6c50';
const session: BrowserSession = {
  sessionId: '0b8e6f2a-3c4d-4e5f-8a9b-1c2d3e4f5a6b',
  accountId: 'third-party/runtime-user',
  primaryEmail: 'person@example.test',
  authTime: new Date(Date.now() - 60_000),
  amr: ['passkey'],
};

type Call = { method: keyof ThirdPartyStore; input: unknown };

/** One store method that answers with `run` and records each call; a missing one fails. */
function recorded<Input extends unknown[], Output>(
  method: keyof ThirdPartyStore,
  calls: Call[],
  run: ((...input: Input) => Promise<Output>) | undefined
): (...input: Input) => Promise<Output> {
  return async (...input) => {
    calls.push({ method, input: input.length === 1 ? input[0] : input });
    if (run === undefined) throw new Error(`unexpected ${method} call`);
    return await run(...input);
  };
}

/** A third-party store that answers with `implementation` and records every call. */
function fakeStore(implementation: Partial<ThirdPartyStore> = {}) {
  const calls: Call[] = [];
  const store: ThirdPartyStore = {
    readClient: recorded('readClient', calls, implementation.readClient),
    saveClient: recorded('saveClient', calls, implementation.saveClient),
    extendClient: recorded('extendClient', calls, implementation.extendClient),
    consentOrganizations: recorded(
      'consentOrganizations',
      calls,
      implementation.consentOrganizations ?? (async () => [])
    ),
    findConsent: recorded('findConsent', calls, implementation.findConsent),
    exactConsentedOrganizations: recorded(
      'exactConsentedOrganizations',
      calls,
      implementation.exactConsentedOrganizations ?? (async () => new Set<string | null>())
    ),
    hasFreshGateStepUp: recorded('hasFreshGateStepUp', calls, implementation.hasFreshGateStepUp),
    // A stale page reads whether a step-up can run at all; default to a passkey existing, as
    // the pre-existing stale tests assume, and let the no-passkey test override it.
    hasPasskey: recorded('hasPasskey', calls, implementation.hasPasskey ?? (async () => true)),
    readConsentView: async input => {
      const reusableConsentId =
        input.reusableConsent === undefined
          ? undefined
          : await store.findConsent({
              accountId: input.accountId,
              clientId: input.clientId,
              orgId: input.reusableConsent.orgId,
              scopes: input.scopes,
              ...(input.resources !== undefined && { resources: input.resources }),
            });
      if (reusableConsentId) {
        return {
          organizations: [],
          hasFreshGateStepUp: false,
          hasPasskey: undefined,
          exactConsentedOrganizations: undefined,
          reusableConsentId,
        };
      }
      const organizations = input.organizations
        ? await store.consentOrganizations(input.accountId, input.clientId)
        : [];
      const hasFreshGateStepUp = input.freshGateStepUp
        ? await store.hasFreshGateStepUp(input.accountId, input.browserSessionId)
        : false;
      if (hasFreshGateStepUp) {
        return {
          organizations,
          hasFreshGateStepUp,
          hasPasskey: undefined,
          exactConsentedOrganizations: undefined,
        };
      }
      const hasPasskey = input.passkey
        ? await store.hasPasskey(input.accountId, input.rpId)
        : undefined;
      const exactConsentedOrganizations = input.exactConsentedOrganizations
        ? await store.exactConsentedOrganizations(
            input.accountId,
            input.clientId,
            input.scopes,
            input.resources
          )
        : undefined;
      return {
        organizations,
        hasFreshGateStepUp,
        hasPasskey,
        exactConsentedOrganizations,
        ...(reusableConsentId !== undefined && { reusableConsentId: null }),
      };
    },
    grantConsent: recorded('grantConsent', calls, implementation.grantConsent),
    listConsents: recorded('listConsents', calls, implementation.listConsents),
    withdrawConsent: recorded('withdrawConsent', calls, implementation.withdrawConsent),
    revokeClientFamilies: recorded(
      'revokeClientFamilies',
      calls,
      implementation.revokeClientFamilies
    ),
  };
  const access: ThirdPartyAccess = work => work(store);
  return { access, calls, store };
}

const activeClient = (fresh: boolean): Extract<CachedClient, { status: 'active' }> => ({
  status: 'active',
  record: {
    clientId: CLIENT_ID,
    name: 'Example',
    redirectUris: [REDIRECT],
    authorizationCode: true,
    deviceGrant: false,
  },
  etag: '"v1"',
  cacheSeconds: 3600,
  fetchedAt: '2026-01-01 00:00:00+00',
  fresh,
});

function registeredClient(fresh = true): Extract<CachedClient, { status: 'active' }> {
  return {
    ...activeClient(fresh),
    record: {
      clientId: REGISTERED_ID,
      name: 'oh-my-pi',
      redirectUris: [REGISTERED_REDIRECT],
      authorizationCode: true,
      deviceGrant: true,
    },
  };
}

const metadataDocument = {
  client_id: CLIENT_ID,
  client_name: 'Example',
  redirect_uris: [REDIRECT],
};

/** The connecting address of every resolver request here. */
const ADDRESS = '198.51.100.20';

function resolverDeps(
  store: ThirdPartyAccess,
  fetcher: MetadataFetcher,
  now = () => 1_000_000,
  fetchRetryAfter: ThirdPartyClientsDeps['fetchRetryAfter'] = () => null,
  budget: ClientMetadataFetchBudget = clientMetadataFetchBudget(),
  publish: ThirdPartyClientsDeps['publish'] = recordingPublisher().publish
): ThirdPartyClientsDeps {
  return {
    store,
    fetcher,
    now,
    failures: new Map(),
    fetchRetryAfter,
    budget,
    publish,
  };
}

describe('the third-party client resolver', () => {
  const unusedFetch: MetadataFetcher = async () => {
    throw new Error('unexpected fetch');
  };

  it('serves a fresh cached client without a fetch, and refuses a blocked one', async () => {
    const fresh = fakeStore({ readClient: async () => activeClient(true) });
    expect(
      await thirdPartyClients(resolverDeps(fresh.access, unusedFetch))(CLIENT_ID, ADDRESS)
    ).toEqual({
      kind: 'client',
      client: {
        clientId: CLIENT_ID,
        name: 'Example',
        redirectUris: [REDIRECT],
        authorizationCode: true,
        deviceGrant: false,
      },
    });
    const blocked = fakeStore({ readClient: async () => ({ status: 'blocked' }) });
    expect(
      await thirdPartyClients(resolverDeps(blocked.access, unusedFetch))(CLIENT_ID, ADDRESS)
    ).toEqual({
      kind: 'refused',
      reason: 'blocked',
    });
  });

  it('logs the client host and a hashed reference, never the metadata path', async () => {
    const secretClientId = 'https://client.example.com/secret-path/metadata.json';
    const clientRef = `sha256:${createHash('sha256').update(secretClientId).digest('base64url')}`;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const refusedStore = fakeStore({ readClient: async () => null });
      const refused = await thirdPartyClients(
        resolverDeps(refusedStore.access, async () => new Response('', { status: 404 }))
      )(secretClientId, ADDRESS);
      expect(refused).toEqual({ kind: 'refused', reason: 'status 404' });
      const unavailableStore = fakeStore({ readClient: async () => null });
      const unavailable = await thirdPartyClients(
        resolverDeps(unavailableStore.access, async () => new Response('', { status: 503 }))
      )(secretClientId, ADDRESS);
      expect(unavailable.kind).toBe('unavailable');
      const lines = warn.mock.calls.map(call => String(call[0]));
      const records = lines.map(line => JSON.parse(line) as Record<string, unknown>);
      expect(records).toContainEqual({
        event: 'uts.client_metadata.refused',
        clientHost: 'client.example.com',
        clientRef,
        reason: 'status 404',
      });
      expect(records).toContainEqual({
        event: 'uts.client_metadata.unavailable',
        clientHost: 'client.example.com',
        clientRef,
        reason: 'status 503',
      });
      for (const line of lines) {
        expect(line).not.toContain('secret-path');
        expect(line).not.toContain(secretClientId);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps pre-registered clients store-only even when the row is unavailable', async () => {
    let cached: CachedClient | null = registeredClient();
    const store = fakeStore({ readClient: async () => cached });
    const fetcher = vi.fn(unusedFetch);
    const allowance = vi.fn(() => null);
    const deps = resolverDeps(store.access, fetcher, undefined, allowance);
    const peek = vi.spyOn(deps.budget, 'peek');
    const take = vi.spyOn(deps.budget, 'take');
    const getFailure = vi.spyOn(deps.failures, 'get');
    const rememberFailure = vi.spyOn(deps.failures, 'set');
    const forgetFailure = vi.spyOn(deps.failures, 'delete');
    const resolve = thirdPartyClients(deps);

    expect(await resolve(REGISTERED_ID, ADDRESS)).toEqual({
      kind: 'client',
      client: registeredClient().record,
    });
    for (const row of [null, registeredClient(false), { status: 'blocked' }] as const) {
      cached = row;
      expect((await resolve(REGISTERED_ID, ADDRESS)).kind).toBe('refused');
    }
    expect(store.calls).toEqual(
      Array.from({ length: 4 }, () => ({ method: 'readClient', input: REGISTERED_ID }))
    );
    expect(allowance).not.toHaveBeenCalled();
    expect(peek).not.toHaveBeenCalled();
    expect(take).not.toHaveBeenCalled();
    expect(getFailure).not.toHaveBeenCalled();
    expect(rememberFailure).not.toHaveBeenCalled();
    expect(forgetFailure).not.toHaveBeenCalled();

    expect(await resolve('https://uts.kiloapps.io/oauth/clients/other', ADDRESS)).toEqual({
      kind: 'refused',
      reason: 'client id names a Kilo host',
    });
    expect(store.calls).toHaveLength(4);
    expect(fetcher).not.toHaveBeenCalled();

    const unavailable = fakeStore({
      readClient: async () => {
        throw storeFailure('retryable');
      },
    });
    expect(
      await thirdPartyClients(resolverDeps(unavailable.access, unusedFetch))(REGISTERED_ID, ADDRESS)
    ).toEqual({ kind: 'unavailable', retryAfterSeconds: FAILED_FETCH_PAUSE_MS / 1000 });
  });

  it('refuses a client id the URL guard refuses, with no statement and no fetch', async () => {
    const store = fakeStore();
    const resolve = thirdPartyClients(resolverDeps(store.access, unusedFetch));
    expect(await resolve('https://127.0.0.1/client.json', ADDRESS)).toEqual({
      kind: 'refused',
      reason: 'client id names an IP address',
    });
    expect(store.calls).toEqual([]);
  });

  it('fetches and stores an unknown client, and revalidates a stale one with its ETag', async () => {
    const saved: unknown[] = [];
    const store = fakeStore({
      readClient: async () => null,
      saveClient: async input => {
        saved.push(input);
        return activeClient(true);
      },
    });
    const fetched = await thirdPartyClients(
      resolverDeps(store.access, async () =>
        Response.json(metadataDocument, { headers: { 'Cache-Control': 'max-age=600' } })
      )
    )(CLIENT_ID, ADDRESS);
    expect(fetched.kind).toBe('client');
    expect(saved).toEqual([
      expect.objectContaining({
        clientId: CLIENT_ID,
        cacheSeconds: 600,
        etag: null,
        expectedFetchedAt: null,
      }),
    ]);

    const revalidated: unknown[] = [];
    const stale = fakeStore({
      readClient: async () => activeClient(false),
      extendClient: async (...input) => {
        revalidated.push(input);
        return activeClient(true);
      },
    });
    const fetcher: MetadataFetcher = async (_url, init) => {
      revalidated.push(new Headers(init.headers).get('If-None-Match') ?? 'none');
      return new Response(null, { status: 304 });
    };
    expect(
      (await thirdPartyClients(resolverDeps(stale.access, fetcher))(CLIENT_ID, ADDRESS)).kind
    ).toBe('client');
    expect(revalidated).toEqual(['"v1"', [CLIENT_ID, 3600, '"v1"', false]]);
  });

  it('clears the cached ETag when a 304 private directive names etag', async () => {
    const extended: unknown[] = [];
    const stale = fakeStore({
      readClient: async () => activeClient(false),
      extendClient: async (...input) => {
        extended.push(input);
        return activeClient(true);
      },
    });
    const result = await thirdPartyClients(
      resolverDeps(
        stale.access,
        async () =>
          new Response(null, {
            status: 304,
            headers: { 'Cache-Control': 'private="etag", max-age=900' },
          })
      )
    )(CLIENT_ID, ADDRESS);
    expect(result.kind).toBe('client');
    expect(extended).toEqual([[CLIENT_ID, 900, '"v1"', true]]);
  });

  it('refuses no-store and private metadata documents without saving or extending a client', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const cacheControl of [
        'no-store',
        'public, max-age=600, private',
        'private, max-age=7200',
      ]) {
        const store = fakeStore({ readClient: async () => null });
        const result = await thirdPartyClients(
          resolverDeps(store.access, async () =>
            Response.json(metadataDocument, { headers: { 'Cache-Control': cacheControl } })
          )
        )(CLIENT_ID, ADDRESS);
        expect(result).toEqual({
          kind: 'refused',
          reason: CLIENT_METADATA_NOT_CACHEABLE_REASON,
        });
        expect(
          store.calls.filter(call => call.method === 'saveClient' || call.method === 'extendClient')
        ).toEqual([]);
      }

      const stale = fakeStore({ readClient: async () => activeClient(false) });
      const revalidated = await thirdPartyClients(
        resolverDeps(
          stale.access,
          async () => new Response(null, { status: 304, headers: { 'Cache-Control': 'no-store' } })
        )
      )(CLIENT_ID, ADDRESS);
      expect(revalidated).toEqual({
        kind: 'refused',
        reason: CLIENT_METADATA_NOT_CACHEABLE_REASON,
      });
      expect(
        stale.calls.filter(call => call.method === 'saveClient' || call.method === 'extendClient')
      ).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('serves the row a 304 extension answered, never the stale reading', async () => {
    const extended: unknown[] = [];
    const stale = fakeStore({
      readClient: async () => activeClient(false),
      extendClient: async (...input) => {
        extended.push(input);
        // The client was blocked while the revalidation was in flight.
        return { status: 'blocked' };
      },
    });
    const resolve = thirdPartyClients(
      resolverDeps(stale.access, async () => new Response(null, { status: 304 }))
    );
    expect(await resolve(CLIENT_ID, ADDRESS)).toEqual({ kind: 'refused', reason: 'blocked' });
    expect(extended).toEqual([[CLIENT_ID, 3600, '"v1"', false]]);
  });

  it('keeps a blocked client blocked when a refetch finds its row blocked', async () => {
    const store = fakeStore({
      readClient: async () => null,
      saveClient: async () => ({ status: 'blocked' }),
    });
    expect(
      await thirdPartyClients(
        resolverDeps(store.access, async () => Response.json(metadataDocument))
      )(CLIENT_ID, ADDRESS)
    ).toEqual({ kind: 'refused', reason: 'blocked' });
  });

  it('after a failed fetch, backs off further on each consecutive failure', async () => {
    let now = 1_000_000;
    let fetches = 0;
    const store = fakeStore({ readClient: async () => null });
    const resolve = thirdPartyClients(
      resolverDeps(
        store.access,
        async () => {
          fetches += 1;
          return new Response('', { status: 503 });
        },
        () => now
      )
    );
    expect(await resolve(CLIENT_ID, ADDRESS)).toEqual({
      kind: 'unavailable',
      retryAfterSeconds: FAILED_FETCH_PAUSE_MS / 1000,
    });
    now += FAILED_FETCH_PAUSE_MS - 1;
    // The cached outage answers with the cooldown that remains, here its last second.
    expect(await resolve(CLIENT_ID, ADDRESS)).toEqual({
      kind: 'unavailable',
      retryAfterSeconds: 1,
    });
    expect(fetches).toBe(1);
    // The first pause ended: one more fetch, and the next pause is twice as long.
    now += 1;
    await resolve(CLIENT_ID, ADDRESS);
    expect(fetches).toBe(2);
    now += 2 * FAILED_FETCH_PAUSE_MS - 1;
    await resolve(CLIENT_ID, ADDRESS);
    expect(fetches).toBe(2);
    now += 1;
    await resolve(CLIENT_ID, ADDRESS);
    expect(fetches).toBe(3);
    now += 4 * FAILED_FETCH_PAUSE_MS - 1;
    await resolve(CLIENT_ID, ADDRESS);
    expect(fetches).toBe(3);
  });

  it('records one consecutive failure for concurrent fetches from the same retry window', async () => {
    let now = 1_000_000;
    let failing = true;
    let fetches = 0;
    const store = fakeStore({
      readClient: async () => null,
      saveClient: async () => activeClient(true),
    });
    const deps = resolverDeps(
      store.access,
      async () => {
        fetches += 1;
        return failing
          ? new Response('', { status: 503 })
          : Response.json(metadataDocument, { headers: { 'Cache-Control': 'max-age=600' } });
      },
      () => now
    );
    const resolve = thirdPartyClients(deps);
    const results = await Promise.all(Array.from({ length: 7 }, () => resolve(CLIENT_ID, ADDRESS)));
    expect(results.every(result => result.kind === 'unavailable')).toBe(true);
    // Seven overlapping failures are one failure window, not seven compounding pauses.
    expect(deps.failures.get(CLIENT_ID)?.consecutive).toBe(1);
    expect(deps.failures.get(CLIENT_ID)?.until).toBe(now + FAILED_FETCH_PAUSE_MS);
    failing = false;
    now += FAILED_FETCH_PAUSE_MS;
    expect((await resolve(CLIENT_ID, ADDRESS)).kind).toBe('client');
    expect(deps.failures.get(CLIENT_ID)).toBeUndefined();
    expect(fetches).toBe(8);
  });

  it('keeps each concurrent caller’s own outcome while sharing the retry cooldown', async () => {
    const now = 1_000_000;
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    let calls = 0;
    const store = fakeStore({
      readClient: async () => null,
      saveClient: async () => activeClient(true),
    });
    const deps = resolverDeps(
      store.access,
      async () => {
        calls += 1;
        return calls === 1 ? first.promise : second.promise;
      },
      () => now
    );
    const resolve = thirdPartyClients(deps);
    const p1 = resolve(CLIENT_ID, ADDRESS);
    const p2 = resolve(CLIENT_ID, ADDRESS);
    first.resolve(new Response('', { status: 404 }));
    expect(await p1).toMatchObject({ kind: 'refused' });
    second.resolve(new Response('', { status: 503 }));
    expect(await p2).toEqual({
      kind: 'unavailable',
      retryAfterSeconds: Math.ceil(FAILED_FETCH_PAUSE_MS / 1000),
    });
    expect(deps.failures.get(CLIENT_ID)?.consecutive).toBe(1);
  });

  it("stops every fetch once the isolate's outbound budget is spent, whatever the address", async () => {
    let fetches = 0;
    const store = fakeStore({
      readClient: async () => null,
      saveClient: async () => activeClient(true),
    });
    const resolve = thirdPartyClients(
      resolverDeps(
        store.access,
        async () => {
          fetches += 1;
          return Response.json(metadataDocument);
        },
        undefined,
        undefined,
        clientMetadataFetchBudget(1)
      )
    );
    expect((await resolve(CLIENT_ID, ADDRESS)).kind).toBe('client');
    // A different client id from a different address is a different network and a different
    // host; only the isolate's budget stands between it and an outbound fetch.
    const other = await resolve('https://other.example.com/oauth/client.json', '198.51.100.99');
    expect(other).toEqual({ kind: 'rate_limited', retryAfterSeconds: 60 });
    expect(fetches).toBe(1);
  });

  it('reserves revalidation capacity but never serves expired metadata when capped', async () => {
    const newIds = ['one', 'two', 'three'].map(host => `https://${host}.example.com/client.json`);
    const newClient = 'https://four.example.com/client.json';
    const recentlyStale = activeClient(false);
    const store = fakeStore({
      readClient: async id => {
        if (id === CLIENT_ID || id.includes('standby.')) return recentlyStale;
        if (id.includes('blocked.')) return { status: 'blocked' };
        return null;
      },
      extendClient: async () => activeClient(true),
    });
    const fetched: string[] = [];
    const resolve = thirdPartyClients(
      resolverDeps(
        store.access,
        async url => {
          fetched.push(url);
          return new Response(null, { status: url === CLIENT_ID ? 304 : 404 });
        },
        undefined,
        undefined,
        clientMetadataFetchBudget(4)
      )
    );
    for (const id of newIds) {
      expect((await resolve(id, ADDRESS)).kind).toBe('refused');
    }
    expect((await resolve(newClient, ADDRESS)).kind).toBe('rate_limited');
    expect((await resolve(CLIENT_ID, ADDRESS)).kind).toBe('client');
    expect(await resolve('https://standby.example.com/client.json', ADDRESS)).toEqual({
      kind: 'rate_limited',
      retryAfterSeconds: 60,
    });
    expect(await resolve('https://blocked.example.com/client.json', ADDRESS)).toEqual({
      kind: 'refused',
      reason: 'blocked',
    });
    expect(fetched).toEqual([...newIds, CLIENT_ID]);
  });

  it('a spent shared budget refuses before counting against the requesting network', async () => {
    const asked: (string | null)[] = [];
    const store = fakeStore({
      readClient: async () => null,
      saveClient: async () => activeClient(true),
    });
    const resolve = thirdPartyClients(
      resolverDeps(
        store.access,
        async () => Response.json(metadataDocument),
        undefined,
        address => {
          asked.push(address);
          return null;
        },
        clientMetadataFetchBudget(1)
      )
    );
    expect((await resolve(CLIENT_ID, ADDRESS)).kind).toBe('client');
    expect(asked).toEqual([ADDRESS]);
    // The budget is spent now: this network never gets counted for a fetch that cannot start.
    const other = await resolve('https://other.example.com/oauth/client.json', '198.51.100.99');
    expect(other).toEqual({ kind: 'rate_limited', retryAfterSeconds: 60 });
    expect(asked).toEqual([ADDRESS]);
  });

  it('does not fetch when the budget refuses its final reservation', async () => {
    const now = () => 1_000_000;
    const budget = clientMetadataFetchBudget(1);
    const store = fakeStore({ readClient: async () => null });
    const resolve = thirdPartyClients(
      resolverDeps(
        store.access,
        unusedFetch,
        now,
        () => {
          budget.take(now(), false);
          return null;
        },
        budget
      )
    );
    expect(await resolve(CLIENT_ID, ADDRESS)).toEqual({
      kind: 'rate_limited',
      retryAfterSeconds: 60,
    });
  });

  it('starts one fetch per concurrent request, sharing no promise across requests', async () => {
    let fetches = 0;
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const store = fakeStore({
      readClient: async () => null,
      saveClient: async () => activeClient(true),
    });
    const resolve = thirdPartyClients(
      resolverDeps(store.access, async () => {
        fetches += 1;
        await gate;
        return Response.json(metadataDocument);
      })
    );
    const results = Promise.all([resolve(CLIENT_ID, ADDRESS), resolve(CLIENT_ID, ADDRESS)]);
    await Promise.resolve();
    release();
    const outcomes: ClientResolution[] = await results;
    expect(outcomes.map(outcome => outcome.kind)).toEqual(['client', 'client']);
    // The resolver holds no request's promise: each request fetches for itself.
    expect(fetches).toBe(2);
  });

  it('answers unavailable when the store fails', async () => {
    const store = fakeStore({
      readClient: async () => {
        throw storeFailure('retryable');
      },
    });
    expect(
      await thirdPartyClients(resolverDeps(store.access, unusedFetch))(CLIENT_ID, ADDRESS)
    ).toEqual({
      kind: 'unavailable',
      retryAfterSeconds: FAILED_FETCH_PAUSE_MS / 1000,
    });
  });

  it("counts each fetch against the requesting network's allowance, and fetches nothing past it", async () => {
    const asked: (string | null)[] = [];
    const limited = (retryAfter: number | null) => (address: string | null) => {
      asked.push(address);
      return retryAfter;
    };
    const missing = fakeStore({ readClient: async () => null });
    expect(
      await thirdPartyClients(resolverDeps(missing.access, unusedFetch, undefined, limited(42)))(
        CLIENT_ID,
        ADDRESS
      )
    ).toEqual({ kind: 'rate_limited', retryAfterSeconds: 42 });
    expect(missing.calls.map(call => call.method)).toEqual(['readClient']);
    expect(asked).toEqual([ADDRESS]);

    // A cached client is served without counting.
    const fresh = fakeStore({ readClient: async () => activeClient(true) });
    expect(
      (
        await thirdPartyClients(resolverDeps(fresh.access, unusedFetch, undefined, limited(42)))(
          CLIENT_ID,
          ADDRESS
        )
      ).kind
    ).toBe('client');
    expect(asked).toEqual([ADDRESS]);
  });

  describe('a stored client whose document names another client id (CIMD section 6.1)', () => {
    const mismatched = () =>
      Response.json({ ...metadataDocument, client_id: 'https://other.example.com/client.json' });
    const revokedEntry = (): FeedEntry => ({
      kind: 'third_party_family',
      id: crypto.randomUUID(),
      revokedBefore: null,
      revokedAt: Date.now(),
      expiresAt: Date.now() + 1_200_000,
    });

    it('revokes the live families of a stale active client and publishes their entries', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const entries = [revokedEntry(), revokedEntry()];
        const order: string[] = [];
        const store = fakeStore({
          readClient: async () => activeClient(false),
          revokeClientFamilies: async () => {
            order.push('revoke');
            return entries;
          },
        });
        const publisher = recordingPublisher();
        const deps = resolverDeps(
          store.access,
          async () => mismatched(),
          undefined,
          undefined,
          undefined,
          async batch => {
            order.push('publish');
            return await publisher.publish(batch);
          }
        );
        expect(await thirdPartyClients(deps)(CLIENT_ID, ADDRESS)).toEqual({
          kind: 'refused',
          reason: CLIENT_ID_MISMATCH_REASON,
        });
        expect(store.calls).toEqual([
          { method: 'readClient', input: CLIENT_ID },
          { method: 'revokeClientFamilies', input: CLIENT_ID },
        ]);
        expect(publisher.batches).toEqual([entries]);
        // The entries reach the feed before the refusal is remembered and answered.
        expect(order).toEqual(['revoke', 'publish']);
        expect(deps.failures.get(CLIENT_ID)).toMatchObject({
          consecutive: 1,
          outcome: { kind: 'refused', reason: CLIENT_ID_MISMATCH_REASON },
        });
        expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
          {
            event: 'uts.client_metadata.refused',
            clientHost: new URL(CLIENT_ID).hostname,
            clientRef: `sha256:${createHash('sha256').update(CLIENT_ID).digest('base64url')}`,
            reason: CLIENT_ID_MISMATCH_REASON,
          },
          { event: 'uts.client_metadata.mismatch_revoked', entries: 2 },
        ]);
      } finally {
        warn.mockRestore();
      }
    });

    it('answers unavailable without remembering the refusal when the revocation fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const store = fakeStore({
          readClient: async () => activeClient(false),
          revokeClientFamilies: async () => {
            throw storeFailure('retryable');
          },
        });
        const publisher = recordingPublisher();
        const deps = resolverDeps(
          store.access,
          async () => mismatched(),
          undefined,
          undefined,
          undefined,
          publisher.publish
        );
        expect(await thirdPartyClients(deps)(CLIENT_ID, ADDRESS)).toEqual({
          kind: 'unavailable',
          retryAfterSeconds: FAILED_FETCH_PAUSE_MS / 1000,
        });
        expect(publisher.batches).toEqual([]);
        // No refusal is remembered, so the next request fetches and revokes again.
        expect(deps.failures.has(CLIENT_ID)).toBe(false);
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    });

    it('never revokes on a first fetch, which has no stored client and no grants', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const store = fakeStore({ readClient: async () => null });
        const publisher = recordingPublisher();
        const result = await thirdPartyClients(
          resolverDeps(
            store.access,
            async () => mismatched(),
            undefined,
            undefined,
            undefined,
            publisher.publish
          )
        )(CLIENT_ID, ADDRESS);
        expect(result).toEqual({ kind: 'refused', reason: CLIENT_ID_MISMATCH_REASON });
        expect(store.calls.map(call => call.method)).toEqual(['readClient']);
        expect(publisher.batches).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    });

    it.each([
      ['a 404', 'refused', async () => new Response('', { status: 404 })],
      ['a 500', 'unavailable', async () => new Response('', { status: 500 })],
      ['a 429', 'unavailable', async () => new Response('', { status: 429 })],
      [
        'a timeout',
        'unavailable',
        async (): Promise<Response> => {
          throw new DOMException('The operation timed out.', 'TimeoutError');
        },
      ],
      [
        'a document that fails the schema',
        'refused',
        async () => Response.json({ client_id: CLIENT_ID, redirect_uris: 'not a list' }),
      ],
    ] as const)(
      'never revokes a stale active client for %s',
      async (_name, kind, fetcher: MetadataFetcher) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
          const store = fakeStore({ readClient: async () => activeClient(false) });
          const publisher = recordingPublisher();
          const result = await thirdPartyClients(
            resolverDeps(store.access, fetcher, undefined, undefined, undefined, publisher.publish)
          )(CLIENT_ID, ADDRESS);
          expect(result.kind).toBe(kind);
          expect(store.calls.map(call => call.method)).toEqual(['readClient']);
          expect(publisher.batches).toEqual([]);
        } finally {
          warn.mockRestore();
        }
      }
    );
  });
});

it('issues a pre-registered device code without an org and refuses MCP scope', async () => {
  const signIn = fakeSignIn({
    createDeviceCode: async () => ({
      outcome: 'created',
      expiresAt: new Date(Date.now() + 600_000),
      interval: 5,
    }),
  });
  const store = fakeStore({ readClient: async () => registeredClient() });
  const deps = {
    ...deviceDeps(signIn.deps),
    thirdParty: {
      clients: thirdPartyClients(resolverDeps(store.access, unexpectedMetadataFetch)),
      store: store.access,
    },
  };
  const start = (scope: string) =>
    handleDeviceAuthorization(
      pageForm('/device_authorization', { client_id: REGISTERED_ID, scope }),
      deps
    );
  const issued = await start(KILO_GATEWAY_INFERENCE_SCOPE);
  expect(issued.status).toBe(200);
  DeviceAuthorizationResponseSchema.parse(await issued.json());
  const refused = await start(KILO_MCP_CATALOG_READ_SCOPE);
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error: 'invalid_scope' });
  expect(signIn.calls).toEqual([
    {
      method: 'createDeviceCode',
      input: [
        expect.objectContaining({
          clientId: REGISTERED_ID,
          orgId: null,
          scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
        }),
      ],
    },
  ]);
});

async function unexpectedMetadataFetch(): Promise<never> {
  throw new Error('unexpected metadata fetch');
}

it('allows device authorization only for declared clients and discloses the application', async () => {
  const deviceClient = {
    ...metadataDocument,
    client_name: 'Terminal <app>',
    grant_types: [UTS_GRANT_TYPES.deviceCode],
    redirect_uris: [],
  };
  const grantId = crypto.randomUUID();
  const deviceCodeId = crypto.randomUUID();
  const organizations: { id: string; name: string; lastConsented: boolean }[] = [];
  const signIn = fakeSignIn({
    createDeviceCode: async () => ({
      outcome: 'created',
      expiresAt: new Date(Date.now() + 600_000),
      interval: 5,
    }),
    readDeviceCode: async () => ({
      outcome: 'pending_third_party',
      accountId: session.accountId,
      deviceCodeId,
      accountEmail: 'device-user@example.test',
      clientId: CLIENT_ID,
      scopes: [KILO_MCP_CATALOG_READ_SCOPE],
      createdAt: new Date(),
      expiresAt: new Date(),
      userAgent: null,
      country: null,
      city: null,
      recent: true,
      sso: false,
      hasPasskey: true,
      hasFreshStepUp: false,
      sessionId: '9f0a1f5e-6f5e-4f5e-8f5e-000000000001',
    }),
    decideDeviceCode: async ({ deviceCodeId: submittedDeviceCodeId, thirdParty }) =>
      submittedDeviceCodeId === deviceCodeId &&
      (thirdParty?.orgId === null || organizations.some(org => org.id === thirdParty?.orgId))
        ? 'approved'
        : 'org_denied',
    exchangeDeviceCode: async () => ({
      outcome: 'issued',
      grantId,
      subjectId: session.accountId,
      orgId: null,
      orgRole: null,
      ssoOrganizationId: null,
      authTime: session.authTime,
      amr: ['passkey', 'device_grant'],
      tokenIds: [crypto.randomUUID()],
      scopes: [KILO_MCP_CATALOG_READ_SCOPE],
      refreshExpiresAt: new Date(Date.now() + 86_400_000),
    }),
  });
  const store = fakeStore({
    readClient: async () => null,
    saveClient: async ({ metadata }) => ({
      ...activeClient(true),
      record: {
        ...activeClient(true).record,
        name: metadata.client_name,
        deviceGrant: metadata.grant_types?.includes(UTS_GRANT_TYPES.deviceCode) ?? false,
      },
    }),
    consentOrganizations: async () => organizations,
  });
  const base = deviceDeps(signIn.deps);
  const fixture = (metadata: typeof deviceClient | typeof metadataDocument) => ({
    ...base,
    thirdParty: {
      clients: thirdPartyClients(resolverDeps(store.access, async () => Response.json(metadata))),
      store: store.access,
    },
  });
  const start = () =>
    pageForm('/device_authorization', { client_id: CLIENT_ID, scope: KILO_MCP_CATALOG_READ_SCOPE });
  expect(
    await (await handleDeviceAuthorization(start(), fixture(metadataDocument))).json()
  ).toMatchObject({ error: 'unauthorized_client' });
  const deps = fixture(deviceClient);
  const withOrganization = await handleDeviceAuthorization(
    pageForm('/device_authorization', {
      client_id: CLIENT_ID,
      scope: KILO_MCP_CATALOG_READ_SCOPE,
      org: crypto.randomUUID(),
    }),
    deps
  );
  expect(withOrganization.status).toBe(400);
  expect(await withOrganization.json()).toMatchObject({ error: 'invalid_request' });
  const issued = DeviceAuthorizationResponseSchema.parse(
    await (await handleDeviceAuthorization(start(), deps)).json()
  );
  const lookup = () =>
    handleDevicePage(
      pageForm('/device', { user_code: issued.user_code }, { cookie: COOKIE }),
      deps
    );
  const page = await lookup();
  const html = await page.text();
  expect(page.status).toBe(200);
  expect(html).toContain('Terminal &lt;app&gt;');
  expect(html).toContain(CLIENT_ID);
  expect(html).toContain('Only approve if you started this sign-in yourself on another device');
  expect(html).toContain(KILO_MCP_CATALOG_CONSENT_TEXT.replace("'", '&#39;'));
  expect(html).not.toContain('id="consent-organization"');
  const decision = (
    rendered: string,
    fields: {
      source?: 'typed' | 'link';
      organization?: string;
      deviceCodeId?: string;
      binding?: string;
    } = {}
  ) =>
    pageJson(
      '/device/decision',
      {
        user_code: issued.user_code,
        source: fields.source ?? 'typed',
        approval_session: /data-approval-session="([^"]+)"/.exec(rendered)?.[1],
        approve: true,
        third_party: {
          device_code_id:
            fields.deviceCodeId ?? /data-device-code-id="([^"]+)"/.exec(rendered)?.[1],
          page_binding: /data-page-binding="([^"]+)"/.exec(rendered)?.[1],
          binding: fields.binding ?? /data-personal-binding="([^"]+)"/.exec(rendered)?.[1],
          organization: fields.organization ?? null,
          consent: [KILO_MCP_CATALOG_READ_SCOPE],
        },
      },
      { cookie: COOKIE }
    );
  expect((await handleDeviceDecision(decision(html, { source: 'link' }), deps)).status).toBe(404);
  expect(
    (await handleDeviceDecision(decision(html, { deviceCodeId: crypto.randomUUID() }), deps)).status
  ).toBe(404);
  const added = crypto.randomUUID();
  organizations.push({ id: added, name: 'Acme <Org> & Co', lastConsented: true });
  expect((await handleDeviceDecision(decision(html, { organization: added }), deps)).status).toBe(
    404
  );
  const updatedHtml = await (await lookup()).text();
  const optionBinding = new RegExp(
    '<option value="' + added + '" selected data-approval-binding="([^"]+)"'
  ).exec(updatedHtml)?.[1];
  expect(
    (
      await handleDeviceDecision(
        decision(updatedHtml, { organization: added, binding: optionBinding }),
        deps
      )
    ).status
  ).toBe(200);
  organizations.pop();
  expect(
    (
      await handleDeviceDecision(
        decision(updatedHtml, { organization: added, binding: optionBinding }),
        deps
      )
    ).status
  ).toBe(403);
  const fields = { client_id: CLIENT_ID, device_code: issued.device_code };
  // The code is consumed before signing, so a retryable mint failure must not invite a retry that
  // the reuse path would revoke the new family for: it answers a terminal invalid_grant instead.
  const failingPoll = deviceCodeGrant(
    {
      config,
      sign: async () => ({ status: 'unavailable' }),
      scopes: testScopes,
      publish: recordingPublisher().publish,
      refusals: {
        write: async () => undefined,
        background: () => undefined,
        windows: new Map(),
        now: Date.now,
      },
    },
    signIn.deps.signIn,
    deps.thirdParty.clients
  );
  const failed = await failingPoll(
    pageForm('/token', fields),
    paramsOf(new URLSearchParams(fields))
  );
  expect(failed.status).toBe(400);
  expect(failed.headers.get('Retry-After')).toBeNull();
  expect(await failed.json()).toMatchObject({ error: 'invalid_grant' });
  const signer = signerForGrant(grantId);
  expect(
    await getSignerStub(env, config, signer).publicKeys(
      fixtureRpcAuth('signer', 'publicKeys', signer)
    )
  ).toMatchObject({ status: 'ok' });
  const poll = deviceCodeGrant(
    {
      config,
      sign: signerAccess(env, config),
      scopes: testScopes,
      publish: recordingPublisher().publish,
      refusals: {
        write: async () => undefined,
        background: () => undefined,
        windows: new Map(),
        now: Date.now,
      },
    },
    signIn.deps.signIn,
    deps.thirdParty.clients
  );
  const redeemed = await poll(pageForm('/token', fields), paramsOf(new URLSearchParams(fields)));
  expect(redeemed.status).toBe(200);
  const body = TokenResponseSchema.parse(await redeemed.json());
  expect(body.token_type).toBe('Bearer');
  expect(body.refresh_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
});

it('reads no SSO authority for a device page with no organization to approve', async () => {
  const deviceClient = {
    ...metadataDocument,
    client_name: 'Terminal',
    grant_types: [UTS_GRANT_TYPES.deviceCode],
    redirect_uris: [],
  };
  const signIn = fakeSignIn({
    readDeviceCode: async () => ({
      outcome: 'pending_third_party',
      accountId: session.accountId,
      deviceCodeId: crypto.randomUUID(),
      accountEmail: 'device-user@example.test',
      clientId: CLIENT_ID,
      scopes: [KILO_MCP_CATALOG_READ_SCOPE],
      createdAt: new Date(),
      expiresAt: new Date(),
      userAgent: null,
      country: null,
      city: null,
      recent: false,
      sso: true,
      hasPasskey: false,
      hasFreshStepUp: false,
      sessionId: crypto.randomUUID(),
    }),
  });
  let asked = 0;
  const store = fakeStore({
    readClient: async () => null,
    saveClient: async ({ metadata }) => ({
      ...activeClient(true),
      record: {
        ...activeClient(true).record,
        name: metadata.client_name,
        deviceGrant: metadata.grant_types?.includes(UTS_GRANT_TYPES.deviceCode) ?? false,
      },
    }),
    consentOrganizations: async () => [],
  });
  // The registry makes the scope need an organization, so the page offers neither a personal
  // approval nor an organization: it cannot approve, and reads no SSO authority.
  const orgOnly: ScopeRegistry = scope => {
    const entry = testScopes(scope);
    return entry === null ? null : { ...entry, requiresOrgClaim: true };
  };
  const deps = {
    ...deviceDeps(signIn.deps),
    scopes: orgOnly,
    methods: {
      ...signIn.deps.methods,
      settings: readSignInConfig(
        signInInput({
          SIGNIN_WORKOS_CLIENT_ID: 'client_workos',
          SIGNIN_WORKOS_API_KEY: 'sk_test',
        }),
        config
      ),
      ssoStartAvailable: async () => {
        asked += 1;
        return true;
      },
    },
    thirdParty: {
      clients: thirdPartyClients(
        resolverDeps(store.access, async () => Response.json(deviceClient))
      ),
      store: store.access,
    },
  };
  const html = await (
    await handleDevicePage(
      pageForm('/device', { user_code: 'BCDF-GHJK' }, { cookie: COOKIE }),
      deps
    )
  ).text();
  expect(html).toContain('id="device-no-organization"');
  expect(html).not.toContain('id="device-approve"');
  expect(asked).toBe(0);
});

it('starts the domain SSO for a stale third-party device sign-in with no passkey', async () => {
  const deviceClient = {
    ...metadataDocument,
    client_name: 'Terminal',
    grant_types: [UTS_GRANT_TYPES.deviceCode],
    redirect_uris: [],
  };
  const deviceSessionId = crypto.randomUUID();
  const signIn = fakeSignIn({
    readDeviceCode: async () => ({
      outcome: 'pending_third_party',
      accountId: session.accountId,
      deviceCodeId: crypto.randomUUID(),
      accountEmail: 'device-user@example.test',
      clientId: CLIENT_ID,
      scopes: [KILO_MCP_CATALOG_READ_SCOPE],
      createdAt: new Date(),
      expiresAt: new Date(),
      userAgent: null,
      country: null,
      city: null,
      recent: false,
      sso: true,
      hasPasskey: false,
      hasFreshStepUp: false,
      sessionId: deviceSessionId,
    }),
  });
  const store = fakeStore({
    readClient: async () => null,
    saveClient: async ({ metadata }) => ({
      ...activeClient(true),
      record: {
        ...activeClient(true).record,
        name: metadata.client_name,
        deviceGrant: metadata.grant_types?.includes(UTS_GRANT_TYPES.deviceCode) ?? false,
      },
    }),
    consentOrganizations: async () => [],
  });
  const starts: StartFlowInput[] = [];
  const deps = {
    ...deviceDeps(signIn.deps),
    methods: ssoStartMethods(
      async () => true,
      async input => {
        starts.push(input);
        return { outcome: 'started', workosConnectionId: 'conn_1' };
      }
    ),
    thirdParty: {
      clients: thirdPartyClients(
        resolverDeps(store.access, async () => Response.json(deviceClient))
      ),
      store: store.access,
    },
  };
  const html = await (
    await handleDevicePage(
      pageForm('/device', { user_code: 'BCDF-GHJK' }, { cookie: COOKIE }),
      deps
    )
  ).text();
  expect(html).toContain('data-page="continue"');
  expect(html).not.toContain('device-no-passkey-notice');
  expect(html).not.toContain('id="device-no-organization"');
  const start = starts[0];
  expect(start).toMatchObject({ provider: 'workos', ssoDomain: 'example.test' });
  const returnTo = start?.returnTo ?? '';
  expect(readDeviceRenewal(returnTo)).toMatchObject({
    kind: 'bound',
    binding: { accountId: session.accountId, sessionId: deviceSessionId },
  });
  expect(plainReturnPath(returnTo)).toBe('/device');
});

const authorizeUrl = `${config.endpoints.issuer}/authorize?client_id=${encodeURIComponent(CLIENT_ID)}`;
const pending: PendingAuthorization = {
  client: {
    kind: 'third_party',
    clientId: CLIENT_ID,
    name: 'Example <app>',
    redirectKind: 'https',
  },
  redirectUri: REDIRECT,
  scopes: [KILO_MCP_CATALOG_READ_SCOPE],
  audiences: ['kilo-mcp'],
  orgHint: null,
};

function consentPost(fields: Record<string, string | string[]>, origin = ORIGIN): Request {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    for (const item of Array.isArray(value) ? value : [value]) body.append(name, item);
  }
  return new Request(authorizeUrl, {
    method: 'POST',
    body: body.toString(),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: origin,
      Cookie: `__Host-uts_session=${COOKIE}`,
    },
  });
}

/** The binding a page rendered for `browser` carries back on its POST. */
function confirmationFor(browser: BrowserSession, url = authorizeUrl): Promise<string> {
  return authorizationFormBinding(browser.sessionId, new Request(url));
}

/** The hidden confirmation field a rendered consent or confirm page carries. */
function confirmationOf(html: string): string {
  const value = /name="confirmation" value="([^"]+)"/.exec(html)?.[1];
  if (value === undefined) throw new Error('the page carries no confirmation field');
  return value;
}

describe('pre-registered browser consent', () => {
  const challenge = 'A'.repeat(43);
  const scope = KILO_GATEWAY_INFERENCE_SCOPE;
  const state = 'round trip + ?';
  const orgId = 'c694b851-4641-4ead-88fb-bbce0633a869';
  const request = (
    redirectUri: string,
    parameters: Record<string, string> = {},
    fields?: Record<string, string>
  ) => {
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: REGISTERED_ID,
      redirect_uri: redirectUri,
      scope,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ...parameters,
    });
    const path = `/authorize?${query.toString()}`;
    return fields === undefined
      ? new Request(`${ORIGIN}${path}`)
      : pageForm(path, fields, { cookie: COOKIE });
  };

  function fixture(withMembership = true, cached = registeredClient()) {
    const store = fakeStore({
      readClient: async () => cached,
      consentOrganizations: async () =>
        withMembership ? [{ id: orgId, name: 'Test Org', lastConsented: true }] : [],
      findConsent: async () => CONSENT_ID,
      grantConsent: async () => ({ outcome: 'granted', consentId: CONSENT_ID }),
    });
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const step = consentStep(
      { config, thirdParty: store.access, scopes: testScopes },
      noSignInMethods
    );
    const handoff = vi.fn((request: Request, pending: PendingAuthorization) =>
      step(request, pending, session)
    );
    const deps = oauthDeps(grants.access, {
      handoff,
      clients: thirdPartyClients(resolverDeps(store.access, unexpectedMetadataFetch)),
    });
    return {
      authorize: (request: Request) =>
        handleAuthorize(request, {
          ...deps,
          handoff,
          attestation: { kind: 'refused', problems: [] },
        }),
      handoff,
      store,
      grants,
    };
  }

  it.each([
    [REGISTERED_REDIRECT, true],
    ['http://127.0.0.1:54321/callback', true],
    ['http://127.0.0.1:80/callback', false],
  ] as const)(
    'reviews remembered consent and binds the code to %s',
    async (redirectUri, membership) => {
      const { authorize, handoff, store, grants } = fixture(membership);
      const page = await authorize(request(redirectUri));
      expect(page.status).toBe(200);
      expect(page.headers.get('Location')).toBeNull();
      expect(page.headers.get('Content-Security-Policy')).toContain(
        `form-action 'self' ${new URL(redirectUri).origin};`
      );
      const html = await page.text();
      expect(html).toContain(`<dt>Client ID</dt><dd><code>${REGISTERED_ID}</code></dd>`);
      expect(html).toContain(
        membership
          ? `<option value="${orgId}" selected>Test Org</option>`
          : '<input type="hidden" name="organization" value="personal">'
      );
      expect(html).toContain('id="consent-form"');
      expect(html).not.toContain('id="confirm-app"');
      expect(handoff.mock.calls[0]?.[1].client).toMatchObject({ redirectKind: 'loopback' });
      const confirmation = confirmationOf(html);
      const approval = { confirmation, decision: 'allow', consent: scope };
      // Neither an old confirmation-only form nor a consent POST missing the org can issue a code.
      for (const fields of [{ confirmation }, approval]) {
        const incomplete = await authorize(request(redirectUri, {}, fields));
        expect(incomplete.status).toBe(200);
        expect(incomplete.headers.get('Location')).toBeNull();
      }
      expect(grants.calls).toEqual([]);
      expect(store.calls.some(call => call.method === 'grantConsent')).toBe(false);

      const organization = membership ? orgId : PERSONAL_ORG_VALUE;
      const finished = await authorize(request(redirectUri, {}, { ...approval, organization }));
      expect(finished.status).toBe(302);
      const location = new URL(finished.headers.get('Location') ?? 'about:blank');
      expect(`${location.origin}${location.pathname}`).toBe(new URL(redirectUri).href);
      expect(location.searchParams.get('state')).toBe(state);
      expect(location.searchParams.get('iss')).toBe(config.endpoints.issuer);
      expect(location.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const boundOrg = membership ? orgId : null;
      expect(store.calls.filter(call => call.method === 'grantConsent')).toEqual([
        {
          method: 'grantConsent',
          input: expect.objectContaining({ clientId: REGISTERED_ID, orgId: boundOrg }),
        },
      ]);
      expect(grants.calls).toEqual([
        {
          method: 'issueCode',
          input: expect.objectContaining({
            redirectUri,
            codeChallenge: challenge,
            orgId: boundOrg,
            client: { kind: 'third_party', clientId: REGISTERED_ID, consentId: CONSENT_ID },
          }),
        },
      ]);
    }
  );

  it.each([
    'http://localhost:49152/callback',
    'https://127.0.0.1:49152/callback',
    ['http://', 'user', ':', 'pass', '@127.0.0.1:49152/callback'].join(''),
    'http://127.0.0.1/callback',
    'http://127.0.0.1:0/callback',
    'http://127.0.0.1:049152/callback',
    'http://127.0.0.1:65536/callback',
    'http://127.1:49152/callback',
    'http://127.0.0.1:49152/%63allback',
    'http://127.0.0.1:49152/callback?',
    'http://127.0.0.1:49152/callback#',
    'http://127.0.0.1:49152/callback\n',
  ])('refuses the nonregistered redirect %j without a redirect', async redirectUri => {
    const { authorize, handoff } = fixture();
    const response = await authorize(request(redirectUri));
    expect(response.status).toBe(400);
    expect(response.headers.get('Location')).toBeNull();
    expect(await response.json()).toMatchObject({ error: 'invalid_request' });
    expect(handoff).not.toHaveBeenCalled();
  });

  it('still redirects a discovered CIMD client to its exact localhost callback', async () => {
    const redirectUri = 'http://localhost:49152/callback';
    const cached = activeClient(true);
    cached.record = { ...cached.record, redirectUris: [redirectUri] };
    const { authorize } = fixture(true, cached);
    const client = { client_id: CLIENT_ID };
    const review = await authorize(request(redirectUri, client));
    expect(review.status).toBe(200);
    const html = await review.text();
    expect(html).toContain('id="confirm-app"');
    const consent = await authorize(
      request(redirectUri, client, { confirmation: confirmationOf(html) })
    );
    expect(consent.status).toBe(302);
    expect(consent.headers.get('Location')).toMatch(/^http:\/\/localhost:49152\/callback\?/u);

    // RFC 8252 section 7.3: loopback redirects allow any ephemeral port while requiring exact path.
    const otherPort = await authorize(request('http://localhost:49153/callback', client));
    expect(otherPort.status).toBe(200);
    const otherPath = await authorize(request('http://localhost:49153/other', client));
    expect(otherPath.status).toBe(400);
    expect(otherPath.headers.get('Location')).toBeNull();
  });

  it.each([
    [{ scope: KILO_MCP_CATALOG_READ_SCOPE }, 'invalid_scope'],
    [{ dpop_jkt: challenge }, 'invalid_request'],
    [{ code_challenge_method: 'plain' }, 'invalid_request'],
  ] as const)(
    'refuses invalid pre-consent parameters %j without a redirect',
    async (params, error) => {
      const { authorize, handoff } = fixture();
      const response = await authorize(request(REGISTERED_REDIRECT, params));
      expect(response.status).toBe(400);
      expect(response.headers.get('Location')).toBeNull();
      expect(await response.json()).toMatchObject({ error });
      expect(handoff).not.toHaveBeenCalled();
    }
  );
});

describe('the RFC 8707 resource set of a third-party authorization (CIMD section 10.12)', () => {
  const gateway = resourceOriginOf(config.environment, KILO_GATEWAY_AUDIENCE) ?? '';
  const gatewayUrn = `${UTS_RESOURCE_PREFIX}${KILO_GATEWAY_AUDIENCE}`;

  async function authorizeWith(
    scope: string,
    resources: readonly string[],
    scopes: ScopeRegistry = testScopes
  ) {
    const handoff = vi.fn(
      async (_request: Request, _pending: PendingAuthorization) => ({ status: 'denied' }) as const
    );
    const store = fakeStore({ readClient: async () => activeClient(true) });
    const url = new URL(`${ORIGIN}/authorize`);
    for (const [name, value] of Object.entries({
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      scope,
      code_challenge: 'A'.repeat(43),
      code_challenge_method: 'S256',
    })) {
      url.searchParams.set(name, value);
    }
    for (const resource of resources) url.searchParams.append('resource', resource);
    const response = await handleAuthorize(new Request(url), {
      config,
      grants: fakeGrants().access,
      scopes,
      handoff,
      clients: thirdPartyClients(resolverDeps(store.access, unexpectedMetadataFetch)),
      web: { keys: async () => ({ status: 'unconfigured' as const }) },
      attestation: { kind: 'refused' as const, problems: [] },
    });
    return { response, handoff };
  }

  it('hands the consent one canonical set: unique, in byte order, and absent when none is named', async () => {
    const chat = `${gateway}/api/v1/chat/completions`;
    const responses = `${gateway}/api/v1/responses`;
    const named = await authorizeWith(KILO_GATEWAY_INFERENCE_SCOPE, [
      gatewayUrn,
      responses,
      gateway,
      chat,
      gatewayUrn,
    ]);
    expect(named.handoff).toHaveBeenCalledTimes(1);
    expect(named.handoff.mock.calls[0]?.[1].resources).toEqual([
      gateway,
      chat,
      responses,
      gatewayUrn,
    ]);
    const unnamed = await authorizeWith(KILO_GATEWAY_INFERENCE_SCOPE, []);
    expect(unnamed.handoff).toHaveBeenCalledTimes(1);
    expect(unnamed.handoff.mock.calls[0]?.[1]).not.toHaveProperty('resources');
  });

  it('refuses more than 16 resources before the hand-off, and hands 16 on', async () => {
    // Five more services beside the gateway's eight: four named by their URN and their origin, the
    // fifth by its URN alone.
    const services = ['ai-attribution', 'event-service', 'notifications', 'session-sync'];
    const urnOnlyService = 'kilo-chat';
    const fixture = testScopes('mcp:tools.read');
    if (fixture === null) throw new Error('expected the fixture scope');
    const registry: ScopeRegistry = scope => {
      const audience = scope.slice(0, scope.indexOf(':'));
      return [...services, urnOnlyService].includes(audience) && scope === `${audience}:probe.read`
        ? { ...fixture, audience }
        : testScopes(scope);
    };
    const resources = [
      gatewayUrn,
      gateway,
      ...KILO_GATEWAY_ENDPOINT_PATHS.map(path => `${gateway}${path}`),
      ...services.flatMap(audience => [
        `${UTS_RESOURCE_PREFIX}${audience}`,
        resourceOriginOf(config.environment, audience) ?? '',
      ]),
      `${UTS_RESOURCE_PREFIX}${urnOnlyService}`,
    ];
    expect(new Set(resources).size).toBe(17);
    const scope = [
      KILO_GATEWAY_INFERENCE_SCOPE,
      ...[...services, urnOnlyService].map(audience => `${audience}:probe.read`),
    ].join(' ');

    const refused = await authorizeWith(scope, resources, registry);
    expect(refused.response.status).toBe(400);
    expect(await refused.response.json()).toMatchObject({
      error: 'invalid_target',
      error_description: 'the authorization names too many resources',
    });
    expect(refused.handoff).not.toHaveBeenCalled();

    const accepted = await authorizeWith(scope, resources.slice(1), registry);
    expect(accepted.handoff.mock.calls[0]?.[1].resources).toHaveLength(16);
  });

  it('refuses more than 16 unique resources before parsing them as targets', async () => {
    const resources = Array.from(
      { length: 17 },
      (_, index) => `${UTS_RESOURCE_PREFIX}unregistered-${index}`
    );
    const refused = await authorizeWith(KILO_GATEWAY_INFERENCE_SCOPE, resources);
    expect(refused.response.status).toBe(400);
    expect(await refused.response.json()).toMatchObject({
      error: 'invalid_target',
      error_description: 'the authorization names too many resources',
    });
    expect(refused.handoff).not.toHaveBeenCalled();
  });
});

describe('RFC 9396 authorization details at /authorize', () => {
  const detail = { type: 'kilo_mcp_tool', server: 'github', actions: ['read_file'], max_usd: 2.5 };

  async function authorizeWith(details: readonly string[]) {
    const handoff = vi.fn(
      async (_request: Request, _pending: PendingAuthorization) => ({ status: 'denied' }) as const
    );
    const store = fakeStore({ readClient: async () => activeClient(true) });
    const url = new URL(`${ORIGIN}/authorize`);
    for (const [name, value] of Object.entries({
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      scope: KILO_MCP_CATALOG_READ_SCOPE,
      code_challenge: 'A'.repeat(43),
      code_challenge_method: 'S256',
    })) {
      url.searchParams.set(name, value);
    }
    for (const value of details) url.searchParams.append('authorization_details', value);
    const response = await handleAuthorize(new Request(url), {
      config,
      grants: fakeGrants().access,
      scopes: testScopes,
      handoff,
      clients: thirdPartyClients(resolverDeps(store.access, unexpectedMetadataFetch)),
      web: { keys: async () => ({ status: 'unconfigured' as const }) },
      attestation: { kind: 'refused' as const, problems: [] },
    });
    return { response, handoff };
  }

  it('hands the parsed details to the consent, and nothing without the parameter', async () => {
    const detailed = await authorizeWith([JSON.stringify([detail])]);
    expect(detailed.handoff.mock.calls[0]?.[1].authorizationDetails).toEqual([detail]);
    const plain = await authorizeWith([]);
    expect(plain.handoff.mock.calls[0]?.[1]).not.toHaveProperty('authorizationDetails');
  });

  it.each([
    ['not JSON', '[{"type":"kilo_mcp_tool"'],
    ['not an array', JSON.stringify(detail)],
    ['an empty array', '[]'],
    ['an unsupported type', '[{"type":"payment_initiation"}]'],
    ['an unknown member', JSON.stringify([{ ...detail, creditorName: 'Merchant A' }])],
    ['a non-HTTPS location', JSON.stringify([{ ...detail, locations: ['http://example.com'] }])],
    ['a sub-cent cap', JSON.stringify([{ ...detail, max_usd: 0.001 }])],
    ['too many details', JSON.stringify(Array.from({ length: 5 }, () => detail))],
    ['an oversized value', JSON.stringify([{ ...detail, server: 'a' }]).padEnd(1025, ' ')],
  ])('refuses %s with invalid_authorization_details before the hand-off', async (_case, value) => {
    const { response, handoff } = await authorizeWith([value]);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_authorization_details' });
    expect(handoff).not.toHaveBeenCalled();
  });

  it('answers invalid_request for a repeated parameter', async () => {
    const value = JSON.stringify([detail]);
    const { response, handoff } = await authorizeWith([value, value]);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_request' });
    expect(handoff).not.toHaveBeenCalled();
  });
});

describe('the consent screen', () => {
  const NOW = Date.parse('2026-12-09T12:00:00.000Z');
  const step = (store: ThirdPartyAccess, nowMs?: number) =>
    consentStep(
      {
        config,
        thirdParty: store,
        scopes: testScopes,
        ...(nowMs === undefined ? {} : { now: () => nowMs }),
      },
      noSignInMethods
    );

  it('shows a private-use-scheme client with a consent the confirm page on GET, and approves only its same-origin POST', async () => {
    const store = fakeStore({ findConsent: async () => CONSENT_ID });
    const nativeApp: PendingAuthorization = {
      ...pending,
      client: {
        kind: 'third_party',
        clientId: pending.client.clientId,
        name: pending.client.name,
        redirectKind: 'private_use_scheme',
      },
      redirectUri: 'cursor://anysphere.cursor-retrieval/oauth/callback',
    };
    const shown = await step(store.access)(new Request(authorizeUrl), nativeApp, session);
    if (shown.status !== 'interaction') throw new Error('expected the confirm page, not a code');
    const shownHtml = await shown.response.text();
    expect(shownHtml).toContain('id="confirm-app"');
    // The user sees where the code goes, short scheme included.
    expect(shownHtml).toContain('cursor://anysphere.cursor-retrieval/oauth/callback');
    expect(shown.response.headers.get('Content-Security-Policy')).toContain(
      "form-action 'self' cursor:;"
    );
    const confirmation = confirmationOf(shownHtml);
    expect(
      (await step(store.access)(consentPost({}, 'https://evil.example'), nativeApp, session)).status
    ).toBe('interaction');
    expect(
      (await step(store.access)(consentPost({ confirmation: 'wrong' }), nativeApp, session)).status
    ).toBe('interaction');
    expect(
      await step(store.access)(consentPost({ confirmation }), nativeApp, session)
    ).toMatchObject({
      status: 'approved',
      approval: { consentId: CONSENT_ID },
    });
  });

  it('names the host of a CIMD client id on the confirm page (CIMD section 10.6)', async () => {
    const store = fakeStore({ findConsent: async () => CONSENT_ID });
    const loopback: PendingAuthorization = {
      ...pending,
      client: {
        kind: 'third_party',
        clientId: CLIENT_ID,
        name: pending.client.name,
        redirectKind: 'loopback',
      },
      redirectUri: 'http://127.0.0.1:33418/callback',
    };
    const shown = await step(store.access)(new Request(authorizeUrl), loopback, session);
    if (shown.status !== 'interaction') throw new Error('expected the confirm page, not a code');
    const shownHtml = await shown.response.text();
    expect(shownHtml).toContain('id="confirm-app"');
    expect(shownHtml).toContain('Registered at <code>client.example.com</code>');
  });

  it('requests the reusable consent in the single consent view read on GET', async () => {
    const fake = fakeStore({
      findConsent: async () => null,
      consentOrganizations: async () => [
        { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Acme', lastConsented: false },
      ],
    });
    const reads: Parameters<ThirdPartyStore['readConsentView']>[0][] = [];
    const access: ThirdPartyAccess = work =>
      work({
        ...fake.store,
        readConsentView: async input => {
          reads.push(input);
          return await fake.store.readConsentView(input);
        },
      });
    const result = await step(access)(new Request(authorizeUrl), pending, session);
    expect(result.status).toBe('interaction');
    expect(reads).toHaveLength(1);
    expect(reads[0]?.reusableConsent).toEqual({ orgId: null });
    expect(fake.calls.map(call => call.method)).toEqual(['findConsent', 'consentOrganizations']);
  });

  it('approves a reusable consent from the single consent view read without loading organizations', async () => {
    const fake = fakeStore({ findConsent: async () => CONSENT_ID });
    const reads: Parameters<ThirdPartyStore['readConsentView']>[0][] = [];
    const access: ThirdPartyAccess = work =>
      work({
        ...fake.store,
        readConsentView: async input => {
          reads.push(input);
          return await fake.store.readConsentView(input);
        },
      });
    const result = await step(access)(new Request(authorizeUrl), pending, session);
    expect(result).toMatchObject({
      status: 'approved',
      approval: { consentId: CONSENT_ID },
    });
    expect(reads).toHaveLength(1);
    expect(reads[0]?.reusableConsent).toEqual({ orgId: null });
    expect(fake.calls.map(call => call.method)).toEqual(['findConsent']);
  });

  it('keeps findConsent for the selected-organization scope instead of using the view reusable lookup', async () => {
    const orgId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const selected: PendingAuthorization = {
      ...pending,
      scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
      orgHint: orgId,
    };
    const fake = fakeStore({ findConsent: async () => CONSENT_ID });
    const access: ThirdPartyAccess = work =>
      work({
        ...fake.store,
        readConsentView: async () => {
          throw new Error('selected-organization consent must use findConsent');
        },
      });
    const result = await step(access)(new Request(authorizeUrl), selected, session);
    expect(result).toMatchObject({
      status: 'approved',
      approval: { consentId: CONSENT_ID, orgId },
    });
    expect(fake.calls).toEqual([
      {
        method: 'findConsent',
        input: {
          accountId: session.accountId,
          clientId: CLIENT_ID,
          orgId,
          scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
          selectedOrganizationBrowser: {
            sessionId: session.sessionId,
            authTime: session.authTime,
          },
        },
      },
    ]);
  });

  it('shows a loopback client with a consent the confirm page on GET too, and approves only its same-origin POST', async () => {
    const store = fakeStore({ findConsent: async () => CONSENT_ID });
    const loopback: PendingAuthorization = {
      ...pending,
      client: {
        kind: 'third_party',
        clientId: pending.client.clientId,
        name: pending.client.name,
        redirectKind: 'loopback',
      },
      redirectUri: 'http://127.0.0.1:33418/callback',
    };
    const shown = await step(store.access)(new Request(authorizeUrl), loopback, session);
    if (shown.status !== 'interaction') throw new Error('expected the confirm page, not a code');
    const shownHtml = await shown.response.text();
    expect(shownHtml).toContain('id="confirm-app"');
    expect(shown.response.headers.get('Content-Security-Policy')).toContain(
      "form-action 'self' http://127.0.0.1:33418;"
    );
    const confirmation = confirmationOf(shownHtml);
    expect(
      (await step(store.access)(consentPost({}, 'https://evil.example'), loopback, session)).status
    ).toBe('interaction');
    expect(
      await step(store.access)(consentPost({ confirmation }), loopback, session)
    ).toMatchObject({
      status: 'approved',
      approval: { consentId: CONSENT_ID },
    });
  });

  it('approves at once with an active consent that covers the scopes', async () => {
    const store = fakeStore({ findConsent: async () => CONSENT_ID });
    const result = await step(store.access)(new Request(authorizeUrl), pending, session);
    expect(result).toEqual({
      status: 'approved',
      approval: {
        clientKind: 'third_party',
        consentId: CONSENT_ID,
        accountId: session.accountId,
        browserSessionId: session.sessionId,
        authTime: session.authTime,
        amr: session.amr,
        orgId: null,
      },
    });
    expect(store.calls).toEqual([
      {
        method: 'findConsent',
        input: {
          accountId: session.accountId,
          clientId: CLIENT_ID,
          orgId: null,
          scopes: [KILO_MCP_CATALOG_READ_SCOPE],
        },
      },
    ]);
  });

  it('shows RFC 9396 details, escaped, and never approves them from an earlier consent', async () => {
    const detailed: PendingAuthorization = {
      ...pending,
      authorizationDetails: [
        {
          type: 'kilo_mcp_tool',
          server: 'github',
          actions: ['read_file', 'search_code'],
          repo: 'Kilo-Org/cloud',
          locations: ['https://example.com/a?b=1&c=2'],
          max_usd: 2.5,
        },
        { type: 'kilo_mcp_tool' },
      ],
    };
    // No `findConsent`: a remembered consent is never read, so it cannot approve these details.
    const store = fakeStore({
      grantConsent: async () => ({ outcome: 'granted', consentId: CONSENT_ID }),
    });
    const shown = await step(store.access)(new Request(authorizeUrl), detailed, session);
    if (shown.status !== 'interaction') throw new Error('expected the consent page, not a code');
    const html = await shown.response.text();
    // The full scope list stays beside the details, which read as the app's own description.
    expect(html).toContain(
      `<dt>Access requested</dt><dd><ul><li>${KILO_MCP_CATALOG_CONSENT_TEXT.replace("'", '&#39;')}</li></ul></dd>`
    );
    expect(html).toContain(
      '<dt>How the app says it will use this access</dt><dd><ul id="consent-authorization-details"><li>MCP tool use: server github; tools read_file, search_code; repository Kilo-Org/cloud; locations https://example.com/a?b=1&amp;c=2; stated budget US$2.50.</li><li>MCP tool use, with no further details.</li></ul><p class="hint">The app sent these details. Kilo records them with the access but does not limit the access to them: allowing grants all the access requested above.</p></dd>'
    );
    expect(html).not.toContain('spending at most');
    expect(
      await step(store.access)(
        new Request(authorizeUrl),
        { ...detailed, oidc: { promptNone: true, nonce: null } },
        session
      )
    ).toEqual({ status: 'refused', error: 'consent_required' });
    // The confirm page's POST (no decision) shows the consent page again instead of approving.
    const confirmed = await step(store.access)(
      consentPost({ confirmation: confirmationOf(html) }),
      detailed,
      session
    );
    expect(confirmed.status).toBe('interaction');
    const allowed = await step(store.access)(
      consentPost({
        decision: 'allow',
        consent: KILO_MCP_CATALOG_READ_SCOPE,
        confirmation: confirmationOf(html),
      }),
      detailed,
      session
    );
    expect(allowed).toMatchObject({ status: 'approved', approval: { consentId: CONSENT_ID } });
    expect(store.calls.map(call => call.method)).not.toContain('findConsent');
    // The consent this approval writes is review-bound: it never approves a later request.
    expect(store.calls.filter(call => call.method === 'grantConsent')).toEqual([
      {
        method: 'grantConsent',
        input: expect.objectContaining({
          scopes: [KILO_MCP_CATALOG_READ_SCOPE],
          requiresReview: true,
        }),
      },
    ]);
  });

  it('keeps the Tier B step-up for a stale RFC 9396 request without reading exact consents', async () => {
    const prior = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const detailed: PendingAuthorization = {
      ...pending,
      authorizationDetails: [{ type: 'kilo_mcp_tool', server: 'github' }],
    };
    const store = fakeStore({
      findConsent: async () => null,
      hasFreshGateStepUp: async () => false,
      consentOrganizations: async () => [{ id: prior, name: 'Prior Org', lastConsented: true }],
      exactConsentedOrganizations: async () => new Set<string | null>([prior, null]),
      grantConsent: async () => ({ outcome: 'granted', consentId: CONSENT_ID }),
    });
    const stale = { ...session, authTime: new Date(NOW - 11 * 60_000) };
    const shown = await step(store.access, NOW)(new Request(authorizeUrl), detailed, stale);
    if (shown.status !== 'interaction') throw new Error('expected the consent page');
    const html = await shown.response.text();
    expect(html).toContain('data-step-up data-passkey');
    expect(html).toContain(
      `<option value="${prior}" selected data-step-up="true">Prior Org</option>`
    );
    expect(store.calls.map(call => call.method)).not.toContain('exactConsentedOrganizations');
  });

  it('reads, offers and grants consent for exactly the resource set the request named', async () => {
    const resources = ['urn:kilo:service:kilo-mcp'];
    const scoped: PendingAuthorization = { ...pending, resources };
    const remembered = fakeStore({ findConsent: async () => CONSENT_ID });
    expect(await step(remembered.access)(new Request(authorizeUrl), scoped, session)).toMatchObject(
      { status: 'approved', approval: { consentId: CONSENT_ID } }
    );
    expect(remembered.calls).toEqual([
      {
        method: 'findConsent',
        input: {
          accountId: session.accountId,
          clientId: CLIENT_ID,
          orgId: null,
          scopes: [KILO_MCP_CATALOG_READ_SCOPE],
          resources,
        },
      },
    ]);

    const stale = { ...session, authTime: new Date(NOW - 11 * 60_000) };
    const store = fakeStore({
      findConsent: async () => null,
      hasFreshGateStepUp: async () => false,
      grantConsent: async () => ({ outcome: 'granted', consentId: CONSENT_ID }),
    });
    const shown = await step(store.access, NOW)(new Request(authorizeUrl), scoped, stale);
    if (shown.status !== 'interaction') throw new Error('expected the consent page');
    expect(store.calls.at(-1)).toEqual({
      method: 'exactConsentedOrganizations',
      input: [session.accountId, CLIENT_ID, [KILO_MCP_CATALOG_READ_SCOPE], resources],
    });
    const approved = await step(store.access, NOW)(
      consentPost({
        decision: 'allow',
        consent: KILO_MCP_CATALOG_READ_SCOPE,
        organization: PERSONAL_ORG_VALUE,
        confirmation: confirmationOf(await shown.response.text()),
      }),
      scoped,
      stale
    );
    expect(approved).toMatchObject({ status: 'approved', approval: { consentId: CONSENT_ID } });
    expect(store.calls.at(-1)).toMatchObject({
      method: 'grantConsent',
      input: { scopes: [KILO_MCP_CATALOG_READ_SCOPE], resources },
    });
  });

  it('shows the client, its metadata URL and one box per consent line, escaped, with the redirect in form-action', async () => {
    const store = fakeStore({ findConsent: async () => null });
    const result = await step(store.access)(new Request(authorizeUrl), pending, session);
    if (result.status !== 'interaction') throw new Error('expected the consent page');
    expect(result.response.status).toBe(200);
    const html = await result.response.text();
    expect(html).toContain('Example &lt;app&gt;');
    expect(html).not.toContain('Example <app>');
    expect(html).toContain(CLIENT_ID);
    expect(html).toContain(KILO_MCP_CATALOG_CONSENT_TEXT.replace("'", '&#39;'));
    expect(html).toContain(`name="consent" value="${KILO_MCP_CATALOG_READ_SCOPE}" required`);
    expect(result.response.headers.get('Content-Security-Policy')).toContain(
      "form-action 'self' https://client.example.com;"
    );
    expect(result.response.headers.get('Cache-Control')).toBe('no-store');
    expect(result.response.headers.get('X-Frame-Options')).toBe('DENY');
  });

  it('keeps a plain one-click Allow for a sign-in within 10 minutes', async () => {
    const store = fakeStore({ findConsent: async () => null });
    const recent = { ...session, authTime: new Date(NOW - 9 * 60_000) };
    const result = await step(store.access, NOW)(new Request(authorizeUrl), pending, recent);
    if (result.status !== 'interaction') throw new Error('expected the consent page');
    expect(result.response.status).toBe(200);
    const html = await result.response.text();
    expect(html).toContain('id="consent-allow">Allow</button>');
    expect(html).not.toContain('data-step-up');
    expect(html).not.toContain('Allow with passkey');
    expect(html).not.toContain('<noscript>');
    // The common fresh-session path reads no gate step-up.
    expect(store.calls.map(call => call.method)).toEqual(['findConsent', 'consentOrganizations']);
  });

  it('pre-arms the passkey step-up for a stale sign-in without a fresh gate step-up', async () => {
    const store = fakeStore({
      findConsent: async () => null,
      hasFreshGateStepUp: async () => false,
    });
    const stale = { ...session, authTime: new Date(NOW - 11 * 60_000) };
    const result = await step(store.access, NOW)(new Request(authorizeUrl), pending, stale);
    if (result.status !== 'interaction') throw new Error('expected the consent page');
    // The page is an ordinary prompt, not a refusal: status 200 even with the step-up armed.
    expect(result.response.status).toBe(200);
    const html = await result.response.text();
    expect(html).toContain(
      'id="consent-allow" data-step-up data-passkey>Allow with passkey</button>'
    );
    expect(html).toContain(
      '<p id="consent-step-up-notice" class="notice" role="status" data-passkey>You signed in more than 10 minutes ago. Confirm with your passkey to allow this app.</p>'
    );
    expect(html).toContain(
      '<noscript><p class="notice">Allowing this app needs a passkey check, which needs JavaScript.</p></noscript>'
    );
    expect(html).toMatch(/id="consent-sign-in-again" href="[^"]*choose_method=1[^"]*" hidden/);
    // The step-up is pre-armed, but the user still ticks the box before the one click.
    expect(html).toContain(`name="consent" value="${KILO_MCP_CATALOG_READ_SCOPE}" required`);
    expect(store.calls.slice(-3).map(call => call.method)).toEqual([
      'hasFreshGateStepUp',
      'hasPasskey',
      'exactConsentedOrganizations',
    ]);
    expect(store.calls.at(-3)).toEqual({
      method: 'hasFreshGateStepUp',
      input: [session.accountId, session.sessionId],
    });
  });

  it('offers a same-tab fresh sign-in instead of Allow with passkey when the account has none', async () => {
    const store = fakeStore({
      findConsent: async () => null,
      hasFreshGateStepUp: async () => false,
      hasPasskey: async () => false,
    });
    const stale = { ...session, authTime: new Date(NOW - 11 * 60_000) };
    const result = await step(store.access, NOW)(new Request(authorizeUrl), pending, stale);
    if (result.status !== 'interaction') throw new Error('expected the consent page');
    const html = await result.response.text();
    expect(html).toContain('Signed in as <strong>person@example.test</strong>');
    expect(html).toContain('id="consent-sign-in-again"');
    expect(html).toContain('>Sign in again to allow</a>');
    expect(html).toContain('choose_method=1');
    expect(html).toContain('id="consent-allow" hidden>');
    expect(html).not.toContain('Allow with passkey');
    expect(html).not.toContain('private window');
    expect(store.calls.map(call => call.method)).toContain('hasPasskey');
  });

  it('leaves a stale sign-in alone when its session already passed a gate step-up', async () => {
    const store = fakeStore({
      findConsent: async () => null,
      hasFreshGateStepUp: async () => true,
    });
    const stale = { ...session, authTime: new Date(NOW - 11 * 60_000) };
    const result = await step(store.access, NOW)(new Request(authorizeUrl), pending, stale);
    if (result.status !== 'interaction') throw new Error('expected the consent page');
    expect(result.response.status).toBe(200);
    const html = await result.response.text();
    // The store's gate accepts the fresh step-up, so the page asks for no second one.
    expect(html).toContain('id="consent-allow">Allow</button>');
    expect(html).not.toContain('data-step-up');
    expect(html).not.toContain('<noscript>');
    expect(html).not.toContain('You signed in more than 10 minutes ago.');
  });

  it('pre-arms the step-up at exactly 10 minutes and for a future-dated sign-in', async () => {
    for (const authTime of [new Date(NOW - 10 * 60_000), new Date(NOW + 1_000)]) {
      const store = fakeStore({
        findConsent: async () => null,
        hasFreshGateStepUp: async () => false,
      });
      const result = await step(store.access, NOW)(new Request(authorizeUrl), pending, {
        ...session,
        authTime,
      });
      if (result.status !== 'interaction') throw new Error('expected the consent page');
      expect(result.response.status).toBe(200);
      expect(await result.response.text()).toContain('data-step-up data-passkey');
    }
  });

  it('hides the organization picker without memberships and preselects the last consent otherwise', async () => {
    const prior = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const alternate = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const handoffFor = (ids: { id: string; name: string; lastConsented: boolean }[]) => {
      const store = fakeStore({
        findConsent: async () => null,
        consentOrganizations: async () => ids,
        grantConsent: async input =>
          input.orgId === alternate
            ? { outcome: 'granted', consentId: CONSENT_ID }
            : { outcome: 'org_denied' },
      });
      return consentStep({ config, thirdParty: store.access, scopes: testScopes }, noSignInMethods);
    };
    const without = await handoffFor([])(new Request(authorizeUrl), pending, session);
    if (without.status !== 'interaction') throw new Error('expected the consent page');
    expect(await without.response.text()).not.toContain('id="consent-organization"');
    const handoff = handoffFor([
      { id: alternate, name: 'Alternate Org', lastConsented: false },
      { id: prior, name: 'Prior <Org> & Co', lastConsented: true },
    ]);
    const result = await handoff(new Request(authorizeUrl), pending, session);
    if (result.status !== 'interaction') throw new Error('expected the consent page');
    const html = await result.response.text();
    expect(html).toContain(
      '<option value="' + prior + '" selected>Prior &lt;Org&gt; &amp; Co</option>'
    );
    expect(html).toContain('<option value="' + alternate + '">Alternate Org</option>');
    expect(
      await handoff(
        consentPost({
          decision: 'allow',
          consent: KILO_MCP_CATALOG_READ_SCOPE,
          organization: alternate,
          confirmation: confirmationOf(html),
        }),
        pending,
        session
      )
    ).toMatchObject({ status: 'approved', approval: { orgId: alternate } });
  });

  it('asks for no passkey when the preselected organization already holds this exact consent', async () => {
    const prior = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const alternate = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const stale = { ...session, authTime: new Date(NOW - 11 * 60_000) };
    const organizations = [
      { id: prior, name: 'Prior Org', lastConsented: true },
      { id: alternate, name: 'Alternate Org', lastConsented: false },
    ];
    const store = fakeStore({
      findConsent: async () => null,
      hasFreshGateStepUp: async () => false,
      consentOrganizations: async () => organizations,
      exactConsentedOrganizations: async () => new Set<string | null>([prior]),
      grantConsent: async () => ({ outcome: 'granted', consentId: CONSENT_ID }),
    });
    const deps = {
      config,
      thirdParty: store.access,
      scopes: testScopes,
      now: () => NOW,
    };
    const handoff = consentStep(deps, noSignInMethods);
    const shown = await handoff(new Request(authorizeUrl), pending, stale);
    if (shown.status !== 'interaction') throw new Error('expected the consent page');
    // An ordinary prompt: submitting the organization whose consent the store reuses needs no
    // passkey, so the page starts plain and only the other options demand one.
    expect(shown.response.status).toBe(200);
    const html = await shown.response.text();
    expect(html).toContain(`<option value="${prior}" selected>Prior Org</option>`);
    expect(html).toContain(
      `<option value="${alternate}" data-step-up="true">Alternate Org</option>`
    );
    expect(html).toContain(
      `<option value="${PERSONAL_ORG_VALUE}" data-step-up="true">Personal account</option>`
    );
    expect(html).toContain('id="consent-allow">Allow</button>');
    expect(html).not.toContain('data-passkey');
    expect(html).not.toContain('Allow with passkey');
    expect(html).not.toContain('<noscript>');
    expect(html).toContain('<p id="consent-step-up-notice" class="notice" role="status" hidden>');
    expect(store.calls.map(call => call.method)).toEqual([
      'findConsent',
      'consentOrganizations',
      'hasFreshGateStepUp',
      'hasPasskey',
      'exactConsentedOrganizations',
    ]);
    expect(store.calls.at(-1)).toEqual({
      method: 'exactConsentedOrganizations',
      input: [session.accountId, CLIENT_ID, [KILO_MCP_CATALOG_READ_SCOPE], undefined],
    });
    const approved = await handoff(
      consentPost({
        decision: 'allow',
        consent: KILO_MCP_CATALOG_READ_SCOPE,
        organization: prior,
        confirmation: confirmationOf(html),
      }),
      pending,
      stale
    );
    expect(approved).toMatchObject({ status: 'approved', approval: { orgId: prior } });
    expect(store.calls.at(-1)).toMatchObject({ method: 'grantConsent', input: { orgId: prior } });

    // A recent sign-in reuses the same consent behind the store's own gate: it reads neither a
    // fresh step-up nor the consenting organizations.
    const fresh = fakeStore({
      findConsent: async () => null,
      consentOrganizations: async () => organizations,
    });
    const freshShown = await consentStep({ ...deps, thirdParty: fresh.access }, noSignInMethods)(
      new Request(authorizeUrl),
      pending,
      { ...session, authTime: new Date(NOW - 60_000) }
    );
    if (freshShown.status !== 'interaction') throw new Error('expected the consent page');
    expect(await freshShown.response.text()).toContain('id="consent-allow">Allow</button>');
    expect(fresh.calls.map(call => call.method)).toEqual(['findConsent', 'consentOrganizations']);
  });

  it('keeps a plain Allow when the hidden picker posts a personal choice already consented', async () => {
    const former = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const stale = { ...session, authTime: new Date(NOW - 11 * 60_000) };
    const store = fakeStore({
      findConsent: async () => null,
      hasFreshGateStepUp: async () => false,
      consentOrganizations: async () => [],
      exactConsentedOrganizations: async () => new Set<string | null>([null]),
    });
    const shown = await consentStep(
      {
        config,
        thirdParty: store.access,
        scopes: testScopes,
        now: () => NOW,
      },
      noSignInMethods
    )(new Request(authorizeUrl), { ...pending, orgHint: former }, stale);
    if (shown.status !== 'interaction') throw new Error('expected the consent page');
    expect(shown.response.status).toBe(200);
    const html = await shown.response.text();
    // The picker lists no organization, so its hidden field posts the personal choice; the stale
    // organization hint never decides the button.
    expect(html).toContain(
      `<input type="hidden" name="organization" value="${PERSONAL_ORG_VALUE}">`
    );
    expect(html).toContain('id="consent-allow">Allow</button>');
    expect(html).not.toContain('data-passkey');
    expect(html).not.toContain('Allow with passkey');
    expect(html).toContain('<p id="consent-step-up-notice" class="notice" role="status" hidden>');
    expect(store.calls.at(-1)).toEqual({
      method: 'exactConsentedOrganizations',
      input: [session.accountId, CLIENT_ID, [KILO_MCP_CATALOG_READ_SCOPE], undefined],
    });
  });

  it('keeps a consented alternate option plain on the gate it re-rendered for another one', async () => {
    const prior = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const refused = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const stale = { ...session, authTime: new Date(NOW - 11 * 60_000) };
    const store = fakeStore({
      consentOrganizations: async () => [
        { id: prior, name: 'Prior Org', lastConsented: false },
        { id: refused, name: 'Refused Org', lastConsented: true },
      ],
      exactConsentedOrganizations: async () => new Set<string | null>([prior]),
      grantConsent: async () => ({ outcome: 'gate_required' }),
    });
    const result = await consentStep(
      {
        config,
        thirdParty: store.access,
        scopes: testScopes,
        now: () => NOW,
      },
      noSignInMethods
    )(
      consentPost({
        decision: 'allow',
        consent: KILO_MCP_CATALOG_READ_SCOPE,
        organization: refused,
        confirmation: await confirmationFor(stale),
      }),
      pending,
      stale
    );
    if (result.status !== 'interaction') throw new Error('expected the gate page');
    expect(result.response.status).toBe(403);
    const html = await result.response.text();
    // The refused organization stays armed, while the alternate one the store would reuse allows
    // without a passkey when the user switches to it.
    expect(html).toContain(
      'id="consent-allow" data-step-up data-passkey>Allow with passkey</button>'
    );
    expect(html).toContain(
      '<p id="consent-step-up-notice" class="notice notice-warning" role="alert" data-passkey>You signed in more than 10 minutes ago. Select Allow with passkey to confirm.</p>'
    );
    expect(html).toContain(`<option value="${prior}">Prior Org</option>`);
    expect(html).toContain(
      `<option value="${refused}" selected data-step-up="true">Refused Org</option>`
    );
    expect(html).toContain(
      `<option value="${PERSONAL_ORG_VALUE}" data-step-up="true">Personal account</option>`
    );
    expect(store.calls.at(-1)).toEqual({
      method: 'exactConsentedOrganizations',
      input: [session.accountId, CLIENT_ID, [KILO_MCP_CATALOG_READ_SCOPE], undefined],
    });
  });

  it('keeps an explicit personal choice personal under the request organization hint', async () => {
    const hinted = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const store = fakeStore({
      findConsent: async () => null,
      consentOrganizations: async () => [{ id: hinted, name: 'Hinted Org', lastConsented: true }],
      grantConsent: async () => ({ outcome: 'granted', consentId: CONSENT_ID }),
    });
    const handoff = consentStep(
      { config, thirdParty: store.access, scopes: testScopes },
      noSignInMethods
    );
    const request: PendingAuthorization = { ...pending, orgHint: hinted };
    const shown = await handoff(new Request(authorizeUrl), request, session);
    if (shown.status !== 'interaction') throw new Error('expected the consent page');
    const html = await shown.response.text();
    // A personal choice is a non-empty value: an empty one reads as absent and falls back to the
    // request's organization hint, which would grant that organization instead.
    expect(html).toContain(`<option value="${PERSONAL_ORG_VALUE}">Personal account</option>`);
    expect(html).not.toContain('<option value="">Personal account</option>');
    const unticked = await handoff(
      consentPost({
        decision: 'allow',
        organization: PERSONAL_ORG_VALUE,
        confirmation: confirmationOf(html),
      }),
      request,
      session
    );
    if (unticked.status !== 'interaction') throw new Error('expected the consent page again');
    // The re-rendered page keeps the personal choice selected.
    expect(await unticked.response.text()).toContain(
      `<option value="${PERSONAL_ORG_VALUE}" selected>Personal account</option>`
    );
    const approved = await handoff(
      consentPost({
        decision: 'allow',
        consent: KILO_MCP_CATALOG_READ_SCOPE,
        organization: PERSONAL_ORG_VALUE,
        confirmation: await confirmationFor(session),
      }),
      request,
      session
    );
    expect(approved).toMatchObject({ status: 'approved', approval: { orgId: null } });
    expect(store.calls.at(-1)).toMatchObject({
      method: 'grantConsent',
      input: { orgId: null },
    });
  });

  it('names the personal choice explicitly when the account has no organizations', async () => {
    const staleHint = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const store = fakeStore({
      findConsent: async () => null,
      consentOrganizations: async () => [],
      grantConsent: async () => ({ outcome: 'granted', consentId: CONSENT_ID }),
    });
    const handoff = consentStep(
      { config, thirdParty: store.access, scopes: testScopes },
      noSignInMethods
    );
    const request: PendingAuthorization = { ...pending, orgHint: staleHint };
    const shown = await handoff(new Request(authorizeUrl), request, session);
    if (shown.status !== 'interaction') throw new Error('expected the consent page');
    const html = await shown.response.text();
    // Without a picker the form would post no `organization` at all, and the request's stale hint
    // would decide the grant. A personal-capable page names the choice it showed instead.
    expect(html).not.toContain('id="consent-organization"');
    expect(html).toContain(
      `<input type="hidden" name="organization" value="${PERSONAL_ORG_VALUE}">`
    );
    const submitted = /<input type="hidden" name="organization" value="([^"]+)">/.exec(html)?.[1];
    if (submitted === undefined) throw new Error('expected the personal organization field');
    const approved = await handoff(
      consentPost({
        decision: 'allow',
        consent: KILO_MCP_CATALOG_READ_SCOPE,
        organization: submitted,
        confirmation: await confirmationFor(session),
      }),
      request,
      session
    );
    expect(approved).toMatchObject({ status: 'approved', approval: { orgId: null } });
    expect(store.calls.at(-1)).toMatchObject({
      method: 'grantConsent',
      input: { orgId: null },
    });
  });

  it('discloses provider key use and charges and requires explicit inference consent', async () => {
    const store = fakeStore({
      findConsent: async () => null,
      grantConsent: async () => ({ outcome: 'granted', consentId: CONSENT_ID }),
    });
    const inference = {
      ...pending,
      scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
      audiences: [KILO_GATEWAY_AUDIENCE],
    };
    const handoff = step(store.access);
    const shown = await handoff(new Request(authorizeUrl), inference, session);
    if (shown.status !== 'interaction') throw new Error('expected inference consent');
    const html = await shown.response.text();
    expect(html).toContain('provider keys available to you or your organization');
    expect(html).toContain('may spend Kilo credits or incur provider charges');
    expect(html).toContain(`name="consent" value="${KILO_GATEWAY_INFERENCE_SCOPE}" required`);
    const confirmation = confirmationOf(html);
    const unticked = await handoff(
      consentPost({ decision: 'allow', confirmation }),
      inference,
      session
    );
    expect(unticked.status).toBe('interaction');
    expect(store.calls.map(call => call.method)).not.toContain('grantConsent');
    expect(
      await handoff(
        consentPost({
          decision: 'allow',
          consent: KILO_GATEWAY_INFERENCE_SCOPE,
          confirmation,
        }),
        inference,
        session
      )
    ).toMatchObject({ status: 'approved', approval: { consentId: CONSENT_ID } });
  });

  it('discloses catalog writes and only approves them with the invoke box selected', async () => {
    const store = fakeStore({
      findConsent: async () => null,
      grantConsent: async () => ({ outcome: 'granted', consentId: CONSENT_ID }),
    });
    const invoke = { ...pending, scopes: [KILO_MCP_CATALOG_INVOKE_SCOPE] };
    const handoff = step(store.access);
    const page = await handoff(new Request(authorizeUrl), invoke, session);
    if (page.status !== 'interaction') throw new Error('expected new write consent');
    const html = await page.response.text();
    expect(html).toContain('Let this app use the full Kilo API through Kilo MCP');
    expect(html).toContain('Admin and debug actions are excluded.');
    expect(html).toContain(`name="consent" value="${KILO_MCP_CATALOG_INVOKE_SCOPE}" required`);
    const confirmation = confirmationOf(html);
    const readOnly = await handoff(
      consentPost({ decision: 'allow', consent: KILO_MCP_CATALOG_READ_SCOPE, confirmation }),
      invoke,
      session
    );
    expect(readOnly.status).toBe('interaction');
    expect(store.calls.map(call => call.method)).toEqual([
      'findConsent',
      'consentOrganizations',
      'consentOrganizations',
    ]);
    const approved = await handoff(
      consentPost({ decision: 'allow', consent: KILO_MCP_CATALOG_INVOKE_SCOPE, confirmation }),
      invoke,
      session
    );
    expect(approved).toMatchObject({ status: 'approved', approval: { consentId: CONSENT_ID } });
    expect(store.calls.at(-1)).toMatchObject({
      method: 'grantConsent',
      input: { scopes: invoke.scopes },
    });
  });

  it('writes the consent from a same-origin POST with every box ticked, and approves with it', async () => {
    const store = fakeStore({
      grantConsent: async () => ({ outcome: 'granted', consentId: CONSENT_ID }),
    });
    const result = await step(store.access)(
      consentPost({
        decision: 'allow',
        consent: KILO_MCP_CATALOG_READ_SCOPE,
        confirmation: await confirmationFor(session),
      }),
      pending,
      session
    );
    expect(result).toMatchObject({ status: 'approved', approval: { consentId: CONSENT_ID } });
    expect(store.calls).toEqual([
      {
        method: 'grantConsent',
        input: expect.objectContaining({
          environment: 'development',
          clientId: CLIENT_ID,
          orgId: null,
          scopes: [KILO_MCP_CATALOG_READ_SCOPE],
        }),
      },
    ]);
  });

  it('binds every consent page to the session that rendered it', async () => {
    const store = fakeStore({
      findConsent: async () => null,
      grantConsent: async () => ({ outcome: 'granted', consentId: CONSENT_ID }),
    });
    const handoff = step(store.access);
    const shown = await handoff(new Request(authorizeUrl), pending, session);
    if (shown.status !== 'interaction') throw new Error('expected the consent page');
    const html = await shown.response.text();
    const staleConfirmation = confirmationOf(html);
    // A form posted without the page's binding approves nothing.
    const unbound = await handoff(
      consentPost({ decision: 'allow', consent: KILO_MCP_CATALOG_READ_SCOPE }),
      pending,
      session
    );
    expect(unbound.status).toBe('interaction');
    expect(store.calls.map(call => call.method)).not.toContain('grantConsent');
    // Another account signed in in the other tab: its POST carries the first tab's binding, so
    // the request renders again under the account signed in now instead of approving for it.
    const other: BrowserSession = {
      ...session,
      sessionId: '2c9f7a1b-4d6e-4f80-9b2c-3d4e5f607182',
      accountId: 'third-party/runtime-other-user',
    };
    const stale = await handoff(
      consentPost({
        decision: 'allow',
        consent: KILO_MCP_CATALOG_READ_SCOPE,
        confirmation: staleConfirmation,
      }),
      pending,
      other
    );
    if (stale.status !== 'interaction') throw new Error('expected a fresh consent page');
    expect(store.calls.map(call => call.method)).not.toContain('grantConsent');
    const freshHtml = await stale.response.text();
    expect(
      await handoff(
        consentPost({
          decision: 'allow',
          consent: KILO_MCP_CATALOG_READ_SCOPE,
          confirmation: confirmationOf(freshHtml),
        }),
        pending,
        other
      )
    ).toMatchObject({ status: 'approved', approval: { consentId: CONSENT_ID } });
  });

  it('denies on Deny, and shows the page again without granting when a box is not ticked', async () => {
    const store = fakeStore();
    const confirmation = await confirmationFor(session);
    expect(
      await step(store.access)(consentPost({ decision: 'deny', confirmation }), pending, session)
    ).toEqual({
      status: 'denied',
    });
    const unticked = await step(store.access)(
      consentPost({ decision: 'allow', confirmation }),
      pending,
      session
    );
    if (unticked.status !== 'interaction') throw new Error('expected the consent page');
    expect(unticked.response.status).toBe(400);
    const otherScope = await step(store.access)(
      consentPost({ decision: 'allow', consent: 'kilo-api:mcp.read', confirmation }),
      pending,
      session
    );
    expect(otherScope.status).toBe('interaction');
    expect(store.calls.map(call => call.method)).toEqual([
      'consentOrganizations',
      'consentOrganizations',
    ]);
  });

  it('keeps the box the user ticked checked when another one is missing', async () => {
    const store = fakeStore();
    const twoScopes = {
      ...pending,
      scopes: [KILO_MCP_CATALOG_READ_SCOPE, KILO_MCP_CATALOG_INVOKE_SCOPE],
    };
    const result = await step(store.access)(
      consentPost({
        decision: 'allow',
        consent: KILO_MCP_CATALOG_READ_SCOPE,
        confirmation: await confirmationFor(session),
      }),
      twoScopes,
      session
    );
    if (result.status !== 'interaction') throw new Error('expected the consent page');
    expect(result.response.status).toBe(400);
    const html = await result.response.text();
    expect(html).toContain(`value="${KILO_MCP_CATALOG_READ_SCOPE}" checked required`);
    expect(html).toContain(`value="${KILO_MCP_CATALOG_INVOKE_SCOPE}" required`);
    expect(html).not.toContain(`value="${KILO_MCP_CATALOG_INVOKE_SCOPE}" checked`);
    // A recent sign-in needs no step-up on the retry either.
    expect(html).not.toContain('data-step-up');
    expect(store.calls.map(call => call.method)).toEqual(['consentOrganizations']);
  });

  it('pre-arms the step-up on an untick page for a stale sign-in too', async () => {
    const store = fakeStore({ hasFreshGateStepUp: async () => false });
    const stale = { ...session, authTime: new Date(NOW - 11 * 60_000) };
    const result = await step(store.access, NOW)(
      consentPost({ decision: 'allow', confirmation: await confirmationFor(stale) }),
      pending,
      stale
    );
    if (result.status !== 'interaction') throw new Error('expected the consent page');
    expect(result.response.status).toBe(400);
    const html = await result.response.text();
    expect(html).toContain(
      'id="consent-allow" data-step-up data-passkey>Allow with passkey</button>'
    );
    expect(html).toContain('Tick each box to allow this access, or deny it.');
    // The retry still says what is missing; the stale notice belongs to the first view.
    expect(html).not.toContain('Confirm with your passkey to allow this app.');
    expect(html).toContain('<noscript>');
  });

  it('refuses a POST from another origin before any statement', async () => {
    const store = fakeStore();
    const result = await step(store.access)(
      consentPost(
        { decision: 'allow', consent: KILO_MCP_CATALOG_READ_SCOPE },
        'https://evil.example'
      ),
      pending,
      session
    );
    if (result.status !== 'interaction') throw new Error('expected a refusal page');
    expect(result.response.status).toBe(403);
    expect(store.calls).toEqual([]);
  });

  it('asks for the passkey check when the sign-in is older than 10 minutes, keeping the box ticked', async () => {
    const store = fakeStore({ grantConsent: async () => ({ outcome: 'gate_required' }) });
    const result = await step(store.access)(
      consentPost({
        decision: 'allow',
        consent: KILO_MCP_CATALOG_READ_SCOPE,
        confirmation: await confirmationFor(session),
      }),
      pending,
      session
    );
    if (result.status !== 'interaction') throw new Error('expected the consent page');
    expect(result.response.status).toBe(403);
    const html = await result.response.text();
    expect(html).toContain(
      'id="consent-allow" data-step-up data-passkey>Allow with passkey</button>'
    );
    expect(html).toContain(
      'You signed in more than 10 minutes ago. Select Allow with passkey to confirm.'
    );
    // The next click is the passkey check, not a retick of the box the user just ticked.
    expect(html).toContain(`value="${KILO_MCP_CATALOG_READ_SCOPE}" checked required`);
  });

  it.each(['unknown_client', 'org_denied'] as const)('denies on %s', async outcome => {
    const store = fakeStore({ grantConsent: async () => ({ outcome }) });
    expect(
      await step(store.access)(
        consentPost({
          decision: 'allow',
          consent: KILO_MCP_CATALOG_READ_SCOPE,
          confirmation: await confirmationFor(session),
        }),
        pending,
        session
      )
    ).toEqual({ status: 'denied' });
  });

  it('answers 503 with Retry-After when the consent read fails and a retry can succeed', async () => {
    const store = fakeStore({
      findConsent: async () => {
        throw storeFailure('retryable');
      },
    });
    const result = await step(store.access)(new Request(authorizeUrl), pending, session);
    if (result.status !== 'interaction') throw new Error('expected the error page');
    expect(result.response.status).toBe(503);
    expect(result.response.headers.get('Retry-After')).toBe('2');
  });

  it('denies a scope without a consent line', async () => {
    const store = fakeStore();
    expect(
      await step(store.access)(
        new Request(authorizeUrl),
        { ...pending, scopes: ['kilo-api:profile.read'] },
        session
      )
    ).toEqual({ status: 'denied' });
    expect(store.calls).toEqual([]);
  });
});

describe('the apps page', () => {
  const APPS_URL = `${config.endpoints.issuer}/signin/apps`;
  const ACCOUNT_A = 'account-a';
  const ACCOUNT_B = 'account-b';
  const EMAIL_A = 'a@example.com';
  const EMAIL_B = 'b@example.com';
  const entry = (): FeedEntry => {
    const now = Date.now();
    return {
      kind: 'third_party_family',
      id: crypto.randomUUID(),
      revokedBefore: null,
      revokedAt: now,
      expiresAt: now + 1_200_000,
    };
  };
  const listing = {
    consentId: CONSENT_ID,
    clientId: CLIENT_ID,
    clientName: 'Example',
    scopes: [KILO_MCP_CATALOG_READ_SCOPE],
    orgId: null,
    grantedAt: new Date('2026-11-26T10:00:00Z'),
  };
  const accountConsents = (
    consents = [listing],
    accountId = ACCOUNT_A,
    primaryEmail = EMAIL_A,
    nextCursor: { grantedAt: string; consentId: string } | null = null
  ) => ({
    accountId,
    primaryEmail,
    consents,
    nextCursor,
  });
  const withdrawPost = (
    consentId: string,
    origin = ORIGIN,
    expectedAccount: string | null = ACCOUNT_A
  ) =>
    new Request(APPS_URL, {
      method: 'POST',
      body: new URLSearchParams({
        consent_id: consentId,
        ...(expectedAccount === null ? {} : { expected_account: expectedAccount }),
      }).toString(),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: origin,
        Cookie: `__Host-uts_session=${COOKIE}`,
      },
    });
  const deps = (store: ThirdPartyAccess, publish = recordingPublisher()) => ({
    config,
    thirdParty: store,
    scopes: testScopes,
    methods: noSignInMethods,
    publish: publish.publish,
  });
  const getApps = (url: string) =>
    new Request(url, { headers: { Cookie: `__Host-uts_session=${COOKIE}` } });

  it('lists the apps with their consent lines, identifies the signed-in account, and shows sign-in without a session', async () => {
    const store = fakeStore({ listConsents: async () => accountConsents() });
    const page = await handleAppsPage(getApps(APPS_URL), deps(store.access));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Example');
    expect(html).toContain(`value="${CONSENT_ID}"`);
    expect(html).toContain('Withdraw access');
    expect(html).toContain(`Signed in as <strong>${EMAIL_A}</strong>`);
    expect(html).toContain(`action="/signin/apps?account=${ACCOUNT_A}"`);
    expect(html).toContain(`name="expected_account" value="${ACCOUNT_A}"`);
    const signedOut = await handleAppsPage(new Request(APPS_URL), deps(fakeStore().access));
    expect(await signedOut.text()).toContain('Sign in');
    // Submitting a rendered Withdraw form after signing out in another tab keeps the account binding.
    const signedOutWithdraw = await handleAppsPage(
      new Request(`${APPS_URL}?account=${ACCOUNT_A}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ORIGIN },
        body: new URLSearchParams({ consent_id: CONSENT_ID, expected_account: ACCOUNT_A }),
      }),
      deps(fakeStore().access)
    );
    expect(await signedOutWithdraw.text()).toContain(`/signin/apps?account=${ACCOUNT_A}`);
  });

  it('does not list another account apps when the account parameter names a different account', async () => {
    const store = fakeStore({
      listConsents: async () => accountConsents([listing], ACCOUNT_B, EMAIL_B),
    });
    const page = await handleAppsPage(
      getApps(`${APPS_URL}?account=${ACCOUNT_A}`),
      deps(store.access)
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).not.toContain('Example');
    expect(html).not.toContain('Withdraw access');
    expect(html).toContain(`You are signed in as ${EMAIL_B}, which is a different account.`);
    expect(html).toContain(`/signin/apps?account=${ACCOUNT_A}`);
  });

  it('answers another method with 405 and names the allowed methods (RFC 9110 section 15.5.6)', async () => {
    const page = await handleAppsPage(
      new Request(APPS_URL, {
        method: 'PUT',
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      deps(fakeStore().access)
    );
    expect(page.status).toBe(405);
    expect(page.headers.get('Allow')).toBe('GET, POST');
  });

  it('refuses an invalid or repeated account parameter before any statement', async () => {
    const store = fakeStore();
    expect(
      (await handleAppsPage(getApps(`${APPS_URL}?account=a&account=b`), deps(store.access))).status
    ).toBe(400);
    expect(
      (await handleAppsPage(getApps(`${APPS_URL}?account=${'a'.repeat(256)}`), deps(store.access)))
        .status
    ).toBe(400);
    expect(store.calls).toEqual([]);
  });

  it('accepts valid UTS subject IDs up to 255 characters on GET and POST', async () => {
    const longSubject = 'u'.repeat(200);
    const store = fakeStore({
      listConsents: async () => accountConsents([listing], longSubject, EMAIL_A),
      withdrawConsent: async () => ({
        outcome: 'withdrawn',
        remainingForClient: 0,
        endedFamilies: 1,
        feedEntries: [entry()],
      }),
    });
    const shown = await handleAppsPage(
      getApps(`${APPS_URL}?account=${longSubject}`),
      deps(store.access)
    );
    expect(shown.status).toBe(200);
    expect(await shown.text()).toContain(`name="expected_account" value="${longSubject}"`);
    const post = await handleAppsPage(
      withdrawPost(CONSENT_ID, ORIGIN, longSubject),
      deps(store.access)
    );
    expect(post.status).toBe(200);
    expect(await post.text()).toContain('Access withdrawn');
  });

  it('lists and withdraws a pre-registered app', async () => {
    const registered = {
      ...listing,
      clientId: REGISTERED_ID,
      clientName: 'oh-my-pi',
      scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
    };
    let consents = [registered];
    const store = fakeStore({
      listConsents: async () => accountConsents(consents),
      withdrawConsent: async ({ consentId }) => {
        consents = consents.filter(consent => consent.consentId !== consentId);
        return {
          outcome: 'withdrawn',
          remainingForClient: 0,
          endedFamilies: 1,
          feedEntries: [entry()],
        };
      },
    });
    const before = await handleAppsPage(getApps(APPS_URL), deps(store.access));
    expect(before.status).toBe(200);
    expect(await before.text()).toContain(REGISTERED_ID);
    const after = await handleAppsPage(withdrawPost(registered.consentId), deps(store.access));
    expect(after.status).toBe(200);
    const html = await after.text();
    expect(html).toContain('Access withdrawn');
    expect(html).not.toContain(REGISTERED_ID);
  });

  it('overlaps publishing withdrawn families with loading the refreshed app list', async () => {
    const entries = [entry()];
    const publishGate = Promise.withResolvers<'published'>();
    const listingGate = Promise.withResolvers<ReturnType<typeof accountConsents>>();
    const publishStarted = Promise.withResolvers<void>();
    const listingStarted = Promise.withResolvers<void>();
    const store = fakeStore({
      withdrawConsent: async () => ({
        outcome: 'withdrawn',
        remainingForClient: 0,
        endedFamilies: 1,
        feedEntries: entries,
      }),
      listConsents: async () => {
        listingStarted.resolve();
        return await listingGate.promise;
      },
    });
    const publish = async () => {
      publishStarted.resolve();
      return await publishGate.promise;
    };
    const pending = handleAppsPage(withdrawPost(CONSENT_ID), { ...deps(store.access), publish });
    await Promise.all([publishStarted.promise, listingStarted.promise]);
    publishGate.resolve('published');
    listingGate.resolve(accountConsents([]));
    const page = await pending;
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Access withdrawn');
  });

  it('withdraws a consent, publishes its families feed entries, then lists the rest', async () => {
    const entries = [entry(), entry()];
    const publisher = recordingPublisher();
    const store = fakeStore({
      withdrawConsent: async () => ({
        outcome: 'withdrawn',
        remainingForClient: 0,
        endedFamilies: 2,
        feedEntries: entries,
      }),
      listConsents: async () => accountConsents([]),
    });
    const page = await handleAppsPage(withdrawPost(CONSENT_ID), deps(store.access, publisher));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Access withdrawn');
    expect(publisher.batches).toEqual([entries]);
    expect(store.calls.map(call => call.method)).toEqual(['withdrawConsent', 'listConsents']);
    expect(store.calls[0].input).toMatchObject({ expectedAccountId: ACCOUNT_A });
  });

  it('refuses a withdrawal bound to another account without revoking, and prompts to sign in', async () => {
    const publisher = recordingPublisher();
    const store = fakeStore({
      withdrawConsent: async () => ({ outcome: 'wrong_account', primaryEmail: EMAIL_B }),
    });
    const page = await handleAppsPage(withdrawPost(CONSENT_ID), deps(store.access, publisher));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).not.toContain('Access withdrawn');
    expect(html).toContain(`You are signed in as ${EMAIL_B}, which is a different account.`);
    expect(html).toContain(`/signin/apps?account=${ACCOUNT_A}`);
    expect(publisher.batches).toEqual([]);
    expect(store.calls.map(call => call.method)).toEqual(['withdrawConsent']);
  });

  it('preserves the withdrawal confirmation and account binding if another tab switched sessions before reload', async () => {
    const publisher = recordingPublisher();
    const store = fakeStore({
      withdrawConsent: async () => ({
        outcome: 'withdrawn',
        remainingForClient: 0,
        endedFamilies: 1,
        feedEntries: [entry()],
      }),
      listConsents: async () => accountConsents([], ACCOUNT_B, EMAIL_B),
    });
    const page = await handleAppsPage(withdrawPost(CONSENT_ID), deps(store.access, publisher));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Access withdrawn. The app can no longer act for you.');
    expect(html).toContain(`You are signed in as ${EMAIL_B}, which is a different account.`);
    expect(html).toContain(`/signin/apps?account=${ACCOUNT_A}`);
  });

  it('refuses a withdrawal without an expected account, before any statement', async () => {
    const store = fakeStore();
    const page = await handleAppsPage(withdrawPost(CONSENT_ID, ORIGIN, null), deps(store.access));
    expect(page.status).toBe(400);
    expect(store.calls).toEqual([]);
  });

  it('says so when no vouching feed object took the entries, and the withdrawal stands', async () => {
    const store = fakeStore({
      withdrawConsent: async () => ({
        outcome: 'withdrawn',
        remainingForClient: 0,
        endedFamilies: 1,
        feedEntries: [entry()],
      }),
      listConsents: async () => accountConsents([]),
    });
    const page = await handleAppsPage(
      withdrawPost(CONSENT_ID),
      deps(store.access, recordingPublisher('unpublished'))
    );
    expect(page.status).toBe(202);
    expect(await page.text()).toContain('few minutes');
  });

  it('refuses a withdrawal from another origin or with a malformed id, before any statement', async () => {
    const store = fakeStore();
    expect(
      (await handleAppsPage(withdrawPost(CONSENT_ID, 'https://evil.example'), deps(store.access)))
        .status
    ).toBe(403);
    expect((await handleAppsPage(withdrawPost('not-a-uuid'), deps(store.access))).status).toBe(400);
    expect(store.calls).toEqual([]);
  });

  it('tells the user when the consent was already gone', async () => {
    const publisher = recordingPublisher();
    const store = fakeStore({
      withdrawConsent: async () => ({ outcome: 'not_found' }),
      listConsents: async () => accountConsents([]),
    });
    const page = await handleAppsPage(withdrawPost(CONSENT_ID), deps(store.access, publisher));
    expect(await page.text()).toContain('That access was already withdrawn.');
    expect(publisher.batches).toEqual([]);
  });

  it('links to older apps by keyset cursor, passes the decoded cursor to the store, and refuses a malformed one', async () => {
    const encode = (grantedAt: string, consentId: string) =>
      btoa(`${grantedAt}|${consentId}`).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const boundary = { grantedAt: '2026-11-26 10:00:00.123456+00', consentId: CONSENT_ID };
    const seen: unknown[] = [];
    const store = fakeStore({
      listConsents: async (_hash, cursor) => {
        seen.push(cursor ?? null);
        return accountConsents([listing], ACCOUNT_A, EMAIL_A, boundary);
      },
    });
    const first = await handleAppsPage(getApps(APPS_URL), deps(store.access));
    const html = await first.text();
    expect(html).toContain('Older apps');
    expect(html).toContain(`cursor=${encode(boundary.grantedAt, boundary.consentId)}`);
    expect(html).toContain(`account=${ACCOUNT_A}`);
    const second = await handleAppsPage(
      getApps(
        `${APPS_URL}?account=${ACCOUNT_A}&cursor=${encode(boundary.grantedAt, boundary.consentId)}`
      ),
      deps(store.access)
    );
    expect(second.status).toBe(200);
    expect(seen).toEqual([null, boundary]);
    const malformed = await handleAppsPage(
      getApps(`${APPS_URL}?cursor=not-a-cursor`),
      deps(fakeStore().access)
    );
    expect(malformed.status).toBe(400);
  });

  it('redirects an empty continuation page to the first page and refuses malformed cursor timestamps', async () => {
    const encode = (grantedAt: string, consentId: string) =>
      btoa(`${grantedAt}|${consentId}`).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const store = fakeStore({ listConsents: async () => accountConsents([]) });
    const stale = encode('2020-01-01 00:00:00+00', CONSENT_ID);
    const page = await handleAppsPage(
      getApps(`${APPS_URL}?account=${ACCOUNT_A}&cursor=${stale}`),
      deps(store.access)
    );
    expect(page.status).toBe(303);
    expect(page.headers.get('Location')).toBe(`/signin/apps?account=${ACCOUNT_A}`);
    for (const grantedAt of [
      '1',
      '2026-02-30 00:00:00+00',
      '2026-02-28 12:00:00+99:00',
      '2026-02-28 12:00:00+16:00',
    ]) {
      const malformed = await handleAppsPage(
        getApps(`${APPS_URL}?cursor=${encode(grantedAt, CONSENT_ID)}`),
        deps(fakeStore().access)
      );
      expect(malformed.status).toBe(400);
    }
  });

  it('does not claim app-wide removal while another consent for the client remains', async () => {
    const store = fakeStore({
      withdrawConsent: async () => ({
        outcome: 'withdrawn',
        remainingForClient: 2,
        endedFamilies: 1,
        feedEntries: [entry()],
      }),
      listConsents: async () => accountConsents([listing]),
    });
    const page = await handleAppsPage(withdrawPost(CONSENT_ID), deps(store.access));
    const html = await page.text();
    expect(html).toContain(
      'That access was withdrawn. The app still has other access you allowed.'
    );
    expect(html).not.toContain('can no longer act for you');
  });
});

describe('prompt=consent review-only retries', () => {
  const step = (store: ThirdPartyAccess) =>
    consentStep({ config, thirdParty: store, scopes: testScopes }, noSignInMethods);

  it('asks again instead of approving at once when prompt=consent is carried', async () => {
    const store = fakeStore({ findConsent: async () => CONSENT_ID });
    const result = await step(store.access)(
      new Request(`${authorizeUrl}&prompt=consent`),
      pending,
      session
    );
    if (result.status !== 'interaction') throw new Error('expected the consent page, not a code');
    expect(result.response.status).toBe(200);
    const html = await result.response.text();
    expect(confirmationOf(html).length).toBeGreaterThan(0);
  });

  it('retries a transient POST failure through prompt=consent with a sign-in exit', async () => {
    const store = fakeStore({
      findConsent: async () => {
        throw storeFailure('retryable');
      },
    });
    const confirmation = await confirmationFor(session);
    const result = await step(store.access)(consentPost({ confirmation }), pending, session);
    if (result.status !== 'interaction') throw new Error('expected a page');
    expect(result.response.status).toBe(503);
    const html = await result.response.text();
    expect(html).toContain('prompt=consent');
    expect(html).toContain('href="/authorize?client_id=');
  });

  it('retries a transient existing-consent read on GET at the same authorize URL, unprompted', async () => {
    const store = fakeStore({
      findConsent: async () => {
        throw storeFailure('retryable');
      },
    });
    const result = await step(store.access)(new Request(authorizeUrl), pending, session);
    if (result.status !== 'interaction') throw new Error('expected a page');
    const html = await result.response.text();
    expect(html).toContain('href="/authorize?client_id=');
    expect(html).not.toContain('prompt=consent');
    expect(html).toContain('class="back-link">Back</a>');
  });

  it('exits to a fresh sign-in after a permanent consent failure', async () => {
    const store = fakeStore({
      findConsent: async () => {
        throw storeFailure('permanent');
      },
    });
    const result = await step(store.access)(new Request(authorizeUrl), pending, session);
    if (result.status !== 'interaction') throw new Error('expected a page');
    expect(result.response.status).toBe(500);
    const html = await result.response.text();
    expect(html).not.toContain('href="/authorize');
    expect(html).toContain('/users/sign_in');
  });

  it('carries a submitted organization through a failed grant into the review retry', async () => {
    const orgA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const orgB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const organizations = [
      { id: orgA, name: 'A Org', lastConsented: false },
      { id: orgB, name: 'B Org', lastConsented: false },
    ];
    const failing = fakeStore({
      grantConsent: async () => {
        throw storeFailure('retryable');
      },
    });
    const deps = {
      config,
      thirdParty: failing.access,
      scopes: testScopes,
    };
    const confirmation = await confirmationFor(session);
    const failedPost = await consentStep(deps, noSignInMethods)(
      consentPost({
        decision: 'allow',
        consent: KILO_MCP_CATALOG_READ_SCOPE,
        organization: orgB,
        confirmation,
      }),
      pending,
      session
    );
    if (failedPost.status !== 'interaction') throw new Error('expected a page');
    expect(failedPost.response.status).toBe(503);
    const failedHtml = await failedPost.response.text();
    expect(failedHtml).toContain('prompt=consent');
    expect(failedHtml).toContain(`retry_org=${orgB}`);

    const retryStore = fakeStore({
      findConsent: async () => CONSENT_ID,
      consentOrganizations: async () => organizations,
      hasFreshGateStepUp: async () => false,
      exactConsentedOrganizations: async () => new Set<string | null>(),
    });
    const retry = await consentStep({ ...deps, thirdParty: retryStore.access }, noSignInMethods)(
      new Request(`${authorizeUrl}&prompt=consent&retry_org=${orgB}`),
      pending,
      session
    );
    if (retry.status !== 'interaction') throw new Error('expected the consent page, not a code');
    expect(retry.response.status).toBe(200);
    const retryHtml = await retry.response.text();
    expect(retryHtml).toContain(`value="${orgB}" selected`);
  });

  it('warns and requires an explicit choice when the retry organization is gone', async () => {
    const orgA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const orgB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const store = fakeStore({
      findConsent: async () => CONSENT_ID,
      consentOrganizations: async () => [{ id: orgA, name: 'A Org', lastConsented: false }],
      hasFreshGateStepUp: async () => false,
      exactConsentedOrganizations: async () => new Set<string | null>(),
    });
    const result = await consentStep(
      { config, thirdParty: store.access, scopes: testScopes },
      noSignInMethods
    )(new Request(`${authorizeUrl}&prompt=consent&retry_org=${orgB}`), pending, session);
    if (result.status !== 'interaction') throw new Error('expected the consent page, not a code');
    expect(result.response.status).toBe(200);
    const html = await result.response.text();
    expect(html).toContain(
      'The requested organization is not available for this account. Choose another option below or deny this request.'
    );
    expect(html).toContain('<select name="organization" id="consent-organization" required>');
    expect(html).toContain('<option value="" disabled selected>Select an organization</option>');
    expect(html).not.toContain(`<option value="${orgA}" selected`);
    expect(html).not.toContain('value="personal" selected');
  });

  it('warns and requires an explicit personal choice when no organization remains', async () => {
    const orgB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const store = fakeStore({
      findConsent: async () => CONSENT_ID,
      consentOrganizations: async () => [],
      hasFreshGateStepUp: async () => false,
      exactConsentedOrganizations: async () => new Set<string | null>(),
    });
    const result = await consentStep(
      { config, thirdParty: store.access, scopes: testScopes },
      noSignInMethods
    )(new Request(`${authorizeUrl}&prompt=consent&retry_org=${orgB}`), pending, session);
    if (result.status !== 'interaction') throw new Error('expected the consent page, not a code');
    expect(result.response.status).toBe(200);
    const html = await result.response.text();
    expect(html).toContain(
      'The requested organization is not available for this account. Choose another option below or deny this request.'
    );
    expect(html).toContain('<select name="organization" id="consent-organization" required>');
    expect(html).toContain(
      '<option value="" disabled selected>Select where to grant access</option>'
    );
    expect(html).toContain('>Personal account</option>');
    expect(html).not.toContain('<input type="hidden" name="organization" value="personal">');
  });

  it('disables Allow and omits misleading warnings for org-only retries with no eligible org or personal param', async () => {
    const orgB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const baseEntry = testScopes(KILO_MCP_CATALOG_READ_SCOPE);
    if (baseEntry === null) throw new Error('expected base scope entry');
    const orgOnlyScope = 'kilo-mcp:org.admin';
    const orgOnlyRegistry: ScopeRegistry = scope =>
      scope === orgOnlyScope
        ? {
            ...baseEntry,
            scope: orgOnlyScope,
            requiresOrgClaim: true,
            consentText: 'Manage organization settings',
          }
        : testScopes(scope);
    const orgOnlyPending: PendingAuthorization = {
      ...pending,
      scopes: [orgOnlyScope],
    };
    const emptyStore = fakeStore({
      findConsent: async () => CONSENT_ID,
      consentOrganizations: async () => [],
      hasFreshGateStepUp: async () => false,
      exactConsentedOrganizations: async () => new Set<string | null>(),
    });
    const now = Date.now();
    const staleSession = { ...session, authTime: new Date(now - 11 * 60_000) };
    const noOrgRetry = await consentStep(
      {
        config,
        thirdParty: emptyStore.access,
        scopes: orgOnlyRegistry,
        now: () => now,
      },
      noSignInMethods
    )(
      new Request(`${authorizeUrl}&prompt=consent&retry_org=${orgB}`),
      orgOnlyPending,
      staleSession
    );
    if (noOrgRetry.status !== 'interaction') throw new Error('expected the consent page');
    const noOrgHtml = await noOrgRetry.response.text();
    expect(noOrgHtml).toContain('The requested organization is not available');
    expect(noOrgHtml).toContain('your account has no organization this app can use');
    expect(noOrgHtml).toContain(
      '<dt>Access requested</dt><dd><ul><li>Manage organization settings</li></ul></dd>'
    );
    expect(noOrgHtml).not.toContain('Choose another option below');
    expect(noOrgHtml).not.toContain('needs a passkey check, which needs JavaScript');
    expect(noOrgHtml).not.toContain('id="consent-allow"');
    expect(noOrgHtml).not.toContain('id="consent-sign-in-again"');
    expect(noOrgHtml).toContain('id="consent-deny"');
    expect(emptyStore.calls.map(call => call.method)).toEqual([
      'consentOrganizations',
      'hasFreshGateStepUp',
      'hasPasskey',
      'exactConsentedOrganizations',
    ]);

    const oneOrgStore = fakeStore({
      findConsent: async () => CONSENT_ID,
      consentOrganizations: async () => [
        { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'A Org', lastConsented: false },
      ],
      hasFreshGateStepUp: async () => false,
      exactConsentedOrganizations: async () => new Set<string | null>(),
    });
    const personalParamRetry = await consentStep(
      {
        config,
        thirdParty: oneOrgStore.access,
        scopes: orgOnlyRegistry,
      },
      noSignInMethods
    )(new Request(`${authorizeUrl}&prompt=consent&retry_org=personal`), orgOnlyPending, session);
    if (personalParamRetry.status !== 'interaction') throw new Error('expected the consent page');
    const personalParamHtml = await personalParamRetry.response.text();
    expect(personalParamHtml).not.toContain('The requested organization is not available');
    expect(personalParamHtml).toContain('id="consent-allow"');
  });
});

describe('publicClientRefusalDescription and surfaced CIMD refusal details', () => {
  it('maps safe CIMD validation failures to actionable messages and hides blocked clients', () => {
    expect(publicClientRefusalDescription('redirected')).toContain('redirected');
    expect(publicClientRefusalDescription('not JSON')).toContain('application/json');
    expect(publicClientRefusalDescription('document names another client id')).toContain(
      'does not match'
    );
    expect(publicClientRefusalDescription('status 404')).toBe(
      'client_id metadata document returned HTTP 404'
    );
    expect(publicClientRefusalDescription('status 204')).toBe(
      'client_id metadata document returned HTTP 204'
    );
    expect(publicClientRefusalDescription('unexpected 304')).toContain('304');
    expect(publicClientRefusalDescription(CLIENT_METADATA_NOT_CACHEABLE_REASON)).toBe(
      'client_id metadata document may not be stored by a shared cache'
    );
    expect(publicClientRefusalDescription('client id has no path')).toContain('non-root path');
    expect(publicClientRefusalDescription('blocked')).toBe('unknown client');
    expect(publicClientRefusalDescription('toString')).toBe('unknown client');
    expect(publicClientRefusalDescription('__proto__')).toBe('unknown client');
    expect(publicClientRefusalDescription('some unexpected internal failure')).toBe(
      'unknown client'
    );
  });

  it('surfaces safe CIMD reasons on /authorize (JSON and HTML) and /device_authorization, while hiding blocked clients', async () => {
    const authUrl = (clientId: string) =>
      `${ORIGIN}/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(REDIRECT)}&scope=${encodeURIComponent(KILO_GATEWAY_INFERENCE_SCOPE)}&code_challenge=${'A'.repeat(43)}&code_challenge_method=S256`;

    const refusedDeps = (reason: string) => ({
      config,
      grants: (async () => {
        throw new Error('unexpected grant call');
      }) as never,
      scopes: testScopes,
      handoff: async () => {
        throw new Error('unexpected handoff');
      },
      clients: async () => ({ kind: 'refused', reason }) as ClientResolution,
      web: { keys: async () => ({ status: 'unconfigured' as const }) },
      attestation: { kind: 'refused' as const, problems: [] },
    });

    const redirectedJson = await handleAuthorize(
      new Request(authUrl(CLIENT_ID), { headers: { Accept: 'application/json' } }),
      refusedDeps('redirected')
    );
    expect(redirectedJson.status).toBe(400);
    await expect(redirectedJson.json()).resolves.toEqual({
      error: 'invalid_client',
      error_description: 'client_id metadata document redirected; redirects are not followed',
    });

    const redirectedHtml = await handleAuthorize(
      new Request(authUrl(CLIENT_ID), { headers: { Accept: 'text/html' } }),
      refusedDeps('redirected')
    );
    expect(redirectedHtml.status).toBe(400);
    expect(await redirectedHtml.text()).toContain(
      'client_id metadata document redirected; redirects are not followed'
    );

    const rootPathJson = await handleAuthorize(
      new Request(authUrl('https://client.example.com/'), {
        headers: { Accept: 'application/json' },
      }),
      refusedDeps('blocked')
    );
    expect(rootPathJson.status).toBe(400);
    await expect(rootPathJson.json()).resolves.toEqual({
      error: 'invalid_client',
      error_description: 'client_id URL must include a non-root path',
    });

    const blockedJson = await handleAuthorize(
      new Request(authUrl(CLIENT_ID), { headers: { Accept: 'application/json' } }),
      refusedDeps('blocked')
    );
    expect(blockedJson.status).toBe(400);
    await expect(blockedJson.json()).resolves.toEqual({
      error: 'invalid_client',
      error_description: 'unknown client',
    });

    const blockedHtml = await handleAuthorize(
      new Request(authUrl(CLIENT_ID), { headers: { Accept: 'text/html' } }),
      refusedDeps('blocked')
    );
    expect(blockedHtml.status).toBe(400);
    expect(await blockedHtml.text()).not.toContain('blocked');

    const deviceRedirected = await handleDeviceAuthorization(
      new Request(`${ORIGIN}/device_authorization`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: CLIENT_ID,
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
        }),
      }),
      {
        ...deviceDeps(fakeSignIn().deps),
        thirdParty: {
          clients: async () => ({ kind: 'refused', reason: 'not JSON' }),
          store: fakeStore().access,
        },
      }
    );
    expect(deviceRedirected.status).toBe(400);
    await expect(deviceRedirected.json()).resolves.toEqual({
      error: 'invalid_client',
      error_description: 'client_id metadata document must have an application/json Content-Type',
    });

    const deviceRootPath = await handleDeviceAuthorization(
      new Request(`${ORIGIN}/device_authorization`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: 'https://client.example.com/',
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
        }),
      }),
      {
        ...deviceDeps(fakeSignIn().deps),
        thirdParty: {
          clients: async () => ({ kind: 'refused', reason: 'blocked' }),
          store: fakeStore().access,
        },
      }
    );
    expect(deviceRootPath.status).toBe(400);
    await expect(deviceRootPath.json()).resolves.toEqual({
      error: 'invalid_client',
      error_description: 'client_id URL must include a non-root path',
    });

    const deviceBlocked = await handleDeviceAuthorization(
      new Request(`${ORIGIN}/device_authorization`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: CLIENT_ID,
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
        }),
      }),
      {
        ...deviceDeps(fakeSignIn().deps),
        thirdParty: {
          clients: async () => ({ kind: 'refused', reason: 'blocked' }),
          store: fakeStore().access,
        },
      }
    );
    expect(deviceBlocked.status).toBe(400);
    await expect(deviceBlocked.json()).resolves.toEqual({
      error: 'invalid_client',
      error_description: 'unknown client',
    });
  });

  it('classifies unsolicited 304 without an ETag as unexpected 304 instead of redirected', async () => {
    const store = fakeStore({ readClient: async () => null });
    const resolve = thirdPartyClients({
      store: store.access,
      fetcher: async () => new Response(null, { status: 304 }),
      now: () => 1_000,
      failures: new Map(),
      fetchRetryAfter: () => null,
      budget: clientMetadataFetchBudget(),
      publish: recordingPublisher().publish,
    });
    expect(await resolve(CLIENT_ID, '203.0.113.10')).toEqual({
      kind: 'refused',
      reason: 'unexpected 304',
    });
  });
});

describe('loopback-only dynamic client registration (POST /register)', () => {
  const registerRequest = (
    body: unknown,
    options?: { method?: string; contentType?: string; ip?: string }
  ) =>
    new Request(`${ORIGIN}/register`, {
      method: options?.method ?? 'POST',
      headers: {
        ...(options?.contentType !== undefined
          ? { 'Content-Type': options.contentType }
          : { 'Content-Type': 'application/json' }),
        'CF-Connecting-IP': options?.ip ?? '198.51.100.10',
      },
      body:
        options?.method === 'GET'
          ? undefined
          : typeof body === 'string'
            ? body
            : JSON.stringify(body),
    });

  it('registers a loopback-only public client with defaults, deduped redirects, and 300s cacheSeconds', async () => {
    const saved: Array<{ clientId: string; cacheSeconds: number; redirectUris: string[] }> = [];
    const store = fakeStore({
      saveClient: async input => {
        saved.push({
          clientId: input.clientId,
          cacheSeconds: input.cacheSeconds,
          redirectUris: input.metadata.redirect_uris,
        });
        return {
          status: 'active',
          record: {
            clientId: input.clientId,
            name: input.metadata.client_name,
            redirectUris: input.metadata.redirect_uris,
            authorizationCode: true,
            deviceGrant: false,
          },
          etag: null,
          cacheSeconds: input.cacheSeconds,
          fetchedAt: new Date(1_700_000_000_000).toISOString(),
          fresh: true,
        };
      },
    });

    const response = await handleClientRegistration(
      registerRequest({
        client_name: 'My Local MCP',
        redirect_uris: [
          'http://127.0.0.1:19876/mcp/oauth/callback',
          'http://localhost:3000/callback',
          'http://[::1]:8080/cb',
          'http://localhost:3000/callback',
        ],
        grant_types: ['authorization_code', 'refresh_token'],
        ignored_extra_field: 'dropped',
      }),
      {
        store: store.access,
        budget: clientRegistrationBudget(),
        now: () => 1_700_000_000_500,
        registerRetryAfter: () => null,
      }
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const json = (await response.json()) as Record<string, unknown>;
    expect(isDynamicThirdPartyClientId(String(json['client_id']))).toBe(true);
    expect(json).toMatchObject({
      client_id_issued_at: 1_700_000_000,
      client_name: 'My Local MCP',
      redirect_uris: [
        'http://127.0.0.1:19876/mcp/oauth/callback',
        'http://localhost:3000/callback',
        'http://[::1]:8080/cb',
      ],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
    expect(json).not.toHaveProperty('client_secret');
    expect(json).not.toHaveProperty('ignored_extra_field');
    expect(saved).toEqual([
      {
        clientId: String(json['client_id']),
        cacheSeconds: 300,
        redirectUris: [
          'http://127.0.0.1:19876/mcp/oauth/callback',
          'http://localhost:3000/callback',
          'http://[::1]:8080/cb',
        ],
      },
    ]);

    const minimal = await handleClientRegistration(
      registerRequest({ redirect_uris: ['http://127.0.0.1:49152/callback'] }),
      {
        store: store.access,
        budget: clientRegistrationBudget(),
        now: () => 1_700_000_000_000,
        registerRetryAfter: () => null,
      }
    );
    expect(minimal.status).toBe(201);
    expect(await minimal.json()).toMatchObject({
      client_name: 'Local app',
      grant_types: ['authorization_code'],
    });
  });

  it('rejects non-loopback redirects with invalid_redirect_uri and invalid metadata with invalid_client_metadata', async () => {
    const saveClient = vi.fn();
    const store = fakeStore({ saveClient });
    const deps = {
      store: store.access,
      budget: clientRegistrationBudget(100),
      registerRetryAfter: () => null,
    };

    for (const badRedirects of [
      undefined,
      [],
      ['https://evil.example.com/callback'],
      ['https://127.0.0.1/callback'],
      ['http://example.com/callback'],
      ['myapp://oauth/callback'],
      ['javascript:alert(1)'],
      ['http://127.0.0.1:3000/callback#frag'],
      ['http://user:pass@127.0.0.1:3000/callback'],
      ['http://127.0.0.1:3000/callback', 'https://evil.example.com/callback'],
      Array.from(
        { length: DCR_MAX_REDIRECT_URIS + 1 },
        (_, idx) => `http://127.0.0.1:${3000 + idx}/cb`
      ),
      [`http://127.0.0.1:3000/${'a'.repeat(DCR_MAX_REDIRECT_URI_LENGTH)}`],
    ]) {
      const res = await handleClientRegistration(
        registerRequest(
          badRedirects === undefined ? { client_name: 'Bad' } : { redirect_uris: badRedirects }
        ),
        deps
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_redirect_uri' });
    }

    for (const badBody of [
      {
        redirect_uris: ['http://127.0.0.1:3000/cb'],
        token_endpoint_auth_method: 'client_secret_basic',
      },
      { redirect_uris: ['http://127.0.0.1:3000/cb'], client_secret: 'secret' },
      { redirect_uris: ['http://127.0.0.1:3000/cb'], client_secret_expires_at: 0 },
      {
        redirect_uris: ['http://127.0.0.1:3000/cb'],
        grant_types: [UTS_GRANT_TYPES.deviceCode],
      },
      {
        redirect_uris: ['http://127.0.0.1:3000/cb'],
        grant_types: ['client_credentials'],
      },
      {
        redirect_uris: ['http://127.0.0.1:3000/cb'],
        grant_types: ['refresh_token'],
      },
      { redirect_uris: ['http://127.0.0.1:3000/cb'], response_types: ['token'] },
      { redirect_uris: ['http://127.0.0.1:3000/cb'], client_name: '' },
      { redirect_uris: ['http://127.0.0.1:3000/cb'], client_name: 'bad\u0000name' },
    ]) {
      const res = await handleClientRegistration(registerRequest(badBody), deps);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_client_metadata' });
    }

    const wrongMethod = await handleClientRegistration(
      registerRequest('', { method: 'GET' }),
      deps
    );
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('Allow')).toBe('POST');

    const wrongType = await handleClientRegistration(
      registerRequest(
        { redirect_uris: ['http://127.0.0.1:3000/cb'] },
        { contentType: 'text/plain' }
      ),
      deps
    );
    expect(wrongType.status).toBe(400);
    expect(await wrongType.json()).toMatchObject({ error: 'invalid_client_metadata' });

    const oversized = await handleClientRegistration(
      registerRequest(
        JSON.stringify({ redirect_uris: ['http://127.0.0.1:3000/cb'], pad: 'x'.repeat(9000) })
      ),
      deps
    );
    expect(oversized.status).toBe(400);
    expect(await oversized.json()).toMatchObject({ error: 'invalid_client_metadata' });

    expect(saveClient).not.toHaveBeenCalled();
  });

  it('enforces per-network and isolate-wide budgets before DB writes and maps retryable store errors to 503', async () => {
    const saveClient = vi.fn();
    const budget = clientRegistrationBudget(2);
    const limited = await handleClientRegistration(
      registerRequest({ redirect_uris: ['http://127.0.0.1:3000/cb'] }),
      { store: fakeStore({ saveClient }).access, budget, registerRetryAfter: () => 42 }
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('42');
    expect(saveClient).not.toHaveBeenCalled();

    // Rotating IPs still hit the isolate-wide registration budget (limit = 2).
    const okStore = fakeStore({
      saveClient: async input => ({
        status: 'active',
        record: {
          clientId: input.clientId,
          name: input.metadata.client_name,
          redirectUris: input.metadata.redirect_uris,
          authorizationCode: true,
          deviceGrant: false,
        },
        etag: null,
        cacheSeconds: input.cacheSeconds,
        fetchedAt: new Date(1_700_000_000_000).toISOString(),
        fresh: true,
      }),
    });
    const perNetworkSpy = vi.fn(() => null);
    for (const ip of ['198.51.100.1', '203.0.113.2']) {
      const ok = await handleClientRegistration(
        registerRequest({ redirect_uris: ['http://127.0.0.1:3000/cb'] }, { ip }),
        {
          store: okStore.access,
          budget,
          now: () => 1_700_000_000_000,
          registerRetryAfter: perNetworkSpy,
        }
      );
      expect(ok.status).toBe(201);
    }
    const spent = await handleClientRegistration(
      registerRequest({ redirect_uris: ['http://127.0.0.1:3000/cb'] }, { ip: '192.0.2.3' }),
      {
        store: okStore.access,
        budget,
        now: () => 1_700_000_000_500,
        registerRetryAfter: perNetworkSpy,
      }
    );
    expect(spent.status).toBe(429);
    expect(spent.headers.get('Retry-After')).toBe('60');
    // Peeking the spent isolate budget must not burn the caller's per-network bucket.
    expect(perNetworkSpy).toHaveBeenCalledTimes(2);

    const retryable = await handleClientRegistration(
      registerRequest({ redirect_uris: ['http://127.0.0.1:3000/cb'] }),
      {
        store: fakeStore({
          saveClient: async () => {
            throw storeFailure('retryable');
          },
        }).access,
        budget: clientRegistrationBudget(),
        registerRetryAfter: () => null,
      }
    );
    expect(retryable.status).toBe(503);
  });

  it('resolves active dynamic clients without HTTP fetch even past cache_expires_at, and refuses missing/blocked/Kilo-host CIMD IDs', async () => {
    const dcrId = `${UTS_DYNAMIC_THIRD_PARTY_CLIENT_ID_PREFIX}11111111-2222-4333-8444-555555555555`;
    const fetcher = vi.fn(async () => new Response('should never fetch', { status: 500 }));
    const staleActive: CachedClient = {
      status: 'active',
      record: {
        clientId: dcrId,
        name: 'Local MCP',
        redirectUris: ['http://127.0.0.1:19876/mcp/oauth/callback'],
        authorizationCode: true,
        deviceGrant: false,
      },
      etag: null,
      cacheSeconds: 300,
      fetchedAt: new Date(0).toISOString(),
      fresh: false,
    };

    const resolveActive = thirdPartyClients({
      store: fakeStore({ readClient: async () => staleActive }).access,
      fetcher,
      now: () => 1_000_000,
      failures: new Map(),
      fetchRetryAfter: () => null,
      budget: clientMetadataFetchBudget(),
      publish: recordingPublisher().publish,
    });
    expect(await resolveActive(dcrId, '198.51.100.10')).toEqual({
      kind: 'client',
      client: staleActive.record,
    });
    expect(fetcher).not.toHaveBeenCalled();

    const resolveMissing = thirdPartyClients({
      store: fakeStore({ readClient: async () => null }).access,
      fetcher,
      now: () => 1_000_000,
      failures: new Map(),
      fetchRetryAfter: () => null,
      budget: clientMetadataFetchBudget(),
      publish: recordingPublisher().publish,
    });
    expect(await resolveMissing(dcrId, '198.51.100.10')).toEqual({
      kind: 'refused',
      reason: 'registration unavailable',
    });
    expect(publicUnknownClientDescription(dcrId)).toBe('unknown client');
    expect(fetcher).not.toHaveBeenCalled();

    // External Kilo-domain CIMD URLs remain blocked.
    expect(
      await resolveMissing('https://kilo.ai/docs/oauth/kilo/client.json', '198.51.100.10')
    ).toEqual({
      kind: 'refused',
      reason: 'client id names a Kilo host',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('authorizes MCP scopes for dynamic clients with ephemeral loopback ports and labels them unverified on the consent page', async () => {
    const dcrId = `${UTS_DYNAMIC_THIRD_PARTY_CLIENT_ID_PREFIX}aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`;
    const record = {
      clientId: dcrId,
      name: 'Local Harness',
      redirectUris: ['http://127.0.0.1:19876/mcp/oauth/callback'],
      authorizationCode: true,
      deviceGrant: false,
    };
    const store = fakeStore({
      findConsent: async () => null,
      hasFreshGateStepUp: async () => true,
    });
    const step = consentStep(
      {
        config,
        thirdParty: store.access,
        scopes: testScopes,
      },
      noSignInMethods
    );
    const pending: PendingAuthorization = {
      client: { kind: 'third_party', clientId: dcrId, name: record.name, redirectKind: 'loopback' },
      redirectUri: 'http://127.0.0.1:49999/mcp/oauth/callback',
      scopes: [KILO_MCP_CATALOG_INVOKE_SCOPE, KILO_MCP_CATALOG_READ_SCOPE],
      audiences: ['kilo-mcp'],
      orgHint: null,
    };
    const handed = await step(
      new Request(`${ORIGIN}/authorize?client_id=${encodeURIComponent(dcrId)}`),
      pending,
      session
    );
    expect(handed.status).toBe('interaction');
    if (handed.status === 'interaction') {
      const html = await handed.response.text();
      expect(html).toContain('Unverified local app (dynamically registered)');
      expect(html).toContain('registered without domain verification');
      expect(html).not.toContain('<dt>Registered at</dt>');
      expect(html).toContain(dcrId);
    }

    // confirmAppPage and appsPage also display the unverified local app warning for dynamic clients.
    const confirmHtml = await confirmAppPage({
      appName: record.name,
      redirectUri: 'http://127.0.0.1:49999/mcp/oauth/callback',
      clientId: dcrId,
      scopes: [KILO_MCP_CATALOG_READ_SCOPE],
      confirmation: 'confirm-token',
    }).text();
    expect(confirmHtml).toContain(
      'Unverified local app (dynamically registered without domain verification)'
    );
    expect(confirmHtml).not.toContain('Registered at');

    const appsHtml = await appsPage(
      [
        {
          consentId: CONSENT_ID,
          clientId: dcrId,
          clientName: record.name,
          orgId: null,
          grantedAt: new Date(1_700_000_000_000),
          lines: [KILO_MCP_CATALOG_CONSENT_TEXT],
        },
      ],
      null
    ).text();
    expect(appsHtml).toContain('(unverified local app)');

    // Verify /authorize admits ephemeral loopback port and MCP scopes for the dynamic client.
    const authRes = await handleAuthorize(
      new Request(
        `${ORIGIN}/authorize?${new URLSearchParams({
          response_type: 'code',
          client_id: dcrId,
          redirect_uri: 'http://127.0.0.1:49999/mcp/oauth/callback',
          scope: `${KILO_MCP_CATALOG_READ_SCOPE} ${KILO_MCP_CATALOG_INVOKE_SCOPE}`,
          code_challenge: 'a'.repeat(43),
          code_challenge_method: 'S256',
          state: 'st-1',
        }).toString()}`
      ),
      {
        ...oauthDeps(fakeGrants().access),
        attestation: { kind: 'refused' as const, problems: [] },
        clients: async id =>
          id === dcrId
            ? { kind: 'client', client: record }
            : { kind: 'refused', reason: 'unknown' },
        handoff: async () => ({
          status: 'interaction',
          response: new Response('consent-shown', { status: 200 }),
        }),
      }
    );
    expect(authRes.status).toBe(200);
    expect(await authRes.text()).toBe('consent-shown');

    // Device grant is refused for dynamic clients.
    const deviceRes = await handleDeviceAuthorization(
      new Request(`${ORIGIN}/device_authorization`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: dcrId,
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
        }),
      }),
      {
        ...deviceDeps(fakeSignIn().deps),
        thirdParty: {
          clients: async () => ({ kind: 'client', client: record }),
          store: store.access,
        },
      }
    );
    expect(deviceRes.status).toBe(400);
    expect(await deviceRes.json()).toMatchObject({ error: 'unauthorized_client' });
  });

  it('renders RFC 9396 authorization_details on the third-party device approval page and binds them into the page proof', async () => {
    const deviceClient = {
      ...metadataDocument,
      client_name: 'Terminal MCP',
      grant_types: [UTS_GRANT_TYPES.deviceCode],
      redirect_uris: [],
    };
    const renderWithDetails = async (
      authorizationDetails: Array<{
        type: 'kilo_mcp_tool';
        server: string;
        actions: string[];
        repo?: string;
        max_usd?: number;
      }>
    ) => {
      const signIn = fakeSignIn({
        readDeviceCode: async () => ({
          outcome: 'pending_third_party',
          accountId: session.accountId,
          deviceCodeId: '11111111-1111-4111-8111-111111111111',
          accountEmail: 'device-user@example.test',
          clientId: CLIENT_ID,
          scopes: [KILO_MCP_CATALOG_INVOKE_SCOPE],
          authorizationDetails,
          createdAt: new Date(1_700_000_000_000),
          expiresAt: new Date(1_700_000_600_000),
          userAgent: 'TestCLI/1.0',
          country: null,
          city: null,
          recent: true,
          sso: false,
          hasPasskey: true,
          hasFreshStepUp: false,
          sessionId: '9f0a1f5e-6f5e-4f5e-8f5e-000000000001',
        }),
      });
      const store = fakeStore({
        readClient: async () => null,
        saveClient: async ({ metadata }) => ({
          ...activeClient(true),
          record: {
            ...activeClient(true).record,
            name: metadata.client_name,
            deviceGrant: metadata.grant_types?.includes(UTS_GRANT_TYPES.deviceCode) ?? false,
          },
        }),
        consentOrganizations: async () => [],
      });
      const deps = {
        ...deviceDeps(signIn.deps),
        thirdParty: {
          clients: thirdPartyClients(
            resolverDeps(store.access, async () => Response.json(deviceClient))
          ),
          store: store.access,
        },
      };
      const response = await handleDevicePage(
        pageForm('/device', { user_code: 'BCDF-GHJK' }, { cookie: COOKIE }),
        deps
      );
      expect(response.status).toBe(200);
      return response.text();
    };

    const htmlA = await renderWithDetails([
      {
        type: 'kilo_mcp_tool',
        server: 'github',
        actions: ['read'],
        repo: 'Kilo-Org/cloud',
        max_usd: 5,
      },
    ]);
    expect(htmlA).toContain('How the app says it will use this access');
    expect(htmlA).toContain('id="device-authorization-details"');
    expect(htmlA).toContain('github');
    expect(htmlA).toContain('Kilo-Org/cloud');

    const htmlB = await renderWithDetails([
      {
        type: 'kilo_mcp_tool',
        server: 'linear',
        actions: ['write'],
      },
    ]);
    const bindingOf = (html: string) => {
      const match = /data-page-binding="([^"]+)"/.exec(html);
      expect(match).not.toBeNull();
      return match![1];
    };
    expect(bindingOf(htmlA)).not.toBe(bindingOf(htmlB));
  });
});
