import { evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import migrations from '../../src/control-plane/sandbox/drizzle/migrations.js';
import {
  allocation as allocationTable,
  routes as routesTable,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import { readScopeGrant } from '../../src/control-plane/sandbox/scope-grants.js';
import { events } from '../../src/control-plane/session/sqlite-schema.js';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  type ControlPlaneRouteUpdate,
  type ControlPlaneWrapperFrame,
} from '../../src/shared/control-plane-protocol.js';
import {
  CONTROL_PLANE_TIMERS,
  resolveControlPlaneTimers,
} from '../../src/shared/control-plane-timers.js';
import {
  readLatestPreparationAttemptForMessage,
  readPreparationAttempt,
  readPreparationSteps,
} from '../../src/session/preparation-history.js';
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
import { setEnv, watchBackground } from './helpers/sandbox-control.js';
import { installFakeProvider, setTimers } from './helpers/sandbox-seams.js';
import { waitFor } from './wait-for.js';
import {
  connectStream,
  createFakeProvider,
  drainStream,
  failableTokenService,
  isolatedSandboxId,
  kiloSessionId,
  messageStatus,
  NATIVE_KILO_TOKEN,
  newSessionId,
  preparingRows,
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

describe('SandboxSessionV2 end-to-end with the V2 Sandbox DO and fake wrapper', () => {
  it.each(['events', 'heartbeat', 'unavailable'] as const)(
    'applies live allocation policy to %s',
    async frame => {
      const sessionId = newSessionId();
      const sandboxId = unique('sbx__live_policy');
      const provider = createFakeProvider();
      let blocked = false;
      let leaseCalls = 0;
      let billingReads = 0;
      provider.adapter.ensureLeaseAtLeast = async () => {
        leaseCalls++;
      };
      provider.adapter.isBillingBlocked = async () => {
        billingReads++;
        if (blocked && frame === 'unavailable') throw new Error('State unavailable');
        return blocked;
      };
      const sandboxStub = sandboxes.getByName(sandboxId);
      await runInDurableObject(sandboxStub, async instance => {
        await instance.getAllocationState();
        installFakeSandboxEnv(instance, createFakeCredentialBroker());
        installFakeRuntimeProxyPeer(instance, async (ownerId, id) => {
          const kiloId = registeredKiloSessions.get(id);
          return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
        });
        installFakeProvider(instance, provider.adapter);
        setEnv(instance, {
          SANDBOX_CONTAINERS: {
            idFromName: (name: string) => ({ toString: () => `oc_${name}` }),
          },
        });
      });
      const sessionStub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
      await seedRegistration(sessionStub, {
        ...registration(sandboxId, sessionId),
        sandboxSelection: { provider: 'cloudflare-containers' },
      });
      await sessionStub.send(promptPayload('m1'));
      await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
      const launch = provider.launchEnvs[0];
      const wrapper = await FakeWrapper.connect({
        sandboxId,
        credential: launch.SANDBOX_CONTROL_CREDENTIAL,
      });
      try {
        await wrapper.hello({
          wrapperId: 'wr_live_policy',
          allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
        });
        expect(await wrapper.next()).toMatchObject({ type: 'session.prepare' });
        wrapper.send({ type: 'session.ready', sessionId });
        await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('running'));
        const persisted = () =>
          runInDurableObject(sessionStub, (_instance, state) =>
            drizzle(state.storage)
              .select({ payload: events.payload })
              .from(events)
              .where(eq(events.stream_event_type, 'kilocode'))
              .all()
              .map(row => JSON.parse(row.payload))
          );
        const nativeSessionId = registeredKiloSessions.get(sessionId);
        wrapper.sendSessionEvents(sessionId, [
          {
            type: 'message.removed',
            properties: { sessionID: nativeSessionId, messageID: 'initial' },
          },
        ]);
        wrapper.heartbeat(true);
        await waitFor(async () => {
          expect(await persisted()).toContainEqual(
            expect.objectContaining({
              properties: { sessionID: nativeSessionId, messageID: 'initial' },
            })
          );
          expect(leaseCalls).toBeGreaterThan(0);
        });
        leaseCalls = 0;
        await runInDurableObject(sandboxStub, (_instance, state) => {
          blocked = true;
          for (const socket of state.getWebSockets()) {
            socket.serializeAttachment({ ...socket.deserializeAttachment(), billingCheckedAt: 0 });
          }
        });
        if (frame === 'heartbeat') wrapper.heartbeat(true);
        wrapper.sendSessionEvents(sessionId, [
          {
            type: 'message.removed',
            properties: { sessionID: nativeSessionId, messageID: 'later' },
          },
        ]);
        if (frame === 'unavailable') {
          wrapper.heartbeat(true);
          await waitFor(async () => {
            expect(await persisted()).toContainEqual(
              expect.objectContaining({
                properties: { sessionID: nativeSessionId, messageID: 'later' },
              })
            );
            expect(leaseCalls).toBeGreaterThan(0);
          });
          expect(provider.stopCalls).toEqual([]);
          expect((await sandboxStub.getAllocationState()).kind).toBe('connected');
          expect(billingReads).toBe(2);
          return;
        }
        expect(await wrapper.waitForClose()).toBe(4402);
        await waitFor(() => expect(provider.stopCalls).toEqual(provider.refs));
        expect((await sandboxStub.getAllocationState()).kind).toBe('stopped');
        expect(leaseCalls).toBe(0);
        expect(billingReads).toBe(2);
        expect(await persisted()).not.toContainEqual(
          expect.objectContaining({
            properties: { sessionID: nativeSessionId, messageID: 'later' },
          })
        );
        await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('failed'));
        expect(await readMessageReason(sessionStub, 'm1')).toBe('billing_blocked');
      } finally {
        wrapper.close();
      }
    }
  );

  it('records one reset notice on a real send and keeps it across a reconnect', async () => {
    const sessionId = newSessionId();
    const sandboxId = unique('sbx__reset_notice');
    const provider = createFakeProvider();
    const sandboxStub = sandboxes.getByName(sandboxId);
    const resetCopy =
      'Your workspace files were reset because the workspace was not used for 14 days. This session started on a fresh VM.';
    await runInDurableObject(sandboxStub, async (instance, state) => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, createFakeCredentialBroker());
      installFakeRuntimeProxyPeer(instance, async (ownerId, id) => {
        const kiloId = registeredKiloSessions.get(id);
        return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
      });
      installFakeProvider(instance, provider.adapter);
      // A confirmed interactive release leaves this marker.
      state.storage.kv.put('workspace_reset', { graceMs: 14 * 24 * 60 * 60 * 1_000 });
    });
    const sessionStub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    const base = registration(sandboxId, sessionId);
    await seedRegistration(sessionStub, {
      ...base,
      credentials: { ...base.credentials, createdOnPlatform: 'cloud-agent-web' },
    });

    await sessionStub.send(promptPayload('m1'));
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    // The cold start keeps the notice's attempt open until preparation finishes.
    await waitFor(async () =>
      expect(
        await runInDurableObject(
          sessionStub,
          instance => readLatestPreparationAttemptForMessage(instance['eventQueries'], 'm1')?.status
        )
      ).toBe('running')
    );
    const launch = provider.launchEnvs[0];
    const wrapper = await FakeWrapper.connect({
      sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    try {
      await wrapper.hello({
        wrapperId: 'wr_reset_notice',
        allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
      });
      expect(await wrapper.next()).toMatchObject({ type: 'session.prepare' });
      wrapper.send({ type: 'session.ready', sessionId });
      await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('running'));

      // One wrapper prompt over the observation window, and no failed settle.
      let prompts = 0;
      const until = Date.now() + 1_000;
      for (;;) {
        const frame = await wrapper.next(Math.max(0, until - Date.now()));
        if (frame === null) break;
        if (frame.type === 'session.prompt') prompts += 1;
      }
      expect(prompts).toBe(1);
      expect(await messageStatus(sessionStub, 'm1')).not.toBe('failed');

      const attemptId = await runInDurableObject(
        sessionStub,
        instance => instance['route'].attemptId
      );
      const resetSteps = await runInDurableObject(sessionStub, instance =>
        readPreparationSteps(instance['eventQueries'], attemptId).filter(
          step => step.key === 'workspace_reset'
        )
      );
      expect(resetSteps).toHaveLength(1);
      expect(resetSteps[0]?.latestDetail).toBe(resetCopy);
      expect(
        await runInDurableObject(sandboxStub, (_instance, state) =>
          state.storage.kv.get('workspace_reset')
        )
      ).toBeUndefined();
      // Preparation is finished, so the ready transition settles the attempt.
      expect(
        await runInDurableObject(
          sessionStub,
          instance => readPreparationAttempt(instance['eventQueries'], attemptId)?.status
        )
      ).toBe('completed');

      // A timed-out RPC may have committed here before the Sandbox DO retries.
      // The retry must acknowledge without reopening or duplicating the notice.
      const snapshot = () =>
        runInDurableObject(sessionStub, instance => ({
          attempt: readPreparationAttempt(instance['eventQueries'], attemptId),
          steps: readPreparationSteps(instance['eventQueries'], attemptId).filter(
            step => step.key === 'workspace_reset'
          ),
        }));
      const beforeRetry = await snapshot();
      await expect(
        sessionStub.recordWorkspaceReset({ attemptId, detail: resetCopy })
      ).resolves.toBe(true);
      expect(await snapshot()).toEqual(beforeRetry);

      // A reconnect reads the persisted attempt, not a live notification.
      await evictAllDurableObjects();
      const revived = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
      const replayed = await runInDurableObject(revived, instance =>
        readPreparationSteps(instance['eventQueries'], attemptId).filter(
          step => step.key === 'workspace_reset'
        )
      );
      expect(replayed).toHaveLength(1);
      expect(replayed[0]?.latestDetail).toBe(resetCopy);
    } finally {
      wrapper.close();
    }
  });

  it('offers the reset notice on the first send after a branch wake', async () => {
    const sessionId = newSessionId();
    const sandboxId = `sbx-${crypto.randomUUID().replaceAll('-', '')}${'0'.repeat(16)}`;
    const provider = createFakeProvider();
    const sandboxStub = sandboxes.getByName(sandboxId);
    const resetCopy =
      'Your workspace files were reset because the workspace was not used for 14 days. This session started on a fresh VM.';
    await runInDurableObject(sandboxStub, async (instance, state) => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, createFakeCredentialBroker());
      installFakeRuntimeProxyPeer(instance, async (ownerId, id) => {
        const kiloId = registeredKiloSessions.get(id);
        return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
      });
      installFakeProvider(instance, provider.adapter);
      state.storage.kv.put('workspace_reset', { graceMs: 14 * 24 * 60 * 60 * 1_000 });
    });
    const sessionStub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    const base = registration(sandboxId, sessionId);
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    await seedRegistration(sessionStub, {
      ...base,
      credentials: { ...base.credentials, createdOnPlatform: 'cloud-agent-web' },
    });
    await runInDurableObject(sessionStub, async (instance, state) => {
      const metadata = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: {
          userId: SESSION_OWNER_ID,
          sessionId,
          createdOnPlatform: 'cloud-agent-web',
        },
        auth: {
          kiloSessionId: registeredKiloSessions.get(sessionId),
          kilocodeToken: NATIVE_KILO_TOKEN,
        },
        workspace: {
          sandboxId,
          worktreeId,
          sandboxKind: 'isolated',
          sandboxProvider: 'cloudflare-containers',
        },
        lifecycle: { version: 1, timestamp: 1 },
      });
      Object.assign(instance, { metadata });
      await state.storage.put('session_metadata', metadata);
    });

    // A branch operation wakes the runtime with no user turn.
    const branch = sessionStub.syncWorktreeBranch({});
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const launch = provider.launchEnvs[0];
    const wrapper = await FakeWrapper.connect({
      sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    try {
      await wrapper.hello({
        wrapperId: 'wr_branch_reset',
        allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
        worktreeGit: true,
      });
      expect(await wrapper.next()).toMatchObject({ type: 'session.prepare' });
      wrapper.send({ type: 'session.ready', sessionId });

      let gitFrame: Extract<ControlPlaneWrapperFrame, { type: 'worktree.git' }> | undefined;
      for (;;) {
        const frame = await wrapper.next();
        if (frame === null) break;
        if (frame.type === 'worktree.git') {
          gitFrame = frame;
          break;
        }
      }
      if (gitFrame === undefined) throw new Error('expected worktree.git');
      wrapper.send({
        type: 'worktree.result',
        requestId: gitFrame.requestId,
        ok: true,
        result: {
          status: 'unchanged',
          branch: 'main',
          operation: 'sync',
          baseBranch: 'main',
          baseSha: 'c'.repeat(40),
          previousRemoteSha: null,
          remoteSha: 'b'.repeat(40),
          headSha: 'a'.repeat(40),
        },
      });
      await expect(branch).resolves.toMatchObject({ ok: true });

      // The branch wake had no turn, so the marker is still pending.
      expect(
        await runInDurableObject(sandboxStub, (_instance, state) =>
          state.storage.kv.get('workspace_reset')
        )
      ).toBeDefined();

      // The first send on the ready route offers and consumes it.
      await sessionStub.send(promptPayload('m1'));
      let prompts = 0;
      const until = Date.now() + 1_000;
      for (;;) {
        const frame = await wrapper.next(Math.max(0, until - Date.now()));
        if (frame === null) break;
        if (frame.type === 'session.prompt') prompts += 1;
      }
      expect(prompts).toBe(1);
      expect(await messageStatus(sessionStub, 'm1')).not.toBe('failed');
      expect(
        await runInDurableObject(sandboxStub, (_instance, state) =>
          state.storage.kv.get('workspace_reset')
        )
      ).toBeUndefined();

      const attemptId = await runInDurableObject(
        sessionStub,
        instance => instance['route'].attemptId
      );
      const resetSteps = await runInDurableObject(sessionStub, instance =>
        readPreparationSteps(instance['eventQueries'], attemptId).filter(
          step => step.key === 'workspace_reset'
        )
      );
      expect(resetSteps).toHaveLength(1);
      expect(resetSteps[0]?.latestDetail).toBe(resetCopy);
      // The ready route has no preparation left to finish, so the notice alone
      // must settle the attempt it created.
      expect(
        await runInDurableObject(
          sessionStub,
          instance => readPreparationAttempt(instance['eventQueries'], attemptId)?.status
        )
      ).toBe('completed');

      await evictAllDurableObjects();
      const revived = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
      const replayed = await runInDurableObject(revived, instance =>
        readPreparationSteps(instance['eventQueries'], attemptId).filter(
          step => step.key === 'workspace_reset'
        )
      );
      expect(replayed).toHaveLength(1);
      expect(replayed[0]?.latestDetail).toBe(resetCopy);
      expect(
        await runInDurableObject(
          revived,
          instance => readPreparationAttempt(instance['eventQueries'], attemptId)?.status
        )
      ).toBe('completed');
      expect(await messageStatus(revived, 'm1')).not.toBe('failed');
    } finally {
      wrapper.close();
    }
  });

  it('completes the original queued message after a 186 s storage outage, once', async () => {
    const sessionId = newSessionId();
    const sandboxId = unique('sbx__session_storage_outage');
    const provider = createFakeProvider();
    const sandboxStub = sandboxes.getByName(sandboxId);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start);
      const outageUntil = start + 186_000;
      const reads: number[] = [];
      let background: ReturnType<typeof watchBackground> | undefined;
      await runInDurableObject(sandboxStub, async (instance, state) => {
        await instance.getAllocationState();
        background = watchBackground(state);
        installFakeSandboxEnv(instance, createFakeCredentialBroker(), {
          RUNTIME_RELEASE_BUCKET: {
            async head() {
              reads.push(Date.now());
              if (Date.now() < outageUntil) {
                throw new Error(
                  'head: We encountered an internal error. Please try again. (10001)'
                );
              }
              return { size: 1 };
            },
          },
        });
        installFakeRuntimeProxyPeer(instance, async (ownerId, id) => {
          const kiloId = registeredKiloSessions.get(id);
          return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
        });
        installFakeProvider(instance, provider.adapter);
        setEnv(instance, {
          SANDBOX_CONTAINERS: {
            idFromName: (name: string) => ({ toString: () => `oc_${name}` }),
          },
        });
      });
      const sessionStub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
      await seedRegistration(sessionStub, {
        ...registration(sandboxId, sessionId),
        sandboxSelection: { provider: 'cloudflare-containers' },
      });
      await sessionStub.send(promptPayload('m1'));
      await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('queued'));

      // Drive every scheduled storage retry; the last one runs after the outage
      // ended and creates the sandbox, so the queued message stays queued.
      let previous = start;
      for (const retries of [1, 2, 3, 4] as const) {
        let alarm: number | null = null;
        await waitFor(async () => {
          expect((await sandboxStub.getAllocationState()).createStorageRetry).toMatchObject({
            retries,
            paused: true,
          });
          alarm = await runInDurableObject(sandboxStub, (_instance, state) =>
            state.storage.getAlarm()
          );
          expect(alarm).not.toBeNull();
        });
        if (alarm === null) throw new Error('Missing storage pause alarm');
        const pause = CONTROL_PLANE_TIMERS.sandbox.createStorageRetryPausesMs[retries - 1];
        expect(alarm - previous).toBeGreaterThanOrEqual(pause);
        expect(alarm - previous).toBeLessThan(pause + 1_000);
        previous = alarm;
        // The paused create attempt has finished.
        await background?.settled();
        vi.setSystemTime(alarm);
        // The runtime clears the delivered alarm before it invokes the handler,
        // so the handler's own re-arm schedules the next pause.
        await runInDurableObject(sandboxStub, async (instance, state) => {
          await state.storage.deleteAlarm();
          await instance.alarm();
        });
        if (retries < 4) {
          expect(provider.createCalls).toBe(0);
          expect(await messageStatus(sessionStub, 'm1')).toBe('queued');
        }
      }

      await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
      const launch = provider.launchEnvs[0];
      const wrapper = await FakeWrapper.connect({
        sandboxId,
        credential: launch.SANDBOX_CONTROL_CREDENTIAL,
      });
      try {
        await wrapper.hello({
          wrapperId: 'wr_storage_outage',
          allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
        });
        expect(await wrapper.next()).toMatchObject({ type: 'session.prepare' });
        const prompts: ControlPlaneWrapperFrame[] = [];
        const stop = wrapper.onFrame(frame => {
          if (frame.type === 'session.prompt') prompts.push(frame);
        });
        wrapper.send({ type: 'session.ready', sessionId });
        await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('running'));
        const prompt = await wrapper.nextSkipping([
          'worktree.snapshot',
          'session.credentials',
          'workspace.captured',
        ]);
        expect(prompt).toMatchObject({
          type: 'session.prompt',
          sessionId,
          payload: { messageId: 'm1' },
        });
        wrapper.send({
          type: 'session.outcome',
          sessionId,
          status: 'completed',
          lastMessageId: 'm1',
        });
        await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('completed'));
        stop();
        // The original message reached the wrapper exactly once.
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toMatchObject({ payload: { messageId: 'm1' } });
        // Each attempt verifies both artifacts concurrently: four failed attempts plus the
        // successful one.
        expect(reads).toHaveLength(10);
      } finally {
        wrapper.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('acknowledges a heartbeat while a policy read hangs', async () => {
    const sessionId = newSessionId();
    const sandboxId = unique('sbx__billing_ack');
    const provider = createFakeProvider();
    let hangPolicyRead = false;
    let policyReadStarted = false;
    let billingReads = 0;
    const policyRead = Promise.withResolvers<boolean>();
    provider.adapter.isBillingBlocked = async () => {
      billingReads++;
      if (!hangPolicyRead) return false;
      policyReadStarted = true;
      return policyRead.promise;
    };
    const timers = resolveControlPlaneTimers({ CONTROL_PLANE_TIMER_DIVISOR: '10' });
    const sandboxStub = sandboxes.getByName(sandboxId);
    await runInDurableObject(sandboxStub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, createFakeCredentialBroker());
      installFakeRuntimeProxyPeer(instance, async (ownerId, id) => {
        const kiloId = registeredKiloSessions.get(id);
        return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
      });
      installFakeProvider(instance, provider.adapter);
      setEnv(instance, {
        CONTROL_PLANE_TIMER_DIVISOR: '10',
        SANDBOX_CONTAINERS: {
          idFromName: (name: string) => ({ toString: () => `oc_${name}` }),
        },
      });
    });
    const sessionStub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    await seedRegistration(sessionStub, {
      ...registration(sandboxId, sessionId),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    await sessionStub.send(promptPayload('m1'));
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const launch = provider.launchEnvs[0];
    const wrapper = await FakeWrapper.connect({
      sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    try {
      wrapper.send({
        type: 'hello',
        wrapperId: 'wr_billing_ack',
        allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
        protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
        heartbeatAck: true,
      });
      expect(await wrapper.next()).toEqual({
        type: 'welcome',
        protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
        heartbeatAck: true,
      });
      expect(await wrapper.next()).toMatchObject({ type: 'session.prepare' });
      wrapper.send({ type: 'session.ready', sessionId });
      await waitFor(async () => expect(await messageStatus(sessionStub, 'm1')).toBe('running'));
      hangPolicyRead = true;
      await runInDurableObject(sandboxStub, (_instance, state) => {
        for (const socket of state.getWebSockets()) {
          socket.serializeAttachment({ ...socket.deserializeAttachment(), billingCheckedAt: 0 });
        }
      });
      const startedAt = Date.now();
      wrapper.heartbeat(true);
      const ack = await wrapper.nextSkipping(
        ['workspace.captured', 'session.prompt'],
        timers.wrapper.heartbeatAckTimeoutMs
      );
      expect(ack).toEqual({ type: 'heartbeat_ack' });
      expect(Date.now() - startedAt).toBeLessThan(timers.wrapper.heartbeatAckTimeoutMs);
      expect(policyReadStarted).toBe(true);
      expect(billingReads).toBeGreaterThan(0);
      expect((await sandboxStub.getAllocationState()).kind).toBe('connected');
      expect(provider.stopCalls).toEqual([]);
    } finally {
      policyRead.resolve(false);
      wrapper.close();
    }
  });

  it.each(['ready', 'preparing'] as const)(
    'preserves message ownership when pre-B %s retirement arrives after a fresh send',
    async oldState => {
      const sessionId = newSessionId();
      const sandboxId = isolatedSandboxId();
      const provider = createFakeProvider();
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
      expect(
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
        })
      ).toEqual({ success: true });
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
      await sessionStub.send(promptPayload('old-A'));
      await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
      const launch = provider.launchEnvs[0];
      const wrapperA = await FakeWrapper.connect({
        sandboxId,
        credential: launch.SANDBOX_CONTROL_CREDENTIAL,
      });
      await wrapperA.hello({
        wrapperId: 'wr_before_retirement',
        allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
      });
      expect(await wrapperA.next()).toMatchObject({ type: 'session.prepare' });
      if (oldState === 'ready') {
        wrapperA.send({ type: 'session.ready', sessionId });
        expect(await wrapperA.nextSkipping(['worktree.snapshot'])).toMatchObject({
          type: 'session.prompt',
          payload: { messageId: 'old-A' },
        });
        await waitFor(async () =>
          expect(await messageStatus(sessionStub, 'old-A')).toBe('running')
        );
      }
      const attemptA = (await sandboxStub.status({ sessionId })).view;
      if (attemptA.state !== oldState) throw new Error('Missing old attempt fixture');
      const retirementUpdates: ControlPlaneRouteUpdate[] = [];
      let releaseNotification!: () => void;
      let releaseResponse!: () => void;
      const notification = new Promise<void>(resolve => {
        releaseNotification = resolve;
      });
      const response = new Promise<void>(resolve => {
        releaseResponse = resolve;
      });
      await runInDurableObject(sandboxStub, async (instance, state) => {
        const db = drizzle(state.storage);
        const route = db.select().from(routesTable).get();
        const allocation = db.select().from(allocationTable).get();
        const grant = route?.grant == null ? null : readScopeGrant(db, route.grant);
        if (route === undefined || allocation === undefined || grant === null)
          throw new Error('Missing pre-B fixture');
        const retained = await state.storage.list();
        await state.storage.deleteAll();
        const first = migrations.journal.entries[0];
        if (first === undefined) throw new Error('Missing first migration');
        await migrate(db, {
          journal: { entries: [first] },
          migrations: { m0000: migrations.migrations.m0000 },
        });
        for (const [key, value] of retained) await state.storage.put(key, value);
        expect(await state.storage.get('control_plane_generation')).toBe(2);
        // Raw SQL: the pre-B allocation table predates `create_attempt`.
        db.run(
          sql`INSERT INTO allocation (id, state, allocation_id, connection_id, provider_ref, wrapper_id,
                  last_frame_at, last_activity_at, create_deadline_at, first_connect_deadline_at,
                  stop_attempt, stop_pending, stop_at, unconfirmed_provider_ref, provider_pin)
              VALUES (${allocation.id}, ${allocation.state}, ${allocation.allocation_id},
                  ${allocation.connection_id}, ${allocation.provider_ref}, ${allocation.wrapper_id},
                  ${allocation.last_frame_at}, ${allocation.last_activity_at},
                  ${allocation.create_deadline_at}, ${allocation.first_connect_deadline_at},
                  ${allocation.stop_attempt}, ${allocation.stop_pending}, ${allocation.stop_at},
                  ${allocation.unconfirmed_provider_ref}, ${allocation.provider_pin})`
        );
        // Raw SQL: the pre-B routes table predates `repo_key`, which the schema now carries.
        db.run(
          sql`INSERT INTO routes (session_id, spec, grant, credential_source, state, attempt_id, attempt_deadline_at, reason, updated_at)
              VALUES (${route.session_id}, ${route.spec}, ${JSON.stringify(grant)}, ${route.credential_source},
                      ${route.state}, ${route.attempt_id}, ${route.attempt_deadline_at}, ${route.reason}, ${route.updated_at})`
        );
        const originalPeerFor = instance.sessionPeerFor;
        let reconstructed: SandboxControlV2 | undefined;
        const restore = () => {
          if (reconstructed !== undefined) return reconstructed;
          reconstructed = new SandboxControlV2(state, instance.env);
          installFakeProvider(reconstructed, provider.adapter);
          Object.assign(reconstructed, {
            organizationMembershipFor: async () => true,
            sessionPeerFor: (ownerId: string, id: string) => {
              const peer = originalPeerFor(ownerId, id);
              if (peer === null) throw new Error('Missing real Session peer');
              return new Proxy(peer, {
                get(target, key) {
                  if (key === 'onRoute')
                    return async (update: ControlPlaneRouteUpdate) => {
                      if (
                        'reason' in update &&
                        update.reason === 'agent_restarted' &&
                        update.attemptId === attemptA.attemptId
                      ) {
                        retirementUpdates.push(update);
                        await notification;
                      }
                      return target.onRoute(update);
                    };
                  return Reflect.get(target, key);
                },
              });
            },
          });
          return reconstructed;
        };
        Object.setPrototypeOf(
          instance,
          Object.assign(Object.create(Object.getPrototypeOf(instance)), {
            deliver: (input: Parameters<SandboxControlV2['deliver']>[0]) =>
              restore().deliver(input),
            prepare: (input: Parameters<SandboxControlV2['prepare']>[0]) =>
              restore().prepare(input),
            status: (input: Parameters<SandboxControlV2['status']>[0]) => restore().status(input),
            alarm: () => restore().alarm(),
            fetch: (request: Request) => restore().fetch(request),
            getAllocationState: () => restore().getAllocationState(),
            webSocketMessage: (...args: Parameters<SandboxControlV2['webSocketMessage']>) =>
              restore().webSocketMessage(...args),
            webSocketClose: (...args: Parameters<SandboxControlV2['webSocketClose']>) =>
              restore().webSocketClose(...args),
            webSocketError: (...args: Parameters<SandboxControlV2['webSocketError']>) =>
              restore().webSocketError(...args),
          })
        );
      });
      if (oldState === 'preparing') {
        await runInDurableObject(sessionStub, instance => {
          const peer = instance.sandboxPeerFor(sandboxId);
          if (peer === null) throw new Error('Missing real Sandbox peer');
          instance.sandboxPeerFor = () =>
            new Proxy(peer, {
              get(target, key) {
                if (key === 'prepare')
                  return async (input: Parameters<typeof peer.prepare>[0]) => {
                    const view = await target.prepare(input);
                    await response;
                    return view;
                  };
                return Reflect.get(target, key);
              },
            });
        });
      }
      let wrapperB: FakeWrapper | undefined;
      try {
        await sessionStub.send(promptPayload('new-B'));
        const attemptB = (await sandboxStub.status({ sessionId })).view;
        if (attemptB.state !== 'preparing') throw new Error('Missing new attempt');
        expect(attemptB.attemptId).not.toBe(attemptA.attemptId);
        if (oldState === 'ready') {
          await expect(sessionStub.getSession()).resolves.toMatchObject({
            route: { attemptId: attemptB.attemptId },
          });
        } else {
          // The prepare response is withheld, so the fresh send must keep
          // `new-B` queued on the new attempt. Sandbox allocation progress
          // (creating, starting) may reach the session and clear the transport
          // recovery the ambiguous prepare scheduled, so recovery is not
          // required to persist; the message staying queued is the durable
          // ownership signal.
          expect(await messageStatus(sessionStub, 'new-B')).toBe('queued');
        }
        await waitFor(() => expect(retirementUpdates).toHaveLength(1));
        expect(retirementUpdates[0]).toEqual({
          state: oldState === 'ready' ? 'lost' : 'failed',
          attemptId: attemptA.attemptId,
          reason: 'agent_restarted',
        });
        releaseNotification();
        await sessionStub.onRoute(retirementUpdates[0]);
        expect(await messageStatus(sessionStub, 'new-B')).toBe('queued');
        await expect(sessionStub.getSession()).resolves.toMatchObject({
          route: { state: 'preparing', attemptId: attemptB.attemptId },
        });
        await runInDurableObject(sandboxStub, instance => instance.alarm());
        await waitFor(() => expect(provider.launchEnvs).toHaveLength(2));
        const replacement = provider.launchEnvs[1];
        wrapperB = await FakeWrapper.connect({
          sandboxId,
          credential: replacement.SANDBOX_CONTROL_CREDENTIAL,
        });
        await wrapperB.hello({
          wrapperId: 'wr_after_retirement',
          allocationId: replacement.CONTROL_PLANE_ALLOCATION_ID,
        });
        expect(await wrapperB.next()).toMatchObject({
          type: 'session.prepare',
          spec: { attemptId: attemptB.attemptId },
        });
        wrapperB.send({ type: 'session.ready', sessionId });
        expect(await wrapperB.nextSkipping(['worktree.snapshot'])).toMatchObject({
          type: 'session.prompt',
          payload: { messageId: 'new-B' },
        });
        wrapperB.send({
          type: 'session.outcome',
          sessionId,
          status: 'completed',
          lastMessageId: 'new-B',
        });
        await waitFor(async () =>
          expect(await messageStatus(sessionStub, 'new-B')).toBe('completed')
        );
        await runSessionAlarm(sessionStub);
        expect(await messageStatus(sessionStub, 'old-A')).toBe('failed');
        expect(await readMessageReason(sessionStub, 'old-A')).toBe('agent_restarted');
        expect(reports.filter(report => report.run.messageId === 'old-A')).toHaveLength(1);
        expect(reports.find(report => report.run.messageId === 'old-A')?.run).toMatchObject({
          status: 'failed',
          failureCode: 'wrapper_disconnected',
        });
        expect(reports.filter(report => report.run.messageId === 'new-B')).toHaveLength(1);
        expect(reports.find(report => report.run.messageId === 'new-B')?.run.status).toBe(
          'completed'
        );
        expect(callbacks.at(-1)?.payload).toMatchObject({
          messageId: 'new-B',
          status: 'completed',
        });
        const counts = [reports.length, callbacks.length];
        await sessionStub.send(promptPayload('old-A'));
        await sessionStub.onRoute(retirementUpdates[0]);
        await runSessionAlarm(sessionStub);
        expect([reports.length, callbacks.length]).toEqual(counts);
        for (let index = 0; index < 5; index++) {
          const frame = await wrapperB.next(50);
          if (frame === null) break;
          expect(frame.type).not.toBe('session.prompt');
          expect(frame.type).not.toBe('session.prepare');
        }
      } finally {
        releaseNotification();
        releaseResponse();
        wrapperA.close();
        wrapperB?.close();
      }
    },
    15_000
  );

  it.each(['progress', 'failed'] as const)(
    'preserves new-attempt %s notification facts when the real passive view omits them',
    async notification => {
      const sessionId = newSessionId();
      const sandboxId = isolatedSandboxId();
      const provider = createFakeProvider();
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
      const registered = await sessionStub.registerSessionFromMetadata({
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
      expect(registered).toEqual({ success: true });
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
      await sessionStub.send(promptPayload('old-A'));
      await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
      const launch = provider.launchEnvs[0];
      const wrapper = await FakeWrapper.connect({
        sandboxId,
        credential: launch.SANDBOX_CONTROL_CREDENTIAL,
      });
      await wrapper.hello({
        wrapperId: 'wr_notification_facts',
        allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
      });
      expect(await wrapper.next()).toMatchObject({ type: 'session.prepare', spec: { sessionId } });
      const attemptA = (await sandboxStub.status({ sessionId })).view;
      if (attemptA.state !== 'preparing') throw new Error('Expected preparing attempt A');
      wrapper.send({ type: 'session.failed', sessionId, reason: 'workspace_setup_failed' });
      await waitFor(async () => expect(await messageStatus(sessionStub, 'old-A')).toBe('failed'));
      await runSessionAlarm(sessionStub);
      expect(reports).toHaveLength(1);
      expect(callbacks).toHaveLength(1);
      let releaseResponse!: () => void;
      const response = new Promise<void>(resolve => {
        releaseResponse = resolve;
      });
      await runInDurableObject(sessionStub, instance => {
        const peer = instance.sandboxPeerFor(sandboxId);
        if (peer === null) throw new Error('Missing real Sandbox peer');
        instance.sandboxPeerFor = () =>
          new Proxy(peer, {
            get(target, key) {
              if (key === 'prepare')
                return async (input: Parameters<typeof peer.prepare>[0]) => {
                  const view = await target.prepare(input);
                  await response;
                  return view;
                };
              return Reflect.get(target, key);
            },
          });
      });
      const stream = await connectStream(sessionName);
      try {
        const sentAt = Date.now();
        await sessionStub.send(promptPayload('retry-B'));
        expect(Date.now() - sentAt).toBeGreaterThanOrEqual(2_000);
        expect(Date.now() - sentAt).toBeLessThan(2_400);
        expect(await wrapper.next()).toMatchObject({
          type: 'session.prepare',
          spec: { sessionId },
        });
        const attemptB = (await sandboxStub.status({ sessionId })).view;
        if (attemptB.state !== 'preparing') throw new Error('Expected preparing attempt B');
        expect(attemptB.attemptId).not.toBe(attemptA.attemptId);
        expect(attemptB).toEqual({ state: 'preparing', attemptId: attemptB.attemptId });
        await expect(sessionStub.getSession()).resolves.toMatchObject({
          route: { state: 'failed', attemptId: attemptA.attemptId },
        });
        if (notification === 'progress') {
          wrapper.send({ type: 'session.progress', sessionId, step: 'clone' });
          await waitFor(async () => {
            const session = await sessionStub.getSession();
            expect(session).toMatchObject({ route: { attemptId: attemptB.attemptId } });
          });
          expect((await sandboxStub.status({ sessionId })).view).toEqual({
            state: 'preparing',
            attemptId: attemptB.attemptId,
          });
          await expect(sessionStub.getSession()).resolves.toMatchObject({
            route: { state: 'preparing', attemptId: attemptB.attemptId, step: 'clone' },
          });
          expect(await messageStatus(sessionStub, 'retry-B')).toBe('queued');
          const progress = preparingRows(await drainStream(stream));
          expect(progress).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ attemptId: attemptB.attemptId, step: 'cloning' }),
            ])
          );
        }
        wrapper.send({
          type: 'session.failed',
          sessionId,
          step: 'clone',
          reason: 'workspace_setup_failed',
          subtype: 'git_authentication_failed',
        });
        await waitFor(async () =>
          expect(await messageStatus(sessionStub, 'retry-B')).toBe('failed')
        );
        await runSessionAlarm(sessionStub);
        expect((await sandboxStub.status({ sessionId })).view).toEqual({
          state: 'failed',
          attemptId: attemptB.attemptId,
          reason: 'workspace_setup_failed',
          // The route keeps the wrapper's specific cause in its passive view.
          subtype: 'git_authentication_failed',
        });
        expect(await readMessageReason(sessionStub, 'retry-B')).toBe('workspace_setup_failed');
        const retryReports = reports.filter(report => report.run.messageId === 'retry-B');
        expect(retryReports).toHaveLength(1);
        expect(retryReports[0]?.run.failureReason).toBe('source_control_authentication');
        expect(retryReports[0]?.run).toMatchObject({
          status: 'failed',
          failureStage: 'pre_dispatch',
          failureCode: 'workspace_setup_failed',
          workspaceFailureSubtype: 'git_authentication_failed',
          failureResponsibility: 'user',
          failureReason: 'source_control_authentication',
          diagnostic: { errorMessageRedacted: 'Repository authentication failed' },
        });
        await expect(sessionStub.getSession()).resolves.toMatchObject({
          route: {
            state: 'failed',
            attemptId: attemptB.attemptId,
            subtype: 'git_authentication_failed',
          },
        });
        expect(callbacks.filter(job => job.payload.messageId === 'retry-B')).toHaveLength(1);
        expect(callbacks.find(job => job.payload.messageId === 'retry-B')?.payload).toMatchObject({
          status: 'failed',
          errorMessage: 'Repository authentication failed',
          failureStage: 'pre_dispatch',
          failure: {
            stage: 'pre_dispatch',
            code: 'workspace_setup_failed',
            subtype: 'git_authentication_failed',
            message: 'Repository authentication failed',
          },
        });
        await sessionStub.onRoute({ state: 'ready', attemptId: attemptA.attemptId });
        await sessionStub.onRoute({
          state: 'failed',
          attemptId: attemptA.attemptId,
          reason: 'workspace_setup_failed',
          subtype: 'git_network_failed',
        });
        await sessionStub.onRoute({
          state: 'failed',
          attemptId: attemptB.attemptId,
          reason: 'workspace_setup_failed',
          subtype: 'git_authentication_failed',
        });
        await runSessionAlarm(sessionStub);
        expect(reports).toHaveLength(2);
        expect(callbacks).toHaveLength(2);
        expect(await messageStatus(sessionStub, 'old-A')).toBe('failed');
        expect(await messageStatus(sessionStub, 'retry-B')).toBe('failed');
      } finally {
        releaseResponse();
        stream.close();
        wrapper.close();
      }
    },
    15_000
  );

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
