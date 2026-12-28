import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_ENDPOINTS,
  utsScopeEntry,
  type UtsOrgsListResponse,
} from '@kilocode/uts-contracts';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createIdentityStoreSession,
  IdentityStore,
  type IdentityStoreSession,
  type WaitUntil,
} from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { DeviceDeps } from '../../src/signin/device/authorization';
import { approvalSession, newTypedContinuation } from '../../src/signin/device/continuation';
import { importUserCodeKey } from '../../src/signin/device/user-code';
import { handleDevicePage } from '../../src/signin/device/verification';
import type { SignInDeps } from '../../src/signin/deps';
import type { SignInMethods } from '../../src/signin/flows';
import { readSignInConfig } from '../../src/signin/providers/config';
import type { ProviderSignInAccess, ProviderSignInStore } from '../../src/signin/providers/store';
import {
  identityStoreSignIn,
  type DeviceCodeRead,
  type DeviceEntrySession,
  type SignInAccess,
  type SignInStore,
} from '../../src/signin/store';
import type { OrgsDirectory } from '../../src/sso-authority/ports';
import {
  thirdPartyClients,
  type ThirdPartyClients,
  type ThirdPartyClientsDeps,
} from '../../src/third-party/clients';
import {
  CLIENT_ID_MISMATCH_REASON,
  clientMetadataFetchBudget,
  type MetadataFetcher,
} from '../../src/third-party/metadata';
import {
  thirdPartyAccess,
  type CachedClient,
  type ThirdPartyAccess,
  type ThirdPartyClientRecord,
  type ThirdPartyStore,
} from '../../src/third-party/store';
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
const COOKIE = 'C'.repeat(43);
const USER_CODE_SECRET = 'A'.repeat(43);
const CODE = 'BCDFGHJK';
const DEVICE_CODE_ID = '7c1e7f1e-6a4e-4d4e-9c1e-000000000001';
const SESSION_ID = '9f0a1f5e-6f5e-4f5e-8f5e-000000000001';
const ACCOUNT_ID = 'oauth/connection-reuse-user';
const ORGANIZATION = '3f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const THIRD_PARTY_CLIENT = 'https://client.example.com/oauth/client.json';

type QueryHarness = {
  clientId: number;
  text: string;
  values: readonly unknown[];
};

const FRESH_THIRD_PARTY_CLIENT_ROW = [
  'active',
  'Example',
  ['https://client.example.com/callback'],
  null,
  null,
  '"v1"',
  '2026-01-01 00:00:00+00',
  true,
  true,
  3600,
  true,
];

let clients: { id: number; ended: boolean }[] = [];
let queries: QueryHarness[] = [];
let nextClientId = 0;
let rowsForQuery: (
  query: Omit<QueryHarness, 'clientId'>,
  inTransaction: boolean
) => unknown[] | Promise<unknown[]> = () => [];

function defaultRowsForQuery(query: Omit<QueryHarness, 'clientId'>): unknown[] {
  if (query.text.includes('from "uts"."third_party_clients"')) {
    return [FRESH_THIRD_PARTY_CLIENT_ROW];
  }
  return [];
}

function queryParts(arg: unknown, values?: readonly unknown[]): Omit<QueryHarness, 'clientId'> {
  if (typeof arg === 'string') return { text: arg, values: values ?? [] };
  const query = arg as { text?: string; values?: readonly unknown[] };
  return { text: query.text ?? '', values: query.values ?? values ?? [] };
}

function resetPgState(): void {
  clients = [];
  queries = [];
  nextClientId = 0;
  rowsForQuery = defaultRowsForQuery;
}

function waitUntilCollector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

async function drain(promises: Promise<unknown>[]): Promise<void> {
  while (promises.length > 0) {
    const batch = promises.splice(0);
    await Promise.all(batch);
  }
}

async function probe(store: IdentityStore, label: string): Promise<void> {
  await store.rows({ text: `SELECT '${label}'`, values: [] }, z.object({}));
}

beforeEach(() => {
  resetPgState();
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
  let inTransaction = false;
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async function (
    this: pg.Client,
    arg: unknown,
    values?: readonly unknown[]
  ) {
    const clientId = (this as unknown as { connectionId?: number }).connectionId ?? 0;
    const query = queryParts(arg, values);
    queries.push({ clientId, ...query });
    if (query.text === 'COMMIT' || query.text === 'ROLLBACK') {
      inTransaction = false;
      return { command: query.text, rowCount: 0, rows: [], fields: [] };
    }
    const began = /^\s*BEGIN\b/i.test(query.text);
    const transactionActive = inTransaction || began;
    if (began) inTransaction = true;
    const rows = await rowsForQuery(query, transactionActive);
    return {
      command: 'SELECT',
      rowCount: rows.length,
      rows,
      fields: [],
    };
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function signInAccessFor(
  session: IdentityStoreSession,
  implementation: Partial<SignInStore>,
  label = 'signin'
): SignInAccess {
  const store = implementation as unknown as SignInStore;
  return work =>
    session.access(async identityStore => {
      await probe(identityStore, label);
      return await work(store);
    });
}

function methodsStoreFor(
  session: IdentityStoreSession,
  startFlow: ProviderSignInStore['startFlow']
): ProviderSignInAccess {
  return work =>
    session.access(async identityStore => {
      await probe(identityStore, 'methods');
      return await work({ startFlow } as unknown as ProviderSignInStore);
    });
}

const pendingDevice = {
  deviceCodeId: DEVICE_CODE_ID,
  accountId: ACCOUNT_ID,
  accountEmail: 'user@example.test',
  clientId: THIRD_PARTY_CLIENT,
  scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
  createdAt: new Date('2026-11-26T10:00:00Z'),
  expiresAt: new Date('2026-11-26T10:10:00Z'),
  userAgent: null,
  country: null,
  city: null,
  recent: true,
  sso: false,
  hasPasskey: true,
  hasFreshStepUp: false,
  sessionId: SESSION_ID,
} satisfies Omit<Extract<DeviceCodeRead, { outcome: 'pending' }>, 'outcome'>;

const thirdPartyPending: DeviceCodeRead = {
  ...pendingDevice,
  outcome: 'pending_third_party',
};

const entrySession: DeviceEntrySession = {
  accountId: ACCOUNT_ID,
  sessionId: SESSION_ID,
  accountEmail: 'user@example.test',
  recent: true,
  sso: false,
  approval: null,
};

function deviceDepsFor(
  session: IdentityStoreSession,
  context: WaitUntil,
  overrides: {
    signIn?: Partial<SignInStore>;
    methods?: SignInMethods;
    clients?: ThirdPartyClients;
  } = {}
): DeviceDeps {
  const orgs = async (): Promise<{ outcome: 'ok'; organizations: [] }> => ({
    outcome: 'ok',
    organizations: [],
  });
  const thirdParty = thirdPartyAccess('unused', context, orgs, null, session);
  const clients: ThirdPartyClients =
    overrides.clients ??
    thirdPartyClients({
      store: thirdParty,
      fetcher: async () => {
        throw new Error('unexpected client metadata fetch');
      },
      now: () => 1_000_000,
      failures: new Map(),
      fetchRetryAfter: () => null,
      budget: clientMetadataFetchBudget(),
      publish: async () => 'published',
      releaseStore: () => session.release(),
    });
  const signIn = overrides.signIn ?? {
    readDeviceCode: async () => thirdPartyPending,
  };
  const settings = readSignInConfig(signInInput({}), config);
  const methods: SignInMethods =
    overrides.methods ??
    ({
      config,
      settings,
      store: async () => {
        throw new Error('unexpected sign-in method store call');
      },
      email: { status: 'off' },
    } satisfies SignInMethods);
  const signInDeps: SignInDeps = {
    config,
    signIn: signInAccessFor(session, signIn),
    methods,
    withStoreScope: work => session.scope(work),
    releaseStore: () => session.release(),
  };
  return {
    ...signInDeps,
    userCodeSecret: USER_CODE_SECRET,
    scopes: utsScopeEntry,
    thirdParty: {
      clients,
      store: thirdParty,
    },
  };
}

function postDevice(fields: Record<string, string>, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}/device`, {
    method: 'POST',
    body: new URLSearchParams(fields).toString(),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: ORIGIN,
      Cookie: `__Host-uts_session=${COOKIE}`,
      ...headers,
    },
  });
}

describe('/device verification identity-store connection reuse', () => {
  it('shares one pg.Client across a third-party device lookup', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const response = await handleDevicePage(
      postDevice({ user_code: 'BCDF-GHJK' }),
      deviceDepsFor(session, context)
    );
    expect(response.status).toBe(200);
    expect(clients).toHaveLength(1);
    expect(queries.length).toBeGreaterThanOrEqual(3);
    expect(queries.every(query => query.clientId === 1)).toBe(true);
    expect(queries.map(query => query.text)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("'signin'"),
        expect.stringContaining('"third_party_clients"'),
        expect.stringContaining('"third_party_consents"'),
      ])
    );

    await drain(promises);
    expect(clients).toEqual([{ id: 1, ended: true }]);
  });

  it('shares one pg.Client across a typed continuation GET /device', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const key = await importUserCodeKey(USER_CODE_SECRET);
    const continuation = await newTypedContinuation(key, {
      accountId: ACCOUNT_ID,
      deviceCodeId: DEVICE_CODE_ID,
      normalized: CODE,
    });
    const flow = new URL(continuation.location, config.endpoints.issuer).searchParams.get('flow');
    if (flow === null) throw new Error('expected a typed continuation flow id');
    const continuationCookie = continuation.cookie.split(';')[0] ?? '';
    const request = new Request(`${ORIGIN}/device?flow=${flow}`, {
      headers: {
        Cookie: `__Host-uts_session=${COOKIE}; ${continuationCookie}`,
      },
    });
    const response = await handleDevicePage(
      request,
      deviceDepsFor(session, context, {
        signIn: {
          readDeviceEntrySession: async () => entrySession,
          readDeviceCode: async () => ({
            ...pendingDevice,
            outcome: 'pending',
            clientId: 'kilo-cli',
          }),
        },
      })
    );
    expect(response.status).toBe(200);
    expect(queries.filter(query => query.text.includes("'signin'"))).toHaveLength(2);
    expect(clients).toHaveLength(1);
    expect(queries.every(query => query.clientId === 1)).toBe(true);

    await drain(promises);
    expect(clients).toEqual([{ id: 1, ended: true }]);
  });

  it('shares one pg.Client across an organization SSO start', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const organizationRead: DeviceCodeRead = {
      ...pendingDevice,
      outcome: 'pending',
      clientId: 'kilo-cli',
      organization: {
        id: ORGANIZATION,
        name: 'Acme',
        member: true,
        roleDenied: false,
        ssoRequired: true,
        eligible: false,
        canStartSso: true,
      },
    };
    const methods: SignInMethods = {
      config,
      settings: readSignInConfig(
        signInInput({ SIGNIN_WORKOS_CLIENT_ID: 'client_workos', SIGNIN_WORKOS_API_KEY: 'sk_test' }),
        config
      ),
      store: methodsStoreFor(session, async () => ({
        outcome: 'started',
        workosConnectionId: 'conn_1',
      })),
      email: { status: 'off' },
      ssoStartAvailable: async () => true,
    };
    const response = await handleDevicePage(
      postDevice(
        {
          user_code: 'BCDF-GHJK',
          sso_org: '1',
          approval_session: await approvalSession(COOKIE),
        },
        {
          'Sec-Fetch-Site': 'same-origin',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
        }
      ),
      deviceDepsFor(session, context, {
        signIn: { readDeviceCode: async () => organizationRead },
        methods,
      })
    );
    expect(response.status).toBe(200);
    expect(queries).toHaveLength(2);
    expect(queries.every(query => query.clientId === 1)).toBe(true);
    expect(queries.map(query => query.text)).toEqual([
      expect.stringContaining("'signin'"),
      expect.stringContaining("'methods'"),
    ]);

    await drain(promises);
    expect(clients).toEqual([{ id: 1, ended: true }]);
  });

  it('opens no identity-store connection on early exits', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const deps = deviceDepsFor(session, context, {
      signIn: {
        readDeviceEntrySession: async () => {
          throw new Error('unexpected store call');
        },
        readDeviceCode: async () => {
          throw new Error('unexpected store call');
        },
      },
    });

    const missingCookie = await handleDevicePage(
      new Request(`${ORIGIN}/device`, { headers: {} }),
      deps
    );
    expect(missingCookie.status).toBe(200);

    const queryLink = await handleDevicePage(
      new Request(`${ORIGIN}/device?user_code=BCDF-GHJK`, {
        headers: { 'Sec-Fetch-Site': 'same-origin' },
      }),
      deps
    );
    expect(queryLink.status).toBe(303);

    const malformed = await handleDevicePage(postDevice({ user_code: 'not-a-code' }), deps);
    expect(malformed.status).toBe(200);

    const crossOrigin = await handleDevicePage(
      postDevice({ user_code: 'BCDF-GHJK' }, { Origin: 'https://other.example' }),
      deps
    );
    expect(crossOrigin.status).toBe(403);

    expect(clients).toHaveLength(0);
    expect(queries).toHaveLength(0);
    await drain(promises);
  });

  it('releases the held connection before the SSO availability read on a code lookup', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    let endedAtSsoCall: boolean | undefined;
    const methods: SignInMethods = {
      config,
      settings: readSignInConfig(
        signInInput({ SIGNIN_WORKOS_CLIENT_ID: 'client_workos', SIGNIN_WORKOS_API_KEY: 'sk_test' }),
        config
      ),
      store: async () => {
        throw new Error('unexpected sign-in method store call');
      },
      email: { status: 'off' },
      ssoStartAvailable: async () => {
        endedAtSsoCall = clients[0]?.ended;
        return false;
      },
    };
    const response = await handleDevicePage(
      postDevice({ user_code: 'BCDF-GHJK', linked_code: 'BCDF-GHJK' }),
      deviceDepsFor(session, context, {
        signIn: {
          readDeviceCode: async () => ({
            ...pendingDevice,
            outcome: 'pending',
            clientId: 'kilo-cli',
            recent: false,
            sso: true,
            hasPasskey: false,
          }),
        },
        methods,
      })
    );
    expect(response.status).toBe(200);
    expect(endedAtSsoCall).toBe(true);
    expect(clients).toHaveLength(1);

    await drain(promises);
    expect(clients).toEqual([{ id: 1, ended: true }]);
  });

  it('releases the held connection before the SSO availability read on the entry page', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    let endedAtSsoCall: boolean | undefined;
    const methods: SignInMethods = {
      config,
      settings: readSignInConfig(
        signInInput({ SIGNIN_WORKOS_CLIENT_ID: 'client_workos', SIGNIN_WORKOS_API_KEY: 'sk_test' }),
        config
      ),
      store: async () => {
        throw new Error('unexpected sign-in method store call');
      },
      email: { status: 'off' },
      ssoStartAvailable: async () => {
        endedAtSsoCall = clients[0]?.ended;
        return false;
      },
    };
    const response = await handleDevicePage(
      new Request(`${ORIGIN}/device`, {
        headers: {
          Cookie: `__Host-uts_session=${COOKIE}`,
          'Sec-Fetch-Site': 'same-origin',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
        },
      }),
      deviceDepsFor(session, context, {
        signIn: {
          readDeviceEntrySession: async () => ({
            ...entrySession,
            recent: false,
            sso: true,
            approval: { hasPasskey: false, hasFreshStepUp: false },
          }),
        },
        methods,
      })
    );
    expect(response.status).toBe(200);
    expect(endedAtSsoCall).toBe(true);
    expect(clients).toHaveLength(1);

    await drain(promises);
    expect(clients).toEqual([{ id: 1, ended: true }]);
  });
});

describe('thirdPartyAccess request scope reuse', () => {
  it('reuses one pg.Client for sequential calls inside a request scope', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const access = thirdPartyAccess('unused', context, null, null, session);
    await session.scope(async () => {
      await access(store => store.readClient(THIRD_PARTY_CLIENT));
      await access(store => store.readClient(THIRD_PARTY_CLIENT));
    });
    expect(clients).toHaveLength(1);
    expect(queries).toHaveLength(2);
    expect(queries.every(query => query.clientId === 1)).toBe(true);
    await drain(promises);
    expect(clients).toEqual([{ id: 1, ended: true }]);
  });

  it('keeps a dedicated connection per call without a session', async () => {
    const { context, promises } = waitUntilCollector();
    const access = thirdPartyAccess('unused', context, null, null);
    await access(store => store.readClient(THIRD_PARTY_CLIENT));
    await access(store => store.readClient(THIRD_PARTY_CLIENT));
    expect(clients).toHaveLength(2);
    await drain(promises);
    expect(clients).toEqual([
      { id: 1, ended: true },
      { id: 2, ended: true },
    ]);
  });

  it('reuses one pg.Client for sequential statements in one call without a session', async () => {
    const { context, promises } = waitUntilCollector();
    const access = thirdPartyAccess('unused', context, null, null);
    await access(async store => {
      await store.readClient(THIRD_PARTY_CLIENT);
      await store.readClient(THIRD_PARTY_CLIENT);
    });
    expect(clients).toHaveLength(1);
    expect(queries).toHaveLength(2);
    expect(queries.every(query => query.clientId === 1)).toBe(true);
    await drain(promises);
    expect(clients).toEqual([{ id: 1, ended: true }]);
  });

  it('opens no pg.Client when a thirdPartyAccess call executes no database statement', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const withSession = thirdPartyAccess('unused', context, null, null, session);
    await session.scope(() =>
      withSession(store =>
        store.readConsentView({
          accountId: ACCOUNT_ID,
          clientId: THIRD_PARTY_CLIENT,
          browserSessionId: SESSION_ID,
          rpId: 'app.example.com',
          scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
          organizations: false,
          freshGateStepUp: false,
          passkey: false,
          exactConsentedOrganizations: false,
        })
      )
    );
    const withoutSession = thirdPartyAccess('unused', context, null, null);
    await expect(
      withoutSession(store => store.consentOrganizations(ACCOUNT_ID, THIRD_PARTY_CLIENT))
    ).rejects.toMatchObject({ failure: 'retryable' });
    expect(clients).toHaveLength(0);
    expect(queries).toHaveLength(0);
    await drain(promises);
  });

  it('overlaps the organization picker query with the directory and releases on query settlement', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const queryGate = deferred<void>();
    const orgsGate = deferred<UtsOrgsListResponse>();
    let directoryStarted = false;
    rowsForQuery = async query => {
      if (query.text.includes('third_party_consents')) await queryGate.promise;
      return defaultRowsForQuery(query);
    };
    const orgs: OrgsDirectory = () => {
      directoryStarted = true;
      return orgsGate.promise;
    };
    const access = thirdPartyAccess('unused', context, orgs, null, session);
    await session.scope(async () => {
      await access(store => store.readClient(THIRD_PARTY_CLIENT));
      const pending = access(store => store.consentOrganizations(ACCOUNT_ID, THIRD_PARTY_CLIENT));
      await flush();
      expect(directoryStarted).toBe(true);
      expect(clients[0]?.ended).toBe(false);
      queryGate.resolve();
      await flush();
      expect(clients[0]?.ended).toBe(true);
      orgsGate.resolve({ outcome: 'ok', organizations: [] });
      await expect(pending).resolves.toEqual([]);
    });
    expect(clients).toHaveLength(1);
    await drain(promises);
    expect(clients).toEqual([{ id: 1, ended: true }]);
  });

  it('overlaps the consent view query with the directory and releases on query settlement', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const queryGate = deferred<void>();
    const orgsGate = deferred<UtsOrgsListResponse>();
    let directoryStarted = false;
    rowsForQuery = async query => {
      if (query.text.includes('WITH gate AS')) await queryGate.promise;
      return defaultRowsForQuery(query);
    };
    const orgs: OrgsDirectory = () => {
      directoryStarted = true;
      return orgsGate.promise;
    };
    const access = thirdPartyAccess('unused', context, orgs, null, session);
    await session.scope(async () => {
      await access(store => store.readClient(THIRD_PARTY_CLIENT));
      const pending = access(store =>
        store.readConsentView({
          accountId: ACCOUNT_ID,
          clientId: THIRD_PARTY_CLIENT,
          browserSessionId: SESSION_ID,
          rpId: 'app.example.com',
          scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
          organizations: true,
          freshGateStepUp: false,
          passkey: true,
          exactConsentedOrganizations: false,
        })
      );
      await flush();
      expect(directoryStarted).toBe(true);
      expect(clients[0]?.ended).toBe(false);
      queryGate.resolve();
      await flush();
      expect(clients[0]?.ended).toBe(true);
      orgsGate.resolve({ outcome: 'ok', organizations: [] });
      const view = await pending;
      expect(view.organizations).toEqual([]);
    });
    expect(queries.filter(query => /WITH gate AS/i.test(query.text))).toHaveLength(1);
    expect(clients).toHaveLength(1);
    await drain(promises);
    expect(clients).toEqual([{ id: 1, ended: true }]);
  });
});

describe('identityStoreSignIn device code authority prefetch', () => {
  const entry = {
    userCodeHash: new Uint8Array(32).fill(1),
    sessionTokenHash: new Uint8Array(32).fill(2),
    clientIp: '198.51.100.7',
    rpId: 'app.example.com',
  };

  function store(): IdentityStore {
    return new IdentityStore(new pg.Client({ connectionString: 'unused' }));
  }

  it('skips deviceCodeAuthorityTarget when no active browser session exists', async () => {
    const signIn = identityStoreSignIn(store(), null);
    const read = await signIn.readDeviceCode(entry);
    expect(read).toEqual({ outcome: 'no_session' });
    const sessionTargetIndex = queries.findIndex(
      query =>
        query.text.includes('from "uts"."browser_sessions"') &&
        query.text.includes('"sso_connection_id"') &&
        !query.text.includes('"device_codes"')
    );
    expect(sessionTargetIndex).toBeGreaterThanOrEqual(0);
    expect(
      queries.some(
        query =>
          query.text.includes('from "uts"."device_codes"') &&
          query.text.includes('"browser_sessions"')
      )
    ).toBe(false);
    expect(queries.findIndex(query => query.text.startsWith('BEGIN'))).toBeGreaterThan(
      sessionTargetIndex
    );
  });

  it('resolves the active session connection alongside deviceCodeAuthorityTarget', async () => {
    let ssoCalls = 0;
    let ssoCallsWhenDeviceQueryResolved = -1;
    let deviceQueryStarted = false;
    let deviceQueryStartedDuringSso = false;
    const startedWaiters: (() => void)[] = [];
    const receivedSsoInputs: unknown[] = [];
    const freshSso = async (input: unknown) => {
      ssoCalls++;
      receivedSsoInputs.push(input);
      // The device query runs in parallel; give it a bounded turn to start, and record whether
      // it did before this callback resolved so sequential resolution in either order fails.
      await Promise.race([
        new Promise<void>(resolve => setTimeout(resolve, 25)),
        new Promise<void>(resolve => {
          if (deviceQueryStarted) resolve();
          else startedWaiters.push(resolve);
        }),
      ]);
      deviceQueryStartedDuringSso = deviceQueryStarted;
      return { outcome: 'not_found' as const };
    };
    rowsForQuery = (query, inTransaction) => {
      if (inTransaction) return [];
      if (
        query.text.includes('from "uts"."browser_sessions"') &&
        query.text.includes('"sso_connection_id"') &&
        !query.text.includes('"device_codes"')
      ) {
        return [[ACCOUNT_ID, 'conn_1']];
      }
      if (
        query.text.includes('from "uts"."device_codes"') &&
        query.text.includes('"browser_sessions"')
      ) {
        deviceQueryStarted = true;
        for (const resolve of startedWaiters.splice(0)) resolve();
        return new Promise(resolve => {
          setTimeout(() => {
            ssoCallsWhenDeviceQueryResolved = ssoCalls;
            resolve([]);
          }, 0);
        });
      }
      return [];
    };
    const signIn = identityStoreSignIn(store(), freshSso as never);
    const read = await signIn.readDeviceCode(entry);
    expect(read).toEqual({ outcome: 'no_session' });
    expect(
      queries.some(
        query =>
          query.text.includes('from "uts"."device_codes"') &&
          query.text.includes('"browser_sessions"')
      )
    ).toBe(true);
    expect(deviceQueryStartedDuringSso).toBe(true);
    expect(ssoCallsWhenDeviceQueryResolved).toBeGreaterThan(0);
    expect(receivedSsoInputs).toEqual([{ kind: 'connection', workosConnectionId: 'conn_1' }]);
  });
});

describe('third-party client resolution connection release', () => {
  const activeRecord: ThirdPartyClientRecord = {
    clientId: THIRD_PARTY_CLIENT,
    name: 'Example',
    redirectUris: ['https://client.example.com/callback'],
    authorizationCode: true,
    deviceGrant: false,
  };
  const activeClient = (fresh: boolean): Extract<CachedClient, { status: 'active' }> => ({
    status: 'active',
    record: activeRecord,
    etag: '"v1"',
    cacheSeconds: 3600,
    fetchedAt: '2026-01-01 00:00:00+00',
    fresh,
  });

  function depsFor(
    events: string[],
    handlers: Partial<ThirdPartyStore>,
    fetcher: MetadataFetcher
  ): ThirdPartyClientsDeps {
    const store: ThirdPartyAccess = work => work(handlers as unknown as ThirdPartyStore);
    return {
      store,
      fetcher,
      now: () => 1_000_000,
      failures: new Map(),
      fetchRetryAfter: () => null,
      budget: clientMetadataFetchBudget(),
      publish: async () => {
        events.push('publish');
        return 'published';
      },
      releaseStore: () => events.push('release'),
    };
  }

  it('keeps a fresh cached lookup connection without releasing it', async () => {
    const events: string[] = [];
    const response = await thirdPartyClients(
      depsFor(
        events,
        {
          readClient: async () => {
            events.push('readClient');
            return activeClient(true);
          },
        },
        async () => {
          throw new Error('unexpected fetch');
        }
      )
    )(THIRD_PARTY_CLIENT, null);
    expect(response.kind).toBe('client');
    expect(events).toEqual(['readClient']);
  });

  it('releases the store connection before fetching client metadata', async () => {
    const events: string[] = [];
    const fetcher: MetadataFetcher = async () => {
      events.push('fetch');
      return new Response(
        JSON.stringify({
          client_id: THIRD_PARTY_CLIENT,
          client_name: 'Example',
          redirect_uris: ['https://client.example.com/callback'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };
    const response = await thirdPartyClients(
      depsFor(
        events,
        {
          readClient: async () => {
            events.push('readClient');
            return activeClient(false);
          },
          saveClient: async () => {
            events.push('saveClient');
            return activeClient(true);
          },
        },
        fetcher
      )
    )(THIRD_PARTY_CLIENT, null);
    expect(response.kind).toBe('client');
    expect(events).toEqual(['readClient', 'release', 'fetch', 'saveClient']);
  });

  it('releases the request session connection before fetching a stale client document', async () => {
    const { context, promises } = waitUntilCollector();
    const session = createIdentityStoreSession('unused', context);
    const access = thirdPartyAccess('unused', context, null, null, session);
    rowsForQuery = (query, inTransaction) => {
      if (inTransaction && /update\s+"uts"\."third_party_clients"/i.test(query.text)) {
        return [{ fetched_at: '2026-01-01 00:00:00+00' }];
      }
      if (!inTransaction && query.text.includes('from "uts"."third_party_clients"')) {
        return [
          [
            'active',
            'Example',
            ['https://client.example.com/callback'],
            null,
            null,
            '"v1"',
            '2026-01-01 00:00:00+00',
            true,
            true,
            600,
            false,
          ],
        ];
      }
      return [];
    };
    let endedAtFetch: boolean | undefined;
    const resolveClient = thirdPartyClients({
      store: access,
      fetcher: async () => {
        endedAtFetch = clients[0]?.ended;
        return new Response(
          JSON.stringify({
            client_id: THIRD_PARTY_CLIENT,
            client_name: 'Example',
            redirect_uris: ['https://client.example.com/callback'],
            grant_types: ['authorization_code', 'urn:ietf:params:oauth:grant-type:device_code'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
      now: () => 1_000_000,
      failures: new Map(),
      fetchRetryAfter: () => null,
      budget: clientMetadataFetchBudget(),
      publish: async () => 'published',
      releaseStore: () => session.release(),
    });
    const resolved = await session.scope(() => resolveClient(THIRD_PARTY_CLIENT, null));
    expect(resolved.kind).toBe('client');
    expect(endedAtFetch).toBe(true);
    expect(clients).toHaveLength(2);
    await drain(promises);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('releases the store connection before publishing a mismatch revocation', async () => {
    const events: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetcher: MetadataFetcher = async () => {
      events.push('fetch');
      return new Response(
        JSON.stringify({
          client_id: 'https://client.example.com/other.json',
          client_name: 'Example',
          redirect_uris: ['https://client.example.com/callback'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };
    const response = await thirdPartyClients(
      depsFor(
        events,
        {
          readClient: async () => {
            events.push('readClient');
            return activeClient(false);
          },
          revokeClientFamilies: async () => {
            events.push('revokeClientFamilies');
            return [];
          },
        },
        fetcher
      )
    )(THIRD_PARTY_CLIENT, null);
    expect(response).toEqual({ kind: 'refused', reason: CLIENT_ID_MISMATCH_REASON });
    expect(events).toEqual([
      'readClient',
      'release',
      'fetch',
      'revokeClientFamilies',
      'release',
      'publish',
    ]);
    expect(warn).toHaveBeenCalled();
  });
});
