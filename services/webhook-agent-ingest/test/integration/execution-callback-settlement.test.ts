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
  REQUEST_LIFETIME_CAPABILITY,
  hashCallbackCapability,
} from '../../src/util/callback-capability';
import type { WebhookDeliveryMessage } from '../../src/util/queue';
import { serviceClaims, signToken, testSigner, type TestSigner } from '../unit/sts-token-fixture';
import { observeCallbackQueue } from '../__tests__/callback-test-worker';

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
let deliveryFault: { requestId: string; rollBackIssuance?: () => Promise<void> } | undefined;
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
    EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: { configurable: true, value: 'legacy-and-sts' },
    CALLBACK_TOKEN_SECRET: { configurable: true, value: { get: async () => callbackSecret } },
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === `${issuer}/.well-known/jwks.json`) return Response.json(signer.jwks);
    if (request.url !== receiver) throw new Error('Unexpected outbound request');
    const fault = deliveryFault;
    const matchesFault =
      fault !== undefined && fault.requestId === request.headers.get('x-webhook-request-id');
    if (matchesFault && fault.rollBackIssuance) {
      await fault.rollBackIssuance();
      delete fault.rollBackIssuance;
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
  for (const name of [
    'ENVIRONMENT',
    'STS_ENVIRONMENT',
    'EXECUTION_CALLBACK_CREDENTIAL_ACCEPT',
    'CALLBACK_TOKEN_SECRET',
  ]) {
    Reflect.deleteProperty(env, name);
  }
});

function triggerFor() {
  return env.TRIGGER_DO.getByName(`${namespace}/${triggerId}`);
}

async function capture() {
  const trigger = triggerFor();
  await trigger.configure(namespace, triggerId, {
    githubRepo: 'fixture/repo',
    mode: 'code',
    model: 'openai/gpt-4.1',
    promptTemplate: 'fixture',
  });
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
type Prepared = { sessionId: string; stored: CallbackTarget; capability?: string };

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
  const capability = target.headers?.[CALLBACK_CAPABILITY_HEADER];
  if (capability === undefined) {
    expect(stored).toEqual(target);
  } else {
    expect(stored?.headers?.[CALLBACK_CAPABILITY_HEADER]).toMatch(/^sealed-v1:/);
    expect(JSON.stringify(stored)).not.toContain(capability);
  }
  if (!stored) throw new Error('Fixture target missing from restored Agent session');
  return { sessionId, stored, capability };
}

async function dispatch(
  requestId: string,
  targetAuth?: Env['EXECUTION_CALLBACK_TARGET_AUTH'],
  options: {
    attempts?: number;
    initiate?: () => Promise<Response>;
    prior?: Prepared;
    expectRetry?: boolean;
  } = {}
): Promise<Prepared> {
  let prepared: Prepared | undefined;
  const ack = vi.fn();
  const retry = vi.fn();
  await handleWebhookDeliveryBatch(
    {
      queue: 'webhook-delivery',
      messages: [
        { attempts: options.attempts ?? 1, body: { namespace, triggerId, requestId }, ack, retry },
      ],
    } as unknown as MessageBatch<WebhookDeliveryMessage>,
    {
      TRIGGER_DO: env.TRIGGER_DO,
      WEBHOOK_AGENT_URL: receiverOrigin,
      ENVIRONMENT: 'development',
      STS_ENVIRONMENT: 'production',
      EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      EXECUTION_CALLBACK_TARGET_AUTH: targetAuth,
      CALLBACK_TOKEN_SECRET: { get: async () => callbackSecret },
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
              if (options.initiate) return options.initiate();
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

async function startMessage(agent: AgentStub) {
  const messageId = `fixture-${crypto.randomUUID()}`;
  await runInDurableObject(agent, instance => {
    Object.assign(instance.env, FAKE_DOWNLOADED_RUNTIME_ENV);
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

it('redelivers a persisted capability-only target after issuance rollback and settles once', async () => {
  const request = await capture();
  const { sessionId, stored, capability } = await dispatch(request.requestId, 'sts');
  if (!capability) throw new Error('Missing stored capability');
  expect(stored.headers).not.toHaveProperty('X-Callback-Token');
  expect(await rawRow(request)).toMatchObject({
    process_status: 'inprogress',
    cloud_agent_session_id: sessionId,
    callback_capability_hash: await hashCallbackCapability(capability),
    callback_capability_expires_at: REQUEST_LIFETIME_CAPABILITY,
  });
  await countSettlementWrites(request.trigger);
  const deliveries = observeCallbackQueue({
    STS: sts,
    CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'sts-preserve-legacy',
  });
  let rolledBackTarget: CallbackTarget | undefined;
  deliveryFault = {
    requestId: request.requestId,
    rollBackIssuance: async () => {
      expect(await rawRow(request)).toMatchObject({ process_status: 'inprogress' });
      expect(await writeCount(request)).toBe(0);
      const next = await capture();
      rolledBackTarget = (await dispatch(next.requestId)).stored;
    },
  };
  await abortAllDurableObjects();
  const agent = agentFor(sessionId);
  expect((await agent.getMetadata())?.callback?.target).toEqual(stored);
  const lastMessageId = await startMessage(agent);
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
  expect(JSON.stringify(pending.job)).not.toContain(capability);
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
  expect(rolledBackTarget?.headers).toHaveProperty('X-Callback-Token');
  const posted = wire.filter(d => d.headers.get('x-webhook-request-id') === request.requestId);
  expect(posted.map(d => d.status)).toEqual([200, 200]);
  for (const { headers } of posted) {
    expect(headers.get(CALLBACK_CAPABILITY_HEADER)).toBe(capability);
    expect(headers.has('authorization')).toBe(true);
    expect(headers.has('x-callback-token')).toBe(false);
  }
  expect(await rawRow(request)).toMatchObject({ process_status: 'success' });
  expect(await writeCount(request)).toBe(1);
}, 20_000);

it('settles a persisted pre-capability target through the dual receiver', async () => {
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
  expect(await rawRow(request)).toMatchObject({
    process_status: 'inprogress',
    callback_capability_hash: null,
    callback_capability_expires_at: null,
  });
  await countSettlementWrites(request.trigger);
  const deliveries = observeCallbackQueue({
    CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'sts-preserve-legacy',
  });
  await abortAllDurableObjects();
  const agent = agentFor(prepared.sessionId);
  const lastMessageId = await startMessage(agent);
  await agent.onOutcome({ sessionId: prepared.sessionId, status: 'completed', lastMessageId });
  await waitFor(() => expect(deliveries[0]?.disposition).toEqual({ type: 'ack' }));
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0]?.job.target).toEqual(target);
  const posted = wire.find(d => d.headers.get('x-webhook-request-id') === request.requestId);
  expect(posted?.status).toBe(200);
  expect(posted?.headers.has('x-callback-token')).toBe(true);
  expect(posted?.headers.has('authorization')).toBe(false);
  expect(posted?.headers.has(CALLBACK_CAPABILITY_HEADER)).toBe(false);
  expect(await rawRow(request)).toMatchObject({ process_status: 'success' });
  expect(await writeCount(request)).toBe(1);
}, 20_000);

it('settles once when two authenticated callbacks reach the request concurrently', async () => {
  const request = await capture();
  const prepared = await dispatch(request.requestId);
  const callbackToken = prepared.stored.headers?.['X-Callback-Token'];
  if (!callbackToken) throw new Error('Missing stored legacy token');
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
    EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: 'legacy-and-sts',
    CALLBACK_TOKEN_SECRET: { get: async () => callbackSecret },
    TRIGGER_DO: {
      idFromName: () => trigger.id,
      get: () => ({
        async getRequest(requestId: string) {
          const result = await trigger.getRequest(requestId);
          await rendezvous();
          return result;
        },
        updateRequest: (...args: Parameters<TriggerDO['updateRequest']>) =>
          trigger.updateRequest(...args),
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
            'X-Callback-Token': callbackToken,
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

it('leaves the whole persisted row untouched for every capability and session refusal', async () => {
  const request = await capture();
  const other = await capture();
  const prepared = await dispatch(request.requestId);
  const otherPrepared = await dispatch(other.requestId);
  const capability = prepared.capability;
  const otherCapability = otherPrepared.capability;
  if (!capability || !otherCapability) throw new Error('Missing stored capabilities');
  await countSettlementWrites(request.trigger);
  const bearer = await signCallback();
  const refuse = async (presented: string | undefined, sessionId = prepared.sessionId) => {
    const before = await rawRow(request);
    const otherBefore = await rawRow(other);
    const headers = new Headers({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearer}`,
      'x-webhook-namespace': namespace,
      'x-webhook-trigger-id': triggerId,
      'x-webhook-request-id': request.requestId,
    });
    if (presented !== undefined) headers.set(CALLBACK_CAPABILITY_HEADER, presented);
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
  };
  await refuse(undefined);
  await refuse('A'.repeat(43));
  await refuse(otherCapability);
  await refuse(capability, otherPrepared.sessionId);
  await runInDurableObject(request.trigger, (_instance, { storage }) => {
    storage.sql.exec(
      'UPDATE requests SET callback_capability_expires_at = ? WHERE id = ?',
      Date.now() - 1,
      request.requestId
    );
  });
  await refuse(capability);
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
  const lastMessageId = await startMessage(agent);
  await agent.onOutcome({ sessionId: prepared.sessionId, status: 'completed', lastMessageId });
  await waitFor(() =>
    expect(deliveries.map(delivery => delivery.disposition)).toEqual([{ type: 'ack' }])
  );
  const posted = wire.filter(
    entry => entry.headers.get('x-webhook-request-id') === request.requestId
  );
  expect(posted.map(entry => entry.status)).toEqual([200]);
  expect(posted[0]?.headers.get(CALLBACK_CAPABILITY_HEADER)).toBe(prepared.capability);
  expect(posted[0]?.headers.has('authorization')).toBe(true);
  expect(posted[0]?.headers.has('x-callback-token')).toBe(false);
  expect(await rawRow(request)).toMatchObject({ process_status: 'success' });
}

it.each([402, 503])(
  'keeps callback success when a pending initiation retry returns %i',
  async status => {
    const request = await capture();
    const prepared = await dispatch(request.requestId, undefined, {
      initiate: async () => new Response(null, { status: 503 }),
      expectRetry: true,
    });
    await countSettlementWrites(request.trigger);
    const entered = Promise.withResolvers<void>();
    const outcome = Promise.withResolvers<Response>();
    const retry = dispatch(request.requestId, undefined, {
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
