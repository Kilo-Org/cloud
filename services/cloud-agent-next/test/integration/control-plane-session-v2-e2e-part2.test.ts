import { reset, runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  allocation as allocationTable,
  routes as routesTable,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import { CONTROL_PLANE_PROTOCOL_VERSION } from '../../src/shared/control-plane-protocol.js';
import { CONTROL_PLANE_TIMERS } from '../../src/shared/control-plane-timers.js';
import { sessionDoName } from '../../src/session-identity.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { NativeStartupProbeTimeoutError } from '../../src/sandbox-control/cloudflare-containers-provider.js';
import { ProviderCreationError } from '../../src/sandbox-control/provider.js';
import type { ProviderAdapter } from '../../src/sandbox-control/provider.js';
import type { CloudAgentQueueReport } from '@kilocode/worker-utils/cloud-agent-queue-report';
import type { CallbackJob } from '../../src/callbacks/types.js';
import { createFakeCredentialBroker, installFakeSandboxEnv } from './helpers/fake-credentials.js';
import { installFakeRuntimeProxyPeer } from './helpers/fake-session-peer.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { seedRegistration } from './helpers/seed-registration.js';
import { installFakeProvider, setTimers } from './helpers/sandbox-seams.js';
import { waitFor } from './wait-for.js';
import {
  connectStream,
  createFakeProvider,
  failableTokenService,
  isolatedSandboxId,
  kiloSessionId,
  messageStatus,
  NATIVE_KILO_TOKEN,
  newSessionId,
  promptPayload,
  readAlarm,
  readGrantAlias,
  readMessageReason,
  registeredKiloSessions,
  registration,
  runSessionAlarm,
  sandboxes,
  SESSION_OWNER_ID,
  sessions,
  setGrantExpiry,
  unique,
  waitForStreamEvent,
} from './control-plane-session-v2.test-helpers.js';

const { getPgDb } = vi.hoisted(() => ({ getPgDb: vi.fn() }));
vi.mock('../../src/db/pg.js', () => ({ getPgDb }));

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe('SandboxSessionV2 end-to-end with the V2 Sandbox DO and fake wrapper (part 2)', () => {
  it.each([
    [
      'insufficient_credits',
      'billing_blocked',
      'payment_required',
      'Sandbox billing requires additional credits',
    ],
    [
      'invalid_configuration',
      'invalid_configuration',
      'sandbox_connect_failed',
      'Sandbox configuration is invalid or unsupported',
    ],
  ] as const)(
    'settles known permanent %s promptly and recovers the next message',
    async (cause, reason, code, error) => {
      const sessionId = newSessionId();
      const sandboxId = isolatedSandboxId();
      const provider = createFakeProvider();
      provider.failure = new ProviderCreationError(cause);
      const sandboxStub = sandboxes.getByName(sandboxId);
      await runInDurableObject(sandboxStub, async instance => {
        await instance.getAllocationState();
        installFakeSandboxEnv(instance, createFakeCredentialBroker());
        installFakeRuntimeProxyPeer(instance, async (ownerId, sessionId) => {
          const stored = await sessions.getByName(sessionDoName(ownerId, sessionId)).getMetadata();
          const kiloId = stored?.auth.kiloSessionId ?? registeredKiloSessions.get(sessionId);
          return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
        });
        installFakeProvider(instance, provider.adapter);
      });
      const sessionName = sessionDoName(SESSION_OWNER_ID, sessionId);
      const sessionStub = sessions.getByName(sessionName);
      await sessionStub.registerSessionFromMetadata({
        metadata: parseSessionMetadata({
          metadataSchemaVersion: 2,
          identity: { sessionId, userId: SESSION_OWNER_ID, orgId: 'org_123' },
          auth: { kiloSessionId: kiloSessionId(), kilocodeToken: NATIVE_KILO_TOKEN },
          agent: { mode: 'code', model: 'test/model' },
          repository: { type: 'github', repo: 'acme/widgets', upstreamBranch: 'main' },
          workspace: { sandboxId, sandboxProvider: 'cloudflare-containers' },
          callback: { target: { url: 'https://callback.test/hook' } },
          lifecycle: { version: 1, timestamp: 1 },
        }),
        sandboxSelection: { provider: 'cloudflare-containers' },
      });
      const reports: CloudAgentQueueReport[] = [];
      const callbacks: CallbackJob[] = [];
      await runInDurableObject(sessionStub, instance => {
        instance.env.CLOUD_AGENT_REPORT_QUEUE = {
          send: async (report: CloudAgentQueueReport) => {
            reports.push(report);
          },
        } as never;
        instance.env.CALLBACK_QUEUE = {
          send: async (job: CallbackJob) => {
            callbacks.push(job);
          },
        } as never;
      });
      const stream = await connectStream(sessionName);
      const sentAt = Date.now();
      await sessionStub.send(promptPayload('m1'));
      await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('failed'), {
        timeout: 1_000,
      });
      expect(Date.now() - sentAt).toBeLessThan(2_000);
      expect(await readMessageReason(sessionStub, 'm1')).toBe(reason);
      const failedRoute = (await sandboxStub.status({ sessionId })).view;
      expect(failedRoute).toMatchObject({ state: 'failed', reason });
      const failed = await waitForStreamEvent(stream, 'cloud.message.failed');
      expect(failed.data).toMatchObject({
        messageId: 'm1',
        status: 'failed',
        reason,
        error,
        accepted: false,
      });
      await runSessionAlarm(sessionStub);
      expect(reports).toHaveLength(1);
      expect(reports[0]?.run).toMatchObject({
        status: 'failed',
        failureStage: 'pre_dispatch',
        failureCode: code,
      });
      expect(callbacks).toHaveLength(1);
      expect(callbacks[0]?.payload.status).toBe('failed');
      expect(callbacks[0]?.payload.errorMessage).toBe(
        cause === 'insufficient_credits'
          ? 'Sandbox billing requires additional credits'
          : 'Sandbox configuration is invalid or unsupported'
      );
      // A settlement without facts still carries the structured failure.
      expect(callbacks[0]?.payload.failureStage).toBe('pre_dispatch');
      expect(callbacks[0]?.payload.failure).toMatchObject({
        stage: 'pre_dispatch',
        code,
      });
      expect(provider.createCalls).toBe(1);
      await waitFor(async () =>
        expect((await sandboxStub.getAllocationState()).kind).toBe('stopped')
      );

      provider.failure = undefined;
      await sessionStub.send(promptPayload('m2'));
      await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
      const launch = provider.launchEnvs[0];
      const wrapper = await FakeWrapper.connect({
        sandboxId,
        credential: launch.SANDBOX_CONTROL_CREDENTIAL,
      });
      expect(
        await wrapper.hello({
          wrapperId: 'wr_recovered',
          allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
        })
      ).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
      expect(await wrapper.next()).toMatchObject({ type: 'session.prepare', spec: { sessionId } });
      const recoveredRoute = (await sandboxStub.status({ sessionId })).view;
      if (failedRoute.state !== 'failed' || recoveredRoute.state !== 'preparing')
        throw new Error('Expected failed and recovered attempts');
      expect(recoveredRoute.attemptId).not.toBe(failedRoute.attemptId);
      wrapper.send({ type: 'session.ready', sessionId });
      expect(await wrapper.next()).toMatchObject({
        type: 'session.prompt',
        payload: { messageId: 'm2' },
      });
      wrapper.send({
        type: 'session.outcome',
        sessionId,
        status: 'completed',
        lastMessageId: 'm2',
      });
      await waitFor(async () => expect(await messageStatus(sessionStub, 'm2')).toBe('completed'));
      await runSessionAlarm(sessionStub);
      expect(await messageStatus(sessionStub, 'm1')).toBe('failed');
      expect(reports).toHaveLength(2);
      expect(callbacks).toHaveLength(2);
      expect(callbacks[1]?.payload.status).toBe('completed');
      stream.close();
      wrapper.close();
    }
  );

  it.each([
    new ProviderCreationError('stopping'),
    new ProviderCreationError('meter_unavailable'),
    new Error('insufficient credits invalid configuration'),
    new NativeStartupProbeTimeoutError(),
  ])('retains queued work and its attempt across transient %s', async failure => {
    using logs = vi.spyOn(console, 'log');
    const sessionId = newSessionId();
    const sandboxId = unique('sbx__transient');
    const provider = createFakeProvider();
    if (failure instanceof NativeStartupProbeTimeoutError) provider.launchFailure = failure;
    else provider.failure = failure;
    const sandboxStub = sandboxes.getByName(sandboxId);
    await runInDurableObject(sandboxStub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, createFakeCredentialBroker());
      installFakeRuntimeProxyPeer(instance, async (ownerId, sessionId) => {
        const stored = await sessions.getByName(sessionDoName(ownerId, sessionId)).getMetadata();
        const kiloId = stored?.auth.kiloSessionId ?? registeredKiloSessions.get(sessionId);
        return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
      });
      installFakeProvider(instance, provider.adapter);
    });
    const sessionStub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    await seedRegistration(sessionStub, registration(sandboxId, sessionId));
    const sentAt = Date.now();
    await sessionStub.send(promptPayload('m1'));
    const retryBy = Date.now() + CONTROL_PLANE_TIMERS.sandbox.providerCreateRetryMs;
    await waitFor(async () => {
      const allocation = await sandboxStub.getAllocationState();
      expect(allocation.kind).toBe('creating');
      expect(allocation.createDeadlineAt).toBeGreaterThanOrEqual(sentAt + 10_000);
      expect(allocation.createDeadlineAt).toBeLessThanOrEqual(retryBy);
    });
    const before = await runInDurableObject(sandboxStub, (_instance, state) =>
      drizzle(state.storage).select().from(routesTable).get()
    );
    expect(await messageStatus(sessionStub, 'm1')).toBe('queued');
    expect(provider.createCalls).toBe(1);
    provider.failure = undefined;
    provider.launchFailure = undefined;
    await runInDurableObject(sandboxStub, async (instance, state) => {
      drizzle(state.storage)
        .update(allocationTable)
        .set({ create_deadline_at: Date.now() - 1 })
        .where(eq(allocationTable.id, 'current'))
        .run();
      await instance.alarm();
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const after = await runInDurableObject(sandboxStub, (_instance, state) =>
      drizzle(state.storage).select().from(routesTable).get()
    );
    expect(after?.attempt_id).toBe(before?.attempt_id);
    expect(after?.attempt_deadline_at).toBe(before?.attempt_deadline_at);
    const launch = provider.launchEnvs[0];
    const wrapper = await FakeWrapper.connect({
      sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    await wrapper.hello({
      wrapperId: 'wr_transient',
      allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
    });
    expect(await wrapper.next()).toMatchObject({ type: 'session.prepare' });
    wrapper.send({ type: 'session.ready', sessionId });
    expect(await wrapper.next()).toMatchObject({
      type: 'session.prompt',
      payload: { messageId: 'm1' },
    });
    wrapper.send({ type: 'session.outcome', sessionId, status: 'completed', lastMessageId: 'm1' });
    await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('completed'));
    expect(provider.createCalls).toBe(2);
    if (failure instanceof NativeStartupProbeTimeoutError) {
      expect(provider.stopCalls).toContain(provider.refs[0]);
      expect(logs).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'warn',
          diagnosticEvent: 'create_failed',
          stage: 'launch',
          errorName: 'NativeStartupProbeTimeoutError',
        })
      );
      expect(logs).not.toHaveBeenCalledWith(
        expect.objectContaining({ diagnosticEvent: 'native_startup_exhausted' })
      );
    }
    wrapper.close();
  });

  it.each(['create', 'native launch', 'caller launch deadline'] as const)(
    'fails the queued message when the create attempt budget is spent (%s)',
    checkCreateExhaustion,
    20_000
  );

  async function checkCreateExhaustion(
    stage: 'create' | 'native launch' | 'caller launch deadline'
  ): Promise<void> {
    using logs = vi.spyOn(console, 'log');
    const sessionId = newSessionId();
    const sandboxId = isolatedSandboxId();
    const provider = createFakeProvider();
    if (stage === 'create') provider.failure = new Error('provider unavailable');
    if (stage === 'native launch') provider.launchFailure = new NativeStartupProbeTimeoutError();
    const pendingLaunch = vi.fn<ProviderAdapter['launch']>(() => new Promise(() => {}));
    if (stage === 'caller launch deadline') provider.adapter.launch = pendingLaunch;
    const sandboxStub = sandboxes.getByName(sandboxId);
    await runInDurableObject(sandboxStub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, createFakeCredentialBroker());
      installFakeRuntimeProxyPeer(instance, async (ownerId, sessionId) => {
        const stored = await sessions.getByName(sessionDoName(ownerId, sessionId)).getMetadata();
        const kiloId = stored?.auth.kiloSessionId ?? registeredKiloSessions.get(sessionId);
        return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
      });
      installFakeProvider(instance, provider.adapter);
      if (stage === 'caller launch deadline') setTimers(instance, { providerCreateMs: 2_000 });
    });
    const sessionName = sessionDoName(SESSION_OWNER_ID, sessionId);
    const sessionStub = sessions.getByName(sessionName);
    await seedRegistration(sessionStub, registration(sandboxId, sessionId));
    const reports: CloudAgentQueueReport[] = [];
    const callbacks: CallbackJob[] = [];
    await runInDurableObject(sessionStub, instance => {
      instance.env.CLOUD_AGENT_REPORT_QUEUE = {
        send: async (report: CloudAgentQueueReport) => {
          reports.push(report);
        },
      } as never;
      instance.env.CALLBACK_QUEUE = {
        send: async (job: CallbackJob) => {
          callbacks.push(job);
        },
      } as never;
    });
    const stream = await connectStream(sessionName);
    const startedAt = Date.now();
    await sessionStub.send(promptPayload('m1'));

    // The retry runs and fails: two attempts, and the budget is spent long
    // before the attempt deadline could expire.
    await waitFor(async () => {
      const allocation = await sandboxStub.getAllocationState();
      expect(provider.createCalls).toBe(1);
      expect(allocation.kind).toBe('creating');
      if (stage === 'caller launch deadline') {
        expect(provider.stopCalls).toEqual([provider.refs[0]]);
        expect(allocation.providerRef).toBeNull();
      }
      // The pause the first failure persisted, not the first create deadline.
      expect(allocation.createDeadlineAt).toBeLessThanOrEqual(
        Date.now() + CONTROL_PLANE_TIMERS.sandbox.providerCreateRetryMs
      );
    });
    await waitFor(async () => {
      await runInDurableObject(sandboxStub, async (instance, state) => {
        drizzle(state.storage)
          .update(allocationTable)
          .set({ create_deadline_at: Date.now() - 1 })
          .where(eq(allocationTable.id, 'current'))
          .run();
        await instance.alarm();
      });
      expect(provider.createCalls).toBe(2);
    });
    await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('failed'));
    expect(Date.now() - startedAt).toBeLessThan(
      CONTROL_PLANE_TIMERS.sandbox.providerCreateRetryMs * 3
    );
    expect(await readMessageReason(sessionStub, 'm1')).toBe('sandbox_create_failed');
    expect((await sandboxStub.status({ sessionId })).view).toMatchObject({
      state: 'failed',
      reason: 'sandbox_create_failed',
    });
    const failed = await waitForStreamEvent(stream, 'cloud.message.failed');
    expect(failed.data).toMatchObject({
      messageId: 'm1',
      status: 'failed',
      reason: 'sandbox_create_failed',
      error: 'The sandbox could not be created',
      accepted: false,
    });
    await runSessionAlarm(sessionStub);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.run).toMatchObject({
      status: 'failed',
      failureStage: 'pre_dispatch',
      failureCode: 'sandbox_connect_failed',
    });
    expect(reports[0]?.run.diagnostic).toMatchObject({
      errorMessageRedacted: 'Sandbox connection failed',
    });
    await waitFor(async () =>
      expect((await sandboxStub.getAllocationState()).kind).toBe('stopped')
    );
    expect(provider.createCalls).toBe(2);
    if (stage === 'caller launch deadline') {
      expect(pendingLaunch).toHaveBeenCalledTimes(2);
      expect(provider.stopCalls).toEqual(provider.refs);
      const attemptWarnings = logs.mock.calls.flatMap(([line]) =>
        line?.diagnosticEvent === 'create_failed' ? [line] : []
      );
      expect(attemptWarnings).toMatchObject([
        { level: 'warn', launchFailure: 'launch_deadline' },
        { level: 'warn', launchFailure: 'launch_deadline' },
      ]);
    }
    const exhaustionLogs = logs.mock.calls.flatMap(([line]) =>
      line?.diagnosticEvent === 'native_startup_exhausted' ? [line] : []
    );
    if (stage === 'create') {
      expect(exhaustionLogs).toEqual([]);
    } else {
      const reason = stage === 'native launch' ? 'native_startup_probe_timeout' : 'launch_deadline';
      expect(exhaustionLogs).toMatchObject([{ level: 'error', reason, attempt: 2 }]);
    }
    stream.close();
    // A fresh client opens into the same error status rather than a retrying
    // preparation: the failure survives the session's own reconnect.
    const reopened = await connectStream(sessionName);
    const connected = await waitForStreamEvent(reopened, 'connected');
    expect(connected.data).toMatchObject({
      cloudStatus: { type: 'error', message: 'sandbox_create_failed' },
    });
    reopened.close();
  }

  it('completes a cold message and streams queued, sent, and completed', async () => {
    const sessionId = newSessionId();
    const sandboxId = unique('sbx__session_v2');
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const sandboxStub = sandboxes.getByName(sandboxId);
    await runInDurableObject(sandboxStub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, broker);
      installFakeRuntimeProxyPeer(instance, async (ownerId, sessionId) => {
        const stored = await sessions.getByName(sessionDoName(ownerId, sessionId)).getMetadata();
        const kiloId = stored?.auth.kiloSessionId ?? registeredKiloSessions.get(sessionId);
        return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
      });
      installFakeProvider(instance, provider.adapter);
    });

    // The Worker and the Sandbox DO both address the Session DO by
    // `ownerId:sessionId` (spec §3); stream routing here uses the same name.
    const sessionName = sessionDoName(SESSION_OWNER_ID, sessionId);
    const sessionStub = sessions.getByName(sessionName);
    await seedRegistration(sessionStub, registration(sandboxId, sessionId));

    const stream = await connectStream(sessionName);
    await sessionStub.send(promptPayload('m1'));
    await waitForStreamEvent(stream, 'cloud.message.queued');

    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const launchEnv = provider.launchEnvs[0];
    if (!launchEnv) throw new Error('provider.launch was not called');
    const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
    const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
    if (!credential || !allocationId) throw new Error('launch environment is missing identity');

    const wrapper = await FakeWrapper.connect({ sandboxId, credential });
    const helloReply = await wrapper.hello({ wrapperId: 'wr_1', allocationId });
    expect(helloReply).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });

    const prepareFrame = await wrapper.next();
    expect(prepareFrame?.type).toBe('session.prepare');
    wrapper.send({ type: 'session.ready', sessionId });

    await waitForStreamEvent(stream, 'cloud.message.sent');
    const promptFrame = await wrapper.next();
    expect(promptFrame).toMatchObject({ type: 'session.prompt', sessionId });
    await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('running'));
    // Addressed as `ownerId:sessionId`, the public session id is still bare.
    await expect(sessionStub.getSession()).resolves.toMatchObject({
      type: 'found',
      sessionId,
    });

    wrapper.send({ type: 'session.outcome', sessionId, status: 'completed', lastMessageId: 'm1' });
    await waitForStreamEvent(stream, 'cloud.message.completed');
    await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('completed'));

    // Replay after reconnect: the persisted terminal event arrives again.
    stream.close();
    const reconnected = await connectStream(sessionName);
    const replayed = await waitForStreamEvent(reconnected, 'cloud.message.completed');
    expect(replayed.data).toMatchObject({ messageId: 'm1', status: 'completed' });
    reconnected.close();
  });

  it.each([
    { status: 'completed', gateResult: 'fail', reason: undefined },
    { status: 'completed', gateResult: 'pass', reason: undefined },
    { status: 'completed', gateResult: undefined, reason: undefined },
    { status: 'failed', gateResult: undefined, reason: 'completion_unconfirmed' },
  ] as const)(
    'forwards a $status wrapper outcome through the Sandbox DO to the callback with gateResult $gateResult',
    async ({ status, gateResult, reason }) => {
      const sessionId = newSessionId();
      const sandboxId = isolatedSandboxId();
      const provider = createFakeProvider();
      const sandboxStub = sandboxes.getByName(sandboxId);
      await runInDurableObject(sandboxStub, async instance => {
        await instance.getAllocationState();
        installFakeSandboxEnv(instance, createFakeCredentialBroker());
        installFakeRuntimeProxyPeer(instance, async (ownerId, sessionId) => {
          const stored = await sessions.getByName(sessionDoName(ownerId, sessionId)).getMetadata();
          return stored?.auth.kiloSessionId
            ? { userId: ownerId, kiloSessionId: stored.auth.kiloSessionId }
            : null;
        });
        installFakeProvider(instance, provider.adapter);
      });
      const sessionStub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
      await sessionStub.registerSessionFromMetadata({
        metadata: parseSessionMetadata({
          metadataSchemaVersion: 2,
          identity: { sessionId, userId: SESSION_OWNER_ID, orgId: 'org_123' },
          auth: { kiloSessionId: kiloSessionId(), kilocodeToken: NATIVE_KILO_TOKEN },
          agent: { mode: 'code', model: 'test/model' },
          repository: { type: 'github', repo: 'acme/widgets', upstreamBranch: 'main' },
          workspace: { sandboxId, sandboxProvider: 'cloudflare-containers' },
          callback: { target: { url: 'https://callback.test/hook' } },
          lifecycle: { version: 1, timestamp: 1 },
        }),
        sandboxSelection: { provider: 'cloudflare-containers' },
      });
      const callbacks: CallbackJob[] = [];
      const reports: CloudAgentQueueReport[] = [];
      await runInDurableObject(sessionStub, instance => {
        instance.env.CLOUD_AGENT_REPORT_QUEUE = {
          send: async (report: CloudAgentQueueReport) => {
            reports.push(report);
          },
        } as never;
        instance.env.CALLBACK_QUEUE = {
          send: async (job: CallbackJob) => {
            callbacks.push(job);
          },
        } as never;
      });
      await sessionStub.send(promptPayload('m1'));
      await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
      const launch = provider.launchEnvs[0];
      const wrapper = await FakeWrapper.connect({
        sandboxId,
        credential: launch.SANDBOX_CONTROL_CREDENTIAL,
      });
      try {
        expect(
          await wrapper.hello({
            wrapperId: 'wr_gate_result',
            allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
          })
        ).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
        expect(await wrapper.next()).toMatchObject({
          type: 'session.prepare',
          spec: { sessionId },
        });
        wrapper.send({ type: 'session.ready', sessionId });
        expect(await wrapper.next()).toMatchObject({
          type: 'session.prompt',
          sessionId,
          payload: { messageId: 'm1' },
        });
        await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('running'));
        wrapper.send({
          type: 'session.outcome',
          sessionId,
          status,
          lastMessageId: 'm1',
          ...(reason === undefined ? {} : { reason }),
          ...(gateResult === undefined ? {} : { gateResult }),
        });
        await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe(status));
        await runSessionAlarm(sessionStub);
        expect(callbacks).toHaveLength(1);
        expect(callbacks[0]?.payload).toMatchObject({
          sessionId,
          cloudAgentSessionId: sessionId,
          messageId: 'm1',
          status,
        });
        expect(callbacks[0]?.payload.gateResult).toBe(gateResult);
        if (status === 'failed') {
          expect(await readMessageReason(sessionStub, 'm1')).toBe('completion_unconfirmed');
          expect(callbacks[0]?.payload).toMatchObject({
            errorMessage:
              'The assistant finished its reply, but session completion could not be confirmed. Send a new message to continue.',
            failureStage: 'post_dispatch_no_activity',
            failure: { stage: 'post_dispatch_no_activity', code: 'wrapper_no_output' },
          });
          expect(reports).toHaveLength(1);
          expect(reports[0]?.run).toMatchObject({
            status: 'failed',
            failureStage: 'post_dispatch_no_activity',
            failureCode: 'wrapper_no_output',
            failureResponsibility: 'platform',
            failureReason: 'wrapper_liveness',
          });
        }
      } finally {
        wrapper.close();
      }
    }
  );

  it('carries the roots of a V2 registration through the Session DO to the wrapper frame', async () => {
    const sessionId = newSessionId();
    const sandboxId = unique('sbx__session_v2');
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const sandboxStub = sandboxes.getByName(sandboxId);
    await runInDurableObject(sandboxStub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, broker);
      installFakeRuntimeProxyPeer(instance, async (ownerId, sessionId) => {
        const stored = await sessions.getByName(sessionDoName(ownerId, sessionId)).getMetadata();
        const kiloId = stored?.auth.kiloSessionId ?? registeredKiloSessions.get(sessionId);
        return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
      });
      installFakeProvider(instance, provider.adapter);
    });
    const roots = ['widgets', 'gadgets'].map(leaf => ({
      directory: `/workspace/${leaf}`,
      repoFullName: `acme/${leaf}`,
      git: { url: `https://github.com/acme/${leaf}.git`, platform: 'github' as const },
      branch: 'kilo/session',
      branchMode: 'working' as const,
    }));
    const base = registration(sandboxId, sessionId);
    const sessionStub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    await seedRegistration(sessionStub, {
      ...base,
      spec: { ...base.spec, directory: '/workspace', roots },
      environment: {
        environmentId: '33333333-3333-4333-8333-333333333333',
        owner: { type: 'user', id: SESSION_OWNER_ID },
        configurationRevision: 1,
        repositories: roots.map(root => ({
          identity: { platform: 'github', repoFullName: root.repoFullName },
          repoFullName: root.repoFullName,
          leaf: root.directory.slice('/workspace/'.length),
          branch: root.branch,
        })),
      },
    });
    await sessionStub.send(promptPayload('m1'));

    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const launchEnv = provider.launchEnvs[0];
    if (!launchEnv) throw new Error('provider.launch was not called');
    const wrapper = await FakeWrapper.connect({
      sandboxId,
      credential: launchEnv.SANDBOX_CONTROL_CREDENTIAL ?? '',
    });
    await wrapper.hello({
      wrapperId: 'wr_1',
      allocationId: launchEnv.CONTROL_PLANE_ALLOCATION_ID ?? '',
    });
    const prepareFrame = await wrapper.next();
    if (prepareFrame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(prepareFrame.spec.directory).toBe('/workspace');
    expect(prepareFrame.spec.roots).toEqual(roots);
    wrapper.close();
  });

  it('delivers on the old grant and retries the re-issue on the next send when deliver cannot re-issue credentials', async () => {
    const sessionId = newSessionId();
    const sandboxId = unique('sbx__session_v2');
    const provider = createFakeProvider();
    const tokens = failableTokenService();
    const { broker } = tokens;
    const sandboxStub = sandboxes.getByName(sandboxId);
    await runInDurableObject(sandboxStub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, broker);
      installFakeRuntimeProxyPeer(instance, async (ownerId, sessionId) => {
        const stored = await sessions.getByName(sessionDoName(ownerId, sessionId)).getMetadata();
        const kiloId = stored?.auth.kiloSessionId ?? registeredKiloSessions.get(sessionId);
        return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
      });
      installFakeProvider(instance, provider.adapter);
    });

    const sessionName = sessionDoName(SESSION_OWNER_ID, sessionId);
    const sessionStub = sessions.getByName(sessionName);
    await seedRegistration(sessionStub, registration(sandboxId, sessionId));

    await sessionStub.send(promptPayload('m1'));
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const launchEnv = provider.launchEnvs[0];
    if (!launchEnv) throw new Error('provider.launch was not called');
    const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
    const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
    if (!credential || !allocationId) throw new Error('launch environment is missing identity');

    const wrapper = await FakeWrapper.connect({ sandboxId, credential });
    await wrapper.hello({ wrapperId: 'wr_1', allocationId });
    expect((await wrapper.next())?.type).toBe('session.prepare');
    wrapper.send({ type: 'session.ready', sessionId });
    await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('running'));
    await wrapper.next();

    // Bring the grant inside the re-issue window, then fail the re-issue while a
    // second message is queued behind the ready route.
    await setGrantExpiry(
      sandboxStub,
      sessionId,
      Date.now() + CONTROL_PLANE_TIMERS.sandbox.credentialGrantReissueBelowMs / 2
    );
    const aliasBefore = await readGrantAlias(sandboxStub, sessionId);
    const framesBefore = wrapper.receivedFrames();
    tokens.failing = true;
    await sessionStub.send(promptPayload('m2'));

    // The still-due old grant carries m2: no credentials frame, the prompt is
    // delivered, and the route stays ready to retry the re-issue.
    await waitFor(async () => expect(await messageStatus(sessionStub, 'm2')).toBe('running'));
    expect(await wrapper.next()).toMatchObject({ type: 'session.prompt', sessionId });
    expect(wrapper.receivedFrames()).toBe(framesBefore + 1);
    expect(await sandboxStub.status({ sessionId })).toEqual({
      sessionId,
      view: { state: 'ready', attemptId: expect.any(String) },
      workspacePreparing: false,
      workspaceStopEpoch: 0,
      workspaceStopAt: 0,
    });
    expect(await readGrantAlias(sandboxStub, sessionId)).toBe(aliasBefore);

    // The next send retries the re-issue and sends the fresh frame first.
    tokens.failing = false;
    await sessionStub.send(promptPayload('m3'));
    await waitFor(async () => expect(await messageStatus(sessionStub, 'm3')).toBe('running'));
    expect((await wrapper.next())?.type).toBe('session.credentials');
    expect((await readGrantAlias(sandboxStub, sessionId)) === aliasBefore).toBe(true);
    expect(await wrapper.next()).toMatchObject({ type: 'session.prompt', sessionId });
  });

  it('fails a queued message promptly when deliver cannot re-issue credentials and the old grant expired', async () => {
    const sessionId = newSessionId();
    const sandboxId = unique('sbx__session_v2');
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const sandboxStub = sandboxes.getByName(sandboxId);
    // The organization membership read fails the re-issue while `membershipReadable` is false.
    let membershipReadable = true;
    await runInDurableObject(sandboxStub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, broker);
      installFakeRuntimeProxyPeer(instance, async (ownerId, sessionId) => {
        const stored = await sessions.getByName(sessionDoName(ownerId, sessionId)).getMetadata();
        const kiloId = stored?.auth.kiloSessionId ?? registeredKiloSessions.get(sessionId);
        return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
      });
      installFakeProvider(instance, provider.adapter);
      const member = instance.organizationMembershipFor;
      instance.organizationMembershipFor = async (userId, organizationId) => {
        if (!membershipReadable) throw new Error('membership unavailable');
        return member(userId, organizationId);
      };
      setTimers(instance, { organizationMembershipReadAttempts: 1 });
    });

    const sessionName = sessionDoName(SESSION_OWNER_ID, sessionId);
    const sessionStub = sessions.getByName(sessionName);
    await seedRegistration(sessionStub, registration(sandboxId, sessionId));

    await sessionStub.send(promptPayload('m1'));
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const launchEnv = provider.launchEnvs[0];
    if (!launchEnv) throw new Error('provider.launch was not called');
    const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
    const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
    if (!credential || !allocationId) throw new Error('launch environment is missing identity');

    const wrapper = await FakeWrapper.connect({ sandboxId, credential });
    await wrapper.hello({ wrapperId: 'wr_1', allocationId });
    expect((await wrapper.next())?.type).toBe('session.prepare');
    wrapper.send({ type: 'session.ready', sessionId });
    await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('running'));
    await wrapper.next();

    // The re-issue window is only entered while the grant is still due; push it
    // past expiry so the failed re-issue has no usable grant to fall back on.
    await setGrantExpiry(sandboxStub, sessionId, Date.now() - 1);
    membershipReadable = false;
    await sessionStub.send(promptPayload('m2'));

    // The failed re-issue fails the route and releases the queued message with
    // the real reason now, without running the queued backstop.
    expect(await messageStatus(sessionStub, 'm2')).toBe('failed');
    expect(await readMessageReason(sessionStub, 'm2')).toBe('workspace_setup_failed');
    expect(await readAlarm(sessionStub)).toBeNull();
  });

  it('fails a queued message promptly on any re-issue failure once the old grant expired', async () => {
    const sessionId = newSessionId();
    const sandboxId = unique('sbx__session_v2');
    const provider = createFakeProvider();
    const tokens = failableTokenService();
    const { broker } = tokens;
    const sandboxStub = sandboxes.getByName(sandboxId);
    await runInDurableObject(sandboxStub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, broker);
      installFakeRuntimeProxyPeer(instance, async (ownerId, sessionId) => {
        const stored = await sessions.getByName(sessionDoName(ownerId, sessionId)).getMetadata();
        const kiloId = stored?.auth.kiloSessionId ?? registeredKiloSessions.get(sessionId);
        return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
      });
      installFakeProvider(instance, provider.adapter);
    });

    const sessionName = sessionDoName(SESSION_OWNER_ID, sessionId);
    const sessionStub = sessions.getByName(sessionName);
    await seedRegistration(sessionStub, registration(sandboxId, sessionId));

    await sessionStub.send(promptPayload('m1'));
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const launchEnv = provider.launchEnvs[0];
    if (!launchEnv) throw new Error('provider.launch was not called');
    const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
    const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
    if (!credential || !allocationId) throw new Error('launch environment is missing identity');

    const wrapper = await FakeWrapper.connect({ sandboxId, credential });
    await wrapper.hello({ wrapperId: 'wr_1', allocationId });
    expect((await wrapper.next())?.type).toBe('session.prepare');
    wrapper.send({ type: 'session.ready', sessionId });
    await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('running'));
    await wrapper.next();

    // A plain issuance failure is not a provider policy failure, but with an
    // expired old grant it is just as unrecoverable: the route must fail now
    // instead of leaving the queued message for the queued backstop.
    await setGrantExpiry(sandboxStub, sessionId, Date.now() - 1);
    tokens.failing = true;
    await sessionStub.send(promptPayload('m2'));

    expect(await messageStatus(sessionStub, 'm2')).toBe('failed');
    expect(await readMessageReason(sessionStub, 'm2')).toBe('workspace_setup_failed');
    expect(await readAlarm(sessionStub)).toBeNull();
  });
});
