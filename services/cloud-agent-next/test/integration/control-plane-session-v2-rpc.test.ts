import { env, evictAllDurableObjects, runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';

import type { CloudAgentQueueReport } from '@kilocode/worker-utils/cloud-agent-queue-report';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { MintRequest } from '@kilocode/sts-contracts';
import {
  RUNTIME_DELEGATION_KEY,
  runtimeDelegationReservationSchema,
} from '../../src/uts/runtime-delegation.js';

import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { controlPlaneMessages, events } from '../../src/control-plane/session/sqlite-schema.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { BOT_SESSION_ID } from '../../src/bot-work-grant.js';
import { sessionDoName } from '../../src/session-identity.js';

import { createWithInitialAdmissionReplay } from '../../src/session/initial-admission-rpc.js';
import { preflightAndQueuePromptMessage } from '../../src/session/queue-message.js';
import type { Env } from '../../src/types.js';
import { readReportAnchor } from '../../src/sandbox-session/report-outbox.js';
import type { ControlPlanePromptPayload } from '../../src/shared/control-plane-protocol.js';
import type {
  PublishCloudAgentSessionStatusParams,
  RecordCloudAgentSessionHarnessParams,
} from '@kilocode/session-ingest-contracts';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';

import { waitFor } from './wait-for.js';

const stopTestAccess = vi.hoisted(() => new Map<string, string>());
vi.mock(import('../../src/session-access.js'), async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    requireCurrentSessionAccess: async request => {
      const session = stopTestAccess.get(request.cloudAgentSessionId);
      return request.kiloUserId === USER_ID && session
        ? { kiloSessionId: session, organizationId: ORG_ID }
        : actual.requireCurrentSessionAccess(request);
    },
  };
});
import {
  HARNESS_RECORDS_KEY,
  LIST_STATUS_PUBLISHES_KEY,
  ORG_ID,
  USER_ID,
  installGeneratedTitleFakes,
  kiloSessionId,
  messageId,
  metadata,
  newSessionId,
  promptPayload,
  readRegistration,
  registerRpcCleanup,
  sessions,
  setupGeneratedTitleSession,
  type SessionNamespace,
} from './helpers/control-plane-session-v2-rpc-test-helpers.js';

registerRpcCleanup();

describe('UTS runtime reservation', () => {
  async function fixture() {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const kiloId = kiloSessionId();
    const initial = metadata({ sessionId, sandboxId, kiloSessionId: kiloId });
    const input = {
      metadata: { ...initial, auth: { kiloSessionId: kiloId } },
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };
    const stub = sessions.getByName(sessionId);
    const minted = (request: MintRequest) => ({
      status: 'ok' as const,
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: 'fixture.service.token',
        jti: crypto.randomUUID(),
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    });
    const mint = vi.fn(async (request: MintRequest) => minted(request));
    await runInDurableObject(stub, instance => {
      Object.assign(instance.env, {
        ENVIRONMENT: 'development',
        WORKER_URL: 'https://control.test',
        STS: { mintTokens: mint },
      });
    });
    const delegationId = crypto.randomUUID();
    const reply = (includeDelegationId = true) =>
      Response.json({
        access_token: 'fixture.inference.token',
        token_type: 'Bearer',
        expires_in: 300,
        issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        scope: 'kilo-gateway:inference',
        ...(includeDelegationId ? { delegation_id: delegationId } : {}),
      });
    return { stub, input, mint, reply, delegationId };
  }

  it.each(['pre-send', '429', 'lost-response'] as const)(
    'retries only definite non-issuance: %s',
    async failure => {
      const { stub, input, mint, reply } = await fixture();
      const exchange = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply());
      if (failure === 'pre-send') mint.mockRejectedValueOnce(new Error('fixture STS failure'));
      else if (failure === '429')
        exchange.mockImplementationOnce(async () => new Response(null, { status: 429 }));
      else exchange.mockRejectedValueOnce(new Error('fixture lost issuer reply'));
      await runInDurableObject(stub, async (instance, state) => {
        const register = () =>
          instance.registerSessionFromMetadata(input, undefined, 'fixture.parent.bearer');
        await expect(register()).rejects.toThrow();
        const reservation = runtimeDelegationReservationSchema.parse(
          await state.storage.get(RUNTIME_DELEGATION_KEY)
        );
        if (failure === 'lost-response') {
          await expect(register()).rejects.toThrow('exchange outcome unavailable');
          expect(exchange).toHaveBeenCalledOnce();
          return;
        }
        if (failure === 'pre-send') {
          expect(exchange).not.toHaveBeenCalled();
          // Replace the fixture binding to model STS recovery after its caller-side cooldown.
          Object.assign(instance.env, { STS: { mintTokens: mint } });
        }
        await expect(register()).resolves.toEqual({ success: true });
        expect(await state.storage.get(RUNTIME_DELEGATION_KEY)).toMatchObject({
          deadlineSeconds: reservation.deadlineSeconds,
        });
      });
    }
  );

  it('retries revocation of the same handle after final commit and first revoke both fail', async () => {
    const { stub, input, reply, delegationId } = await fixture();
    const issuer = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => reply())
      .mockImplementationOnce(async () => new Response(null, { status: 503 }))
      .mockImplementationOnce(async () => new Response(null, { status: 204 }));
    await runInDurableObject(stub, async (instance, state) => {
      const store = state.storage;
      const nativePut = store.put;
      const put = vi.spyOn(store, 'put').mockImplementation((...args) => {
        if (typeof args[0] === 'object' && RUNTIME_DELEGATION_KEY in args[0]) {
          return Promise.reject(new Error('fixture final custody write failure'));
        }
        return Reflect.apply(nativePut, store, args);
      });
      try {
        await expect(
          instance.registerSessionFromMetadata(input, undefined, 'fixture.parent.bearer')
        ).rejects.toThrow('revocation unavailable');
      } finally {
        put.mockRestore();
      }
    });
    await expect(stub.getMetadata()).resolves.toBeNull();
    await expect(
      stub.registerSessionFromMetadata(input, undefined, 'fixture.parent.bearer')
    ).resolves.toMatchObject({ success: false });
    expect(issuer).toHaveBeenCalledTimes(3);
    const body = issuer.mock.calls[2]?.[1]?.body;
    if (typeof body !== 'string') throw new Error('expected a delegation revoke request');
    expect(JSON.parse(body)).toEqual({
      delegation_id: delegationId,
    });
  });

  it('single-flights a cache miss and refuses both waiters when custody is revoked', async () => {
    const { stub, input, reply } = await fixture();
    const fence = {
      plane: 'control' as const,
      allocationId: 'fixture-allocation',
      providerInstanceId: 'fixture-provider',
      wrapperInstanceId: 'fixture-wrapper',
      connectionId: 'fixture-connection',
    };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const issuer = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => reply())
      .mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        return reply(false);
      });
    await stub.registerSessionFromMetadata(input, undefined, 'fixture.parent.bearer');
    const joined = Promise.withResolvers<void>();
    await runInDurableObject(stub, async (instance, state) => {
      let waiters = 0;
      const resolveToken: unknown = Reflect.get(instance, 'readUtsInferenceToken');
      if (typeof resolveToken !== 'function') throw new Error('expected the real token resolver');
      Object.assign(instance, {
        sandboxPeerFor: () => ({ getRuntimeCredentialProxyFence: async () => fence }),
        readUtsInferenceToken: (...args: unknown[]) => {
          const result = Reflect.apply(resolveToken, instance, args);
          if (++waiters === 2) joined.resolve();
          return result;
        },
      });
      const handle = await instance.issueRuntimeCredentialProxyGrant(fence);
      if (typeof handle !== 'string') throw new Error('expected a proxy handle');
      const request = () =>
        instance.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway', true);
      const first = request();
      await entered.promise;
      const second = request();
      await joined.promise;
      const custody = await state.storage.get<Record<string, unknown>>(RUNTIME_DELEGATION_KEY);
      await state.storage.put(RUNTIME_DELEGATION_KEY, { ...custody, revoked: true });
      release.resolve();
      await expect(Promise.all([first, second])).resolves.toEqual([null, null]);
    });
    expect(issuer).toHaveBeenCalledTimes(2);
  });
});

describe('SandboxSessionV2 worker RPC surface', () => {
  it.each(['before commit', 'after message persistence', 'after admission commit', 'after commit'])(
    'replays grouped initial admission after an RPC fault %s',
    async faultPhase => {
      const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
        await setupGeneratedTitleSession();
      peer.prepareView = peer.view('ready');
      const firstMessageId = messageId();
      const input = {
        metadata: sessionMetadata,
        sandboxSelection,
        message: promptPayload(firstMessageId),
      };
      const queuedEvents = () =>
        runInDurableObject(stub, (_instance, state) =>
          drizzle(state.storage)
            .select({
              entity: events.entity_id,
              cursor: events.mutation_cursor,
              timestamp: events.timestamp,
            })
            .from(events)
            .where(eq(events.stream_event_type, 'cloud.message.queued'))
            .all()
        );
      const resetError = new Error('Durable Object reset because its code was updated.');
      const storedMessageIds = (storage: DurableObjectStorage) =>
        drizzle(storage)
          .select({ id: controlPlaneMessages.message_id })
          .from(controlPlaneMessages)
          .all()
          .map(row => row.id);
      const readStoredMessageIds = () =>
        runInDurableObject(stub, (_instance, state) => storedMessageIds(state.storage));
      let interruptedMessageIds: string[] | undefined;
      const reports: CloudAgentQueueReport[] = [];
      if (faultPhase === 'after admission commit') {
        await runInDurableObject(stub, (_instance, state) => {
          const transaction = state.storage.transaction.bind(state.storage);
          const intercept = vi
            .spyOn(state.storage, 'transaction')
            .mockImplementation(async callback => {
              const result = await transaction(callback);
              if (typeof result === 'object' && result !== null && 'queuedEvents' in result) {
                intercept.mockRestore();
                throw new Error('Interrupted after admission commit');
              }
              return result;
            });
        });
      }
      if (faultPhase === 'after message persistence') {
        await runInDurableObject(stub, (instance, state) => {
          const queries = instance['eventQueries'];
          const upsert = queries.upsert;
          const intercept = vi.spyOn(queries, 'upsert').mockImplementation(event => {
            if (event.streamEventType !== 'cloud.message.queued') return upsert(event);
            intercept.mockRestore();
            interruptedMessageIds = storedMessageIds(state.storage);
            expect(readReportAnchor(state.storage)).toMatchObject({
              kiloSessionId: kiloId,
              initialMessageId: firstMessageId,
              createdAt: event.timestamp,
            });
            throw new Error('Interrupted before queue event write');
          });
        });
      }
      let committedEvents: Awaited<ReturnType<typeof queuedEvents>> | undefined;
      const getStub = vi
        .fn<Parameters<typeof createWithInitialAdmissionReplay>[0]>(() =>
          sessions.getByName(sessionId)
        )
        .mockImplementationOnce(() => {
          const firstStub = sessions.getByName(sessionId);
          return {
            createSessionWithInitialAdmission: async firstInput => {
              if (
                faultPhase === 'after message persistence' ||
                faultPhase === 'after admission commit'
              ) {
                const failure = await runInDurableObject(firstStub, async instance => {
                  try {
                    await instance.createSessionWithInitialAdmission(firstInput);
                  } catch (error) {
                    return error instanceof Error ? error.message : undefined;
                  }
                });
                if (faultPhase === 'after message persistence') {
                  expect(failure).toBe('Interrupted before queue event write');
                  expect(interruptedMessageIds).toEqual([firstMessageId]);
                  expect(await readStoredMessageIds()).toEqual([]);
                  expect(await queuedEvents()).toEqual([]);
                  await expect(
                    runInDurableObject(firstStub, (_instance, state) =>
                      readReportAnchor(state.storage)
                    )
                  ).resolves.toBeUndefined();
                } else {
                  expect(failure).toBe('Interrupted after admission commit');
                  expect(await readStoredMessageIds()).toEqual([firstMessageId]);
                  committedEvents = await queuedEvents();
                  expect(committedEvents).toHaveLength(1);
                  expect(peer.deliverCalls).toHaveLength(0);
                  await evictAllDurableObjects();
                  await installGeneratedTitleFakes(stub);
                  await runInDurableObject(stub, instance => {
                    instance.sandboxPeerFor = () => peer;
                    instance.env.CLOUD_AGENT_REPORT_QUEUE = {
                      async send(report: CloudAgentQueueReport) {
                        reports.push(report);
                      },
                    } as typeof instance.env.CLOUD_AGENT_REPORT_QUEUE;
                  });
                }
              }
              if (faultPhase === 'after commit') {
                const result = await firstStub.createSessionWithInitialAdmission(firstInput);
                expect(result).toMatchObject({
                  success: true,
                  messageId: firstMessageId,
                  compatibilityDelivery: 'sent',
                });
                committedEvents = await queuedEvents();
              }
              throw resetError;
            },
          };
        });

      await expect(createWithInitialAdmissionReplay(getStub, input)).resolves.toEqual({
        success: true,
        outcome: 'queued',
        messageId: firstMessageId,
        compatibilityDelivery: 'sent',
      });
      expect(getStub).toHaveBeenCalledTimes(2);
      expect(await readStoredMessageIds()).toEqual([firstMessageId]);
      await expect(stub.getSession()).resolves.toMatchObject({
        type: 'found',
        messages: [{ messageId: firstMessageId, state: 'accepted' }],
      });
      expect(peer.deliverCalls).toHaveLength(1);
      expect(peer.deliverCalls[0]?.messages.map(message => message.messageId)).toEqual([
        firstMessageId,
      ]);
      const storedEvents = await queuedEvents();
      expect(storedEvents).toEqual([
        {
          entity: `cloud-message/queued/${firstMessageId}`,
          cursor: expect.any(Number),
          timestamp: expect.any(Number),
        },
      ]);
      if (committedEvents !== undefined) expect(storedEvents).toEqual(committedEvents);
      if (faultPhase === 'after admission commit') {
        const originalEvent = committedEvents?.[0];
        if (originalEvent === undefined) throw new Error('Missing committed queue event');
        await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: firstMessageId });
        expect(reports).toHaveLength(1);
        expect(reports[0]?.session).toMatchObject({
          kiloSessionId: kiloId,
          initialMessageId: firstMessageId,
          reportingCreatedAt: new Date(originalEvent.timestamp).toISOString(),
        });
      }
    }
  );

  it('acknowledges a send whose reply a reset lost after the queue commit, without admitting it twice', async () => {
    const sessionId = newSessionId();
    const kiloId = kiloSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    // The worker addresses the DO by owner and session id.
    const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    const peer = new FakeSandboxPeer();
    await runInDurableObject(stub, instance => {
      instance.sandboxPeerFor = () => peer;
    });
    await installGeneratedTitleFakes(stub);
    const sessionMetadata = metadata({ sessionId, kiloSessionId: kiloId, sandboxId });
    peer.prepareView = peer.view('ready');
    const initialMessageId = messageId();
    await expect(
      stub.createSessionWithInitialAdmission({
        metadata: sessionMetadata,
        sandboxSelection: { provider: 'cloudflare-containers' },
        message: promptPayload(initialMessageId),
      })
    ).resolves.toMatchObject({ success: true, messageId: initialMessageId });
    expect(peer.deliverCalls.flatMap(call => call.messages.map(m => m.messageId))).toEqual([
      initialMessageId,
    ]);

    const followUpId = messageId();
    const resetError = new Error('Durable Object reset because its code was updated.');
    const readAdmission = (target: DurableObjectStub<SandboxSessionV2>) =>
      runInDurableObject(target, (_instance, state) => ({
        messageIds: drizzle(state.storage)
          .select({ id: controlPlaneMessages.message_id })
          .from(controlPlaneMessages)
          .all()
          .map(row => row.id)
          .filter(id => id === followUpId),
        queuedEvents: drizzle(state.storage)
          .select({ entity: events.entity_id })
          .from(events)
          .where(eq(events.stream_event_type, 'cloud.message.queued'))
          .all()
          .filter(row => row.entity === `cloud-message/queued/${followUpId}`),
      }));
    let sends = 0;
    let committed: Awaited<ReturnType<typeof readAdmission>> | undefined;
    // The worker only reads metadata and sends on this path. The first send
    // runs the real admission, then loses its reply to the platform reset.
    const stubWithLostReply = (target: DurableObjectStub<SandboxSessionV2>) =>
      ({
        getMetadata: () => target.getMetadata(),
        send: async (intent: ControlPlanePromptPayload) => {
          sends += 1;
          if (sends > 1) return target.send(intent);
          await runInDurableObject(target, instance => instance.send(intent));
          committed = await readAdmission(target);
          throw resetError;
        },
      }) as unknown as DurableObjectStub<SandboxSessionV2>;
    const faultEnv = {
      ...env,
      SANDBOX_SESSION: {
        idFromName: (name: string) => sessions.idFromName(name),
        idFromString: (id: string) => sessions.idFromString(id),
        newUniqueId: (options?: Parameters<SessionNamespace['newUniqueId']>[0]) =>
          sessions.newUniqueId(options),
        jurisdiction: (jurisdiction: Parameters<SessionNamespace['jurisdiction']>[0]) =>
          sessions.jurisdiction(jurisdiction),
        get: (
          id: Parameters<SessionNamespace['get']>[0],
          options?: Parameters<SessionNamespace['get']>[1]
        ) => stubWithLostReply(sessions.get(id, options)),
        getByName: (name: string, options?: Parameters<SessionNamespace['getByName']>[1]) =>
          stubWithLostReply(sessions.getByName(name, options)),
      },
    } as unknown as Env;

    await expect(
      preflightAndQueuePromptMessage(
        {
          cloudAgentSessionId: sessionId,
          turn: { type: 'prompt', id: followUpId, prompt: 'follow up' },
          agent: { mode: 'code', model: 'test/model' },
        },
        { env: faultEnv, userId: USER_ID, botModelAuthorized: true },
        'send'
      )
    ).resolves.toMatchObject({
      cloudAgentSessionId: sessionId,
      messageId: followUpId,
      status: 'started',
      delivery: 'queued',
    });

    expect(sends).toBe(2);
    expect(committed).toEqual({
      messageIds: [followUpId],
      queuedEvents: [{ entity: `cloud-message/queued/${followUpId}` }],
    });
    // The replay found the committed admission and changed nothing.
    await expect(readAdmission(stub)).resolves.toEqual(committed);
    expect(peer.deliverCalls.flatMap(call => call.messages.map(m => m.messageId))).toEqual([
      initialMessageId,
      followUpId,
    ]);
  });

  it('publishes background status for preparation, input waits, answers, completion, and failure without a chat socket', async () => {
    const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
      await setupGeneratedTitleSession();
    const readPublished = () =>
      runInDurableObject(
        stub,
        async (_instance, state) =>
          (await state.storage.get<PublishCloudAgentSessionStatusParams[]>(
            LIST_STATUS_PUBLISHES_KEY
          )) ?? []
      );
    const expectStatus = (status: string) =>
      waitFor(async () => {
        expect((await readPublished()).at(-1)).toMatchObject({
          sessionId: kiloId,
          cloudAgentSessionId: sessionId,
          kiloUserId: USER_ID,
          status,
        });
      });
    const firstMessage = messageId();
    await stub.createSessionWithInitialAdmission({
      metadata: sessionMetadata,
      sandboxSelection,
      message: promptPayload(firstMessage),
    });
    await expectStatus('busy');
    peer.prepareView = peer.view('ready');
    await stub.onRoute(peer.view('ready'));
    await stub.onEvents({
      events: [
        { type: 'session.status', properties: { sessionID: kiloId, status: { type: 'busy' } } },
      ],
    });
    await stub.onEvents({
      events: [
        {
          type: 'question.asked',
          properties: { id: 'question-1', sessionID: kiloId, questions: [] },
        },
      ],
    });
    await expectStatus('question');
    await stub.answer({
      sessionId,
      reply: { action: 'answer', questionId: 'question-1', answers: [['continue']] },
    });
    await expectStatus('busy');
    await stub.onEvents({
      events: [{ type: 'permission.asked', properties: { id: 'permission-1', sessionID: kiloId } }],
    });
    await expectStatus('permission');
    await stub.onEvents({
      events: [
        {
          type: 'permission.replied',
          properties: { requestID: 'permission-1', sessionID: kiloId },
        },
      ],
    });
    await expectStatus('busy');
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: firstMessage });
    await expectStatus('idle');
    const secondMessage = messageId();
    await stub.send(promptPayload(secondMessage));
    await expectStatus('busy');
    await stub.onOutcome({
      sessionId,
      status: 'failed',
      reason: 'no_progress',
      lastMessageId: secondMessage,
    });
    await expectStatus('failed');
    await stub.send(promptPayload(messageId()));
    await expectStatus('busy');
    await stub.stop();
    await expectStatus('idle');
    const updates = await readPublished();
    expect(updates[0]?.status).toBe('busy');
    expect(
      updates.every(
        (update, index) => index === 0 || update.transitionId > updates[index - 1].transitionId
      )
    ).toBe(true);
  });

  it('publishes Kilo v2 transcript activity and native renames with the list status', async () => {
    const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
      await setupGeneratedTitleSession();
    const readTransitionId = () =>
      runInDurableObject(
        stub,
        (_instance, state) =>
          state.storage.kv.get<{ update: { transitionId: string } }>('session_list_status')?.update
            .transitionId
      );
    const source = (title?: string, id = kiloId) => ({
      version: 'v2',
      session: {
        id,
        location: { directory: '/workspace/app' },
        ...(title === undefined ? {} : { title }),
        time: { created: 1, updated: 2 },
      },
    });
    const firstMessage = messageId();
    await stub.createSessionWithInitialAdmission({
      metadata: sessionMetadata,
      sandboxSelection,
      message: promptPayload(firstMessage),
    });
    peer.prepareView = peer.view('ready');
    await stub.onRoute(peer.view('ready'));
    const answeredFrom = Date.now();
    await stub.onEvents({
      events: [
        {
          type: 'conversation.source',
          properties: {
            sessionID: kiloId,
            source: source('New session - 2026-01-01T00:00:00.000Z'),
          },
        },
        {
          type: 'conversation.message.updated',
          properties: {
            sessionID: kiloId,
            source: source(),
            message: {
              id: 'msg_v2_answer',
              type: 'assistant',
              time: { created: 1 },
              content: [{ type: 'text', text: 'Writing response' }],
            },
          },
        },
        {
          type: 'conversation.source',
          properties: { sessionID: kiloId, source: source('Renamed by the agent') },
        },
      ],
    });
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: firstMessage });
    await waitFor(async () => {
      const published = await runInDurableObject(
        stub,
        async (_instance, state) =>
          (await state.storage.get<PublishCloudAgentSessionStatusParams[]>(
            LIST_STATUS_PUBLISHES_KEY
          )) ?? []
      );
      // The rename forces its own snapshot and leaves the snapshots after its delivery.
      expect(published).toContainEqual(
        expect.objectContaining({
          sessionId: kiloId,
          rename: expect.objectContaining({ title: 'Renamed by the agent' }),
        })
      );
      const latest = published.at(-1);
      expect(latest).toMatchObject({ sessionId: kiloId, status: 'idle' });
      expect(Date.parse(latest?.lastActivityAt ?? '')).toBeGreaterThanOrEqual(answeredFrom);
    });

    // Neither a repeated v2 source nor a v1 session update, whose CLI reports
    // its own titles, is a rename to publish.
    const settled = await readTransitionId();
    await stub.onEvents({
      events: [
        {
          type: 'conversation.source',
          properties: { sessionID: kiloId, source: source('Renamed by the agent') },
        },
        {
          type: 'session.updated',
          properties: { info: { id: kiloId, title: 'A title the CLI reports itself' } },
        },
      ],
    });
    expect(await readTransitionId()).toBe(settled);

    // A root event whose source names another session is never stored, so it is no rename.
    await stub.onEvents({
      events: [
        {
          type: 'conversation.source',
          properties: {
            sessionID: kiloId,
            source: source('A title from another session', 'ses_another_session'),
          },
        },
      ],
    });
    expect(await readTransitionId()).toBe(settled);
  });

  it('publishes the Kilo v2 session card summary and cost total with the list status', async () => {
    const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
      await setupGeneratedTitleSession();
    const readPublished = () =>
      runInDurableObject(
        stub,
        async (_instance, state) =>
          (await state.storage.get<PublishCloudAgentSessionStatusParams[]>(
            LIST_STATUS_PUBLISHES_KEY
          )) ?? []
      );
    const source = {
      version: 'v2',
      session: {
        id: kiloId,
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const native = (message: Record<string, unknown>) => ({
      type: 'conversation.message.updated',
      properties: { sessionID: kiloId, source, message },
    });
    const firstMessage = messageId();
    await stub.createSessionWithInitialAdmission({
      metadata: sessionMetadata,
      sandboxSelection,
      message: promptPayload(firstMessage),
    });
    peer.prepareView = peer.view('ready');
    await stub.onRoute(peer.view('ready'));
    await stub.onEvents({
      events: [
        native({ id: 'msg_v2_first_prompt', type: 'user', time: { created: 1 }, text: 'hello' }),
        native({
          id: 'msg_v2_first_answer',
          type: 'assistant',
          time: { created: 2 },
          cost: 0.25,
          content: [
            {
              type: 'tool',
              id: 'call_plan',
              name: 'todowrite',
              state: {
                status: 'completed',
                input: {
                  todos: [
                    { content: 'Read the code', status: 'completed' },
                    { content: 'Write the tests', status: 'in_progress' },
                  ],
                },
              },
            },
            {
              type: 'tool',
              id: 'call_edit',
              name: 'edit',
              state: { status: 'running', input: { filePath: '/workspace/app/src/index.ts' } },
            },
          ],
        }),
      ],
    });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        sessionId: kiloId,
        status: 'busy',
        liveSummary: {
          step: { verb: 'editing', target: 'index.ts' },
          plan: { done: 1, total: 2, current: 'Write the tests' },
          changes: null,
          failure: null,
        },
        totalCostMicrodollars: 250_000,
      });
    });
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: firstMessage });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        status: 'idle',
        liveSummary: { step: null, plan: null, changes: null, failure: null },
        totalCostMicrodollars: 250_000,
      });
    });

    // The next turn fails at the provider: the finished turn keeps its failure and the cost grows.
    const secondMessage = messageId();
    await stub.send(promptPayload(secondMessage));
    await stub.onEvents({
      events: [
        native({ id: 'msg_v2_second_prompt', type: 'user', time: { created: 3 }, text: 'again' }),
        native({
          id: 'msg_v2_second_answer',
          type: 'assistant',
          time: { created: 4, completed: 5 },
          cost: 0.5,
          error: { type: 'provider.internal', message: 'overloaded' },
        }),
      ],
    });
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: secondMessage });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        status: 'idle',
        liveSummary: { step: null, plan: null, changes: null, failure: { kind: 'provider' } },
        totalCostMicrodollars: 750_000,
      });
    });

    // A background command's completion opens the next turn with a busy status and no root user
    // message: the working snapshot must not carry the failure of the turn before it.
    await stub.onEvents({
      events: [
        { type: 'session.status', properties: { sessionID: kiloId, status: { type: 'busy' } } },
      ],
    });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        status: 'busy',
        liveSummary: { step: null, plan: null, changes: null, failure: null },
        totalCostMicrodollars: 750_000,
      });
    });
  });

  it('opens a Kilo v2 turn without a user message without the step and plan of the last one', async () => {
    const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
      await setupGeneratedTitleSession();
    const readPublished = () =>
      runInDurableObject(
        stub,
        async (_instance, state) =>
          (await state.storage.get<PublishCloudAgentSessionStatusParams[]>(
            LIST_STATUS_PUBLISHES_KEY
          )) ?? []
      );
    const source = {
      version: 'v2',
      session: {
        id: kiloId,
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const native = (message: Record<string, unknown>) => ({
      type: 'conversation.message.updated',
      properties: { sessionID: kiloId, source, message },
    });
    const status = (type: string, details: Record<string, unknown> = {}) => ({
      type: 'session.status',
      properties: { sessionID: kiloId, status: { type, ...details } },
    });
    const working = (id: string, created: number, tool: Record<string, unknown>) =>
      native({
        id,
        type: 'assistant',
        time: { created },
        content: [
          {
            type: 'tool',
            id: `call_plan_${created}`,
            name: 'todowrite',
            state: {
              status: 'completed',
              input: {
                todos: [
                  { content: 'Read the code', status: 'completed' },
                  { content: 'Write the tests', status: 'in_progress' },
                ],
              },
            },
          },
          tool,
        ],
      });
    const firstMessage = messageId();
    await stub.createSessionWithInitialAdmission({
      metadata: sessionMetadata,
      sandboxSelection,
      message: promptPayload(firstMessage),
    });
    peer.prepareView = peer.view('ready');
    await stub.onRoute(peer.view('ready'));
    await stub.onEvents({
      events: [
        status('busy'),
        native({ id: 'msg_v2_prompt', type: 'user', time: { created: 1 }, text: 'hello' }),
        working('msg_v2_answer', 2, {
          type: 'tool',
          id: 'call_edit',
          name: 'edit',
          state: { status: 'running', input: { filePath: '/workspace/app/src/index.ts' } },
        }),
      ],
    });
    await stub.onEvents({ events: [status('idle')] });
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: firstMessage });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        status: 'idle',
        liveSummary: { step: null, plan: null },
      });
    });

    // A background command's completion opens the next turn with a synthetic notice.
    const notice = (id: string, created: number) =>
      native({ id, type: 'synthetic', time: { created }, text: 'Command completed' });
    await stub.onEvents({
      events: [
        notice('msg_v2_first_notice', 3),
        status('busy'),
        working('msg_v2_first_notice_answer', 4, {
          type: 'tool',
          id: 'call_grep',
          name: 'grep',
          state: { status: 'running', input: { pattern: 'TODO' } },
        }),
      ],
    });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        status: 'busy',
        liveSummary: {
          step: { verb: 'searching', target: 'TODO' },
          plan: { done: 1, total: 2, current: 'Write the tests' },
        },
      });
    });

    // The previous turn ends, and a list tool named with the CLI's filePath spelling opens
    // the next one: the card resolves the basename the same way an edit does.
    await stub.onEvents({ events: [status('idle')] });
    await stub.onEvents({
      events: [
        notice('msg_v2_list_notice', 6),
        status('busy'),
        working('msg_v2_list_answer', 7, {
          type: 'tool',
          id: 'call_list',
          name: 'list',
          state: { status: 'running', input: { filePath: '/workspace/app/src/index.ts' } },
        }),
      ],
    });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        status: 'busy',
        liveSummary: { step: { verb: 'searching', target: 'index.ts' } },
      });
    });

    // That turn ends and another completion opens the next one in the same delivery, so no
    // snapshot sees the root idle; the next snapshot must not carry the finished turn's work.
    await stub.onEvents({
      events: [status('idle'), notice('msg_v2_second_notice', 5), status('busy')],
    });
    await stub.onEvents({
      events: [status('retry', { attempt: 1, message: 'overloaded', next: 6 })],
    });
    await waitFor(async () => {
      expect((await readPublished()).at(-1)).toMatchObject({
        status: 'retry',
        liveSummary: { step: null, plan: null, changes: null, failure: null },
      });
    });
  });

  it('leaves the Kilo v1 session card summary and cost to its ingest client', async () => {
    const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
      await setupGeneratedTitleSession();
    const firstMessage = messageId();
    await stub.createSessionWithInitialAdmission({
      metadata: sessionMetadata,
      sandboxSelection,
      message: promptPayload(firstMessage),
    });
    peer.prepareView = peer.view('ready');
    await stub.onRoute(peer.view('ready'));
    await stub.onEvents({
      events: [
        {
          type: 'message.updated',
          properties: {
            info: {
              id: 'msg_v1_answer',
              sessionID: kiloId,
              role: 'assistant',
              time: { created: 1 },
              cost: 0.25,
            },
          },
        },
      ],
    });
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: firstMessage });
    await waitFor(async () => {
      const published = await runInDurableObject(
        stub,
        async (_instance, state) =>
          (await state.storage.get<PublishCloudAgentSessionStatusParams[]>(
            LIST_STATUS_PUBLISHES_KEY
          )) ?? []
      );
      expect(published.at(-1)).toMatchObject({ sessionId: kiloId, status: 'idle' });
      for (const update of published) {
        expect(update).not.toHaveProperty('liveSummary');
        expect(update).not.toHaveProperty('totalCostMicrodollars');
      }
    });
  });

  it('accepts delivery when the runtime record has an invalid ingest session identity', async () => {
    const { stub, peer, sessionMetadata, sandboxSelection } = await setupGeneratedTitleSession();
    peer.prepareView = {
      ...peer.view('ready'),
      container: {
        provider: 'cloudflare-containers',
        sandboxId: 'sandbox-invalid-harness-id',
        runtimeHarness: 'kilo2',
      },
    };
    sessionMetadata.auth.kiloSessionId = 'legacy-session-id';
    await expect(
      stub.createSessionWithInitialAdmission({
        metadata: sessionMetadata,
        sandboxSelection,
        message: promptPayload(messageId()),
      })
    ).resolves.toMatchObject({ success: true });
    expect(peer.deliverCalls).toHaveLength(1);
    expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'accepted' }] });
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.get('session_runtime_harness')
      )
    ).toBeUndefined();
  });

  it.each(['unavailable', 'unmatched'] as const)(
    'retries an %s harness record from the alarm after completion and eviction',
    async failure => {
      const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
        await setupGeneratedTitleSession();
      await runInDurableObject(stub, async (instance, state) => {
        await state.storage.put(HARNESS_RECORDS_KEY, []);
        Object.assign(instance.env.SESSION_INGEST, {
          async recordCloudAgentSessionHarness(params: RecordCloudAgentSessionHarnessParams) {
            const records =
              (await state.storage.get<RecordCloudAgentSessionHarnessParams[]>(
                HARNESS_RECORDS_KEY
              )) ?? [];
            await state.storage.put(HARNESS_RECORDS_KEY, [...records, params]);
            if (records.length === 0) {
              if (failure === 'unavailable') throw new Error('ingest unavailable');
              return false;
            }
            return true;
          },
        });
      });
      const readRecords = () =>
        runInDurableObject(
          stub,
          async (_instance, state) =>
            (await state.storage.get<RecordCloudAgentSessionHarnessParams[]>(
              HARNESS_RECORDS_KEY
            )) ?? []
        );
      peer.prepareView = {
        state: 'ready',
        attemptId: peer.attemptId,
        container: {
          provider: 'cloudflare-containers',
          sandboxId: 'sandbox-harness',
          runtimeHarness: 'kilo2',
        },
      };
      const expected = {
        sessionId: kiloId,
        kiloUserId: USER_ID,
        cloudAgentSessionId: sessionId,
        runtimeHarness: 'kilo2',
      };

      const firstMessage = messageId();
      await stub.createSessionWithInitialAdmission({
        metadata: sessionMetadata,
        sandboxSelection,
        message: promptPayload(firstMessage),
      });
      await waitFor(async () => expect(await readRecords()).toEqual([expected]));

      await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: firstMessage });
      await waitFor(async () => {
        const pending = await runInDurableObject(stub, (_instance, state) =>
          state.storage.get<{ dueAt: number }>('session_runtime_harness')
        );
        expect(pending?.dueAt).toBeGreaterThan(Date.now());
      });
      await evictAllDurableObjects();
      await installGeneratedTitleFakes(stub);
      await runInDurableObject(stub, async (instance, state) => {
        instance.sandboxPeerFor = () => peer;
        Object.assign(instance.env.SESSION_INGEST, {
          async recordCloudAgentSessionHarness(params: RecordCloudAgentSessionHarnessParams) {
            const records =
              (await state.storage.get<RecordCloudAgentSessionHarnessParams[]>(
                HARNESS_RECORDS_KEY
              )) ?? [];
            await state.storage.put(HARNESS_RECORDS_KEY, [...records, params]);
            return true;
          },
        });
        const pending = await state.storage.get<{ dueAt: number }>('session_runtime_harness');
        if (pending === undefined) throw new Error('Expected a durable harness obligation');
        await state.storage.put('session_runtime_harness', { ...pending, dueAt: Date.now() - 1 });
        await instance.alarm();
      });
      await waitFor(async () => expect(await readRecords()).toEqual([expected, expected]));

      await runInDurableObject(stub, instance => instance.alarm());
      expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'completed' }] });
      expect(peer.deliverCalls).toHaveLength(1);
      expect(await readRecords()).toEqual([expected, expected]);
    }
  );

  it('does not publish idle for registration alone, but still publishes autonomous native work', async () => {
    const { stub, kiloId, sessionMetadata, sandboxSelection } = await setupGeneratedTitleSession();
    await stub.registerSessionFromMetadata({ metadata: sessionMetadata, sandboxSelection });
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.get('session_list_status'))
    ).toBeUndefined();
    await stub.onEvents({
      events: [
        { type: 'session.status', properties: { sessionID: kiloId, status: { type: 'busy' } } },
      ],
    });
    await waitFor(async () => {
      const updates = await runInDurableObject(stub, (_instance, state) =>
        state.storage.get<PublishCloudAgentSessionStatusParams[]>(LIST_STATUS_PUBLISHES_KEY)
      );
      expect(updates?.map(update => update.status)).toEqual(['busy']);
    });
  });

  it('repairs malformed status storage without failing admission or losing the execution alarm', async () => {
    const { stub, sessionMetadata, sandboxSelection } = await setupGeneratedTitleSession();
    await stub.registerSessionFromMetadata({ metadata: sessionMetadata, sandboxSelection });
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put('session_list_status', { old: 'invalid' })
    );
    await expect(stub.send(promptPayload(messageId()))).resolves.toEqual({ type: 'ok' });
    await waitFor(async () => {
      const updates = await runInDurableObject(stub, (_instance, state) =>
        state.storage.get<PublishCloudAgentSessionStatusParams[]>(LIST_STATUS_PUBLISHES_KEY)
      );
      expect(updates?.at(-1)?.status).toBe('busy');
    });
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())
    ).not.toBeNull();
  });

  it('does not replace committed event results or original task errors when final alarm maintenance fails', async () => {
    const { stub, kiloId, sessionMetadata, sandboxSelection } = await setupGeneratedTitleSession();
    await stub.registerSessionFromMetadata({ metadata: sessionMetadata, sandboxSelection });
    await runInDurableObject(stub, async instance => {
      Object.assign(instance, {
        armAlarm: async () => {
          throw new Error('alarm unavailable');
        },
      });
      await expect(
        instance.onEvents({
          events: [
            { type: 'session.status', properties: { sessionID: kiloId, status: { type: 'busy' } } },
          ],
        })
      ).resolves.toBeUndefined();
      expect((await instance.getSession()).type).toBe('found');
      Object.assign(instance, {
        persistMessages: async () => {
          throw new Error('original message persistence error');
        },
      });
      await expect(instance.send(promptPayload(messageId()))).rejects.toThrow(
        'original message persistence error'
      );
    });
  });

  it('keeps execution backstops armed when writing the status projection fails', async () => {
    const { stub, sessionMetadata, sandboxSelection } = await setupGeneratedTitleSession();
    await stub.registerSessionFromMetadata({ metadata: sessionMetadata, sandboxSelection });
    await runInDurableObject(stub, async (instance, state) => {
      Object.assign(instance, {
        listStatusOutbox: {
          record: () => {
            throw new Error('metadata storage unavailable');
          },
          nextDueAt: () => null,
        },
      });
      await expect(instance.send(promptPayload(messageId()))).resolves.toEqual({ type: 'ok' });
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  it('serializes publication alarm re-arming behind an in-flight answer', async () => {
    const { stub, peer, sessionId, kiloId, sessionMetadata, sandboxSelection } =
      await setupGeneratedTitleSession();
    peer.prepareView = peer.view('ready');
    await stub.createSessionWithInitialAdmission({
      metadata: sessionMetadata,
      sandboxSelection,
      message: promptPayload(messageId()),
    });
    await waitFor(async () => {
      const pending = await runInDurableObject(stub, (_instance, state) =>
        state.storage.get<{ dueAt: number | null }>('session_list_status')
      );
      expect(pending?.dueAt).toBeNull();
    });
    await runInDurableObject(stub, async (instance, state) => {
      const publication = Promise.withResolvers<void>();
      const publicationStarted = Promise.withResolvers<void>();
      const answering = Promise.withResolvers<void>();
      const answerStarted = Promise.withResolvers<void>();
      let alarmWrites = 0;
      Object.assign(instance.env.SESSION_INGEST, {
        publishCloudAgentSessionStatus: async () => {
          publicationStarted.resolve();
          await publication.promise;
        },
      });
      const setAlarm = state.storage.setAlarm.bind(state.storage);
      vi.spyOn(state.storage, 'setAlarm').mockImplementation(async at => {
        alarmWrites += 1;
        await setAlarm(at);
      });
      peer.answer = async () => {
        answerStarted.resolve();
        await answering.promise;
        return 'sent';
      };
      await instance.onEvents({
        events: [
          {
            type: 'question.asked',
            properties: { id: 'question-lock', sessionID: kiloId, questions: [] },
          },
        ],
      });
      await publicationStarted.promise;
      const answer = instance.answer({
        sessionId,
        reply: { action: 'answer', questionId: 'question-lock', answers: [['continue']] },
      });
      try {
        await answerStarted.promise;
        const before = alarmWrites;
        publication.resolve();
        await waitFor(() => {
          expect(
            state.storage.kv.get<{ dueAt: number | null }>('session_list_status')?.dueAt
          ).toBeNull();
        });
        expect(alarmWrites).toBe(before);
      } finally {
        publication.resolve();
        answering.resolve();
        await answer;
      }
      await instance.onEvents({
        events: [
          { type: 'session.status', properties: { sessionID: kiloId, status: { type: 'busy' } } },
        ],
      });
      expect(alarmWrites).toBeGreaterThan(0);
    });
  });

  it('retains a failed status publication for alarm delivery without failing admission', async () => {
    const { stub, sessionMetadata, sandboxSelection } = await setupGeneratedTitleSession();
    await runInDurableObject(stub, instance => {
      Object.assign(instance.env.SESSION_INGEST, {
        publishCloudAgentSessionStatus: async () => {
          throw new Error('metadata unavailable');
        },
      });
    });
    await expect(
      stub.createSessionWithInitialAdmission({
        metadata: sessionMetadata,
        sandboxSelection,
        message: promptPayload(messageId()),
      })
    ).resolves.toMatchObject({ success: true });
    await waitFor(async () => {
      const pending = await runInDurableObject(stub, (_instance, state) =>
        state.storage.get<{ dueAt: number }>('session_list_status')
      );
      expect(pending?.dueAt).toBeGreaterThan(Date.now());
    });
    await evictAllDurableObjects();
    await installGeneratedTitleFakes(stub);
    await runInDurableObject(stub, async (instance, state) => {
      const pending = await state.storage.get<{
        update: PublishCloudAgentSessionStatusParams;
        dueAt: number;
      }>('session_list_status');
      if (pending === undefined) throw new Error('Expected a durable status obligation');
      await state.storage.put('session_list_status', { ...pending, dueAt: Date.now() - 1 });
      await instance.alarm();
    });
    await waitFor(async () => {
      const updates = await runInDurableObject(stub, (_instance, state) =>
        state.storage.get<PublishCloudAgentSessionStatusParams[]>(LIST_STATUS_PUBLISHES_KEY)
      );
      expect(updates?.at(-1)?.status).toBe('busy');
    });
  });

  it.each(
    ([undefined, 'unrestricted', 'allowlist'] as const).flatMap(egressMode =>
      [undefined, false, true].map(egressAudit => ({ egressMode, egressAudit }))
    )
  )(
    'retains audit policy %j after eviction and rejects changed or contradictory registration replays',
    async ({ egressMode, egressAudit }) => {
      const sessionId = newSessionId();
      const sandboxId = await generateSandboxId(sessionId);
      let stub = sessions.getByName(sessionId);
      const registered = metadata({
        sessionId,
        kiloSessionId: kiloSessionId(),
        sandboxId,
        sandboxProvider: 'cloudflare-containers',
        egressMode,
        egressAudit,
      });
      const input = {
        metadata: registered,
        sandboxSelection: {
          provider: 'cloudflare-containers' as const,
          egressMode,
          egressAudit,
        },
      };
      await expect(stub.registerSessionFromMetadata(input)).resolves.toEqual({ success: true });
      await evictAllDurableObjects();
      stub = sessions.getByName(sessionId);
      expect((await stub.getMetadata())?.workspace?.egressAudit).toBe(egressAudit);
      expect((await readRegistration(stub))?.sandboxSelection?.egressAudit).toBe(egressAudit);
      await expect(stub.registerSessionFromMetadata(input)).resolves.toEqual({ success: true });
      for (const changed of [undefined, false, true]) {
        const changedMetadata = {
          ...registered,
          workspace: { ...registered.workspace, egressAudit: changed },
        };
        const changedSelection = { ...input.sandboxSelection, egressAudit: changed };
        for (const replay of [
          { metadata: changedMetadata, sandboxSelection: changedSelection },
          { metadata: registered, sandboxSelection: changedSelection },
          { metadata: changedMetadata, sandboxSelection: input.sandboxSelection },
        ]) {
          const expected =
            (changed ?? false) === (egressAudit ?? false) &&
            replay.sandboxSelection.egressAudit === egressAudit
              ? { success: true }
              : {
                  success: false,
                  code: 'BAD_REQUEST',
                  failureBoundary: 'registration',
                  rejectionReason: 'intent_mismatch',
                };
          await expect(stub.registerSessionFromMetadata(replay)).resolves.toMatchObject(expected);
        }
      }
      expect((await stub.getMetadata())?.workspace?.egressAudit).toBe(egressAudit);
      expect((await readRegistration(stub))?.sandboxSelection?.egressAudit).toBe(egressAudit);
    }
  );

  it('rejects a registration replay that differs only in the GitHub expected head commit', async () => {
    const sessionId = newSessionId();
    const kiloId = kiloSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
    const repository = {
      type: 'github',
      repo: 'acme/widgets',
      upstreamBranch: 'refs/pull/42/head',
      expectedHeadSha,
    };
    const registered = metadata({
      sessionId,
      kiloSessionId: kiloId,
      sandboxId,
      sandboxProvider: 'cloudflare-containers',
      repository,
    });
    const input = {
      metadata: registered,
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };
    let stub = sessions.getByName(sessionId);
    await expect(stub.registerSessionFromMetadata(input)).resolves.toEqual({ success: true });
    await evictAllDurableObjects();
    stub = sessions.getByName(sessionId);
    await expect(stub.registerSessionFromMetadata(input)).resolves.toEqual({ success: true });
    const changed = metadata({
      sessionId,
      kiloSessionId: kiloId,
      sandboxId,
      sandboxProvider: 'cloudflare-containers',
      repository: { ...repository, expectedHeadSha: 'b'.repeat(40) },
    });
    await expect(
      stub.registerSessionFromMetadata({ ...input, metadata: changed })
    ).resolves.toMatchObject({
      success: false,
      rejectionReason: 'intent_mismatch',
    });

    const plainSessionId = newSessionId();
    const plainKiloId = kiloSessionId();
    const plainSandboxId = await generateSandboxId(plainSessionId);
    const plainMetadata = metadata({
      sessionId: plainSessionId,
      kiloSessionId: plainKiloId,
      sandboxId: plainSandboxId,
      sandboxProvider: 'cloudflare-containers',
      repository: { type: 'github', repo: 'acme/widgets', upstreamBranch: 'refs/pull/42/head' },
    });
    const plainInput = {
      metadata: plainMetadata,
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };
    await expect(
      sessions.getByName(plainSessionId).registerSessionFromMetadata(plainInput)
    ).resolves.toEqual({ success: true });
  });

  it('does not republish a prepared bot session when a delayed registration follows deletion', async () => {
    const sessionId = newSessionId();
    const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    const registered = metadata({
      sessionId,
      kiloSessionId: kiloSessionId(),
      sandboxId: await generateSandboxId(sessionId),
      kiloToken: 'fixture-runtime-token',
    });
    const initialMessageId = messageId();
    const input = {
      metadata: {
        ...registered,
        auth: { ...registered.auth, botRuntime: true as const },
        initialMessage: {
          id: initialMessageId,
          turn: { type: 'prompt' as const, prompt: 'Original' },
        },
      },
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };
    const ownership = {
      sessionId: registered.auth.kiloSessionId,
      cloudAgentSessionId: sessionId,
      kiloUserId: USER_ID,
      organizationId: ORG_ID,
      createdOnPlatform: 'slack',
    };
    await runInDurableObject(stub, async (instance, state) => {
      const { SESSION_INGEST } = instance.env;
      const rows = new Set<string>();
      const publish = vi.fn(async () => {
        rows.add(ownership.sessionId);
        return {
          status: 'ready' as const,
          clone: { sessionId: ownership.sessionId, copiedItemCount: 0 },
        };
      });
      Object.assign(instance.env, {
        SESSION_INGEST: { createSessionForCloudAgent: publish },
      });
      instance.sandboxPeerFor = () => null;
      try {
        const now = Math.floor(Date.now() / 1000);
        const reservation = {
          binding: {
            grantId: crypto.randomUUID(),
            subject: USER_ID,
            target: `installation:${crypto.randomUUID()}` as const,
            organizationId: ORG_ID,
            purpose: 'slack-bot' as const,
          },
          sessionId: BOT_SESSION_ID.parse(sessionId),
          deadline: now + 86_400,
          kiloSessionId: registered.auth.kiloSessionId,
          initialMessageId,
          intentFingerprint: 'a'.repeat(64),
        };
        await state.storage.put('bot_runtime_reservation', reservation);
        await state.storage.put('bot_runtime_lease', {
          delegationId: crypto.randomUUID(),
          token: registered.auth.kilocodeToken,
          expiresAt: now + 300,
          state: 'active',
        });

        const unavailableMcp = {
          ...input,
          metadata: {
            ...input.metadata,
            profile: {
              mcpServers: {
                local: {
                  type: 'local' as const,
                  command: ['true'],
                  environment: {
                    KEY: {
                      algorithm: 'rsa-aes-256-gcm' as const,
                      version: 1 as const,
                      encryptedData: 'fixture-data',
                      encryptedDEK: 'fixture-dek',
                    },
                  },
                },
              },
            },
          },
        };
        await expect(
          instance.registerSessionFromMetadata(unavailableMcp, ownership)
        ).resolves.toMatchObject({
          success: false,
          error: expect.stringMatching(/decrypt/i),
        });
        expect(rows.size).toBe(0);

        const pause = Promise.withResolvers<void>();
        const late = pause.promise.then(() =>
          instance.registerSessionFromMetadata(input, ownership)
        );
        const first = instance.registerSessionFromMetadata(input, ownership);
        const concurrent = instance.registerSessionFromMetadata(input, ownership);
        await expect(first).resolves.toEqual({ success: true });
        await expect(concurrent).resolves.toEqual({ success: true });
        expect(rows.has(ownership.sessionId)).toBe(true);
        expect(publish).toHaveBeenCalledTimes(1);
        const changed = {
          ...input,
          metadata: {
            ...input.metadata,
            initialMessage: { ...input.metadata.initialMessage, id: messageId() },
          },
        };
        await expect(
          instance.registerSessionFromMetadata(changed, ownership)
        ).resolves.toMatchObject({
          success: false,
          rejectionReason: 'intent_mismatch',
        });
        expect((await instance.getMetadata())?.initialMessage).toEqual(
          input.metadata.initialMessage
        );

        await state.storage.put('bot_runtime_stop', 'revoked');
        await instance.deleteSession();
        rows.delete(ownership.sessionId);
        pause.resolve();
        await expect(late).resolves.toMatchObject({ success: false });
        await expect(instance.reserveBotRuntime(reservation, 'fixture-launch')).resolves.toEqual({
          kind: 'denied',
        });
        expect(await instance.getMetadata()).toBeNull();
        expect(rows.size).toBe(0);
        expect(publish).toHaveBeenCalledTimes(1);
        expect(await state.storage.get('bot_launch_consumed')).toBe(true);
        expect(await state.storage.get('bot_runtime_reservation')).toBeUndefined();
        expect(await state.storage.get('bot_runtime_lease')).toBeUndefined();
        expect(await state.storage.get('bot_runtime_stop')).toBeUndefined();
      } finally {
        Object.assign(instance.env, { SESSION_INGEST });
      }
    });
  });

  it('revokes a stored bot reservation before acknowledging an absent personal delete', async () => {
    const sessionId = newSessionId();
    const kiloId = kiloSessionId();
    const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    const identity = { ownerId: USER_ID, cloudAgentSessionId: sessionId, kiloSessionId: kiloId };
    const now = Math.floor(Date.now() / 1000);
    const revoke = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      expect(input instanceof URL ? input.href : input).toBe(
        `${UTS_ENDPOINTS.development.issuer}/internal/delegations/revoke`
      );
      expect(init?.body).toBe(
        JSON.stringify({ delegation_id: sessionId.slice('workspace_'.length) })
      );
      return new Response(null, { status: revoke.mock.calls.length === 1 ? 503 : 204 });
    });
    await runInDurableObject(stub, async (instance, state) => {
      const { STS, ENVIRONMENT } = instance.env;
      instance.env.ENVIRONMENT = 'development';
      instance.env.STS = {
        async mintTokens() {
          return {
            status: 'ok',
            tokens: [
              {
                status: 'issued',
                audience: 'uts',
                scope: 'uts:delegation-renew',
                token: 'fixture-sts',
                jti: 'fixture-sts-id',
                expiresAt: now + 600,
              },
            ],
          };
        },
      };
      instance.sandboxPeerFor = () => null;
      await state.storage.put('bot_runtime_reservation', {
        binding: {
          grantId: crypto.randomUUID(),
          subject: USER_ID,
          target: `installation:${crypto.randomUUID()}`,
          organizationId: null,
          purpose: 'slack-bot',
        },
        sessionId: BOT_SESSION_ID.parse(sessionId),
        deadline: now + 86_400,
        kiloSessionId: kiloId,
        initialMessageId: messageId(),
        intentFingerprint: 'a'.repeat(64),
      });
      try {
        // The reservation alone must not widen the owner or tenant the identity names.
        await expect(
          instance.preparePersonalSessionDeletion({ ...identity, ownerId: 'another-owner' })
        ).resolves.toMatchObject({ kind: 'absent' });
        const target = await instance.preparePersonalSessionDeletion(identity);
        if (target?.kind !== 'live') throw new Error('Reservation-only runtime was not live');
        await expect(instance.deletePersonalSessionIfCurrent(target.receipt)).resolves.toBe(
          'revocation-pending'
        );
        expect(await state.storage.get('bot_runtime_stop')).toBe('pending');
        expect(await state.storage.get('bot_runtime_reservation')).toBeDefined();
        await expect(instance.deletePersonalSessionIfCurrent(target.receipt)).resolves.toBe(true);
        expect(await state.storage.get('bot_runtime_reservation')).toBeUndefined();
        expect(await state.storage.get('bot_launch_consumed')).toBe(true);
      } finally {
        Object.assign(instance.env, { STS, ENVIRONMENT });
      }
    });
    await evictAllDurableObjects();
    await expect(stub.preparePersonalSessionDeletion(identity)).resolves.toMatchObject({
      kind: 'deleted',
    });
    expect(revoke).toHaveBeenCalledTimes(2);
  });
});
