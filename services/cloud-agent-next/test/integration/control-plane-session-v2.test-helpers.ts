import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import type { CloudAgentQueueReport } from '@kilocode/worker-utils/cloud-agent-queue-report';
import type { CallbackJob } from '../../src/callbacks/types.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import {
  routes as routesTable,
  scopeGrants,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import { readScopeGrant } from '../../src/control-plane/sandbox/scope-grants.js';
import { controlPlaneMessages } from '../../src/control-plane/session/sqlite-schema.js';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import type {
  ControlPlanePromptPayload,
  ControlPlaneRouteSpec,
} from '../../src/shared/control-plane-protocol.js';
import { CONTROL_PLANE_TIMERS } from '../../src/shared/control-plane-timers.js';
import type { MessageResultRPCResponse } from '../../src/session/message-result.js';
import { CurrentSessionMetadataSchema } from '../../src/persistence/session-metadata.js';
import type { NativeStartupProbeTimeoutError } from '../../src/sandbox-control/cloudflare-containers-provider.js';
import type { ProviderAdapter, ProviderCreateIntent } from '../../src/sandbox-control/provider.js';
import { createFakeCredentialBroker } from './helpers/fake-credentials.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import { seedRegistration } from './helpers/seed-registration.js';

export const NATIVE_KILO_TOKEN =
  'eyJhbGciOiJub25lIn0.eyJydW50aW1lQXV0aG9yaXphdGlvbiI6eyJpZCI6InJhXzEifX0.c2ln';
export const registeredKiloSessions = new Map<string, string>();
/** The session owner; the Session DO name is `ownerId:sessionId` (spec §3). */
export const SESSION_OWNER_ID = 'user_123';
export const QUEUED_BACKSTOP_MS = CONTROL_PLANE_TIMERS.session.queuedBackstopMs;
export const ACCEPTED_BACKSTOP_MS = CONTROL_PLANE_TIMERS.session.acceptedBackstopMs;

export type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
export type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
export const sandboxes = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace })
  .SANDBOX_CONTROL;
export const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

let sequence = 0;
export function unique(prefix: string): string {
  sequence += 1;
  return `${prefix}_${sequence}`;
}
export function isolatedSandboxId(): string {
  return `ses-${unique('a')
    .replace(/[^0-9a-f]/g, '0')
    .padEnd(48, '0')}`;
}
export function newSessionId(): string {
  return `workspace_${crypto.randomUUID()}`;
}
export function worktreeId(): string {
  return `worktree_${crypto.randomUUID()}`;
}

export function kiloSessionId(): string {
  // `containedKiloSessionIdSchema` requires exactly 26 alphanumerics.
  return `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
}

export function routeSpec(sessionId: string): ControlPlaneRouteSpec {
  return {
    sessionId,
    kiloSessionId: kiloSessionId(),
    directory: `/workspace/${sessionId}`,
    attemptId: `${sessionId}-requested`,
  };
}

export function registration(sandboxId: string, sessionId: string) {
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

/** A fake token service whose GitHub capability issue fails while `failing` is set. */
export function failableTokenService() {
  const tokens = { broker: createFakeCredentialBroker(), failing: false };
  const issue = tokens.broker.issueGitHubSessionCapability.bind(tokens.broker);
  tokens.broker.issueGitHubSessionCapability = async params => {
    if (tokens.failing) throw new Error('token service unavailable');
    return issue(params);
  };
  return tokens;
}

export function promptPayload(messageId: string, prompt = 'hello'): ControlPlanePromptPayload {
  return {
    messageId,
    turn: { type: 'prompt', prompt },
    agent: { mode: 'code', model: 'test/model' },
  };
}

export async function installPeer(
  stub: DurableObjectStub<SandboxSessionV2>,
  peer: FakeSandboxPeer,
  options?: { workerUrl?: string }
) {
  await runInDurableObject(stub, instance => {
    if (options?.workerUrl !== undefined) {
      instance.env.WORKER_URL = options.workerUrl;
    }
    instance.sandboxPeerFor = () => peer;
  });
}

export type CapturedQueues = { reports: CloudAgentQueueReport[]; callbacks: CallbackJob[] };

/** Replaces both outbound queues with captures the DO reads lazily. */
export async function installCapturedQueues(
  stub: DurableObjectStub<SandboxSessionV2>
): Promise<CapturedQueues> {
  const captured: CapturedQueues = { reports: [], callbacks: [] };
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

export async function readAlarm(stub: DurableObjectStub<SandboxSessionV2>): Promise<number | null> {
  return runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
}

export async function runSessionAlarm(stub: DurableObjectStub<SandboxSessionV2>): Promise<void> {
  await runInDurableObject(stub, instance => instance.alarm());
}

export async function setMessageTimes(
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

export async function setGrantExpiry(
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

export async function readGrantAlias(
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

export async function readMessageReason(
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

export async function messageStatus(
  stub: DurableObjectStub<SandboxSessionV2>,
  messageId: string
): Promise<string | null> {
  const result: MessageResultRPCResponse = await stub.getMessageResult(messageId);
  return result.type === 'found' ? result.result.status : null;
}

export type StreamMessage = { streamEventType: string; data: unknown; eventId: number };
export type StreamSocket = {
  socket: WebSocket;
  messages: StreamMessage[];
  next: (timeoutMs?: number) => Promise<StreamMessage | null>;
  close: () => void;
};

export async function connectStream(sessionId: string): Promise<StreamSocket> {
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

export async function waitForStreamEvent(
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
export async function drainStream(stream: StreamSocket): Promise<StreamMessage[]> {
  const collected: StreamMessage[] = [];
  for (;;) {
    // Broadcasts are sent by the Durable Object before the awaited RPC resolves,
    // so 120ms of silence gives comfortable margin for loaded CI runners while cutting ~21s.
    const message = await stream.next(120);
    if (message === null) return collected;
    collected.push(message);
  }
}

export type PreparingRowData = {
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
export function preparingRows(messages: StreamMessage[]): PreparingRowData[] {
  return messages
    .filter(message => message.streamEventType === 'preparing')
    .map(message => message.data as PreparingRowData);
}

// --- fake sandbox provider (both real V2 DOs) --------------------------------

export type FakeProvider = {
  adapter: ProviderAdapter;
  createCalls: number;
  refs: string[];
  launchEnvs: Record<string, string>[];
  stopCalls: (string | null)[];
  failure?: unknown;
  launchFailure?: NativeStartupProbeTimeoutError;
};

export function createFakeProvider(): FakeProvider {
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
      return 'terminal';
    },
    async ensureLeaseAtLeast() {},
    async logs() {
      return '';
    },
  };
  return provider;
}

export async function setup(): Promise<{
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

export async function seedMetadata(
  stub: DurableObjectStub<SandboxSessionV2>,
  sessionId: string,
  repository: { baseBranch?: string } = {},
  workspace: { branchName?: string } = { branchName: 'kilo/generated' }
): Promise<void> {
  const metadata = CurrentSessionMetadataSchema.parse({
    metadataSchemaVersion: 2,
    identity: { sessionId, userId: SESSION_OWNER_ID, orgId: 'org_123' },
    auth: { kiloSessionId: registeredKiloSessions.get(sessionId) },
    agent: { mode: 'code', model: 'kilo/fake-deterministic' },
    repository: {
      type: 'github',
      repo: 'acme/widgets',
      ...(repository.baseBranch === undefined
        ? {}
        : { baseBranch: repository.baseBranch, baseSha: 'a'.repeat(40) }),
    },
    workspace: {
      ...(workspace.branchName === undefined ? {} : { branchName: workspace.branchName }),
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
  await runInDurableObject(stub, async (instance, state) => {
    await state.storage.put('session_metadata', metadata);
    Object.assign(instance, { metadata });
  });
}
