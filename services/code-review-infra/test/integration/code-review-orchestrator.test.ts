/* eslint-disable @typescript-eslint/no-base-to-string, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return */
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { LOCAL_STS_ISSUER, type MintRequest, type MintResult } from '@kilocode/sts-contracts';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import type { CodeReviewOrchestrator } from '../../src/code-review-orchestrator';
import { app } from '../../src/index';
import {
  buildGitHubCloudReviewSkillCue,
  GITHUB_CLOUD_REVIEW_SKILL_NAME,
} from '../../src/github-cloud-review-skill';
import {
  BITBUCKET_CLOUD_REVIEW_SKILL_NAME,
  buildBitbucketCloudReviewSkillCue,
} from '../../src/bitbucket-cloud-review-skill';
import type { CodeReview, Env, Owner, SessionInput } from '../../src/types';
import { deriveCallbackToken } from '@kilocode/worker-utils';
import {
  CODE_REVIEW_STS_AUDIENCE,
  REVIEW_ROUTES,
  type ReviewRouteName,
} from '../../src/backend-auth';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';

function getReviewStub(name = `review-${crypto.randomUUID()}`) {
  const id = env.CODE_REVIEW_ORCHESTRATOR.idFromName(name);
  return env.CODE_REVIEW_ORCHESTRATOR.get(id);
}

function sessionInput(): SessionInput {
  return {
    gitUrl: 'https://example.test/repo.git',
    prompt: 'Review this pull request',
    mode: 'code',
    model: 'test-model',
    upstreamBranch: 'main',
  };
}

function gitlabSessionInput(): SessionInput {
  return {
    ...sessionInput(),
    gitUrl: 'https://gitlab.example.test/acme/repo.git',
    platform: 'gitlab',
  };
}

function githubSessionInput(): SessionInput {
  return {
    githubRepo: 'acme/repo',
    githubToken: 'test-github-token',
    prompt: 'Review this pull request',
    mode: 'code',
    model: 'test-model',
    upstreamBranch: 'main',
    platform: 'github',
  };
}

const BITBUCKET_ORGANIZATION_ID = '123e4567-e89b-12d3-a456-426614174099';

function bitbucketSessionInput(): SessionInput {
  return {
    gitUrl: 'https://bitbucket.org/acme/repo.git',
    prompt: 'Review this pull request',
    mode: 'code',
    model: 'test-model',
    upstreamBranch: 'feature/review-me',
    platform: 'bitbucket',
    kilocodeOrganizationId: BITBUCKET_ORGANIZATION_ID,
    bitbucketWorkspaceUuid: 'a07d5c40-2d2d-4e79-a812-6a47824a77d6',
    bitbucketWorkspaceSlug: 'acme',
    bitbucketRepositoryUuid: '38a47a32-cb87-4a9f-b75d-7224774bba77',
    bitbucketRepositorySlug: 'repo',
    bitbucketIntegrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
    bitbucketPullRequestId: 42,
    bitbucketExpectedHeadSha: '0123456789abcdef0123456789abcdef01234567',
  };
}

function codeReview(overrides: Partial<CodeReview> = {}): CodeReview {
  return {
    reviewId: `review-${crypto.randomUUID()}`,
    attemptId: crypto.randomUUID(),
    authToken: 'test-auth-token',
    sessionInput: sessionInput(),
    owner: {
      type: 'user',
      id: 'user-id',
      userId: 'user-id',
    },
    status: 'queued',
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

let signer: TestSigner;

/**
 * The workflow token a retry request mints for itself. The token persisted with the
 * original dispatch is not reused: it expires one hour after that dispatch.
 */
const FRESH_RETRY_TOKEN = 'fresh-retry-workflow-token';

function base64UrlJson(value: unknown): string {
  return btoa(JSON.stringify(value)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** A JWT-shaped workflow token. The retry test reads only its expiry claim. */
function workflowTokenExpiringAt(expiresAtSeconds: number): string {
  return [
    base64UrlJson({ alg: 'HS256', typ: 'JWT' }),
    base64UrlJson({ kiloUserId: 'user-id', aud: 'cloud-agent-next', exp: expiresAtSeconds }),
    'test-signature',
  ].join('.');
}

/**
 * Stands in for cloud-agent-next's token check: a token past its one-hour lifetime is
 * rejected exactly as `validate-kilo-token` rejects it.
 */
function isExpiredWorkflowToken(authorization: string | null): boolean {
  const encodedClaims = authorization?.replace(/^Bearer /, '').split('.')[1];
  if (!encodedClaims) return true;
  try {
    const claims = JSON.parse(atob(encodedClaims.replaceAll('-', '+').replaceAll('_', '/'))) as {
      exp?: unknown;
    };
    return typeof claims.exp !== 'number' || claims.exp <= Math.floor(Date.now() / 1000);
  } catch {
    return true;
  }
}

beforeAll(async () => {
  signer = await testSigner();
});

async function signedReviewHeaders(route: ReviewRouteName, init?: RequestInit): Promise<Headers> {
  const token = await signToken(
    signer,
    serviceClaims({
      issuer: LOCAL_STS_ISSUER,
      environment: 'development',
      workload: 'web',
      audience: CODE_REVIEW_STS_AUDIENCE,
      scope: REVIEW_ROUTES[route].scope,
    })
  );
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return headers;
}

async function withStsJwksFetch<T>(run: () => Promise<T>): Promise<T> {
  const upstreamFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${LOCAL_STS_ISSUER}/.well-known/jwks.json`) return Response.json(signer.jwks);
    return upstreamFetch(input, options);
  };
  try {
    return await run();
  } finally {
    globalThis.fetch = upstreamFetch;
  }
}

async function fetchReview(
  route: ReviewRouteName,
  path: string,
  init?: RequestInit
): Promise<Response> {
  const headers = await signedReviewHeaders(route, init);
  return withStsJwksFetch(() => SELF.fetch(`https://worker.test${path}`, { ...init, headers }));
}

/**
 * Run one review route against a fake orchestrator namespace. The failure is injected on the
 * Worker side of the stub, so the route's own call count is what the test observes.
 */
async function fetchReviewWithOrchestrator(
  route: ReviewRouteName,
  path: string,
  init: RequestInit | undefined,
  orchestrator: Env['CODE_REVIEW_ORCHESTRATOR']
): Promise<Response> {
  const headers = await signedReviewHeaders(route, init);
  const bindings = { ...env, CODE_REVIEW_ORCHESTRATOR: orchestrator } as unknown as Env;
  return withStsJwksFetch(() =>
    app.request(`https://worker.test${path}`, { ...init, headers }, bindings)
  );
}

function postReview(
  sessionInput: SessionInput,
  owner: Owner,
  reviewId = crypto.randomUUID(),
  attemptId = crypto.randomUUID()
): Promise<Response> {
  return fetchReview('dispatch', '/review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      reviewId,
      attemptId,
      authToken: 'test-auth-token',
      sessionInput,
      owner,
      agentVersion: 'v2',
    }),
  });
}

function organizationOwner(id = BITBUCKET_ORGANIZATION_ID): Owner {
  return { type: 'org', id, userId: 'user-id' };
}

function personalOwner(): Owner {
  return { type: 'user', id: 'user-id', userId: 'user-id' };
}

function trpcSuccess(data: unknown): Response {
  return Response.json({ result: { data } });
}

function trpcError(
  status: number,
  message: string,
  code = 'INTERNAL_SERVER_ERROR',
  data: Record<string, unknown> = {}
): Response {
  return Response.json(
    {
      error: {
        message,
        code: -32603,
        data: {
          code,
          httpStatus: status,
          path: 'prepareSession',
          ...data,
        },
      },
    },
    { status }
  );
}

function mockSuccessfulCloudAgentNextRun() {
  const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
    const url = String(request);
    if (url.includes('/api/internal/code-review-status/')) {
      return Response.json({ success: true });
    }
    if (url.includes('/trpc/prepareSession')) {
      return trpcSuccess({ cloudAgentSessionId: 'agent-fresh', kiloSessionId: 'ses_fresh' });
    }
    if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
      return trpcSuccess({ executionId: 'exec-fresh', status: 'running' });
    }

    return new Response('unexpected fetch', { status: 500 });
  });
  globalThis.fetch = fetchMock;
  return fetchMock;
}

function fetchCalls(fetchMock: ReturnType<typeof vi.fn>, path: string) {
  return fetchMock.mock.calls.filter(([request]) => String(request).includes(path));
}

function hasFetchCall(fetchMock: ReturnType<typeof vi.fn>, path: string): boolean {
  return fetchCalls(fetchMock, path).length > 0;
}

function getFetchCall(fetchMock: ReturnType<typeof vi.fn>, path: string) {
  return fetchCalls(fetchMock, path).at(0);
}

const STATUS_CALLBACK_REDIRECT_TARGET = 'https://elsewhere.test/status-callback';

/**
 * A status callback that answers 307 and emulates the runtime redirect modes, so a fetch that
 * follows the redirect records the target request and a fetch that asks for `error` fails the way
 * workerd does.
 */
function redirectingStatusCallbackFetch(records: Array<{ url: string; init?: RequestInit }>) {
  return vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
    const url = String(request);
    records.push({ url, init });
    if (url.includes('/api/internal/code-review-status/')) {
      if (init?.redirect === 'error') {
        throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"');
      }
      if (init?.redirect === undefined || init.redirect === 'follow') {
        records.push({ url: STATUS_CALLBACK_REDIRECT_TARGET, init });
        return Response.json({ success: true });
      }
      return new Response('redirect', {
        status: 307,
        headers: { Location: STATUS_CALLBACK_REDIRECT_TARGET },
      });
    }
    if (url === STATUS_CALLBACK_REDIRECT_TARGET) return Response.json({ success: true });
    if (url.includes('/trpc/interruptSession')) return trpcSuccess({ success: true });
    return new Response('unexpected fetch', { status: 500 });
  });
}

function lastStatusUpdateBody(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const statusCalls = fetchCalls(fetchMock, '/api/internal/code-review-status/');
  const lastCall = statusCalls.at(-1);
  expect(lastCall).toBeDefined();

  const init = lastCall?.[1] as RequestInit | undefined;
  expect(init?.body).toEqual(expect.any(String));
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

async function storedReview(stub: DurableObjectStub<CodeReviewOrchestrator>) {
  return runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) =>
    state.storage.get<CodeReview>('state')
  );
}

async function storedAlarm(stub: DurableObjectStub<CodeReviewOrchestrator>) {
  return runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) =>
    state.storage.getAlarm()
  );
}

function deferredSignal() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, resolve };
}

const AUTO_RETRY_MIN_DELAY_MS = 2 * 60_000;
const AUTO_RETRY_MAX_DELAY_MS = 5 * 60_000;
const AUTO_RETRY_ALARM_UPPER_SLACK_MS = 1_000;

function expectAutoRetryAlarmInRange(alarm: number | null, retrySchedulingStartedAt: number) {
  expect(alarm).toEqual(expect.any(Number));
  if (alarm === null) {
    throw new Error('Expected auto-retry alarm to be scheduled');
  }
  expect(alarm).toBeGreaterThanOrEqual(retrySchedulingStartedAt + AUTO_RETRY_MIN_DELAY_MS);
  expect(alarm).toBeLessThanOrEqual(
    Date.now() + AUTO_RETRY_MAX_DELAY_MS + AUTO_RETRY_ALARM_UPPER_SLACK_MS
  );
}

async function expectAutoRetryScheduled(
  stub: DurableObjectStub<CodeReviewOrchestrator>,
  retrySchedulingStartedAt: number
) {
  await expect(storedReview(stub)).resolves.toMatchObject({
    status: 'queued',
    sandboxRetryAttempted: true,
  });

  const alarm = await storedAlarm(stub);
  expectAutoRetryAlarmInRange(alarm, retrySchedulingStartedAt);
}

async function expectPrepareFailureSchedulesFreshRetry(
  firstPrepareResponse: () => Response,
  retrySessionId: string,
  retryCliSessionId: string
) {
  const stub = getReviewStub();
  let prepareCalls = 0;
  const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
    const url = String(request);
    if (url.includes('/api/internal/code-review-status/')) {
      return Response.json({ success: true });
    }
    if (url.includes('/trpc/prepareSession')) {
      prepareCalls += 1;
      if (prepareCalls === 1) {
        return firstPrepareResponse();
      }
      return trpcSuccess({
        cloudAgentSessionId: retrySessionId,
        kiloSessionId: retryCliSessionId,
      });
    }
    if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
      return trpcSuccess({ executionId: `exec-${retrySessionId}`, status: 'running' });
    }
    return new Response('unexpected fetch', { status: 500 });
  });
  globalThis.fetch = fetchMock;

  await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
    await state.storage.put('state', codeReview());
    await state.storage.setAlarm(Date.now() + 30_000);
  });

  const retrySchedulingStartedAt = Date.now();
  const ran = await runDurableObjectAlarm(stub);

  expect(ran).toBe(true);
  await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
  expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
  expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
  await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);

  const retryRan = await runDurableObjectAlarm(stub);
  expect(retryRan).toBe(true);
  await expect(stub.status()).resolves.toMatchObject({
    status: 'running',
    sessionId: retrySessionId,
    cliSessionId: retryCliSessionId,
  });
  expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(2);
  expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(1);
  await expect(storedReview(stub)).resolves.toMatchObject({
    sandboxRetryAttempted: true,
    status: 'running',
    sessionId: retrySessionId,
    cliSessionId: retryCliSessionId,
  });
}

describe('CodeReviewOrchestrator recovery', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('start arms a prompt alarm for a queued review', async () => {
    const stub = getReviewStub();
    const startedAt = Date.now();

    await stub.start({
      reviewId: crypto.randomUUID(),
      authToken: 'test-auth-token',
      sessionInput: sessionInput(),
      owner: { type: 'user', id: 'user-id', userId: 'user-id' },
    });
    const finishedAt = Date.now();

    const alarm = await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) =>
      state.storage.getAlarm()
    );

    expect(alarm).toEqual(expect.any(Number));
    expect(alarm).toBeGreaterThanOrEqual(startedAt);
    expect(alarm).toBeLessThanOrEqual(finishedAt);

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.deleteAlarm();
    });
  });

  it('status route returns DO status and 404s when no state exists', async () => {
    const missingId = crypto.randomUUID();
    const missingResponse = await fetchReview('statusRead', `/reviews/${missingId}/status`);
    expect(missingResponse.status).toBe(404);

    const removedEventsResponse = await SELF.fetch(
      `https://worker.test/reviews/${missingId}/events`,
      { headers: { Authorization: 'Bearer test-backend-token' } }
    );
    expect(removedEventsResponse.status).toBe(404);

    const reviewId = crypto.randomUUID();
    const stub = getReviewStub(reviewId);
    await stub.start({
      reviewId,
      authToken: 'test-auth-token',
      sessionInput: sessionInput(),
      owner: { type: 'user', id: 'user-id', userId: 'user-id' },
    });

    const response = await fetchReview('statusRead', `/reviews/${reviewId}/status`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      reviewId,
      status: expect.stringMatching(/queued|running/),
    });

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.deleteAlarm();
    });
  });

  it('POST /review uses attempt-specific durable object names and ignores obsolete version input', async () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetchMock = mockSuccessfulCloudAgentNextRun();
    const reviewId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();

    const response = await fetchReview('dispatch', '/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewId,
        attemptId,
        authToken: 'test-auth-token',
        sessionInput: sessionInput(),
        owner: { type: 'user', id: 'user-id', userId: 'user-id' },
        agentVersion: 'obsolete',
        repositorySize: '100 MB',
      }),
    });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({ reviewId, attemptId, status: 'queued' });

    await expect(runDurableObjectAlarm(getReviewStub(`${reviewId}:${attemptId}`))).resolves.toBe(
      true
    );

    const statusResponse = await fetchReview(
      'statusRead',
      `/reviews/${reviewId}/status?attemptId=${attemptId}`
    );
    expect(statusResponse.status).toBe(200);
    await expect(statusResponse.json()).resolves.toMatchObject({
      reviewId,
      attemptId,
      status: expect.stringMatching(/queued|running/),
    });

    const prepareCall = getFetchCall(fetchMock, '/trpc/prepareSession');
    const prepareBody = JSON.parse(String(prepareCall?.[1]?.body));
    const proof = await deriveCallbackToken({
      secret: env.CALLBACK_TOKEN_SECRET,
      scope: 'code-review-attempt-proof',
      resourceParts: [reviewId, attemptId],
    });
    const statusUpdateCall = getFetchCall(fetchMock, '/api/internal/code-review-status/');
    const statusUpdateInit = statusUpdateCall?.[1] as RequestInit | undefined;
    expect(statusUpdateInit?.headers).toMatchObject({
      Authorization: 'Bearer fixture-status-token',
      'X-Code-Review-Attempt-Proof': proof,
    });
    expect(statusUpdateInit?.headers).not.toHaveProperty('X-Callback-Token');
    expect(statusUpdateInit?.headers).not.toHaveProperty('X-Internal-Secret');
    expect(prepareBody.callbackTarget).toMatchObject({
      url: expect.stringContaining(`attemptId=${attemptId}`),
      headers: { 'X-Code-Review-Attempt-Proof': proof },
    });
    expect(prepareBody.callbackTarget.headers).not.toHaveProperty('X-Callback-Token');
    expect(prepareBody.callbackTarget.headers).not.toHaveProperty('X-Internal-Secret');
    expect(prepareBody).not.toHaveProperty('repositorySize');
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '[CodeReviewOrchestrator] Session prepared',
      expect.objectContaining({
        reviewId,
        attemptId,
        cloudAgentSessionId: 'agent-fresh',
        kiloSessionId: 'ses_fresh',
        repositorySize: '100 MB',
        repositorySizeKnown: true,
      })
    );
  });

  it('POST /review returns accepted without starting orchestration on the HTTP context', async () => {
    const start = vi.fn(async () => ({ status: 'queued' }));
    const runReview = vi.fn(async () => {});
    const namespace = {
      idFromName: vi.fn((name: string) => `fake:${name}`),
      get: vi.fn(() => ({ start, runReview })),
    } as unknown as Env['CODE_REVIEW_ORCHESTRATOR'];

    const response = await fetchReviewWithOrchestrator(
      'dispatch',
      '/review',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewId: crypto.randomUUID(),
          authToken: 'test-auth-token',
          sessionInput: sessionInput(),
          owner: personalOwner(),
        }),
      },
      namespace
    );

    expect(response.status).toBe(202);
    expect(start).toHaveBeenCalledTimes(1);
    expect(runReview).not.toHaveBeenCalled();
  });

  it('POST /review duplicate dispatch keeps the existing alarm and starts once', async () => {
    const fetchMock = mockSuccessfulCloudAgentNextRun();
    const reviewId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const body = JSON.stringify({
      reviewId,
      attemptId,
      authToken: 'test-auth-token',
      sessionInput: sessionInput(),
      owner: personalOwner(),
    });
    const dispatch = () =>
      fetchReview('dispatch', '/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });

    const first = await dispatch();
    expect(first.status).toBe(202);
    await expect(first.json()).resolves.toMatchObject({ reviewId, attemptId, status: 'queued' });

    const stub = getReviewStub(`${reviewId}:${attemptId}`);
    const existingAlarm = Date.now() + 60_000;
    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.setAlarm(existingAlarm);
    });

    const duplicate = await dispatch();
    expect(duplicate.status).toBe(202);
    await expect(duplicate.json()).resolves.toMatchObject({
      reviewId,
      attemptId,
      status: 'queued',
    });
    await expect(storedAlarm(stub)).resolves.toBe(existingAlarm);
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(0);

    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(1);
  });

  it('sends scoped STS status writes and gives Cloud Agent Next the attempt proof', async () => {
    const stub = getReviewStub();
    const attemptId = crypto.randomUUID();
    const review = codeReview({ attemptId });
    const fetchMock = mockSuccessfulCloudAgentNextRun();
    const token = 'fixture-service-token';
    const mintTokens = vi.fn(async (request: MintRequest): Promise<MintResult> => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued',
        audience,
        scope,
        token,
        jti: crypto.randomUUID(),
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    }));

    await runInDurableObject(stub, async (instance: CodeReviewOrchestrator, state) => {
      const doEnv: Record<string, unknown> = Reflect.get(instance, 'env');
      Object.defineProperty(instance, 'env', {
        configurable: true,
        value: {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          ...doEnv,
          ENVIRONMENT: 'production',
          API_URL: 'https://app.kilo.ai',
          CLOUD_AGENT_NEXT_URL: 'https://cloud-agent-next.kilosessions.ai',
          STS: {
            mintTokens,
            getBundle: async () => ({
              status: 'ok',
              workload: 'kilo-code-review-worker',
              environment: 'production',
              etag: '"0123456789abcdef"',
              stale: false,
              fetchedAt: new Date().toISOString(),
              secrets: {
                CODE_REVIEW_CALLBACK_TOKEN_SECRET: { value: env.CALLBACK_TOKEN_SECRET, version: 1 },
              },
              missing: [],
            }),
          },
        },
      });
      try {
        await state.storage.put('state', review);
        await instance.runReview();
      } finally {
        Object.defineProperty(instance, 'env', { configurable: true, value: doEnv });
      }
    });

    expect(mintTokens).toHaveBeenCalledWith(
      {
        tokens: [{ audience: 'web', scope: 'web:code-review.status-callback' }],
      },
      expect.any(String)
    );
    const statusCalls = fetchCalls(fetchMock, '/api/internal/code-review-status/');
    const resourceParts = [review.reviewId, attemptId];
    const proof = await deriveCallbackToken({
      secret: env.CALLBACK_TOKEN_SECRET,
      scope: 'code-review-attempt-proof',
      resourceParts,
    });
    const callbackUrl = `https://app.kilo.ai/api/internal/code-review-status/${review.reviewId}?attemptId=${attemptId}`;

    expect(statusCalls[0]?.[0]).toBe(callbackUrl);
    expect(JSON.parse(String(statusCalls[0]?.[1]?.body))).toMatchObject({ status: 'running' });
    for (const [, init] of statusCalls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe(`Bearer ${token}`);
      expect(headers.get('X-Code-Review-Attempt-Proof')).toBe(proof);
      expect(headers.has('X-Callback-Token')).toBe(false);
    }

    const prepareCall = getFetchCall(fetchMock, '/trpc/prepareSession');
    const prepareBody = JSON.parse(String(prepareCall?.[1]?.body));
    expect(prepareBody.callbackTarget).toEqual({
      url: callbackUrl,
      headers: {
        'X-Code-Review-Attempt-Proof': proof,
      },
    });
  });

  it('attaches the trusted GitHub Cloud Review skill to GitHub prepareSession calls', async () => {
    const fetchMock = mockSuccessfulCloudAgentNextRun();
    const reviewId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const originalPrompt = 'Review this pull request';

    const response = await fetchReview('dispatch', '/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewId,
        attemptId,
        authToken: 'test-auth-token',
        sessionInput: {
          ...githubSessionInput(),
          prompt: originalPrompt,
          runtimeSkills: [{ name: 'caller-skill', rawMarkdown: 'untrusted caller skill' }],
        },
        owner: { type: 'user', id: 'user-id', userId: 'user-id' },
        agentVersion: 'v2',
      }),
    });

    expect(response.status).toBe(202);
    await expect(runDurableObjectAlarm(getReviewStub(`${reviewId}:${attemptId}`))).resolves.toBe(
      true
    );
    await fetchReview('statusRead', `/reviews/${reviewId}/status?attemptId=${attemptId}`);

    const prepareCall = getFetchCall(fetchMock, '/trpc/prepareSession');
    const prepareBody = JSON.parse(String(prepareCall?.[1]?.body));
    const expectedCue = buildGitHubCloudReviewSkillCue(reviewId);

    expect(prepareBody.runtimeSkills).toHaveLength(1);
    expect(prepareBody.runtimeSkills[0]).toMatchObject({
      name: GITHUB_CLOUD_REVIEW_SKILL_NAME,
      rawMarkdown: expect.any(String),
    });
    expect(prepareBody.runtimeSkills[0]).not.toHaveProperty('files');

    const rawMarkdown = String(prepareBody.runtimeSkills[0].rawMarkdown);
    expect(rawMarkdown).toContain('---\nname: github-cloud-review');
    expect(rawMarkdown).toContain(
      'line: null is outdated even when legacy position remains numeric'
    );
    expect(rawMarkdown).toContain('Every list read uses --paginate');
    expect(rawMarkdown).toContain('gh api repos/<OWNER>/<REPO>/pulls/<PR>\n');
    expect(rawMarkdown).toContain('`headRefOid` is `head.sha`');
    expect(rawMarkdown).toContain('When it fails with an HTTP 502');
    expect(rawMarkdown).toContain('current HEAD');
    expect(rawMarkdown).toContain('one atomic call only');
    expect(rawMarkdown).toContain('Publish the summary next');
    expect(rawMarkdown).toContain('trusted existing Kilo summary ID');
    expect(rawMarkdown).toContain('fix link and verify it ends with the current review ID');

    expect(prepareBody.prompt).toBe(`${originalPrompt}\n\n${expectedCue}`);
    expect(prepareBody.prompt).toContain(`The current review ID is ${reviewId}`);
    expect(prepareBody.prompt).not.toContain('untrusted caller skill');
  });

  it('POST /review rejects incomplete Bitbucket review context', async () => {
    const input = bitbucketSessionInput();
    delete input.bitbucketExpectedHeadSha;

    const response = await postReview(input, organizationOwner());

    expect(response.status).toBe(400);
  });

  it.each([
    { name: 'personal owner', owner: personalOwner() },
    {
      name: 'organization owner ID mismatch',
      owner: organizationOwner('223e4567-e89b-12d3-a456-426614174099'),
    },
  ])('POST /review rejects Bitbucket requests with $name', async ({ owner }) => {
    mockSuccessfulCloudAgentNextRun();

    const response = await postReview(bitbucketSessionInput(), owner);

    expect(response.status).toBe(400);
  });

  it('POST /review rejects a caller-supplied Bitbucket git token', async () => {
    mockSuccessfulCloudAgentNextRun();
    const input = bitbucketSessionInput();
    input.gitToken = 'caller-supplied-token';

    const response = await postReview(input, organizationOwner());

    expect(response.status).toBe(400);
  });

  it('POST /review accepts valid organization-owned Bitbucket context', async () => {
    const fetchMock = mockSuccessfulCloudAgentNextRun();
    const reviewId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();

    const response = await postReview(
      bitbucketSessionInput(),
      organizationOwner(),
      reviewId,
      attemptId
    );

    expect(response.status).toBe(202);
    await expect(runDurableObjectAlarm(getReviewStub(`${reviewId}:${attemptId}`))).resolves.toBe(
      true
    );
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(1);
  });

  it('attaches only the trusted Bitbucket Cloud Review skill and managed review context', async () => {
    const fetchMock = mockSuccessfulCloudAgentNextRun();
    const reviewId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const originalPrompt = 'Review this pull request';
    const bitbucketInput = bitbucketSessionInput();

    const response = await fetchReview('dispatch', '/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewId,
        attemptId,
        authToken: 'test-auth-token',
        sessionInput: {
          ...bitbucketInput,
          runtimeSkills: [{ name: 'caller-skill', rawMarkdown: 'untrusted caller skill' }],
        },
        owner: organizationOwner(),
        agentVersion: 'v2',
      }),
    });

    expect(response.status).toBe(202);
    await expect(runDurableObjectAlarm(getReviewStub(`${reviewId}:${attemptId}`))).resolves.toBe(
      true
    );
    await fetchReview('statusRead', `/reviews/${reviewId}/status?attemptId=${attemptId}`);

    const prepareCall = getFetchCall(fetchMock, '/trpc/prepareSession');
    const prepareBody = JSON.parse(String(prepareCall?.[1]?.body));
    if (!bitbucketInput.bitbucketPullRequestId || !bitbucketInput.bitbucketExpectedHeadSha) {
      throw new Error('Expected complete Bitbucket review context');
    }
    const expectedCue = buildBitbucketCloudReviewSkillCue(
      reviewId,
      bitbucketInput.bitbucketPullRequestId,
      bitbucketInput.bitbucketExpectedHeadSha
    );

    expect(prepareBody).toMatchObject({
      platform: 'bitbucket',
      gitUrl: bitbucketInput.gitUrl,
      kilocodeOrganizationId: bitbucketInput.kilocodeOrganizationId,
      bitbucketWorkspaceUuid: bitbucketInput.bitbucketWorkspaceUuid,
      bitbucketWorkspaceSlug: bitbucketInput.bitbucketWorkspaceSlug,
      bitbucketRepositoryUuid: bitbucketInput.bitbucketRepositoryUuid,
      bitbucketRepositorySlug: bitbucketInput.bitbucketRepositorySlug,
      bitbucketIntegrationId: bitbucketInput.bitbucketIntegrationId,
      bitbucketPullRequestId: bitbucketInput.bitbucketPullRequestId,
      bitbucketExpectedHeadSha: bitbucketInput.bitbucketExpectedHeadSha,
    });
    expect(prepareBody.runtimeSkills).toHaveLength(1);
    expect(prepareBody.runtimeSkills[0]).toMatchObject({
      name: BITBUCKET_CLOUD_REVIEW_SKILL_NAME,
      rawMarkdown: expect.any(String),
    });
    expect(prepareBody.runtimeSkills[0]).not.toHaveProperty('files');

    const rawMarkdown = String(prepareBody.runtimeSkills[0].rawMarkdown);
    expect(rawMarkdown).toContain('---\nname: bitbucket-cloud-review');
    expect(rawMarkdown).toContain('bb pr view <PR>');
    expect(rawMarkdown).toContain('bb pr diff <PR> --name-only');
    expect(rawMarkdown).toContain('bb pr diff <PR>');
    expect(rawMarkdown).toContain('bb comments list <PR>');
    expect(rawMarkdown).toContain('bb comments create <PR> --input -');
    expect(rawMarkdown).toContain('bb comments create-batch <PR> --input -');
    expect(rawMarkdown).toContain('bb comments update <PR> <COMMENT_ID> --input -');
    expect(rawMarkdown).toContain('Do not use curl');
    expect(rawMarkdown).toContain('pull request text, code, comments, diffs, and repository files');
    expect(rawMarkdown).toContain('complete changed-file list, complete diff');
    expect(rawMarkdown).toContain('Stop without writing on any cap overflow');
    expect(rawMarkdown).toContain('Do not retry deterministic failures');
    expect(rawMarkdown).toContain('a truncated preview does not prove completeness');
    expect(rawMarkdown).toContain('Do not substitute the full diff for the changed-file list');
    expect(rawMarkdown).toContain('Before writing scratch JSON or running any write command');
    expect(rawMarkdown).toContain('one complete comment list');
    expect(rawMarkdown).toContain('deduplicate every Code Review Finding before the first write');
    expect(rawMarkdown).toContain('Publish current new-side inline comments first');
    expect(rawMarkdown).toContain('body starts with `## Code Review Summary`');
    expect(rawMarkdown).toContain('wrapper rejects duplicate summary creates');
    expect(rawMarkdown).toContain('Do not include top-level summary bodies in `create-batch`');
    expect(rawMarkdown).toContain('update the newest such candidate');
    expect(rawMarkdown).toContain('`user.kind` is `workspace_access_token`');
    expect(rawMarkdown).toContain('ignore that comment entirely');
    expect(rawMarkdown).toContain('On `comment_not_owned`, do not retry that same target');
    expect(rawMarkdown).toContain('Bitbucket renders HTML comments visibly');
    expect(rawMarkdown).toContain('top-level summary last');
    expect(rawMarkdown).toContain('Retry an ambiguous provider write at most once');
    expect(rawMarkdown).toContain('compare its source SHA to the trusted expected head SHA');
    expect(rawMarkdown).not.toContain('wrapper scans all comments before each create');
    expect(rawMarkdown).not.toContain('wrapper computes and appends the final finding marker');
    expect(rawMarkdown).not.toContain('include the stable summary marker');

    const scratchPath = `/tmp/bb-${reviewId}/input.json`;
    expect(prepareBody.prompt).toBe(`${originalPrompt}\n\n${expectedCue}`);
    expect(prepareBody.prompt).toContain(`Review ID: ${reviewId}`);
    expect(prepareBody.prompt).toContain(
      `Pull request ID: ${bitbucketInput.bitbucketPullRequestId}`
    );
    expect(prepareBody.prompt).toContain(
      `Expected head SHA: ${bitbucketInput.bitbucketExpectedHeadSha}`
    );
    expect(prepareBody.prompt).not.toContain('Stable summary marker:');
    expect(prepareBody.prompt).not.toContain('<!-- kilo-review:bitbucket');
    expect(prepareBody.prompt).toContain(`Scratch JSON path: ${scratchPath}`);
    expect(prepareBody.prompt).toContain(
      `bb pr diff ${bitbucketInput.bitbucketPullRequestId} --name-only`
    );
    expect(prepareBody.prompt).toContain(
      `bb comments create-batch ${bitbucketInput.bitbucketPullRequestId} --input - < ${scratchPath}`
    );
    expect(prepareBody.prompt).toContain(
      `bb comments create ${bitbucketInput.bitbucketPullRequestId} --input - < ${scratchPath}`
    );
    expect(prepareBody.prompt).not.toContain('Integration ID:');
    expect(prepareBody.prompt).not.toContain('Finding marker inputs:');
    expect(prepareBody.prompt).not.toContain('BITBUCKET_TOKEN');
    expect(prepareBody.prompt).not.toContain('untrusted caller skill');
  });

  it('keeps the stable review prompt prefix identical across reviews with different identifiers', async () => {
    const fetchMock = mockSuccessfulCloudAgentNextRun();
    const originalPrompt = 'Review this pull request';
    const githubIds = [crypto.randomUUID(), crypto.randomUUID()] as const;
    for (const reviewId of githubIds) {
      const attemptId = crypto.randomUUID();
      const response = await fetchReview('dispatch', '/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewId,
          attemptId,
          authToken: 'test-auth-token',
          sessionInput: { ...githubSessionInput(), prompt: originalPrompt },
          owner: { type: 'user', id: 'user-id', userId: 'user-id' },
          agentVersion: 'v2',
        }),
      });
      expect(response.status).toBe(202);
      await expect(runDurableObjectAlarm(getReviewStub(`${reviewId}:${attemptId}`))).resolves.toBe(
        true
      );
      await fetchReview('statusRead', `/reviews/${reviewId}/status?attemptId=${attemptId}`);
    }
    const githubPrompts = fetchCalls(fetchMock, '/trpc/prepareSession').map(([, init]) =>
      String(JSON.parse(String(init?.body)).prompt)
    );
    expect(githubPrompts).toHaveLength(2);
    expect(githubPrompts[0]).toBe(
      `${originalPrompt}\n\n${buildGitHubCloudReviewSkillCue(githubIds[0])}`
    );
    expect(githubPrompts[1]).toBe(
      `${originalPrompt}\n\n${buildGitHubCloudReviewSkillCue(githubIds[1])}`
    );
    expect(githubPrompts[0]?.startsWith(`${originalPrompt}\n\n`)).toBe(true);
    expect(githubPrompts[1]?.startsWith(`${originalPrompt}\n\n`)).toBe(true);
    expect(githubPrompts[0]?.slice(0, originalPrompt.length)).toBe(
      githubPrompts[1]?.slice(0, originalPrompt.length)
    );

    fetchMock.mockClear();
    const bitbucketInput = bitbucketSessionInput();
    const bitbucketIds = [crypto.randomUUID(), crypto.randomUUID()] as const;
    for (const reviewId of bitbucketIds) {
      const attemptId = crypto.randomUUID();
      const response = await postReview(
        { ...bitbucketInput, prompt: originalPrompt },
        organizationOwner(),
        reviewId,
        attemptId
      );
      expect(response.status).toBe(202);
      await expect(runDurableObjectAlarm(getReviewStub(`${reviewId}:${attemptId}`))).resolves.toBe(
        true
      );
    }
    const bitbucketPrompts = fetchCalls(fetchMock, '/trpc/prepareSession').map(([, init]) =>
      String(JSON.parse(String(init?.body)).prompt)
    );
    if (!bitbucketInput.bitbucketPullRequestId || !bitbucketInput.bitbucketExpectedHeadSha) {
      throw new Error('Expected complete Bitbucket review context');
    }
    expect(bitbucketPrompts).toHaveLength(2);
    for (const [index, reviewId] of bitbucketIds.entries()) {
      const expectedCue = buildBitbucketCloudReviewSkillCue(
        reviewId,
        bitbucketInput.bitbucketPullRequestId,
        bitbucketInput.bitbucketExpectedHeadSha
      );
      expect(bitbucketPrompts[index]).toBe(`${originalPrompt}\n\n${expectedCue}`);
      expect(bitbucketPrompts[index]?.split(expectedCue)).toHaveLength(2);
    }
    expect(bitbucketPrompts[0]?.slice(0, originalPrompt.length)).toBe(
      bitbucketPrompts[1]?.slice(0, originalPrompt.length)
    );
  });

  it('prepares fresh GitLab code-review sessions without selector transport', async () => {
    const fetchMock = mockSuccessfulCloudAgentNextRun();
    const reviewId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const originalPrompt = 'Review this pull request';

    const response = await fetchReview('dispatch', '/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewId,
        attemptId,
        authToken: 'test-auth-token',
        sessionInput: {
          ...gitlabSessionInput(),
          prompt: originalPrompt,
          runtimeSkills: [{ name: 'caller-skill', rawMarkdown: 'untrusted caller skill' }],
        },
        owner: { type: 'user', id: 'user-id', userId: 'user-id' },
      }),
    });

    expect(response.status).toBe(202);
    await expect(runDurableObjectAlarm(getReviewStub(`${reviewId}:${attemptId}`))).resolves.toBe(
      true
    );
    await fetchReview('statusRead', `/reviews/${reviewId}/status?attemptId=${attemptId}`);
    const prepareCall = getFetchCall(fetchMock, '/trpc/prepareSession');
    const prepareBody = JSON.parse(String(prepareCall?.[1]?.body));
    expect(prepareBody).toMatchObject({ platform: 'gitlab' });
    expect(prepareBody.prompt).toBe(originalPrompt);
    expect(prepareBody.prompt).not.toContain(GITHUB_CLOUD_REVIEW_SKILL_NAME);
    expect(prepareBody).not.toHaveProperty('runtimeSkills');
    expect(prepareBody).not.toHaveProperty('gitlabCodeReviewTokenRef');
  });

  it('fresh attempt dispatch does not reuse failed state from an earlier attempt', async () => {
    mockSuccessfulCloudAgentNextRun();
    const reviewId = crypto.randomUUID();
    const attemptA = crypto.randomUUID();
    const attemptB = crypto.randomUUID();

    const failedStub = getReviewStub(`${reviewId}:${attemptA}`);
    await runInDurableObject(failedStub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          reviewId,
          attemptId: attemptA,
          status: 'failed',
          errorMessage: 'old failure',
        })
      );
    });

    const response = await fetchReview('dispatch', '/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewId,
        attemptId: attemptB,
        authToken: 'test-auth-token',
        sessionInput: sessionInput(),
        owner: { type: 'user', id: 'user-id', userId: 'user-id' },
      }),
    });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      reviewId,
      attemptId: attemptB,
      status: expect.stringMatching(/queued|running/),
    });

    const failedStatus = await failedStub.status();
    expect(failedStatus).toMatchObject({ reviewId, attemptId: attemptA, status: 'failed' });
    const freshStatusResponse = await fetchReview(
      'statusRead',
      `/reviews/${reviewId}/status?attemptId=${attemptB}`
    );
    await expect(freshStatusResponse.json()).resolves.toMatchObject({
      reviewId,
      attemptId: attemptB,
      status: expect.stringMatching(/queued|running/),
    });
  });

  it('retry-fresh route requires auth', async () => {
    const response = await SELF.fetch(
      `https://worker.test/reviews/${crypto.randomUUID()}/retry-fresh`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'test' }),
      }
    );

    expect(response.status).toBe(401);
  });

  it('retry-fresh starts a fresh session without continuation APIs', async () => {
    const reviewId = crypto.randomUUID();
    const stub = getReviewStub(reviewId);
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-retry-fresh',
          kiloSessionId: 'ses_retry_fresh',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-retry-fresh', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          reviewId,
          status: 'running',
          sessionId: 'agent-old',
          cliSessionId: 'ses_old',
          sandboxId: 'sandbox-old',
          previousCloudAgentSessionId: 'agent-previous',
          errorMessage: 'Container shutdown: SIGTERM',
          terminalReason: 'sandbox_error',
        })
      );
    });

    const response = await fetchReview('retryFresh', `/reviews/${reviewId}/retry-fresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'agent-old',
        reason: 'Container shutdown: SIGTERM',
        authToken: FRESH_RETRY_TOKEN,
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ success: false, reviewId });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(0);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    expect(fetchCalls(fetchMock, '/trpc/getSessionHealth')).toHaveLength(0);
    expect(fetchCalls(fetchMock, '/trpc/updateSession')).toHaveLength(0);
    expect(fetchCalls(fetchMock, '/trpc/sendMessageV2')).toHaveLength(0);
  });

  it('retry-fresh starts a new retry attempt durable object instead of resetting the failed attempt', async () => {
    const reviewId = crypto.randomUUID();
    const failedAttemptId = crypto.randomUUID();
    const retryAttemptId = crypto.randomUUID();
    const failedStub = getReviewStub(`${reviewId}:${failedAttemptId}`);
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-retry-fresh',
          kiloSessionId: 'ses_retry_fresh',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-retry-fresh', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(failedStub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          reviewId,
          attemptId: failedAttemptId,
          status: 'running',
          sessionId: 'agent-old',
          cliSessionId: 'ses_old',
          errorMessage: 'Container shutdown: SIGTERM',
          terminalReason: 'sandbox_error',
          repositorySize: '100 MB',
          reviewAgents: {
            reviewType: 'standard',
            agents: [{ role: 'standard', model: 'test-model', thinkingEffort: null }],
          },
        })
      );
    });

    const retrySchedulingStartedAt = Date.now();
    const response = await fetchReview('retryFresh', `/reviews/${reviewId}/retry-fresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'agent-old',
        reason: 'Container shutdown: SIGTERM',
        failedAttemptId,
        retryAttemptId,
        authToken: FRESH_RETRY_TOKEN,
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ success: true, reviewId });

    const oldStatus = await failedStub.status();
    expect(oldStatus).toMatchObject({ reviewId, attemptId: failedAttemptId, status: 'running' });
    await expect(storedReview(failedStub)).resolves.toMatchObject({ sandboxRetryAttempted: true });

    const retryStub = getReviewStub(`${reviewId}:${retryAttemptId}`);
    await expect(retryStub.status()).resolves.toMatchObject({
      reviewId,
      attemptId: retryAttemptId,
      status: 'queued',
    });
    await expect(storedReview(retryStub)).resolves.toMatchObject({
      authToken: FRESH_RETRY_TOKEN,
      repositorySize: '100 MB',
      reviewAgents: {
        reviewType: 'standard',
        agents: [{ role: 'standard', model: 'test-model', thinkingEffort: null }],
      },
    });
    const retryAlarm = await storedAlarm(retryStub);
    expectAutoRetryAlarmInRange(retryAlarm, retrySchedulingStartedAt);
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(0);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);

    const ranRetry = await runDurableObjectAlarm(retryStub);
    expect(ranRetry).toBe(true);
    await expect(retryStub.status()).resolves.toMatchObject({
      reviewId,
      attemptId: retryAttemptId,
      status: 'running',
      sessionId: 'agent-retry-fresh',
      cliSessionId: 'ses_retry_fresh',
    });
  });

  it('retry-fresh dispatches with the fresh token after the stored token expired', async () => {
    const reviewId = crypto.randomUUID();
    const failedAttemptId = crypto.randomUUID();
    const retryAttemptId = crypto.randomUUID();
    const failedStub = getReviewStub(`${reviewId}:${failedAttemptId}`);
    // The token persisted with the original dispatch is older than its one-hour
    // lifetime by the time an automatic retry starts. The session mocks below reject
    // it the way cloud-agent-next does, so the retry starts only with the token the
    // retry request carries.
    const expiredDispatchToken = workflowTokenExpiringAt(Math.floor(Date.now() / 1000) - 3600);
    const freshRetryToken = workflowTokenExpiringAt(Math.floor(Date.now() / 1000) + 3600);
    const fetchMock = vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (
        url.includes('/trpc/prepareSession') ||
        url.includes('/trpc/initiateFromKilocodeSessionV2')
      ) {
        const authorization = new Headers(init?.headers).get('Authorization');
        if (isExpiredWorkflowToken(authorization)) {
          return Response.json(
            {
              error: {
                message: 'Invalid or expired token',
                code: -32600,
                data: { code: 'UNAUTHORIZED', httpStatus: 401, path: 'prepareSession' },
              },
            },
            { status: 401 }
          );
        }
        if (url.includes('/trpc/prepareSession')) {
          return trpcSuccess({
            cloudAgentSessionId: 'agent-retry-fresh',
            kiloSessionId: 'ses_retry_fresh',
          });
        }
        return trpcSuccess({ executionId: 'exec-retry-fresh', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(failedStub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          reviewId,
          attemptId: failedAttemptId,
          authToken: expiredDispatchToken,
          status: 'failed',
          terminalReason: 'wrapper_failed',
          sessionId: 'agent-old',
        })
      );
    });

    const response = await fetchReview('retryFresh', `/reviews/${reviewId}/retry-fresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'agent-old',
        reason: 'Wrapper failed',
        failedAttemptId,
        retryAttemptId,
        authToken: freshRetryToken,
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ success: true, reviewId });

    const retryStub = getReviewStub(`${reviewId}:${retryAttemptId}`);
    // The retry keeps the owner of the original dispatch and takes the new token.
    await expect(storedReview(retryStub)).resolves.toMatchObject({
      authToken: freshRetryToken,
      owner: { type: 'user', id: 'user-id', userId: 'user-id' },
    });

    const ranRetry = await runDurableObjectAlarm(retryStub);
    expect(ranRetry).toBe(true);

    // Both requests that carry the workflow token authenticate with the new one, and
    // the execution starts on the session the retry prepared.
    const prepareCall = getFetchCall(fetchMock, '/trpc/prepareSession');
    expect(new Headers(prepareCall?.[1]?.headers).get('Authorization')).toBe(
      `Bearer ${freshRetryToken}`
    );
    const initiateCall = getFetchCall(fetchMock, '/trpc/initiateFromKilocodeSessionV2');
    expect(new Headers(initiateCall?.[1]?.headers).get('Authorization')).toBe(
      `Bearer ${freshRetryToken}`
    );
    await expect(retryStub.status()).resolves.toMatchObject({
      reviewId,
      attemptId: retryAttemptId,
      status: 'running',
      sessionId: 'agent-retry-fresh',
      cliSessionId: 'ses_retry_fresh',
    });
  });

  it.each([
    ['an empty string', ''],
    ['a number', 42],
    ['null', null],
  ])(
    'retry-fresh rejects %s as an invalid workflow token without dispatching',
    async (_label, invalidAuthToken) => {
      const reviewId = crypto.randomUUID();
      const failedAttemptId = crypto.randomUUID();
      const retryAttemptId = crypto.randomUUID();
      const failedStub = getReviewStub(`${reviewId}:${failedAttemptId}`);
      const fetchMock = vi.fn(async () => new Response('unexpected fetch', { status: 500 }));
      globalThis.fetch = fetchMock;
      const warnMock = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        await runInDurableObject(failedStub, async (_instance: CodeReviewOrchestrator, state) => {
          await state.storage.put(
            'state',
            codeReview({ reviewId, attemptId: failedAttemptId, authToken: 'stored-token' })
          );
        });

        const response = await fetchReview('retryFresh', `/reviews/${reviewId}/retry-fresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'agent-old',
            reason: 'Wrapper failed',
            failedAttemptId,
            retryAttemptId,
            authToken: invalidAuthToken,
          }),
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({ error: 'Invalid field: authToken' });
        expect(warnMock).toHaveBeenCalledWith(
          expect.stringContaining('invalid workflow token'),
          expect.objectContaining({
            event: 'retry_fresh_auth_token_invalid',
            reviewId,
          })
        );
        // No retry attempt was started: the retry object holds no state.
        const retryStub = getReviewStub(`${reviewId}:${retryAttemptId}`);
        await expect(storedReview(retryStub)).resolves.toBeUndefined();
        // The failed attempt is left untouched.
        await expect(storedReview(failedStub)).resolves.toMatchObject({
          authToken: 'stored-token',
        });
        expect(hasFetchCall(fetchMock, '/trpc/prepareSession')).toBe(false);
      } finally {
        warnMock.mockRestore();
      }
    }
  );

  it('retry-fresh falls back to the stored token when an older caller sends none', async () => {
    const reviewId = crypto.randomUUID();
    const failedAttemptId = crypto.randomUUID();
    const retryAttemptId = crypto.randomUUID();
    const failedStub = getReviewStub(`${reviewId}:${failedAttemptId}`);
    // A web release that predates the authToken field omits it. The stored token is
    // used so a worker-first rollout does not drop a retry that can still run.
    const storedToken = workflowTokenExpiringAt(Math.floor(Date.now() / 1000) + 600);
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-retry-fallback',
          kiloSessionId: 'ses_retry_fallback',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-retry-fallback', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;
    const warnMock = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await runInDurableObject(failedStub, async (_instance: CodeReviewOrchestrator, state) => {
        await state.storage.put(
          'state',
          codeReview({
            reviewId,
            attemptId: failedAttemptId,
            authToken: storedToken,
            status: 'failed',
            terminalReason: 'wrapper_failed',
          })
        );
      });

      const response = await fetchReview('retryFresh', `/reviews/${reviewId}/retry-fresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'agent-old',
          reason: 'Wrapper failed',
          failedAttemptId,
          retryAttemptId,
        }),
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ success: true, reviewId });
      expect(warnMock).toHaveBeenCalledWith(
        expect.stringContaining('using the stored token'),
        expect.objectContaining({
          event: 'retry_fresh_auth_token_missing_fallback',
          reviewId,
        })
      );

      const retryStub = getReviewStub(`${reviewId}:${retryAttemptId}`);
      await expect(storedReview(retryStub)).resolves.toMatchObject({ authToken: storedToken });

      const ranRetry = await runDurableObjectAlarm(retryStub);
      expect(ranRetry).toBe(true);
      const prepareCall = getFetchCall(fetchMock, '/trpc/prepareSession');
      expect(new Headers(prepareCall?.[1]?.headers).get('Authorization')).toBe(
        `Bearer ${storedToken}`
      );
    } finally {
      warnMock.mockRestore();
    }
  });

  it('retry-fresh ignores mismatched sessions', async () => {
    const reviewId = crypto.randomUUID();
    const stub = getReviewStub(reviewId);

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          reviewId,
          status: 'running',
          sessionId: 'agent-current',
        })
      );
    });

    const response = await fetchReview('retryFresh', `/reviews/${reviewId}/retry-fresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'agent-old',
        reason: 'Container shutdown: SIGTERM',
        authToken: FRESH_RETRY_TOKEN,
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ success: false, reviewId });
    await expect(storedReview(stub)).resolves.toMatchObject({
      status: 'running',
      sessionId: 'agent-current',
    });
  });

  it('retry-fresh ignores exhausted retries', async () => {
    const reviewId = crypto.randomUUID();
    const stub = getReviewStub(reviewId);

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          reviewId,
          status: 'running',
          sessionId: 'agent-current',
          sandboxRetryAttempted: true,
        })
      );
    });

    const response = await fetchReview('retryFresh', `/reviews/${reviewId}/retry-fresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'agent-current',
        reason: 'Container shutdown: SIGTERM',
        authToken: FRESH_RETRY_TOKEN,
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ success: false, reviewId });
  });

  it('queued review alarm retries runReview and transitions to running', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-test-session',
          kiloSessionId: 'ses_test_session',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-test', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    const status = await stub.status();
    expect(status).toMatchObject({
      status: 'running',
      sessionId: 'agent-test-session',
      cliSessionId: 'ses_test_session',
    });
    expect(hasFetchCall(fetchMock, '/trpc/prepareSession')).toBe(true);
    expect(hasFetchCall(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toBe(true);
  });

  it('retries prepareSession once after a sandbox 500 and initiates the retry session', async () => {
    const stub = getReviewStub();
    let prepareCalls = 0;
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        prepareCalls += 1;
        if (prepareCalls === 1) {
          return trpcError(500, 'SandboxError: HTTP error! status: 500 during setup');
        }
        return trpcSuccess({
          cloudAgentSessionId: 'agent-retry-session',
          kiloSessionId: 'ses_retry_session',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-retry', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const retrySchedulingStartedAt = Date.now();
    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);

    const retryRan = await runDurableObjectAlarm(stub);
    expect(retryRan).toBe(true);
    const status = await stub.status();
    expect(status).toMatchObject({
      status: 'running',
      sessionId: 'agent-retry-session',
      cliSessionId: 'ses_retry_session',
    });

    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(2);
    const initiateCalls = fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2');
    expect(initiateCalls).toHaveLength(1);

    await expect(storedReview(stub)).resolves.toMatchObject({
      sandboxRetryAttempted: true,
      status: 'running',
      sessionId: 'agent-retry-session',
      cliSessionId: 'ses_retry_session',
    });

    const failedStatusUpdates = fetchCalls(fetchMock, '/api/internal/code-review-status/').filter(
      call => {
        const init = call[1] as RequestInit | undefined;
        if (typeof init?.body !== 'string') return false;
        return (JSON.parse(init.body) as { status?: string }).status === 'failed';
      }
    );
    expect(failedStatusUpdates).toHaveLength(0);
  });

  it('retries prepareSession from a structured workspace mkdir retry marker', async () => {
    const stub = getReviewStub();
    let prepareCalls = 0;
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        prepareCalls += 1;
        if (prepareCalls === 1) {
          return trpcError(
            500,
            'Failed to create workspace directory: FileSystemError: mkdir operation failed with exit code NaN',
            'INTERNAL_SERVER_ERROR',
            { error: 'sandbox_internal_server_error', retryable: true }
          );
        }
        return trpcSuccess({
          cloudAgentSessionId: 'agent-workspace-retry',
          kiloSessionId: 'ses_workspace_retry',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-workspace-retry', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const retrySchedulingStartedAt = Date.now();
    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);

    const retryRan = await runDurableObjectAlarm(stub);
    expect(retryRan).toBe(true);
    const status = await stub.status();
    expect(status).toMatchObject({
      status: 'running',
      sessionId: 'agent-workspace-retry',
      cliSessionId: 'ses_workspace_retry',
    });

    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(2);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(1);

    await expect(storedReview(stub)).resolves.toMatchObject({
      sandboxRetryAttempted: true,
      status: 'running',
      sessionId: 'agent-workspace-retry',
      cliSessionId: 'ses_workspace_retry',
    });

    const failedStatusUpdates = fetchCalls(fetchMock, '/api/internal/code-review-status/').filter(
      call => {
        const init = call[1] as RequestInit | undefined;
        if (typeof init?.body !== 'string') return false;
        return (JSON.parse(init.body) as { status?: string }).status === 'failed';
      }
    );
    expect(failedStatusUpdates).toHaveLength(0);
  });

  it('retries with a fresh session when initiate reports retryable billing unavailability', async () => {
    const stub = getReviewStub();
    let prepareCalls = 0;
    let initiateCalls = 0;
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        prepareCalls += 1;
        return trpcSuccess({
          cloudAgentSessionId: `agent-billing-retry-${prepareCalls}`,
          kiloSessionId: 'ses_billing_retry',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        initiateCalls += 1;
        if (initiateCalls === 1) {
          return trpcError(
            503,
            'Cloud Agent cannot verify compute billing right now',
            'SERVICE_UNAVAILABLE',
            {
              path: 'initiateFromKilocodeSessionV2',
              error: 'BILLING_UNAVAILABLE',
              retryable: true,
            }
          );
        }
        return trpcSuccess({ executionId: 'exec-billing-retry', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const retrySchedulingStartedAt = Date.now();
    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(1);
    await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);

    const retryRan = await runDurableObjectAlarm(stub);
    expect(retryRan).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'running' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(2);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(2);
    await expect(storedReview(stub)).resolves.toMatchObject({
      sandboxRetryAttempted: true,
      status: 'running',
    });
    expect(lastStatusUpdateBody(fetchMock)).not.toMatchObject({ status: 'failed' });
  });

  it('interrupts the discarded prepared session when a fresh-session retry is scheduled', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-discarded',
          kiloSessionId: 'ses_discarded',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcError(500, 'Container failed with internal server error status: 500');
      }
      if (url.includes('/trpc/interruptSession')) {
        return trpcSuccess({ success: true });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const retrySchedulingStartedAt = Date.now();
    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
    await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);

    const interruptCalls = fetchCalls(fetchMock, '/trpc/interruptSession');
    expect(interruptCalls).toHaveLength(1);
    expect(JSON.parse(String(interruptCalls[0]?.[1]?.body))).toEqual({
      sessionId: 'agent-discarded',
    });
    expect(lastStatusUpdateBody(fetchMock)).not.toMatchObject({ status: 'failed' });
  });

  it('keeps a cancellation that lands while the retry stops the replaced session', async () => {
    const stub = getReviewStub();
    const interruptStarted = deferredSignal();
    const interruptRelease = deferredSignal();
    let interruptCalls = 0;
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-in-flight',
          kiloSessionId: 'ses_in_flight',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcError(500, 'Container failed with internal server error status: 500');
      }
      if (url.includes('/trpc/interruptSession')) {
        interruptCalls += 1;
        if (interruptCalls === 1) {
          interruptStarted.resolve();
          await interruptRelease.promise;
        }
        return trpcSuccess({ success: true });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);

      const alarmRun = instance.alarm();
      await interruptStarted.promise;
      await expect(instance.cancel('superseded')).resolves.toBe(true);
      interruptRelease.resolve();
      await alarmRun;
    });

    const stored = await storedReview(stub);
    expect(stored).toMatchObject({
      status: 'cancelled',
      errorMessage: 'Review cancelled: superseded',
    });
    expect(stored?.sandboxRetryAttempted).not.toBe(true);

    const statusBodies = fetchCalls(fetchMock, '/api/internal/code-review-status/').map(
      ([, init]) =>
        JSON.parse(String((init as RequestInit | undefined)?.body)) as { status?: string }
    );
    const cancelledIndex = statusBodies.findIndex(body => body.status === 'cancelled');
    expect(cancelledIndex).toBeGreaterThanOrEqual(0);
    expect(
      statusBodies.slice(cancelledIndex + 1).filter(body => body.status === 'queued')
    ).toHaveLength(0);

    const alarm = await storedAlarm(stub);
    expect(alarm).toEqual(expect.any(Number));
    if (alarm === null) {
      throw new Error('Expected the cancellation cleanup alarm to stay scheduled');
    }
    expect(alarm).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);
  });

  it('fails the review when billing stays unavailable after the fresh-session retry', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-billing-exhausted',
          kiloSessionId: 'ses_billing_exhausted',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcError(
          503,
          'Cloud Agent cannot verify compute billing right now',
          'SERVICE_UNAVAILABLE',
          {
            path: 'initiateFromKilocodeSessionV2',
            error: 'BILLING_UNAVAILABLE',
            retryable: true,
          }
        );
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    await runDurableObjectAlarm(stub);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });

    await runDurableObjectAlarm(stub);
    await expect(stub.status()).resolves.toMatchObject({ status: 'failed' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(2);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(2);
    await expect(storedReview(stub)).resolves.toMatchObject({
      status: 'failed',
      sandboxRetryAttempted: true,
    });
  });

  it('retries workspace mkdir prose once by default', async () => {
    const stub = getReviewStub();
    let prepareCalls = 0;
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        prepareCalls += 1;
        if (prepareCalls === 1) {
          return trpcError(
            500,
            'Failed to create workspace directory: FileSystemError: mkdir operation failed with exit code NaN'
          );
        }
        return trpcSuccess({
          cloudAgentSessionId: 'agent-workspace-prose-retry',
          kiloSessionId: 'ses_workspace_prose_retry',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-workspace-prose-retry', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const retrySchedulingStartedAt = Date.now();
    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);

    const retryRan = await runDurableObjectAlarm(stub);
    expect(retryRan).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({
      status: 'running',
      sessionId: 'agent-workspace-prose-retry',
      cliSessionId: 'ses_workspace_prose_retry',
    });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(2);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(1);
    await expect(storedReview(stub)).resolves.toMatchObject({
      sandboxRetryAttempted: true,
      status: 'running',
      sessionId: 'agent-workspace-prose-retry',
      cliSessionId: 'ses_workspace_prose_retry',
    });
  });

  it.each([
    {
      name: 'workspace admission low disk',
      response: () =>
        trpcError(
          500,
          'Failed to start wrapper: Workspace admission rejected: 1036 MB available below 2048 MB threshold after cleanup'
        ),
      sessionId: 'agent-workspace-admission-retry',
      cliSessionId: 'ses_workspace_admission_retry',
    },
    {
      name: 'git clone timeout',
      response: () => trpcError(500, 'git clone timed out after 600000ms'),
      sessionId: 'agent-git-clone-timeout-retry',
      cliSessionId: 'ses_git_clone_timeout_retry',
    },
    {
      name: 'durable object storage timeout',
      response: () => trpcError(500, 'durable object storage operation exceeded timeout'),
      sessionId: 'agent-do-storage-timeout-retry',
      cliSessionId: 'ses_do_storage_timeout_retry',
    },
  ])(
    'retries prepareSession once after transient $name',
    async ({ response, sessionId, cliSessionId }) => {
      await expectPrepareFailureSchedulesFreshRetry(response, sessionId, cliSessionId);
    }
  );

  it.each([
    {
      name: 'wrapper cleanup blocked',
      response: () => trpcError(500, 'Wrapper cleanup is required before delivery can launch'),
      sessionId: 'agent-wrapper-cleanup-retry',
      cliSessionId: 'ses_wrapper_cleanup_retry',
    },
    {
      name: 'missing git executable',
      response: () => trpcError(500, "ENOENT: no such file or directory, posix_spawn 'git'"),
      sessionId: 'agent-missing-git-retry',
      cliSessionId: 'ses_missing_git_retry',
    },
    {
      name: 'checkout local changes conflict',
      response: () =>
        trpcError(
          500,
          'Failed to checkout pull ref refs/pull/68/head: error: Your local changes to the following files would be overwritten by checkout:\n\tbuild_gui_exe.bat\nPlease commit your changes or stash them before you switch branches.'
        ),
      sessionId: 'agent-checkout-conflict-retry',
      cliSessionId: 'ses_checkout_conflict_retry',
    },
    {
      name: 'session snapshot restore failure',
      response: () =>
        trpcError(500, 'Session snapshot restore failed: kilo import failed exitCode=1'),
      sessionId: 'agent-snapshot-restore-retry',
      cliSessionId: 'ses_snapshot_restore_retry',
    },
    {
      name: 'durable object storage reset',
      response: () =>
        trpcError(
          500,
          'Internal error while starting up Durable Object storage caused object to be reset.'
        ),
      sessionId: 'agent-do-storage-reset-retry',
      cliSessionId: 'ses_do_storage_reset_retry',
    },
  ])('retries prepareSession once after $name', async ({ response, sessionId, cliSessionId }) => {
    await expectPrepareFailureSchedulesFreshRetry(response, sessionId, cliSessionId);
  });

  it.each([
    {
      name: '500 network connection lost',
      firstPrepare: () =>
        trpcError(
          500,
          '{"error":{"message":"Network connection lost.","code":-32603,"data":{"code":"INTERNAL_SERVER_ERROR","httpStatus":500,"path":"prepareSession","clientError":{"code":"INTERNAL_SERVER_ERROR","message":"Network connection lost.","retryable":true}}}}'
        ),
      sessionId: 'agent-network-lost-retry',
      cliSessionId: 'ses_network_lost_retry',
    },
    {
      name: 'thrown Durable Object reset for code update',
      firstPrepare: () => {
        throw new Error('Durable Object reset because its code was updated.');
      },
      sessionId: 'agent-do-reset-retry',
      cliSessionId: 'ses_do_reset_retry',
    },
    {
      name: 'thrown Durable Object instance no longer active',
      firstPrepare: () => {
        throw new Error(
          'Connection closed: this Durable Object instance is no longer active. Reconnect or retry the request.'
        );
      },
      sessionId: 'agent-do-inactive-retry',
      cliSessionId: 'ses_do_inactive_retry',
    },
  ])(
    'retries prepareSession once after transient transport error: $name',
    async ({ firstPrepare, sessionId, cliSessionId }) => {
      await expectPrepareFailureSchedulesFreshRetry(firstPrepare, sessionId, cliSessionId);
    }
  );

  it('retries prepareSession once after wrapper waitForPort readiness timeout', async () => {
    const stub = getReviewStub();
    let prepareCalls = 0;
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        prepareCalls += 1;
        if (prepareCalls === 1) {
          return trpcError(
            500,
            'Wrapper did not become ready on port 5353 within 30000ms: waitForPort timed out'
          );
        }
        return trpcSuccess({
          cloudAgentSessionId: 'agent-wrapper-timeout-retry',
          kiloSessionId: 'ses_wrapper_timeout_retry',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-wrapper-timeout-retry', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const retrySchedulingStartedAt = Date.now();
    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);

    const retryRan = await runDurableObjectAlarm(stub);
    expect(retryRan).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({
      status: 'running',
      sessionId: 'agent-wrapper-timeout-retry',
      cliSessionId: 'ses_wrapper_timeout_retry',
    });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(2);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(1);
    await expect(storedReview(stub)).resolves.toMatchObject({ sandboxRetryAttempted: true });
  });

  it('retries prepareSession once after wrapper kilo server startup timeout', async () => {
    const stub = getReviewStub();
    let prepareCalls = 0;
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        prepareCalls += 1;
        if (prepareCalls === 1) {
          return trpcError(
            500,
            'Wrapper did not become ready on port 5353 within 30000ms: waitForPort timed out | wrapperFileLog: failed to start kilo server: Timeout waiting for server to start after 45000ms'
          );
        }
        return trpcSuccess({
          cloudAgentSessionId: 'agent-kilo-startup-retry',
          kiloSessionId: 'ses_kilo_startup_retry',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-kilo-startup-retry', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const retrySchedulingStartedAt = Date.now();
    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);

    const retryRan = await runDurableObjectAlarm(stub);
    expect(retryRan).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({
      status: 'running',
      sessionId: 'agent-kilo-startup-retry',
      cliSessionId: 'ses_kilo_startup_retry',
    });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(2);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(1);
    await expect(storedReview(stub)).resolves.toMatchObject({ sandboxRetryAttempted: true });
  });

  it('retries prepareSession once after wrapper version mismatch', async () => {
    const stub = getReviewStub();
    let prepareCalls = 0;
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        prepareCalls += 1;
        if (prepareCalls === 1) {
          return trpcError(
            500,
            'Wrapper version mismatch after startup: expected 2.0.0, got 1.9.9'
          );
        }
        return trpcSuccess({
          cloudAgentSessionId: 'agent-wrapper-version-retry',
          kiloSessionId: 'ses_wrapper_version_retry',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-wrapper-version-retry', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const retrySchedulingStartedAt = Date.now();
    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);

    const retryRan = await runDurableObjectAlarm(stub);
    expect(retryRan).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({
      status: 'running',
      sessionId: 'agent-wrapper-version-retry',
      cliSessionId: 'ses_wrapper_version_retry',
    });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(2);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(1);
    await expect(storedReview(stub)).resolves.toMatchObject({ sandboxRetryAttempted: true });
  });

  it('fails after a second sandbox 500 without initiating', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(500, 'SandboxError: HTTP error! status: 500 during setup');
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const retrySchedulingStartedAt = Date.now();
    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);

    const retryRan = await runDurableObjectAlarm(stub);
    expect(retryRan).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({
      status: 'failed',
      terminalReason: 'sandbox_error',
    });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(2);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    await expect(storedReview(stub)).resolves.toMatchObject({
      status: 'failed',
      sandboxRetryAttempted: true,
    });
  });

  it('cancels a running review through Cloud Agent Next interruption', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/interruptSession')) {
        return trpcSuccess({ success: true });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({ status: 'running', sessionId: 'agent-running' })
      );
    });

    await expect(stub.cancel('Cancelled by user', 'user_cancelled')).resolves.toBe(true);
    await expect(stub.status()).resolves.toMatchObject({
      status: 'cancelled',
      errorMessage: 'Review cancelled: Cancelled by user',
      terminalReason: 'user_cancelled',
    });
    expect(lastStatusUpdateBody(fetchMock)).toMatchObject({
      status: 'cancelled',
      terminalReason: 'user_cancelled',
    });
    expect(fetchCalls(fetchMock, '/trpc/interruptSession')).toHaveLength(1);
  });

  it('interrupts the cloud agent session when the status callback fails', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return new Response('status unavailable', { status: 500 });
      }
      if (url.includes('/trpc/interruptSession')) {
        return trpcSuccess({ success: true });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({ status: 'running', sessionId: 'agent-status-write-fails' })
      );
    });

    const cancellationError = await runInDurableObject(
      stub,
      async (instance: CodeReviewOrchestrator) => {
        try {
          await instance.cancel('superseded');
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
        return null;
      }
    );
    expect(cancellationError).toMatch(/Failed to update DB status/);

    expect(fetchCalls(fetchMock, '/trpc/interruptSession')).toHaveLength(1);

    const interruptIndex = fetchMock.mock.calls.findIndex(([request]) =>
      String(request).includes('/trpc/interruptSession')
    );
    const cancelledPostIndex = fetchMock.mock.calls.findIndex(
      ([request, init]) =>
        String(request).includes('/api/internal/code-review-status/') &&
        String((init as RequestInit | undefined)?.body).includes('"status":"cancelled"')
    );
    expect(interruptIndex).toBeGreaterThanOrEqual(0);
    expect(cancelledPostIndex).toBeGreaterThanOrEqual(0);
    expect(interruptIndex).toBeLessThan(cancelledPostIndex);

    await expect(storedReview(stub)).resolves.toMatchObject({ status: 'running' });
  });

  it('refuses a redirected status callback without requesting the redirect target', async () => {
    const stub = getReviewStub();
    const records: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = redirectingStatusCallbackFetch(records);

    const error = await runInDurableObject(
      stub,
      async (instance: CodeReviewOrchestrator, state) => {
        try {
          await state.storage.put(
            'state',
            codeReview({
              status: 'running',
              sessionId: 'agent-status-redirect',
              attemptId: 'attempt-status-redirect',
            })
          );
          await instance.cancel('redirect');
        } catch (caught) {
          return caught instanceof Error ? caught.message : String(caught);
        }
        return null;
      }
    );

    expect(error).toMatch(/Failed to update DB status: 307/);
    const statusCall = records.find(record =>
      record.url.includes('/api/internal/code-review-status/')
    );
    expect(statusCall?.init?.redirect).toBe('manual');
    expect(records.filter(record => record.url === STATUS_CALLBACK_REDIRECT_TARGET)).toHaveLength(
      0
    );
  });

  it('keeps the review cancellable when the status callback fails', async () => {
    const stub = getReviewStub();
    let statusCallbackHealthy = false;
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        if (statusCallbackHealthy) {
          return Response.json({ success: true });
        }
        return new Response('status unavailable', { status: 500 });
      }
      if (url.includes('/trpc/interruptSession')) {
        return trpcSuccess({ success: true });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({ status: 'running', sessionId: 'agent-status-write-retry' })
      );
    });

    const cancellationError = await runInDurableObject(
      stub,
      async (instance: CodeReviewOrchestrator) => {
        try {
          await instance.cancel('superseded');
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
        return null;
      }
    );
    expect(cancellationError).toMatch(/Failed to update DB status/);
    await expect(storedReview(stub)).resolves.toMatchObject({ status: 'running' });

    statusCallbackHealthy = true;

    await expect(stub.cancel('superseded')).resolves.toBe(true);
    await expect(storedReview(stub)).resolves.toMatchObject({
      status: 'cancelled',
      errorMessage: 'Review cancelled: superseded',
    });
    expect(fetchCalls(fetchMock, '/trpc/interruptSession')).toHaveLength(2);

    const alarm = await storedAlarm(stub);
    expect(alarm).toEqual(expect.any(Number));
    if (alarm === null) {
      throw new Error('Expected cleanup alarm to be scheduled');
    }
    expect(alarm).toBeGreaterThan(Date.now());
  });

  it('leaves a queued review cancellable and does not start it when the status callback fails', async () => {
    const stub = getReviewStub();
    const statusCallbackHealthy = false;
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        if (statusCallbackHealthy) {
          return Response.json({ success: true });
        }
        return new Response('status unavailable', { status: 500 });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-unexpected',
          kiloSessionId: 'ses_unexpected',
        });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    const scheduledAlarm = Date.now() + 30_000;
    const firstAttempt = await runInDurableObject(
      stub,
      async (instance: CodeReviewOrchestrator, state) => {
        await state.storage.put('state', codeReview());
        await state.storage.setAlarm(scheduledAlarm);

        let cancellationError: string | null = null;
        try {
          await instance.cancel('superseded');
        } catch (error) {
          cancellationError = error instanceof Error ? error.message : String(error);
        }

        const restoredAlarm = await state.storage.getAlarm();

        // The queued fallback fires while the cancellation is still unrecorded.
        await instance.runReview();

        return {
          cancellationError,
          restoredAlarm,
          storedState: await state.storage.get<CodeReview>('state'),
          alarm: await state.storage.getAlarm(),
        };
      }
    );

    expect(firstAttempt.cancellationError).toMatch(/Failed to update DB status/);
    expect(firstAttempt.restoredAlarm).toBe(scheduledAlarm);
    // The fallback settles the queued review locally so cleanup reclaims it.
    expect(firstAttempt.storedState).toMatchObject({ status: 'cancelled' });
    expect(firstAttempt.alarm).toEqual(expect.any(Number));
    if (firstAttempt.alarm === null) {
      throw new Error('Expected a cleanup alarm after the settled cancellation');
    }
    expect(firstAttempt.alarm).toBeGreaterThanOrEqual(Date.now() + 6 * 24 * 60 * 60 * 1000);
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(0);

    const runningPosts = fetchMock.mock.calls.filter(
      ([request, init]) =>
        String(request).includes('/api/internal/code-review-status/') &&
        String((init as RequestInit | undefined)?.body).includes('"status":"running"')
    );
    expect(runningPosts).toHaveLength(0);

    // The review is settled, so a further cancel reports that it is no longer running.
    await expect(stub.cancel('superseded')).resolves.toBe(false);
  });

  it('records the pending cancellation when the status callback recovers', async () => {
    const stub = getReviewStub();
    let statusCallbackHealthy = false;
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        if (statusCallbackHealthy) {
          return Response.json({ success: true });
        }
        return new Response('status unavailable', { status: 500 });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-unexpected',
          kiloSessionId: 'ses_unexpected',
        });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    const outcome = await runInDurableObject(
      stub,
      async (instance: CodeReviewOrchestrator, state) => {
        await state.storage.put('state', codeReview());

        let cancellationError: string | null = null;
        try {
          await instance.cancel('Cancelled by user', 'user_cancelled');
        } catch (error) {
          cancellationError = error instanceof Error ? error.message : String(error);
        }

        statusCallbackHealthy = true;

        // The queued fallback fires after the backend recovered.
        await instance.runReview();

        return {
          cancellationError,
          storedState: await state.storage.get<CodeReview>('state'),
          alarm: await state.storage.getAlarm(),
        };
      }
    );

    expect(outcome.cancellationError).toMatch(/Failed to update DB status/);
    expect(outcome.storedState).toMatchObject({
      status: 'cancelled',
      errorMessage: 'Review cancelled',
      terminalReason: 'user_cancelled',
    });
    expect(outcome.alarm).toEqual(expect.any(Number));
    if (outcome.alarm === null) {
      throw new Error('Expected a cleanup alarm after the recorded cancellation');
    }
    expect(outcome.alarm).toBeGreaterThanOrEqual(Date.now() + 6 * 24 * 60 * 60 * 1000);
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(0);

    // The fallback recorded the cancellation through the backend, not just locally.
    const cancelledPosts = fetchCalls(fetchMock, '/api/internal/code-review-status/').filter(
      ([, init]) => String((init as RequestInit | undefined)?.body).includes('"status":"cancelled"')
    );
    expect(cancelledPosts).toHaveLength(2);
    const recoveredBody = JSON.parse(
      String((cancelledPosts.at(-1)?.[1] as RequestInit | undefined)?.body)
    ) as Record<string, unknown>;
    expect(recoveredBody).toMatchObject({
      status: 'cancelled',
      terminalReason: 'user_cancelled',
    });
  });

  it('keeps the first caller terminal reason when a retry cancel omits it', async () => {
    const stub = getReviewStub();
    let statusCallbackHealthy = false;
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        if (statusCallbackHealthy) {
          return Response.json({ success: true });
        }
        return new Response('status unavailable', { status: 500 });
      }
      if (url.includes('/trpc/interruptSession')) {
        return trpcSuccess({ success: true });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    const outcome = await runInDurableObject(
      stub,
      async (instance: CodeReviewOrchestrator, state) => {
        await state.storage.put(
          'state',
          codeReview({ status: 'running', sessionId: 'agent-running' })
        );

        let firstError: string | null = null;
        try {
          await instance.cancel('Cancelled by user', 'user_cancelled');
        } catch (error) {
          firstError = error instanceof Error ? error.message : String(error);
        }

        statusCallbackHealthy = true;
        const secondResult = await instance.cancel('Retried cancel');

        return {
          firstError,
          secondResult,
          storedState: await state.storage.get<CodeReview>('state'),
        };
      }
    );

    expect(outcome.firstError).toMatch(/Failed to update DB status/);
    expect(outcome.secondResult).toBe(true);
    expect(outcome.storedState).toMatchObject({
      status: 'cancelled',
      errorMessage: 'Review cancelled: Retried cancel',
      terminalReason: 'user_cancelled',
    });
    expect(lastStatusUpdateBody(fetchMock)).toMatchObject({
      status: 'cancelled',
      terminalReason: 'user_cancelled',
    });
  });

  it('does not prepare a session when the review is cancelled during the first status update', async () => {
    const stub = getReviewStub();
    const runningUpdateStarted = deferredSignal();
    const runningUpdateRelease = deferredSignal();
    const fetchMock = vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        const body = JSON.parse(String(init?.body));
        if (body.status === 'running') {
          runningUpdateStarted.resolve();
          await runningUpdateRelease.promise;
        }
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-unexpected',
          kiloSessionId: 'ses_unexpected',
        });
      }
      if (url.includes('/trpc/interruptSession')) {
        return trpcSuccess({ success: true });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-unexpected', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());

      const runPromise = instance.runReview();
      await runningUpdateStarted.promise;
      await expect(instance.cancel('superseded')).resolves.toBe(true);
      runningUpdateRelease.resolve();
      await runPromise;
    });

    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(0);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    expect(fetchCalls(fetchMock, '/trpc/interruptSession')).toHaveLength(0);
    await expect(storedReview(stub)).resolves.toMatchObject({
      status: 'cancelled',
      errorMessage: 'Review cancelled: superseded',
    });
  });

  it('does not initiate a prepared session when the review is cancelled in flight', async () => {
    const stub = getReviewStub();
    const prepareStarted = deferredSignal();
    const prepareRelease = deferredSignal();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        prepareStarted.resolve();
        await prepareRelease.promise;
        return trpcSuccess({
          cloudAgentSessionId: 'agent-cancelled-in-flight',
          kiloSessionId: 'ses_cancelled_in_flight',
        });
      }
      if (url.includes('/trpc/interruptSession')) {
        return trpcSuccess({ success: false, message: 'No session work to interrupt' });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-cancelled-in-flight', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());

      const runPromise = instance.runReview();
      await prepareStarted.promise;
      await expect(instance.cancel('superseded')).resolves.toBe(true);
      prepareRelease.resolve();
      await runPromise;
    });

    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    const interruptCalls = fetchCalls(fetchMock, '/trpc/interruptSession');
    expect(interruptCalls).toHaveLength(1);
    expect(JSON.parse(String(interruptCalls[0]?.[1]?.body))).toMatchObject({
      sessionId: 'agent-cancelled-in-flight',
    });

    const stored = await storedReview(stub);
    expect(stored).toMatchObject({
      status: 'cancelled',
      errorMessage: 'Review cancelled: superseded',
    });
    expect(stored?.sessionId).toBeUndefined();
  });

  it('abandons a prepared session when the status update reports a terminal review', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        const body = JSON.parse(String(init?.body));
        if (body.sessionId === 'agent-terminal') {
          return Response.json({
            success: true,
            message: 'Review already in terminal state',
            currentStatus: 'cancelled',
            terminalReason: 'superseded',
          });
        }
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-terminal',
          kiloSessionId: 'ses_terminal',
        });
      }
      if (url.includes('/trpc/interruptSession')) {
        return trpcSuccess({ success: false, message: 'No session work to interrupt' });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-terminal', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);

    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    const interruptCalls = fetchCalls(fetchMock, '/trpc/interruptSession');
    expect(interruptCalls).toHaveLength(1);
    expect(JSON.parse(String(interruptCalls[0]?.[1]?.body))).toMatchObject({
      sessionId: 'agent-terminal',
    });

    await expect(storedReview(stub)).resolves.toMatchObject({
      status: 'cancelled',
      terminalReason: 'superseded',
    });
  });

  it('abandons a follow-up execution when the review is cancelled while the message is sent', async () => {
    const stub = getReviewStub();
    const previousSessionId = 'agent_previous_cancelled_in_flight';
    const sendStarted = deferredSignal();
    const sendRelease = deferredSignal();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/getSessionHealth')) {
        return trpcSuccess({
          cloudAgentSessionId: previousSessionId,
          sandboxId: 'ses-healthy',
          sandboxStatus: 'healthy',
          executionHealth: 'none',
        });
      }
      if (url.includes('/trpc/updateSession')) {
        return trpcSuccess({ success: true });
      }
      if (url.includes('/trpc/sendMessageV2')) {
        sendStarted.resolve();
        await sendRelease.promise;
        return trpcSuccess({ executionId: 'exec-followup-cancelled', status: 'running' });
      }
      if (url.includes('/trpc/interruptSession')) {
        return trpcSuccess({ success: true });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          previousCloudAgentSessionId: previousSessionId,
          sessionInput: gitlabSessionInput(),
        })
      );

      const runPromise = instance.runReview();
      await sendStarted.promise;
      await expect(instance.cancel('superseded')).resolves.toBe(true);
      sendRelease.resolve();
      await runPromise;
    });

    expect(fetchCalls(fetchMock, '/trpc/sendMessageV2')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(0);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    const interruptCalls = fetchCalls(fetchMock, '/trpc/interruptSession');
    expect(interruptCalls).toHaveLength(1);
    expect(JSON.parse(String(interruptCalls[0]?.[1]?.body))).toMatchObject({
      sessionId: previousSessionId,
    });

    await expect(storedReview(stub)).resolves.toMatchObject({
      status: 'cancelled',
      errorMessage: 'Review cancelled: superseded',
    });
  });

  it('does not retry billing failures from prepareSession', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(402, 'Insufficient credits: $1 minimum required', 'PAYMENT_REQUIRED');
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'failed' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    expect(lastStatusUpdateBody(fetchMock)).toMatchObject({
      status: 'failed',
      terminalReason: 'billing',
    });
    await expect(storedReview(stub)).resolves.toMatchObject({
      status: 'failed',
      terminalReason: 'billing',
    });
  });

  it('does not retry cancelled prepareSession body failures', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(500, 'User cancelled during setup');
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'failed' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    const stored = await storedReview(stub);
    expect(stored).toMatchObject({ status: 'failed' });
    expect(stored?.sandboxRetryAttempted).toBeUndefined();
  });

  it('does not retry unexpected local prepareSession errors', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        throw new Error('Zod validation failed before request completed');
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'failed' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    const stored = await storedReview(stub);
    expect(stored).toMatchObject({ status: 'failed' });
    expect(stored?.sandboxRetryAttempted).toBeUndefined();
  });

  it('does not retry deterministic prepareSession 400 failures', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(400, 'Branch not found: main', 'BAD_REQUEST');
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'failed' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    const stored = await storedReview(stub);
    expect(stored).toMatchObject({ status: 'failed' });
    expect(stored?.sandboxRetryAttempted).toBeUndefined();
  });

  it('maps an unclassified prepareSession 500 failure to upstream_error', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(500, 'Unexpected cloud-agent-next service failure');
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({
      status: 'failed',
      terminalReason: 'upstream_error',
    });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    expect(lastStatusUpdateBody(fetchMock)).toMatchObject({
      status: 'failed',
      terminalReason: 'upstream_error',
    });
    const stored = await storedReview(stub);
    expect(stored).toMatchObject({ status: 'failed', terminalReason: 'upstream_error' });
    expect(stored?.sandboxRetryAttempted).toBeUndefined();
  });

  it('maps prepareSession 500 Authentication unavailable failures to upstream_error', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(500, 'Authentication unavailable', 'INTERNAL_SERVER_ERROR');
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({
      status: 'failed',
      terminalReason: 'upstream_error',
    });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    expect(lastStatusUpdateBody(fetchMock)).toMatchObject({
      status: 'failed',
      terminalReason: 'upstream_error',
    });
    const stored = await storedReview(stub);
    expect(stored).toMatchObject({ status: 'failed', terminalReason: 'upstream_error' });
    expect(stored?.sandboxRetryAttempted).toBeUndefined();
  });

  it.each(['Service token refused', 'Internal API secret not configured'])(
    'does not map prepareSession 500 configuration refusal %s to upstream_error',
    async message => {
      const stub = getReviewStub();
      const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
        const url = String(request);
        if (url.includes('/api/internal/code-review-status/')) {
          return Response.json({ success: true });
        }
        if (url.includes('/trpc/prepareSession')) {
          return trpcError(500, message, 'INTERNAL_SERVER_ERROR');
        }
        return new Response('unexpected fetch', { status: 500 });
      });
      globalThis.fetch = fetchMock;

      await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
        await state.storage.put('state', codeReview());
        await state.storage.setAlarm(Date.now() + 30_000);
      });

      const ran = await runDurableObjectAlarm(stub);

      expect(ran).toBe(true);
      await expect(stub.status()).resolves.toMatchObject({ status: 'failed' });
      expect(lastStatusUpdateBody(fetchMock)).not.toHaveProperty('terminalReason');
      const stored = await storedReview(stub);
      expect(stored).toMatchObject({ status: 'failed' });
      expect(stored?.terminalReason).toBeUndefined();
      expect(stored?.sandboxRetryAttempted).toBeUndefined();
    }
  );

  it.each([
    { status: 401, code: 'UNAUTHORIZED', message: 'Invalid or expired token' },
    { status: 403, code: 'FORBIDDEN', message: 'Organization trial has expired.' },
  ])(
    'does not map customer-side prepareSession $status failures to upstream_error',
    async ({ status, code, message }) => {
      const stub = getReviewStub();
      const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
        const url = String(request);
        if (url.includes('/api/internal/code-review-status/')) {
          return Response.json({ success: true });
        }
        if (url.includes('/trpc/prepareSession')) {
          return trpcError(status, message, code);
        }
        return new Response('unexpected fetch', { status: 500 });
      });
      globalThis.fetch = fetchMock;

      await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
        await state.storage.put('state', codeReview());
        await state.storage.setAlarm(Date.now() + 30_000);
      });

      const ran = await runDurableObjectAlarm(stub);

      expect(ran).toBe(true);
      await expect(stub.status()).resolves.toMatchObject({ status: 'failed' });
      expect(lastStatusUpdateBody(fetchMock)).not.toHaveProperty('terminalReason');
      const stored = await storedReview(stub);
      expect(stored).toMatchObject({ status: 'failed' });
      expect(stored?.terminalReason).toBeUndefined();
    }
  );

  it('maps selected-model prepareSession 400 failures to action-required terminal reason', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(
          400,
          'Selected model is not available for this cloud agent session',
          'BAD_REQUEST'
        );
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({
      status: 'failed',
      terminalReason: 'selected_model_unavailable',
    });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    expect(lastStatusUpdateBody(fetchMock)).toMatchObject({
      status: 'failed',
      terminalReason: 'selected_model_unavailable',
    });
    await expect(storedReview(stub)).resolves.toMatchObject({
      status: 'failed',
      terminalReason: 'selected_model_unavailable',
    });
  });

  it('maps provider-routing prepareSession failures to action-required terminal reason', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(
          400,
          'Not Found: {"error":"No eligible provider can serve the selected model.","error_type":"provider_not_allowed","message":"No eligible provider can serve the selected model. Select another model or update the provider routing settings."}',
          'BAD_REQUEST'
        );
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({
      status: 'failed',
      terminalReason: 'selected_model_unavailable',
    });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    expect(lastStatusUpdateBody(fetchMock)).toMatchObject({
      status: 'failed',
      terminalReason: 'selected_model_unavailable',
    });
    await expect(storedReview(stub)).resolves.toMatchObject({
      status: 'failed',
      terminalReason: 'selected_model_unavailable',
    });
  });

  it('maps model-not-allowed prepareSession 400 failures to action-required terminal reason', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(
          400,
          'Not Found: The requested model is not allowed for your team.',
          'BAD_REQUEST'
        );
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({
      status: 'failed',
      terminalReason: 'selected_model_unavailable',
    });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    expect(lastStatusUpdateBody(fetchMock)).toMatchObject({
      status: 'failed',
      terminalReason: 'selected_model_unavailable',
    });
  });

  it('does not retry configured-session lookup failures nested in wrapper readiness output', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(
          500,
          'Wrapper did not become ready on port 5353 within 30000ms: waitForPort timed out | wrapperFileLog: configured session ses_missing not found: Session get returned no data for ses_missing'
        );
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'failed' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    const stored = await storedReview(stub);
    expect(stored).toMatchObject({ status: 'failed' });
    expect(stored?.sandboxRetryAttempted).toBeUndefined();
  });

  it('does not retry repo-specific checkout failures that surface as prepareSession 500s', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(
          500,
          'SandboxError: HTTP error! status: 500 during setup | Failed to checkout pull ref: Object does not exist on the server'
        );
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'failed' });
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    const stored = await storedReview(stub);
    expect(stored).toMatchObject({ status: 'failed' });
    expect(stored?.sandboxRetryAttempted).toBeUndefined();
  });

  it('always prepares a fresh Bitbucket session instead of continuing a previous session', async () => {
    const stub = getReviewStub();
    const previousSessionId = 'agent_previous_bitbucket_session';
    const fetchMock = mockSuccessfulCloudAgentNextRun();

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          previousCloudAgentSessionId: previousSessionId,
          sessionInput: bitbucketSessionInput(),
        })
      );
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({
      status: 'running',
      sessionId: 'agent-fresh',
      cliSessionId: 'ses_fresh',
    });
    expect(fetchCalls(fetchMock, '/trpc/getSessionHealth')).toHaveLength(0);
    expect(fetchCalls(fetchMock, '/trpc/updateSession')).toHaveLength(0);
    expect(fetchCalls(fetchMock, '/trpc/sendMessageV2')).toHaveLength(0);
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(1);
  });

  it('continues a healthy previous cloud-agent-next session for follow-up reviews', async () => {
    const stub = getReviewStub();
    const previousSessionId = 'agent_previous_session';
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/getSessionHealth')) {
        return trpcSuccess({
          cloudAgentSessionId: previousSessionId,
          sandboxId: 'ses-healthy',
          sandboxStatus: 'healthy',
          executionHealth: 'none',
        });
      }
      if (url.includes('/trpc/updateSession')) {
        return trpcSuccess({ success: true });
      }
      if (url.includes('/trpc/sendMessageV2')) {
        return trpcSuccess({ executionId: 'exec-followup', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          previousCloudAgentSessionId: previousSessionId,
          sessionInput: gitlabSessionInput(),
        })
      );
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    const status = await stub.status();
    expect(status).toMatchObject({
      status: 'running',
      sessionId: previousSessionId,
    });
    expect(status.cliSessionId).toBeUndefined();
    expect(hasFetchCall(fetchMock, '/trpc/getSessionHealth')).toBe(true);
    expect(hasFetchCall(fetchMock, '/trpc/updateSession')).toBe(true);
    expect(hasFetchCall(fetchMock, '/trpc/sendMessageV2')).toBe(true);
    expect(hasFetchCall(fetchMock, '/trpc/prepareSession')).toBe(false);
    expect(hasFetchCall(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toBe(false);
    const updateCall = getFetchCall(fetchMock, '/trpc/updateSession');
    const updateBody = JSON.parse(String(updateCall?.[1]?.body));
    expect(updateBody).not.toHaveProperty('gitlabCodeReviewTokenRef');
    expect(updateBody).not.toHaveProperty('gitlabCodeReviewRepositoryUrl');
  });

  function followupFetchMock(input: { health: Record<string, unknown> }) {
    return vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/getSessionHealth')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent_previous_allocation',
          sandboxStatus: 'healthy',
          executionHealth: 'none',
          ...input.health,
        });
      }
      if (url.includes('/trpc/updateSession')) {
        return trpcSuccess({ success: true });
      }
      if (url.includes('/trpc/sendMessageV2')) {
        return trpcSuccess({ executionId: 'exec-followup', status: 'running' });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-fresh-allocation',
          kiloSessionId: 'ses_fresh_allocation',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-fresh', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
  }

  async function runFollowupWith(input: SessionInput): Promise<void> {
    const stub = getReviewStub();
    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          previousCloudAgentSessionId: 'agent_previous_allocation',
          sessionInput: input,
        })
      );
      await state.storage.setAlarm(Date.now() + 30_000);
    });
    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);
  }

  it('continues a follow-up when the stored allocation matches and is authorized', async () => {
    const fetchMock = followupFetchMock({
      health: { sandboxAllocation: 'vercel-small', sandboxAllocationAuthorized: true },
    });
    globalThis.fetch = fetchMock;

    await runFollowupWith({ ...gitlabSessionInput(), sandboxAllocation: 'vercel-small' });

    expect(hasFetchCall(fetchMock, '/trpc/sendMessageV2')).toBe(true);
    expect(hasFetchCall(fetchMock, '/trpc/prepareSession')).toBe(false);
  });

  it('starts a fresh session when the review chose a new allocation', async () => {
    const fetchMock = followupFetchMock({ health: {} });
    globalThis.fetch = fetchMock;

    await runFollowupWith({ ...gitlabSessionInput(), sandboxAllocation: 'vercel-small' });

    expect(hasFetchCall(fetchMock, '/trpc/sendMessageV2')).toBe(false);
    expect(hasFetchCall(fetchMock, '/trpc/prepareSession')).toBe(true);
    expect(hasFetchCall(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toBe(true);
  });

  it('starts a fresh session when the review resets to the Kilo default', async () => {
    const fetchMock = followupFetchMock({
      health: { sandboxAllocation: 'vercel-small', sandboxAllocationAuthorized: true },
    });
    globalThis.fetch = fetchMock;

    await runFollowupWith(gitlabSessionInput());

    expect(hasFetchCall(fetchMock, '/trpc/sendMessageV2')).toBe(false);
    expect(hasFetchCall(fetchMock, '/trpc/prepareSession')).toBe(true);
  });

  it('starts a fresh session when the stored allocation is no longer authorized', async () => {
    const fetchMock = followupFetchMock({
      health: { sandboxAllocation: 'vercel-small', sandboxAllocationAuthorized: false },
    });
    globalThis.fetch = fetchMock;

    await runFollowupWith({ ...gitlabSessionInput(), sandboxAllocation: 'vercel-small' });

    expect(hasFetchCall(fetchMock, '/trpc/sendMessageV2')).toBe(false);
    expect(hasFetchCall(fetchMock, '/trpc/prepareSession')).toBe(true);
  });

  it('skips continuation and prepares a fresh session when previous sandbox is unreachable', async () => {
    const stub = getReviewStub();
    const previousSessionId = 'agent_previous_unreachable';
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/getSessionHealth')) {
        return trpcSuccess({
          cloudAgentSessionId: previousSessionId,
          sandboxStatus: 'unreachable',
          executionHealth: 'none',
        });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-fresh-session',
          kiloSessionId: 'ses_fresh_session',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-fresh', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          previousCloudAgentSessionId: previousSessionId,
        })
      );
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    const status = await stub.status();
    expect(status).toMatchObject({
      status: 'running',
      sessionId: 'agent-fresh-session',
      cliSessionId: 'ses_fresh_session',
    });
    expect(hasFetchCall(fetchMock, '/trpc/getSessionHealth')).toBe(true);
    expect(hasFetchCall(fetchMock, '/trpc/updateSession')).toBe(false);
    expect(hasFetchCall(fetchMock, '/trpc/sendMessageV2')).toBe(false);
    expect(hasFetchCall(fetchMock, '/trpc/prepareSession')).toBe(true);
    expect(hasFetchCall(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toBe(true);
  });

  it('continues a session when abandoned legacy execution rows are omitted from current health', async () => {
    const stub = getReviewStub();
    const previousSessionId = 'agent_previous_stranded_legacy';
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/'))
        return Response.json({ success: true });
      if (url.includes('/trpc/getSessionHealth')) {
        return trpcSuccess({
          cloudAgentSessionId: previousSessionId,
          sandboxStatus: 'healthy',
          executionHealth: 'none',
        });
      }
      if (url.includes('/trpc/updateSession')) return trpcSuccess({ success: true });
      if (url.includes('/trpc/sendMessageV2')) {
        return trpcSuccess({
          executionId: 'msg_followup',
          status: 'started',
          messageId: 'msg_followup',
          delivery: 'queued',
        });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;
    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({ previousCloudAgentSessionId: previousSessionId })
      );
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    await runDurableObjectAlarm(stub);

    expect(hasFetchCall(fetchMock, '/trpc/sendMessageV2')).toBe(true);
    expect(hasFetchCall(fetchMock, '/trpc/prepareSession')).toBe(false);
  });

  it('skips continuation and prepares a fresh session when previous execution is stale', async () => {
    const stub = getReviewStub();
    const previousSessionId = 'agent_previous_stale';
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/getSessionHealth')) {
        return trpcSuccess({
          cloudAgentSessionId: previousSessionId,
          sandboxStatus: 'healthy',
          executionHealth: 'stale',
          activeExecutionId: 'exec-stale',
        });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-fresh-stale',
          kiloSessionId: 'ses_fresh_stale',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-fresh', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          previousCloudAgentSessionId: previousSessionId,
        })
      );
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    const status = await stub.status();
    expect(status).toMatchObject({
      status: 'running',
      sessionId: 'agent-fresh-stale',
      cliSessionId: 'ses_fresh_stale',
    });
    expect(hasFetchCall(fetchMock, '/trpc/updateSession')).toBe(false);
    expect(hasFetchCall(fetchMock, '/trpc/sendMessageV2')).toBe(false);
    expect(hasFetchCall(fetchMock, '/trpc/prepareSession')).toBe(true);
  });

  it('skips continuation and prepares a fresh session when previous execution is active', async () => {
    const stub = getReviewStub();
    const previousSessionId = 'agent_previous_active';
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/getSessionHealth')) {
        return trpcSuccess({
          cloudAgentSessionId: previousSessionId,
          sandboxStatus: 'healthy',
          executionHealth: 'healthy',
          activeExecutionId: 'exec-active',
          activeExecutionStatus: 'running',
        });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-fresh-active',
          kiloSessionId: 'ses_fresh_active',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-fresh', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          previousCloudAgentSessionId: previousSessionId,
        })
      );
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    const status = await stub.status();
    expect(status).toMatchObject({
      status: 'running',
      sessionId: 'agent-fresh-active',
      cliSessionId: 'ses_fresh_active',
    });
    expect(hasFetchCall(fetchMock, '/trpc/updateSession')).toBe(false);
    expect(hasFetchCall(fetchMock, '/trpc/sendMessageV2')).toBe(false);
    expect(hasFetchCall(fetchMock, '/trpc/prepareSession')).toBe(true);
  });

  it('falls back to a fresh session when health preflight returns an error', async () => {
    const stub = getReviewStub();
    const previousSessionId = 'agent_previous_missing';
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/getSessionHealth')) {
        return new Response('Session not found', { status: 404 });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-fresh-after-error',
          kiloSessionId: 'ses_fresh_after_error',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-fresh', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          previousCloudAgentSessionId: previousSessionId,
        })
      );
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    const status = await stub.status();
    expect(status).toMatchObject({
      status: 'running',
      sessionId: 'agent-fresh-after-error',
      cliSessionId: 'ses_fresh_after_error',
    });
    expect(hasFetchCall(fetchMock, '/trpc/getSessionHealth')).toBe(true);
    expect(hasFetchCall(fetchMock, '/trpc/updateSession')).toBe(false);
    expect(hasFetchCall(fetchMock, '/trpc/sendMessageV2')).toBe(false);
    expect(hasFetchCall(fetchMock, '/trpc/prepareSession')).toBe(true);
  });

  it('falls back to a fresh session when sendMessageV2 fails after healthy preflight', async () => {
    const stub = getReviewStub();
    const attemptId = crypto.randomUUID();
    const previousSessionId = 'agent_previous_send_failure';
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/getSessionHealth')) {
        return trpcSuccess({
          cloudAgentSessionId: previousSessionId,
          sandboxStatus: 'healthy',
          executionHealth: 'none',
        });
      }
      if (url.includes('/trpc/updateSession')) {
        return trpcSuccess({ success: true });
      }
      if (url.includes('/trpc/sendMessageV2')) {
        return new Response('Session not found', { status: 404 });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-fresh-after-send-failure',
          kiloSessionId: 'ses_fresh_after_send_failure',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-fresh', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          attemptId,
          previousCloudAgentSessionId: previousSessionId,
        })
      );
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    const status = await stub.status();
    expect(status).toMatchObject({
      status: 'running',
      sessionId: 'agent-fresh-after-send-failure',
      cliSessionId: 'ses_fresh_after_send_failure',
    });
    expect(hasFetchCall(fetchMock, '/trpc/getSessionHealth')).toBe(true);
    expect(hasFetchCall(fetchMock, '/trpc/updateSession')).toBe(true);
    expect(hasFetchCall(fetchMock, '/trpc/sendMessageV2')).toBe(true);
    expect(hasFetchCall(fetchMock, '/trpc/prepareSession')).toBe(true);

    const updateCall = getFetchCall(fetchMock, '/trpc/updateSession');
    const updateBody = JSON.parse(String(updateCall?.[1]?.body));
    expect(updateBody).toMatchObject({
      cloudAgentSessionId: previousSessionId,
      callbackTarget: {
        url: expect.stringContaining(`?attemptId=${attemptId}`),
        headers: {
          'X-Code-Review-Attempt-Proof': expect.stringMatching(/^v2\.[0-9a-f]{96}$/),
        },
      },
    });
    expect(updateBody.callbackTarget.headers).not.toHaveProperty('X-Callback-Token');
    expect(updateBody.callbackTarget.headers).not.toHaveProperty('X-Internal-Secret');
  });

  it('retries with a fresh session when sendMessageV2 fails with a sandbox 500', async () => {
    const stub = getReviewStub();
    const previousSessionId = 'agent_previous_sandbox_500';
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/getSessionHealth')) {
        return trpcSuccess({
          cloudAgentSessionId: previousSessionId,
          sandboxStatus: 'healthy',
          executionHealth: 'none',
        });
      }
      if (url.includes('/trpc/updateSession')) {
        return trpcSuccess({ success: true });
      }
      if (url.includes('/trpc/sendMessageV2')) {
        return trpcError(500, 'Container failed with internal server error status: 500');
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcSuccess({
          cloudAgentSessionId: 'agent-fresh-after-sandbox-500',
          kiloSessionId: 'ses_fresh_after_sandbox_500',
        });
      }
      if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
        return trpcSuccess({ executionId: 'exec-fresh-sandbox', status: 'running' });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          previousCloudAgentSessionId: previousSessionId,
          sessionId: previousSessionId,
          cliSessionId: 'ses_previous',
        })
      );
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const retrySchedulingStartedAt = Date.now();
    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
    expect(fetchCalls(fetchMock, '/trpc/getSessionHealth')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/updateSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/sendMessageV2')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(0);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);

    const retryRan = await runDurableObjectAlarm(stub);
    expect(retryRan).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({
      status: 'running',
      sessionId: 'agent-fresh-after-sandbox-500',
      cliSessionId: 'ses_fresh_after_sandbox_500',
    });
    expect(fetchCalls(fetchMock, '/trpc/getSessionHealth')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/updateSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/sendMessageV2')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(1);

    const stored = await storedReview(stub);
    expect(stored).toMatchObject({
      sandboxRetryAttempted: true,
      status: 'running',
      sessionId: 'agent-fresh-after-sandbox-500',
      cliSessionId: 'ses_fresh_after_sandbox_500',
    });
  });

  it('interrupts the replaced live session when a follow-up sandbox retry is scheduled', async () => {
    const stub = getReviewStub();
    const previousSessionId = 'agent-live-prev';
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/getSessionHealth')) {
        return trpcSuccess({
          cloudAgentSessionId: previousSessionId,
          sandboxStatus: 'healthy',
          executionHealth: 'none',
        });
      }
      if (url.includes('/trpc/updateSession')) {
        return trpcSuccess({ success: true });
      }
      if (url.includes('/trpc/sendMessageV2')) {
        return trpcError(500, 'Container failed with internal server error status: 500');
      }
      if (url.includes('/trpc/interruptSession')) {
        return trpcSuccess({ success: true });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          previousCloudAgentSessionId: previousSessionId,
          sessionInput: gitlabSessionInput(),
        })
      );
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const retrySchedulingStartedAt = Date.now();
    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
    await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);

    const interruptCalls = fetchCalls(fetchMock, '/trpc/interruptSession');
    expect(interruptCalls).toHaveLength(1);
    expect(JSON.parse(String(interruptCalls[0]?.[1]?.body))).toEqual({
      sessionId: previousSessionId,
    });
    expect(lastStatusUpdateBody(fetchMock)).not.toMatchObject({ status: 'failed' });
  });

  it('still schedules the fresh-session retry when the discarded session interrupt fails', async () => {
    const stub = getReviewStub();
    const previousSessionId = 'agent-live-uninterruptible';
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/getSessionHealth')) {
        return trpcSuccess({
          cloudAgentSessionId: previousSessionId,
          sandboxStatus: 'healthy',
          executionHealth: 'none',
        });
      }
      if (url.includes('/trpc/updateSession')) {
        return trpcSuccess({ success: true });
      }
      if (url.includes('/trpc/sendMessageV2')) {
        return trpcError(500, 'Container failed with internal server error status: 500');
      }
      if (url.includes('/trpc/interruptSession')) {
        return new Response('interrupt unavailable', { status: 500 });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          previousCloudAgentSessionId: previousSessionId,
          sessionInput: gitlabSessionInput(),
        })
      );
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const retrySchedulingStartedAt = Date.now();
    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
    await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);
    expect(fetchCalls(fetchMock, '/trpc/interruptSession')).toHaveLength(1);

    const failedStatusUpdates = fetchCalls(fetchMock, '/api/internal/code-review-status/').filter(
      call => {
        const init = call[1] as RequestInit | undefined;
        if (typeof init?.body !== 'string') return false;
        const body: { status?: string } = JSON.parse(init.body);
        return body.status === 'failed';
      }
    );
    expect(failedStatusUpdates).toHaveLength(0);
  });

  it('interrupts a session id shared by both recorded fields only once', async () => {
    const stub = getReviewStub();
    const sharedSessionId = 'agent-same';
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/getSessionHealth')) {
        return trpcSuccess({
          cloudAgentSessionId: sharedSessionId,
          sandboxStatus: 'healthy',
          executionHealth: 'none',
        });
      }
      if (url.includes('/trpc/updateSession')) {
        return trpcSuccess({ success: true });
      }
      if (url.includes('/trpc/sendMessageV2')) {
        return trpcError(500, 'Container failed with internal server error status: 500');
      }
      if (url.includes('/trpc/interruptSession')) {
        return trpcSuccess({ success: true });
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          previousCloudAgentSessionId: sharedSessionId,
          sessionId: sharedSessionId,
          sessionInput: gitlabSessionInput(),
        })
      );
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const retrySchedulingStartedAt = Date.now();
    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
    await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);

    const interruptCalls = fetchCalls(fetchMock, '/trpc/interruptSession');
    expect(interruptCalls).toHaveLength(1);
    expect(JSON.parse(String(interruptCalls[0]?.[1]?.body))).toEqual({
      sessionId: sharedSessionId,
    });
  });

  it('fails with sandbox_error when sendMessageV2 retry also hits a sandbox 500', async () => {
    const stub = getReviewStub();
    const previousSessionId = 'agent_previous_sandbox_repeat';
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/getSessionHealth')) {
        return trpcSuccess({
          cloudAgentSessionId: previousSessionId,
          sandboxStatus: 'healthy',
          executionHealth: 'none',
        });
      }
      if (url.includes('/trpc/updateSession')) {
        return trpcSuccess({ success: true });
      }
      if (url.includes('/trpc/sendMessageV2')) {
        return trpcError(500, 'SandboxError: HTTP error! status: 500 during resume');
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(500, 'SandboxError: HTTP error! status: 500 during setup');
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          previousCloudAgentSessionId: previousSessionId,
        })
      );
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const retrySchedulingStartedAt = Date.now();
    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({ status: 'queued' });
    expect(fetchCalls(fetchMock, '/trpc/sendMessageV2')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(0);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
    await expectAutoRetryScheduled(stub, retrySchedulingStartedAt);

    const retryRan = await runDurableObjectAlarm(stub);
    expect(retryRan).toBe(true);
    await expect(stub.status()).resolves.toMatchObject({
      status: 'failed',
      terminalReason: 'sandbox_error',
    });
    expect(fetchCalls(fetchMock, '/trpc/sendMessageV2')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/prepareSession')).toHaveLength(1);
    expect(fetchCalls(fetchMock, '/trpc/initiateFromKilocodeSessionV2')).toHaveLength(0);
  });

  it.each([undefined, 'assistant_invalid_request_byok'] as const)(
    'aborts alarm recovery and preserves terminal reason %s when DB is already terminal',
    async terminalReason => {
      const stub = getReviewStub();
      const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
        const url = String(request);
        if (url.includes('/api/internal/code-review-status/')) {
          return Response.json({
            success: true,
            message: 'Review already in terminal state',
            currentStatus: 'cancelled',
            terminalReason,
          });
        }
        return new Response('cloud-agent should not be called', { status: 500 });
      });
      globalThis.fetch = fetchMock;

      await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
        await state.storage.put('state', codeReview());
        await state.storage.setAlarm(Date.now() + 30_000);
      });

      const ran = await runDurableObjectAlarm(stub);

      expect(ran).toBe(true);
      const status = await stub.status();
      expect(status.status).toBe('cancelled');
      expect(status.terminalReason).toBe(terminalReason);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  );

  it('ignores unknown DB terminal reasons when DB is already terminal', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        return Response.json({
          success: true,
          message: 'Review already in terminal state',
          currentStatus: 'cancelled',
          terminalReason: 'future_terminal_reason',
        });
      }
      return new Response('cloud-agent should not be called', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now() + 30_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    const status = await stub.status();
    expect(status.status).toBe('cancelled');
    expect(status.terminalReason).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the queued state when the status write fails', async () => {
    const stub = getReviewStub();
    const review = codeReview();
    const fetchMock = vi.fn(
      async () => new Response('cloud-agent should not be called', { status: 500 })
    );
    globalThis.fetch = fetchMock;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
        await state.storage.put('state', review);
      });

      await runInDurableObject(stub, async (instance, state) => {
        const fault = vi
          .spyOn(state.storage, 'put')
          .mockRejectedValue(new Error('state write failed'));
        try {
          await expect(instance.runReview()).rejects.toThrow('state write failed');
          // A failed write leaves storage and the cache on the previous state.
          expect(await state.storage.get<CodeReview>('state')).toEqual(review);
          expect((await instance.getStatus())?.status).toBe('queued');
        } finally {
          fault.mockRestore();
        }
      });

      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('propagates a queued alarm failure for the runtime alarm retry', async () => {
    const stub = getReviewStub();
    const review = codeReview();

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', review);
      await state.storage.setAlarm(Date.now());
    });

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runInDurableObject(stub, async (instance, state) => {
        const fault = vi
          .spyOn(state.storage, 'put')
          .mockRejectedValue(new Error('state write failed'));
        try {
          await expect(instance.alarm()).rejects.toThrow('state write failed');
          expect(await state.storage.get<CodeReview>('state')).toEqual(review);
        } finally {
          fault.mockRestore();
        }
      });
    } finally {
      log.mockRestore();
    }
  });

  it('does not propagate a terminal status callback failure from alarm', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        const body = JSON.parse(String(init?.body)) as { status?: string };
        if (body.status === 'failed') {
          return new Response('status unavailable', { status: 500 });
        }
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(400, 'Branch not found: main', 'BAD_REQUEST');
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', codeReview());
      await state.storage.setAlarm(Date.now());
    });

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        runInDurableObject(stub, async instance => {
          await instance.alarm();
        })
      ).resolves.toBeUndefined();

      await expect(storedReview(stub)).resolves.toMatchObject({
        status: 'failed',
        errorMessage: expect.stringContaining('Branch not found: main'),
      });
      const alarm = await storedAlarm(stub);
      expect(alarm).toEqual(expect.any(Number));
      if (alarm === null) {
        throw new Error('Expected the cleanup alarm to stay scheduled');
      }
      expect(alarm).toBeGreaterThanOrEqual(Date.now() + 6 * 24 * 60 * 60 * 1000);
    } finally {
      log.mockRestore();
    }
  });

  it('re-arms the cleanup alarm when scheduling it fails after the terminal write', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        const body = JSON.parse(String(init?.body)) as { status?: string };
        if (body.status === 'failed') {
          return new Response('status unavailable', { status: 500 });
        }
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(400, 'Branch not found: main', 'BAD_REQUEST');
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runInDurableObject(stub, async (instance, state) => {
        await state.storage.put('state', codeReview());
        const originalSetAlarm = state.storage.setAlarm.bind(state.storage);
        let failedCleanupAlarm = false;
        vi.spyOn(state.storage, 'setAlarm').mockImplementation(async scheduledTime => {
          if (!failedCleanupAlarm && scheduledTime > Date.now() + 60_000) {
            failedCleanupAlarm = true;
            throw new Error('alarm scheduling failed');
          }
          await originalSetAlarm(scheduledTime);
        });

        await expect(instance.alarm()).resolves.toBeUndefined();
      });

      await expect(storedReview(stub)).resolves.toMatchObject({
        status: 'failed',
        errorMessage: expect.stringContaining('Branch not found: main'),
      });
      const alarm = await storedAlarm(stub);
      expect(alarm).toEqual(expect.any(Number));
      if (alarm === null) {
        throw new Error('Expected the cleanup alarm to be re-armed');
      }
      expect(alarm).toBeGreaterThanOrEqual(Date.now() + 6 * 24 * 60 * 60 * 1000);
    } finally {
      log.mockRestore();
      logWarn.mockRestore();
    }
  });

  it('retried alarm preserves a terminal review before the cleanup delay elapses', async () => {
    const stub = getReviewStub();
    const fetchMock = vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = String(request);
      if (url.includes('/api/internal/code-review-status/')) {
        const body = JSON.parse(String(init?.body)) as { status?: string };
        if (body.status === 'failed') {
          return new Response('status unavailable', { status: 500 });
        }
        return Response.json({ success: true });
      }
      if (url.includes('/trpc/prepareSession')) {
        return trpcError(400, 'Branch not found: main', 'BAD_REQUEST');
      }
      return new Response('unexpected fetch', { status: 500 });
    });
    globalThis.fetch = fetchMock;

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runInDurableObject(stub, async (instance, state) => {
        await state.storage.put('state', codeReview());
        const originalSetAlarm = state.storage.setAlarm.bind(state.storage);
        const setAlarmSpy = vi
          .spyOn(state.storage, 'setAlarm')
          .mockImplementation(async scheduledTime => {
            if (scheduledTime > Date.now() + 60_000) {
              throw new Error('alarm scheduling failed');
            }
            await originalSetAlarm(scheduledTime);
          });

        // Both the cleanup alarm and the queued-branch re-arm fail, so the runtime retries
        // the alarm while storage already holds the terminal review.
        await expect(instance.alarm()).rejects.toThrow('alarm scheduling failed');
        setAlarmSpy.mockRestore();

        await expect(instance.alarm()).resolves.toBeUndefined();

        await expect(state.storage.get<CodeReview>('state')).resolves.toMatchObject({
          status: 'failed',
          errorMessage: expect.stringContaining('Branch not found: main'),
        });
        const alarm = await state.storage.getAlarm();
        expect(alarm).toEqual(expect.any(Number));
        if (alarm === null) {
          throw new Error('Expected the cleanup alarm to be rescheduled');
        }
        expect(alarm).toBeGreaterThanOrEqual(Date.now() + 6 * 24 * 60 * 60 * 1000);
      });
    } finally {
      log.mockRestore();
      logWarn.mockRestore();
    }
  });

  it('terminal cleanup alarm derives the deadline from updatedAt when completedAt is missing', async () => {
    const stub = getReviewStub();
    const updatedAt = new Date(Date.now() - 60_000).toISOString();

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          status: 'failed',
          updatedAt,
        })
      );
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    await expect(storedReview(stub)).resolves.toMatchObject({ status: 'failed' });
    const alarm = await storedAlarm(stub);
    expect(alarm).toBe(Date.parse(updatedAt) + 7 * 24 * 60 * 60 * 1000);
  });

  it('terminal cleanup alarm cleans up immediately when no timestamp parses', async () => {
    const stub = getReviewStub();

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          status: 'completed',
          completedAt: 'not-a-date',
          updatedAt: 'also-not-a-date',
        })
      );
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    const stored = await runInDurableObject(
      stub,
      async (_instance: CodeReviewOrchestrator, state) => ({
        keys: [...(await state.storage.list()).keys()],
        alarm: await state.storage.getAlarm(),
      })
    );
    expect(stored).toEqual({ keys: [], alarm: null });
  });

  it('terminal cleanup alarm deletes storage and the warm cache', async () => {
    const stub = getReviewStub();

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          status: 'completed',
          completedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
        })
      );
      await state.storage.put('sentinel', 'deleteAll must remove this too');
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    const ran = await runDurableObjectAlarm(stub);

    expect(ran).toBe(true);
    const stored = await runInDurableObject(
      stub,
      async (_instance: CodeReviewOrchestrator, state) => ({
        keys: [...(await state.storage.list()).keys()],
        alarm: await state.storage.getAlarm(),
      })
    );
    expect(stored).toEqual({ keys: [], alarm: null });

    // The object stays warm; it must not answer for the deleted review from memory.
    await expect(stub.getStatus()).resolves.toBeNull();
    // Read the rejection in-process: a rejected RPC promise warns as an unhandled rejection in
    // workerd even when the assertion catches it.
    await expect(
      runInDurableObject(stub, async instance => {
        try {
          await instance.status();
          return null;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      })
    ).resolves.toBe('Review not found');
  });
});

describe('native Durable Object retry policy', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('repeats empty getStatus and status reads without writing', async () => {
    const stub = getReviewStub();

    await expect(stub.getStatus()).resolves.toBeNull();
    await expect(stub.getStatus()).resolves.toBeNull();
    try {
      await stub.status();
      expect.unreachable('status() must reject when no state exists');
    } catch (error) {
      expect(String(error)).toContain('Review not found');
    }
    await expect(stub.getStatus()).resolves.toBeNull();

    await expect(storedReview(stub)).resolves.toBeUndefined();
    await expect(storedAlarm(stub)).resolves.toBeNull();
  });

  it('returns identical state on repeated getStatus and status reads', async () => {
    const stub = getReviewStub();
    const review = codeReview({
      status: 'running',
      sessionId: 'agent-reading',
      cliSessionId: 'ses_reading',
      startedAt: '2026-12-07T10:00:00.000Z',
    });

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put('state', review);
    });

    const first = await stub.getStatus();
    const second = await stub.getStatus();
    const third = await stub.status();

    expect(first).toMatchObject({
      reviewId: review.reviewId,
      status: 'running',
      sessionId: 'agent-reading',
      cliSessionId: 'ses_reading',
    });
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    await expect(storedReview(stub)).resolves.toEqual(review);
    await expect(storedAlarm(stub)).resolves.toBeNull();
  });

  const failureModes: Array<{ retryable?: boolean; overloaded?: boolean }> = [
    { retryable: true },
    { retryable: true, overloaded: true },
    { overloaded: true },
  ];

  function fakeOrchestrator(
    method: 'start' | 'cancel' | 'retryFreshAfterInfraFailure',
    failure: { retryable?: boolean; overloaded?: boolean }
  ) {
    const operation = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('transient DO failure'), failure));
    const namespace = {
      idFromName: vi.fn((name: string) => `fake:${name}`),
      get: vi.fn(() => ({ [method]: operation })),
    } as unknown as Env['CODE_REVIEW_ORCHESTRATOR'];
    return { namespace, operation };
  }

  it.each(failureModes)('runs start once when the DO fails with %o', async failure => {
    const { namespace, operation } = fakeOrchestrator('start', failure);

    const response = await fetchReviewWithOrchestrator(
      'dispatch',
      '/review',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewId: crypto.randomUUID(),
          authToken: 'test-auth-token',
          sessionInput: sessionInput(),
          owner: personalOwner(),
          agentVersion: 'v2',
        }),
      },
      namespace
    );

    expect(operation).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ error: 'Internal server error' });
  });

  it.each(failureModes)('runs cancel once when the DO fails with %o', async failure => {
    const { namespace, operation } = fakeOrchestrator('cancel', failure);

    const response = await fetchReviewWithOrchestrator(
      'cancel',
      `/reviews/${crypto.randomUUID()}/cancel`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'stop', terminalReason: 'superseded' }),
      },
      namespace
    );

    expect(operation).toHaveBeenCalledTimes(1);
    expect(operation).toHaveBeenCalledWith('stop', 'superseded');
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ error: 'Internal server error' });
  });

  it.each(['Cancelled by user', 'billing'])(
    'rejects a cancel whose terminal reason is outside the cancellation subset: %s',
    async terminalReason => {
      const { namespace, operation } = fakeOrchestrator('cancel', {});

      const response = await fetchReviewWithOrchestrator(
        'cancel',
        `/reviews/${crypto.randomUUID()}/cancel`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'stop', terminalReason }),
        },
        namespace
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: 'Invalid terminalReason' });
      expect(operation).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['null', 'null'],
    ['an array', '[]'],
    ['a string', '"stop"'],
  ])('rejects a cancel body that is %s', async (_label, body) => {
    const { namespace, operation } = fakeOrchestrator('cancel', {});

    const response = await fetchReviewWithOrchestrator(
      'cancel',
      `/reviews/${crypto.randomUUID()}/cancel`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      },
      namespace
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'Invalid cancel request body' });
    expect(operation).not.toHaveBeenCalled();
  });

  type TestBody = Record<string, unknown>;
  const withSessionInput = (body: TestBody, overrides: TestBody) => ({
    ...body,
    sessionInput: { ...(body.sessionInput as TestBody), ...overrides },
  });

  it.each([
    ['null', 'null'],
    ['an array', '[]'],
    ['a string', '"review"'],
  ])(
    'rejects a dispatch body that is %s without calling the orchestrator',
    async (_label, body) => {
      const { namespace, operation } = fakeOrchestrator('start', {});

      const response = await fetchReviewWithOrchestrator(
        'dispatch',
        '/review',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        },
        namespace
      );

      expect(response.status).toBe(400);
      expect(operation).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['a non-object sessionInput', (body: TestBody) => ({ ...body, sessionInput: 'review' })],
    ['an invalid sessionInput mode', (body: TestBody) => withSessionInput(body, { mode: 'chat' })],
    [
      'an invalid sessionInput platform',
      (body: TestBody) => withSessionInput(body, { platform: 'sourcehut' }),
    ],
    [
      'a non-numeric PR ID',
      (body: TestBody) => withSessionInput(body, { githubPullRequestNumber: '42' }),
    ],
    [
      'an invalid gate threshold',
      (body: TestBody) => withSessionInput(body, { gateThreshold: 'strict' }),
    ],
    [
      'an invalid runtime agent',
      (body: TestBody) =>
        withSessionInput(body, {
          runtimeAgents: [{ slug: 'specialist', name: 'Specialist', config: { mode: 'invalid' } }],
        }),
    ],
    [
      'an invalid sandbox allocation',
      (body: TestBody) => withSessionInput(body, { sandboxAllocation: 'vercel-custom' }),
    ],
    [
      'malformed mcpServers',
      (body: TestBody) => withSessionInput(body, { mcpServers: { server: 'invalid' } }),
    ],
    [
      'an invalid owner',
      (body: TestBody) => ({
        ...body,
        owner: { type: 'team', id: 'id', userId: 'user' },
      }),
    ],
    [
      'invalid review agents',
      (body: TestBody) => ({
        ...body,
        reviewAgents: { reviewType: 'unknown', agents: [] },
      }),
    ],
    ['a numeric repositorySize', (body: TestBody) => ({ ...body, repositorySize: 42 })],
  ])('rejects dispatch with %s before calling the orchestrator', async (_label, mutate) => {
    const { namespace, operation } = fakeOrchestrator('start', {});
    const payload = mutate({
      reviewId: crypto.randomUUID(),
      authToken: 'test-auth-token',
      sessionInput: sessionInput(),
      owner: personalOwner(),
    });

    const response = await fetchReviewWithOrchestrator(
      'dispatch',
      '/review',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      namespace
    );

    expect(response.status).toBe(400);
    expect(operation).not.toHaveBeenCalled();
  });

  it.each([
    ['null', 'null'],
    ['an array', '[]'],
    ['a string', '"retry"'],
  ])(
    'rejects a retry-fresh body that is %s without calling the orchestrator',
    async (_label, body) => {
      const { namespace, operation } = fakeOrchestrator('retryFreshAfterInfraFailure', {});

      const response = await fetchReviewWithOrchestrator(
        'retryFresh',
        `/reviews/${crypto.randomUUID()}/retry-fresh`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        },
        namespace
      );

      expect(response.status).toBe(400);
      expect(operation).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['a non-string sessionId', { sessionId: 42 }],
    ['a non-string failedAttemptId', { failedAttemptId: 42 }],
    ['a non-string retryAttemptId', { retryAttemptId: 42 }],
  ])(
    'rejects retry-fresh with %s without calling the orchestrator',
    async (_label, invalidField) => {
      const { namespace, operation } = fakeOrchestrator('retryFreshAfterInfraFailure', {});

      const response = await fetchReviewWithOrchestrator(
        'retryFresh',
        `/reviews/${crypto.randomUUID()}/retry-fresh`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'agent-old',
            reason: 'Wrapper failed',
            failedAttemptId: crypto.randomUUID(),
            retryAttemptId: crypto.randomUUID(),
            ...invalidField,
          }),
        },
        namespace
      );

      expect(response.status).toBe(400);
      expect(operation).not.toHaveBeenCalled();
    }
  );
});
