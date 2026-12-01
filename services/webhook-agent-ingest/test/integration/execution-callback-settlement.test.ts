/**
 * Paired execution-callback proof (D205, held card `step2-webhook-agent-callback-hold-card.md`).
 *
 * One isolated stack — the real webhook receiver, its real Trigger Durable Object on disposable
 * SQLite, the real queue-consumer dispatch, and the real Cloud Agent Next sender
 * (`callbackAuth`/`deliverCallbackJob`) — with no network: the only outbound fetches this test
 * allows are the synthetic STS key set and the callback delivery back into `SELF`.
 *
 * It proves, in order: dispatch issues a capability and persists only its hash and expiry; the
 * sender's STS headers carry the live value and drop the legacy token; the receiver settles the
 * `inprogress` row to `success`; a redelivery of the same job settles once; the legacy sender and
 * legacy completion still work; and missing, mismatched, other-request and expired capabilities
 * (and a wrong session) are refused without touching the row.
 */
import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { z } from 'zod';
import { handleWebhookDeliveryBatch } from '../../src/queue-consumer';
import {
  CALLBACK_CAPABILITY_HEADER,
  CALLBACK_CAPABILITY_TTL_MS,
  hashCallbackCapability,
} from '../../src/util/callback-capability';
import type { TriggerDO } from '../../src/dos/TriggerDO';
import { testSigner, signToken, serviceClaims, type TestSigner } from '../unit/sts-token-fixture';
import {
  deliverCallbackJob,
  type DeliveryResult,
} from '../../../cloud-agent-next/src/callbacks/delivery.js';
import type {
  CallbackTarget,
  ExecutionCallbackPayload,
} from '../../../cloud-agent-next/src/callbacks/types.js';

const TRIGGER = 'paired-trigger';
const NAMESPACE = 'user/paired-user';
const RECEIVER_URL = 'https://hooks.kilosessions.ai/api/callbacks/execution';
const JWKS_URL = 'https://sts.kiloapps.io/.well-known/jwks.json';
const CALLBACK_SECRET = 'paired-callback-secret-fixture-0123456789';
const INTERNAL_SECRET = 'paired-internal-credential-fixture';

type TriggerStub = DurableObjectStub<TriggerDO>;
type Delivery = { headers: Headers; status: number };

let signer: TestSigner;
const realFetch = globalThis.fetch;
const deliveries: Delivery[] = [];

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
}

/** The synthetic STS: one key set, and one minted token per requested audience/scope. */
const stsBinding = {
  async mintTokens(request: { tokens: { audience: string; scope: string }[] }) {
    const tokens = [];
    for (const entry of request.tokens) {
      const token = await signToken(
        signer,
        serviceClaims({
          issuer: new URL(JWKS_URL).origin,
          workload: 'cloud-agent-next',
          audience: entry.audience,
          scope: entry.scope,
        })
      );
      tokens.push({
        status: 'issued' as const,
        audience: entry.audience,
        scope: entry.scope,
        token,
        jti: crypto.randomUUID(),
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      });
    }
    return { status: 'ok' as const, tokens };
  },
};

const PREPARE_BODY = z.object({
  callbackTarget: z.object({
    url: z.string(),
    headers: z.record(z.string(), z.string()),
  }),
});

function stubFor(): TriggerStub {
  return env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${NAMESPACE}/${TRIGGER}`));
}

/** The environment the dispatch reads: the real Trigger DO, stubbed secrets and Cloud Agent. */
function dispatchEnv(onPrepare: (body: unknown) => string): Env {
  return {
    ENVIRONMENT: 'development',
    WEBHOOK_AGENT_URL: 'https://hooks.kilosessions.ai',
    WEBHOOK_TOKEN_CACHE: {
      get: async () => 'cloud-agent-api-token',
      put: async () => undefined,
    },
    INTERNAL_API_SECRET: { get: async () => INTERNAL_SECRET },
    CALLBACK_TOKEN_SECRET: { get: async () => CALLBACK_SECRET },
    TRIGGER_DO: env.TRIGGER_DO,
    CLOUD_AGENT: {
      fetch: async (request: Request) => {
        if (request.url.includes('/trpc/prepareSession')) {
          return jsonResponse({
            result: { data: { cloudAgentSessionId: onPrepare(await request.clone().json()) } },
          });
        }
        return jsonResponse({ result: { data: { executionId: 'execution-1' } } });
      },
    },
  } as unknown as Env;
}

async function configure(stub: TriggerStub): Promise<void> {
  await stub.configure(NAMESPACE, TRIGGER, {
    githubRepo: 'owner/paired',
    mode: 'code',
    model: 'openai/gpt-4.1',
    promptTemplate: 'paired {{body}}',
  });
}

async function capture(stub: TriggerStub): Promise<string> {
  const captured = await stub.captureRequest({
    method: 'POST',
    path: `/inbound/${NAMESPACE}/${TRIGGER}`,
    queryString: null,
    headers: {},
    body: JSON.stringify({ event: 'paired' }),
    contentType: 'application/json',
    sourceIp: null,
  });
  if (!captured.success) throw new Error(`capture refused: ${captured.error}`);
  return captured.requestId;
}

/** Runs the real queue consumer once; returns the callback target it persisted. */
async function dispatchOnce(
  requestId: string
): Promise<{ target: CallbackTarget; sessionId: string }> {
  const prepared: unknown[] = [];
  const sessionId = `session-${requestId}`;
  const dispatch = dispatchEnv(body => {
    prepared.push(body);
    return sessionId;
  });

  const ack = () => undefined;
  const retry = () => undefined;
  await handleWebhookDeliveryBatch(
    {
      queue: 'webhook-delivery',
      messages: [
        { body: { namespace: NAMESPACE, triggerId: TRIGGER, requestId }, attempts: 1, ack, retry },
      ],
    } as unknown as MessageBatch<{ namespace: string; triggerId: string; requestId: string }>,
    dispatch
  );

  const target = PREPARE_BODY.parse(prepared[0]).callbackTarget;
  return { target: { url: target.url, headers: target.headers }, sessionId };
}

type Row = {
  status: string;
  sessionId: string | null;
  hash: string | null;
  expiresAt: number | null;
  completedAt: string | null;
  /** Every column of the row, for the assertion that the capability value never reaches storage. */
  allColumns: string;
};

async function rowOf(stub: TriggerStub, requestId: string): Promise<Row> {
  return runInDurableObject(stub, (_instance, state) => {
    const [row] = state.storage.sql
      .exec('SELECT * FROM requests WHERE id = ?', requestId)
      .toArray();
    if (row === undefined) throw new Error(`no request row ${requestId}`);
    const fields = row as Record<string, unknown>;
    return {
      status: String(fields.process_status),
      sessionId: (fields.cloud_agent_session_id as string | null) ?? null,
      hash: (fields.callback_capability_hash as string | null) ?? null,
      expiresAt: (fields.callback_capability_expires_at as number | null) ?? null,
      completedAt: (fields.completed_at as string | null) ?? null,
      allColumns: JSON.stringify(fields),
    };
  });
}

function payload(sessionId: string): ExecutionCallbackPayload {
  return {
    sessionId: `kilo-${sessionId}`,
    cloudAgentSessionId: sessionId,
    executionId: 'execution-1',
    status: 'completed',
  };
}

/** One delivery through the real sender to the real receiver, with the sender's real switch. */
async function send(
  target: CallbackTarget,
  sessionId: string,
  mode: 'sts' | 'legacy',
  attempts = 1
): Promise<{ result: DeliveryResult; delivery: Delivery }> {
  const before = deliveries.length;
  const result = await deliverCallbackJob(target, payload(sessionId), attempts, {
    env: { STS: stsBinding as never, CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: mode },
  });
  const delivery = deliveries[before];
  if (delivery === undefined) throw new Error('no delivery observed');
  return { result, delivery };
}

/** A raw callback POST, for the refusal matrix. */
async function post(
  credentials: { bearer?: string; callbackToken?: string; capability?: string },
  resource: { triggerId?: string; requestId: string },
  body: ExecutionCallbackPayload
): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-webhook-namespace': NAMESPACE,
    'x-webhook-trigger-id': resource.triggerId ?? TRIGGER,
    'x-webhook-request-id': resource.requestId,
  };
  if (credentials.bearer !== undefined) headers.Authorization = `Bearer ${credentials.bearer}`;
  if (credentials.callbackToken !== undefined) {
    headers['X-Callback-Token'] = credentials.callbackToken;
  }
  if (credentials.capability !== undefined) {
    headers[CALLBACK_CAPABILITY_HEADER] = credentials.capability;
  }
  return SELF.fetch('http://localhost/api/callbacks/execution', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

async function mintBearer(): Promise<string> {
  const minted = await stsBinding.mintTokens({
    tokens: [
      { audience: 'webhook-agent-ingest', scope: 'webhook-agent-ingest:execution.callback' },
    ],
  });
  const [first] = minted.tokens;
  if (first === undefined) throw new Error('no token minted');
  return first.token;
}

beforeAll(async () => {
  signer = await testSigner();
  // The receiver's deployment vars, set for the test the way the config-only activation would
  // (`legacy-and-sts` is the receiver arm this proof targets); restored in afterAll.
  Object.defineProperty(env, 'ENVIRONMENT', { configurable: true, value: 'development' });
  Object.defineProperty(env, 'CALLBACK_TOKEN_SECRET', {
    configurable: true,
    value: { get: async () => CALLBACK_SECRET },
  });
  Object.defineProperty(env, 'EXECUTION_CALLBACK_CREDENTIAL_ACCEPT', {
    configurable: true,
    value: 'legacy-and-sts',
  });
  Object.defineProperty(env, 'STS_ENVIRONMENT', { configurable: true, value: 'production' });
  // Only the synthetic STS key set and the receiver callback leave this isolate.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === JWKS_URL) return jsonResponse(signer.jwks);
    if (request.url === RECEIVER_URL) {
      const response = await SELF.fetch(
        new Request('http://localhost/api/callbacks/execution', {
          method: request.method,
          headers: request.headers,
          body: await request.text(),
        })
      );
      deliveries.push({ headers: new Headers(request.headers), status: response.status });
      return response;
    }
    throw new Error(`unexpected outbound request: ${request.url}`);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  for (const name of [
    'ENVIRONMENT',
    'CALLBACK_TOKEN_SECRET',
    'EXECUTION_CALLBACK_CREDENTIAL_ACCEPT',
    'STS_ENVIRONMENT',
  ]) {
    Reflect.deleteProperty(env, name);
  }
});

describe('execution callback settlement across sender and receiver', () => {
  it('settles one dispatched request once, across a retried delivery', async () => {
    const stub = stubFor();
    await configure(stub);
    const requestId = await capture(stub);

    const { target, sessionId } = await dispatchOnce(requestId);
    const capability = target.headers?.[CALLBACK_CAPABILITY_HEADER];
    expect(capability).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(target.headers?.['X-Callback-Token']).toEqual(expect.any(String));

    // The claim persisted only the hash and expiry, beside the prepared session.
    const dispatched = await rowOf(stub, requestId);
    expect(dispatched.status).toBe('inprogress');
    expect(dispatched.sessionId).toBe(sessionId);
    expect(dispatched.hash).toBe(await hashCallbackCapability(capability as string));
    expect(dispatched.hash).not.toContain(capability);
    expect(dispatched.allColumns).not.toContain(capability);
    expect(dispatched.expiresAt).toBeGreaterThan(Date.now());
    expect(dispatched.expiresAt).toBeLessThanOrEqual(
      Date.now() + CALLBACK_CAPABILITY_TTL_MS + 5_000
    );

    // The real sender's STS headers: capability kept, legacy token dropped.
    const first = await send(target, sessionId, 'sts');
    expect(first.result).toEqual({ type: 'success' });
    expect(first.delivery.headers.get(CALLBACK_CAPABILITY_HEADER)).toBe(capability);
    expect(first.delivery.headers.get('X-Callback-Token')).toBeNull();
    expect(first.delivery.headers.get('Authorization')).toMatch(/^Bearer /);
    expect(first.delivery.status).toBe(200);

    const settled = await rowOf(stub, requestId);
    expect(settled.status).toBe('success');
    expect(settled.completedAt).toEqual(expect.any(String));

    // A redelivery of the same job is answered without a second settlement.
    const retried = await send(target, sessionId, 'sts', 2);
    expect(retried.result).toEqual({ type: 'success' });
    expect(retried.delivery.status).toBe(200);
    const afterRetry = await rowOf(stub, requestId);
    expect(afterRetry.status).toBe('success');
    expect(afterRetry.completedAt).toBe(settled.completedAt);
  });

  it('settles a legacy delivery that still carries the receiver token and the capability', async () => {
    const stub = stubFor();
    await configure(stub);
    const requestId = await capture(stub);
    const { target, sessionId } = await dispatchOnce(requestId);
    const capability = target.headers?.[CALLBACK_CAPABILITY_HEADER];

    const legacy = await send(target, sessionId, 'legacy');
    expect(legacy.result).toEqual({ type: 'success' });
    expect(legacy.delivery.headers.get('X-Callback-Token')).toBe(
      target.headers?.['X-Callback-Token']
    );
    expect(legacy.delivery.headers.get(CALLBACK_CAPABILITY_HEADER)).toBe(capability);
    expect(legacy.delivery.headers.get('Authorization')).toBeNull();
    expect(legacy.delivery.status).toBe(200);
    expect((await rowOf(stub, requestId)).status).toBe('success');
  });
});

describe('execution callback capability refusals on the real request row', () => {
  it('refuses missing, wrong, other-request and expired capabilities and a wrong session', async () => {
    const stub = stubFor();
    await configure(stub);
    const requestId = await capture(stub);
    const { target, sessionId } = await dispatchOnce(requestId);
    const capability = target.headers?.[CALLBACK_CAPABILITY_HEADER];
    const bearer = await mintBearer();

    expect((await post({ bearer }, { requestId }, payload(sessionId))).status).toBe(403);

    expect(
      (await post({ bearer, capability: 'A'.repeat(43) }, { requestId }, payload(sessionId))).status
    ).toBe(403);

    // A capability issued for a different request never admits this one.
    const otherRequestId = await capture(stub);
    const other = await dispatchOnce(otherRequestId);
    const otherCapability = other.target.headers?.[CALLBACK_CAPABILITY_HEADER];
    expect(
      (await post({ bearer, capability: otherCapability }, { requestId }, payload(sessionId)))
        .status
    ).toBe(403);

    // The right capability with the wrong session id is refused after authentication.
    expect(
      (await post({ bearer, capability }, { requestId }, payload('other-session'))).status
    ).toBe(403);

    expect((await rowOf(stub, requestId)).status).toBe('inprogress');

    // Expiry ends admission even with the live value.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE requests SET callback_capability_expires_at = ? WHERE id = ?',
        Date.now() - 1,
        requestId
      );
    });
    expect((await post({ bearer, capability }, { requestId }, payload(sessionId))).status).toBe(
      403
    );
    expect((await rowOf(stub, requestId)).status).toBe('inprogress');

    // The other request still settles with its own live capability.
    const otherBearer = await mintBearer();
    const allowed = await post(
      { bearer: otherBearer, capability: otherCapability },
      { requestId: otherRequestId },
      payload(other.sessionId)
    );
    expect(allowed.status).toBe(200);
    expect((await rowOf(stub, otherRequestId)).status).toBe('success');
  });
});
