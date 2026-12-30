/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument */
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CodeReviewOrchestrator } from '../../src/code-review-orchestrator';
import {
  CODE_REVIEW_STS_AUDIENCE,
  REVIEW_ROUTES,
  type ReviewRouteName,
} from '../../src/backend-auth';
import type { CodeReview, Owner, SessionInput } from '../../src/types';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_ID = '00f067aa0ba902b7';
const TRACEPARENT = `00-${TRACE_ID}-${PARENT_ID}-01`;
const TRACESTATE = 'rojo=00f067aa0ba902b7,congo=t61rcWkgMzE';

let signer: TestSigner;
const originalFetch = globalThis.fetch;

beforeAll(async () => {
  signer = await testSigner();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function sessionInput(): SessionInput {
  return {
    gitUrl: 'https://example.test/repo.git',
    prompt: 'Review this pull request',
    mode: 'code',
    model: 'test-model',
    upstreamBranch: 'main',
  };
}

function personalOwner(): Owner {
  return { type: 'user', id: 'user-id', userId: 'user-id' };
}

function codeReview(overrides: Partial<CodeReview> = {}): CodeReview {
  return {
    reviewId: `review-${crypto.randomUUID()}`,
    attemptId: crypto.randomUUID(),
    authToken: 'test-auth-token',
    sessionInput: sessionInput(),
    owner: personalOwner(),
    status: 'queued',
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function getReviewStub(name = `review-${crypto.randomUUID()}`) {
  const id = env.CODE_REVIEW_ORCHESTRATOR.idFromName(name);
  return env.CODE_REVIEW_ORCHESTRATOR.get(id);
}

function trpcSuccess(data: unknown): Response {
  return Response.json({ result: { data } });
}

type RecordedCall = { url: string; headers: Headers; body: unknown };

function installFetchMock() {
  const calls: RecordedCall[] = [];
  const fetchMock = vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
    const url = request instanceof Request ? request.url : String(request);
    const headers = new Headers(
      init?.headers ?? (request instanceof Request ? request.headers : undefined)
    );
    calls.push({ url, headers, body: init?.body });

    if (url === `${LOCAL_STS_ISSUER}/.well-known/jwks.json`) return Response.json(signer.jwks);
    if (url.includes('/api/internal/code-review-status/')) return Response.json({ success: true });
    if (url.includes('/trpc/prepareSession')) {
      return trpcSuccess({ cloudAgentSessionId: 'agent-fresh', kiloSessionId: 'ses_fresh' });
    }
    if (url.includes('/trpc/initiateFromKilocodeSessionV2')) {
      return trpcSuccess({ executionId: 'exec-fresh', status: 'running' });
    }
    if (url.includes('/trpc/getSessionHealth')) {
      return trpcSuccess({
        cloudAgentSessionId: 'agent-prev',
        sandboxStatus: 'healthy',
        executionHealth: 'none',
      });
    }
    if (url.includes('/trpc/updateSession')) return trpcSuccess({ success: true });
    if (url.includes('/trpc/sendMessageV2')) {
      return trpcSuccess({ executionId: 'exec-followup', status: 'running' });
    }
    if (url.includes('/trpc/interruptSession')) return trpcSuccess({ success: true });
    return new Response('unexpected fetch', { status: 500 });
  });
  globalThis.fetch = fetchMock;
  return {
    fetchMock,
    callsFor(path: string) {
      return calls.filter(call => call.url.includes(path));
    },
  };
}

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

async function fetchReview(
  route: ReviewRouteName,
  path: string,
  init?: RequestInit
): Promise<Response> {
  const headers = await signedReviewHeaders(route, init);
  return SELF.fetch(`https://worker.test${path}`, { ...init, headers });
}

function dispatchBody(reviewId: string, attemptId: string): string {
  return JSON.stringify({
    reviewId,
    attemptId,
    authToken: 'test-auth-token',
    sessionInput: sessionInput(),
    owner: personalOwner(),
  });
}

async function storedReview(stub: DurableObjectStub<CodeReviewOrchestrator>) {
  return runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) =>
    state.storage.get<CodeReview>('state')
  );
}

describe('code-review trace context propagation', () => {
  it('propagates W3C trace context through Worker, DO, and outbound hops', async () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { callsFor } = installFetchMock();
    const reviewId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();

    const response = await fetchReview('dispatch', '/review', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        traceparent: TRACEPARENT,
        tracestate: TRACESTATE,
      },
      body: dispatchBody(reviewId, attemptId),
    });

    expect(response.status).toBe(202);
    await expect(runDurableObjectAlarm(getReviewStub(`${reviewId}:${attemptId}`))).resolves.toBe(
      true
    );
    await fetchReview('statusRead', `/reviews/${reviewId}/status?attemptId=${attemptId}`);

    const statusCall = callsFor('/api/internal/code-review-status/').at(0);
    expect(statusCall?.headers.get('traceparent')).toBe(TRACEPARENT);
    expect(statusCall?.headers.get('tracestate')).toBe(TRACESTATE);

    const prepareCall = callsFor('/trpc/prepareSession').at(0);
    expect(prepareCall?.headers.get('traceparent')).toBe(TRACEPARENT);
    expect(prepareCall?.headers.get('tracestate')).toBe(TRACESTATE);
    expect(prepareCall?.headers.get('Authorization')).toBe('Bearer test-auth-token');
    const prepareBody = JSON.parse(String(prepareCall?.body));
    expect(prepareBody.callbackTarget.headers).toMatchObject({
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });

    const initiateCall = callsFor('/trpc/initiateFromKilocodeSessionV2').at(0);
    expect(initiateCall?.headers.get('traceparent')).toBe(TRACEPARENT);
    expect(initiateCall?.headers.get('tracestate')).toBe(TRACESTATE);
    expect(initiateCall?.headers.get('Authorization')).toBe('Bearer test-auth-token');

    const stub = getReviewStub(`${reviewId}:${attemptId}`);
    await expect(storedReview(stub)).resolves.toMatchObject({
      traceContext: { traceparent: TRACEPARENT, tracestate: TRACESTATE, traceId: TRACE_ID },
    });

    expect(consoleLogSpy).toHaveBeenCalledWith(
      '[POST /review] Review started',
      expect.objectContaining({ traceId: TRACE_ID })
    );
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '[CodeReviewOrchestrator] Calling prepareSession',
      expect.objectContaining({ traceId: TRACE_ID })
    );
  });

  it('drops malformed traceparent before any outbound hop', async () => {
    const { callsFor } = installFetchMock();
    const reviewId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const stub = getReviewStub(`${reviewId}:${attemptId}`);

    const response = await fetchReview('dispatch', '/review', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        traceparent: `ff-${TRACE_ID}-${PARENT_ID}-01`,
        tracestate: TRACESTATE,
      },
      body: dispatchBody(reviewId, attemptId),
    });

    expect(response.status).toBe(202);
    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
    await fetchReview('statusRead', `/reviews/${reviewId}/status?attemptId=${attemptId}`);

    const statusCall = callsFor('/api/internal/code-review-status/').at(0);
    expect(statusCall?.headers.has('traceparent')).toBe(false);
    expect(statusCall?.headers.has('tracestate')).toBe(false);

    const prepareCall = callsFor('/trpc/prepareSession').at(0);
    expect(prepareCall?.headers.has('traceparent')).toBe(false);
    expect(prepareCall?.headers.has('tracestate')).toBe(false);
    const prepareBody = JSON.parse(String(prepareCall?.body));
    expect(prepareBody.callbackTarget.headers).not.toHaveProperty('traceparent');
    expect(prepareBody.callbackTarget.headers).not.toHaveProperty('tracestate');

    await expect(storedReview(stub)).resolves.not.toHaveProperty('traceContext');
  });

  it('drops an oversized tracestate while keeping the valid traceparent', async () => {
    const { callsFor } = installFetchMock();
    const reviewId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();

    const response = await fetchReview('dispatch', '/review', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        traceparent: TRACEPARENT,
        tracestate: 'a'.repeat(513),
      },
      body: dispatchBody(reviewId, attemptId),
    });

    expect(response.status).toBe(202);
    await expect(runDurableObjectAlarm(getReviewStub(`${reviewId}:${attemptId}`))).resolves.toBe(
      true
    );
    await fetchReview('statusRead', `/reviews/${reviewId}/status?attemptId=${attemptId}`);

    const prepareCall = callsFor('/trpc/prepareSession').at(0);
    expect(prepareCall?.headers.get('traceparent')).toBe(TRACEPARENT);
    expect(prepareCall?.headers.has('tracestate')).toBe(false);
    const prepareBody = JSON.parse(String(prepareCall?.body));
    expect(prepareBody.callbackTarget.headers.traceparent).toBe(TRACEPARENT);
    expect(prepareBody.callbackTarget.headers).not.toHaveProperty('tracestate');
  });

  it('propagates cancel trace context to interruptSession and the status callback', async () => {
    const { callsFor } = installFetchMock();
    const reviewId = crypto.randomUUID();
    const stub = getReviewStub(reviewId);

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({ reviewId, status: 'running', sessionId: 'agent-cancel' })
      );
    });

    const response = await fetchReview('cancel', `/reviews/${reviewId}/cancel`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        traceparent: TRACEPARENT,
        tracestate: TRACESTATE,
      },
      body: JSON.stringify({ reason: 'stop', terminalReason: 'superseded' }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ success: true, reviewId });

    const interruptCall = callsFor('/trpc/interruptSession').at(0);
    expect(interruptCall?.headers.get('traceparent')).toBe(TRACEPARENT);
    expect(interruptCall?.headers.get('tracestate')).toBe(TRACESTATE);
    expect(interruptCall?.headers.get('Authorization')).toBe('Bearer test-auth-token');

    const statusCall = callsFor('/api/internal/code-review-status/').at(0);
    expect(statusCall?.headers.get('traceparent')).toBe(TRACEPARENT);
    expect(statusCall?.headers.get('tracestate')).toBe(TRACESTATE);
  });

  it('retains retry-fresh trace context on the new DO and its alarm-driven run', async () => {
    const { callsFor } = installFetchMock();
    const reviewId = crypto.randomUUID();
    const failedAttemptId = crypto.randomUUID();
    const retryAttemptId = crypto.randomUUID();
    const failedStub = getReviewStub(`${reviewId}:${failedAttemptId}`);

    await runInDurableObject(failedStub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          reviewId,
          attemptId: failedAttemptId,
          status: 'failed',
          terminalReason: 'wrapper_failed',
          sessionId: 'agent-old',
        })
      );
    });

    const response = await fetchReview('retryFresh', `/reviews/${reviewId}/retry-fresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        traceparent: TRACEPARENT,
        tracestate: TRACESTATE,
      },
      body: JSON.stringify({
        sessionId: 'agent-old',
        reason: 'Wrapper failed',
        failedAttemptId,
        retryAttemptId,
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ success: true, reviewId });

    const retryStub = getReviewStub(`${reviewId}:${retryAttemptId}`);
    await expect(storedReview(retryStub)).resolves.toMatchObject({
      traceContext: { traceparent: TRACEPARENT, tracestate: TRACESTATE, traceId: TRACE_ID },
    });

    await expect(runDurableObjectAlarm(retryStub)).resolves.toBe(true);

    for (const path of [
      '/api/internal/code-review-status/',
      '/trpc/prepareSession',
      '/trpc/initiateFromKilocodeSessionV2',
    ]) {
      const call = callsFor(path).at(0);
      expect(call?.headers.get('traceparent')).toBe(TRACEPARENT);
      expect(call?.headers.get('tracestate')).toBe(TRACESTATE);
    }
  });

  it('retains persisted trace context across an alarm-driven run', async () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { callsFor } = installFetchMock();
    const reviewId = crypto.randomUUID();
    const stub = getReviewStub(reviewId);

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          reviewId,
          traceContext: { traceparent: TRACEPARENT, tracestate: TRACESTATE, traceId: TRACE_ID },
        })
      );
      await state.storage.setAlarm(Date.now());
    });

    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);

    for (const path of [
      '/api/internal/code-review-status/',
      '/trpc/prepareSession',
      '/trpc/initiateFromKilocodeSessionV2',
    ]) {
      const call = callsFor(path).at(0);
      expect(call?.headers.get('traceparent')).toBe(TRACEPARENT);
      expect(call?.headers.get('tracestate')).toBe(TRACESTATE);
    }
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '[CodeReviewOrchestrator] Queued review alarm starting review',
      expect.objectContaining({ traceId: TRACE_ID })
    );
  });

  it('propagates persisted trace context across follow-up continuation calls', async () => {
    const { callsFor } = installFetchMock();
    const reviewId = crypto.randomUUID();
    const stub = getReviewStub(reviewId);

    await runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) => {
      await state.storage.put(
        'state',
        codeReview({
          reviewId,
          previousCloudAgentSessionId: 'agent-prev',
          traceContext: { traceparent: TRACEPARENT, tracestate: TRACESTATE, traceId: TRACE_ID },
        })
      );
      await state.storage.setAlarm(Date.now());
    });

    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);

    for (const path of [
      '/api/internal/code-review-status/',
      '/trpc/getSessionHealth',
      '/trpc/updateSession',
      '/trpc/sendMessageV2',
    ]) {
      const call = callsFor(path).at(0);
      expect(call?.headers.get('traceparent')).toBe(TRACEPARENT);
      expect(call?.headers.get('tracestate')).toBe(TRACESTATE);
    }

    const updateCall = callsFor('/trpc/updateSession').at(0);
    const updateBody = JSON.parse(String(updateCall?.body));
    expect(updateBody.callbackTarget.headers).toMatchObject({
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });
  });
});
