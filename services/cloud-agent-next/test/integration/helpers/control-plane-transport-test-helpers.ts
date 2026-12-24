import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './fake-credentials.js';
import { env, runInDurableObject } from 'cloudflare:test';
import { desc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { expect } from 'vitest';
import type { SandboxSessionV2 } from '../../../src/control-plane/session/session-do.js';
import { controlPlaneMessages, events } from '../../../src/control-plane/session/sqlite-schema.js';
import type { HostedGitHubRepositories } from '../../../src/persistence/hosted-github-repositories.js';
import type { SessionEnvironmentReference } from '../../../src/environment-build/reference.js';
import { parseSessionMetadata } from '../../../src/persistence/session-metadata.js';
import { generateSandboxId } from '../../../src/sandbox-id.js';
import type { ControlPlanePromptPayload } from '../../../src/shared/control-plane-protocol.js';
import { FakeSandboxPeer } from './fake-sandbox-peer.js';

export const sessions = (
  env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> }
).SANDBOX_SESSION;
export const RECOVERY_KEY = 'control_plane_transport_recovery_at';

export function prompt(messageId: string): ControlPlanePromptPayload {
  return {
    messageId,
    turn: { type: 'prompt', prompt: messageId },
    agent: { mode: 'code', model: 'test/model' },
  };
}

export async function installPeer(
  stub: DurableObjectStub<SandboxSessionV2>,
  peer: FakeSandboxPeer
) {
  await runInDurableObject(stub, instance => {
    instance.sandboxPeerFor = () => peer;
  });
}

export async function setup(
  hostedGitHubRepositories?: HostedGitHubRepositories,
  environment?: SessionEnvironmentReference
) {
  const hostedWorkspace = hostedGitHubRepositories !== undefined || environment !== undefined;
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const stub = sessions.getByName(sessionId);
  const peer = new FakeSandboxPeer();
  await runInDurableObject(stub, instance => {
    instance.env.CLOUD_AGENT_REPORT_QUEUE = { send: async () => {} } as never;
    instance.env.CALLBACK_QUEUE = { send: async () => {} } as never;
  });
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const registered = await stub.registerSessionFromMetadata({
    metadata: parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: {
        sessionId,
        userId: 'user_transport',
        ...(hostedWorkspace ? { orgId: '123e4567-e89b-42d3-a456-426614174001' } : {}),
        createdOnPlatform: 'cloud-agent-web',
      },
      auth: { kiloSessionId, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
      agent: { mode: 'code', model: 'test/model' },
      repository: {
        type: 'github',
        repo: 'acme/widgets',
        upstreamBranch: 'main',
        ...(hostedGitHubRepositories
          ? { githubIntegrationId: hostedGitHubRepositories.integrationId }
          : {}),
      },
      hostedGitHubRepositories,
      ...(environment ? { environment } : {}),
      callback: { target: { url: 'https://callback.test/hook' } },
      workspace: {
        sandboxId: await generateSandboxId(sessionId),
        sandboxProvider: 'cloudflare-containers',
        ...(hostedWorkspace
          ? {
              worktreeId: 'worktree_123e4567-e89b-42d3-a456-426614174002',
              generatedBranchName: 'kilo/test',
            }
          : {}),
        branchName: hostedWorkspace ? 'main' : 'kilo/test',
      },
      lifecycle: { version: 1, timestamp: 1 },
    }),
    sandboxSelection: { provider: 'cloudflare-containers' },
  });
  expect(registered).toEqual({ success: true });
  await installPeer(stub, peer);
  return { stub, peer, sessionId };
}

export async function rows(stub: DurableObjectStub<SandboxSessionV2>) {
  return runInDurableObject(stub, (_instance, state) =>
    drizzle(state.storage).select().from(controlPlaneMessages)
  );
}

export type StoredRecovery = { dueAt: number; since?: number };

export async function storedRecovery(
  stub: DurableObjectStub<SandboxSessionV2>
): Promise<StoredRecovery | undefined> {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.get<StoredRecovery>(RECOVERY_KEY)
  );
}

export async function recoveryAt(stub: DurableObjectStub<SandboxSessionV2>) {
  return (await storedRecovery(stub))?.dueAt;
}

export async function latestCloudStatus(stub: DurableObjectStub<SandboxSessionV2>) {
  return runInDurableObject(stub, (_instance, state) => {
    const [row] = drizzle(state.storage)
      .select()
      .from(events)
      .where(eq(events.stream_event_type, 'cloud.status'))
      .orderBy(desc(events.id))
      .limit(1)
      .all();
    return row === undefined
      ? undefined
      : (JSON.parse(row.payload) as { cloudStatus: { type: string; message?: string } })
          .cloudStatus;
  });
}

export async function freshConnectedSnapshot(
  stub: DurableObjectStub<SandboxSessionV2>
): Promise<unknown> {
  const stream = await stub.fetch('https://example.com/stream?replay=false', {
    headers: { Upgrade: 'websocket' },
  });
  const socket = stream.webSocket;
  if (socket === null) throw new Error(`Stream upgrade failed: ${stream.status}`);
  try {
    const connected = new Promise<unknown>(resolve => {
      socket.addEventListener('message', event => {
        const message = JSON.parse(String(event.data)) as {
          streamEventType: string;
          data: unknown;
        };
        if (message.streamEventType === 'connected') resolve(message.data);
      });
    });
    socket.accept();
    return await bounded(connected);
  } finally {
    socket.close();
  }
}

export async function alarmAt(stub: DurableObjectStub<SandboxSessionV2>) {
  return runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
}

/** Expects only the slow status check of queued work, armed between two clock reads. */
export async function expectStatusCheck(
  stub: DurableObjectStub<SandboxSessionV2>,
  before: number,
  after = Date.now()
) {
  const check = await storedRecovery(stub);
  if (!check || typeof check.dueAt !== 'number') {
    throw new Error('Expected stored recovery check with numeric dueAt');
  }
  expect(check).toEqual({ dueAt: check.dueAt });
  expect(check.dueAt).toBeGreaterThanOrEqual(before + 60_000);
  expect(check.dueAt).toBeLessThanOrEqual(after + 60_000);
  expect(await alarmAt(stub)).toBe(check.dueAt);
}

/**
 * Moves the stored recovery deadline, and its window start by the same amount,
 * to now and runs the alarm. Returns the moved obligation.
 */
export async function recover(
  stub: DurableObjectStub<SandboxSessionV2>,
  peer: FakeSandboxPeer
): Promise<StoredRecovery> {
  await installPeer(stub, peer);
  return runInDurableObject(stub, async (instance, state) => {
    const armed = await state.storage.get<StoredRecovery>(RECOVERY_KEY);
    if (armed === undefined) throw new Error('No transport recovery is armed');
    const shift = armed.dueAt - Date.now() + 1;
    const due =
      armed.since === undefined
        ? { dueAt: armed.dueAt - shift }
        : { dueAt: armed.dueAt - shift, since: armed.since - shift };
    await state.storage.put(RECOVERY_KEY, due);
    Object.assign(instance, { transportRecovery: due });
    await instance.alarm();
    return due;
  });
}

export function held<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

export async function bounded<T>(promise: Promise<T>, ms = 2_400): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('Session operation exceeded transport bound')),
          ms
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
