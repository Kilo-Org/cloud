import { brokerProofFromEnv, type MintRequest, type MintResult } from '@kilocode/sts-contracts';
import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_ENDPOINTS,
  UTS_ORG_SERVICE_ACCOUNT_CREATE_PATH,
  UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS,
  UTS_SERVICE_ACCOUNT_IDEMPOTENCY_HEADER,
  serviceAccountUserId,
  utsScopeEntry,
  type UtsOrgServiceAccountCreateRequest,
  type UtsOrgServiceAccountCreateResponse,
} from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError } from '../../src/db/client';
import type { Env, UtsConfig } from '../../src/env';
import type { HandoffResult, PendingAuthorization } from '../../src/oauth/authorize';
import type { ScopeRegistry } from '../../src/scopes/policy';
import type { SignInMethods } from '../../src/signin/flows';
import { authorizationFormBinding } from '../../src/signin/requests';
import type { BrowserSession } from '../../src/signin/store';
import type { OrgsDirectory, ServiceAccountCreator } from '../../src/sso-authority/ports';
import { stsServiceAccountCreator } from '../../src/sso-authority/sts';
import { consentStep, type ConsentDeps } from '../../src/third-party/consent';
import type {
  ConsentOrganization,
  GrantConsentInput,
  GrantConsentResult,
  ReadConsentViewInput,
  ThirdPartyAccess,
  ThirdPartyStore,
} from '../../src/third-party/store';

/**
 * Isolated in-memory tests for inline Service Account creation during OAuth 2.1 consent approval.
 * A local stub models Web's advisory-locked idempotent creation and scripts post-commit timeouts,
 * quota-boundary retries, transient grant failures and concurrent submits; a stubbed fetch scripts
 * 429/502/timeout/truncated responses on the UTS→Web call. No live service, network or database is
 * involved.
 */

const FIXED_NOW = Date.UTC(2026, 0, 1, 0, 0, 0);
const ORIGIN = 'https://example.test';
const CLIENT_ID = UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS[0];
const REDIRECT_URI = 'https://example.test/callback';
const COOKIE = 'C'.repeat(43);
const COOKIE_HEADER = { Cookie: `__Host-uts_session=${COOKIE}` };
const ACCOUNT_ID = 'example-account';
const SESSION_ID = '00000000-0000-0000-0000-000000000000';
const ORG_ID = '123e4567-e89b-12d3-a456-426614174000';
const CONSENT_ID = '123e4567-e89b-12d3-a456-426614174001';
const CHALLENGE = 'A'.repeat(43);
const AUTHORIZE_URL = `${ORIGIN}/authorize?response_type=code&client_id=${encodeURIComponent(CLIENT_ID)}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&scope=${encodeURIComponent(KILO_GATEWAY_INFERENCE_SCOPE)}&code_challenge=${CHALLENGE}&code_challenge_method=S256&state=example-state`;

const CONFIG = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'example.test', origins: [ORIGIN], androidOrigins: [] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
} as UtsConfig;

const SCOPES: ScopeRegistry = scope => utsScopeEntry(scope);
const METHODS = { config: CONFIG } as SignInMethods;
const SESSION: BrowserSession = {
  sessionId: SESSION_ID,
  accountId: ACCOUNT_ID,
  primaryEmail: 'person@example.test',
  authTime: new Date(FIXED_NOW - 60_000),
  amr: ['passkey'],
};
const PENDING: PendingAuthorization = {
  client: {
    kind: 'third_party',
    clientId: CLIENT_ID,
    name: 'Example Client',
    redirectKind: 'loopback',
  },
  redirectUri: REDIRECT_URI,
  scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
  audiences: ['kilo-gateway'],
  orgHint: null,
};

type StoredServiceAccount = {
  id: string;
  kiloUserId: string;
  organizationId: string;
  createdByUserId: string;
  name: string;
  status: 'active' | 'suspended';
  deletedAt: string | null;
};

type StubOutcome =
  | 'rate_limited_429'
  | 'bad_gateway_502'
  | 'pre_commit_timeout'
  | 'post_commit_timeout'
  | 'post_commit_502'
  | 'crash_before_commit'
  | 'crash_after_commit';

type StubOptions = {
  maxAccounts?: number;
  outcomes?: StubOutcome[];
  runAfterCommit?: (call: number, account: StoredServiceAccount) => Promise<void>;
  onCallStart?: (call: number) => void;
};

/** In-memory stub of Web's per-org advisory-locked, idempotent Service Account creation. */
class ServiceAccountStub {
  readonly accounts = new Map<string, StoredServiceAccount>();
  readonly calls: UtsOrgServiceAccountCreateRequest[] = [];
  private readonly keyLocks = new Map<string, Promise<void>>();

  constructor(private readonly options: StubOptions = {}) {}

  listActive(organizationId: string): StoredServiceAccount[] {
    return [...this.accounts.values()].filter(
      account =>
        account.organizationId === organizationId &&
        account.status === 'active' &&
        account.deletedAt === null
    );
  }

  private outcomeFor(call: number): StubOutcome | undefined {
    return this.options.outcomes?.[call - 1];
  }

  private async withKeyLock<T>(key: string | undefined, work: () => Promise<T>): Promise<T> {
    if (key === undefined) return await work();
    const previous = this.keyLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const hold = new Promise<void>(resolve => {
      release = resolve;
    });
    const next = previous.then(() => hold);
    this.keyLocks.set(key, next);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.keyLocks.get(key) === next) this.keyLocks.delete(key);
    }
  }

  async create(
    input: UtsOrgServiceAccountCreateRequest
  ): Promise<UtsOrgServiceAccountCreateResponse> {
    const call = this.calls.push(input);
    this.options.onCallStart?.(call);
    const outcome = this.outcomeFor(call);
    if (
      outcome === 'rate_limited_429' ||
      outcome === 'bad_gateway_502' ||
      outcome === 'pre_commit_timeout' ||
      outcome === 'crash_before_commit'
    ) {
      return { outcome: 'retry' };
    }
    return await this.withKeyLock(input.idempotencyKey, async () => {
      const organizationId = input.organizationId.toLowerCase();
      const name = input.name.trim();
      if (input.idempotencyKey !== undefined) {
        const existing = this.accounts.get(input.idempotencyKey);
        if (existing !== undefined) {
          if (
            existing.organizationId === organizationId &&
            existing.createdByUserId === input.appUserId &&
            existing.name === name &&
            existing.status === 'active' &&
            existing.deletedAt === null
          ) {
            return {
              outcome: 'created',
              serviceAccount: { kiloUserId: existing.kiloUserId, name: existing.name },
            };
          }
          return { outcome: 'retry' };
        }
      }
      if (this.listActive(organizationId).length >= (this.options.maxAccounts ?? 100)) {
        return { outcome: 'limit_reached' };
      }
      const id = input.idempotencyKey ?? crypto.randomUUID();
      const row: StoredServiceAccount = {
        id,
        kiloUserId: serviceAccountUserId(id),
        organizationId,
        createdByUserId: input.appUserId,
        name,
        status: 'active',
        deletedAt: null,
      };
      this.accounts.set(id, row);
      if (
        outcome === 'post_commit_timeout' ||
        outcome === 'post_commit_502' ||
        outcome === 'crash_after_commit'
      ) {
        return { outcome: 'retry' };
      }
      if (this.options.runAfterCommit !== undefined) {
        await this.options.runAfterCommit(call, row);
      }
      return {
        outcome: 'created',
        serviceAccount: { kiloUserId: row.kiloUserId, name: row.name },
      };
    });
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeConsentFixture(options: {
  stub: ServiceAccountStub;
  onGrant?: (input: GrantConsentInput) => Promise<GrantConsentResult>;
}) {
  const grantCalls: GrantConsentInput[] = [];
  const serviceAccountsOf = () =>
    options.stub.listActive(ORG_ID).map(account => ({
      kiloUserId: account.kiloUserId,
      name: account.name,
    }));
  const organizations = async (): Promise<ConsentOrganization[]> => [
    {
      id: ORG_ID,
      name: 'Acme',
      lastConsented: false,
      canManageServiceAccounts: true,
      serviceAccounts: serviceAccountsOf(),
    },
  ];
  const orgs: OrgsDirectory = async input => ({
    outcome: 'ok',
    organizations: [
      {
        id: ORG_ID,
        name: 'Acme',
        role: input.appUserId === ACCOUNT_ID ? 'admin' : 'member',
        ssoEnforcement: 'off',
        serviceAccounts: serviceAccountsOf(),
      },
    ],
  });
  const store = {
    consentOrganizations: organizations,
    readConsentView: async (input: ReadConsentViewInput) => ({
      organizations: input.organizations ? await organizations() : [],
      hasFreshGateStepUp: false,
      hasPasskey: undefined,
      exactConsentedOrganizations: undefined,
    }),
    checkOrgConsentSso: async () => 'allowed' as const,
    grantConsent: async (input: GrantConsentInput) => {
      grantCalls.push(input);
      if (options.onGrant !== undefined) return await options.onGrant(input);
      return { outcome: 'granted' as const, consentId: CONSENT_ID };
    },
  } as unknown as ThirdPartyStore;
  const thirdParty: ThirdPartyAccess = work => work(store);
  const createServiceAccount: ServiceAccountCreator = input => options.stub.create(input);
  const deps: ConsentDeps = {
    config: CONFIG,
    thirdParty,
    scopes: SCOPES,
    orgs,
    createServiceAccount,
    now: () => FIXED_NOW,
  };
  return { deps, grantCalls };
}

async function bindingFor(url: string): Promise<string> {
  return await authorizationFormBinding(SESSION.sessionId, new Request(url));
}

function authorizePost(
  url: string,
  confirmation: string,
  overrides: Record<string, string> = {}
): Request {
  const body = new URLSearchParams({
    confirmation,
    decision: 'allow',
    consent: KILO_GATEWAY_INFERENCE_SCOPE,
    organization: ORG_ID,
    service_account_id: '__create__',
    new_service_account_name: 'Agency Bot',
    ...overrides,
  });
  return new Request(url, {
    method: 'POST',
    body: body.toString(),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: ORIGIN,
      ...COOKIE_HEADER,
    },
  });
}

function retryUrlFrom(html: string): string {
  const match = /href="([^"]+)" class="back-link"/.exec(html);
  if (match?.[1] === undefined) throw new Error('missing retry link');
  const href = match[1].replaceAll('&amp;', '&');
  return new URL(href, ORIGIN).toString();
}

function approvedServiceAccountId(result: HandoffResult): string | undefined {
  if (result.status !== 'approved') throw new Error('expected approval');
  if (result.approval.clientKind !== 'third_party')
    throw new Error('expected third-party approval');
  return result.approval.serviceAccountId ?? undefined;
}

describe('inline consent Service Account idempotency', () => {
  it('reconciles a post-commit timeout retry at the quota boundary to the single created account', async () => {
    const stub = new ServiceAccountStub({
      maxAccounts: 1,
      outcomes: ['post_commit_timeout'],
    });
    const { deps, grantCalls } = makeConsentFixture({ stub });
    const step = consentStep(deps, METHODS);

    const first = await step(
      authorizePost(AUTHORIZE_URL, await bindingFor(AUTHORIZE_URL)),
      PENDING,
      SESSION
    );
    if (first.status !== 'interaction') throw new Error('expected the retry page');
    expect(first.response.status).toBe(503);
    expect(stub.accounts.size).toBe(1);
    expect(grantCalls).toHaveLength(0);
    const retryUrl = retryUrlFrom(await first.response.text());
    const retryParams = new URL(retryUrl).searchParams;
    expect(retryParams.get('prompt')).toBe('consent');
    expect(retryParams.get('retry_org')).toBe(ORG_ID);
    expect(retryParams.has('retry_sa')).toBe(false);

    // The review retry re-submits creation under the canonical request URL; it reconciles the
    // account committed by the timed-out attempt even though the organization is now at quota.
    const second = await step(
      authorizePost(retryUrl, await bindingFor(retryUrl)),
      PENDING,
      SESSION
    );
    if (second.status !== 'approved') throw new Error('expected approval after reconciliation');
    const only = [...stub.accounts.values()][0];
    if (only === undefined) throw new Error('expected the created account');
    expect(stub.accounts.size).toBe(1);
    expect(stub.calls).toHaveLength(2);
    expect(stub.calls[1]?.idempotencyKey).toBe(stub.calls[0]?.idempotencyKey);
    expect(grantCalls).toHaveLength(1);
    expect(grantCalls[0]?.serviceAccountId).toBe(only.kiloUserId);
    expect(approvedServiceAccountId(second)).toBe(only.kiloUserId);
  });

  it('carries retry_sa on a transient grantConsent failure and pre-selects it without creating again', async () => {
    const stub = new ServiceAccountStub({ maxAccounts: 2 });
    let failFirstGrant = true;
    const { deps, grantCalls } = makeConsentFixture({
      stub,
      onGrant: async () => {
        if (failFirstGrant) {
          failFirstGrant = false;
          throw new IdentityStoreError('retryable', {
            sqlState: '08006',
            constraint: undefined,
            table: undefined,
            systemCode: undefined,
          });
        }
        return { outcome: 'granted', consentId: CONSENT_ID };
      },
    });
    const step = consentStep(deps, METHODS);

    const first = await step(
      authorizePost(AUTHORIZE_URL, await bindingFor(AUTHORIZE_URL)),
      PENDING,
      SESSION
    );
    if (first.status !== 'interaction') throw new Error('expected the retry page');
    expect(first.response.status).toBe(503);
    expect(stub.accounts.size).toBe(1);
    const only = [...stub.accounts.values()][0];
    if (only === undefined) throw new Error('expected the created account');
    const retryUrl = retryUrlFrom(await first.response.text());
    const retryParams = new URL(retryUrl).searchParams;
    expect(retryParams.get('prompt')).toBe('consent');
    expect(retryParams.get('retry_org')).toBe(ORG_ID);
    expect(retryParams.get('retry_sa')).toBe(only.kiloUserId);

    const review = await step(new Request(retryUrl, { headers: COOKIE_HEADER }), PENDING, SESSION);
    if (review.status !== 'interaction') throw new Error('expected the consent page');
    expect(review.response.status).toBe(200);
    const html = await review.response.text();
    expect(html).toContain(`value="${only.kiloUserId}" selected`);
    expect(html).toContain('Agency Bot');

    const retryPost = await step(
      authorizePost(retryUrl, await bindingFor(retryUrl), {
        service_account_id: only.kiloUserId,
      }),
      PENDING,
      SESSION
    );
    expect(retryPost.status).toBe('approved');
    if (retryPost.status !== 'approved') throw new Error('expected approval');
    expect(stub.calls).toHaveLength(1);
    expect(stub.accounts.size).toBe(1);
    expect(grantCalls).toHaveLength(2);
    expect(grantCalls[1]?.serviceAccountId).toBe(only.kiloUserId);
    expect(approvedServiceAccountId(retryPost)).toBe(only.kiloUserId);
  });

  it('reconciles concurrent duplicate submits to one created account', async () => {
    const firstCommitted = deferred();
    const releaseFirst = deferred();
    const secondStarted = deferred();
    const stub = new ServiceAccountStub({
      maxAccounts: 2,
      onCallStart: call => {
        if (call === 2) secondStarted.resolve();
      },
      runAfterCommit: async call => {
        if (call === 1) {
          firstCommitted.resolve();
          await releaseFirst.promise;
        }
      },
    });
    const { deps, grantCalls } = makeConsentFixture({ stub });
    const step = consentStep(deps, METHODS);
    const confirmation = await bindingFor(AUTHORIZE_URL);

    const firstPromise = step(authorizePost(AUTHORIZE_URL, confirmation), PENDING, SESSION);
    await firstCommitted.promise;
    const secondPromise = step(authorizePost(AUTHORIZE_URL, confirmation), PENDING, SESSION);
    await secondStarted.promise;
    releaseFirst.resolve();
    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    expect(first.status).toBe('approved');
    expect(second.status).toBe('approved');
    if (first.status !== 'approved' || second.status !== 'approved') {
      throw new Error('expected both concurrent submits to approve');
    }
    const only = [...stub.accounts.values()][0];
    if (only === undefined) throw new Error('expected the created account');
    expect(stub.accounts.size).toBe(1);
    expect(stub.calls).toHaveLength(2);
    expect(stub.calls[0]?.idempotencyKey).toBeDefined();
    expect(stub.calls[1]?.idempotencyKey).toBe(stub.calls[0]?.idempotencyKey);
    expect(approvedServiceAccountId(first)).toBe(only.kiloUserId);
    expect(approvedServiceAccountId(second)).toBe(only.kiloUserId);
    expect(grantCalls.every(call => call.serviceAccountId === only.kiloUserId)).toBe(true);
  });

  it('creates distinct accounts for distinct authorization requests', async () => {
    const stub = new ServiceAccountStub({ maxAccounts: 3 });
    const { deps } = makeConsentFixture({ stub });
    const step = consentStep(deps, METHODS);
    const otherUrl = AUTHORIZE_URL.replace(CHALLENGE, 'B'.repeat(43));

    const first = await step(
      authorizePost(AUTHORIZE_URL, await bindingFor(AUTHORIZE_URL)),
      PENDING,
      SESSION
    );
    const second = await step(
      authorizePost(otherUrl, await bindingFor(otherUrl)),
      PENDING,
      SESSION
    );
    expect(first.status).toBe('approved');
    expect(second.status).toBe('approved');
    expect(stub.accounts.size).toBe(2);
    expect(stub.calls).toHaveLength(2);
    expect(stub.calls[0]?.idempotencyKey).toBeDefined();
    expect(stub.calls[1]?.idempotencyKey).toBeDefined();
    expect(stub.calls[0]?.idempotencyKey).not.toBe(stub.calls[1]?.idempotencyKey);
  });

  it('drops a stale retry_sa when a retried POST fails before an account is selected', async () => {
    const stub = new ServiceAccountStub({ maxAccounts: 2, outcomes: ['pre_commit_timeout'] });
    const { deps, grantCalls } = makeConsentFixture({ stub });
    const step = consentStep(deps, METHODS);
    const staleSa = serviceAccountUserId(CONSENT_ID);
    const urlWithStaleSa = `${AUTHORIZE_URL}&prompt=consent&retry_org=${ORG_ID}&retry_sa=${staleSa}`;

    const failed = await step(
      authorizePost(urlWithStaleSa, await bindingFor(urlWithStaleSa)),
      PENDING,
      SESSION
    );
    if (failed.status !== 'interaction') throw new Error('expected the retry page');
    expect(failed.response.status).toBe(503);
    expect(stub.accounts.size).toBe(0);
    expect(grantCalls).toHaveLength(0);
    const retryUrl = retryUrlFrom(await failed.response.text());
    const retryParams = new URL(retryUrl).searchParams;
    expect(retryParams.get('prompt')).toBe('consent');
    expect(retryParams.get('retry_org')).toBe(ORG_ID);
    expect(retryParams.has('retry_sa')).toBe(false);
  });

  it('warns and does not preselect a retry_sa that is no longer offered', async () => {
    const stub = new ServiceAccountStub({ maxAccounts: 2 });
    const existing = await stub.create({
      appUserId: ACCOUNT_ID,
      organizationId: ORG_ID,
      name: 'Existing Bot',
    });
    if (existing.outcome !== 'created') throw new Error('expected the existing account');
    const { deps } = makeConsentFixture({ stub });
    const step = consentStep(deps, METHODS);
    const missingSa = serviceAccountUserId(CONSENT_ID);
    const retryUrl = `${AUTHORIZE_URL}&prompt=consent&retry_org=${ORG_ID}&retry_sa=${missingSa}`;

    const review = await step(new Request(retryUrl, { headers: COOKIE_HEADER }), PENDING, SESSION);
    if (review.status !== 'interaction') throw new Error('expected the consent page');
    expect(review.response.status).toBe(200);
    const html = await review.response.text();
    expect(html).toContain(
      'The requested Service Account is not available for this account. Choose another account below or deny this request.'
    );
    expect(html).not.toContain(`value="${missingSa}" selected`);
    expect(html).toContain(`value="${existing.serviceAccount.kiloUserId}"`);
    expect(html).not.toContain(`value="${existing.serviceAccount.kiloUserId}" selected`);
  });
});

describe('stsServiceAccountCreator wire contract and transient failures', () => {
  const BROKER_PROOF = brokerProofFromEnv(
    { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-test-broker-caller-key-0123456789' },
    'uts',
    'development'
  );
  const CONTEXT = { waitUntil: () => undefined };
  const KEY = '123e4567-e89b-12d3-a456-426614174002';
  const INPUT: UtsOrgServiceAccountCreateRequest = {
    appUserId: ACCOUNT_ID,
    organizationId: ORG_ID,
    name: 'Agency Bot',
    idempotencyKey: KEY,
  };

  function mintBinding(): Env['STS'] {
    return {
      mintTokens: vi.fn(async (request: MintRequest): Promise<MintResult> => ({
        status: 'ok',
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued' as const,
          audience,
          scope,
          token: 'test-token',
          jti: 'test-jti',
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      })),
    } as unknown as Env['STS'];
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('forwards the idempotency key in the header while keeping the JSON body strictly legacy', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
          init,
        });
        return Response.json({
          outcome: 'created',
          serviceAccount: {
            kiloUserId: serviceAccountUserId(KEY),
            name: INPUT.name,
          },
        });
      })
    );
    const creator = stsServiceAccountCreator(mintBinding(), CONFIG, CONTEXT, () => BROKER_PROOF);
    const result = await creator(INPUT);
    expect(result).toEqual({
      outcome: 'created',
      serviceAccount: { kiloUserId: serviceAccountUserId(KEY), name: INPUT.name },
    });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    if (call === undefined) throw new Error('missing outbound call');
    expect(new URL(call.url).pathname).toBe(UTS_ORG_SERVICE_ACCOUNT_CREATE_PATH);
    expect(new Headers(call.init?.headers).get(UTS_SERVICE_ACCOUNT_IDEMPOTENCY_HEADER)).toBe(KEY);
    if (typeof call.init?.body !== 'string') throw new Error('missing JSON request body');
    const body = JSON.parse(call.init.body) as Record<string, unknown>;
    expect(body).toEqual({
      appUserId: INPUT.appUserId,
      organizationId: INPUT.organizationId,
      name: INPUT.name,
    });
    expect(Object.keys(body).sort()).toEqual(['appUserId', 'name', 'organizationId']);
  });

  it('omits the header and keeps the legacy body when no idempotency key is supplied', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
          init,
        });
        return Response.json({
          outcome: 'created',
          serviceAccount: { kiloUserId: serviceAccountUserId(KEY), name: 'Agency Bot' },
        });
      })
    );
    const creator = stsServiceAccountCreator(mintBinding(), CONFIG, CONTEXT, () => BROKER_PROOF);
    const legacyInput: UtsOrgServiceAccountCreateRequest = {
      appUserId: ACCOUNT_ID,
      organizationId: ORG_ID,
      name: 'Agency Bot',
    };
    await expect(creator(legacyInput)).resolves.toMatchObject({ outcome: 'created' });
    const [call] = calls;
    if (call === undefined) throw new Error('missing outbound call');
    expect(new Headers(call.init?.headers).get(UTS_SERVICE_ACCOUNT_IDEMPOTENCY_HEADER)).toBeNull();
    if (typeof call.init?.body !== 'string') throw new Error('missing JSON request body');
    const body = JSON.parse(call.init.body) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['appUserId', 'name', 'organizationId']);
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ['429 rate limit', () => new Response('slow down', { status: 429 })],
    ['502 bad gateway', () => new Response('bad gateway', { status: 502 })],
    [
      'timeout',
      () => {
        const error = new Error('timed out');
        error.name = 'TimeoutError';
        return Promise.reject(error);
      },
    ],
    ['truncated response body', () => new Response('{"outcome":"crea', { status: 200 })],
    [
      'crashed response stream',
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"outcome":'));
              controller.error(new Error('connection reset'));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        ),
    ],
  ])('returns retry on a stubbed %s', async (_label, reply) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => await reply())
    );
    const creator = stsServiceAccountCreator(mintBinding(), CONFIG, CONTEXT, () => BROKER_PROOF);
    await expect(creator(INPUT)).resolves.toEqual({ outcome: 'retry' });
  });
});
