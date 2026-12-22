import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  KILO_API_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_ENDPOINTS,
  UTS_SERVICE_ACCOUNT_IDEMPOTENCY_KEY_HEADER,
  UtsIdempotencyKeySchema,
  deriveOrganizationServiceAccountId,
  resourceOriginOf,
  utsScopeEntry,
  type UtsOrgServiceAccountCreateResponse,
} from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { PendingAuthorization } from '../../src/oauth/authorize';
import { authorizationFormBinding } from '../../src/signin/requests';
import type { BrowserSession } from '../../src/signin/store';
import type { SignInMethods } from '../../src/signin/flows';
import { stsServiceAccountCreator } from '../../src/sso-authority/sts';
import { consentStep, type ConsentDeps } from '../../src/third-party/consent';
import type {
  GrantConsentResult,
  ThirdPartyAccess,
  ThirdPartyStore,
} from '../../src/third-party/store';

const ORG = deriveOrganizationServiceAccountId('seed-org-test', 'primary');
const OTHER_ORG = deriveOrganizationServiceAccountId('seed-org-test', 'secondary');
const USER = 'user-seed-1';
const NAME = 'Seed Automation Bot';
const KEY = 'seed-service-account-1';
const BROKER_PROOF = {
  key: 'synthetic-service-account-idempotency-test-key',
  caller: 'uts',
  environment: 'development',
} as const;

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'example.test', origins: ['https://example.test'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const binding = {
  mintTokens: async (request: { tokens: { audience: string; scope: string }[] }) => ({
    status: 'ok' as const,
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued' as const,
      audience,
      scope,
      token: 'seed-sts-token',
      jti: `seed-${scope}`,
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  }),
} as unknown as Parameters<typeof stsServiceAccountCreator>[0];

function creatorCall(
  input: Partial<{ idempotencyKey: string; name: string; organizationId: string }> = {}
): Promise<UtsOrgServiceAccountCreateResponse> {
  return stsServiceAccountCreator(binding, config, { waitUntil: () => undefined }, BROKER_PROOF, {
    timeoutMs: 80,
  })({
    appUserId: USER,
    organizationId: input.organizationId ?? ORG,
    name: input.name ?? NAME,
    idempotencyKey: input.idempotencyKey ?? KEY,
  });
}

type Fault = '429' | '502' | 'truncated' | 'timeout' | 'crash';

type StubAccount = {
  id: string;
  appUserId: string;
  organizationId: string;
  name: string;
  kiloUserId: string;
};

type StubState = {
  faults: Fault[];
  accounts: StubAccount[];
  byKey: Map<string, StubAccount>;
  requestCount: number;
  keys: (string | null)[];
  bodies: Record<string, unknown>[];
  invalidBodies: number;
};

type Stub = {
  address: { hostname: string; port: string };
  state: StubState;
  close(): Promise<void>;
};

async function readRequestBody(request: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of request) body += String(chunk);
  return body;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed) return;
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function startStub(): Promise<Stub> {
  const state: StubState = {
    faults: [],
    accounts: [],
    byKey: new Map(),
    requestCount: 0,
    keys: [],
    bodies: [],
    invalidBodies: 0,
  };
  let nextAccount = 0;

  const server: Server = createServer((request, response) => {
    void (async () => {
      state.requestCount += 1;
      const raw = await readRequestBody(request);
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        state.invalidBodies += 1;
        sendJson(response, 200, { outcome: 'invalid_name' });
        return;
      }
      state.bodies.push(body);
      const bodyKeys = Object.keys(body).sort();
      if (
        bodyKeys.join(',') !== 'appUserId,name,organizationId' ||
        typeof body.appUserId !== 'string' ||
        typeof body.organizationId !== 'string' ||
        typeof body.name !== 'string'
      ) {
        state.invalidBodies += 1;
        sendJson(response, 200, { outcome: 'invalid_name' });
        return;
      }

      const rawKey = request.headers[UTS_SERVICE_ACCOUNT_IDEMPOTENCY_KEY_HEADER];
      const key = Array.isArray(rawKey) ? rawKey.join(',') : (rawKey ?? null);
      state.keys.push(key);
      const organizationId = body.organizationId.toLowerCase();
      const mapKey = key === null ? null : `${organizationId}:${key}`;
      const existing = mapKey === null ? undefined : state.byKey.get(mapKey);
      let account: StubAccount;
      if (existing !== undefined) {
        if (
          existing.appUserId !== body.appUserId ||
          existing.name !== body.name.trim() ||
          existing.organizationId !== organizationId
        ) {
          sendJson(response, 200, { outcome: 'forbidden' });
          return;
        }
        account = existing;
      } else {
        nextAccount += 1;
        const id = `seed-service-account-${nextAccount}`;
        account = {
          id,
          appUserId: body.appUserId,
          organizationId,
          name: body.name.trim(),
          kiloUserId: `bot-sa-${id}`,
        };
        state.accounts.push(account);
        if (mapKey !== null) state.byKey.set(mapKey, account);
      }

      const fault = state.faults.shift();
      if (fault === '429' || fault === '502') {
        sendJson(response, Number(fault), { outcome: 'retry' });
        return;
      }
      if (fault === 'truncated') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{"outcome":"created","serviceAccount":');
        response.end();
        return;
      }
      if (fault === 'crash') {
        request.socket.destroy();
        return;
      }
      if (fault === 'timeout') {
        const timer = setTimeout(
          () =>
            sendJson(response, 200, {
              outcome: 'created',
              serviceAccount: { kiloUserId: account.kiloUserId, name: account.name },
            }),
          400
        );
        response.on('close', () => clearTimeout(timer));
        return;
      }
      sendJson(response, 200, {
        outcome: 'created',
        serviceAccount: { kiloUserId: account.kiloUserId, name: account.name },
      });
    })().catch(() => {
      if (!response.destroyed) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end('{}');
      }
    });
  });

  const loopbackHost = [127, 0, 0, 1].join('.');
  await new Promise<void>(resolve => server.listen(0, loopbackHost, resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('stub did not bind a TCP port');
  }
  return {
    address: { hostname: address.address, port: String(address.port) },
    state,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe('service account creation idempotency fault injection', () => {
  let stub: Stub;
  let realFetch: typeof fetch;

  beforeEach(async () => {
    stub = await startStub();
    realFetch = globalThis.fetch;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const webOrigin = resourceOriginOf(config.environment, KILO_API_AUDIENCE);
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      if (webOrigin !== null && new URL(url).origin === webOrigin) {
        const rewritten = new URL(url);
        rewritten.protocol = 'http:';
        rewritten.hostname = stub.address.hostname;
        rewritten.port = stub.address.port;
        return realFetch(rewritten, init);
      }
      return realFetch(input, init);
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await stub.close();
  });

  it('sends the header, keeps the body strict, and replays one account', async () => {
    const first = await creatorCall();
    const second = await creatorCall();
    expect(first.outcome).toBe('created');
    expect(second.outcome).toBe('created');
    if (first.outcome !== 'created' || second.outcome !== 'created') return;

    expect(second.serviceAccount.kiloUserId).toBe(first.serviceAccount.kiloUserId);
    expect(stub.state.accounts).toHaveLength(1);
    expect(stub.state.invalidBodies).toBe(0);
    expect(stub.state.bodies.map(body => Object.keys(body).sort())).toEqual([
      ['appUserId', 'name', 'organizationId'],
      ['appUserId', 'name', 'organizationId'],
    ]);
    expect(stub.state.keys).toEqual([KEY, KEY]);
  });

  it('fails closed without an HTTP request when the idempotency key is malformed', async () => {
    for (const invalid of ['', 'bad key', 'bad\nkey']) {
      await expect(creatorCall({ idempotencyKey: invalid })).resolves.toEqual({
        outcome: 'forbidden',
      });
    }
    expect(stub.state.requestCount).toBe(0);
  });

  it('rejects reuse of a key with a different payload', async () => {
    await expect(creatorCall()).resolves.toMatchObject({ outcome: 'created' });
    await expect(creatorCall({ name: 'Different Bot' })).resolves.toEqual({
      outcome: 'forbidden',
    });
    expect(stub.state.requestCount).toBe(2);
    expect(stub.state.keys).toEqual([KEY, KEY]);
    expect(stub.state.accounts).toHaveLength(1);
  });

  it.each(['429', '502', 'truncated', 'timeout', 'crash'] as const)(
    'reconciles a %s failure after commit to the one committed account',
    async fault => {
      stub.state.faults.push(fault);
      await expect(creatorCall()).resolves.toEqual({ outcome: 'retry' });
      expect(stub.state.accounts).toHaveLength(1);
      const committed = stub.state.accounts[0];
      if (committed === undefined) throw new Error('expected a committed account');

      const replayed = await creatorCall();
      expect(replayed).toEqual({
        outcome: 'created',
        serviceAccount: { kiloUserId: committed.kiloUserId, name: NAME },
      });
      expect(stub.state.accounts).toHaveLength(1);
      expect(stub.state.keys).toEqual([KEY, KEY]);
    }
  );

  it('deduplicates concurrent double-submits into one committed account', async () => {
    const [left, right] = await Promise.all([creatorCall(), creatorCall()]);
    expect(left.outcome).toBe('created');
    expect(right.outcome).toBe('created');
    if (left.outcome !== 'created' || right.outcome !== 'created') return;
    expect(right.serviceAccount.kiloUserId).toBe(left.serviceAccount.kiloUserId);
    expect(stub.state.accounts).toHaveLength(1);
    expect(stub.state.requestCount).toBe(2);
    expect(stub.state.keys).toEqual([KEY, KEY]);
  });
});

describe('consent service account idempotency key derivation', () => {
  const NOW = Date.parse('2026-12-22T12:00:00.000Z');
  const COOKIE = 'C'.repeat(43);
  const CLIENT_ID = 'https://example.test/oauth/client.json';
  const REDIRECT = 'https://example.test/callback';
  const CONSENT_ID = 'seed-consent-1';
  const SERVICE_ACCOUNT_ID = 'seed-service-account-1';
  const session: BrowserSession = {
    sessionId: 'seed-session-1',
    accountId: 'third-party/seed-user',
    primaryEmail: 'seed@example.test',
    authTime: new Date(NOW - 60_000),
    amr: ['passkey'],
  };
  const pending: PendingAuthorization = {
    client: {
      kind: 'third_party',
      clientId: CLIENT_ID,
      name: 'Seed Client',
      redirectKind: 'https',
    },
    redirectUri: REDIRECT,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
    audiences: ['kilo-gateway'],
    orgHint: null,
  };
  const authorizeUrl =
    'https://example.test/authorize?state=seed-state' +
    `&redirect_uri=${encodeURIComponent(REDIRECT)}` +
    `&scope=${encodeURIComponent(KILO_GATEWAY_INFERENCE_SCOPE)}` +
    `&client_id=${encodeURIComponent(CLIENT_ID)}`;

  function storeAccess(grant: () => Promise<GrantConsentResult>): ThirdPartyAccess {
    const store = {
      checkOrgConsentSso: async () => 'allowed' as const,
      grantConsent: grant,
    } as unknown as ThirdPartyStore;
    return work => work(store);
  }

  async function consentRequest(
    url: string,
    fields: { organization?: string; name?: string } = {},
    forSession: BrowserSession = session
  ): Promise<Request> {
    const confirmation = await authorizationFormBinding(forSession.sessionId, new Request(url));
    const body = new URLSearchParams({
      confirmation,
      decision: 'allow',
      consent: KILO_GATEWAY_INFERENCE_SCOPE,
      organization: fields.organization ?? ORG,
      service_account_id: '__create__',
      new_service_account_name: fields.name ?? NAME,
    });
    return new Request(url, {
      method: 'POST',
      body: body.toString(),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: new URL(url).origin,
        Cookie: `__Host-uts_session=${COOKIE}`,
      },
    });
  }

  function depsFor(
    grantConsent: () => Promise<GrantConsentResult>,
    createKeys: (string | undefined)[]
  ): ConsentDeps {
    return {
      config,
      thirdParty: storeAccess(grantConsent),
      scopes: scope => utsScopeEntry(scope),
      orgs: async input => ({
        outcome: 'ok',
        organizations: [
          {
            id: input.appOrganizationId ?? ORG,
            name: 'Seed Org',
            role: 'owner',
            ssoEnforcement: 'off',
          },
        ],
      }),
      createServiceAccount: async input => {
        createKeys.push(input.idempotencyKey);
        return {
          outcome: 'created',
          serviceAccount: {
            kiloUserId: `bot-sa-${SERVICE_ACCOUNT_ID}`,
            name: input.name,
          },
        };
      },
      now: () => NOW,
    };
  }

  it('reuses one valid key across retries, retry links, and concurrent posts', async () => {
    const createKeys: (string | undefined)[] = [];
    let grants = 0;
    const grantConsent = async (): Promise<GrantConsentResult> => {
      grants += 1;
      if (grants === 1) {
        throw new IdentityStoreError('retryable', {
          sqlState: undefined,
          constraint: undefined,
          table: undefined,
          systemCode: 'seed_transient',
        });
      }
      return { outcome: 'granted', consentId: CONSENT_ID };
    };
    const step = consentStep(depsFor(grantConsent, createKeys), {} as SignInMethods);

    const originalRequest = await consentRequest(authorizeUrl);
    const first = await step(originalRequest, pending, session);
    expect(first.status).toBe('interaction');
    if (first.status !== 'interaction') return;
    expect(first.response.status).toBe(503);
    const html = await first.response.text();
    const retryHref = /<a href="([^"]*prompt=consent[^"]*)" class="back-link">/.exec(html)?.[1];
    expect(retryHref).toBeDefined();
    const retryUrl = new URL((retryHref ?? '').replaceAll('&amp;', '&'), authorizeUrl).toString();

    const retried = await step(await consentRequest(retryUrl), pending, session);
    expect(retried.status).toBe('approved');
    const resubmitted = await step(await consentRequest(authorizeUrl), pending, session);
    expect(resubmitted.status).toBe('approved');

    const reordered = new URL(authorizeUrl);
    const extra = new URLSearchParams();
    for (const [key, value] of [...reordered.searchParams].reverse()) {
      extra.append(key, value);
    }
    extra.set('prompt', 'consent');
    extra.set('retry_org', ORG);
    extra.set('choose_method', '1');
    const reorderedUrl = `${reordered.origin}${reordered.pathname}?${extra.toString()}`;
    const withRetryParams = await step(await consentRequest(reorderedUrl), pending, session);
    expect(withRetryParams.status).toBe('approved');

    const concurrent = await Promise.all([
      step(await consentRequest(authorizeUrl), pending, session),
      step(await consentRequest(authorizeUrl), pending, session),
    ]);
    expect(concurrent.map(result => result.status)).toEqual(['approved', 'approved']);

    expect(createKeys).toHaveLength(6);
    for (const key of createKeys) {
      expect(UtsIdempotencyKeySchema.safeParse(key).success).toBe(true);
    }
    expect(new Set(createKeys).size).toBe(1);
  });

  it('reuses the key after re-authentication changes session and spent hints', async () => {
    const createKeys: (string | undefined)[] = [];
    const grantConsent = async (): Promise<GrantConsentResult> => ({
      outcome: 'granted',
      consentId: CONSENT_ID,
    });
    const step = consentStep(depsFor(grantConsent, createKeys), {} as SignInMethods);
    const hintedUrl =
      `${authorizeUrl}&sso=true&domain=example.test` +
      `&login_hint=${encodeURIComponent('seed@example.test')}` +
      '&connection_id=seed-connection&choose_method=1&mode=signup';

    const first = await step(await consentRequest(hintedUrl), pending, session);
    expect(first.status).toBe('approved');

    const reauthenticated: BrowserSession = { ...session, sessionId: 'seed-session-2' };
    const strippedUrl = `${authorizeUrl}&prompt=consent&retry_org=${ORG}`;
    const retried = await step(
      await consentRequest(strippedUrl, {}, reauthenticated),
      pending,
      reauthenticated
    );
    expect(retried.status).toBe('approved');

    expect(createKeys).toHaveLength(2);
    for (const key of createKeys) {
      expect(UtsIdempotencyKeySchema.safeParse(key).success).toBe(true);
    }
    expect(new Set(createKeys).size).toBe(1);
  });

  it('derives distinct keys for distinct authorization requests and organizations', async () => {
    const createKeys: (string | undefined)[] = [];
    const grantConsent = async (): Promise<GrantConsentResult> => ({
      outcome: 'granted',
      consentId: CONSENT_ID,
    });
    const step = consentStep(depsFor(grantConsent, createKeys), {} as SignInMethods);

    await step(await consentRequest(authorizeUrl), pending, session);
    await step(await consentRequest(authorizeUrl, { organization: OTHER_ORG }), pending, session);
    await step(
      await consentRequest(authorizeUrl),
      { ...pending, redirectUri: 'https://example.test/other-callback' },
      session
    );

    expect(createKeys).toHaveLength(3);
    for (const key of createKeys) {
      expect(UtsIdempotencyKeySchema.safeParse(key).success).toBe(true);
    }
    expect(new Set(createKeys).size).toBe(3);
  });
});
