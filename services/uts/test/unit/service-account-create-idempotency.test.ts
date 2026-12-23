import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  KILO_API_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_IDEMPOTENCY_KEY_HEADER,
  UtsIdempotencyKeySchema,
  resourceOriginOf,
  serviceAccountUserId,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { PendingAuthorization } from '../../src/oauth/authorize';
import type { ScopeRegistry } from '../../src/scopes/policy';
import type { BrowserSession } from '../../src/signin/store';
import { authorizationFormBinding } from '../../src/signin/requests';
import { completedReturnPath, type SignInMethods } from '../../src/signin/flows';
import { consentStep } from '../../src/third-party/consent';
import type { ThirdPartyAccess, ThirdPartyStore } from '../../src/third-party/store';
import type { ServiceAccountCreator } from '../../src/sso-authority/ports';
import { stsServiceAccountCreator } from '../../src/sso-authority/sts';

/**
 * Deterministic, isolated fault injection for Service Account creation retries.
 *
 * A local HTTP stub stands in for Web's `/api/internal/uts/orgs/service-accounts/create` route,
 * and a local fetch proxy rewrites the production Web origin to it while injecting post-commit
 * faults (429/502/503/504, truncated response, connection crash and timeout). No production
 * endpoint or database is contacted. The stub commits each creation before returning a fault,
 * exactly like a Web request that wrote PostgreSQL before its response was lost.
 */

/** Build synthetic, version-4-shaped fixture identifiers without embedding literal UUIDs. */
function fixtureUuid(digit: string): string {
  return [
    digit.repeat(8),
    digit.repeat(4),
    `4${digit.repeat(3)}`,
    `8${digit.repeat(3)}`,
    digit.repeat(12),
  ].join('-');
}

const ORG_ID = fixtureUuid('a');
const CLIENT_ID = 'https://client.example.test/oauth/client.json';
const REDIRECT = 'https://client.example.test/callback';
const CONSENT_ID = fixtureUuid('c');
const SESSION_ID = fixtureUuid('1');
const COOKIE = 'C'.repeat(43);
const NOW = new Date('2026-12-23T12:00:00.000Z');
const SEED = 0x5eed1d3e;

const CONFIG = {
  environment: 'production',
  endpoints: { issuer: 'https://issuer.example.test' },
  relyingParty: { rpId: 'issuer.example.test', origins: ['https://issuer.example.test'] },
} as unknown as UtsConfig;

const EXPECTED_WEB_ORIGIN = resourceOriginOf(CONFIG.environment, KILO_API_AUDIENCE);

const BINDING = {
  mintTokens: async (request: { tokens: { audience: string; scope: string }[] }) => ({
    status: 'ok' as const,
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued' as const,
      audience,
      scope,
      token: 'sts-test-token',
      jti: `jti-${scope}`,
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  }),
} as unknown as Parameters<typeof stsServiceAccountCreator>[0];

const CONTEXT = { waitUntil: () => undefined } as unknown as Parameters<
  typeof stsServiceAccountCreator
>[2];

const BROKER_PROOF = {
  key: 'synthetic-uts-service-account-test-broker-key',
  caller: 'uts',
  environment: 'production',
} as const;

type StubFault = '429' | '502' | '503' | '504' | 'crash' | 'truncated' | 'timeout';

const ALL_FAULTS: readonly StubFault[] = [
  '429',
  '502',
  '503',
  '504',
  'crash',
  'truncated',
  'timeout',
];

/** A deterministic seeded PRNG (mulberry32) for fault order; no wall-clock or entropy input. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededFaults(seed: number): StubFault[] {
  const random = seededRandom(seed);
  const shuffled = [...ALL_FAULTS];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const current = shuffled[i];
    const picked = shuffled[j];
    if (current === undefined || picked === undefined) continue;
    shuffled[i] = picked;
    shuffled[j] = current;
  }
  return shuffled;
}

const SERVICE_ACCOUNT_ID_DOMAIN = 'kilocode:service-account:v1';

/** The same RFC 9562 version-8 UUID derivation Web uses for (canonicalOrgId, idempotencyKey). */
function deterministicServiceAccountId(organizationId: string, idempotencyKey: string): string {
  const digest = createHash('sha256')
    .update(SERVICE_ACCOUNT_ID_DOMAIN, 'utf8')
    .update('\0', 'utf8')
    .update(organizationId, 'utf8')
    .update('\0', 'utf8')
    .update(idempotencyKey, 'utf8')
    .digest()
    .subarray(0, 16);
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x80;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = digest.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

type StubAccount = {
  id: string;
  organizationId: string;
  name: string;
  status: 'active' | 'suspended';
  deletedAt: string | null;
};

type StubRequest = {
  idempotencyKey: string | null;
  body: Record<string, unknown>;
};

class LocalWebCreateStub {
  readonly accounts: StubAccount[] = [];
  readonly requests: StubRequest[] = [];
  private attempt = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly options: {
      faults: readonly (StubFault | undefined)[];
      maxAccounts: number;
    }
  ) {}

  private serialized<Result>(work: () => Promise<Result>): Promise<Result> {
    const result = this.queue.then(work, work);
    this.queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private sendJson(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  }

  private injectFault(
    fault: StubFault | undefined,
    request: IncomingMessage,
    response: ServerResponse
  ): boolean {
    if (fault === undefined) return false;
    if (fault === '429' || fault === '502' || fault === '503' || fault === '504') {
      this.sendJson(response, Number(fault), { outcome: 'retry' });
      return true;
    }
    if (fault === 'crash') {
      request.socket.destroy();
      return true;
    }
    if (fault === 'truncated') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"outcome":"creat');
      return true;
    }
    response.writeHead(200, { 'content-type': 'application/json', 'x-stub-fault': 'timeout' });
    response.end('{"outcome":"created"}');
    return true;
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (
      request.method !== 'POST' ||
      request.url !== '/api/internal/uts/orgs/service-accounts/create'
    ) {
      this.sendJson(response, 404, { outcome: 'retry' });
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch {
      this.sendJson(response, 400, { outcome: 'retry' });
      return;
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      this.sendJson(response, 400, { outcome: 'retry' });
      return;
    }
    const record = body as Record<string, unknown>;
    // The strict JSON body must stay free of the idempotency key (rolling-deploy compatibility).
    if (Object.keys(record).sort().join(',') !== 'appUserId,name,organizationId') {
      this.sendJson(response, 400, { outcome: 'retry' });
      return;
    }
    const { appUserId, organizationId, name } = record;
    if (
      typeof appUserId !== 'string' ||
      typeof organizationId !== 'string' ||
      typeof name !== 'string'
    ) {
      this.sendJson(response, 400, { outcome: 'retry' });
      return;
    }
    const rawKey = request.headers[UTS_IDEMPOTENCY_KEY_HEADER];
    const idempotencyKey =
      typeof rawKey === 'string' ? rawKey : Array.isArray(rawKey) ? (rawKey[0] ?? null) : null;
    this.requests.push({ idempotencyKey, body: record });

    await this.serialized(async () => {
      const fault = this.options.faults[this.attempt];
      this.attempt += 1;
      const canonicalOrgId = organizationId.toLowerCase();
      const existing =
        idempotencyKey === null
          ? undefined
          : this.accounts.find(
              account =>
                account.id === deterministicServiceAccountId(canonicalOrgId, idempotencyKey)
            );
      if (existing !== undefined) {
        if (this.injectFault(fault, request, response)) return;
        if (existing.deletedAt !== null || existing.status !== 'active') {
          this.sendJson(response, 200, { outcome: 'forbidden' });
          return;
        }
        this.sendJson(response, 200, {
          outcome: 'created',
          serviceAccount: { kiloUserId: serviceAccountUserId(existing.id), name: existing.name },
        });
        return;
      }
      const active = this.accounts.filter(
        account => account.organizationId === canonicalOrgId && account.deletedAt === null
      ).length;
      if (active >= this.options.maxAccounts) {
        if (this.injectFault(fault, request, response)) return;
        this.sendJson(response, 200, { outcome: 'limit_reached' });
        return;
      }
      const id =
        idempotencyKey === null
          ? randomUUID()
          : deterministicServiceAccountId(canonicalOrgId, idempotencyKey);
      const account: StubAccount = {
        id,
        organizationId: canonicalOrgId,
        name,
        status: 'active',
        deletedAt: null,
      };
      this.accounts.push(account);
      if (this.injectFault(fault, request, response)) return;
      this.sendJson(response, 200, {
        outcome: 'created',
        serviceAccount: { kiloUserId: serviceAccountUserId(account.id), name: account.name },
      });
    });
  }
}

async function withStubProxy<Result>(
  options: { faults: readonly (StubFault | undefined)[]; maxAccounts: number },
  run: (stub: LocalWebCreateStub) => Promise<Result>
): Promise<Result> {
  const stub = new LocalWebCreateStub(options);
  const server = createServer((request, response) => {
    void stub.handle(request, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('local stub proxy did not bind a TCP port');
  }
  const stubOrigin = `http://127.0.0.1:${address.port}`;
  const realFetch = globalThis.fetch.bind(globalThis);
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    if (EXPECTED_WEB_ORIGIN === null || url.origin !== EXPECTED_WEB_ORIGIN) {
      throw new Error(`unexpected outbound fetch origin in isolated test: ${url.origin}`);
    }
    const target = new URL(`${url.pathname}${url.search}`, stubOrigin);
    const response = await realFetch(target, init);
    if (response.headers.get('x-stub-fault') === 'timeout') {
      await response.body?.cancel().catch(() => undefined);
      const error = new Error('injected proxy timeout');
      error.name = 'TimeoutError';
      throw error;
    }
    return response;
  });
  try {
    return await run(stub);
  } finally {
    fetchSpy.mockRestore();
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}

function retryAuthorizeUrl(html: string): URL {
  const href = /href="([^"]+)" class="back-link"/.exec(html)?.[1];
  if (href === undefined) throw new Error('expected a retry link in the unavailable page');
  return new URL(href.replaceAll('&amp;', '&'), 'https://issuer.example.test');
}

function creator() {
  return stsServiceAccountCreator(BINDING, CONFIG, CONTEXT, BROKER_PROOF);
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Service Account creation idempotency', () => {
  it('replays one account across seeded post-commit faults', async () => {
    const faults = seededFaults(SEED);
    expect(new Set(faults)).toEqual(new Set(ALL_FAULTS));
    await withStubProxy({ faults, maxAccounts: 32 }, async stub => {
      const create = creator();
      const idempotencyKey = 'sa-create.v1.seeded-replay';
      const input = {
        appUserId: 'user-1',
        organizationId: ORG_ID,
        name: 'CI Bot',
        idempotencyKey,
      };

      let created: { outcome: string; serviceAccount?: { kiloUserId: string } } | undefined;
      for (let index = 0; index < faults.length; index += 1) {
        created = await create(input);
        expect(created).toEqual({ outcome: 'retry' });
      }
      created = await create(input);

      expect(created).toMatchObject({ outcome: 'created', serviceAccount: { name: 'CI Bot' } });
      expect(stub.accounts).toHaveLength(1);
      expect(stub.requests).toHaveLength(faults.length + 1);
      expect(stub.requests.map(request => request.idempotencyKey)).toEqual(
        Array.from({ length: faults.length + 1 }, () => idempotencyKey)
      );
      expect(stub.requests.every(request => !('idempotencyKey' in request.body))).toBe(true);
      expect(created?.serviceAccount?.kiloUserId).toBe(serviceAccountUserId(stub.accounts[0]!.id));
    });
  });

  it('collapses concurrent duplicate create RPCs into one account', async () => {
    await withStubProxy({ faults: [], maxAccounts: 32 }, async stub => {
      const create = creator();
      const input = {
        appUserId: 'user-1',
        organizationId: ORG_ID,
        name: 'Concurrent Bot',
        idempotencyKey: 'sa-create.v1.concurrent',
      };
      const results = await Promise.all(Array.from({ length: 8 }, () => create(input)));

      const ids = new Set<string>();
      for (const result of results) {
        expect(result).toMatchObject({
          outcome: 'created',
          serviceAccount: { name: 'Concurrent Bot' },
        });
        if (result.outcome === 'created') ids.add(result.serviceAccount.kiloUserId);
      }
      expect([...ids]).toEqual([serviceAccountUserId(stub.accounts[0]!.id)]);
      expect(stub.accounts).toHaveLength(1);
      expect(stub.requests.every(request => request.idempotencyKey === input.idempotencyKey)).toBe(
        true
      );
    });
  });

  it('keeps consent retries on one key and succeeds within quota', async () => {
    // One account quota: the first request commits, loses its response to a 502; the retry must
    // replay that existing account instead of reporting limit_reached or creating an orphan.
    await withStubProxy({ faults: ['502'], maxAccounts: 1 }, async stub => {
      const base = creator();
      const seenKeys: string[] = [];
      const createServiceAccount: ServiceAccountCreator = async input => {
        seenKeys.push(input.idempotencyKey);
        return await base(input);
      };
      const store = {
        checkOrgConsentSso: async () => 'allowed' as const,
        readConsentView: async () => ({
          organizations: [
            {
              id: ORG_ID,
              name: 'Acme',
              lastConsented: false,
              canManageServiceAccounts: true,
            },
          ],
          hasFreshGateStepUp: true,
          hasPasskey: true,
        }),
        grantConsent: async () => ({ outcome: 'granted' as const, consentId: CONSENT_ID }),
      } as unknown as ThirdPartyStore;
      const thirdParty: ThirdPartyAccess = work => work(store);
      const scopes: ScopeRegistry = scope => utsScopeEntry(scope) ?? null;
      const step = consentStep(
        {
          config: CONFIG,
          thirdParty,
          scopes,
          orgs: async () => ({
            outcome: 'ok',
            organizations: [{ id: ORG_ID, name: 'Acme', role: 'owner', ssoEnforcement: 'off' }],
          }),
          createServiceAccount,
          now: () => NOW.getTime(),
        },
        {} as SignInMethods
      );
      const session: BrowserSession = {
        sessionId: SESSION_ID,
        accountId: 'user-1',
        primaryEmail: 'person@example.test',
        authTime: new Date(NOW.getTime() - 60_000),
        amr: ['passkey'],
      };
      const pending: PendingAuthorization = {
        client: {
          kind: 'third_party',
          clientId: CLIENT_ID,
          name: 'Example',
          redirectKind: 'https',
        },
        redirectUri: REDIRECT,
        scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
        audiences: ['kilo-gateway'],
        orgHint: null,
      };
      const baseUrl = new URL('https://issuer.example.test/authorize');
      baseUrl.searchParams.set('client_id', CLIENT_ID);
      baseUrl.searchParams.set('scope', KILO_GATEWAY_INFERENCE_SCOPE);
      baseUrl.searchParams.set('state', 'seeded-retry');
      baseUrl.searchParams.set('sso', 'true');
      baseUrl.searchParams.set('domain', 'acme.example.test');
      baseUrl.searchParams.set('login_hint', 'person@acme.example.test');
      baseUrl.searchParams.set('connection_id', 'conn_123');
      baseUrl.searchParams.set('choose_method', '1');
      baseUrl.searchParams.set('mode', 'signup');
      baseUrl.searchParams.set('provider', 'email');
      const post = async (url: URL, actor: BrowserSession = session): Promise<Request> => {
        const body = new URLSearchParams({
          decision: 'allow',
          consent: KILO_GATEWAY_INFERENCE_SCOPE,
          organization: ORG_ID,
          service_account_id: '__create__',
          new_service_account_name: 'Deploy Bot',
          confirmation: await authorizationFormBinding(actor.sessionId, new Request(url)),
        });
        return new Request(url, {
          method: 'POST',
          body: body.toString(),
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Origin: url.origin,
            Cookie: `__Host-uts_session=${COOKIE}`,
          },
        });
      };

      const first = await step(await post(baseUrl), pending, session);
      expect(first.status).toBe('interaction');
      expect(seenKeys).toHaveLength(1);
      expect(UtsIdempotencyKeySchema.safeParse(seenKeys[0]).success).toBe(true);
      expect(stub.accounts).toHaveLength(1);

      if (first.status !== 'interaction') throw new Error('expected a retry page');
      const retryUrl = retryAuthorizeUrl(await first.response.text());
      expect(retryUrl.searchParams.get('prompt')).toBe('consent');
      expect(retryUrl.searchParams.get('retry_org')).toBe(ORG_ID);
      expect(retryUrl.searchParams.get('retry_sa')).toBe('__create__');
      expect(retryUrl.searchParams.get('retry_sa_name')).toBe('Deploy Bot');

      // Reordering the parameters, dropping the spent sign-in hints as a completed
      // re-authentication does, rotating the browser session and retrying through the review
      // page must keep the submitted Service Account selection/name and derive the exact same key.
      const reordered = [...retryUrl.searchParams.entries()].reverse();
      retryUrl.search = '';
      for (const [name, value] of reordered) retryUrl.searchParams.append(name, value);
      const afterSignIn = new URL(
        completedReturnPath(`${retryUrl.pathname}${retryUrl.search}`),
        retryUrl.origin
      );
      afterSignIn.searchParams.delete('connection_id');
      afterSignIn.searchParams.delete('choose_method');
      afterSignIn.searchParams.delete('mode');
      afterSignIn.searchParams.delete('provider');
      expect(afterSignIn.searchParams.has('login_hint')).toBe(false);
      expect(afterSignIn.searchParams.has('sso')).toBe(false);
      expect(afterSignIn.searchParams.has('domain')).toBe(false);
      const rotatedSession: BrowserSession = { ...session, sessionId: fixtureUuid('2') };
      const retryPage = await step(new Request(afterSignIn), pending, rotatedSession);
      if (retryPage.status !== 'interaction') throw new Error('expected the consent page');
      expect(retryPage.response.status).toBe(200);
      const retryHtml = await retryPage.response.text();
      expect(retryHtml).toContain(
        '<option value="__create__" selected>+ Create new Service Account…</option>'
      );
      expect(retryHtml).toContain('<div id="consent-new-service-account-row">');
      expect(retryHtml).toContain('name="new_service_account_name"');
      expect(retryHtml).toContain('value="Deploy Bot"');

      const second = await step(await post(afterSignIn, rotatedSession), pending, rotatedSession);
      expect(seenKeys).toHaveLength(2);
      expect(seenKeys[1]).toBe(seenKeys[0]);
      expect(second).toMatchObject({
        status: 'approved',
        approval: { serviceAccountId: serviceAccountUserId(stub.accounts[0]!.id) },
      });
      expect(stub.accounts).toHaveLength(1);
      expect(stub.requests).toHaveLength(2);
      expect(stub.requests.map(request => request.idempotencyKey)).toEqual([
        seenKeys[0],
        seenKeys[0],
      ]);
    });
  });

  it('preserves an existing Service Account selection across a retry page', async () => {
    const saId = serviceAccountUserId(fixtureUuid('9'));
    let grants = 0;
    const store = {
      checkOrgConsentSso: async () => 'allowed' as const,
      readConsentView: async () => ({
        organizations: [
          {
            id: ORG_ID,
            name: 'Acme',
            lastConsented: false,
            canManageServiceAccounts: true,
            serviceAccounts: [{ kiloUserId: saId, name: 'Existing Bot' }],
          },
        ],
        hasFreshGateStepUp: true,
        hasPasskey: true,
      }),
      grantConsent: async () => {
        grants += 1;
        if (grants === 1) {
          throw new IdentityStoreError('retryable', {
            sqlState: '40001',
            constraint: undefined,
            table: undefined,
            systemCode: 'serialization_failure',
          });
        }
        return { outcome: 'granted' as const, consentId: CONSENT_ID };
      },
    } as unknown as ThirdPartyStore;
    const step = consentStep(
      {
        config: CONFIG,
        thirdParty: work => work(store),
        scopes: scope => utsScopeEntry(scope) ?? null,
        orgs: async () => ({
          outcome: 'ok',
          organizations: [{ id: ORG_ID, name: 'Acme', role: 'owner', ssoEnforcement: 'off' }],
        }),
        createServiceAccount: async () => {
          throw new Error('unexpected Service Account creation');
        },
        now: () => NOW.getTime(),
      },
      {} as SignInMethods
    );
    const session: BrowserSession = {
      sessionId: SESSION_ID,
      accountId: 'user-1',
      primaryEmail: 'person@example.test',
      authTime: new Date(NOW.getTime() - 60_000),
      amr: ['passkey'],
    };
    const pending: PendingAuthorization = {
      client: {
        kind: 'third_party',
        clientId: CLIENT_ID,
        name: 'Example',
        redirectKind: 'https',
      },
      redirectUri: REDIRECT,
      scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
      audiences: ['kilo-gateway'],
      orgHint: null,
    };
    const baseUrl = new URL('https://issuer.example.test/authorize');
    baseUrl.searchParams.set('client_id', CLIENT_ID);
    baseUrl.searchParams.set('scope', KILO_GATEWAY_INFERENCE_SCOPE);
    baseUrl.searchParams.set('state', 'existing-sa-retry');
    const post = async (url: URL): Promise<Request> => {
      const body = new URLSearchParams({
        decision: 'allow',
        consent: KILO_GATEWAY_INFERENCE_SCOPE,
        organization: ORG_ID,
        service_account_id: saId,
        confirmation: await authorizationFormBinding(session.sessionId, new Request(url)),
      });
      return new Request(url, {
        method: 'POST',
        body: body.toString(),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: url.origin,
          Cookie: `__Host-uts_session=${COOKIE}`,
        },
      });
    };

    const failed = await step(await post(baseUrl), pending, session);
    if (failed.status !== 'interaction') throw new Error('expected a retry page');
    const retryUrl = retryAuthorizeUrl(await failed.response.text());
    expect(retryUrl.searchParams.get('retry_sa')).toBe(saId);
    expect(retryUrl.searchParams.get('retry_sa_name')).toBeNull();

    const retryPage = await step(new Request(retryUrl), pending, session);
    if (retryPage.status !== 'interaction') throw new Error('expected the consent page');
    const html = await retryPage.response.text();
    expect(html).toContain(`<option value="${saId}" selected>Existing Bot (${saId})</option>`);

    const replayed = await step(await post(retryUrl), pending, session);
    expect(replayed).toMatchObject({
      status: 'approved',
      approval: { serviceAccountId: saId },
    });
  });

  it('replays one account after a downstream consent-grant failure and separates distinct flows or names', async () => {
    await withStubProxy({ faults: [], maxAccounts: 2 }, async stub => {
      const base = creator();
      const seenKeys: string[] = [];
      const createServiceAccount: ServiceAccountCreator = async input => {
        seenKeys.push(input.idempotencyKey);
        return await base(input);
      };
      let grantAttempts = 0;
      const store = {
        checkOrgConsentSso: async () => 'allowed' as const,
        readConsentView: async () => ({
          organizations: [
            {
              id: ORG_ID,
              name: 'Acme',
              lastConsented: false,
              canManageServiceAccounts: true,
            },
          ],
          hasFreshGateStepUp: true,
          hasPasskey: true,
        }),
        grantConsent: async () => {
          grantAttempts += 1;
          if (grantAttempts === 1) {
            throw new IdentityStoreError('retryable', {
              sqlState: '40001',
              constraint: undefined,
              table: undefined,
              systemCode: 'serialization_failure',
            });
          }
          return { outcome: 'granted' as const, consentId: CONSENT_ID };
        },
      } as unknown as ThirdPartyStore;
      const thirdParty: ThirdPartyAccess = work => work(store);
      const scopes: ScopeRegistry = scope => utsScopeEntry(scope) ?? null;
      const step = consentStep(
        {
          config: CONFIG,
          thirdParty,
          scopes,
          orgs: async () => ({
            outcome: 'ok',
            organizations: [{ id: ORG_ID, name: 'Acme', role: 'owner', ssoEnforcement: 'off' }],
          }),
          createServiceAccount,
          now: () => NOW.getTime(),
        },
        {} as SignInMethods
      );
      const session: BrowserSession = {
        sessionId: SESSION_ID,
        accountId: 'user-1',
        primaryEmail: 'person@example.test',
        authTime: new Date(NOW.getTime() - 60_000),
        amr: ['passkey'],
      };
      const pending: PendingAuthorization = {
        client: {
          kind: 'third_party',
          clientId: CLIENT_ID,
          name: 'Example',
          redirectKind: 'https',
        },
        redirectUri: REDIRECT,
        scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
        audiences: ['kilo-gateway'],
        orgHint: null,
      };
      const post = async (url: URL, name: string): Promise<Request> => {
        const body = new URLSearchParams({
          decision: 'allow',
          consent: KILO_GATEWAY_INFERENCE_SCOPE,
          organization: ORG_ID,
          service_account_id: '__create__',
          new_service_account_name: name,
          confirmation: await authorizationFormBinding(session.sessionId, new Request(url)),
        });
        return new Request(url, {
          method: 'POST',
          body: body.toString(),
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Origin: url.origin,
            Cookie: `__Host-uts_session=${COOKIE}`,
          },
        });
      };

      const flowOne = new URL('https://issuer.example.test/authorize');
      flowOne.searchParams.set('client_id', CLIENT_ID);
      flowOne.searchParams.set('scope', KILO_GATEWAY_INFERENCE_SCOPE);
      flowOne.searchParams.set('state', 'flow-1');

      const failedGrant = await step(await post(flowOne, 'Release Bot'), pending, session);
      if (failedGrant.status !== 'interaction') throw new Error('expected a retry page');
      expect(stub.accounts).toHaveLength(1);

      const retryFlowOne = retryAuthorizeUrl(await failedGrant.response.text());
      expect(retryFlowOne.searchParams.get('retry_org')).toBe(ORG_ID);
      expect(retryFlowOne.searchParams.get('retry_sa')).toBe('__create__');
      expect(retryFlowOne.searchParams.get('retry_sa_name')).toBe('Release Bot');
      const replayed = await step(await post(retryFlowOne, 'Release Bot'), pending, session);
      expect(replayed).toMatchObject({
        status: 'approved',
        approval: { serviceAccountId: serviceAccountUserId(stub.accounts[0]!.id) },
      });
      expect(seenKeys[1]).toBe(seenKeys[0]);
      expect(stub.accounts).toHaveLength(1);

      // A distinct authorization flow or name generates a new key and creates a second account.
      const flowTwo = new URL(flowOne);
      flowTwo.searchParams.set('state', 'flow-2');
      const second = await step(await post(flowTwo, 'Release Bot'), pending, session);
      expect(second.status).toBe('approved');
      expect(seenKeys[2]).not.toBe(seenKeys[0]);
      expect(stub.accounts).toHaveLength(2);

      // A third distinct name hits the org active-account quota cleanly without creating an orphan.
      const overQuota = await step(await post(flowTwo, 'Third Bot'), pending, session);
      expect(overQuota.status).toBe('interaction');
      expect(seenKeys[3]).not.toBe(seenKeys[2]);
      expect(stub.accounts).toHaveLength(2);
    });
  });

  it('rejects invalid idempotency keys before posting and never resurrects deleted or suspended accounts', async () => {
    await withStubProxy({ faults: [], maxAccounts: 32 }, async stub => {
      const create = creator();
      const invalid = await create({
        appUserId: 'user-1',
        organizationId: ORG_ID,
        name: 'Bad Key Bot',
        idempotencyKey: 'contains whitespace',
      });
      expect(invalid).toEqual({ outcome: 'retry' });
      expect(stub.requests).toHaveLength(0);

      const input = {
        appUserId: 'user-1',
        organizationId: ORG_ID,
        name: 'Deleted Bot',
        idempotencyKey: 'sa-create.v1.deleted-replay',
      };
      const created = await create(input);
      expect(created.outcome).toBe('created');
      expect(stub.accounts).toHaveLength(1);

      stub.accounts[0]!.deletedAt = NOW.toISOString();
      const replayed = await create(input);
      expect(replayed).toEqual({ outcome: 'forbidden' });
      expect(stub.accounts).toHaveLength(1);
      expect(stub.accounts[0]!.deletedAt).not.toBeNull();

      const suspendedInput = {
        ...input,
        name: 'Suspended Bot',
        idempotencyKey: 'sa-create.v1.suspended-replay',
      };
      const suspendedCreated = await create(suspendedInput);
      expect(suspendedCreated.outcome).toBe('created');
      expect(stub.accounts).toHaveLength(2);
      const suspendedAccount = stub.accounts[1]!;
      suspendedAccount.status = 'suspended';
      const suspendedReplay = await create(suspendedInput);
      expect(suspendedReplay).toEqual({ outcome: 'forbidden' });
      expect(stub.accounts).toHaveLength(2);
      expect(suspendedAccount.status).toBe('suspended');
    });
  });
});
