import { describe, expect, it } from 'vitest';
import { app } from './index';
import {
  BENCHMARK_CASE_CAPABILITY_TTL_MS,
  BENCHMARK_CASE_RESULT_HEADER,
  issueCaseInferenceCapability,
  issueCaseResultCapability,
  type BenchmarkCaseResultClaim,
} from './case-inference-capability';
import { stsBinding } from './test-support/sts-bundle';

const SECRET = 'case-result-capability-secret';
const URL = 'https://bench.test/container/case-result';

function fakeEnv(secret: string | null = SECRET) {
  let queries = 0;
  const db = {
    prepare() {
      queries += 1;
      return {
        bind() {
          return { first: async () => null };
        },
      };
    },
    batch: async () => [],
  };
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: stsBinding({ BENCHMARK_CASE_CAPABILITY_SECRET: secret === null ? undefined : secret }),
    BENCH_DB: db,
  } as unknown as Env;
  return { env, queries: () => queries };
}

function claim(overrides: Partial<BenchmarkCaseResultClaim> = {}): BenchmarkCaseResultClaim {
  return {
    runId: 'run-1',
    model: 'vendor/model',
    variant: 'high',
    rep: 0,
    caseId: 'case-1',
    token: 'claim-token',
    attemptStartedAt: Date.now(),
    ...overrides,
  };
}

async function signedHeaders(
  value: BenchmarkCaseResultClaim = claim(),
  secret = SECRET
): Promise<Headers> {
  const issued = await issueCaseResultCapability(secret, value);
  return new Headers({
    authorization: issued.authorization,
    [BENCHMARK_CASE_RESULT_HEADER]: issued.claimHeader,
  });
}

function post(body: BodyInit | null, headers: Headers): Request {
  return new Request(URL, {
    method: 'POST',
    headers,
    body,
    duplex: 'half',
  } as RequestInit);
}

function send(body: BodyInit | null, headers: Headers, env: Env) {
  return app.fetch(post(body, headers), env);
}

function validBody(value: BenchmarkCaseResultClaim): string {
  return JSON.stringify({ execution: value, outcome: { kind: 'not_started' } });
}

describe('POST /container/case-result authentication and body bounds', () => {
  it('refuses to issue a result claim whose encoded header exceeds the verifier bound', async () => {
    await expect(
      issueCaseResultCapability(SECRET, claim({ token: 'a'.repeat(4096) }))
    ).rejects.toThrow('encoded header length');
  });

  it('rejects missing credentials before reading the body or querying D1', async () => {
    const { env, queries } = fakeEnv();
    let reads = 0;
    const body = new ReadableStream(
      {
        pull() {
          reads += 1;
          throw new Error('body must not be read');
        },
      },
      { highWaterMark: 0 }
    );
    const response = await send(body, new Headers(), env);
    expect(response.status).toBe(401);
    expect(reads).toBe(0);
    expect(queries()).toBe(0);
  });

  it('rejects a case-inference capability and other forged claims without touching D1', async () => {
    const { env, queries } = fakeEnv();
    const inference = await issueCaseInferenceCapability(SECRET, {
      engineIdentity: 'efficient:v1:fixture',
      runId: 'run-1',
      model: 'vendor/model',
      variant: 'high',
      caseId: 'case-1',
      repetition: 0,
      generation: 1,
      startedAt: Date.now(),
    });
    const issuedResult = await issueCaseResultCapability(SECRET, claim());
    const wrongScope = new Headers({
      authorization: inference.authorization,
      [BENCHMARK_CASE_RESULT_HEADER]: issuedResult.claimHeader,
    });
    expect((await send(validBody(claim()), wrongScope, env)).status).toBe(401);

    const forged = await signedHeaders();
    forged.set('authorization', 'Bearer forged');
    expect((await send(validBody(claim()), forged, env)).status).toBe(401);
    expect(queries()).toBe(0);
  });

  it('rejects expired and future-dated capabilities', async () => {
    const { env, queries } = fakeEnv();
    const expired = claim({
      attemptStartedAt: Date.now() - BENCHMARK_CASE_CAPABILITY_TTL_MS - 1_000,
    });
    const expiredResponse = await send(validBody(expired), await signedHeaders(expired), env);
    expect(expiredResponse.status).toBe(401);

    const future = claim({ attemptStartedAt: Date.now() + 60_000 });
    const futureResponse = await send(validBody(future), await signedHeaders(future), env);
    expect(futureResponse.status).toBe(401);
    expect(queries()).toBe(0);
  });

  it.each([
    ['missing', null],
    ['blank', '   '],
  ])('fails closed with 503 when the capability secret is %s', async (_label, secret) => {
    const { env, queries } = fakeEnv(secret);
    let reads = 0;
    const body = new ReadableStream(
      {
        pull(controller) {
          reads += 1;
          controller.close();
        },
      },
      { highWaterMark: 0 }
    );
    const response = await send(body, new Headers(), env);
    expect(response.status).toBe(503);
    expect(reads).toBe(0);
    expect(queries()).toBe(0);
  });

  it('rejects a body whose execution identity differs from the signed claim', async () => {
    const { env, queries } = fakeEnv();
    const value = claim();
    const headers = await signedHeaders(value);
    const body = JSON.stringify({
      execution: { ...value, token: 'another-token' },
      outcome: { kind: 'not_started' },
    });
    expect((await send(body, headers, env)).status).toBe(403);
    expect(queries()).toBe(0);
  });

  it('rejects malformed JSON after authenticating, before querying D1', async () => {
    const { env, queries } = fakeEnv();
    const headers = await signedHeaders();
    expect((await send('{', headers, env)).status).toBe(400);
    expect(queries()).toBe(0);
  });

  it('rejects an oversized Content-Length before reading the body', async () => {
    const { env, queries } = fakeEnv();
    const headers = await signedHeaders();
    headers.set('content-length', String(8 * 1024 * 1024 + 1));
    let reads = 0;
    const body = new ReadableStream(
      {
        pull() {
          reads += 1;
          throw new Error('body must not be read');
        },
      },
      { highWaterMark: 0 }
    );
    const response = await send(body, headers, env);
    expect(response.status).toBe(413);
    expect(reads).toBe(0);
    expect(queries()).toBe(0);
  });

  it('cancels a streamed body over 8 MiB before parsing or querying D1', async () => {
    const { env, queries } = fakeEnv();
    const headers = await signedHeaders();
    const chunk = new Uint8Array(1024 * 1024).fill(0x61);
    let cancelled = false;
    let pulls = 0;
    const body = new ReadableStream({
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = await send(body, headers, env);
    expect(response.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(10);
    expect(queries()).toBe(0);
  });

  it('accepts an authenticated matching callback and returns 404 when no ledger row exists', async () => {
    const { env, queries } = fakeEnv();
    const value = claim();
    const response = await send(validBody(value), await signedHeaders(value), env);
    expect(response.status).toBe(404);
    expect(queries()).toBe(1);
  });
});
