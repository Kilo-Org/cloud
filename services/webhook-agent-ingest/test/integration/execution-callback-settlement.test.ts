import {
  abortAllDurableObjects,
  createExecutionContext,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from 'cloudflare:test';
import type { MintRequest } from '@kilocode/sts-contracts';
import { deriveCallbackToken } from '@kilocode/worker-utils';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { deliverCallbackJob } from '../../../cloud-agent-next/src/callbacks/delivery.js';
import type { CallbackJob, CallbackTarget } from '../../../cloud-agent-next/src/callbacks/types.js';
import { CALLBACK_OUTBOX_PREFIX } from '../../../cloud-agent-next/src/control-plane/session/callbacks.js';
import type { SandboxSessionV2 } from '../../../cloud-agent-next/src/control-plane/session/session-do.js';
import { parseSessionMetadata } from '../../../cloud-agent-next/src/persistence/session-metadata.js';
import { prepareInputToSessionCreateRequest } from '../../../cloud-agent-next/src/router/handlers/session-prepare.js';
import { PrepareSessionInput } from '../../../cloud-agent-next/src/router/schemas.js';
import { getSandboxSessionStub } from '../../../cloud-agent-next/src/sandbox-session/session-stub.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from '../../../cloud-agent-next/test/integration/helpers/fake-credentials.js';
import { FAKE_DOWNLOADED_RUNTIME_ENV } from '../../../cloud-agent-next/test/integration/helpers/fake-runtime-env.js';
import { FakeSandboxPeer } from '../../../cloud-agent-next/test/integration/helpers/fake-sandbox-peer.js';
import { waitFor } from '../../../cloud-agent-next/test/integration/wait-for.js';
import type { TriggerDO } from '../../src/dos/TriggerDO';
import webhookWorker from '../../src/index';
import { handleWebhookDeliveryBatch } from '../../src/queue-consumer';
import {
  CALLBACK_CAPABILITY_HEADER,
  issueCallbackCapability,
} from '../../src/util/callback-capability';
import type { WebhookDeliveryMessage } from '../../src/util/queue';
import { serviceClaims, signToken, testSigner, type TestSigner } from '../unit/sts-token-fixture';
import { observeCallbackQueue } from '../__tests__/callback-test-worker';

declare global {
  interface Env {
    WEBHOOK_EXECUTION_FIXTURE: Fetcher;
  }
}

const ownerId = 'callback-fixture-user';
const namespace = `user/${ownerId}`;
const triggerId = 'settlement-fixture';
const receiverOrigin = 'https://hooks.kilosessions.ai';
const callbackPath = '/api/callbacks/execution';
const receiver = `${receiverOrigin}${callbackPath}`;
const issuer = 'https://sts.kiloapps.io';
const callbackSecret = crypto.randomUUID();
const internalSecret = crypto.randomUUID();
const wire: { headers: Headers; status: number }[] = [];
let deliveryFault: { requestId: string; beforeReceiver: boolean } | undefined;
let signer: TestSigner;

type TriggerStub = DurableObjectStub<TriggerDO>;
type AgentStub = DurableObjectStub<SandboxSessionV2>;

function signCallback(
  audience = 'webhook-agent-ingest',
  scope = 'webhook-agent-ingest:execution.callback'
) {
  return signToken(
    signer,
    serviceClaims({ issuer, workload: 'cloud-agent-next', audience, scope })
  );
}

const sts = {
  async mintTokens({ tokens }: MintRequest) {
    return {
      status: 'ok' as const,
      tokens: await Promise.all(
        tokens.map(async ({ audience, scope }) => ({
          status: 'issued' as const,
          audience,
          scope,
          token: await signCallback(audience, scope),
          jti: crypto.randomUUID(),
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        }))
      ),
    };
  },
};

beforeAll(async () => {
  signer = await testSigner();
  Object.defineProperties(env, {
    ENVIRONMENT: { configurable: true, value: 'development' },
    STS_ENVIRONMENT: { configurable: true, value: 'production' },
    EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: { configurable: true, value: 'sts-only' },
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === `${issuer}/.well-known/jwks.json`) return Response.json(signer.jwks);
    if (request.url !== receiver) throw new Error('Unexpected outbound request');
    const fault = deliveryFault;
    const matchesFault =
      fault !== undefined && fault.requestId === request.headers.get('x-webhook-request-id');
    if (matchesFault && fault.beforeReceiver) {
      fault.beforeReceiver = false;
      return new Response(null, { status: 503 });
    }
    const response = await SELF.fetch(
      new Request(`http://localhost${callbackPath}`, {
        method: request.method,
        headers: request.headers,
        body: await request.text(),
      })
    );
    wire.push({ headers: request.headers, status: response.status });
    if (response.ok && matchesFault) {
      deliveryFault = undefined;
      return new Response(null, { status: 503 });
    }
    return response;
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
  for (const name of ['ENVIRONMENT', 'STS_ENVIRONMENT', 'EXECUTION_CALLBACK_CREDENTIAL_ACCEPT']) {
    Reflect.deleteProperty(env, name);
  }
});

function triggerFor() {
  return env.TRIGGER_DO.getByName(`${namespace}/${triggerId}`);
}

async function capture(
  config: Parameters<TriggerDO['configure']>[2] = {
    githubRepo: 'fixture/repo',
    mode: 'code',
    model: 'openai/gpt-4.1',
    promptTemplate: 'fixture',
  }
) {
  const trigger = triggerFor();
  await trigger.configure(namespace, triggerId, config);
  const captured = await trigger.captureRequest({
    method: 'POST',
    path: '/inbound',
    queryString: null,
    headers: {},
    body: '{}',
    contentType: 'application/json',
    sourceIp: null,
  });
  if (!captured.success) throw new Error(`Fixture capture failed: ${captured.error}`);
  return {
    get trigger() {
      return triggerFor();
    },
    requestId: captured.requestId,
  };
}

type Captured = { trigger: TriggerStub; requestId: string };
type Prepared = { sessionId: string; stored: CallbackTarget };

function agentFor(sessionId: string) {
  return getSandboxSessionStub(
    env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> },
    ownerId,
    sessionId
  );
}

async function prepareAgent(body: unknown): Promise<Prepared> {
  const parsed = PrepareSessionInput.parse(body);
  const request = prepareInputToSessionCreateRequest(parsed);
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const agent = agentFor(sessionId);
  const target = request.options?.callbackTarget;
  if (!target) throw new Error('Fixture prepare produced no callback target');
  const metadata = parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: { sessionId, userId: ownerId, createdOnPlatform: 'webhook' },
    auth: { kiloSessionId, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
    agent: request.agent,
    repository: { ...request.repository, upstreamBranch: 'main' },
    workspace: {
      branchName: 'kilo/fixture',
      sandboxId: `ses-${crypto.randomUUID().replaceAll('-', '')}`,
      sandboxProvider: 'cloudflare-containers',
    },
    callback: { target },
    lifecycle: { version: 1, timestamp: 1 },
  });
  expect(
    await agent.registerSessionFromMetadata({
      metadata,
      sandboxSelection: { provider: 'cloudflare-containers' },
    })
  ).toEqual({ success: true });
  const stored = await runInDurableObject(
    agent,
    async (_instance, { storage }) =>
      parseSessionMetadata(await storage.get('session_metadata')).callback?.target
  );
  expect(stored).toEqual(target);
  if (!stored) throw new Error('Fixture target missing from restored Agent session');
  return { sessionId, stored };
}

async function dispatch(
  requestId: string,
  options: {
    attempts?: number;
    initiate?: (request: Request) => Promise<Response>;
    prior?: Prepared;
    expectRetry?: boolean;
    readFailure?: 'getRequest' | 'getConfig';
    callbackOrigin?: string;
  } = {}
): Promise<Prepared> {
  let prepared: Prepared | undefined;
  const ack = vi.fn();
  const retry = vi.fn();
  const readFailure = options.readFailure;
  await handleWebhookDeliveryBatch(
    {
      queue: 'webhook-delivery',
      messages: [
        { attempts: options.attempts ?? 1, body: { namespace, triggerId, requestId }, ack, retry },
      ],
    } as unknown as MessageBatch<WebhookDeliveryMessage>,
    {
      TRIGGER_DO:
        readFailure === undefined
          ? env.TRIGGER_DO
          : {
              idFromName: (name: string) => env.TRIGGER_DO.idFromName(name),
              get(id: DurableObjectId) {
                const stub = env.TRIGGER_DO.get(id);
                return {
                  async getRequest(requestId: string) {
                    if (readFailure === 'getRequest')
                      throw new Error('Fixture request read failure');
                    return stub.getRequest(requestId);
                  },
                  async getConfig() {
                    if (readFailure === 'getConfig') throw new Error('Fixture config read failure');
                    return stub.getConfig();
                  },
                  failUnclaimedRequest: (...args: Parameters<TriggerDO['failUnclaimedRequest']>) =>
                    stub.failUnclaimedRequest(...args),
                  updateRequest: (...args: Parameters<TriggerDO['updateRequest']>) =>
                    stub.updateRequest(...args),
                };
              },
            },
      WEBHOOK_AGENT_URL: options.callbackOrigin ?? receiverOrigin,
      ENVIRONMENT: 'development',
      INTERNAL_API_SECRET: { get: async () => internalSecret },
      WEBHOOK_TOKEN_CACHE: {
        get: async () => FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
        put: async () => undefined,
      },
      CLOUD_AGENT: {
        fetch: async (request: Request) => {
          switch (new URL(request.url).pathname) {
            case '/trpc/prepareSession':
              expect(options.prior).toBeUndefined();
              prepared = await prepareAgent(await request.json());
              return Response.json({
                result: { data: { cloudAgentSessionId: prepared.sessionId } },
              });
            case '/trpc/initiateFromKilocodeSessionV2':
              if (options.initiate) return options.initiate(request);
              return Response.json({ result: { data: { executionId: 'fixture-execution' } } });
            default:
              throw new Error('Unexpected Agent service request');
          }
        },
      },
    } as unknown as Env
  );
  expect(ack).toHaveBeenCalledTimes(options.expectRetry ? 0 : 1);
  expect(retry).toHaveBeenCalledTimes(options.expectRetry ? 1 : 0);
  const dispatched = prepared ?? options.prior;
  if (!dispatched) throw new Error('Fixture dispatch did not prepare an Agent session');
  return dispatched;
}

async function rawRow({ trigger, requestId }: Captured) {
  return runInDurableObject(trigger, (_instance, { storage }) =>
    storage.sql.exec('SELECT * FROM requests WHERE id = ?', requestId).one()
  );
}

async function countSettlementWrites(trigger: TriggerStub) {
  await runInDurableObject(trigger, (_instance, { storage }) => {
    storage.sql.exec('CREATE TABLE fixture_settlement_writes (request_id TEXT NOT NULL)');
    storage.sql
      .exec(`CREATE TRIGGER fixture_count_settlement AFTER UPDATE OF completed_at ON requests
      BEGIN INSERT INTO fixture_settlement_writes VALUES (NEW.id); END`);
  });
}

async function writeCount({ trigger, requestId }: Captured) {
  return runInDurableObject(
    trigger,
    (_instance, { storage }) =>
      storage.sql
        .exec<{ count: number }>(
          'SELECT count(*) AS count FROM fixture_settlement_writes WHERE request_id = ?',
          requestId
        )
        .one().count
  );
}

async function startMessage(agent: AgentStub, webhookAuth?: 'sts') {
  const messageId = `fixture-${crypto.randomUUID()}`;
  await runInDurableObject(agent, instance => {
    Object.assign(instance.env, FAKE_DOWNLOADED_RUNTIME_ENV);
    if (webhookAuth) instance.env.CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST = webhookAuth;
    const peer = new FakeSandboxPeer();
    peer.prepareView = peer.view('ready');
    instance.sandboxPeerFor = () => peer;
  });
  expect(
    await agent.send({
      messageId,
      turn: { type: 'prompt', prompt: 'fixture' },
      agent: { mode: 'code', model: 'openai/gpt-4.1' },
    })
  ).toEqual({ type: 'ok' });
  await waitFor(async () =>
    expect(await agent.getMessageResult(messageId)).toMatchObject({
      type: 'found',
      result: { status: 'running' },
    })
  );
  return messageId;
}

it('redelivers a persisted capability-only target through STS and settles once', async () => {
  const request = await capture();
  const { sessionId, stored } = await dispatch(request.requestId);
  expect(new Headers(stored.headers).has('x-callback-token')).toBe(false);
  expect(await rawRow(request)).toMatchObject({
    process_status: 'inprogress',
    cloud_agent_session_id: sessionId,
  });
  await countSettlementWrites(request.trigger);
  const deliveries = observeCallbackQueue({
    STS: sts,
    CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'sts',
  });
  deliveryFault = { requestId: request.requestId, beforeReceiver: true };
  await abortAllDurableObjects();
  const agent = agentFor(sessionId);
  expect((await agent.getMetadata())?.callback?.target).toEqual(stored);
  const lastMessageId = await startMessage(agent, 'sts');
  await runInDurableObject(agent, async instance => {
    const queue = instance.env.CALLBACK_QUEUE;
    instance.env.CALLBACK_QUEUE = undefined;
    try {
      await instance.onOutcome({ sessionId, status: 'completed', lastMessageId });
    } finally {
      instance.env.CALLBACK_QUEUE = queue;
    }
  });
  const outboxKey = `${CALLBACK_OUTBOX_PREFIX}${lastMessageId}`;
  const pending = await runInDurableObject(agent, (_instance, { storage }) => {
    const job = storage.kv.get<{ job: CallbackJob; dueAt: number; attempts: number }>(outboxKey);
    if (!job) throw new Error('Missing persisted Agent outbox entry');
    storage.kv.put(outboxKey, { ...job, dueAt: Date.now() });
    return job;
  });
  expect(pending.job.target).toEqual(stored);
  expect(pending.job.webhookAuth).toBe('sts');
  expect(deliveries).toHaveLength(0);
  await abortAllDurableObjects();
  expect(await runDurableObjectAlarm(agentFor(sessionId))).toBe(true);

  await waitFor(() =>
    expect(deliveries.map(({ attempt, disposition }) => ({ attempt, disposition }))).toEqual([
      { attempt: 1, disposition: { type: 'retry', delaySeconds: 60 } },
      { attempt: 2, disposition: { type: 'retry', delaySeconds: 120 } },
      { attempt: 3, disposition: { type: 'ack' } },
    ])
  );
  expect(new Set(deliveries.map(delivery => delivery.id)).size).toBe(1);
  expect(deliveries.map(delivery => delivery.job)).toEqual([pending.job, pending.job, pending.job]);
  const posted = wire.filter(d => d.headers.get('x-webhook-request-id') === request.requestId);
  expect(posted.map(d => d.status)).toEqual([200, 200]);
  const capability = new Headers(stored.headers).get(CALLBACK_CAPABILITY_HEADER);
  if (!capability) throw new Error('Expected dispatched execution capability');
  for (const { headers } of posted) {
    expect(headers.get(CALLBACK_CAPABILITY_HEADER)).toBe(capability);
    expect(headers.has('authorization')).toBe(true);
    expect(headers.has('x-callback-token')).toBe(false);
  }
  expect(await rawRow(request)).toMatchObject({ process_status: 'success' });
  expect(await writeCount(request)).toBe(1);
}, 20_000);

it('settles a development target through the caller-bound service, not HTTP', async () => {
  const request = await capture();
  const prepared = await dispatch(request.requestId, { callbackOrigin: 'http://localhost:8793' });
  const url = `http://localhost:8793${callbackPath}`;
  expect(prepared.stored.url).toBe(url);
  const payload = {
    sessionId: prepared.sessionId,
    cloudAgentSessionId: prepared.sessionId,
    executionId: 'fixture-execution',
    status: 'failed' as const,
  };
  await countSettlementWrites(request.trigger);
  Object.defineProperty(env, 'EXECUTION_CALLBACK_CREDENTIAL_ACCEPT', {
    configurable: true,
    value: 'binding-only',
  });
  try {
    const headers = new Headers(prepared.stored.headers);
    headers.set('content-type', 'application/json');
    headers.set('authorization', `Bearer ${await signCallback()}`);
    const withoutProps = await SELF.fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    expect(withoutProps.status).toBe(401);
    expect(await writeCount(request)).toBe(0);
    await expect(
      deliverCallbackJob(prepared.stored, payload, 1, {
        env: {
          CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'binding',
          WEBHOOK_AGENT_INGEST: env.WEBHOOK_EXECUTION_FIXTURE,
        },
      })
    ).resolves.toEqual({ type: 'success' });
    expect(await rawRow(request)).toMatchObject({ process_status: 'failed' });
    expect(await writeCount(request)).toBe(1);
  } finally {
    Object.defineProperty(env, 'EXECUTION_CALLBACK_CREDENTIAL_ACCEPT', {
      configurable: true,
      value: 'sts-only',
    });
  }
});

it.each(['legacy', 'sts'] as const)(
  'does not bypass the execution capability check for a persisted target in %s mode',
  async mode => {
    const request = await capture();
    const target: CallbackTarget = {
      url: receiver,
      headers: {
        'x-webhook-namespace': namespace,
        'x-webhook-trigger-id': triggerId,
        'x-webhook-request-id': request.requestId,
        'X-Callback-Token': await deriveCallbackToken({
          secret: callbackSecret,
          scope: 'webhook-execution-callback',
          resourceParts: [namespace, triggerId, request.requestId],
        }),
      },
    };
    const prepared = await prepareAgent({
      prompt: 'fixture',
      mode: 'code',
      model: 'openai/gpt-4.1',
      githubRepo: 'fixture/repo',
      callbackTarget: target,
    });
    await request.trigger.updateRequest(request.requestId, {
      process_status: 'inprogress',
      cloud_agent_session_id: prepared.sessionId,
      started_at: new Date().toISOString(),
    });
    const before = await rawRow(request);
    expect(before).toMatchObject({
      process_status: 'inprogress',
      callback_capability_hash: null,
      callback_capability_expires_at: null,
    });
    await countSettlementWrites(request.trigger);
    const headers = new Headers(target.headers);
    if (mode === 'sts') {
      headers.delete('x-callback-token');
      headers.set('authorization', `Bearer ${await signCallback()}`);
    }
    headers.set('content-type', 'application/json');
    const response = await SELF.fetch(`http://localhost${callbackPath}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId: prepared.sessionId,
        cloudAgentSessionId: prepared.sessionId,
        executionId: 'fixture',
        status: 'completed',
      }),
    });
    expect(response.status).toBe(mode === 'sts' ? 403 : 401);
    expect(await rawRow(request)).toEqual(before);
    expect(await writeCount(request)).toBe(0);
  },
  20_000
);

it('settles once when two authenticated callbacks reach the request concurrently', async () => {
  const request = await capture();
  const prepared = await dispatch(request.requestId);
  const capability = new Headers(prepared.stored.headers).get(CALLBACK_CAPABILITY_HEADER);
  if (!capability) throw new Error('Missing stored capability');
  const authorization = `Bearer ${await signCallback()}`;
  const trigger = request.trigger;
  await countSettlementWrites(trigger);

  const release = Promise.withResolvers<void>();
  let atSettlement = 0;
  async function rendezvous() {
    atSettlement += 1;
    if (atSettlement === 2) release.resolve();
    await release.promise;
  }
  const routeEnv = {
    ENVIRONMENT: 'development',
    STS_ENVIRONMENT: 'production',
    EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: 'sts-only',
    TRIGGER_DO: {
      idFromName: () => trigger.id,
      get: () => ({
        hasLiveCallbackCapability: (...args: Parameters<TriggerDO['hasLiveCallbackCapability']>) =>
          trigger.hasLiveCallbackCapability(...args),
        async settleExecutionCallback(...args: Parameters<TriggerDO['settleExecutionCallback']>) {
          await rendezvous();
          return trigger.settleExecutionCallback(...args);
        },
      }),
    },
  } as unknown as Env;
  const responses = await Promise.all(
    (['completed', 'failed'] as const).map(async status =>
      webhookWorker.fetch(
        new Request(`http://localhost${callbackPath}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-webhook-namespace': namespace,
            'x-webhook-trigger-id': triggerId,
            'x-webhook-request-id': request.requestId,
            Authorization: authorization,
            [CALLBACK_CAPABILITY_HEADER]: capability,
          },
          body: JSON.stringify({
            sessionId: prepared.sessionId,
            cloudAgentSessionId: prepared.sessionId,
            executionId: 'fixture',
            status,
          }),
        }),
        routeEnv,
        createExecutionContext()
      )
    )
  );
  expect(responses.map(response => response.status)).toEqual([200, 200]);
  expect(await writeCount(request)).toBe(1);
  const bodies = await Promise.all(responses.map(response => response.json()));
  const winner = bodies.findIndex(body => body.data?.success === true);
  expect(winner).toBeGreaterThanOrEqual(0);
  expect(bodies[1 - winner]).toEqual({
    success: true,
    data: { message: 'Request already completed' },
  });
  expect(await rawRow(request)).toMatchObject({
    process_status: winner === 0 ? 'success' : 'failed',
  });
});

it('rejects another session without changing either row, then settles the live timed target over STS', async () => {
  const request = await capture();
  const other = await capture();
  const prepared = await dispatch(request.requestId);
  const otherPrepared = await dispatch(other.requestId);
  await countSettlementWrites(request.trigger);
  const bearer = await signCallback();
  const before = await rawRow(request);
  const otherBefore = await rawRow(other);
  const sessionId = otherPrepared.sessionId;
  const headers = new Headers({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${bearer}`,
    'x-webhook-namespace': namespace,
    'x-webhook-trigger-id': triggerId,
    'x-webhook-request-id': request.requestId,
  });
  const capability = new Headers(prepared.stored.headers).get(CALLBACK_CAPABILITY_HEADER);
  if (!capability) throw new Error('Expected dispatched execution capability');
  headers.set(CALLBACK_CAPABILITY_HEADER, capability);
  const response = await SELF.fetch(`http://localhost${callbackPath}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      sessionId,
      cloudAgentSessionId: sessionId,
      executionId: 'fixture',
      status: 'completed',
    }),
  });
  expect(response.status).toBe(403);
  expect(response.headers.has('www-authenticate')).toBe(false);
  expect(await rawRow(request)).toEqual(before);
  expect(await rawRow(other)).toEqual(otherBefore);
  expect(await writeCount(request)).toBe(0);
  expect(await writeCount(other)).toBe(0);
  expect(Number((await rawRow(other)).callback_capability_expires_at)).toBeGreaterThan(Date.now());
  await completeThroughSts(other, otherPrepared);
  expect(await writeCount(other)).toBe(1);
}, 20_000);

async function completeThroughSts(request: Captured, prepared: Prepared) {
  const deliveries = observeCallbackQueue({
    STS: sts,
    CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'sts',
  });
  const agent = agentFor(prepared.sessionId);
  const lastMessageId = await startMessage(agent, 'sts');
  await agent.onOutcome({ sessionId: prepared.sessionId, status: 'completed', lastMessageId });
  await waitFor(() =>
    expect(deliveries.map(delivery => delivery.disposition)).toEqual([{ type: 'ack' }])
  );
  const posted = wire.filter(
    entry => entry.headers.get('x-webhook-request-id') === request.requestId
  );
  expect(posted.map(entry => entry.status)).toEqual([200]);
  expect(posted[0]?.headers.has(CALLBACK_CAPABILITY_HEADER)).toBe(true);
  expect(posted[0]?.headers.has('authorization')).toBe(true);
  expect(posted[0]?.headers.has('x-callback-token')).toBe(false);
  expect(await rawRow(request)).toMatchObject({ process_status: 'success' });
}

it.each([402, 503])(
  'keeps callback success when a pending initiation retry returns %i',
  async status => {
    const request = await capture();
    const prepared = await dispatch(request.requestId, {
      initiate: async () => new Response(null, { status: 503 }),
      expectRetry: true,
    });
    await countSettlementWrites(request.trigger);
    const entered = Promise.withResolvers<void>();
    const outcome = Promise.withResolvers<Response>();
    const retry = dispatch(request.requestId, {
      attempts: 3,
      prior: prepared,
      initiate: async () => {
        entered.resolve();
        return outcome.promise;
      },
    });
    try {
      await Promise.race([
        entered.promise,
        retry.then(() => {
          throw new Error('Initiation did not retry');
        }),
      ]);
      await completeThroughSts(request, prepared);
      const settled = await rawRow(request);
      outcome.resolve(new Response(null, { status }));
      await retry;
      expect(await rawRow(request)).toEqual(settled);
      expect(await writeCount(request)).toBe(1);
    } finally {
      outcome.resolve(new Response(null, { status }));
      await retry;
    }
  },
  20_000
);

it.each(['getRequest', 'getConfig'] as const)(
  'redelivers after a final-attempt %s failure and resumes the claimed session without preparing again',
  async readFailure => {
    const request = await capture();
    const prepared = await dispatch(request.requestId);
    await countSettlementWrites(request.trigger);
    const retry = () =>
      dispatch(request.requestId, {
        attempts: 3,
        prior: prepared,
        expectRetry: true,
        readFailure,
      });
    const claimed = await rawRow(request);
    await retry();
    expect(await rawRow(request)).toEqual(claimed);
    expect(await writeCount(request)).toBe(0);
    const initiate = vi.fn(async (outgoing: Request) => {
      expect(await outgoing.json()).toEqual({ cloudAgentSessionId: prepared.sessionId });
      return new Response(null, { status: 200 });
    });
    await dispatch(request.requestId, { attempts: 4, prior: prepared, initiate });
    expect(initiate).toHaveBeenCalledOnce();
    expect(await rawRow(request)).toEqual(claimed);
    await completeThroughSts(request, prepared);
    const settled = await rawRow(request);
    await retry();
    expect(await rawRow(request)).toEqual(settled);
    expect(await writeCount(request)).toBe(1);
  },
  20_000
);

it('refuses scoped STS settlement of an existing-chat row with the matching session', async () => {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const request = await capture({
    targetType: 'cloud_agent_chat',
    cloudAgentSessionId: sessionId,
    promptTemplate: 'fixture',
  });
  // Existing-chat delivery stores the existing session, not a newly dispatched execution.
  await request.trigger.updateRequest(request.requestId, {
    process_status: 'inprogress',
    cloud_agent_session_id: sessionId,
    started_at: new Date().toISOString(),
  });
  // Give the request a live capability so the independent target-kind check is exercised.
  const capability = await issueCallbackCapability();
  await runInDurableObject(request.trigger, (_instance, { storage }) => {
    storage.sql.exec(
      'UPDATE requests SET callback_capability_hash = ?, callback_capability_expires_at = ? WHERE id = ?',
      capability.hash,
      capability.expiresAt,
      request.requestId
    );
  });
  await countSettlementWrites(request.trigger);
  const before = await rawRow(request);
  const response = await SELF.fetch(`http://localhost${callbackPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${await signCallback()}`,
      'x-webhook-namespace': namespace,
      'x-webhook-trigger-id': triggerId,
      'x-webhook-request-id': request.requestId,
      [CALLBACK_CAPABILITY_HEADER]: capability.value,
    },
    body: JSON.stringify({
      sessionId,
      cloudAgentSessionId: sessionId,
      executionId: 'fixture',
      status: 'completed',
    }),
  });
  expect(response.status).toBe(403);
  expect(await rawRow(request)).toEqual(before);
  expect(await writeCount(request)).toBe(0);
});
