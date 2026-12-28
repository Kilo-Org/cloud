import { env, evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import {
  renewRuntimeAuthorization,
  sealRuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import type * as RuntimeAuthorizationModule from '@kilocode/worker-utils/runtime-authorization';
import type { CloudAgentQueueReport } from '@kilocode/worker-utils/cloud-agent-queue-report';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallbackJob } from '../../src/callbacks/types.js';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import {
  recordSessionIngestRuntimeParent,
  type HeldRuntimeTokenContainer,
  SESSION_INGEST_RUNTIME_PARENT_KEY,
  SessionIngestRuntimeDeniedError,
  sessionIngestRuntimeToken,
} from '../../src/session-ingest-runtime-token.js';
import {
  cloudWakeups,
  controlPlaneMessages,
} from '../../src/control-plane/session/sqlite-schema.js';
import { createCloudWakeups } from '../../src/control-plane/session/wakeups.js';
import { events } from '../../src/control-plane/session/sqlite-schema.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { appRouter } from '../../src/router.js';
import { sessionRuntimeLocator } from '../../src/sandbox-control/worktree-ownership.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { getSandboxSessionStub } from '../../src/sandbox-session/session-stub.js';
import type { ControlPlanePromptPayload } from '../../src/shared/control-plane-protocol.js';
import type { Env } from '../../src/types.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import { clearHostedRefusal, recordHostedRefusal } from '../../src/session-sync-hosted-lease.js';
import { createTestStsDouble } from './helpers/session-sync-double.js';

vi.mock(import('@kilocode/worker-utils/runtime-authorization'), async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, renewRuntimeAuthorization: vi.fn(actual.renewRuntimeAuthorization) };
});

type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

type SessionMetadataSummary = Awaited<ReturnType<SandboxSessionV2['getSessionMetadataSummary']>>;

/**
 * `DurableObjectStub` maps this method's serializable return type to `never`,
 * so type the promise through the DO's own method signature.
 */
function requestSessionMetadataSummary(
  stub: DurableObjectStub<SandboxSessionV2>
): Promise<SessionMetadataSummary> {
  return stub.getSessionMetadataSummary();
}

const USER_ID = 'user_c1a';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const MEMBERSHIP_ID = 'membership_c1a';
const NATIVE_KILO_TOKEN = 'native-kilo-token-user';
const WORKER_URL = 'https://management.test';

function newSessionId(): string {
  return `workspace_${crypto.randomUUID()}`;
}

function kiloSessionId(): string {
  return `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
}

function messageId(): string {
  const hex = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 14);
  return `msg_${hex}${suffix}`;
}

function worktreeId(): string {
  return `worktree_${crypto.randomUUID()}`;
}

function b64url(value: string): string {
  return btoa(value).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function unsignedKiloToken(claims: Record<string, unknown>): string {
  const header = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
  const payload = b64url(JSON.stringify(claims));
  return `${header}.${payload}.sig`;
}

function runtimeAuthorizedKiloToken(): string {
  return unsignedKiloToken({ runtimeAuthorization: { id: 'ra_1' } });
}

async function sealFor(sessionId: string, secret: string): Promise<string> {
  const now = Date.now();
  return sealRuntimeAuthorization(
    {
      version: 1,
      id: crypto.randomUUID(),
      resourceKind: 'cloud-agent-next',
      resourceId: sessionId,
      userId: USER_ID,
      authorizationUserId: USER_ID,
      organizationId: ORG_ID,
      issuedAt: new Date(now).toISOString(),
      delegationExpiresAt: new Date(now + 60 * 60_000).toISOString(),
      state: 'active',
      bindings: {
        userPepperDigest: 'null',
        authorizationPepperDigest: 'null',
        userMembershipId: MEMBERSHIP_ID,
        authorizationUserMembershipId: MEMBERSHIP_ID,
      },
      source: { admissionSource: 'user' },
    },
    secret
  );
}

function metadata(input: {
  sessionId: string;
  kiloSessionId: string;
  sandboxId: string;
  kiloToken?: string;
  worktreeId?: string;
  workspacePath?: string;
  personal?: boolean;
}) {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: input.sessionId,
      userId: USER_ID,
      orgId: input.personal ? undefined : ORG_ID,
      createdOnPlatform: 'cloud-agent-web',
    },
    auth: {
      kiloSessionId: input.kiloSessionId,
      kilocodeToken: input.kiloToken ?? runtimeAuthorizedKiloToken(),
    },
    agent: { mode: 'code', model: 'test/model' },
    repository: { type: 'github', repo: 'acme/widgets', upstreamBranch: 'main' },
    callback: { target: { url: 'https://callback.test/hook' } },
    workspace: {
      branchName: 'kilo/test-branch',
      sandboxId: input.sandboxId,
      sandboxProvider: 'cloudflare-containers',
      ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
      ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

function promptPayload(id: string): ControlPlanePromptPayload {
  return {
    messageId: id,
    turn: { type: 'prompt', prompt: 'hello' },
    agent: { mode: 'code', model: 'test/model' },
  };
}

/** Installs a fake Sandbox peer so the Session DO never needs a real sandbox. */
async function installPeer(
  stub: DurableObjectStub<SandboxSessionV2>,
  peer: FakeSandboxPeer
): Promise<void> {
  await runInDurableObject(stub, instance => {
    instance.env.WORKER_URL = WORKER_URL;
    instance.sandboxPeerFor = () => peer;
  });
}

type Captured = { reports: CloudAgentQueueReport[]; callbacks: CallbackJob[] };

/** Replaces both outbound queues with captures the DO reads lazily. */
async function installCapturedQueues(stub: DurableObjectStub<SandboxSessionV2>): Promise<Captured> {
  const captured: Captured = { reports: [], callbacks: [] };
  await runInDurableObject(stub, instance => {
    instance.env.CLOUD_AGENT_REPORT_QUEUE = {
      send: async (report: CloudAgentQueueReport) => {
        captured.reports.push(report);
      },
    } as never;
    instance.env.CALLBACK_QUEUE = {
      send: async (job: CallbackJob) => {
        captured.callbacks.push(job);
      },
    } as never;
  });
  return captured;
}

async function registerSession(input: {
  sessionId: string;
  sandboxId: string;
  kiloSessionId: string;
  worktreeId?: string;
  workspacePath?: string;
}): Promise<DurableObjectStub<SandboxSessionV2>> {
  const stub = sessions.getByName(input.sessionId);
  const peer = new FakeSandboxPeer();
  await installPeer(stub, peer);
  await stub.registerSessionFromMetadata({
    metadata: metadata(input),
    sandboxSelection: { provider: 'cloudflare-containers' },
  });
  return stub;
}

afterEach(async () => {
  await reset();
});

it('replays the original deletion across eviction and Cloud ID reuse without releasing the replacement', async () => {
  const sessionId = newSessionId();
  const originalKiloId = kiloSessionId();
  const identity = {
    ownerId: USER_ID,
    cloudAgentSessionId: sessionId,
    kiloSessionId: originalKiloId,
  };
  const stub = sessions.getByName(sessionId);
  const peer = new FakeSandboxPeer();
  await installPeer(stub, peer);
  const sandboxId = await generateSandboxId(sessionId);
  const sandboxSelection = { provider: 'cloudflare-containers' } as const;
  const original = { sessionId, kiloSessionId: originalKiloId, sandboxId, personal: true };
  expect(
    await stub.registerSessionFromMetadata({ metadata: metadata(original), sandboxSelection })
  ).toEqual({ success: true });
  expect(
    await stub.preparePersonalSessionDeletion({ ...identity, ownerId: 'another-owner' })
  ).toBeNull();
  expect(
    await stub.preparePersonalSessionDeletion({ ...identity, kiloSessionId: kiloSessionId() })
  ).toBeNull();
  expect(
    await stub.preparePersonalSessionDeletion({ ...identity, workspaceId: worktreeId() })
  ).toBeNull();
  const target = await stub.preparePersonalSessionDeletion(identity);
  if (target?.kind !== 'live') throw new Error('Original runtime was not found');
  expect(
    await stub.deletePersonalSessionIfCurrent({
      ...target.receipt,
      generation: crypto.randomUUID(),
    })
  ).toBe(false);
  expect((await stub.getMetadata())?.auth.kiloSessionId).toBe(originalKiloId);

  // Drop the initial acknowledgment and restart the object before retrying.
  await stub.deletePersonalSessionIfCurrent(target.receipt);
  await evictAllDurableObjects();
  expect(await stub.getMetadata()).toBeNull();
  expect(await stub.preparePersonalSessionDeletion(identity)).toEqual({
    kind: 'deleted',
    receipt: target.receipt,
  });
  expect(
    await stub.registerSessionFromMetadata({ metadata: metadata(original), sandboxSelection })
  ).toMatchObject({ success: false, code: 'NOT_FOUND' });
  expect(
    await stub.createSessionWithInitialAdmission({
      metadata: metadata(original),
      sandboxSelection,
      message: promptPayload(messageId()),
    })
  ).toMatchObject({ success: false, code: 'NOT_FOUND' });
  expect(await stub.getMetadata()).toBeNull();

  const replacementKiloId = kiloSessionId();
  const replacementPeer = new FakeSandboxPeer();
  const release = vi.spyOn(replacementPeer, 'release');
  await installPeer(stub, replacementPeer);
  expect(
    await stub.registerSessionFromMetadata({
      metadata: metadata({ ...original, kiloSessionId: replacementKiloId }),
      sandboxSelection,
    })
  ).toEqual({ success: true });
  const replacement = await stub.preparePersonalSessionDeletion({
    ...identity,
    kiloSessionId: replacementKiloId,
  });
  expect(replacement?.kind).toBe('live');
  expect(await stub.deletePersonalSessionIfCurrent(target.receipt)).toBe(true);
  expect(release).not.toHaveBeenCalled();
  expect((await stub.getMetadata())?.auth.kiloSessionId).toBe(replacementKiloId);
});

it('refuses a correctly named organization runtime under personal deletion', async () => {
  const sessionId = newSessionId();
  const kiloId = kiloSessionId();
  const stub = await registerSession({
    sessionId,
    sandboxId: await generateSandboxId(sessionId),
    kiloSessionId: kiloId,
  });
  expect(
    await stub.preparePersonalSessionDeletion({
      ownerId: USER_ID,
      cloudAgentSessionId: sessionId,
      kiloSessionId: kiloId,
    })
  ).toBeNull();
  expect((await stub.getMetadata())?.identity.orgId).toBe(ORG_ID);
});

it('fences an absent runtime without releasing another incarnation registered before acknowledgment', async () => {
  const sessionId = newSessionId();
  const originalKiloId = kiloSessionId();
  const identity = {
    ownerId: USER_ID,
    cloudAgentSessionId: sessionId,
    kiloSessionId: originalKiloId,
  };
  const stub = sessions.getByName(sessionId);
  const target = await stub.preparePersonalSessionDeletion(identity);
  if (target?.kind !== 'absent') throw new Error('Expected an absent runtime');
  const peer = new FakeSandboxPeer();
  const release = vi.spyOn(peer, 'release');
  await installPeer(stub, peer);
  const replacementKiloId = kiloSessionId();
  const replacement = {
    sessionId,
    sandboxId: await generateSandboxId(sessionId),
    kiloSessionId: replacementKiloId,
    personal: true,
  };
  expect(
    await stub.registerSessionFromMetadata({
      metadata: metadata(replacement),
      sandboxSelection: { provider: 'cloudflare-containers' },
    })
  ).toEqual({ success: true });
  expect(await stub.deletePersonalSessionIfCurrent(target.receipt)).toBe(true);
  expect(release).not.toHaveBeenCalled();
  await evictAllDurableObjects();
  expect(await stub.preparePersonalSessionDeletion(identity)).toMatchObject({ kind: 'deleted' });
  expect((await stub.getMetadata())?.auth.kiloSessionId).toBe(replacementKiloId);
});

it('tears down a matching initial registration that wins the race with an absent-runtime fence', async () => {
  const sessionId = newSessionId();
  const kiloId = kiloSessionId();
  const identity = { ownerId: USER_ID, cloudAgentSessionId: sessionId, kiloSessionId: kiloId };
  const stub = sessions.getByName(sessionId);
  const target = await stub.preparePersonalSessionDeletion(identity);
  if (target?.kind !== 'absent') throw new Error('Expected an absent runtime');
  const peer = new FakeSandboxPeer();
  const release = vi.spyOn(peer, 'release');
  await installPeer(stub, peer);
  const input = {
    metadata: metadata({
      sessionId,
      sandboxId: await generateSandboxId(sessionId),
      kiloSessionId: kiloId,
      personal: true,
    }),
    sandboxSelection: { provider: 'cloudflare-containers' } as const,
  };
  expect(await stub.registerSessionFromMetadata(input)).toEqual({ success: true });
  const competing = await stub.preparePersonalSessionDeletion(identity);
  if (competing?.kind !== 'live' || competing.receipt.generation === null)
    throw new Error('Expected a concrete runtime generation');
  await stub.deletePersonalSessionIfCurrent(target.receipt);
  expect(release).toHaveBeenCalledOnce();
  await evictAllDurableObjects();
  expect(await stub.preparePersonalSessionDeletion(identity)).toEqual({
    kind: 'deleted',
    receipt: competing.receipt,
  });
  expect(await stub.deletePersonalSessionIfCurrent(target.receipt)).toBe(true);
  expect(await stub.registerSessionFromMetadata(input)).toMatchObject({
    success: false,
    code: 'NOT_FOUND',
  });
  expect(await stub.getMetadata()).toBeNull();
});

it('keeps the exact scoped receipt when legacy teardown wins after runtime preparation', async () => {
  const sessionId = newSessionId();
  const kiloId = kiloSessionId();
  const identity = { ownerId: USER_ID, cloudAgentSessionId: sessionId, kiloSessionId: kiloId };
  const stub = sessions.getByName(sessionId);
  const peer = new FakeSandboxPeer();
  const release = vi.spyOn(peer, 'release');
  await installPeer(stub, peer);
  await stub.registerSessionFromMetadata({
    metadata: metadata({
      sessionId,
      kiloSessionId: kiloId,
      sandboxId: await generateSandboxId(sessionId),
      personal: true,
    }),
    sandboxSelection: { provider: 'cloudflare-containers' },
  });
  const target = await stub.preparePersonalSessionDeletion(identity);
  if (target?.kind !== 'live') throw new Error('Expected a live runtime');
  await stub.deleteSession();
  expect(await stub.preparePersonalSessionDeletion(identity)).toEqual({
    kind: 'deleted',
    receipt: target.receipt,
  });
  expect(await stub.deletePersonalSessionIfCurrent(target.receipt)).toBe(true);
  expect(release).toHaveBeenCalledOnce();
});

describe('SandboxSessionV2 management and worktree-deletion RPCs (C1a)', () => {
  it('returns metadata and a small snapshot without serializing message history', async () => {
    const sessionId = newSessionId();
    const stub = await registerSession({
      sessionId,
      sandboxId: await generateSandboxId(sessionId),
      kiloSessionId: kiloSessionId(),
    });
    const summary = await requestSessionMetadataSummary(stub);
    const snapshot = await stub.getSession();
    expect(summary.metadata).toEqual(await stub.getMetadata());
    expect(summary.snapshot.type).toBe('found');
    expect(snapshot.type).toBe('found');
    if (snapshot.type !== 'found') throw new Error('Missing snapshot');
    const { messages, ...expected } = snapshot;
    expect(summary.snapshot).toEqual(expected);
    expect(summary.snapshot).not.toHaveProperty('messages');
    expect(summary.currentMessage).toBeNull();
    expect(messages).toEqual([]);
    const missing = sessions.get(sessions.idFromName(newSessionId()));
    expect(await requestSessionMetadataSummary(missing)).toEqual({
      metadata: null,
      snapshot: { type: 'session-not-found' },
      currentMessage: null,
      hostedStorageLimit: false,
    });
  });
  it('exposes interrupt and send without explicit hosted lifecycle operations', () => {
    const procedures = appRouter._def.procedures;
    expect(procedures).not.toHaveProperty('getHostedSessionLifecycle');
    expect(procedures).not.toHaveProperty('stopHostedSession');
    expect(procedures).not.toHaveProperty('resumeHostedSession');
    expect(procedures.interruptSession._def.type).toBe('mutation');
    expect(procedures.send._def.type).toBe('mutation');
    expect(procedures.listChildSessions._def.type).toBe('query');
  });

  it('exposes workspace snapshot recovery procedures', () => {
    const procedures = appRouter._def.procedures;
    expect(procedures.getWorkspaceSnapshotRecovery._def.type).toBe('query');
    expect(procedures.removeWorkspaceSnapshot._def.type).toBe('mutation');
  });

  it('forwards workspace snapshot metadata and removal to the sandbox peer', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = await registerSession({ sessionId, sandboxId, kiloSessionId: kiloSessionId() });
    const peer = new FakeSandboxPeer();
    peer.workspaceSnapshotRecovery = { capturedAt: 1_763_000_000_000 };
    await installPeer(stub, peer);

    await expect(stub.getWorkspaceSnapshotRecovery()).resolves.toEqual({
      capturedAt: 1_763_000_000_000,
    });
    await expect(stub.removeWorkspaceSnapshot()).resolves.toEqual({ success: true });
    expect(peer.removeWorkspaceSnapshotCalls).toEqual([sessionId]);
    await expect(stub.getWorkspaceSnapshotRecovery()).resolves.toBeNull();
  });

  it('reports nothing to discard without a registered sandbox', async () => {
    const stub = sessions.getByName(newSessionId());
    await expect(stub.getWorkspaceSnapshotRecovery()).resolves.toBeNull();
    await expect(stub.removeWorkspaceSnapshot()).resolves.toEqual({ success: true });
  });

  it('interrupts a turn without releasing its route and accepts the next message', async () => {
    const sessionId = newSessionId();
    const nativeSessionId = kiloSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const peer = new FakeSandboxPeer();
    peer.prepareView = peer.view('ready');
    let releaseCalls = 0;
    peer.release = async () => {
      releaseCalls += 1;
    };
    await installPeer(stub, peer);
    await installCapturedQueues(stub);
    const initialMessageId = messageId();
    const nextMessageId = messageId();
    await stub.createSessionWithInitialAdmission({
      metadata: metadata({ sessionId, kiloSessionId: nativeSessionId, sandboxId }),
      message: promptPayload(initialMessageId),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    await expect(stub.getSession()).resolves.toMatchObject({
      messages: [{ messageId: initialMessageId, state: 'accepted' }],
    });

    await stub.stop();
    await expect(stub.send(promptPayload(nextMessageId))).resolves.toEqual({ type: 'ok' });

    expect(peer.abortCalls).toEqual([sessionId]);
    expect(releaseCalls).toBe(0);
    expect(peer.prepareCalls).toHaveLength(1);
    expect(
      peer.deliverCalls.flatMap(payload => payload.messages.map(message => message.messageId))
    ).toEqual([initialMessageId, nextMessageId]);
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'ready' },
      messages: [
        { messageId: initialMessageId, state: 'cancelled' },
        { messageId: nextMessageId, state: 'accepted' },
      ],
    });
    await expect(stub.getMetadata()).resolves.toMatchObject({
      identity: { sessionId },
      auth: { kiloSessionId: nativeSessionId },
    });
  });

  it('forwards a real status websocket through the Session DO to the Sandbox DO', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = await registerSession({ sessionId, sandboxId, kiloSessionId: kiloSessionId() });
    const sandboxes = (
      env as unknown as { SANDBOX_CONTROL: DurableObjectNamespace<SandboxControlV2> }
    ).SANDBOX_CONTROL;
    const sandbox = sandboxes.getByName(sandboxId);
    await runInDurableObject(sandbox, async (instance, state) => {
      await instance.getAllocationState();
      await state.storage.put('control_plane_owner', USER_ID);
    });
    await runInDurableObject(stub, instance => {
      instance.sandboxPeerFor = id => sandboxes.getByName(id);
    });
    const response = await stub.fetch(
      new Request('https://worker.test/stream?sandboxStatus=true', {
        headers: { Upgrade: 'websocket' },
      })
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (!socket) throw new Error('Missing forwarded status websocket');
    const frame = new Promise<unknown>(resolve =>
      socket.addEventListener('message', event => resolve(JSON.parse(String(event.data))), {
        once: true,
      })
    );
    socket.accept();
    expect(await frame).toMatchObject({
      sessionId,
      streamEventType: 'cloud.sandbox.status',
      data: { status: 'sleeping' },
    });
    socket.close();
  });

  it('routes status subscriptions only to the registered sandbox and stored owner', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = await registerSession({ sessionId, sandboxId, kiloSessionId: kiloSessionId() });
    const peer = new FakeSandboxPeer();
    const routed: string[] = [];
    await runInDurableObject(stub, instance => {
      instance.sandboxPeerFor = id => {
        routed.push(id);
        return peer;
      };
    });
    const response = await stub.fetch(
      new Request(
        'https://worker.test/stream?sandboxStatus=true&ownerId=attacker&sandboxId=other&ticket=redeemed',
        { headers: { Upgrade: 'websocket' } }
      )
    );
    expect(await response.text()).toBe('status-stream');
    expect(routed).toEqual([sandboxId]);
    expect(peer.fetchCalls).toHaveLength(1);
    const url = new URL(peer.fetchCalls[0].url);
    expect(url.pathname).toBe('/status-stream');
    expect(url.searchParams.get('ownerId')).toBe(USER_ID);
    expect(url.searchParams.get('sessionId')).toBe(sessionId);
    // This ticket viewer has no UTS session to recheck, so its socket gets an end.
    expect(Number(url.searchParams.get('viewerExpiresAt'))).toBeGreaterThan(Date.now());
    expect(url.searchParams.has('ticket')).toBe(false);
    // The Kilo facade opens the same stream without a ticket and rechecks its own caller.
    await stub.fetch(
      new Request('https://session.internal/stream?sandboxStatus=true', {
        headers: { Upgrade: 'websocket' },
      })
    );
    expect(peer.fetchCalls).toHaveLength(2);
    expect(new URL(peer.fetchCalls[1].url).searchParams.has('viewerExpiresAt')).toBe(false);
    expect(
      (await stub.fetch(new Request('https://worker.test/stream?sandboxStatus=true'))).status
    ).toBe(426);
    await runInDurableObject(stub, instance => {
      instance.sandboxPeerFor = () => null;
    });
    expect(
      (
        await stub.fetch(
          new Request('https://worker.test/stream?sandboxStatus=true', {
            headers: { Upgrade: 'websocket' },
          })
        )
      ).status
    ).toBe(503);
    const missing = sessions.getByName(newSessionId());
    expect(
      (
        await missing.fetch(
          new Request('https://worker.test/stream?sandboxStatus=true', {
            headers: { Upgrade: 'websocket' },
          })
        )
      ).status
    ).toBe(404);
  });

  it('surfaces a transient sandbox status upgrade as unavailable without an application retry', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = await registerSession({ sessionId, sandboxId, kiloSessionId: kiloSessionId() });
    let attempts = 0;
    const unavailable = new FakeSandboxPeer();
    unavailable.fetch = async () => {
      throw Object.assign(new Error('Transient DO failure'), { retryable: true });
    };
    await runInDurableObject(stub, instance => {
      instance.sandboxPeerFor = () => {
        attempts += 1;
        return unavailable;
      };
    });
    const response = await stub.fetch(
      new Request('https://worker.test/stream?sandboxStatus=true', {
        headers: { Upgrade: 'websocket' },
      })
    );
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('Sandbox unavailable');
    expect(attempts).toBe(1);
  });

  it('reads the stored runtime location and returns null when unregistered', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = await registerSession({
      sessionId,
      sandboxId,
      kiloSessionId: kiloSessionId(),
    });

    const metadata = await stub.getMetadata();
    expect(metadata).not.toBeNull();
    expect(sessionRuntimeLocator(metadata!)).toMatchObject({
      cloudAgentSessionId: sessionId,
      kiloUserId: USER_ID,
      organizationId: ORG_ID,
      location: { sandboxId, provider: 'cloudflare-containers' },
    });

    await expect(sessions.getByName(newSessionId()).getMetadata()).resolves.toBeNull();
  });

  it('reports message work from the session snapshot', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const peer = new FakeSandboxPeer();
    await installPeer(stub, peer);
    const first = messageId();
    await stub.createSessionWithInitialAdmission({
      metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
      message: promptPayload(first),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });

    // The route is preparing, so the admitted message stays queued.
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      messages: [{ messageId: first, state: 'queued' }],
    });

    // A ready route delivers the queued message, which becomes accepted.
    peer.prepareView = peer.view('ready');
    await stub.onRoute(peer.view('ready'));
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      messages: [{ messageId: first, state: 'accepted' }],
    });
  });

  it('returns the latest stored event id on the session snapshot', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = await registerSession({
      sessionId,
      sandboxId,
      kiloSessionId: kiloSessionId(),
    });

    await expect(stub.getSession()).resolves.toMatchObject({ latestEventId: null });

    const insertedId = await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const [row] = await db
        .insert(events)
        .values({
          execution_id: '',
          session_id: sessionId,
          stream_event_type: 'kilocode',
          payload: JSON.stringify({ type: 'session.idle', properties: {} }),
          timestamp: 5,
        })
        .returning({ id: events.id });
      return row?.id ?? null;
    });

    await expect(stub.getSession()).resolves.toMatchObject({ latestEventId: insertedId });
  });

  it('reads the stored runtime-authorization status', async () => {
    const secret = 'test-nextauth-secret';

    // No stored authorization and a non-modern token: legacy.
    const legacySession = newSessionId();
    const legacyStub = await registerSession({
      sessionId: legacySession,
      sandboxId: await generateSandboxId(legacySession),
      kiloSessionId: kiloSessionId(),
    });
    await runInDurableObject(legacyStub, async (instance, state) => {
      const stored = await instance.getMetadata();
      if (!stored) throw new Error('Missing registered metadata');
      const legacy = { ...stored, auth: { ...stored.auth, kilocodeToken: NATIVE_KILO_TOKEN } };
      await state.storage.put('session_metadata', legacy);
      Object.assign(instance, { metadata: legacy });
    });
    await expect(legacyStub.getRuntimeAuthorizationStatus()).resolves.toMatchObject({
      state: 'legacy',
    });

    // A modern token with no stored authorization is revoked, not legacy.
    const revokedSession = newSessionId();
    const revokedStub = sessions.getByName(revokedSession);
    await installPeer(revokedStub, new FakeSandboxPeer());
    const registration = await revokedStub.registerSessionFromMetadata({
      metadata: metadata({
        sessionId: revokedSession,
        kiloSessionId: kiloSessionId(),
        sandboxId: await generateSandboxId(revokedSession),
        kiloToken: runtimeAuthorizedKiloToken(),
      }),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    expect(registration).toEqual({ success: true });
    await expect(revokedStub.getRuntimeAuthorizationStatus()).resolves.toMatchObject({
      state: 'revoked',
    });
    await expect(
      runInDurableObject(revokedStub, instance => instance.getRuntimeToken())
    ).rejects.toThrow('Runtime authorization has been revoked');

    // A stored active authorization is active; an expired one is revoked.
    const activeSession = newSessionId();
    const activeSandbox = await generateSandboxId(activeSession);
    const activeSeal = await sealFor(activeSession, secret);
    const activeStub = sessions.getByName(activeSession);
    await runInDurableObject(activeStub, instance => {
      instance.env.NEXTAUTH_SECRET = secret;
      instance.env.WORKER_URL = WORKER_URL;
      instance.sandboxPeerFor = () => new FakeSandboxPeer();
    });
    const admission = await activeStub.createSessionWithInitialAdmission({
      metadata: metadata({
        sessionId: activeSession,
        kiloSessionId: kiloSessionId(),
        sandboxId: activeSandbox,
        kiloToken: runtimeAuthorizedKiloToken(),
      }),
      message: promptPayload(messageId()),
      sandboxSelection: { provider: 'cloudflare-containers' },
      runtimeAuthorizationSeal: activeSeal,
    });
    expect(admission.success).toBe(true);
    await expect(activeStub.getRuntimeAuthorizationStatus()).resolves.toMatchObject({
      state: 'active',
    });

    const stored = await runInDurableObject(activeStub, (_instance, state) =>
      state.storage.get<Record<string, unknown>>('runtime_authorization')
    );
    expect(stored).toBeDefined();
    await runInDurableObject(activeStub, (_instance, state) =>
      state.storage.put('runtime_authorization', {
        ...stored,
        issuedAt: new Date(Date.now() - 7_200_000).toISOString(),
        delegationExpiresAt: new Date(Date.now() - 3_600_000).toISOString(),
      })
    );
    await expect(activeStub.getRuntimeAuthorizationStatus()).resolves.toMatchObject({
      state: 'expired',
    });
  });

  describe('model-preflight runtime renewal', () => {
    async function fixture() {
      const bindings = env as Env;
      const sessionId = newSessionId();
      const kiloId = kiloSessionId();
      const stub = getSandboxSessionStub(bindings, USER_ID, sessionId);
      await installPeer(stub, new FakeSandboxPeer());
      const secret = 'test-nextauth-secret';
      await runInDurableObject(stub, instance => {
        Object.defineProperty(instance, 'env', {
          value: {
            ...instance.env,
            NEXTAUTH_SECRET: secret,
            HYPERDRIVE: { connectionString: 'fixture' },
          },
          configurable: true,
          writable: true,
        });
      });
      const seal = await sealFor(sessionId, secret);
      expect(
        await stub.registerSessionFromMetadata({
          metadata: metadata({
            sessionId,
            kiloSessionId: kiloId,
            sandboxId: await generateSandboxId(sessionId),
          }),
          sandboxSelection: { provider: 'cloudflare-containers' },
          runtimeAuthorizationSeal: seal,
        })
      ).toEqual({ success: true });
      return { bindings, sessionId, kiloId, stub };
    }

    async function setLiveMembership(present: boolean) {
      const actual = await vi.importActual<typeof RuntimeAuthorizationModule>(
        '@kilocode/worker-utils/runtime-authorization'
      );
      vi.mocked(renewRuntimeAuthorization).mockImplementationOnce(input =>
        actual.renewRuntimeAuthorization({
          ...input,
          adapters: {
            getPrincipal: async ({ userId }) => ({
              id: userId,
              apiTokenPepper: null,
              blockedAt: null,
              blockedReason: null,
              isBot: false,
            }),
            getMembership: async () =>
              present ? { id: MEMBERSHIP_ID, role: 'member', organizationDeletedAt: null } : null,
          },
        })
      );
    }

    function sendPrompt(
      { bindings, sessionId, kiloId }: Awaited<ReturnType<typeof fixture>>,
      id?: string
    ) {
      const request = new Request(`${WORKER_URL}/trpc/sendMessageV2`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cloudAgentSessionId: sessionId,
          messageId: id,
          payload: { type: 'prompt', prompt: 'hello', mode: 'code', model: 'test/model' },
        }),
      });
      return fetchRequestHandler({
        endpoint: '/trpc',
        req: request,
        router: appRouter,
        createContext: () => ({
          request,
          env: { ...bindings, KILOCODE_BACKEND_BASE_URL: 'https://model-catalog.invalid' },
          userId: USER_ID,
          authToken: unsignedKiloToken({ aud: 'cloud-agent-next' }),
          validatedSessionAccess: {
            cloudAgentSessionId: sessionId,
            kiloUserId: USER_ID,
            kiloSessionId: kiloId,
            organizationId: ORG_ID,
          },
        }),
      });
    }

    it('returns a terminal HTTP refusal before admitting a send whose renewal is revoked', async () => {
      const session = await fixture();
      await setLiveMembership(false);
      const response = await sendPrompt(session, messageId());

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        error: {
          message: 'Runtime authorization denied',
          data: { code: 'FORBIDDEN', clientError: { code: 'FORBIDDEN', retryable: false } },
        },
      });
      await expect(session.stub.getRuntimeToken('kilo-api', 'return-revoked')).resolves.toEqual({
        type: 'revoked',
      });
      await expect(session.stub.getSession()).resolves.toMatchObject({ messages: [] });
    });

    it.each([
      'internal error; reference = testref123',
      'Durable Object reset because its code was updated.',
    ])(
      'returns HTTP 503 without admitting an unkeyed send after a token RPC failure: %s',
      async message => {
        const session = await fixture();
        using tokenRpc = vi
          .spyOn(SandboxSessionV2.prototype, 'getRuntimeToken')
          .mockImplementation(async () => {
            throw new Error(message);
          });

        const response = await sendPrompt(session);

        expect(tokenRpc).toHaveBeenCalledExactlyOnceWith('kilo-api', 'return-revoked');
        expect(response.status).toBe(503);
        const body = await response.text();
        expect(body).not.toContain(message);
        expect(JSON.parse(body)).toMatchObject({
          error: {
            message: 'Could not check model availability for this session',
            data: { code: 'SERVICE_UNAVAILABLE' },
          },
        });
        await expect(session.stub.getSession()).resolves.toMatchObject({ messages: [] });
      }
    );

    async function setSecretReadFailure(
      session: Awaited<ReturnType<typeof fixture>>,
      reason: 'unavailable' | 'denied' | 'missing' | 'not_granted'
    ) {
      await runInDurableObject(session.stub, instance => {
        Object.defineProperty(instance, 'env', {
          value: {
            ...instance.env,
            NEXTAUTH_SECRET: {
              get: async () => {
                throw new SecretUnavailableError(reason);
              },
            },
          },
          configurable: true,
          writable: true,
        });
      });
    }

    it('returns HTTP 503 on a transient session secret-read failure during renewal', async () => {
      const session = await fixture();
      await setSecretReadFailure(session, 'unavailable');

      await expect(session.stub.getRuntimeToken('kilo-api', 'return-revoked')).resolves.toEqual({
        type: 'unavailable',
      });
      await expect(
        runInDurableObject(session.stub, instance => instance.getRuntimeToken())
      ).rejects.toThrow();

      const response = await sendPrompt(session);

      expect(response.status).toBe(503);
      const body = await response.text();
      expect(JSON.parse(body)).toMatchObject({
        error: {
          message: 'Could not check model availability for this session',
          data: { code: 'SERVICE_UNAVAILABLE' },
        },
      });
      await expect(session.stub.getSession()).resolves.toMatchObject({ messages: [] });
    });

    it.each(['denied', 'missing', 'not_granted'] as const)(
      'returns HTTP 500 on a non-retryable session secret-read failure: %s',
      async reason => {
        const session = await fixture();
        await setSecretReadFailure(session, reason);

        const response = await sendPrompt(session);

        expect(response.status).toBe(500);
        await expect(session.stub.getSession()).resolves.toMatchObject({ messages: [] });
      }
    );

    it('still renews valid authorization and does not misclassify an operational failure', async () => {
      const { stub } = await fixture();
      vi.mocked(renewRuntimeAuthorization).mockRejectedValueOnce(new Error('Issuer unavailable'));
      await runInDurableObject(stub, async instance => {
        await expect(instance.getRuntimeToken('kilo-api', 'return-revoked')).rejects.toThrow(
          'Issuer unavailable'
        );
      });

      await setLiveMembership(true);
      const outcome = await stub.getRuntimeToken('kilo-api', 'return-revoked');
      expect(typeof outcome).toBe('string');
      const stored = await stub.getMetadata();
      expect(outcome === stored?.auth.kilocodeToken).toBe(true);
      expect(outcome !== runtimeAuthorizedKiloToken()).toBe(true);
    });
  });

  describe('runtime authorization RPCs on a NEXTAUTH_SECRET read failure', () => {
    async function fixture() {
      const sessionId = newSessionId();
      const kiloId = kiloSessionId();
      const sandboxId = await generateSandboxId(sessionId);
      const stub = await registerSession({
        sessionId,
        sandboxId,
        kiloSessionId: kiloId,
        workspacePath: '/workspace',
      });
      return { sessionId, kiloId, sandboxId, stub };
    }

    async function setSecretReadFailure(
      session: Awaited<ReturnType<typeof fixture>>,
      reason: 'unavailable' | 'denied' | 'missing' | 'not_granted'
    ) {
      await runInDurableObject(session.stub, instance => {
        Object.defineProperty(instance, 'env', {
          value: {
            ...instance.env,
            NEXTAUTH_SECRET: {
              get: async () => {
                throw new SecretUnavailableError(reason);
              },
            },
          },
          configurable: true,
          writable: true,
        });
      });
    }

    it('reports unavailable for commit signing on a retryable failure and denies a permanent one', async () => {
      const session = await fixture();
      await setSecretReadFailure(session, 'unavailable');
      await expect(session.stub.authorizeGitCommitSigning('handle')).resolves.toEqual({
        type: 'unavailable',
      });

      await setSecretReadFailure(session, 'denied');
      await expect(session.stub.authorizeGitCommitSigning('handle')).resolves.toEqual({
        type: 'denied',
        reason: 'handle_invalid',
        sandboxId: session.sandboxId,
      });
    });

    it('reports unavailable for expired-authorization recovery on a retryable failure and denies a permanent one', async () => {
      const session = await fixture();
      const input = {
        ownerId: USER_ID,
        expectedOldId: 'authorization-1',
        runtimeAuthorizationSeal: 'seal',
        runtimeToken: 'runtime-token',
      };
      await setSecretReadFailure(session, 'unavailable');
      await expect(session.stub.recoverExpiredRuntimeAuthorization(input)).resolves.toEqual({
        status: 'unavailable',
      });

      await setSecretReadFailure(session, 'denied');
      await expect(session.stub.recoverExpiredRuntimeAuthorization(input)).resolves.toEqual({
        status: 'denied',
      });
    });
  });

  it('serves every stored per-destination token and refuses a caller without a destination', async () => {
    const secret = 'test-nextauth-secret';
    const sessionId = newSessionId();
    const stub = sessions.getByName(sessionId);
    await runInDurableObject(stub, instance => {
      instance.env.NEXTAUTH_SECRET = secret;
      instance.env.WORKER_URL = WORKER_URL;
      instance.sandboxPeerFor = () => new FakeSandboxPeer();
    });
    const admission = await stub.createSessionWithInitialAdmission({
      metadata: metadata({
        sessionId,
        kiloSessionId: kiloSessionId(),
        sandboxId: await generateSandboxId(sessionId),
        kiloToken: runtimeAuthorizedKiloToken(),
      }),
      message: promptPayload(messageId()),
      sandboxSelection: { provider: 'cloudflare-containers' },
      runtimeAuthorizationSeal: await sealFor(sessionId, secret),
    });
    expect(admission.success).toBe(true);

    const unsigned = (claims: Record<string, unknown>) =>
      `${b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}.sig`;
    const storeTokens = (expiresInMs: number) =>
      runInDurableObject(stub, async (instance, state) => {
        const authorization = await state.storage.get<{ id: string }>('runtime_authorization');
        const stored = await instance.getMetadata();
        if (!authorization || !stored) throw new Error('Missing runtime authorization fixture');
        const exp = Math.floor((Date.now() + expiresInMs) / 1000);
        const token = (aud: string) =>
          unsigned({ aud, exp, runtimeAuthorization: { id: authorization.id } });
        const runtimeTokens = {
          'kilo-api': token('kilo-api'),
          'kilo-gateway': token('kilo-gateway'),
          'session-ingest': token('session-ingest'),
        };
        const updated = {
          ...stored,
          auth: {
            ...stored.auth,
            kilocodeToken: runtimeTokens['kilo-api'],
            runtimeTokens,
          },
        };
        await state.storage.put('session_metadata', updated);
        Object.assign(instance, { metadata: updated });
        return runtimeTokens;
      });

    const reusable = await storeTokens(30 * 60_000);
    await runInDurableObject(stub, async instance => {
      for (const destination of ['kilo-api', 'kilo-gateway', 'session-ingest'] as const) {
        await expect(instance.getRuntimeToken(destination)).resolves.toBe(reusable[destination]);
      }
      // A caller without a destination never gets a split token.
      await expect(instance.getRuntimeToken()).rejects.toThrow(
        'Runtime token destination required'
      );
    });

    const due = await storeTokens(60_000);
    await runInDurableObject(stub, async instance => {
      await expect(instance.getRuntimeToken()).rejects.toThrow(
        'Runtime token destination required'
      );
      expect((await instance.getMetadata())?.auth.runtimeTokens).toEqual(due);
    });
    await expect(stub.getRuntimeAuthorizationStatus()).resolves.toMatchObject({ state: 'active' });
  });

  it('rejects invalid modern proxy configuration without installing session or authorization state', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    await installPeer(stub, new FakeSandboxPeer());
    await runInDurableObject(stub, instance => {
      instance.env.WORKER_URL = undefined;
    });
    const result = await stub.registerSessionFromMetadata({
      metadata: metadata({
        sessionId,
        sandboxId,
        kiloSessionId: kiloSessionId(),
        kiloToken: runtimeAuthorizedKiloToken(),
      }),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    expect(result).toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      error: 'Runtime credential proxy configuration is unavailable',
    });
    expect(await stub.getMetadata()).toBeNull();
    expect(await stub.getSession()).toEqual({ type: 'session-not-found' });
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get('session_metadata')).toBeUndefined();
      expect(await state.storage.get('control_plane_session')).toBeUndefined();
      expect(await state.storage.get('runtime_authorization')).toBeUndefined();
    });
  });

  it('deletes the session, releases its route and wipes its storage idempotently', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const peer = new FakeSandboxPeer();
    const releaseCalls: string[] = [];
    peer.release = async payload => {
      releaseCalls.push(payload.sessionId);
    };
    await installPeer(stub, peer);
    await stub.createSessionWithInitialAdmission({
      metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
      message: promptPayload(messageId()),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });

    await expect(stub.getSession()).resolves.toMatchObject({ type: 'found' });

    await stub.deleteSession();

    expect(releaseCalls).toEqual([sessionId]);
    await expect(stub.getSession()).resolves.toEqual({ type: 'session-not-found' });
    await expect(stub.getMetadata()).resolves.toBeNull();
    await expect(
      runInDurableObject(stub, (_instance, state) => state.storage.get('control_plane_session'))
    ).resolves.toBeUndefined();

    // A second delete is a no-op and does not release again.
    await stub.deleteSession();
    expect(releaseCalls).toEqual([sessionId]);
  });

  it('clears cached session-ingest parent state and the held runtime token on delete', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    await installPeer(stub, new FakeSandboxPeer());
    await stub.createSessionWithInitialAdmission({
      metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
      message: promptPayload(messageId()),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    const parent = {
      parentId: '0f1e2d3c-4b5a-4968-8776-655443322110',
      rootSessionId: 'ses_0123456789abcdefghijklmnop',
      orgId: null,
    };
    const heldFor = (instance: SandboxSessionV2): HeldRuntimeTokenContainer =>
      (instance as unknown as { sessionIngestRuntimeHeld: HeldRuntimeTokenContainer })
        .sessionIngestRuntimeHeld;
    await runInDurableObject(stub, async (instance, state) => {
      await recordSessionIngestRuntimeParent(state.storage, parent);
      const held = heldFor(instance);
      // Populate the in-memory parent cache without minting a token.
      await expect(
        sessionIngestRuntimeToken({
          env: instance.env,
          storage: state.storage,
          held,
          beforeMint: async () => false,
        })
      ).rejects.toBeInstanceOf(SessionIngestRuntimeDeniedError);
      held.current = {
        parentId: parent.parentId,
        token: 'held-token',
        renewAt: Number.MAX_SAFE_INTEGER,
      };
    });

    await stub.deleteSession();

    await runInDurableObject(stub, async (instance, state) => {
      const held = heldFor(instance);
      expect(await state.storage.get(SESSION_INGEST_RUNTIME_PARENT_KEY)).toBeUndefined();
      expect(held.current).toBeNull();
      await expect(
        sessionIngestRuntimeToken({
          env: instance.env,
          storage: state.storage,
          held,
          beforeMint: async () => false,
        })
      ).resolves.toBeUndefined();
    });
  });

  it('returns the worktree runtime location and rejects a foreign worktree', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const worktree = worktreeId();
    const kilo = kiloSessionId();
    const workspacePath = `/workspace/worktrees/${worktree}`;
    const stub = await registerSession({
      sessionId,
      sandboxId,
      kiloSessionId: kilo,
      worktreeId: worktree,
      workspacePath,
    });

    await expect(
      stub.beginWorktreeDeletion({
        worktreeId: worktree,
        kiloSessionId: kilo,
        ownerId: USER_ID,
        organizationId: ORG_ID,
      })
    ).resolves.toEqual({
      location: { sandboxId, provider: 'cloudflare-containers' },
      children: [],
      directory: '/workspace/app',
    });

    await expect(
      runInDurableObject(stub, instance =>
        instance.beginWorktreeDeletion({
          worktreeId: worktreeId(),
          kiloSessionId: kilo,
          ownerId: USER_ID,
          organizationId: ORG_ID,
        })
      )
    ).rejects.toThrow('Worktree identity conflict');

    await expect(
      sessions.getByName(newSessionId()).beginWorktreeDeletion({
        worktreeId: worktree,
        kiloSessionId: kilo,
        ownerId: USER_ID,
      })
    ).resolves.toEqual({ location: null, children: [], directory: null });
  });

  it('reads child Kilo sessions from the stored event log', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const worktree = worktreeId();
    const ownKilo = kiloSessionId();
    const firstChild = kiloSessionId();
    const secondChild = kiloSessionId();
    const workspacePath = `/workspace/worktrees/${worktree}`;
    const stub = await registerSession({
      sessionId,
      sandboxId,
      kiloSessionId: ownKilo,
      worktreeId: worktree,
      workspacePath,
    });

    const created = (id: string, parentID: string, directory: string) =>
      JSON.stringify({
        type: 'session.created',
        event: 'session.created',
        properties: { info: { id, parentID, directory } },
      });

    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      await db.insert(events).values([
        {
          execution_id: '',
          session_id: sessionId,
          stream_event_type: 'kilocode',
          payload: created(firstChild, ownKilo, '/workspace/app'),
          timestamp: 1,
          entity_id: `session/${firstChild}`,
        },
        // A child in another directory is not part of this worktree.
        {
          execution_id: '',
          session_id: sessionId,
          stream_event_type: 'kilocode',
          payload: created(secondChild, ownKilo, '/workspace/other'),
          timestamp: 3,
          entity_id: `session/${secondChild}`,
        },
        // The session's own Kilo session is excluded.
        {
          execution_id: '',
          session_id: sessionId,
          stream_event_type: 'kilocode',
          payload: created(ownKilo, firstChild, '/workspace/app'),
          timestamp: 4,
          entity_id: `session/${ownKilo}`,
        },
      ]);
      // A repeat update of the same child must not duplicate the lineage.
      await db
        .insert(events)
        .values({
          execution_id: '',
          session_id: sessionId,
          stream_event_type: 'kilocode',
          payload: created(firstChild, ownKilo, '/workspace/app'),
          timestamp: 2,
          entity_id: `session/${firstChild}`,
        })
        .onConflictDoUpdate({
          target: events.entity_id,
          set: {
            payload: created(firstChild, ownKilo, '/workspace/app'),
            timestamp: 2,
          },
        });
    });

    const begin = await stub.beginWorktreeDeletion({
      worktreeId: worktree,
      kiloSessionId: ownKilo,
      ownerId: USER_ID,
      organizationId: ORG_ID,
    });
    expect(begin.children).toEqual([{ sessionId: firstChild, parentSessionId: ownKilo }]);
  });

  it('finishes worktree deletion by wiping the session storage', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const worktree = worktreeId();
    const stub = await registerSession({
      sessionId,
      sandboxId,
      kiloSessionId: kiloSessionId(),
      worktreeId: worktree,
      workspacePath: `/workspace/worktrees/${worktree}`,
    });

    await expect(stub.getSession()).resolves.toMatchObject({ type: 'found' });
    await stub.finishWorktreeDeletion(worktree);

    await expect(stub.getSession()).resolves.toEqual({ type: 'session-not-found' });
    await expect(stub.getMetadata()).resolves.toBeNull();
    // A repeated finish is a no-op.
    await expect(stub.finishWorktreeDeletion(worktree)).resolves.toBeUndefined();
  });

  it('purges the session for its own worktree id', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const worktree = worktreeId();
    const stub = await registerSession({
      sessionId,
      sandboxId,
      kiloSessionId: kiloSessionId(),
      worktreeId: worktree,
      workspacePath: `/workspace/worktrees/${worktree}`,
    });

    await expect(
      runInDurableObject(stub, instance => instance.finishWorktreeDeletion(worktreeId()))
    ).rejects.toThrow(/Worktree identity conflict/);
    await expect(stub.getSession()).resolves.toMatchObject({ type: 'found' });
    await expect(stub.getMetadata()).resolves.not.toBeNull();

    await stub.finishWorktreeDeletion(worktree);
    await expect(stub.getSession()).resolves.toEqual({ type: 'session-not-found' });
  });

  it('purges a registered session that stores no metadata', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = await registerSession({
      sessionId,
      sandboxId,
      kiloSessionId: kiloSessionId(),
    });
    await runInDurableObject(stub, (_instance, state) => state.storage.delete('session_metadata'));
    await evictAllDurableObjects();

    await expect(stub.getSession()).resolves.toMatchObject({ type: 'found' });
    await stub.finishWorktreeDeletion(worktreeId());

    await expect(stub.getSession()).resolves.toEqual({ type: 'session-not-found' });
  });

  it('settles open messages as interrupted and reports them before deleting', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const peer = new FakeSandboxPeer();
    peer.prepareView = peer.view('ready');
    await installPeer(stub, peer);
    const captured = await installCapturedQueues(stub);

    const accepted = messageId();
    await stub.createSessionWithInitialAdmission({
      metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
      message: promptPayload(accepted),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    // A second message whose delivery is not ready stays queued beside it.
    peer.deliverResult = 'not_ready';
    const queued = messageId();
    await stub.send(promptPayload(queued));

    const snapshot = await stub.getSession();
    if (snapshot.type !== 'found') throw new Error('expected a found session');
    const states = new Map(snapshot.messages.map(message => [message.messageId, message.state]));
    expect(states.get(accepted)).toBe('accepted');
    expect(states.get(queued)).toBe('queued');
    await runInDurableObject(stub, (_instance, state) => {
      const now = Date.now();
      const scheduled = createCloudWakeups(drizzle(state.storage, { logger: false })).schedule(
        { action: 'schedule', callId: 'call-1', delay: '1h', prompt: 'Read the private report.' },
        now,
        now + 24 * 60 * 60 * 1000,
        'snapshot'
      );
      expect(scheduled.ok).toBe(true);
    });

    await stub.deleteSession();

    // Every open message reached a terminal report/callback before the wipe.
    expect(captured.reports.map(report => report.run.messageId).sort()).toEqual(
      [accepted, queued].sort()
    );
    expect(captured.reports.every(report => report.run.status === 'interrupted')).toBe(true);
    expect(captured.callbacks[0]?.payload.status).toBe('interrupted');

    await expect(stub.getSession()).resolves.toEqual({ type: 'session-not-found' });
    const rows = await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      return [
        ...db.select().from(controlPlaneMessages).all(),
        ...db.select().from(cloudWakeups).all(),
      ];
    });
    expect(rows).toEqual([]);
  });

  it('leaves the session intact when release fails, then completes on retry', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const peer = new FakeSandboxPeer();
    let releaseCalls = 0;
    peer.release = async () => {
      releaseCalls += 1;
      throw new Error('release unavailable');
    };
    await installPeer(stub, peer);
    await stub.registerSessionFromMetadata({
      metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });

    // A permanent release failure aborts before the wipe, so deletion retries.
    await expect(runInDurableObject(stub, instance => instance.deleteSession())).rejects.toThrow();
    expect(releaseCalls).toBe(1);
    await expect(stub.getSession()).resolves.toMatchObject({ type: 'found' });
    await expect(stub.getMetadata()).resolves.not.toBeNull();

    peer.release = async () => {};
    await stub.deleteSession();
    await expect(stub.getSession()).resolves.toEqual({ type: 'session-not-found' });
  });

  it('does not persist a send that is queued behind a delete', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    await installPeer(stub, new FakeSandboxPeer());
    await stub.registerSessionFromMetadata({
      metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });

    const racing = messageId();
    await runInDurableObject(stub, async instance => {
      // delete is enqueued first; the send that follows runs after the wipe.
      const deleted = instance.deleteSession();
      const sent = instance.send(promptPayload(racing));
      await deleted;
      await sent;
    });

    await expect(stub.getSession()).resolves.toEqual({ type: 'session-not-found' });
    const rows = await runInDurableObject(stub, (_instance, state) =>
      drizzle(state.storage, { logger: false }).select().from(controlPlaneMessages).all()
    );
    expect(rows).toEqual([]);
  });

  it('suppresses worktree capture while deleting', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = await registerSession({ sessionId, sandboxId, kiloSessionId: kiloSessionId() });

    let suppressCalls = 0;
    await runInDurableObject(stub, instance => {
      const wrapper = (instance as unknown as { worktreeChanges: { suppress: () => void } })
        .worktreeChanges;
      const original = wrapper.suppress.bind(wrapper);
      wrapper.suppress = () => {
        suppressCalls += 1;
        original();
      };
    });

    await stub.deleteSession();
    expect(suppressCalls).toBe(1);
  });
});

describe('hosted storage state on stream connect', () => {
  async function readHostedStateOnConnect(stub: DurableObjectStub<SandboxSessionV2>) {
    const response = await stub.fetch(
      new Request('https://worker.test/stream', { headers: { Upgrade: 'websocket' } })
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (!socket) throw new Error('Missing stream websocket');
    const frames: { streamEventType: string }[] = [];
    const hosted = new Promise<{ cloudSessionId: string; hostedStorageLimit: boolean }>(
      (resolve, reject) => {
        socket.addEventListener('message', event => {
          const frame = JSON.parse(String(event.data)) as {
            streamEventType: string;
            data?: unknown;
          };
          frames.push(frame);
          if (frame.streamEventType === 'cloud.hosted.status') {
            resolve(frame.data as { cloudSessionId: string; hostedStorageLimit: boolean });
          }
        });
        socket.addEventListener('close', () =>
          reject(new Error('Stream closed before the hosted state'))
        );
      }
    );
    socket.accept();
    try {
      const state = await hosted;
      const connectedIndex = frames.findIndex(frame => frame.streamEventType === 'connected');
      const hostedIndex = frames.findIndex(
        frame => frame.streamEventType === 'cloud.hosted.status'
      );
      expect(connectedIndex).toBeGreaterThanOrEqual(0);
      expect(hostedIndex).toBeGreaterThan(connectedIndex);
      return state;
    } finally {
      socket.close();
    }
  }

  async function openHostedStream(stub: DurableObjectStub<SandboxSessionV2>) {
    const response = await stub.fetch(
      new Request('https://worker.test/stream', { headers: { Upgrade: 'websocket' } })
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (!socket) throw new Error('Missing stream websocket');
    const queued: { cloudSessionId: string; hostedStorageLimit: boolean }[] = [];
    const waiters: ((state: { cloudSessionId: string; hostedStorageLimit: boolean }) => void)[] =
      [];
    socket.addEventListener('message', event => {
      const frame = JSON.parse(String(event.data)) as { streamEventType: string; data?: unknown };
      if (frame.streamEventType !== 'cloud.hosted.status') return;
      const state = frame.data as { cloudSessionId: string; hostedStorageLimit: boolean };
      const waiter = waiters.shift();
      if (waiter) waiter(state);
      else queued.push(state);
    });
    socket.accept();
    return {
      nextHosted: () => {
        const state = queued.shift();
        if (state) return Promise.resolve(state);
        return new Promise<{ cloudSessionId: string; hostedStorageLimit: boolean }>(resolve =>
          waiters.push(resolve)
        );
      },
      close: () => socket.close(),
    };
  }

  it('sends the current refusal after the bootstrap snapshot on every connect', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = await registerSession({ sessionId, sandboxId, kiloSessionId: kiloSessionId() });
    // The metadata read that opens a chat happens before the refusal is known.
    expect((await requestSessionMetadataSummary(stub)).hostedStorageLimit).toBe(false);

    await runInDurableObject(stub, (_instance, state) => {
      recordHostedRefusal(state.storage.kv, 'tenant_budget_exceeded');
    });

    await expect(readHostedStateOnConnect(stub)).resolves.toEqual({
      cloudSessionId: sessionId,
      hostedStorageLimit: true,
    });
    // The push is independent of the transcript cursor: a later connect sends it again.
    await expect(readHostedStateOnConnect(stub)).resolves.toEqual({
      cloudSessionId: sessionId,
      hostedStorageLimit: true,
    });
  });

  it('sends false after a backfill clears the refusal', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = await registerSession({ sessionId, sandboxId, kiloSessionId: kiloSessionId() });
    await runInDurableObject(stub, (_instance, state) => {
      recordHostedRefusal(state.storage.kv, 'tenant_budget_exceeded');
    });
    await runInDurableObject(stub, (_instance, state) => {
      clearHostedRefusal(state.storage.kv);
    });

    await expect(readHostedStateOnConnect(stub)).resolves.toEqual({
      cloudSessionId: sessionId,
      hostedStorageLimit: false,
    });
  });

  it('pushes a refusal and its clear to an already-open chat', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    await installPeer(stub, new FakeSandboxPeer());
    let hostedRow: { producerEpoch: number } | null = null;

    await runInDurableObject(stub, (_instance, state) => {
      // Keep the registration's background attempt pending until the socket is open.
      state.storage.kv.put('hosted_precreate_retry_at', Date.now() + 3_600_000);
    });
    await runInDurableObject(stub, instance => {
      instance.env.SESSION_SYNC = {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          if (url.pathname.endsWith('/precreate')) {
            return Response.json(
              {
                error: {
                  code: 'tenant_budget_exceeded',
                  message: 'The tenant storage budget is exhausted',
                },
              },
              { status: 413 }
            );
          }
          if (url.pathname.endsWith('/advance-lease')) {
            if (hostedRow === null)
              return Response.json(
                { error: { code: 'session_not_found', message: 'missing' } },
                { status: 404 }
              );
            const body = (await request.json()) as {
              expectedEpoch?: number;
            };
            if (body.expectedEpoch !== hostedRow.producerEpoch)
              return Response.json(
                { error: { code: 'epoch_conflict', message: 'moved' } },
                { status: 409 }
              );
            hostedRow = { producerEpoch: hostedRow.producerEpoch + 1 };
            return Response.json({
              producerEpoch: hostedRow.producerEpoch,
              allocationID: 'alloc-a',
            });
          }
          return new Response('route not modeled', { status: 501 });
        },
      } as unknown as Fetcher;
      instance.env.STS = createTestStsDouble();
    });
    await stub.registerSessionFromMetadata({
      metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });

    const stream = await openHostedStream(stub);
    try {
      await expect(stream.nextHosted()).resolves.toEqual({
        cloudSessionId: sessionId,
        hostedStorageLimit: false,
      });

      await runInDurableObject(stub, async (instance, state) => {
        state.storage.kv.put('hosted_precreate_retry_at', 0);
        await instance.alarm();
      });
      await expect(stream.nextHosted()).resolves.toEqual({
        cloudSessionId: sessionId,
        hostedStorageLimit: true,
      });

      // A backfilled row binds on the next upload and clears the reason.
      hostedRow = { producerEpoch: 0 };
      await runInDurableObject(stub, async instance => {
        await instance.ensureHostedLease({
          allocationID: 'alloc-a',
          wrapperInstanceID: 'wrapper-1',
          incarnationSeq: 1,
        });
      });
      await expect(stream.nextHosted()).resolves.toEqual({
        cloudSessionId: sessionId,
        hostedStorageLimit: false,
      });
    } finally {
      stream.close();
    }
  });
});
