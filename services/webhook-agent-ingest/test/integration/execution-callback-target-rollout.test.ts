import { env, runInDurableObject, SELF } from 'cloudflare:test';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { deliverCallbackJob } from '../../../cloud-agent-next/src/callbacks/delivery.js';
import { CallbackTargetSchema } from '../../../cloud-agent-next/src/persistence/schemas.js';
import type { TriggerDO } from '../../src/dos/TriggerDO';
import { handleWebhookDeliveryBatch } from '../../src/queue-consumer';
import {
  CALLBACK_CAPABILITY_HEADER,
  CALLBACK_CAPABILITY_TTL_MS,
  REQUEST_LIFETIME_CAPABILITY,
  hashCallbackCapability,
} from '../../src/util/callback-capability';
import type { WebhookDeliveryMessage } from '../../src/util/queue';
import { serviceClaims, signToken, testSigner } from '../unit/sts-token-fixture';

const namespace = 'user/rollout-user';
const triggerId = 'rollout-trigger';
const callbackOrigin = 'https://hooks.kilosessions.ai';
const callbackPath = '/api/callbacks/execution';
const issuer = 'https://sts.kiloapps.io';
const callbackSecret = crypto.randomUUID();
const internalSecret = crypto.randomUUID();
const mintTokens = vi.fn<(request: MintRequest) => Promise<MintResult>>();
const senderEnv = {
  STS: { mintTokens },
  CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'sts-preserve-legacy',
};
const wire: { headers: Headers; status: number }[] = [];

beforeAll(async () => {
  const signer = await testSigner();
  mintTokens.mockImplementation(async ({ tokens }) => ({
    status: 'ok',
    tokens: await Promise.all(
      tokens.map(async ({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: await signToken(
          signer,
          serviceClaims({ issuer, workload: 'cloud-agent-next', audience, scope })
        ),
        jti: crypto.randomUUID(),
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      }))
    ),
  }));
  Object.defineProperties(env, {
    ENVIRONMENT: { configurable: true, value: 'development' },
    STS_ENVIRONMENT: { configurable: true, value: 'production' },
    EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: { configurable: true, value: 'legacy-and-sts' },
    CALLBACK_TOKEN_SECRET: { configurable: true, value: { get: async () => callbackSecret } },
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === `${issuer}/.well-known/jwks.json`) return Response.json(signer.jwks);
    if (request.url !== `${callbackOrigin}${callbackPath}`) throw new Error('Unexpected fetch');
    const response = await SELF.fetch(
      new Request(`http://localhost${callbackPath}`, {
        method: request.method,
        headers: request.headers,
        body: await request.text(),
      })
    );
    wire.push({ headers: request.headers, status: response.status });
    return response;
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
  for (const name of [
    'ENVIRONMENT',
    'STS_ENVIRONMENT',
    'EXECUTION_CALLBACK_CREDENTIAL_ACCEPT',
    'CALLBACK_TOKEN_SECRET',
  ]) {
    Reflect.deleteProperty(env, name);
  }
});

type TriggerStub = DurableObjectStub<TriggerDO>;

async function capture() {
  const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(`${namespace}/${triggerId}`));
  await stub.configure(namespace, triggerId, {
    githubRepo: 'fixture/repo',
    mode: 'code',
    model: 'openai/gpt-4.1',
    promptTemplate: 'Fixture prompt',
  });
  const result = await stub.captureRequest({
    method: 'POST',
    path: `/inbound/${namespace}/${triggerId}`,
    queryString: null,
    headers: {},
    body: '{}',
    contentType: 'application/json',
    sourceIp: null,
  });
  if (!result.success) throw new Error(`Fixture capture failed: ${result.error}`);
  return { requestId: result.requestId, stub };
}

async function dispatch(requestId: string, overrides: Partial<Env> = {}) {
  const sessionId = `session-${requestId}`;
  const prepared: unknown[] = [];
  const readLegacySecret = vi.fn(async () => callbackSecret);
  const ack = vi.fn();
  const retry = vi.fn();
  const fetchCloudAgent = vi.fn(async (request: Request) => {
    switch (new URL(request.url).pathname) {
      case '/trpc/prepareSession': {
        const body: { callbackTarget?: unknown } = await request.json();
        prepared.push(CallbackTargetSchema.parse(body.callbackTarget));
        return Response.json({ result: { data: { cloudAgentSessionId: sessionId } } });
      }
      case '/trpc/initiateFromKilocodeSessionV2':
        return Response.json({ result: { data: { executionId: 'fixture-execution' } } });
      default:
        throw new Error('Unexpected Cloud Agent request');
    }
  });

  await handleWebhookDeliveryBatch(
    {
      queue: 'webhook-delivery',
      messages: [{ attempts: 1, body: { namespace, triggerId, requestId }, ack, retry }],
    } as unknown as MessageBatch<WebhookDeliveryMessage>,
    {
      TRIGGER_DO: env.TRIGGER_DO,
      CLOUD_AGENT: { fetch: fetchCloudAgent },
      ENVIRONMENT: 'development',
      STS_ENVIRONMENT: 'production',
      EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      WEBHOOK_AGENT_URL: callbackOrigin,
      WEBHOOK_TOKEN_CACHE: { get: async () => 'fixture', put: async () => undefined },
      INTERNAL_API_SECRET: { get: async () => internalSecret },
      CALLBACK_TOKEN_SECRET: { get: readLegacySecret },
      ...overrides,
    } as unknown as Env
  );

  return { prepared, sessionId, readLegacySecret, fetchCloudAgent, ack, retry };
}

async function storedCapability(stub: TriggerStub, requestId: string) {
  return runInDurableObject(stub, (_trigger, state) =>
    state.storage.sql
      .exec<{ hash: string; expiresAt: number }>(
        'SELECT callback_capability_hash AS hash, callback_capability_expires_at AS expiresAt FROM requests WHERE id = ?',
        requestId
      )
      .one()
  );
}

async function send(target: unknown, sessionId: string, attempts = 1, settings = senderEnv) {
  return deliverCallbackJob(
    CallbackTargetSchema.parse(structuredClone(target)),
    {
      sessionId: `kilo-${sessionId}`,
      cloudAgentSessionId: sessionId,
      executionId: 'fixture-execution',
      status: 'completed',
    },
    attempts,
    { env: settings }
  );
}

describe('execution callback target rollout', () => {
  it.each(['missing', 'expired'] as const)(
    'settles an older stored target whose capability is %s',
    async state => {
      const { stub, requestId } = await capture();
      const { prepared, sessionId, readLegacySecret } = await dispatch(requestId);
      const stored = await storedCapability(stub, requestId);
      expect(stored.expiresAt).toBeGreaterThan(Date.now());
      expect(readLegacySecret).toHaveBeenCalledOnce();
      const target = CallbackTargetSchema.parse(prepared[0]);
      const headers = { ...target.headers };
      if (state === 'missing') delete headers[CALLBACK_CAPABILITY_HEADER];
      const olderTarget = { ...target, headers };
      await runInDurableObject(stub, (_trigger, { storage }) => {
        storage.sql.exec(
          'UPDATE requests SET callback_capability_hash = ?, callback_capability_expires_at = ? WHERE id = ?',
          state === 'missing' ? null : stored.hash,
          state === 'missing' ? null : Date.now() - 1,
          requestId
        );
      });

      const unconditional = { ...senderEnv, CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'sts' };
      expect((await send(olderTarget, sessionId, 1, unconditional)).type).toBe('failed');
      expect(wire.at(-1)?.status).toBe(403);
      expect((await stub.getRequest(requestId))?.processStatus).toBe('inprogress');

      expect(await send(olderTarget, sessionId)).toEqual({ type: 'success' });
      expect(wire.at(-1)?.headers.has('x-callback-token')).toBe(true);
      expect(wire.at(-1)?.headers.has('authorization')).toBe(false);
      const settled = await stub.getRequest(requestId);
      expect(settled?.processStatus).toBe('success');
      expect(await send(olderTarget, sessionId, 2)).toEqual({ type: 'success' });
      expect(await stub.getRequest(requestId)).toEqual(settled);
    }
  );

  it('settles a capability-only target after the legacy TTL and an issuance rollback', async () => {
    const { stub, requestId } = await capture();
    const modern = await dispatch(requestId, { EXECUTION_CALLBACK_TARGET_AUTH: 'sts' });
    expect(modern.ack).toHaveBeenCalledOnce();
    expect(modern.retry).not.toHaveBeenCalled();
    expect(modern.readLegacySecret).not.toHaveBeenCalled();
    const target = CallbackTargetSchema.parse(modern.prepared[0]);
    expect(target.headers).not.toHaveProperty('X-Callback-Token');
    const capability = target.headers?.[CALLBACK_CAPABILITY_HEADER];
    if (!capability) throw new Error('Fixture did not issue a capability');
    expect(await storedCapability(stub, requestId)).toEqual({
      hash: await hashCallbackCapability(capability),
      expiresAt: REQUEST_LIFETIME_CAPABILITY,
    });
    await stub.updateRequest(requestId, {
      started_at: new Date(Date.now() - 2 * CALLBACK_CAPABILITY_TTL_MS).toISOString(),
    });

    const resumed = await dispatch(requestId);
    expect(resumed.prepared).toHaveLength(0);
    expect(resumed.fetchCloudAgent).toHaveBeenCalledOnce();
    expect(resumed.readLegacySecret).not.toHaveBeenCalled();

    const rolledBack = await capture();
    const legacy = await dispatch(rolledBack.requestId);
    expect(legacy.readLegacySecret).toHaveBeenCalledOnce();
    expect(await send(legacy.prepared[0], legacy.sessionId)).toEqual({ type: 'success' });
    expect(wire.at(-1)?.headers.has('x-callback-token')).toBe(true);
    expect(wire.at(-1)?.headers.has('authorization')).toBe(false);

    expect((await send(target, legacy.sessionId)).type).toBe('failed');
    expect(wire.at(-1)?.status).toBe(403);
    const wrongCapability = {
      ...target,
      headers: { ...target.headers, [CALLBACK_CAPABILITY_HEADER]: 'A'.repeat(43) },
    };
    expect((await send(wrongCapability, modern.sessionId)).type).toBe('failed');
    expect(wire.at(-1)?.status).toBe(403);
    expect((await stub.getRequest(requestId))?.processStatus).toBe('inprogress');

    const before = wire.length;
    expect(
      await deliverCallbackJob(
        target,
        {
          sessionId: modern.sessionId,
          cloudAgentSessionId: modern.sessionId,
          executionId: 'fixture-execution',
          status: 'completed',
        },
        1,
        { env: { CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'sts-preserve-legacy' } }
      )
    ).toEqual({ type: 'retry', delaySeconds: 60 });
    expect(wire).toHaveLength(before);

    expect(await send(target, modern.sessionId, 2)).toEqual({ type: 'success' });
    expect(wire.at(-1)?.headers.has('authorization')).toBe(true);
    expect(wire.at(-1)?.headers.has('x-callback-token')).toBe(false);
    expect(wire.at(-1)?.headers.get(CALLBACK_CAPABILITY_HEADER)).toBe(capability);
    const settled = await stub.getRequest(requestId);
    expect(settled?.processStatus).toBe('success');
    expect(await send(target, modern.sessionId, 3)).toEqual({ type: 'success' });
    expect(await stub.getRequest(requestId)).toEqual(settled);
  });

  it.each<Partial<Env>>([
    { EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: 'legacy-only' },
    { STS_ENVIRONMENT: undefined },
    { WEBHOOK_AGENT_URL: 'https://other.invalid' },
    { EXECUTION_CALLBACK_TARGET_AUTH: 'unknown' },
  ])('does not prepare a target for incompatible issuance settings %j', async overrides => {
    const { stub, requestId } = await capture();
    const result = await dispatch(requestId, {
      EXECUTION_CALLBACK_TARGET_AUTH: 'sts',
      ...overrides,
    });
    expect(result.fetchCloudAgent).not.toHaveBeenCalled();
    expect(result.readLegacySecret).not.toHaveBeenCalled();
    expect(result.retry).toHaveBeenCalledOnce();
    expect((await stub.getRequest(requestId))?.processStatus).toBe('captured');
  });
});
