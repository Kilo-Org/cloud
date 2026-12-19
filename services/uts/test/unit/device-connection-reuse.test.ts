import {
  KILO_GATEWAY_PROFILE_READ_SCOPE,
  UTS_DEVICE_VERIFICATION_PATH,
  UTS_ENDPOINTS,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createIdentityStoreSession,
  type IdentityStore,
  type WaitUntil,
} from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import { readSignInConfig } from '../../src/signin/providers/config';
import type { DeviceDeps } from '../../src/signin/device/authorization';
import { approvalSession } from '../../src/signin/device/continuation';
import { handleDevicePage } from '../../src/signin/device/verification';
import type { SignInMethods } from '../../src/signin/flows';
import type { ProviderSignInStore } from '../../src/signin/providers/store';
import type {
  DeviceCodeRead,
  DeviceEntrySession,
  SignInAccess,
  SignInStore,
} from '../../src/signin/store';
import type { ThirdPartyClients } from '../../src/third-party/clients';
import type { ThirdPartyAccess, ThirdPartyStore } from '../../src/third-party/store';
import { randomCredential } from '../../src/token/credentials';
import { signInInput } from '../secrets-support';

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.example.com', origins: ['https://app.example.com'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const ORIGIN = new URL(config.endpoints.issuer).origin;
const DEVICE_URL = `${config.endpoints.issuer}${UTS_DEVICE_VERIFICATION_PATH}`;
const USER_CODE_SECRET = 'A'.repeat(43);

let clients: { id: number; ended: boolean }[] = [];
let events: string[] = [];
let nextClientId = 0;

function resetPgState(): void {
  clients = [];
  events = [];
  nextClientId = 0;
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

function ssoMethods(
  ssoStartAvailable: (domain: string) => Promise<boolean>,
  startFlow: () => Promise<{ outcome: 'started'; workosConnectionId: string }> = async () => ({
    outcome: 'started',
    workosConnectionId: 'conn_1',
  })
): SignInMethods {
  return {
    config,
    settings: readSignInConfig(
      signInInput({
        SIGNIN_WORKOS_CLIENT_ID: 'client_workos',
        SIGNIN_WORKOS_API_KEY: 'sk_test',
      }),
      config
    ),
    store: work => work({ startFlow } as unknown as ProviderSignInStore),
    email: { status: 'off' },
    ssoStartAvailable,
  };
}

async function probe(store: IdentityStore, label: string): Promise<void> {
  await store.rows({ text: `SELECT '${label}'`, values: [] }, z.object({}));
}

function countQueries(): Map<number, number> {
  const counts = new Map<number, number>();
  for (const query of queries) counts.set(query.clientId, (counts.get(query.clientId) ?? 0) + 1);
  return counts;
}

type QueryHarness = { clientId: number; text: string };
let queries: QueryHarness[] = [];

beforeEach(() => {
  resetPgState();
  queries = [];
  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
    const id = ++nextClientId;
    (this as unknown as { connectionId: number }).connectionId = id;
    clients.push({ id, ended: false });
    events.push(`connect:${id}`);
  });
  vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
    const id = (this as unknown as { connectionId?: number }).connectionId;
    const client = clients.find(entry => entry.id === id);
    if (client !== undefined) client.ended = true;
    events.push(`end:${id}`);
  });
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    arg: unknown
  ) {
    const clientId = (this as unknown as { connectionId?: number }).connectionId ?? 0;
    const text = typeof arg === 'string' ? arg : ((arg as { text?: string }).text ?? '');
    queries.push({ clientId, text });
    events.push(`query:${clientId}`);
    return Promise.resolve({ command: 'SELECT', rowCount: 0, rows: [], fields: [] });
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

type DeviceDepsOptions = {
  readDeviceCode?: () => Promise<DeviceCodeRead>;
  entrySession?: DeviceEntrySession | null;
  methods?: SignInMethods;
};

function deviceDepsFor(
  session: ReturnType<typeof createIdentityStoreSession>,
  options: DeviceDepsOptions = {}
): DeviceDeps {
  const signIn: SignInAccess = work =>
    session.access(async identityStore => {
      await probe(identityStore, 'device');
      const store = {
        readDeviceEntrySession: async () => options.entrySession ?? null,
        readDeviceCode: async () =>
          options.readDeviceCode?.() ?? {
            outcome: 'pending_third_party' as const,
            deviceCodeId: 'device-code-1',
            accountId: 'account-1',
            accountEmail: 'person@example.com',
            clientId: 'https://client.example.com/metadata.json',
            scopes: [KILO_GATEWAY_PROFILE_READ_SCOPE],
            createdAt: new Date('2026-12-19T00:00:00Z'),
            expiresAt: new Date('2026-12-19T00:10:00Z'),
            userAgent: null,
            country: null,
            city: null,
            recent: true,
            sso: false,
            hasPasskey: true,
            hasFreshStepUp: false,
            sessionId: '9f0a1f5e-6f5e-4f5e-8f5e-000000000001',
          },
      } as unknown as SignInStore;
      return await work(store);
    });
  const clientsForDevice: ThirdPartyClients = async clientId => ({
    kind: 'client',
    client: {
      clientId,
      name: 'Third-party app',
      redirectUris: [],
      authorizationCode: false,
      deviceGrant: true,
    },
  });
  const thirdPartyStore: ThirdPartyAccess = work =>
    session.access(async identityStore => {
      await probe(identityStore, 'third-party');
      const store = {
        consentOrganizations: async () => [],
      } as unknown as ThirdPartyStore;
      return await work(store);
    });
  const methods: SignInMethods = options.methods ?? {
    config,
    settings: readSignInConfig(signInInput({}), config),
    store: async () => {
      throw new Error('unexpected provider sign-in store call');
    },
    email: { status: 'off' },
  };
  return {
    config,
    signIn,
    methods,
    secretCrudChallenge: async () => null,
    userCodeSecret: USER_CODE_SECRET,
    scopes: utsScopeEntry,
    thirdParty: { clients: clientsForDevice, store: thirdPartyStore },
    withStoreScope: work => session.scope(work),
    releaseStore: () => session.release(),
  };
}

describe('GET/POST /device identity-store connection reuse', () => {
  it('reuses one connection for the code lookup and third-party organization picker', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const deps = deviceDepsFor(session);
    const body = new URLSearchParams({ user_code: 'BCDF-GHJK' });
    const request = new Request(DEVICE_URL, {
      method: 'POST',
      body: body.toString(),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: ORIGIN,
        Cookie: `__Host-uts_session=${randomCredential()}`,
        'CF-Connecting-IP': '198.51.100.10',
      },
    });

    const response = await handleDevicePage(request, deps);
    expect(response.status).toBe(200);
    expect(promises).toHaveLength(1);
    await drain(promises);

    expect(clients.map(client => client.id)).toEqual([1]);
    expect(queries.length).toBeGreaterThanOrEqual(2);
    expect([...countQueries().keys()]).toEqual([1]);
    expect(events).toContain('query:1');
    expect(queries.some(query => query.text === "SELECT 'device'")).toBe(true);
    expect(queries.some(query => query.text === "SELECT 'third-party'")).toBe(true);
    expect(clients[0]?.ended).toBe(true);
  });

  it('opens no connection for early-exit requests', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const deps = deviceDepsFor(session);

    const unauthenticated = await handleDevicePage(new Request(DEVICE_URL), deps);
    expect(unauthenticated.status).toBe(200);

    const notAllowed = await handleDevicePage(new Request(DEVICE_URL, { method: 'PUT' }), deps);
    expect(notAllowed.status).toBe(405);

    await drain(promises);
    expect(clients).toEqual([]);
    expect(queries).toEqual([]);
  });

  it('reuses and releases the connection for a GET entry page with a session', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const deps = deviceDepsFor(session, {
      entrySession: {
        accountId: 'account-1',
        sessionId: '9f0a1f5e-6f5e-4f5e-8f5e-000000000001',
        accountEmail: 'person@example.com',
        recent: true,
        sso: false,
        approval: null,
      },
    });

    const response = await handleDevicePage(
      new Request(DEVICE_URL, {
        headers: { Cookie: `__Host-uts_session=${randomCredential()}` },
      }),
      deps
    );
    expect(response.status).toBe(200);
    expect(promises).toHaveLength(1);
    await drain(promises);

    expect(clients.map(client => client.id)).toEqual([1]);
    expect(queries.some(query => query.text === "SELECT 'device'")).toBe(true);
    expect(clients[0]?.ended).toBe(true);
  });

  it('releases the connection before the stale-SSO availability check on GET', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const eventsAtStart: string[] = [];
    const checks: {
      step: 'available' | 'start';
      domain: string | null;
      clientEnded: boolean | undefined;
      endedEvent: boolean;
    }[] = [];
    const deps = deviceDepsFor(session, {
      entrySession: {
        accountId: 'account-1',
        sessionId: '9f0a1f5e-6f5e-4f5e-8f5e-000000000001',
        accountEmail: 'person@example.com',
        recent: false,
        sso: true,
        approval: { hasPasskey: false, hasFreshStepUp: false },
      },
      methods: ssoMethods(
        async domain => {
          eventsAtStart.push(`available:${domain}`);
          checks.push({
            step: 'available',
            domain,
            clientEnded: clients[0]?.ended,
            endedEvent: events.includes('end:1'),
          });
          return true;
        },
        async () => {
          events.push('start');
          checks.push({
            step: 'start',
            domain: null,
            clientEnded: clients[0]?.ended,
            endedEvent: events.includes('end:1'),
          });
          return { outcome: 'started', workosConnectionId: 'conn_1' };
        }
      ),
    });

    const response = await handleDevicePage(
      new Request(DEVICE_URL, {
        headers: {
          Cookie: `__Host-uts_session=${randomCredential()}`,
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
        },
      }),
      deps
    );
    expect(response.status).toBe(200);
    expect(eventsAtStart).toEqual(['available:example.com']);
    expect(checks).toEqual([
      { step: 'available', domain: 'example.com', clientEnded: true, endedEvent: true },
      { step: 'start', domain: null, clientEnded: true, endedEvent: true },
    ]);
    expect(events.indexOf('end:1')).toBeLessThan(events.indexOf('start'));
    expect(promises).toHaveLength(1);
    await drain(promises);
    expect(clients[0]?.ended).toBe(true);
  });

  it('releases the connection before the no-passkey SSO availability check on POST', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const checked: {
      domain: string;
      clientEnded: boolean | undefined;
      endedEvent: boolean;
    }[] = [];
    const deps = deviceDepsFor(session, {
      readDeviceCode: async () => ({
        outcome: 'pending_third_party',
        deviceCodeId: 'device-code-1',
        accountId: 'account-1',
        accountEmail: 'person@example.com',
        clientId: 'https://client.example.com/metadata.json',
        scopes: [KILO_GATEWAY_PROFILE_READ_SCOPE],
        createdAt: new Date('2026-12-19T00:00:00Z'),
        expiresAt: new Date('2026-12-19T00:10:00Z'),
        userAgent: null,
        country: null,
        city: null,
        recent: false,
        sso: true,
        hasPasskey: false,
        hasFreshStepUp: false,
        sessionId: '9f0a1f5e-6f5e-4f5e-8f5e-000000000001',
      }),
      methods: ssoMethods(async domain => {
        checked.push({
          domain,
          clientEnded: clients[0]?.ended,
          endedEvent: events.includes('end:1'),
        });
        return false;
      }),
    });

    const response = await handleDevicePage(
      new Request(DEVICE_URL, {
        method: 'POST',
        body: new URLSearchParams({ user_code: 'BCDF-GHJK' }).toString(),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: ORIGIN,
          Cookie: `__Host-uts_session=${randomCredential()}`,
          'CF-Connecting-IP': '198.51.100.11',
        },
      }),
      deps
    );
    expect(response.status).toBe(200);
    expect(checked).toEqual([{ domain: 'example.com', clientEnded: true, endedEvent: true }]);
    expect(promises).toHaveLength(1);
    await drain(promises);
    expect(clients[0]?.ended).toBe(true);
  });

  it('releases the connection before the organization SSO start on POST', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const cookie = randomCredential();
    const starts: { clientEnded: boolean | undefined; endedEvent: boolean }[] = [];
    const deps = deviceDepsFor(session, {
      readDeviceCode: async () => ({
        outcome: 'pending',
        deviceCodeId: 'device-code-1',
        accountId: 'account-1',
        accountEmail: 'person@example.com',
        clientId: 'kilo-cli',
        scopes: [KILO_GATEWAY_PROFILE_READ_SCOPE],
        createdAt: new Date('2026-12-19T00:00:00Z'),
        expiresAt: new Date('2026-12-19T00:10:00Z'),
        userAgent: null,
        country: null,
        city: null,
        recent: true,
        sso: false,
        hasPasskey: true,
        hasFreshStepUp: false,
        sessionId: '9f0a1f5e-6f5e-4f5e-8f5e-000000000001',
        organization: {
          id: '3f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b',
          name: 'Acme',
          member: true,
          roleDenied: false,
          ssoRequired: true,
          eligible: false,
          canStartSso: true,
        },
      }),
      methods: ssoMethods(
        async () => true,
        async () => {
          starts.push({
            clientEnded: clients[0]?.ended,
            endedEvent: events.includes('end:1'),
          });
          return { outcome: 'started', workosConnectionId: 'conn_1' };
        }
      ),
    });

    const response = await handleDevicePage(
      new Request(DEVICE_URL, {
        method: 'POST',
        body: new URLSearchParams({
          user_code: 'BCDF-GHJK',
          sso_org: '1',
          approval_session: await approvalSession(cookie),
        }).toString(),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: ORIGIN,
          Cookie: `__Host-uts_session=${cookie}`,
          'CF-Connecting-IP': '198.51.100.12',
        },
      }),
      deps
    );
    expect(response.status).toBe(200);
    expect(starts).toEqual([{ clientEnded: true, endedEvent: true }]);
    expect(promises).toHaveLength(1);
    await drain(promises);
    expect(clients[0]?.ended).toBe(true);
  });
});
