import { env, evictAllDurableObjects, reset, runInDurableObject, SELF } from 'cloudflare:test';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import migrations from '../../src/control-plane/sandbox/drizzle/migrations.js';
import {
  allocation as allocationTable,
  routes as routesTable,
  scopeGrants,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import { readScopeGrant } from '../../src/control-plane/sandbox/scope-grants.js';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { KILO_V1_ATTRIBUTION_UNAVAILABLE_MESSAGE } from '../../src/control-plane/session/session-do.js';
import type { CloudAgentQueueReport } from '@kilocode/worker-utils/cloud-agent-queue-report';
import type { CallbackJob } from '../../src/callbacks/types.js';
import {
  parseSessionMetadata,
  CLOUDFLARE_RUNTIME_RETIRED_MESSAGE,
  DEVCONTAINER_RETIRED_MESSAGE,
  KILO_V1_RUNTIME_RETIRED_MESSAGE,
} from '../../src/persistence/session-metadata.js';
import { ProviderCreationError } from '../../src/sandbox-control/provider.js';
import { NativeStartupProbeTimeoutError } from '../../src/sandbox-control/cloudflare-containers-provider.js';
import { VercelSandboxRestError } from '../../src/agent-sandbox/vercel/vercel-sandbox-rest-client.js';
import {
  acceptMessages,
  QUEUED_MESSAGE_LIMIT,
  queueMessage,
  settleAcceptedUpTo,
  settleMessages,
} from '../../src/control-plane/session/messages.js';
import { controlPlaneMessages, events } from '../../src/control-plane/session/sqlite-schema.js';
import type {
  ProviderAdapter,
  ProviderCreateIntent,
  StopResult,
} from '../../src/sandbox-control/provider.js';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  type ControlPlanePromptPayload,
  type ControlPlaneRouteSpec,
  type ControlPlaneRouteUpdate,
  type ControlPlaneWrapperFrame,
} from '../../src/shared/control-plane-protocol.js';
import {
  CONTROL_PLANE_TIMERS,
  resolveControlPlaneTimers,
} from '../../src/shared/control-plane-timers.js';
import type { MessageResultRPCResponse } from '../../src/session/message-result.js';
import {
  readPreparationAttempt,
  readPreparationSteps,
} from '../../src/session/preparation-history.js';
import { createPreparationProgressRecorder } from '../../src/session/preparation-progress.js';
import { sessionDoName } from '../../src/session-identity.js';
import { readHistoryHydration } from '../../src/control-plane/session/history-hydration.js';
import type { SessionIngestBinding } from '../../src/session-ingest-binding.js';
import { logger } from '../../src/logger.js';
import { SESSION_CREDENTIAL_UPGRADE_REQUIRED_MESSAGE } from '../../src/sandbox-control/session-credentials.js';
import { createFakeCredentialBroker, installFakeSandboxEnv } from './helpers/fake-credentials.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import { installFakeRuntimeProxyPeer } from './helpers/fake-session-peer.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { seedRegistration, seedRegistrationBeforeHydration } from './helpers/seed-registration.js';
import { waitFor } from './wait-for.js';

const NATIVE_KILO_TOKEN =
  'eyJhbGciOiJub25lIn0.eyJydW50aW1lQXV0aG9yaXphdGlvbiI6eyJpZCI6InJhXzEifX0.c2ln';
const registeredKiloSessions = new Map<string, string>();
/** The session owner; the Session DO name is `ownerId:sessionId` (spec §3). */
const SESSION_OWNER_ID = 'user_123';
const QUEUED_BACKSTOP_MS = CONTROL_PLANE_TIMERS.session.queuedBackstopMs;
const ACCEPTED_BACKSTOP_MS = CONTROL_PLANE_TIMERS.session.acceptedBackstopMs;

describe('retired control-plane runtime recovery', () => {
  it.each(['unknown', 'ready'] as const)(
    'fails stored devcontainer work from a %s route before prepare or delivery and keeps Stop accessible',
    async routeState => {
      const sessionId = newSessionId();
      const sandboxId = `istd-${'a'.repeat(48)}`;
      const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
      const peer = new FakeSandboxPeer();
      await seedRegistration(stub, registration(sandboxId, sessionId));
      await installPeer(stub, peer);
      await runInDurableObject(stub, async (instance, state) => {
        const metadata = parseSessionMetadata({
          metadataSchemaVersion: 2,
          identity: { userId: SESSION_OWNER_ID, sessionId },
          auth: { kilocodeToken: NATIVE_KILO_TOKEN },
          workspace: { sandboxId, devcontainerRequested: true },
          lifecycle: { version: 1, timestamp: 1 },
        });
        Object.assign(instance, { metadata });
        await state.storage.put('session_metadata', metadata);
        if (routeState === 'ready') {
          Object.assign(instance, { route: peer.view('ready') });
          await state.storage.put('control_plane_route', peer.view('ready'));
        }
      });
      const messageId = 'msg_018f1e2d3c4bAbCdEfGhIjKlMn';
      await expect(stub.send(promptPayload(messageId))).resolves.toEqual({ type: 'ok' });
      expect(await messageStatus(stub, messageId)).toBe('failed');
      expect(await readMessageReason(stub, messageId)).toBe(DEVCONTAINER_RETIRED_MESSAGE);
      expect(peer.prepareCalls).toEqual([]);
      expect(peer.deliverCalls).toEqual([]);
      await stub.stop();
      expect(peer.abortCalls).toEqual([sessionId]);
      expect((await stub.getMetadata())?.workspace?.devcontainerRequested).toBe(true);
    }
  );

  it('fails stored Cloudflare runtime work before prepare or delivery and keeps Stop accessible', async () => {
    const sessionId = newSessionId();
    const sandboxId = isolatedSandboxId();
    const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    const peer = new FakeSandboxPeer();
    await seedRegistration(stub, registration(sandboxId, sessionId));
    await installPeer(stub, peer);
    await runInDurableObject(stub, async (instance, state) => {
      const metadata = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { userId: SESSION_OWNER_ID, sessionId },
        auth: { kilocodeToken: NATIVE_KILO_TOKEN },
        workspace: { sandboxId, sandboxProvider: 'cloudflare' },
        lifecycle: { version: 1, timestamp: 1 },
      });
      Object.assign(instance, { metadata });
      await state.storage.put('session_metadata', metadata);
    });
    const messageId = 'msg_018f1e2d3c4bAbCdEfGhIjKlMn';
    await expect(stub.send(promptPayload(messageId))).resolves.toEqual({ type: 'ok' });
    expect(await messageStatus(stub, messageId)).toBe('failed');
    expect(await readMessageReason(stub, messageId)).toBe(CLOUDFLARE_RUNTIME_RETIRED_MESSAGE);
    expect(peer.prepareCalls).toEqual([]);
    expect(peer.deliverCalls).toEqual([]);
    await stub.stop();
    expect(peer.abortCalls).toEqual([sessionId]);
  });

  it('keeps a populated Kilo v1 transcript and refuses to continue it on the v2 runtime', async () => {
    const sessionId = newSessionId();
    const sandboxId = isolatedSandboxId();
    const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    const peer = new FakeSandboxPeer();
    const registered = registration(sandboxId, sessionId);
    await seedRegistration(stub, registered);
    await installPeer(stub, peer);
    const kiloSessionId = registered.spec.kiloSessionId;
    await runInDurableObject(stub, async (instance, state) => {
      const metadata = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { userId: SESSION_OWNER_ID, sessionId },
        auth: { kilocodeToken: NATIVE_KILO_TOKEN },
        workspace: { sandboxId, sandboxProvider: 'cloudflare-containers' },
        lifecycle: { version: 1, timestamp: 1 },
      });
      Object.assign(instance, { metadata });
      await state.storage.put('session_metadata', metadata);
    });
    await stub.onEvents({
      events: [
        {
          type: 'message.updated',
          properties: {
            info: {
              id: 'msg_v1',
              sessionID: kiloSessionId,
              role: 'assistant',
              time: { created: 1 },
            },
          },
        },
      ],
    });
    await expect(stub.getSessionMessagesPage()).resolves.toMatchObject({
      source: { version: 'v1' },
      messages: [expect.objectContaining({ info: expect.objectContaining({ id: 'msg_v1' }) })],
    });

    const messageId = 'v1_prompt';
    await expect(stub.send(promptPayload(messageId))).resolves.toEqual({ type: 'ok' });
    expect(await messageStatus(stub, messageId)).toBe('failed');
    expect(await readMessageReason(stub, messageId)).toBe(KILO_V1_RUNTIME_RETIRED_MESSAGE);
    // The guard returns before any Sandbox call, so no allocation can start.
    expect(peer.prepareCalls).toEqual([]);
    expect(peer.deliverCalls).toEqual([]);

    // The reader stays on the v1 transcript and no runtime record rewrites the list version.
    await expect(stub.getSessionMessagesPage()).resolves.toMatchObject({
      source: { version: 'v1' },
      messages: [expect.objectContaining({ info: expect.objectContaining({ id: 'msg_v1' }) })],
    });
    await expect(
      runInDurableObject(stub, (_instance, state) => state.storage.get('session_runtime_harness'))
    ).resolves.toBeUndefined();
  });

  it('keeps a recorded Kilo v1 attribution when the chat has no local message rows', async () => {
    const sessionId = newSessionId();
    const sandboxId = isolatedSandboxId();
    const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    const peer = new FakeSandboxPeer();
    const registered = registration(sandboxId, sessionId);
    await seedRegistration(stub, registered);
    await installPeer(stub, peer);
    await runInDurableObject(stub, async (instance, state) => {
      const metadata = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { userId: SESSION_OWNER_ID, sessionId },
        auth: { kilocodeToken: NATIVE_KILO_TOKEN },
        workspace: { sandboxId, sandboxProvider: 'cloudflare-containers' },
        lifecycle: { version: 1, timestamp: 1 },
      });
      Object.assign(instance, { metadata });
      await state.storage.put('session_metadata', metadata);
      await state.storage.put('session_runtime_harness', {
        update: {
          sessionId: registered.spec.kiloSessionId,
          kiloUserId: SESSION_OWNER_ID,
          cloudAgentSessionId: sessionId,
          runtimeHarness: 'kilo',
        },
        attempts: 0,
        dueAt: null,
      });
    });
    const messageId = 'v1_label';
    await expect(stub.send(promptPayload(messageId))).resolves.toEqual({ type: 'ok' });
    expect(await messageStatus(stub, messageId)).toBe('failed');
    expect(await readMessageReason(stub, messageId)).toBe(KILO_V1_RUNTIME_RETIRED_MESSAGE);
    expect(peer.prepareCalls).toEqual([]);
    await expect(
      runInDurableObject(stub, (_instance, state) =>
        state.storage.get<{ update: { runtimeHarness: string } }>('session_runtime_harness')
      )
    ).resolves.toMatchObject({ update: { runtimeHarness: 'kilo' } });
  });

  it('fails only the queued follow-up of a Kilo v1 session and applies its accepted outcome', async () => {
    const sessionId = newSessionId();
    const sandboxId = isolatedSandboxId();
    const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    const peer = new FakeSandboxPeer();
    const registered = registration(sandboxId, sessionId);
    await seedRegistration(stub, registered);
    const now = Date.now();
    await runInDurableObject(stub, async (instance, state) => {
      const metadata = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { userId: SESSION_OWNER_ID, sessionId },
        auth: { kilocodeToken: NATIVE_KILO_TOKEN },
        workspace: { sandboxId, sandboxProvider: 'cloudflare-containers' },
        lifecycle: { version: 1, timestamp: 1 },
      });
      Object.assign(instance, { metadata, route: peer.view('reconnecting') });
      await state.storage.put('session_metadata', metadata);
      await state.storage.put('control_plane_route', peer.view('reconnecting'));
      drizzle(state.storage)
        .insert(controlPlaneMessages)
        .values({
          message_id: 'accepted',
          intent: JSON.stringify(promptPayload('accepted')),
          state: 'accepted',
          created_at: now,
          accepted_at: now,
        })
        .run();
    });
    await evictAllDurableObjects();
    await installPeer(stub, peer);
    await stub.onEvents({
      events: [
        {
          type: 'message.updated',
          properties: {
            info: {
              id: 'msg_v1',
              sessionID: registered.spec.kiloSessionId,
              role: 'assistant',
              time: { created: 1 },
            },
          },
        },
      ],
    });
    peer.prepareView = peer.view('reconnecting');
    const followUp = 'follow_up';
    await expect(stub.send(promptPayload(followUp))).resolves.toEqual({ type: 'ok' });
    expect(await messageStatus(stub, 'accepted')).toBe('running');
    expect(await messageStatus(stub, followUp)).toBe('failed');
    expect(await readMessageReason(stub, followUp)).toBe(KILO_V1_RUNTIME_RETIRED_MESSAGE);
    expect(peer.prepareCalls).toEqual([]);
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'accepted' });
    await waitFor(async () => expect(await messageStatus(stub, 'accepted')).toBe('completed'));
  });

  it('returns the retired-runtime refusal to Sync and Restack without creating work', async () => {
    const sessionId = newSessionId();
    const sandboxId = isolatedSandboxId();
    const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    const peer = new FakeSandboxPeer();
    const registered = registration(sandboxId, sessionId);
    await seedRegistration(stub, registered);
    await installPeer(stub, peer);
    await runInDurableObject(stub, async (instance, state) => {
      const metadata = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: {
          userId: SESSION_OWNER_ID,
          sessionId,
          createdOnPlatform: 'cloud-agent-web',
        },
        auth: {
          kilocodeToken: NATIVE_KILO_TOKEN,
          kiloSessionId: registered.spec.kiloSessionId,
        },
        workspace: {
          sandboxId,
          worktreeId: `worktree_${crypto.randomUUID()}`,
          sandboxProvider: 'cloudflare-containers',
        },
        lifecycle: { version: 1, timestamp: 1 },
      });
      Object.assign(instance, { metadata });
      await state.storage.put('session_metadata', metadata);
      await state.storage.put('session_runtime_harness', {
        update: {
          sessionId: registered.spec.kiloSessionId,
          kiloUserId: SESSION_OWNER_ID,
          cloudAgentSessionId: sessionId,
          runtimeHarness: 'kilo',
        },
        attempts: 0,
        dueAt: null,
      });
    });
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    };
    await expect(stub.syncWorktreeBranch({ baseBranch: 'main' })).resolves.toEqual({
      ok: false,
      code: 'sandbox_not_ready',
      message: KILO_V1_RUNTIME_RETIRED_MESSAGE,
      retryable: true,
    });
    expect(peer.prepareCalls).toEqual([]);
    await expect(
      runInDurableObject(stub, (_instance, state) =>
        state.storage.get<{ update: { runtimeHarness: string } }>('session_runtime_harness')
      )
    ).resolves.toMatchObject({ update: { runtimeHarness: 'kilo' } });
  });

  it('refuses a Kilo v1 prompt while a sibling allocation is live', async () => {
    const sessionId = newSessionId();
    const sandboxId = isolatedSandboxId();
    const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    const peer = new FakeSandboxPeer();
    const registered = registration(sandboxId, sessionId);
    await seedRegistration(stub, registered);
    await installPeer(stub, peer);
    await runInDurableObject(stub, async (instance, state) => {
      const metadata = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { userId: SESSION_OWNER_ID, sessionId },
        auth: { kilocodeToken: NATIVE_KILO_TOKEN },
        workspace: { sandboxId, sandboxProvider: 'cloudflare-containers' },
        lifecycle: { version: 1, timestamp: 1 },
      });
      Object.assign(instance, { metadata, route: peer.view('ready') });
      await state.storage.put('session_metadata', metadata);
      await state.storage.put('control_plane_route', peer.view('ready'));
    });
    await stub.onEvents({
      events: [
        {
          type: 'message.updated',
          properties: {
            info: {
              id: 'msg_live',
              sessionID: registered.spec.kiloSessionId,
              role: 'assistant',
              time: { created: 1 },
            },
          },
        },
      ],
    });
    const messageId = 'v1_ready';
    await expect(stub.send(promptPayload(messageId))).resolves.toEqual({ type: 'ok' });
    expect(await messageStatus(stub, messageId)).toBe('failed');
    expect(await readMessageReason(stub, messageId)).toBe(KILO_V1_RUNTIME_RETIRED_MESSAGE);
    expect(peer.deliverCalls).toEqual([]);
    expect(peer.prepareCalls).toEqual([]);
  });

  it('starts a fresh session without reading session-ingest', async () => {
    const sessionId = newSessionId();
    const sandboxId = isolatedSandboxId();
    const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    const peer = new FakeSandboxPeer();
    const registered = registration(sandboxId, sessionId);
    await seedRegistration(stub, registered);
    await installPeer(stub, peer);
    const ingest = vi.fn(() => {
      throw new Error('A fresh session must not read session-ingest');
    });
    await runInDurableObject(stub, async (instance, state) => {
      const metadata = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { userId: SESSION_OWNER_ID, sessionId },
        auth: { kilocodeToken: NATIVE_KILO_TOKEN },
        workspace: { sandboxId, sandboxProvider: 'cloudflare-containers' },
        lifecycle: { version: 1, timestamp: 1 },
      });
      Object.assign(instance, { metadata });
      await state.storage.put('session_metadata', metadata);
    });
    const messageId = 'v2_prompt';
    await withIngest(
      stub,
      {
        getCloudAgentRootSessionSnapshot: ingest,
        getCloudAgentRootSessionMessages: ingest,
      } as unknown as SessionIngestBinding,
      async () => {
        await expect(stub.send(promptPayload(messageId))).resolves.toEqual({ type: 'ok' });
      }
    );
    expect(await messageStatus(stub, messageId)).toBe('queued');
    expect(peer.prepareCalls).toHaveLength(1);
    expect(ingest).not.toHaveBeenCalled();
  });

  it('refuses an ingest-only Kilo v1 prompt before any Sandbox call and keeps its transcript readable', async () => {
    const sessionId = newSessionId();
    const sandboxId = isolatedSandboxId();
    const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    const peer = new FakeSandboxPeer();
    const registered = registration(sandboxId, sessionId);
    const kiloId = registered.spec.kiloSessionId;
    await seedRegistrationBeforeHydration(stub, registered);
    await installPeer(stub, peer);
    await runInDurableObject(stub, async (instance, state) => {
      const metadata = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { userId: SESSION_OWNER_ID, sessionId },
        auth: { kilocodeToken: NATIVE_KILO_TOKEN },
        workspace: { sandboxId, sandboxProvider: 'cloudflare-containers' },
        lifecycle: { version: 1, timestamp: 1 },
      });
      Object.assign(instance, { metadata });
      await state.storage.put('session_metadata', metadata);
    });
    const messageId = 'ingest_only_v1';
    await withIngest(
      stub,
      v1RootIngest({ sessionId, kiloSessionId: kiloId, state: { up: true } }),
      async () => {
        await expect(stub.send(promptPayload(messageId))).resolves.toEqual({ type: 'ok' });
      }
    );
    expect(await messageStatus(stub, messageId)).toBe('failed');
    expect(await readMessageReason(stub, messageId)).toBe(KILO_V1_RUNTIME_RETIRED_MESSAGE);
    expect(peer.prepareCalls).toEqual([]);
    expect(peer.deliverCalls).toEqual([]);
    // The hydrated v1 transcript stays readable and the v2 reader never wins.
    await expect(stub.getSessionMessagesPage()).resolves.toMatchObject({
      source: { version: 'v1' },
      messages: [
        expect.objectContaining({
          info: expect.objectContaining({ id: 'msg_ingest_v1' }),
        }),
      ],
    });
  });

  it('treats a completed root hydration that omitted rows as Kilo v1, not Kilo v2', async () => {
    const sessionId = newSessionId();
    const sandboxId = isolatedSandboxId();
    const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    const peer = new FakeSandboxPeer();
    const registered = registration(sandboxId, sessionId);
    const kiloId = registered.spec.kiloSessionId;
    await seedRegistrationBeforeHydration(stub, registered);
    await installPeer(stub, peer);
    await runInDurableObject(stub, async (instance, state) => {
      const metadata = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { userId: SESSION_OWNER_ID, sessionId },
        auth: { kilocodeToken: NATIVE_KILO_TOKEN },
        workspace: { sandboxId, sandboxProvider: 'cloudflare-containers' },
        lifecycle: { version: 1, timestamp: 1 },
      });
      Object.assign(instance, { metadata });
      await state.storage.put('session_metadata', metadata);
    });
    const messageId = 'ingest_omitted_v1';
    await withIngest(stub, omittedRootIngest({ sessionId, kiloSessionId: kiloId }), async () => {
      await expect(stub.send(promptPayload(messageId))).resolves.toEqual({ type: 'ok' });
    });
    // The omitted row is an ingest message, which is Kilo v1 history: the
    // session is read-only instead of waiting for a verdict that cannot change.
    expect(await messageStatus(stub, messageId)).toBe('failed');
    expect(await readMessageReason(stub, messageId)).toBe(KILO_V1_RUNTIME_RETIRED_MESSAGE);
    expect(peer.prepareCalls).toEqual([]);
    expect(peer.deliverCalls).toEqual([]);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(readHistoryHydration(state.storage)).toMatchObject({
        phase: 'complete',
        omittedItemCount: 1,
      });
    });
  });

  it('fails queued work with the attribution reason when the history verdict never settles', async () => {
    const sessionId = newSessionId();
    const sandboxId = isolatedSandboxId();
    const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    const peer = new FakeSandboxPeer();
    const registered = registration(sandboxId, sessionId);
    const kiloId = registered.spec.kiloSessionId;
    await seedRegistrationBeforeHydration(stub, registered);
    await installPeer(stub, peer);
    await runInDurableObject(stub, async (instance, state) => {
      const metadata = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { userId: SESSION_OWNER_ID, sessionId },
        auth: { kilocodeToken: NATIVE_KILO_TOKEN },
        workspace: { sandboxId, sandboxProvider: 'cloudflare-containers' },
        lifecycle: { version: 1, timestamp: 1 },
      });
      Object.assign(instance, { metadata });
      await state.storage.put('session_metadata', metadata);
    });
    const messageId = 'ingest_undecided_v1';
    const ingest = v1RootIngest({ sessionId, kiloSessionId: kiloId, state: { up: false } });
    await withIngest(stub, ingest, async () => {
      await expect(stub.send(promptPayload(messageId))).resolves.toEqual({ type: 'ok' });
      // An unreadable history is undecided, so no runtime work starts.
      expect(await messageStatus(stub, messageId)).toBe('queued');
      expect(peer.prepareCalls).toEqual([]);
      // Spend the whole bounded recovery window, then run the alarm that ends it.
      const now = Date.now();
      const timers = resolveControlPlaneTimers(
        env as unknown as Record<string, string | undefined>
      ).session;
      const recovery = {
        since: now - timers.transportRecoveryWindowMs - 1,
        dueAt: now - 1,
      };
      await runInDurableObject(stub, async (instance, state) => {
        await state.storage.put('control_plane_transport_recovery_at', recovery);
        Object.assign(instance, { transportRecovery: recovery });
      });
      // The Sandbox answers with no live route, so the pass must prepare.
      peer.prepareView = { state: 'unknown' };
      await runSessionAlarm(stub);
      expect(await messageStatus(stub, messageId)).toBe('failed');
      expect(await readMessageReason(stub, messageId)).toBe(
        KILO_V1_ATTRIBUTION_UNAVAILABLE_MESSAGE
      );
      expect(peer.prepareCalls).toEqual([]);
    });
  });

  it('keeps the prompt queued while ingest is unavailable and refuses it after recovery', async () => {
    const sessionId = newSessionId();
    const sandboxId = isolatedSandboxId();
    const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
    const peer = new FakeSandboxPeer();
    const registered = registration(sandboxId, sessionId);
    const kiloId = registered.spec.kiloSessionId;
    const ingestState = { up: false };
    await seedRegistrationBeforeHydration(stub, registered);
    await installPeer(stub, peer);
    await runInDurableObject(stub, async (instance, state) => {
      const metadata = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { userId: SESSION_OWNER_ID, sessionId },
        auth: { kilocodeToken: NATIVE_KILO_TOKEN },
        workspace: { sandboxId, sandboxProvider: 'cloudflare-containers' },
        lifecycle: { version: 1, timestamp: 1 },
      });
      Object.assign(instance, { metadata });
      await state.storage.put('session_metadata', metadata);
    });
    const messageId = 'ingest_retry_v1';
    const ingest = v1RootIngest({ sessionId, kiloSessionId: kiloId, state: ingestState });
    await withIngest(stub, ingest, async () => {
      await expect(stub.send(promptPayload(messageId))).resolves.toEqual({ type: 'ok' });
    });
    // An unreadable history is not empty history: keep the prompt and start nothing.
    expect(await messageStatus(stub, messageId)).toBe('queued');
    expect(peer.prepareCalls).toEqual([]);
    expect(peer.deliverCalls).toEqual([]);
    ingestState.up = true;
    await withIngest(stub, ingest, async () => {
      await expect(stub.send(promptPayload(messageId))).resolves.toEqual({ type: 'ok' });
    });
    expect(await messageStatus(stub, messageId)).toBe('failed');
    expect(await readMessageReason(stub, messageId)).toBe(KILO_V1_RUNTIME_RETIRED_MESSAGE);
    expect(peer.prepareCalls).toEqual([]);
    expect(peer.deliverCalls).toEqual([]);
  });

  it.each(['prepare', 'deliver', 'recover', 'accepted-only'] as const)(
    'settles persisted accepted Cloudflare runtime work through %s without changing terminal messages',
    async path => {
      const sessionId = newSessionId();
      const sandboxId = isolatedSandboxId();
      const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
      const peer = new FakeSandboxPeer();
      await seedRegistration(stub, registration(sandboxId, sessionId));
      const now = Date.now();
      const rows = (['accepted', 'completed', 'failed', 'cancelled'] as const).map(state => ({
        message_id: state,
        intent: JSON.stringify(promptPayload(state)),
        state,
        created_at: now,
        accepted_at: now,
        settled_at: state === 'accepted' ? null : now,
        reason:
          state === 'failed' ? 'original failure' : state === 'cancelled' ? 'interrupted' : null,
      }));
      await runInDurableObject(stub, async (_instance, state) => {
        await state.storage.put(
          'session_metadata',
          parseSessionMetadata({
            metadataSchemaVersion: 2,
            identity: { userId: SESSION_OWNER_ID, sessionId },
            auth: { kilocodeToken: NATIVE_KILO_TOKEN },
            workspace: { sandboxId, sandboxProvider: 'cloudflare' },
            lifecycle: { version: 1, timestamp: 1 },
          })
        );
        await state.storage.put(
          'control_plane_route',
          path === 'prepare' ? { state: 'unknown' } : peer.view('ready')
        );
        const db = drizzle(state.storage);
        db.insert(controlPlaneMessages).values(rows).run();
        if (path !== 'accepted-only') {
          db.insert(controlPlaneMessages)
            .values({
              message_id: 'queued',
              intent: JSON.stringify(promptPayload('queued')),
              state: 'queued',
              created_at: now,
            })
            .run();
        }
        if (path === 'recover' || path === 'accepted-only') {
          await state.storage.put('control_plane_transport_recovery_at', now - 1);
        }
      });
      await evictAllDurableObjects();
      await installPeer(stub, peer);
      expect(await messageStatus(stub, 'accepted')).toBe('running');
      if (path === 'recover' || path === 'accepted-only') {
        await runSessionAlarm(stub);
      } else {
        await stub.send(promptPayload('queued'));
      }

      expect(await messageStatus(stub, 'accepted')).toBe('failed');
      expect(await readMessageReason(stub, 'accepted')).toBe(CLOUDFLARE_RUNTIME_RETIRED_MESSAGE);
      const settled = await runInDurableObject(stub, (_instance, state) =>
        drizzle(state.storage).select().from(controlPlaneMessages).all()
      );
      expect(settled.find(row => row.message_id === 'accepted')).toMatchObject({
        state: 'failed',
        accepted_at: now,
        settled_at: expect.any(Number),
        reason: CLOUDFLARE_RUNTIME_RETIRED_MESSAGE,
      });
      for (const row of rows.filter(row => row.state !== 'accepted')) {
        expect(settled.find(stored => stored.message_id === row.message_id)).toMatchObject(row);
      }
      if (path !== 'accepted-only') {
        expect(await messageStatus(stub, 'queued')).toBe('failed');
        expect(await readMessageReason(stub, 'queued')).toBe(CLOUDFLARE_RUNTIME_RETIRED_MESSAGE);
      }
      expect(await readAlarm(stub)).toBeNull();
      expect(peer.prepareCalls).toEqual([]);
      expect(peer.deliverCalls).toEqual([]);
      expect(peer.statusCalls).toEqual([]);
      await expect(stub.stop()).resolves.toEqual({ interrupted: false });
      expect(peer.abortCalls).toEqual([sessionId]);
      await runSessionAlarm(stub);
      await expect(
        runInDurableObject(stub, (_instance, state) =>
          drizzle(state.storage).select().from(controlPlaneMessages).all()
        )
      ).resolves.toEqual(settled);
    }
  );
});

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const sandboxes = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace }).SANDBOX_CONTROL;
const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

let sequence = 0;
function unique(prefix: string): string {
  sequence += 1;
  return `${prefix}_${sequence}`;
}
function isolatedSandboxId(): string {
  return `ses-${unique('a')
    .replace(/[^0-9a-f]/g, '0')
    .padEnd(48, '0')}`;
}
function newSessionId(): string {
  return `workspace_${crypto.randomUUID()}`;
}

function kiloSessionId(): string {
  // `containedKiloSessionIdSchema` requires exactly 26 alphanumerics.
  return `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
}

function routeSpec(sessionId: string): ControlPlaneRouteSpec {
  return {
    sessionId,
    kiloSessionId: kiloSessionId(),
    directory: `/workspace/${sessionId}`,
    attemptId: `${sessionId}-requested`,
  };
}

function registration(sandboxId: string, sessionId: string) {
  const kiloId = kiloSessionId();
  registeredKiloSessions.set(sessionId, kiloId);
  return {
    sandboxId,
    spec: { ...routeSpec(sessionId), kiloSessionId: kiloId },
    credentials: {
      userId: SESSION_OWNER_ID,
      kiloSessionId: kiloId,
      kiloToken: NATIVE_KILO_TOKEN,
      orgId: 'org_123',
      repository: { type: 'github' as const, repo: 'acme/widgets' },
      scopeId: sessionId,
    },
  };
}

function promptPayload(messageId: string, prompt = 'hello'): ControlPlanePromptPayload {
  return {
    messageId,
    turn: { type: 'prompt', prompt },
    agent: { mode: 'code', model: 'test/model' },
  };
}

/**
 * A session-ingest double for one Kilo v1 root transcript. It fails like an
 * unavailable service while `state.up` is false, so a test can recover it.
 */
function v1RootIngest(input: {
  sessionId: string;
  kiloSessionId: string;
  state: { up: boolean };
}): SessionIngestBinding {
  const unavailable = () => new Error('session-ingest is unavailable');
  return {
    getCloudAgentRootSessionSnapshot: async () => {
      if (!input.state.up) throw unavailable();
      return {
        kiloSessionId: input.kiloSessionId,
        cloudAgentSessionId: input.sessionId,
        snapshot: {
          kind: 'value',
          info: {
            id: input.kiloSessionId,
            slug: 'legacy',
            projectID: 'project',
            directory: '/workspace/legacy',
            title: 'Legacy transcript',
            version: '1',
            time: { created: 1, updated: 2 },
          },
          byteLength: 1,
        },
      };
    },
    getCloudAgentRootSessionMessages: async () => {
      if (!input.state.up) throw unavailable();
      return {
        kiloSessionId: input.kiloSessionId,
        cloudAgentSessionId: input.sessionId,
        history: {
          messages: [
            {
              info: {
                id: 'msg_ingest_v1',
                sessionID: input.kiloSessionId,
                role: 'user' as const,
                time: { created: 1 },
                agent: 'code',
                model: { providerID: 'kilo', modelID: 'test/model' },
              },
              parts: [
                {
                  id: 'prt_ingest_v1',
                  sessionID: input.kiloSessionId,
                  messageID: 'msg_ingest_v1',
                  type: 'text',
                  text: 'An earlier prompt',
                },
              ],
            },
          ],
          nextCursor: null,
          omittedItemCount: 0,
        },
      };
    },
  } as unknown as SessionIngestBinding;
}

/**
 * A session-ingest double whose root history omits one row and returns no
 * messages, like a page whose only message is larger than the frame cap.
 */
function omittedRootIngest(input: {
  sessionId: string;
  kiloSessionId: string;
}): SessionIngestBinding {
  return {
    getCloudAgentRootSessionSnapshot: async () => ({
      kiloSessionId: input.kiloSessionId,
      cloudAgentSessionId: input.sessionId,
      snapshot: {
        kind: 'value',
        info: {
          id: input.kiloSessionId,
          slug: 'legacy',
          projectID: 'project',
          directory: '/workspace/legacy',
          title: 'Legacy transcript',
          version: '1',
          time: { created: 1, updated: 2 },
        },
        byteLength: 1,
      },
    }),
    getCloudAgentRootSessionMessages: async () => ({
      kiloSessionId: input.kiloSessionId,
      cloudAgentSessionId: input.sessionId,
      history: { messages: [], nextCursor: null, omittedItemCount: 1 },
    }),
  } as unknown as SessionIngestBinding;
}

async function installPeer(stub: DurableObjectStub<SandboxSessionV2>, peer: FakeSandboxPeer) {
  await runInDurableObject(stub, instance => {
    instance.sandboxPeerFor = () => peer;
  });
}

/**
 * Answers the session's ingest reads with `ingest` for the duration of `work`.
 * The Workers-runtime env object is shared by every Durable Object in this
 * test file, so the double must not outlive the test that needs it.
 */
async function withIngest(
  stub: DurableObjectStub<SandboxSessionV2>,
  ingest: SessionIngestBinding,
  work: () => Promise<void>
): Promise<void> {
  await runInDurableObject(stub, instance => {
    instance.env.SESSION_INGEST = ingest;
  });
  try {
    await work();
  } finally {
    await runInDurableObject(stub, instance => {
      delete (instance.env as { SESSION_INGEST?: unknown }).SESSION_INGEST;
    });
  }
}

async function readAlarm(stub: DurableObjectStub<SandboxSessionV2>): Promise<number | null> {
  return runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
}

async function runSessionAlarm(stub: DurableObjectStub<SandboxSessionV2>): Promise<void> {
  await runInDurableObject(stub, instance => instance.alarm());
}

async function setMessageTimes(
  stub: DurableObjectStub<SandboxSessionV2>,
  messageId: string,
  patch: { created_at?: number; accepted_at?: number }
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    await db
      .update(controlPlaneMessages)
      .set(patch)
      .where(eq(controlPlaneMessages.message_id, messageId));
  });
}

async function setGrantExpiry(
  stub: DurableObjectStub<SandboxControlV2>,
  sessionId: string,
  expiresAt: number
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    const rows = await db.select().from(routesTable).where(eq(routesTable.session_id, sessionId));
    const id = rows[0]?.grant;
    if (id == null) throw new Error('missing scope reference');
    const grant = readScopeGrant(db, id);
    await db
      .update(scopeGrants)
      .set({ grant: JSON.stringify({ ...grant, expiresAt }) })
      .where(eq(scopeGrants.id, id));
  });
}

async function readGrantAlias(
  stub: DurableObjectStub<SandboxControlV2>,
  sessionId: string
): Promise<string | null> {
  return runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    const rows = await db.select().from(routesTable).where(eq(routesTable.session_id, sessionId));
    const id = rows[0]?.grant;
    return id == null ? null : (readScopeGrant(db, id)?.kilo.alias ?? null);
  });
}

async function readMessageReason(
  stub: DurableObjectStub<SandboxSessionV2>,
  messageId: string
): Promise<string | null> {
  return runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    const rows = await db
      .select()
      .from(controlPlaneMessages)
      .where(eq(controlPlaneMessages.message_id, messageId));
    return rows[0]?.reason ?? null;
  });
}

async function messageStatus(
  stub: DurableObjectStub<SandboxSessionV2>,
  messageId: string
): Promise<string | null> {
  const result: MessageResultRPCResponse = await stub.getMessageResult(messageId);
  return result.type === 'found' ? result.result.status : null;
}

type StreamMessage = { streamEventType: string; data: unknown; eventId: number };
type StreamSocket = {
  socket: WebSocket;
  messages: StreamMessage[];
  next: (timeoutMs?: number) => Promise<StreamMessage | null>;
  close: () => void;
};

async function connectStream(sessionId: string): Promise<StreamSocket> {
  const response = await SELF.fetch(
    `http://worker.test/stream-v2?sessionId=${encodeURIComponent(sessionId)}`,
    { headers: { Upgrade: 'websocket' } }
  );
  if (response.status !== 101 || !response.webSocket) {
    throw new Error(`Unexpected stream upgrade: ${response.status}`);
  }
  const socket = response.webSocket;
  socket.accept();
  const messages: StreamMessage[] = [];
  const waiters: Array<(message: StreamMessage | null) => void> = [];
  socket.addEventListener('message', event => {
    const text = typeof event.data === 'string' ? event.data : String(event.data);
    let parsed: StreamMessage;
    try {
      const raw = JSON.parse(text) as { streamEventType: string; data: unknown; eventId: number };
      parsed = { streamEventType: raw.streamEventType, data: raw.data, eventId: raw.eventId };
    } catch {
      return;
    }
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else messages.push(parsed);
  });
  return {
    socket,
    messages,
    next: (timeoutMs = 3_000) => {
      const queued = messages.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise(resolve => {
        const waiter = (message: StreamMessage | null) => {
          clearTimeout(timer);
          resolve(message);
        };
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          resolve(null);
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    close: () => socket.close(),
  };
}

async function waitForStreamEvent(
  stream: StreamSocket,
  streamEventType: string
): Promise<StreamMessage> {
  for (;;) {
    const message = await stream.next();
    if (message === null) throw new Error(`Stream never delivered ${streamEventType}`);
    if (message.streamEventType === streamEventType) return message;
  }
}

/** Read live messages until the socket is quiet, then return what arrived. */
async function drainStream(stream: StreamSocket): Promise<StreamMessage[]> {
  const collected: StreamMessage[] = [];
  for (;;) {
    const message = await stream.next(500);
    if (message === null) return collected;
    collected.push(message);
  }
}

type PreparingRowData = {
  version?: number;
  action?: string;
  attemptId?: string;
  triggerMessageId?: string;
  revision?: number;
  step?: string;
  stepId?: string;
  parentStepId?: string;
  label?: string;
  command?: string;
  commandIndex?: number;
  commandCount?: number;
  safeError?: string;
  attempt?: { id?: string; status?: string; triggerMessageId?: string };
  stepSnapshot?: { id?: string; key?: string; status?: string };
};

/** The `preparing` rows delivered on a stream, in arrival order. */
function preparingRows(messages: StreamMessage[]): PreparingRowData[] {
  return messages
    .filter(message => message.streamEventType === 'preparing')
    .map(message => message.data as PreparingRowData);
}

// --- fake sandbox provider (both real V2 DOs) --------------------------------

type FakeProvider = {
  adapter: ProviderAdapter;
  createCalls: number;
  refs: string[];
  launchEnvs: Record<string, string>[];
  stopCalls: (string | null)[];
  failure?: unknown;
  launchFailure?: NativeStartupProbeTimeoutError;
};

function createFakeProvider(): FakeProvider {
  const provider: FakeProvider = {
    adapter: null as unknown as ProviderAdapter,
    createCalls: 0,
    refs: [],
    launchEnvs: [],
    stopCalls: [],
  };
  provider.adapter = {
    async ensureBillingAdmission() {},
    async create(intent: ProviderCreateIntent) {
      provider.createCalls += 1;
      if (provider.failure !== undefined) throw provider.failure;
      const ref = `mem_${intent.intentId}`;
      provider.refs.push(ref);
      return { providerRef: ref };
    },
    async launch(_ref, { env: launchEnv }) {
      if (provider.launchFailure !== undefined) throw provider.launchFailure;
      provider.launchEnvs.push({ ...launchEnv });
      return { startSource: 'image' as const };
    },
    async observe(ref) {
      return { status: 'active', ...(ref === null ? {} : { providerRef: ref }) };
    },
    async stop(ref) {
      provider.stopCalls.push(ref);
      return 'terminal' as StopResult;
    },
    async ensureLeaseAtLeast() {},
    async logs() {
      return '';
    },
  };
  return provider;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe('SandboxSessionV2 message reducer', () => {
  it('keeps queued admission idempotent and terminal ids final', () => {
    const intent = promptPayload('m1');
    const first = queueMessage([], intent, 1);
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]?.state).toBe('queued');
    const replay = queueMessage(first.messages, intent, 2);
    expect(replay.changed).toHaveLength(0);
    expect(replay.messages).toHaveLength(1);
    const settled = settleMessages(replay.messages, ['m1'], 'completed', undefined, 3);
    const late = queueMessage(settled.messages, intent, 4);
    expect(late.changed).toHaveLength(0);
    expect(late.messages[0]?.state).toBe('completed');
  });

  it('settles only accepted messages up to lastMessageId', () => {
    let state = queueMessage([], promptPayload('m1'), 1).messages;
    state = queueMessage(state, promptPayload('m2'), 2).messages;
    state = acceptMessages(state, ['m1', 'm2'], 3).messages;
    const settled = settleAcceptedUpTo(state, 'm1', 'completed', undefined, 4);
    expect(settled.messages.map(message => message.state)).toEqual(['completed', 'accepted']);
  });

  it('ignores an outcome naming a message that is not accepted', () => {
    let state = queueMessage([], promptPayload('m1'), 1).messages;
    state = queueMessage(state, promptPayload('m2'), 2).messages;
    state = acceptMessages(state, ['m2'], 3).messages;
    state = settleMessages(state, ['m1'], 'cancelled', 'interrupted', 4).messages;
    const late = settleAcceptedUpTo(state, 'm1', 'cancelled', 'interrupted', 5);
    expect(late.changed).toHaveLength(0);
    expect(late.messages.map(message => message.state)).toEqual(['cancelled', 'accepted']);
  });
});

describe('SandboxSessionV2 message flow (fake sandbox peer)', () => {
  async function setup(): Promise<{
    sessionId: string;
    stub: DurableObjectStub<SandboxSessionV2>;
    peer: FakeSandboxPeer;
  }> {
    const sessionId = newSessionId();
    const sandboxId = unique('sbx__session_v2');
    const stub = sessions.getByName(sessionId);
    const peer = new FakeSandboxPeer();
    await seedRegistration(stub, registration(sandboxId, sessionId));
    await installPeer(stub, peer);
    return { sessionId, stub, peer };
  }

  it('queues on send and accepts when ready delivers', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    expect(await readAlarm(stub)).not.toBeNull();

    peer.prepareView = peer.view('ready');
    await stub.onRoute({ state: 'ready', attemptId: peer.attemptId });
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    expect(peer.deliverCalls).toHaveLength(1);
    expect(peer.deliverCalls[0]?.messages).toHaveLength(1);
  });

  it('records the alarm write with the object and the chosen instant', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    const scheduled = vi.spyOn(logger, 'withFields');

    await stub.send(promptPayload('m1'));

    const armed = await readAlarm(stub);
    expect(armed).not.toBeNull();
    const lines = scheduled.mock.calls
      .map(([fields]) => fields)
      .filter(fields => fields.diagnosticEvent === 'alarm_schedule');
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.at(-1)).toMatchObject({
      entrypoint: 'SandboxSession',
      objectName: sessionId,
      source: 'arm',
      alarmAt: armed,
    });
  });

  it('accepts a control send within the queued bound', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');

    await expect(stub.send(promptPayload('m1'))).resolves.toEqual({ type: 'ok' });
    expect(await messageStatus(stub, 'm1')).toBe('queued');
  });

  it('refuses a control send over the queued bound and keeps the queued messages', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');

    for (let index = 0; index < QUEUED_MESSAGE_LIMIT; index += 1) {
      await expect(stub.send(promptPayload(`m${index}`))).resolves.toEqual({ type: 'ok' });
    }
    await expect(stub.send(promptPayload('overflow'))).resolves.toEqual({ type: 'queue-full' });

    for (let index = 0; index < QUEUED_MESSAGE_LIMIT; index += 1) {
      expect(await messageStatus(stub, `m${index}`)).toBe('queued');
    }
    expect(await messageStatus(stub, 'overflow')).toBeNull();
  });

  it('retries delivery on the next route notification after a not_ready write', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    peer.deliverResults = ['not_ready', 'sent'];
    await stub.send(promptPayload('m1'));
    // The ready view after `not_ready` is stored, not re-delivered from `send`.
    expect(peer.deliverCalls).toHaveLength(1);
    expect(await messageStatus(stub, 'm1')).toBe('queued');

    await stub.onRoute({ state: 'ready', attemptId: peer.attemptId });
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    expect(peer.deliverCalls).toHaveLength(2);
    expect(peer.prepareCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('delivers a new message after a lost ready notification without waiting for the backstop', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    // Delivered straight from the prepare view; the remaining alarm is the
    // accepted no-outcome backstop, not a wait for route readiness.
    expect(await messageStatus(stub, 'm1')).toBe('running');
    expect(peer.deliverCalls).toHaveLength(1);
  });

  it('joins a follow-up message to the outcome boundary', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm2' });
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('completed'));
    expect(await messageStatus(stub, 'm2')).toBe('completed');
    expect(await readAlarm(stub)).toBeNull();
  });

  it('leaves a later accepted message untouched by an earlier outcome boundary', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' });
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('completed'));
    expect(await messageStatus(stub, 'm2')).toBe('running');
  });

  it('fails queued and accepted messages on a failed route', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));

    peer.prepareView = peer.view('preparing');
    await stub.onRoute({ state: 'preparing', attemptId: peer.attemptId });
    await stub.send(promptPayload('m2'));
    expect(await messageStatus(stub, 'm2')).toBe('queued');

    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    };
    await stub.onRoute({
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    });
    expect(await messageStatus(stub, 'm1')).toBe('failed');
    expect(await messageStatus(stub, 'm2')).toBe('failed');
    expect(await readAlarm(stub)).toBeNull();
  });

  it.each(['connection_lost', 'billing_blocked'] as const)(
    'fails accepted and re-prepares queued messages on a %s lost route',
    async reason => {
      const { stub, peer } = await setup();
      peer.prepareView = peer.view('ready');
      await stub.send(promptPayload('m1'));
      await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));

      peer.prepareView = peer.view('preparing');
      await stub.onRoute({ state: 'preparing', attemptId: peer.attemptId });
      await stub.send(promptPayload('m2'));
      const preparesBefore = peer.prepareCalls.length;

      const oldAttempt = peer.attemptId;
      peer.status = async input => ({
        sessionId: input.sessionId,
        view: { state: 'unknown' },
        workspacePreparing: false,
        workspaceStopEpoch: 0,
        workspaceStopAt: 0,
      });
      peer.attemptId = crypto.randomUUID();
      peer.prepareView = peer.view('preparing');
      const billingFailure =
        reason === 'billing_blocked'
          ? {
              code: 'INSUFFICIENT_CREDITS' as const,
              payer: { type: 'user' as const, id: SESSION_OWNER_ID },
              retryable: true,
              remainingMicrodollars: 4_000_000,
              minimumRequiredMicrodollars: 5_000_000,
            }
          : undefined;
      await stub.onRoute({ state: 'lost', attemptId: oldAttempt, reason, billingFailure });
      expect(await messageStatus(stub, 'm1')).toBe('failed');
      expect(await messageStatus(stub, 'm2')).toBe('queued');
      expect(peer.prepareCalls.length).toBeGreaterThan(preparesBefore);
      const saved = await runInDurableObject(stub, async (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        const [message] = await db
          .select()
          .from(controlPlaneMessages)
          .where(eq(controlPlaneMessages.message_id, 'm1'));
        return message;
      });
      expect(saved.reason).toBe(reason);
      expect(
        saved.billing_failure === null ? undefined : JSON.parse(saved.billing_failure)
      ).toEqual(billingFailure);
    }
  );

  it.each(['failed', 'lost'] as const)(
    'persists and replays billing details from a %s route, then recovers',
    async state => {
      const { stub, peer } = await setup();
      peer.prepareView = peer.view(state === 'lost' ? 'ready' : 'preparing');
      await stub.send(promptPayload('billing-message'));
      if (state === 'lost')
        await waitFor(async () =>
          expect(await messageStatus(stub, 'billing-message')).toBe('running')
        );
      const billingFailure = {
        code: 'INSUFFICIENT_CREDITS' as const,
        payer: { type: 'user' as const, id: SESSION_OWNER_ID },
        retryable: true,
        remainingMicrodollars: 4_000_000,
        minimumRequiredMicrodollars: 5_000_000,
      };
      if (state === 'failed')
        peer.prepareView = {
          state,
          attemptId: peer.attemptId,
          reason: 'billing_blocked',
          billingFailure,
        };
      await stub.onRoute({
        state,
        attemptId: peer.attemptId,
        reason: 'billing_blocked',
        billingFailure,
      });
      expect(await messageStatus(stub, 'billing-message')).toBe('failed');
      expect(await readMessageReason(stub, 'billing-message')).toBe('billing_blocked');
      await evictAllDurableObjects();
      await installPeer(stub, peer);
      const saved = await runInDurableObject(stub, async (_instance, durableState) => {
        const db = drizzle(durableState.storage, { logger: false });
        const [message] = await db
          .select()
          .from(controlPlaneMessages)
          .where(eq(controlPlaneMessages.message_id, 'billing-message'));
        const terminal = await db
          .select()
          .from(events)
          .where(eq(events.stream_event_type, 'cloud.message.failed'));
        return { message, terminal };
      });
      expect(JSON.parse(saved.message.billing_failure ?? 'null')).toEqual(billingFailure);
      expect(saved.terminal.map(event => JSON.parse(event.payload))).toContainEqual(
        expect.objectContaining({
          messageId: 'billing-message',
          reason: 'billing_blocked',
          billingFailure,
        })
      );

      peer.attemptId = crypto.randomUUID();
      peer.prepareView = peer.view('ready');
      await stub.send(promptPayload('recovered-message'));
      await waitFor(async () =>
        expect(await messageStatus(stub, 'recovered-message')).toBe('running')
      );
      expect(await messageStatus(stub, 'billing-message')).toBe('failed');
    }
  );

  it('fails a queued message on the backstop and clears the alarm', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    expect(await readAlarm(stub)).not.toBeNull();
    await setMessageTimes(stub, 'm1', { created_at: Date.now() - QUEUED_BACKSTOP_MS - 1 });

    await runSessionAlarm(stub);
    expect(await messageStatus(stub, 'm1')).toBe('failed');
    expect(await readAlarm(stub)).toBeNull();
  });

  it('fails an accepted message on the backstop', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await setMessageTimes(stub, 'm1', { accepted_at: Date.now() - ACCEPTED_BACKSTOP_MS - 1 });

    await runSessionAlarm(stub);
    expect(await messageStatus(stub, 'm1')).toBe('failed');
    expect(await readAlarm(stub)).toBeNull();
  });

  it('stops the whole workspace when its preparation is cancelled', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    expect(await readAlarm(stub)).not.toBeNull();

    await stub.stop();
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
    expect(await readAlarm(stub)).toBeNull();
    expect(peer.cancelWorkspaceCalls).toEqual([{ sessionId, requestedAt: expect.any(Number) }]);
    expect(peer.abortCalls).toEqual([]);
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'unknown' },
    });
  });

  it('stops the workspace from a ready chat when a sibling is preparing', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    peer.workspacePreparing = true;

    await expect(stub.stop()).resolves.toEqual({ interrupted: true });

    expect(peer.cancelWorkspaceCalls).toEqual([{ sessionId, requestedAt: expect.any(Number) }]);
    expect(peer.abortCalls).toEqual([]);
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
  });

  it('ignores a duplicate workspace stop notification after a later message', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const requestedAt = Date.now();
    await stub.stop();
    const stopEpoch = peer.stopEpoch;

    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    await stub.onWorkspaceStopped({ stopEpoch, requestedAt, attemptId: peer.attemptId });
    expect(await messageStatus(stub, 'm2')).toBe('running');
  });

  it('does not cancel a message created after an older stop notification', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));

    await stub.onWorkspaceStopped({
      stopEpoch: 1,
      requestedAt: Date.now() - 5_000,
      attemptId: peer.attemptId,
    });

    expect(await messageStatus(stub, 'm1')).not.toBe('interrupted');
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'preparing' },
    });
  });

  it('closes an interrupted preparation as cancelled in the session history', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const attemptId = peer.attemptId;
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId });

    await stub.stop();

    const messages = await drainStream(stream);
    const rows = preparingRows(messages);
    expect(rows.find(row => row.action === 'attempt_failed')).toMatchObject({
      attemptId,
      safeError: 'preparation_cancelled',
    });
    expect(rows.some(row => row.action === 'attempt_completed')).toBe(false);
    expect(
      messages.some(
        message =>
          message.streamEventType === 'cloud.status' &&
          (message.data as { cloudStatus?: { message?: string } }).cloudStatus?.message ===
            'preparation_cancelled'
      )
    ).toBe(true);
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
    stream.close();
  });

  it('lets a new message restart after a workspace stop with the current epoch', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.stop();
    const stopEpoch = peer.stopEpoch;

    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    expect(peer.prepareCalls.at(-1)).toMatchObject({ stopEpoch });
    expect(peer.prepareCalls.at(-1)?.intentAt).toEqual(expect.any(Number));
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
  });

  it('does not fence a newer preparation when a delayed stop names the old attempt', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const stopAt = Date.now();
    await new Promise(resolve => setTimeout(resolve, 5));

    peer.attemptId = 'attempt-B';
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    await stub.onWorkspaceStopped({
      stopEpoch: 1,
      requestedAt: stopAt,
      attemptId: 'attempt-A',
    });

    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
    expect(await messageStatus(stub, 'm2')).toBe('running');
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'ready', attemptId: 'attempt-B' },
    });

    await stub.send(promptPayload('m3'));
    await waitFor(async () => expect(await messageStatus(stub, 'm3')).toBe('running'));
  });

  it('continues a newer Stop after reconciling a missed workspace stop', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.stop();
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');

    const reconcileAt = Date.now() - 1;
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m2'));
    peer.stopEpoch = 2;
    peer.stopAt = reconcileAt;

    await stub.stop();

    expect(peer.cancelWorkspaceCalls).toHaveLength(2);
    expect(await messageStatus(stub, 'm2')).toBe('interrupted');
  });

  it('issues a fresh Stop when a concurrent Stop completes during the status read', async () => {
    const { stub, peer, sessionId } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    let concurrentStopAt = 0;
    peer.status = async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
      concurrentStopAt = Date.now();
      peer.stopEpoch = 1;
      peer.stopAt = concurrentStopAt;
      peer.workspacePreparing = true;
      return {
        sessionId,
        view: { state: 'unknown' },
        workspacePreparing: true,
        workspaceStopEpoch: 1,
        workspaceStopAt: concurrentStopAt,
      };
    };

    await expect(stub.stop()).resolves.toEqual({ interrupted: true });

    expect(peer.cancelWorkspaceCalls).toHaveLength(1);
    expect(peer.cancelWorkspaceCalls[0]?.requestedAt).toBeGreaterThan(concurrentStopAt);
    expect(peer.stopEpoch).toBe(2);
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
  });

  it('re-prepares newer work after a refused stale preparation', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const stopAt = Date.now();
    await new Promise(resolve => setTimeout(resolve, 5));
    peer.stopEpoch = 1;
    peer.stopAt = stopAt;
    peer.prepareViews.push({ state: 'unknown', stopEpoch: 1, stopAt }, peer.view('ready'));

    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
  });

  it('recovers queued work when a stale route frame meets an unknown route', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.stop();

    peer.prepareError = new Error('unreachable');
    await stub.send(promptPayload('m2'));
    peer.prepareError = null;
    peer.prepareView = { state: 'unknown' };
    peer.prepareViews.push(peer.view('ready'));

    await stub.onRoute({ state: 'ready', attemptId: 'stale-attempt' });
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));
  });

  it.each(['running', 'queued'] as const)(
    'reconciles a dropped workspace stop before failing due %s work',
    async state => {
      const { stub, peer } = await setup();
      peer.prepareView = peer.view(state === 'running' ? 'ready' : 'preparing');
      await stub.send(promptPayload('m1'));
      expect(await messageStatus(stub, 'm1')).toBe(state);
      peer.stopEpoch = 1;
      peer.stopAt = Date.now();
      await setMessageTimes(stub, 'm1', {
        ...(state === 'running'
          ? { accepted_at: Date.now() - ACCEPTED_BACKSTOP_MS - 1 }
          : { created_at: Date.now() - QUEUED_BACKSTOP_MS - 1 }),
      });

      await runSessionAlarm(stub);

      expect(await messageStatus(stub, 'm1')).toBe('interrupted');
      await expect(stub.getSession()).resolves.toMatchObject({
        type: 'found',
        route: { state: 'unknown' },
      });
    }
  );

  it('settles a stale prepare refused by a newer workspace stop epoch', async () => {
    const { stub, peer } = await setup();
    peer.stopEpoch = 3;
    peer.prepareViews.push({ state: 'unknown', stopEpoch: 4 });
    await stub.send(promptPayload('m1'));

    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'unknown' },
    });

    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m2'));
    expect(peer.prepareCalls.at(-1)).toMatchObject({ stopEpoch: 4 });
  });

  it('settles a sibling chat from the workspace stop notification without retrying', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const preparesBefore = peer.prepareCalls.length;

    await stub.onWorkspaceStopped({
      stopEpoch: 7,
      requestedAt: Date.now(),
      attemptId: peer.attemptId,
    });

    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'unknown' },
    });
    expect(peer.prepareCalls).toHaveLength(preparesBefore);
    expect(await readAlarm(stub)).toBeNull();

    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m2'));
    expect(peer.prepareCalls.at(-1)).toMatchObject({ stopEpoch: 7 });
  });

  it.each([
    { stopEpoch: 1.5 },
    { requestedAt: -1 },
    { attemptId: '' },
    { attemptId: 'a'.repeat(129) },
  ])('rejects malformed workspace stop notifications: %j', async invalid => {
    const { stub, peer } = await setup();
    await stub.send(promptPayload('m1'));

    await runInDurableObject(stub, async instance => {
      await expect(
        instance.onWorkspaceStopped({
          stopEpoch: 1,
          requestedAt: Date.now(),
          attemptId: peer.attemptId,
          ...invalid,
        })
      ).rejects.toThrow();
    });

    expect(await messageStatus(stub, 'm1')).toBe('queued');
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'preparing', attemptId: peer.attemptId },
    });
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.get('control_plane_workspace_stop_state')
      )
    ).toBeUndefined();
  });

  it('aborts the live route on stop when no message is queued or accepted', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' });
    expect(await messageStatus(stub, 'm1')).toBe('completed');
    const preparesBefore = peer.prepareCalls.length;

    await expect(stub.stop()).resolves.toEqual({ interrupted: false });

    expect(peer.abortCalls).toEqual([sessionId]);
    expect(await messageStatus(stub, 'm1')).toBe('completed');
    expect(peer.prepareCalls).toHaveLength(preparesBefore);
  });

  it('cancels a queued message without touching an accepted one', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    peer.prepareView = peer.view('preparing');
    await stub.onRoute({ state: 'preparing', attemptId: peer.attemptId });
    await stub.send(promptPayload('m2'));

    await expect(stub.cancelQueuedMessage('m2')).resolves.toEqual({ dropped: true });
    expect(await messageStatus(stub, 'm2')).toBe('interrupted');
    expect(await messageStatus(stub, 'm1')).toBe('running');
  });

  it('ignores a late outcome for a terminal message and keeps a newer accepted one', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.stop();
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');

    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    await stub.onOutcome({ sessionId, status: 'cancelled', lastMessageId: 'm1' });
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
    expect(await messageStatus(stub, 'm2')).toBe('running');
  });

  it('ignores a failed notification for an old attempt and only fails the current one', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const staleAttemptId = peer.attemptId;

    peer.attemptId = crypto.randomUUID();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m2'));

    await stub.onRoute({
      state: 'failed',
      attemptId: staleAttemptId,
      reason: 'workspace_setup_failed',
    });
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    expect(await messageStatus(stub, 'm2')).toBe('queued');

    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    };
    await stub.onRoute({
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    });
    expect(await messageStatus(stub, 'm2')).toBe('failed');
  });

  it('delivers all queued messages together once the route becomes ready', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.send(promptPayload('m2'));
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    expect(await messageStatus(stub, 'm2')).toBe('queued');

    peer.prepareView = peer.view('ready');
    await stub.onRoute({ state: 'ready', attemptId: peer.attemptId });
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));
    expect(await messageStatus(stub, 'm1')).toBe('running');
    expect(peer.deliverCalls).toHaveLength(1);
    expect(peer.deliverCalls[0]?.messages.map(message => message.messageId)).toEqual(['m1', 'm2']);
  });

  it('keeps queued intent when deliver outlives the 2 s transport deadline', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    peer.deliverDelayMs = 2_500;

    const started = Date.now();
    await stub.send(promptPayload('m1'));

    expect(Date.now() - started).toBeGreaterThanOrEqual(2_000);
    expect(Date.now() - started).toBeLessThan(2_400);
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    expect(peer.deliverCalls).toHaveLength(1);
  });

  it('keeps the stored route view and an open preparation row when prepare fails', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });
    const attemptId = peer.attemptId;

    peer.prepareError = new Error('sandbox control unreachable');
    await stub.send(promptPayload('m2'));

    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'preparing', attemptId },
    });
    // A transport failure is no information: the open row is neither advanced
    // nor closed by it.
    const rows = preparingRows(await drainStream(stream));
    expect(rows.filter(row => row.action === 'attempt_started')).toHaveLength(1);
    expect(
      rows.some(row => row.action === 'attempt_completed' || row.action === 'attempt_failed')
    ).toBe(false);
    stream.close();
  });

  it('opens exactly one preparing row that advances with the route step', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });
    await stub.onRoute({ state: 'preparing', step: 'setup', attemptId: peer.attemptId });

    const rows = preparingRows(await drainStream(stream));
    const started = rows.filter(row => row.action === 'attempt_started');
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      version: 2,
      attemptId: peer.attemptId,
      triggerMessageId: 'm1',
    });
    // The step advances in place; the same attempt never opens a second row.
    expect(rows.filter(row => row.action === 'step_started').map(row => row.step)).toEqual([
      'workspace_setup',
      'cloning',
      'setup_commands',
    ]);
    stream.close();
  });

  it('closes the preparing row as failed when the route fails', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    };
    await stub.onRoute({
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    });

    const rows = preparingRows(await drainStream(stream));
    expect(rows.find(row => row.action === 'attempt_failed')).toMatchObject({
      attemptId: peer.attemptId,
      step: 'failed',
      safeError: 'workspace_setup_failed',
    });
    expect(rows.some(row => row.action === 'attempt_completed')).toBe(false);
    stream.close();
  });

  it('settles a credential upgrade failure with recoverable guidance', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });

    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'credential_upgrade_required',
    };
    await stub.onRoute({
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'credential_upgrade_required',
    });

    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('failed'));
    expect(await readMessageReason(stub, 'm1')).toBe('credential_upgrade_required');
    const stream = await connectStream(sessionId);
    const replayed = await drainStream(stream);
    expect(
      replayed.find(message => message.streamEventType === 'cloud.message.failed')?.data
    ).toMatchObject({
      messageId: 'm1',
      status: 'failed',
      reason: 'credential_upgrade_required',
      error: SESSION_CREDENTIAL_UPGRADE_REQUIRED_MESSAGE,
    });
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'failed', reason: 'credential_upgrade_required' },
    });
    stream.close();
  });

  it('replaces the preparing row when the route attempt changes', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const firstAttempt = peer.attemptId;

    peer.attemptId = crypto.randomUUID();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m2'));

    const rows = preparingRows(await drainStream(stream));
    expect(rows.filter(row => row.action === 'attempt_started').map(row => row.attemptId)).toEqual([
      firstAttempt,
      peer.attemptId,
    ]);
    // The superseded attempt is closed, so exactly one row stays open.
    expect(rows.filter(row => row.action === 'attempt_failed').map(row => row.attemptId)).toEqual([
      firstAttempt,
    ]);
    stream.close();
  });

  it('replays the open preparation row when a client connects mid-attempt', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });

    // A second client connects while the attempt is still preparing: the
    // materialized row replays so the client is not left without it.
    const stream = await connectStream(sessionId);
    const connected = await waitForStreamEvent(stream, 'connected');
    expect(connected.data).toMatchObject({ cloudStatus: { type: 'preparing', step: 'cloning' } });
    const replayed = preparingRows(await drainStream(stream));
    expect(
      replayed.some(row => row.action === 'attempt_snapshot' && row.attempt?.status === 'running')
    ).toBe(true);
    expect(
      replayed.some(row => row.action === 'step_snapshot' && row.stepSnapshot?.key === 'cloning')
    ).toBe(true);
    expect(
      replayed.find(row => row.action === 'step_snapshot' && row.stepSnapshot?.key === 'cloning')
        ?.stepSnapshot
    ).toMatchObject({ latestDetail: 'Cloning repository' });
    stream.close();
  });

  it('records distinct progress text for each route preparation phase', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const phases = [
      { step: 'sandbox_create', key: 'sandbox_provision', detail: 'Creating sandbox' },
      { step: 'sandbox_start', key: 'sandbox_boot', detail: 'Starting sandbox' },
      { step: 'clone', key: 'cloning', detail: 'Cloning repository' },
      { step: 'restore', key: 'workspace_restore', detail: 'Updating repository' },
      { step: 'checkout', key: 'branch', detail: 'Checking out branch' },
      { step: 'setup', key: 'setup_commands', detail: 'Running setup commands' },
      { step: 'kilo_runtime', key: 'kilo_server', detail: 'Starting Kilo runtime' },
      { step: 'kilo_session', key: 'kilo_session', detail: 'Preparing Kilo session' },
    ] as const;
    for (const phase of phases) {
      await stub.onRoute({ state: 'preparing', step: phase.step, attemptId: peer.attemptId });
    }
    const stream = await connectStream(sessionId);
    await waitForStreamEvent(stream, 'connected');
    const replayed = preparingRows(await drainStream(stream));
    for (const phase of phases) {
      expect(
        replayed.find(row => row.action === 'step_snapshot' && row.stepSnapshot?.key === phase.key)
          ?.stepSnapshot
      ).toMatchObject({ latestDetail: phase.detail });
    }
    stream.close();
  });

  it.each([
    {
      step: 'environment_snapshot',
      key: 'environment_snapshot',
      detail: 'Using environment snapshot',
    },
    { step: 'restore', key: 'workspace_restore', detail: 'Using workspace snapshot' },
  ] as const)(
    'keeps $key capture time in live progress and replay after sandbox startup',
    async ({ step, key, detail }) => {
      const { sessionId, stub, peer } = await setup();
      peer.prepareView = peer.view('preparing');
      await stub.send(promptPayload('m1'));
      const snapshotCapturedAt = Date.parse('2026-10-24T21:32:19Z');
      const live = await connectStream(sessionId);
      await waitForStreamEvent(live, 'connected');
      await drainStream(live);
      await stub.onRoute({ state: 'preparing', step: 'sandbox_create', attemptId: peer.attemptId });
      await stub.onRoute({
        state: 'preparing',
        step,
        detail,
        snapshotCapturedAt,
        attemptId: peer.attemptId,
      });
      await stub.onRoute({ state: 'preparing', step: 'sandbox_start', attemptId: peer.attemptId });
      expect(preparingRows(await drainStream(live))).toContainEqual(
        expect.objectContaining({ action: 'step_progress', detail, snapshotCapturedAt })
      );
      live.close();

      const stream = await connectStream(sessionId);
      await waitForStreamEvent(stream, 'connected');
      const replayed = preparingRows(await drainStream(stream));
      expect(
        replayed.find(row => row.action === 'step_snapshot' && row.stepSnapshot?.key === key)
          ?.stepSnapshot
      ).toMatchObject({ status: 'completed', latestDetail: detail, snapshotCapturedAt });
      expect(
        replayed.find(row => row.stepSnapshot?.key === 'sandbox_boot')?.stepSnapshot
      ).not.toHaveProperty('snapshotCapturedAt');
      stream.close();
    }
  );

  it('preserves ordered phase occurrences and original starts across retries in one attempt', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    await runInDurableObject(stub, instance => {
      let timestamp = Date.now();
      instance['preparationRecorders'].set(
        peer.attemptId,
        createPreparationProgressRecorder({
          attemptId: peer.attemptId,
          triggerMessageId: 'm1',
          sessionId,
          eventQueries: instance['eventQueries'],
          broadcast: event => instance['broadcast'](event),
          now: () => timestamp--,
        })
      );
    });
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    for (const step of ['restore', 'sandbox_create', 'sandbox_start'] as const) {
      await stub.onRoute({ state: 'preparing', step, attemptId: peer.attemptId });
    }
    const original = await runInDurableObject(stub, instance => ({
      attempt: readPreparationAttempt(instance['eventQueries'], peer.attemptId),
      steps: readPreparationSteps(instance['eventQueries'], peer.attemptId),
    }));
    await stub.onRoute({ state: 'preparing', step: 'sandbox_start', attemptId: peer.attemptId });
    await stub.onRoute({ state: 'preparing', step: 'sandbox_create', attemptId: peer.attemptId });
    await stub.onRoute({
      state: 'preparing',
      step: 'sandbox_create',
      detail: 'Creating replacement sandbox',
      attemptId: peer.attemptId,
    });
    for (const step of ['snapshot_fallback', 'sandbox_start', 'clone', 'setup'] as const) {
      await stub.onRoute({ state: 'preparing', step, attemptId: peer.attemptId });
    }

    const steps = await runInDurableObject(stub, instance => {
      expect(readPreparationAttempt(instance['eventQueries'], peer.attemptId)).toMatchObject({
        id: peer.attemptId,
        triggerMessageId: 'm1',
        status: 'running',
        startedAt: original.attempt?.startedAt,
      });
      return readPreparationSteps(instance['eventQueries'], peer.attemptId);
    });
    expect(steps.map(step => step.key)).toEqual([
      'workspace_setup',
      'workspace_restore',
      'sandbox_provision',
      'sandbox_boot',
      'sandbox_provision',
      'snapshot_fallback',
      'sandbox_boot',
      'cloning',
      'setup_commands',
    ]);
    expect(new Set(steps.map(step => step.id)).size).toBe(steps.length);
    expect(steps.map(step => step.status)).toEqual([
      ...Array(steps.length - 1).fill('completed'),
      'running',
    ]);
    for (const [index, step] of steps.entries()) {
      expect(step.startedRevision).toEqual(expect.any(Number));
      expect(step.startedRevision).toBeGreaterThan(steps[index - 1]?.startedRevision ?? 0);
      if (index > 0) expect(step.startedAt).toBeLessThan(steps[index - 1]?.startedAt ?? 0);
    }
    for (const step of original.steps) {
      expect(steps.find(current => current.id === step.id)).toMatchObject({
        startedAt: step.startedAt,
        startedRevision: step.startedRevision,
        ...(step.completedAt === undefined ? {} : { completedAt: step.completedAt }),
        latestDetail: step.latestDetail,
      });
    }
    for (const key of ['sandbox_provision', 'sandbox_boot'] as const) {
      const occurrences = steps.filter(step => step.key === key);
      expect(occurrences.map(step => step.id)).toEqual([
        `phase:${key}`,
        `phase:${key}:${occurrences[1]?.startedRevision}`,
      ]);
    }
    expect(
      steps.filter(step => step.key === 'sandbox_boot').map(step => step.latestDetail)
    ).toEqual(['Starting sandbox', 'Starting sandbox']);
    expect(steps.filter(step => step.key === 'sandbox_provision')[1]?.latestDetail).toBe(
      'Creating replacement sandbox'
    );
    await expect(stub.getSession()).resolves.toMatchObject({
      route: { state: 'preparing', attemptId: peer.attemptId, step: 'setup' },
    });
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    expect(peer.deliverCalls).toEqual([]);

    const live = preparingRows(await drainStream(stream));
    expect(live.filter(row => row.action === 'attempt_started')).toHaveLength(1);
    for (const step of steps) {
      expect(
        live.find(row => row.action === 'step_started' && row.stepId === step.id)
      ).toMatchObject({
        revision: step.startedRevision,
      });
    }
    stream.close();

    const replay = await connectStream(sessionId);
    const rows = preparingRows(await drainStream(replay));
    expect(
      new Set(rows.filter(row => row.action === 'attempt_snapshot').map(row => row.attempt?.id))
    ).toEqual(new Set([peer.attemptId]));
    expect(rows.flatMap(row => (row.stepSnapshot ? [row.stepSnapshot] : []))).toEqual(
      expect.arrayContaining(steps)
    );
    replay.close();
  });

  it('persists and replays the snapshot fallback preparation step', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({
      state: 'preparing',
      step: 'snapshot_fallback',
      detail: 'Snapshot startup failed. Retrying without a snapshot.',
      attemptId: peer.attemptId,
    });

    const stream = await connectStream(sessionId);
    const connected = await waitForStreamEvent(stream, 'connected');
    expect(connected.data).toMatchObject({
      cloudStatus: { type: 'preparing', step: 'snapshot_fallback' },
    });
    const replayed = preparingRows(await drainStream(stream));
    expect(
      replayed.find(
        row => row.action === 'step_snapshot' && row.stepSnapshot?.key === 'snapshot_fallback'
      )?.stepSnapshot
    ).toMatchObject({
      key: 'snapshot_fallback',
      status: 'running',
      latestDetail: 'Snapshot startup failed. Retrying without a snapshot.',
    });
    stream.close();
  });

  it('shows live step detail and keeps it across a stepless repeated prepare', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    const detail = 'Cloning repository... Receiving objects: 45%';
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });
    await stub.onRoute({ state: 'preparing', step: 'clone', detail, attemptId: peer.attemptId });
    // A second message re-prepares; the Sandbox returns the stepless view.
    await stub.send(promptPayload('m2'));

    const stream = await connectStream(sessionId);
    const connected = await waitForStreamEvent(stream, 'connected');
    expect(connected.data).toMatchObject({ cloudStatus: { type: 'preparing', step: 'cloning' } });
    const steps = preparingRows(await drainStream(stream)).flatMap(row =>
      row.action === 'step_snapshot' && row.stepSnapshot ? [row.stepSnapshot] : []
    );
    expect(steps.map(step => [step.key, step.status, step.latestDetail])).toEqual([
      ['workspace_setup', 'completed', 'Preparing environment'],
      ['cloning', 'running', detail],
    ]);
    stream.close();
  });

  it('does not re-deliver inside the enqueue task when a ready view follows not_ready', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    peer.deliverResult = 'not_ready';
    await stub.send(promptPayload('m1'));

    // A ready view after a failed write is stored, not re-delivered: the call
    // count is bounded and control returns to the caller.
    expect(peer.deliverCalls).toHaveLength(1);
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    await expect(stub.stop()).resolves.toEqual({ interrupted: true });
    expect(peer.abortCalls).toHaveLength(1);
  });

  it('replays the open preparation row after eviction and closes it on ready', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });

    await evictAllDurableObjects();
    const revived = sessions.getByName(sessionId);
    await installPeer(revived, peer);

    // The row survives eviction in the event log and replays to a reconnect.
    const stream = await connectStream(sessionId);
    const connected = await waitForStreamEvent(stream, 'connected');
    expect(connected.data).toMatchObject({ cloudStatus: { type: 'preparing', step: 'cloning' } });
    const replayed = preparingRows(await drainStream(stream));
    expect(
      replayed.some(row => row.action === 'attempt_snapshot' && row.attempt?.status === 'running')
    ).toBe(true);

    // A ready route after eviction still closes the persisted row: the stored
    // previous route named the attempt, not the lost in-memory recorder map.
    peer.prepareView = peer.view('ready');
    await revived.onRoute({ state: 'ready', attemptId: peer.attemptId });
    const closed = preparingRows(await drainStream(stream));
    expect(closed.some(row => row.action === 'attempt_completed')).toBe(true);
    stream.close();
  });

  it('delivers all queued messages in order in one pass and re-prepares on not_ready', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.send(promptPayload('m2'));

    // The route becomes ready but the socket cannot take the write.
    peer.deliverResult = 'not_ready';
    peer.prepareView = peer.view('ready');
    peer.prepare = async input => {
      peer.prepareCalls.push(input);
      return peer.view('reconnecting');
    };
    await stub.onRoute({ state: 'ready', attemptId: peer.attemptId });

    expect(peer.deliverCalls).toHaveLength(1);
    expect(peer.deliverCalls[0]?.messages.map(message => message.messageId)).toEqual(['m1', 'm2']);
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    expect(await messageStatus(stub, 'm2')).toBe('queued');
    expect(peer.prepareCalls.length).toBeGreaterThanOrEqual(1);

    // The socket returns: one more deliver ships both, still in order.
    peer.deliverResult = 'sent';
    await stub.onRoute({ state: 'ready', attemptId: peer.attemptId });
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));
    expect(peer.deliverCalls).toHaveLength(2);
    expect(peer.deliverCalls[1]?.messages.map(message => message.messageId)).toEqual(['m1', 'm2']);
  });

  it('streams preparing rows and cloud.status transitions', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);

    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });
    peer.prepareView = peer.view('ready');
    await stub.onRoute({ state: 'ready', attemptId: peer.attemptId });
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await stub.onEvents({ events: [{ type: 'wrapper_finalizing', properties: {} }] });
    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' });

    const messages = await drainStream(stream);
    const preparing = messages.find(
      message =>
        message.streamEventType === 'preparing' &&
        (message.data as { step?: string }).step === 'cloning'
    );
    expect(preparing?.data).toMatchObject({
      version: 2,
      attemptId: peer.attemptId,
      step: 'cloning',
    });
    const statuses = messages
      .filter(message => message.streamEventType === 'cloud.status')
      .map(message => (message.data as { cloudStatus: { type: string } }).cloudStatus.type);
    expect(statuses).toEqual(['preparing', 'preparing', 'ready', 'finalizing', 'ready']);
    // The route attempt's preparation row is finalized, not left running.
    expect(
      messages.some(
        message =>
          message.streamEventType === 'preparing' &&
          (message.data as { action?: string }).action === 'attempt_completed'
      )
    ).toBe(true);
    stream.close();
  });

  it('persists and broadcasts each workspace artifact revision once', async () => {
    const { sessionId, stub } = await setup();
    const stream = await connectStream(sessionId);
    await waitForStreamEvent(stream, 'connected');

    await stub.onWorkspaceArtifactsChanged({ revision: 3 });
    await stub.onWorkspaceArtifactsChanged({ revision: 3 });
    await stub.onWorkspaceArtifactsChanged({ revision: 4 });
    await runInDurableObject(stub, async instance => {
      await expect(instance.onWorkspaceArtifactsChanged({ revision: 0 })).rejects.toThrow();
    });

    const messages = (await drainStream(stream)).filter(
      message => message.streamEventType === 'cloud.workspace.artifacts.changed'
    );
    expect(messages.map(message => message.data)).toEqual([{ revision: 3 }, { revision: 4 }]);

    const rows = await runInDurableObject(stub, (_instance, state) =>
      drizzle(state.storage)
        .select()
        .from(events)
        .where(eq(events.stream_event_type, 'cloud.workspace.artifacts.changed'))
        .all()
    );
    expect(rows.map(row => ({ entityId: row.entity_id, payload: row.payload }))).toEqual([
      { entityId: 'workspace-artifacts/3', payload: '{"revision":3}' },
      { entityId: 'workspace-artifacts/4', payload: '{"revision":4}' },
    ]);
    stream.close();
  });

  it('renders the wrapper setup-command lifecycle as per-command preparing steps', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'setup', attemptId: peer.attemptId });
    await stub.onEvents({
      events: [
        {
          type: 'session.setup.started',
          properties: { command: 1, commandCount: 1, text: 'npm install' },
        },
        { type: 'session.setup.output', properties: { command: 1, output: 'npm install\n' } },
        { type: 'session.setup.finished', properties: { command: 1, exitCode: 0 } },
      ],
    });

    const messages = await drainStream(stream);
    const commandRows = messages
      .filter(message => message.streamEventType === 'preparing')
      .map(
        message =>
          message.data as { action?: string; step?: string; stepId?: string; output?: string }
      )
      .filter(data => data.stepId === 'setup_command:0');
    expect(commandRows.map(data => data.action)).toEqual([
      'step_started',
      'step_output',
      'step_completed',
    ]);
    expect(commandRows[1]).toMatchObject({ step: 'setup_commands', output: 'npm install\n' });
    // The rendered preparing rows replace the raw wrapper events.
    expect(messages.some(message => message.streamEventType === 'kilocode')).toBe(false);
    stream.close();
  });

  it('renders session setup and start phases with their kind and command text', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'setup', attemptId: peer.attemptId });
    await stub.onEvents({
      events: [
        {
          type: 'session.setup.started',
          properties: {
            command: 1,
            commandCount: 1,
            kind: 'session_setup',
            commandText: 'pnpm install',
          },
        },
        {
          type: 'session.setup.finished',
          properties: { command: 1, kind: 'session_setup', exitCode: 0 },
        },
        {
          type: 'session.setup.started',
          properties: {
            command: 1,
            commandCount: 2,
            kind: 'start',
            commandText: 'pnpm dev:start',
          },
        },
        {
          type: 'session.setup.finished',
          properties: {
            command: 1,
            kind: 'start',
            exitCode: 1,
            safeError: 'Start command 1 failed',
          },
        },
      ],
    });

    const messages = await drainStream(stream);
    const rows = preparingRows(messages);
    const setupStart = rows.find(
      row =>
        row.action === 'step_started' &&
        row.step === 'session_setup_commands' &&
        row.stepId?.endsWith('setup_command:0')
    );
    expect(setupStart).toMatchObject({
      step: 'session_setup_commands',
      stepId: 'phase:session_setup_commands:setup_command:0',
      label: 'Session setup command 1 · `pnpm install`',
      command: 'pnpm install',
      commandIndex: 0,
      commandCount: 1,
    });
    const startPhase = rows.find(
      row =>
        row.action === 'step_started' &&
        row.step === 'start_commands' &&
        row.stepId?.startsWith('phase:start_commands')
    );
    expect(startPhase).toMatchObject({ step: 'start_commands' });
    const startCommand = rows.find(
      row => row.step === 'start_commands' && row.stepId?.endsWith('setup_command:0')
    );
    expect(startCommand).toMatchObject({
      action: 'step_started',
      label: 'Start command 1 · `pnpm dev:start`',
      command: 'pnpm dev:start',
    });
    expect(startCommand?.parentStepId).toMatch(/^phase:start_commands/);

    const failed = rows.filter(row => row.action === 'step_failed');
    expect(failed).toEqual([
      expect.objectContaining({
        step: 'start_commands',
        stepId: 'phase:start_commands:setup_command:0',
      }),
    ]);
    expect(messages.some(message => message.streamEventType === 'cloud.command.failed')).toBe(
      false
    );
    stream.close();
  });

  it('records a timed-out start command once when the failure is redelivered', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'setup', attemptId: peer.attemptId });
    const failureEvent = {
      type: 'session.setup.finished',
      properties: {
        command: 2,
        commandCount: 2,
        kind: 'start',
        exitCode: 124,
        terminationReason: 'hard_timeout',
        safeError: 'Start command 2 timed out',
      },
    };
    await stub.onEvents({
      events: [
        {
          type: 'session.setup.started',
          properties: {
            command: 2,
            commandCount: 2,
            kind: 'start',
            commandText: 'pnpm dev:start',
          },
        },
        failureEvent,
        failureEvent,
      ],
    });

    const messages = await drainStream(stream);
    const failed = preparingRows(messages).filter(row => row.action === 'step_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      step: 'start_commands',
      safeError: 'Start command 2 timed out',
    });
    expect(
      preparingRows(messages).find(row => row.action === 'step_started' && row.commandIndex === 1)
    ).toMatchObject({ label: 'Start command 2 · `pnpm dev:start`', command: 'pnpm dev:start' });
    expect(messages.some(message => message.streamEventType === 'cloud.command.failed')).toBe(
      false
    );
    stream.close();
  });

  it.each([
    { kind: 'build', phase: 'setup_commands' },
    { kind: undefined, phase: 'setup_commands' },
  ] as const)('records a $kind command under the $phase phase', async ({ kind, phase }) => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'setup', attemptId: peer.attemptId });
    await stub.onEvents({
      events: [
        {
          type: 'session.setup.started',
          properties: {
            command: 1,
            commandCount: 1,
            ...(kind === undefined ? {} : { kind }),
          },
        },
        {
          type: 'session.setup.finished',
          properties: {
            command: 1,
            exitCode: 1,
            ...(kind === undefined ? {} : { kind }),
          },
        },
      ],
    });
    const messages = await drainStream(stream);
    // The legacy path keeps the old phase key so old wrappers are unchanged.
    expect(
      preparingRows(messages).some(row => row.step === phase && row.action === 'step_started')
    ).toBe(true);
    stream.close();
  });

  it.each([
    { exitCode: 0, secondSetupNotification: true },
    { exitCode: 1, secondSetupNotification: true },
    { exitCode: 0, secondSetupNotification: false },
    { exitCode: 1, secondSetupNotification: false },
  ])(
    'keeps repeated setup commands separate after first exit $exitCode with second setup notification $secondSetupNotification in one attempt',
    async ({ exitCode, secondSetupNotification }) => {
      const { sessionId, stub, peer } = await setup();
      const stream = await connectStream(sessionId);
      peer.prepareView = peer.view('preparing');
      await stub.send(promptPayload('m1'));
      await stub.onEvents({
        events: [
          {
            type: 'session.setup.started',
            properties: {
              command: 1,
              commandCount: 1,
              text: 'curl -u user:repeated-setup-secret-canary',
            },
          },
          {
            type: 'session.setup.output',
            properties: { command: 1, output: 'first run output\n' },
          },
          {
            type: 'session.setup.finished',
            properties: {
              command: 1,
              exitCode,
              ...(exitCode === 0 ? {} : { safeError: 'First setup run failed' }),
            },
          },
        ],
      });
      const original = await runInDurableObject(stub, instance =>
        readPreparationSteps(instance['eventQueries'], peer.attemptId).find(
          step => step.kind === 'setup_command'
        )
      );
      expect(original).toMatchObject({
        id: 'setup_command:0',
        parentStepId: 'phase:setup_commands',
        status: exitCode === 0 ? 'completed' : 'failed',
        outputTail: 'first run output\n',
        exitCode,
      });
      for (const step of ['snapshot_fallback', 'sandbox_start'] as const) {
        await stub.onRoute({ state: 'preparing', step, attemptId: peer.attemptId });
      }
      if (secondSetupNotification) {
        await stub.onRoute({ state: 'preparing', step: 'setup', attemptId: peer.attemptId });
      }
      await stub.onEvents({
        events: [
          {
            type: 'session.setup.output',
            properties: { command: 1, output: 'second run output\n' },
          },
          { type: 'session.setup.finished', properties: { command: 1, exitCode: 0 } },
        ],
      });

      const steps = await runInDurableObject(stub, instance =>
        readPreparationSteps(instance['eventQueries'], peer.attemptId)
      );
      const phases = steps.filter(step => step.kind === 'phase' && step.key === 'setup_commands');
      const commands = steps.filter(step => step.kind === 'setup_command');
      expect(phases).toHaveLength(2);
      expect(commands).toHaveLength(2);
      expect(commands[0]).toEqual(original);
      expect(commands[1]).toMatchObject({
        id: `${phases[1]?.id}:setup_command:0`,
        parentStepId: phases[1]?.id,
        commandIndex: 0,
        status: 'completed',
        outputTail: 'second run output\n',
        exitCode: 0,
      });
      expect(commands[0]?.parentStepId).not.toBe(commands[1]?.parentStepId);
      expect(commands[0]?.safeError).toBe(exitCode === 0 ? undefined : 'First setup run failed');
      expect(commands[1]?.safeError).toBeUndefined();
      expect(commands.every(command => command.command === undefined)).toBe(true);
      expect(steps.map(step => step.key)).toEqual([
        'workspace_setup',
        'setup_commands',
        'setup_commands',
        'snapshot_fallback',
        'sandbox_boot',
        'setup_commands',
        'setup_commands',
      ]);
      expect(await messageStatus(stub, 'm1')).toBe('queued');
      await expect(stub.getSession()).resolves.toMatchObject({
        route: {
          state: 'preparing',
          attemptId: peer.attemptId,
          step: secondSetupNotification ? 'setup' : 'sandbox_start',
        },
      });

      const live = await drainStream(stream);
      const commandRows = preparingRows(live).filter(row => row.stepId === commands[1]?.id);
      expect(commandRows.map(row => row.action)).toEqual([
        'step_started',
        'step_output',
        'step_completed',
      ]);
      expect(commandRows[0]).toMatchObject({ parentStepId: phases[1]?.id });
      expect(JSON.stringify(live)).not.toContain('repeated-setup-secret-canary');
      expect(live.some(message => message.streamEventType === 'kilocode')).toBe(false);
      stream.close();

      const replay = await connectStream(sessionId);
      const replayed = await drainStream(replay);
      expect(
        preparingRows(replayed).flatMap(row => (row.stepSnapshot ? [row.stepSnapshot] : []))
      ).toEqual(expect.arrayContaining(commands));
      expect(JSON.stringify(replayed)).not.toContain('repeated-setup-secret-canary');
      replay.close();
    }
  );

  it.each(['preparing', 'unknown'] as const)(
    'never persists or broadcasts setup command text with route %s',
    async routeState => {
      const { sessionId, stub, peer } = await setup();
      const stream = await connectStream(sessionId);
      if (routeState === 'preparing') {
        peer.prepareView = peer.view('preparing');
        await stub.send(promptPayload('m1'));
      }
      await stub.onEvents({
        events: [
          {
            type: 'session.setup.started',
            properties: { command: 1, commandCount: 1, text: 'curl -u user:inline-secret-canary' },
          },
        ],
      });
      const live = await drainStream(stream);
      expect(JSON.stringify(live)).not.toContain('inline-secret-canary');
      expect(live.some(message => message.streamEventType === 'kilocode')).toBe(false);
      stream.close();

      const replay = await connectStream(sessionId);
      expect(JSON.stringify(await drainStream(replay))).not.toContain('inline-secret-canary');
      replay.close();
    }
  );

  it.each([0, 1])(
    'recovers missing setup starts and retains output and exit code %s',
    async exitCode => {
      const { sessionId, stub, peer } = await setup();
      peer.prepareView = peer.view('preparing');
      await stub.send(promptPayload('m1'));
      await stub.onRoute({ state: 'preparing', step: 'setup', attemptId: peer.attemptId });
      const stream = await connectStream(sessionId);
      await drainStream(stream);
      await stub.onEvents({
        events: [
          {
            type: 'session.setup.output',
            properties: { command: 1, output: 'surviving diagnostics\n' },
          },
          { type: 'session.setup.finished', properties: { command: 1, exitCode } },
        ],
      });
      const live = await drainStream(stream);
      expect(preparingRows(live).map(row => row.action)).toEqual([
        'step_started',
        'step_output',
        exitCode === 0 ? 'step_completed' : 'step_failed',
      ]);
      expect(live.some(message => message.streamEventType === 'kilocode')).toBe(false);
      stream.close();

      const replay = await connectStream(sessionId);
      const rows = preparingRows(await drainStream(replay));
      expect(
        rows.find(row => row.stepSnapshot?.id === 'setup_command:0')?.stepSnapshot
      ).toMatchObject({
        status: exitCode === 0 ? 'completed' : 'failed',
        outputTail: 'surviving diagnostics\n',
        exitCode,
      });
      replay.close();
    }
  );

  it('discards setup lifecycle events received after preparation failure', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'preparation_timeout',
    };
    await stub.onRoute({
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'preparation_timeout',
    });
    await expect(stub.getSession()).resolves.toMatchObject({ route: { state: 'failed' } });
    const stream = await connectStream(sessionId);
    await drainStream(stream);
    await stub.onEvents({
      events: [
        { type: 'session.setup.started', properties: { command: 1, commandCount: 1 } },
        { type: 'session.setup.output', properties: { command: 1, output: 'late output' } },
        { type: 'session.setup.finished', properties: { command: 1, exitCode: 0 } },
      ],
    });
    expect(await drainStream(stream)).toEqual([]);
    stream.close();

    const replay = await connectStream(sessionId);
    const rows = preparingRows(await drainStream(replay));
    expect(rows.some(row => row.stepSnapshot?.id === 'setup_command:0')).toBe(false);
    expect(rows.find(row => row.attempt?.id === peer.attemptId)?.attempt).toMatchObject({
      status: 'failed',
    });
    replay.close();
  });

  it.each([
    { type: 'session.setup.finished', properties: { command: 1, exitCode: '1' } },
    { type: 'session.setup.finished', properties: { command: 1 } },
    { type: 'session.setup.finished', properties: { exitCode: 1 } },
    { type: 'session.setup.started', properties: { command: 0, commandCount: 1 } },
    { type: 'session.setup.started', properties: { command: 21, commandCount: 21 } },
    { type: 'session.setup.started', properties: { command: 1.5, commandCount: 2 } },
    { type: 'session.setup.started', properties: { command: 2, commandCount: 1 } },
    { type: 'session.setup.output', properties: { command: 1, output: 123 } },
  ])('discards malformed setup lifecycle event $type with $properties', async event => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onEvents({
      events: [{ type: 'session.setup.started', properties: { command: 1, commandCount: 1 } }],
    });
    const stream = await connectStream(sessionId);
    await drainStream(stream);
    await stub.onEvents({ events: [event] });
    expect(await drainStream(stream)).toEqual([]);
    stream.close();

    const replay = await connectStream(sessionId);
    const rows = preparingRows(await drainStream(replay));
    expect(
      rows.find(row => row.stepSnapshot?.id === 'setup_command:0')?.stepSnapshot
    ).toMatchObject({ status: 'running' });
    replay.close();
  });

  it('derives the connected cloud status from the persisted route view after eviction', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    };
    await stub.onRoute({
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    });

    await evictAllDurableObjects();
    const revived = sessions.getByName(sessionId);
    await expect(revived.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'failed', attemptId: peer.attemptId },
    });

    const stream = await connectStream(sessionId);
    const connected = await waitForStreamEvent(stream, 'connected');
    expect(connected.data).toMatchObject({ cloudStatus: { type: 'error' } });
    stream.close();
  });

  it('shows the specific commit-read sentence on every user-visible copy and keeps the public subtype legacy', async () => {
    const { sessionId, stub, peer } = await setup();
    const stream = await connectStream(sessionId);
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    await stub.onRoute({ state: 'preparing', step: 'clone', attemptId: peer.attemptId });

    const failed = {
      state: 'failed' as const,
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed' as const,
      subtype: 'commit_read_timeout' as const,
    };
    peer.prepareView = failed;
    await stub.onRoute(failed);

    const messages = await drainStream(stream);
    expect(
      preparingRows(messages).find(
        row => row.action === 'attempt_failed' && row.attemptId === failed.attemptId
      )
    ).toMatchObject({
      triggerMessageId: 'm1',
      safeError: 'Reading the repository commit timed out',
    });
    // The cloud status carries the shared sentence, not the bare code.
    expect(
      messages
        .filter(message => message.streamEventType === 'cloud.status')
        .map(
          message => (message.data as { cloudStatus?: { message?: string } }).cloudStatus?.message
        )
    ).toContain('Reading the repository commit timed out');
    // The terminal stream event carries the sentence while its reason stays the code.
    expect(
      messages.find(message => message.streamEventType === 'cloud.message.failed')?.data
    ).toMatchObject({
      messageId: 'm1',
      reason: 'workspace_setup_failed',
      error: 'Reading the repository commit timed out',
    });
    stream.close();

    // Polling keeps the legacy public subtype with the specific sentence and the
    // unchanged retry classification.
    const result = await stub.getMessageResult('m1');
    expect(result).toMatchObject({
      type: 'found',
      result: {
        status: 'failed',
        failure: {
          stage: 'pre_dispatch',
          code: 'workspace_setup_failed',
          subtype: 'workspace_setup_unknown',
          message: 'Reading the repository commit timed out',
          retryable: true,
        },
      },
    });

    await evictAllDurableObjects();
    const revived = sessions.getByName(sessionId);
    const replayed = await connectStream(sessionId);
    const replayMessages = await drainStream(replayed);
    expect(
      preparingRows(replayMessages).find(
        row => row.action === 'attempt_snapshot' && row.attemptId === failed.attemptId
      )?.attempt
    ).toMatchObject({
      id: failed.attemptId,
      status: 'failed',
      triggerMessageId: 'm1',
      safeError: 'Reading the repository commit timed out',
    });
    expect(
      replayMessages.find(message => message.streamEventType === 'connected')?.data
    ).toMatchObject({
      cloudStatus: {
        type: 'error',
        message: 'Reading the repository commit timed out',
      },
    });
    expect(
      replayMessages.find(message => message.streamEventType === 'cloud.message.failed')?.data
    ).toMatchObject({
      messageId: 'm1',
      reason: 'workspace_setup_failed',
      error: 'Reading the repository commit timed out',
    });
    replayed.close();

    const replayedResult = await revived.getMessageResult('m1');
    expect(replayedResult).toMatchObject({
      type: 'found',
      result: {
        status: 'failed',
        failure: {
          code: 'workspace_setup_failed',
          subtype: 'workspace_setup_unknown',
          message: 'Reading the repository commit timed out',
          retryable: true,
        },
      },
    });
  });

  it('connects idle with readable failure text after Kilo was restarted while busy', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    const rootKiloSessionId = await runInDurableObject(
      stub,
      instance =>
        (instance as unknown as { registration: { spec: { kiloSessionId: string } } }).registration
          .spec.kiloSessionId
    );
    const busy = {
      type: 'session.status',
      properties: { sessionID: rootKiloSessionId, status: { type: 'busy' } },
    };
    await stub.onEvents({ events: [busy] });

    const running = await connectStream(sessionId);
    const runningConnected = await waitForStreamEvent(running, 'connected');
    expect(runningConnected.data).toMatchObject({ sessionStatus: { type: 'busy' } });
    running.close();

    await stub.onOutcome({
      sessionId,
      status: 'failed',
      reason: 'agent_unresponsive',
      lastMessageId: 'm1',
    });
    const stream = await connectStream(sessionId);
    const replayed = await drainStream(stream);
    const connected = replayed.find(message => message.streamEventType === 'connected');
    expect(connected?.data).toMatchObject({ sessionStatus: { type: 'idle' } });
    expect(
      replayed.find(message => message.streamEventType === 'cloud.message.failed')?.data
    ).toMatchObject({
      messageId: 'm1',
      reason: 'agent_unresponsive',
      error: 'Kilo was not responding and was restarted',
    });
    stream.close();

    // Kilo busy again after the settlement is native work without a Cloud message: keep it.
    await stub.onEvents({ events: [busy] });
    const native = await connectStream(sessionId);
    const nativeConnected = await waitForStreamEvent(native, 'connected');
    expect(nativeConnected.data).toMatchObject({ sessionStatus: { type: 'busy' } });
    native.close();
  });

  it('replays the stored command catalog on connect', async () => {
    const { sessionId, stub } = await setup();
    await stub.onEvents({
      events: [
        {
          type: 'commands.available',
          properties: { commands: [{ name: 'acme.fix', description: 'Fix it' }] },
        },
      ],
    });
    const stream = await connectStream(sessionId);
    const catalog = await waitForStreamEvent(stream, 'commands.available');
    const names = (catalog.data as { commands: Array<{ name: string }> }).commands.map(
      command => command.name
    );
    expect(names).toContain('acme.fix');
    stream.close();
  });

  it('publishes a command catalog loaded after the client connects', async () => {
    const { sessionId, stub } = await setup();
    const stream = await connectStream(sessionId);
    await waitForStreamEvent(stream, 'commands.available');
    const commands = [{ name: 'profile-check', description: 'Check the profile' }];
    await stub.onEvents({ events: [{ type: 'commands.available', properties: { commands } }] });
    const updated = await waitForStreamEvent(stream, 'commands.available');
    expect(updated.data).toMatchObject({
      commands: expect.arrayContaining([expect.objectContaining(commands[0])]),
    });
    stream.close();
    await evictAllDurableObjects();
    const reconnected = await connectStream(sessionId);
    expect((await waitForStreamEvent(reconnected, 'commands.available')).data).toMatchObject({
      commands: expect.arrayContaining([expect.objectContaining(commands[0])]),
    });
    reconnected.close();
  });

  it('returns session-not-found for an old-plane instance after the storage cutover', async () => {
    const sessionId = newSessionId();
    const sandboxId = unique('sbx__session_v2');
    let stub = sessions.getByName(sessionId);
    // Register first so the wipe is what removes the session, not the absence
    // of any data.
    await seedRegistration(stub, registration(sandboxId, sessionId));

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.delete('control_plane_generation');
      await state.storage.put('session_metadata', { legacy: true });
    });
    await evictAllDurableObjects();
    stub = sessions.getByName(sessionId);

    await expect(stub.getSession()).resolves.toEqual({ type: 'session-not-found' });
    const leftover = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get('session_metadata')
    );
    expect(leftover).toBeUndefined();
  });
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
        Object.assign(instance, {
          createProviderAdapter: () => provider.adapter,
          provider: provider.adapter,
          env: {
            ...instance['env'],
            SANDBOX_CONTAINERS: {
              idFromName: (name: string) => ({ toString: () => `oc_${name}` }),
            },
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
      await runInDurableObject(sandboxStub, async instance => {
        await instance.getAllocationState();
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
        Object.assign(instance, {
          createProviderAdapter: () => provider.adapter,
          provider: provider.adapter,
          env: {
            ...instance['env'],
            SANDBOX_CONTAINERS: {
              idFromName: (name: string) => ({ toString: () => `oc_${name}` }),
            },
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
        await waitFor(() =>
          runInDurableObject(sandboxStub, instance => {
            expect((instance as unknown as { createInFlight: boolean }).createInFlight).toBe(false);
          })
        );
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
        // One preflight read per attempt: the first plus four retries.
        expect(reads).toHaveLength(6);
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
      Object.assign(instance, {
        createProviderAdapter: () => provider.adapter,
        provider: provider.adapter,
        env: {
          ...instance['env'],
          CONTROL_PLANE_TIMER_DIVISOR: '10',
          SANDBOX_CONTAINERS: {
            idFromName: (name: string) => ({ toString: () => `oc_${name}` }),
          },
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
        Object.assign(instance, {
          createProviderAdapter: () => provider.adapter,
          provider: provider.adapter,
        });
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
          Object.assign(reconstructed, {
            createProviderAdapter: () => provider.adapter,
            provider: provider.adapter,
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
        Object.assign(instance, {
          createProviderAdapter: () => provider.adapter,
          provider: provider.adapter,
        });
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
        Object.assign(instance, {
          createProviderAdapter: () => provider.adapter,
          provider: provider.adapter,
        });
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
    ...[400, 402, 409, 429, 500, 503].map(
      status => new VercelSandboxRestError('request_failed', 'create', status)
    ),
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
      Object.assign(instance, {
        createProviderAdapter: () => provider.adapter,
        provider: provider.adapter,
      });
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
      Object.assign(instance, {
        createProviderAdapter: () => provider.adapter,
        provider: provider.adapter,
        ...(stage === 'caller launch deadline'
          ? { sandboxTimers: () => ({ ...CONTROL_PLANE_TIMERS.sandbox, providerCreateMs: 2_000 }) }
          : {}),
      });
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
      Object.assign(instance, {
        createProviderAdapter: () => provider.adapter,
        provider: provider.adapter,
      });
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
        Object.assign(instance, {
          createProviderAdapter: () => provider.adapter,
          provider: provider.adapter,
        });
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
      Object.assign(instance, {
        createProviderAdapter: () => provider.adapter,
        provider: provider.adapter,
      });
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
    const broker = createFakeCredentialBroker();
    const sandboxStub = sandboxes.getByName(sandboxId);
    // The default test provider is not Vercel, so the real policy refresh is a
    // no-op. Force the credential-policy outcome this test needs.
    let policyOk = true;
    await runInDurableObject(sandboxStub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, broker);
      installFakeRuntimeProxyPeer(instance, async (ownerId, sessionId) => {
        const stored = await sessions.getByName(sessionDoName(ownerId, sessionId)).getMetadata();
        const kiloId = stored?.auth.kiloSessionId ?? registeredKiloSessions.get(sessionId);
        return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
      });
      Object.assign(instance, {
        createProviderAdapter: () => provider.adapter,
        provider: provider.adapter,
        refreshVercelNetworkPolicy: async () => policyOk,
      });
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

    // Bring the grant inside the re-issue window, then fail the policy while a
    // second message is queued behind the ready route.
    await setGrantExpiry(
      sandboxStub,
      sessionId,
      Date.now() + CONTROL_PLANE_TIMERS.sandbox.credentialGrantReissueBelowMs / 2
    );
    const aliasBefore = await readGrantAlias(sandboxStub, sessionId);
    const framesBefore = wrapper.receivedFrames();
    policyOk = false;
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
    policyOk = true;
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
    // The default test provider is not Vercel, so the real policy refresh is a
    // no-op. Force the credential-policy outcome this test needs.
    let policyOk = true;
    await runInDurableObject(sandboxStub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, broker);
      installFakeRuntimeProxyPeer(instance, async (ownerId, sessionId) => {
        const stored = await sessions.getByName(sessionDoName(ownerId, sessionId)).getMetadata();
        const kiloId = stored?.auth.kiloSessionId ?? registeredKiloSessions.get(sessionId);
        return kiloId ? { userId: ownerId, kiloSessionId: kiloId } : null;
      });
      Object.assign(instance, {
        createProviderAdapter: () => provider.adapter,
        provider: provider.adapter,
        refreshVercelNetworkPolicy: async () => policyOk,
      });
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
    // past expiry so the failed policy has no usable grant to fall back on.
    await setGrantExpiry(sandboxStub, sessionId, Date.now() - 1);
    policyOk = false;
    await sessionStub.send(promptPayload('m2'));

    // The policy failure fails the route and releases the queued message with
    // the real reason now, without running the queued backstop.
    expect(await messageStatus(sessionStub, 'm2')).toBe('failed');
    expect(await readMessageReason(sessionStub, 'm2')).toBe('workspace_setup_failed');
    expect(await readAlarm(sessionStub)).toBeNull();
  });

  it('fails a queued message promptly on any re-issue failure once the old grant expired', async () => {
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
      Object.assign(instance, {
        createProviderAdapter: () => provider.adapter,
        provider: provider.adapter,
      });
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
    await runInDurableObject(sandboxStub, async instance => {
      Object.assign(instance, {
        issueRouteGrant: async () => {
          throw new Error('token service unavailable');
        },
      });
    });
    await sessionStub.send(promptPayload('m2'));

    expect(await messageStatus(sessionStub, 'm2')).toBe('failed');
    expect(await readMessageReason(sessionStub, 'm2')).toBe('workspace_setup_failed');
    expect(await readAlarm(sessionStub)).toBeNull();
  });
});
