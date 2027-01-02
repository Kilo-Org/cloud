import { afterEach, expect, it, vi } from 'vitest';
import {
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
} from '@kilocode/worker-utils/runtime-authorization';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import * as utsSocketRevocation from '../../uts-socket-revocation.js';
import * as localCredentials from '../../uts-local-credentials.js';
import * as runtimeDelegation from '../../uts/runtime-delegation.js';
import type { BotGrantBinding } from '../../bot-work-grant.js';
import {
  CurrentSessionMetadataSchema,
  type SessionMetadata,
} from '../../persistence/session-metadata.js';
import { retryableMethodNames } from '../../utils/retryable-registry.js';
import {
  invalidateUtsRuntimeHandleVerificationCache,
  verifyRuntimeCredentialProxyHandle,
} from '../../runtime-credential-proxy.js';
import { MAINTENANCE_ALARM_AT_KEY } from '../socket-alarm.js';
import {
  recordSessionIngestRuntimeParent,
  type HeldRuntimeTokenContainer,
  sessionIngestRuntimeToken,
} from '../../session-ingest-runtime-token.js';
import {
  CONTROL_PLANE_SETUP_EVENTS,
  type ControlPlaneSetupEvent,
} from '../../shared/control-plane-protocol.js';
import {
  createPreparationOutputBuffer,
  materializePreparationEvent,
  readPreparationAttempt,
  readPreparationSteps,
} from '../../session/preparation-history.js';
import { createPreparationProgressRecorder } from '../../session/preparation-progress.js';
import {
  createMemoryEventQueries,
  readStep,
  seedRunningAttempt,
  storedEvent,
} from '../../session/preparation-test-helpers.js';
import { HOSTED_LEASE_BIND_MS } from '../../session-sync-hosted-lease.js';
import type { ControlPlaneAnswerReply } from '../../shared/control-plane-protocol.js';
import { admittedPayload, answerMessageIntent } from './answers.js';
import type { SessionMessage } from './messages.js';
import { SandboxSessionV2 } from './session-do.js';

const { UTS_SOCKET_RECHECK_INTERVAL_MS } = utsSocketRevocation;

afterEach(() => {
  invalidateUtsRuntimeHandleVerificationCache();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('clears cached UTS handle verifications when runtime delegation revocation rejects', async () => {
  invalidateUtsRuntimeHandleVerificationCache();
  const sessionId = 'agent_revoke_rejects';
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: 'cloud-agent-next:runtime-credential-proxy',
    grantId: '11111111-1111-4111-8111-111111111111',
    authorizationId: '22222222-2222-4222-8222-222222222222',
    sessionId,
    kiloSessionId: 'kilo_revoke',
    userId: 'user_revoke',
    nonce: 'a'.repeat(43),
    mode: 'contained',
    allocationId: 'allocation_revoke',
    fence: { plane: 'legacy', instanceGeneration: 1 },
    iat: now - 1,
    exp: now + 120,
  };
  const header = Buffer.from(
    JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })
  ).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const handle = `${header}.${payload}.fixture`;
  const env = {
    ENVIRONMENT: 'development',
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
  } as never;
  const verify = vi
    .spyOn(localCredentials, 'requestUtsLocalCredential')
    .mockResolvedValue({ status: 'ok', body: claims });
  const revoke = vi
    .spyOn(runtimeDelegation, 'revokeRuntimeDelegation')
    .mockImplementation(async () => {
      // Repopulate the cache at the post-pre-call epoch while revocation is in flight so only
      // the post-call `finally` invalidation can clear it.
      await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.toEqual(claims);
      throw new Error('revocation failed');
    });
  const stored = new Map<string, unknown>();
  const custody = runtimeDelegation.runtimeDelegationCustodySchema.parse({
    delegation_id: '33333333-3333-4333-8333-333333333333',
    proxyAuthorizationId: '44444444-4444-4444-8444-444444444444',
    deadlineSeconds: now + 600,
    sessionId,
    kiloSessionId: 'kilo_revoke',
    sandboxId: 'sandbox_revoke',
    userId: 'user_revoke',
  });
  stored.set(runtimeDelegation.RUNTIME_DELEGATION_KEY, custody);
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    env,
    ctx: {
      storage: {
        get: async (key: string) => stored.get(key),
        put: async (key: string, value: unknown) => {
          stored.set(key, value);
        },
      },
    },
  }) as {
    revokeUtsRuntimeDelegation(custody: runtimeDelegation.RuntimeDelegationCustody): Promise<void>;
  };

  await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.toEqual(claims);
  expect(verify).toHaveBeenCalledTimes(1);

  await expect(instance.revokeUtsRuntimeDelegation(custody)).rejects.toThrow('revocation failed');
  expect(revoke).toHaveBeenCalledTimes(1);
  expect(stored.get(runtimeDelegation.RUNTIME_DELEGATION_KEY)).toMatchObject({ revoked: true });
  // The pre-call invalidation and the in-flight verification that raced with revocation.
  expect(verify).toHaveBeenCalledTimes(2);

  await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.toEqual(claims);
  expect(verify).toHaveBeenCalledTimes(3);
});

it('clears cached session-ingest parent state and the held runtime token on storage wipe', async () => {
  const stored = new Map<string, unknown>();
  const storage = {
    get: async <T>(key: string) => stored.get(key) as T | undefined,
    put: async (key: string, value: unknown) => void stored.set(key, value),
  };
  const parent = {
    parentId: '0f1e2d3c-4b5a-4968-8776-655443322110',
    rootSessionId: 'ses_0123456789abcdefghijklmnop',
    orgId: null,
  };
  await recordSessionIngestRuntimeParent(storage, parent);
  const held: HeldRuntimeTokenContainer = {
    current: {
      parentId: parent.parentId,
      token: 'held-token',
      renewAt: Number.MAX_SAFE_INTEGER,
    },
  };
  // Read the recorded parent once so it is held in the in-memory cache.
  await expect(sessionIngestRuntimeToken({ env: {} as never, storage, held })).resolves.toBe(
    'held-token'
  );

  stored.clear();
  const invalidate = vi.fn();
  const cancelPreparationOutput = vi.fn();
  const setupOutputSteps = new Map([
    ['stale', { stepId: 'step', triggerMessageId: 'msg-1', step: 'workspace_setup' as const }],
  ]);
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    ctx: { storage },
    sessionIngestRuntimeHeld: held,
    chatEventWaiters: { wake: vi.fn() },
    botRuntime: { invalidate },
    reportOutbox: { invalidate },
    messageCallbacks: { invalidate },
    historyHydrations: new Map(),
    preparationRecorders: new Map(),
    preparationOutputBuffer: { cancel: cancelPreparationOutput },
    setupOutputSteps,
  });
  (instance as unknown as { clearSessionInMemoryState(): void }).clearSessionInMemoryState();

  expect(held.current).toBeNull();
  expect(invalidate).toHaveBeenCalled();
  expect(cancelPreparationOutput).toHaveBeenCalledTimes(1);
  expect(setupOutputSteps.size).toBe(0);
  await expect(
    sessionIngestRuntimeToken({ env: {} as never, storage, held, beforeMint: async () => false })
  ).resolves.toBeUndefined();
});

it('keeps buffered preparation output when an aborted deletion fails before wiping', async () => {
  const eventQueries = createMemoryEventQueries();
  const { attemptId } = seedRunningAttempt(eventQueries);
  const buffer = createPreparationOutputBuffer({
    eventQueries,
    sessionId: 'sess-1',
    broadcast: () => {},
    flushDelayMs: 0,
  });
  buffer.recordOutput({
    attemptId,
    triggerMessageId: 'msg-1',
    step: 'kilo_server',
    message: 'Starting Kilo output',
    stepId: 'phase:kilo_server',
    output: 'pending output',
    timestamp: 6000,
  });
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    registration: { sandboxId: 'sandbox-1' },
    sessionId: 'sess-1',
    eventQueries,
    preparationOutputBuffer: buffer,
    setupOutputSteps: new Map(),
    sandboxPeerFor: () => ({
      getAcceptedHandleIssuerLocator: async () => {
        throw new Error('transport failed');
      },
    }),
  }) as unknown as { resetSessionStorage(): Promise<void> };

  await expect(instance.resetSessionStorage()).rejects.toThrow('transport failed');

  expect(buffer.entryCount()).toBe(1);
  buffer.flush();
  expect(readStep(eventQueries, attemptId, 'phase:kilo_server').outputTail).toBe('pending output');
});

it('drops cached setup output after a lifecycle transition settles the command step', () => {
  const eventQueries = createMemoryEventQueries();
  const { attemptId } = seedRunningAttempt(eventQueries);
  const broadcasts: string[] = [];
  const broadcast = (event: { payload: string }) => broadcasts.push(event.payload);
  const buffer = createPreparationOutputBuffer({
    eventQueries,
    sessionId: 'sess-1',
    broadcast,
    flushDelayMs: 0,
  });
  const setupOutputSteps = new Map();
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    route: { state: 'preparing', attemptId },
    eventQueries,
    sessionId: 'sess-1',
    setupOutputSteps,
    preparationRecorders: new Map(),
    preparationOutputBuffer: buffer,
    broadcast,
  }) as unknown as { recordSetupEvent(event: ControlPlaneSetupEvent): void };

  instance.recordSetupEvent({
    type: CONTROL_PLANE_SETUP_EVENTS.started,
    properties: { command: 1, commandCount: 1 },
  });
  instance.recordSetupEvent({
    type: CONTROL_PLANE_SETUP_EVENTS.output,
    properties: { command: 1, output: 'first\n' },
  });
  expect(setupOutputSteps.size).toBe(1);

  // A new emitter handoff settles the still-running command step at a newer revision.
  materializePreparationEvent(eventQueries, storedEvent(9000), {
    version: 2,
    attemptId,
    triggerMessageId: 'msg-1',
    revision: 10,
    timestamp: 9000,
    step: 'workspace_setup',
    message: 'Preparing environment',
    action: 'attempt_started',
  });
  const broadcastsBefore = broadcasts.length;
  instance.recordSetupEvent({
    type: CONTROL_PLANE_SETUP_EVENTS.output,
    properties: { command: 1, output: 'late\n' },
  });

  expect(broadcasts.length).toBe(broadcastsBefore);
  const step = readStep(eventQueries, attemptId, 'setup_command:0');
  expect(step.status).toBe('completed');
  expect(step.outputTail).toBe('first\n');
});

it('forwards the Durable Object waitUntil when revoking a runtime delegation', async () => {
  const now = Math.floor(Date.now() / 1000);
  const env = {
    ENVIRONMENT: 'development',
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
  } as never;
  const call: runtimeDelegation.RuntimeDelegationCall = {
    environment: 'production',
    callerToken: async () => ({ status: 'ok', token: 'sts-token' }),
  };
  const callSpy = vi.spyOn(runtimeDelegation, 'runtimeDelegationCall').mockReturnValue(call);
  vi.spyOn(runtimeDelegation, 'revokeRuntimeDelegation').mockResolvedValue({ status: 'revoked' });
  const waitUntil = vi.fn();
  const stored = new Map<string, unknown>();
  const custody = runtimeDelegation.runtimeDelegationCustodySchema.parse({
    delegation_id: '33333333-3333-4333-8333-333333333333',
    proxyAuthorizationId: '44444444-4444-4444-8444-444444444444',
    deadlineSeconds: now + 600,
    sessionId: 'agent_wait_until',
    kiloSessionId: 'kilo_wait_until',
    sandboxId: 'sandbox_wait_until',
    userId: 'user_wait_until',
  });
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    env,
    ctx: {
      waitUntil,
      storage: {
        get: async (key: string) => stored.get(key),
        put: async (key: string, value: unknown) => {
          stored.set(key, value);
        },
      },
    },
  }) as {
    revokeUtsRuntimeDelegation(custody: runtimeDelegation.RuntimeDelegationCustody): Promise<void>;
  };

  await instance.revokeUtsRuntimeDelegation(custody);

  expect(callSpy).toHaveBeenCalledWith(env, 'lifecycle', expect.any(Function));
  const forwardWaitUntil = callSpy.mock.calls[0]?.[2];
  const promise = Promise.resolve();
  forwardWaitUntil?.(promise);
  expect(waitUntil).toHaveBeenCalledWith(promise);
});

it.each([
  { prototype: SandboxSessionV2.prototype, tag: 'stream', maintenanceIn: 10_000 },
  { prototype: SandboxSessionV2.prototype, tag: 'terminal', maintenanceIn: null },
])('rechecks an idle $tag socket and re-arms without running maintenance', async fixture => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(200_000);
  const now = Date.now();
  const record = { sid: 'abcdefab-0000-4000-8000-000000000001', sub: 'fixture', issuedAt: 100 };
  let attachment = {
    ...utsSocketRevocation.utsSocketLiveness(record),
    utsRevocationCheckedAt: now - UTS_SOCKET_RECHECK_INTERVAL_MS,
  };
  const socket = {
    readyState: WebSocket.OPEN,
    deserializeAttachment: () => attachment,
    serializeAttachment: (value: typeof attachment) => {
      attachment = value;
    },
    close: vi.fn(),
  };
  const check = vi.spyOn(utsSocketRevocation, 'checkUtsSocketRevocation').mockResolvedValue('live');
  const maintenanceAt = fixture.maintenanceIn === null ? null : now + fixture.maintenanceIn;
  const setAlarm = vi.fn();
  const maintenance = vi.fn(() => {
    throw new Error('Socket wake entered maintenance');
  });
  const instance = Object.assign(Object.create(fixture.prototype), {
    initialized: Promise.resolve(),
    env: {},
    ctx: {
      getWebSockets: (tag: string) => (tag === fixture.tag ? [socket] : []),
      storage: {
        kv: new Map([[MAINTENANCE_ALARM_AT_KEY, maintenanceAt]]),
        getAlarm: async () => null,
        setAlarm,
      },
    },
    enqueue: maintenance,
    loadMessages: maintenance,
    runAlarmObligation: maintenance,
  }) as { alarm(): Promise<void> };

  await instance.alarm();

  expect(check).toHaveBeenCalledOnce();
  expect(attachment.utsRevocationCheckedAt).toBe(now);
  expect(setAlarm).toHaveBeenCalledExactlyOnceWith(
    Math.min(maintenanceAt ?? Infinity, now + UTS_SOCKET_RECHECK_INTERVAL_MS)
  );
  expect(maintenance).not.toHaveBeenCalled();
});

const botBinding: BotGrantBinding = {
  grantId: 'e5a9ee5b-d850-44de-98a7-7ce3d320a989',
  subject: 'fixture-user',
  target: 'installation:3ea229bc-d450-4a9b-972e-1616200747f0',
  organizationId: null,
  purpose: 'slack-bot',
};

function checkBotRuntimeFixture(options: {
  metadata: SessionMetadata | null;
  matches?: boolean;
  getToken?: () => Promise<string | null>;
}) {
  const matches = vi.fn().mockResolvedValue(options.matches ?? true);
  const getToken = vi.fn(options.getToken ?? (async () => 'leased-token'));
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    initialized: Promise.resolve(),
    metadata: options.metadata,
    runtimeAuthorization: undefined,
    botRuntime: { matches, getToken },
  }) as {
    metadata: SessionMetadata | null;
    checkBotRuntime(
      binding: BotGrantBinding
    ): Promise<{ live: boolean; metadata: SessionMetadata | null }>;
  };
  return { instance, matches, getToken };
}

it('reports an answer for a session with no metadata as not_found before checking registration', async () => {
  const enqueue = vi.fn(() => {
    throw new Error('answer entered the queue for a session with no metadata');
  });
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    initialized: Promise.resolve(),
    metadata: null,
    registration: null,
    enqueue,
  }) as {
    answer(
      payload: Parameters<SandboxSessionV2['answer']>[0]
    ): Promise<Awaited<ReturnType<SandboxSessionV2['answer']>>>;
  };

  await expect(
    instance.answer({
      sessionId: 'workspace-missing',
      reply: { action: 'reject', questionId: 'q_1' },
    })
  ).resolves.toBe('not_found');
  expect(enqueue).not.toHaveBeenCalled();
});

function botMetadata(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    metadataSchemaVersion: 2,
    identity: { sessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', userId: 'u' },
    auth: { botRuntime: true },
    lifecycle: { timestamp: 1, version: 1 },
    ...overrides,
  };
}

it('checkBotRuntime returns liveness and the post-token metadata snapshot with factory grants redacted', async () => {
  const grantId = 'e5a9ee5b-d850-44de-98a7-7ce3d320a989';
  const initial = botMetadata({
    auth: {
      botRuntime: true,
      kiloSessionId: 'kilo-session',
      factoryGrantId: grantId,
      kilocodeToken: 'secret-token',
    },
    agent: { model: 'before-token' },
  });
  const { instance, matches, getToken } = checkBotRuntimeFixture({ metadata: initial });
  getToken.mockImplementation(async () => {
    instance.metadata = {
      ...initial,
      auth: { ...initial.auth, kilocodeToken: 'renewed-secret' },
      agent: { model: 'after-token' },
    };
    return 'renewed-token';
  });

  await expect(instance.checkBotRuntime(botBinding)).resolves.toEqual({
    live: true,
    metadata: {
      ...initial,
      auth: { kiloSessionId: 'kilo-session', factoryGrantId: grantId },
      agent: { model: 'after-token' },
    },
  });
  expect(matches).toHaveBeenCalledExactlyOnceWith(botBinding);
  expect(getToken).toHaveBeenCalledOnce();
});

it('checkBotRuntime reports an inactive runtime with metadata without requesting a token', async () => {
  const metadata = botMetadata();
  const { instance, matches, getToken } = checkBotRuntimeFixture({
    metadata,
    matches: false,
  });

  await expect(instance.checkBotRuntime(botBinding)).resolves.toEqual({
    live: false,
    metadata,
  });
  expect(matches).toHaveBeenCalledExactlyOnceWith(botBinding);
  expect(getToken).not.toHaveBeenCalled();
});

it.each([new RuntimeAuthorizationExpiredError(), new RuntimeAuthorizationRevokedError()])(
  'checkBotRuntime reports an expired or revoked token as inactive with metadata (%s)',
  async error => {
    const metadata = botMetadata();
    const { instance } = checkBotRuntimeFixture({
      metadata,
      getToken: async () => {
        throw error;
      },
    });

    await expect(instance.checkBotRuntime(botBinding)).resolves.toEqual({
      live: false,
      metadata,
    });
  }
);

it('checkBotRuntime rethrows unexpected token failures', async () => {
  const failure = new Error('issuer unavailable');
  const { instance } = checkBotRuntimeFixture({
    metadata: botMetadata(),
    getToken: async () => {
      throw failure;
    },
  });

  await expect(instance.checkBotRuntime(botBinding)).rejects.toBe(failure);
});

it('does not mark checkBotRuntime retryable', () => {
  expect(retryableMethodNames(SandboxSessionV2.prototype).has('checkBotRuntime')).toBe(false);
});

it('reads continuation preflight metadata and runtime authorization together', async () => {
  const metadata = botMetadata();
  const read = vi.fn(async () => ({
    lease: { state: 'active' as const },
    reservation: { deadline: Math.floor(Date.now() / 1000) + 600 },
  }));
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    initialized: Promise.resolve(),
    metadata,
    botRuntime: { read },
    readUtsRuntimeDelegation: async () => undefined,
    hasFactoryGrant: () => false,
  }) as unknown as {
    getContinuationPreflight(): Promise<{
      metadata: SessionMetadata | null;
      runtimeAuthorization: { state: string };
    }>;
    getRuntimeAuthorizationStatus(): Promise<{ state: string }>;
  };

  await expect(instance.getContinuationPreflight()).resolves.toEqual({
    metadata,
    runtimeAuthorization: { state: 'active' },
  });
  await expect(instance.getRuntimeAuthorizationStatus()).resolves.toEqual({ state: 'active' });
  expect(read).toHaveBeenCalledTimes(2);
});

it('denies runtime credential proxy grant issuance before reading delegation on an invalid issuer', async () => {
  const get = vi.fn(async () => {
    throw new Error('unexpected storage read');
  });
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    env: { RUNTIME_HANDLE_ISSUER: 'invalid' } as never,
    ctx: { storage: { get } },
  }) as {
    issueRuntimeCredentialProxyGrant(fence: unknown): Promise<unknown>;
  };

  await expect(instance.issueRuntimeCredentialProxyGrant({})).resolves.toBeNull();
  expect(get).not.toHaveBeenCalled();
});

it.each([
  { name: 'default budget', options: undefined, waitMs: HOSTED_LEASE_BIND_MS + 1 },
  { name: 'explicit budget', options: { timeoutMs: 100 }, waitMs: 101 },
])(
  'does not start a hosted lease bind after initialization outlives the $name',
  async ({ options, waitMs }) => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const initialized = Promise.withResolvers<void>();
    const bind = vi.fn(async () => ({ kind: 'bound' as const, producerEpoch: 1 }));
    const announce = vi.fn();
    const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
      initialized: initialized.promise,
      hostedLease: { bind },
      announceHostedSession: announce,
    }) as {
      ensureHostedLease(input: unknown, options?: unknown): Promise<unknown>;
    };

    const pending = instance.ensureHostedLease(
      { allocationID: 'alloc-a', wrapperInstanceID: 'wrapper-1', incarnationSeq: 1 },
      options
    );
    vi.setSystemTime(1_000 + waitMs);
    initialized.resolve();

    await expect(pending).resolves.toEqual({ kind: 'unavailable', code: 'timeout' });
    expect(bind).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
  }
);

it('acknowledges a retried reset notice without settling the attempt when no turn is open', async () => {
  const eventQueries = createMemoryEventQueries();
  const { attemptId } = seedRunningAttempt(eventQueries);
  const detail = 'Your workspace files were reset because the workspace was not used for 14 days.';
  createPreparationProgressRecorder({
    attemptId,
    triggerMessageId: 'msg-1',
    sessionId: 'sess-1',
    eventQueries,
    broadcast: () => {},
  }).recordNotice('workspace_reset', detail);
  const invalidateAttempt = vi.fn();
  const broadcast = vi.fn();
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    initialized: Promise.resolve(),
    registration: {},
    sessionId: 'sess-1',
    eventQueries,
    messages: [],
    route: { state: 'ready', attemptId },
    preparationRecorders: new Map(),
    preparationOutputBuffer: { invalidateAttempt },
    setupOutputSteps: new Map(),
    broadcast,
  }) as unknown as SandboxSessionV2;

  await expect(instance.recordWorkspaceReset({ attemptId, detail })).resolves.toBe(true);
  expect(readPreparationAttempt(eventQueries, attemptId)?.status).toBe('running');
  expect(
    readPreparationSteps(eventQueries, attemptId).filter(step => step.key === 'workspace_reset')
  ).toHaveLength(1);
  expect(invalidateAttempt).not.toHaveBeenCalled();
  expect(broadcast).not.toHaveBeenCalled();
});

it('forwards the remaining budget for an omitted-options hosted lease RPC', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const initialized = Promise.withResolvers<void>();
  const bind = vi.fn(async () => ({ kind: 'bound' as const, producerEpoch: 2 }));
  const announce = vi.fn();
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    initialized: initialized.promise,
    hostedLease: { bind },
    announceHostedSession: announce,
  }) as {
    ensureHostedLease(input: unknown, options?: unknown): Promise<unknown>;
  };

  const pending = instance.ensureHostedLease({
    allocationID: 'alloc-a',
    wrapperInstanceID: 'wrapper-1',
    incarnationSeq: 1,
  });
  vi.setSystemTime(2_000);
  initialized.resolve();

  await expect(pending).resolves.toEqual({ kind: 'bound', producerEpoch: 2 });
  expect(bind).toHaveBeenCalledWith(
    { allocationID: 'alloc-a', wrapperInstanceID: 'wrapper-1', incarnationSeq: 1 },
    { timeoutMs: HOSTED_LEASE_BIND_MS - 1_000 }
  );
  expect(announce).toHaveBeenCalledOnce();
});

const TRACE_SESSION_ID = 'workspace_22222222-2222-4222-8222-222222222222';
const TRACE_PARENT = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
const TRACE_STATE = 'kilo=test';

function traceSession(failTracePut = false) {
  const stored = new Map<string, unknown>();
  let transactionActive = 0;
  let transactionCommitted = false;
  const traceKeyWrites: Array<{ key: string; inTransaction: boolean }> = [];
  const priorMessage: SessionMessage = {
    messageId: 'prior_message',
    intent: {
      messageId: 'prior_message',
      turn: { type: 'prompt', prompt: 'prior' },
      agent: { mode: 'code', model: 'test/model' },
    },
    state: 'completed',
    createdAt: 1,
    acceptedAt: 2,
    settledAt: 3,
    reason: null,
  };
  const metadata: SessionMetadata = {
    metadataSchemaVersion: 2,
    identity: { sessionId: TRACE_SESSION_ID, userId: 'user_trace' },
    auth: { kiloSessionId: 'ses_root' },
    lifecycle: { version: 1, timestamp: 1 },
  };
  const ctx = {
    storage: {
      kv: {
        get: <T>(key: string) => stored.get(key) as T | undefined,
        put: (key: string, value: unknown) => {
          if (failTracePut && key.startsWith('callback_message_trace:')) {
            throw new Error('trace persistence failed');
          }
          if (key.startsWith('callback_message_trace:')) {
            traceKeyWrites.push({ key, inTransaction: transactionActive > 0 });
          }
          stored.set(key, value);
        },
        delete: (key: string) => {
          stored.delete(key);
        },
        list: () => stored,
      },
      transaction: async <T>(fn: () => Promise<T>): Promise<T> => {
        transactionActive += 1;
        try {
          const result = await fn();
          transactionCommitted = true;
          return result;
        } finally {
          transactionActive -= 1;
        }
      },
    },
    waitUntil: vi.fn(),
  };
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    initialized: Promise.resolve(),
    env: {} as never,
    ctx,
    sessionId: TRACE_SESSION_ID,
    registration: { spec: { kiloSessionId: 'ses_root' } },
    metadata,
    runtimeAuthorization: undefined,
    route: { state: 'ready', attemptId: 'attempt_1' },
    messages: [priorMessage],
    operations: { tail: Promise.resolve() },
    chainTiming: { record: vi.fn() },
    pendingInteractions: { questions: [{ id: 'q_1' }], permissions: [] },
    transportPass: () => ({ deadlineAt: Date.now() + 1_000, scheduleRecovery: false }),
    armAlarm: vi.fn(async () => {}),
    persistMessages: vi.fn(async () => {}),
    ensureReportAnchor: vi.fn(),
    readRetainedTransportFailure: vi.fn(() => null),
    persistSynthetic: vi.fn(() => ({ type: 'stub' })),
    persistQueuedEvent: vi.fn(() => ({ type: 'stub' })),
    broadcast: vi.fn(),
    persistQueuedContainer: vi.fn(async () => {}),
    deliverQueued: vi.fn(async () => {}),
    resolvePendingInteraction: vi.fn(async () => {}),
    isBotStopped: vi.fn(async () => false),
  }) as SandboxSessionV2;
  return {
    instance,
    stored,
    metadata,
    priorMessage,
    traceKeyWrites,
    wasTransactionCommitted: () => transactionCommitted,
  };
}

it('persists a send trace carrier for only the admitted message inside the admission transaction', async () => {
  const { instance, stored, traceKeyWrites } = traceSession();

  await expect(
    instance.send(
      {
        messageId: 'traced_message',
        turn: { type: 'prompt', prompt: 'hello' },
        agent: { mode: 'code', model: 'test/model' },
      },
      { traceparent: TRACE_PARENT, tracestate: TRACE_STATE }
    )
  ).resolves.toEqual({ type: 'ok' });

  const traceKey = 'callback_message_trace:traced_message';
  expect(stored.get(traceKey)).toEqual({ traceparent: TRACE_PARENT, tracestate: TRACE_STATE });
  expect(stored.has('callback_message_trace:prior_message')).toBe(false);
  expect(traceKeyWrites).toEqual([{ key: traceKey, inTransaction: true }]);
});

it('rolls back the admission transaction when persisting the trace carrier fails', async () => {
  const { instance, stored, metadata, wasTransactionCommitted } = traceSession(true);

  await expect(
    instance.send(
      {
        messageId: 'traced_message',
        turn: { type: 'prompt', prompt: 'hello' },
        agent: { mode: 'code', model: 'test/model' },
      },
      { traceparent: TRACE_PARENT, tracestate: TRACE_STATE }
    )
  ).rejects.toThrow('trace persistence failed');

  expect(wasTransactionCommitted()).toBe(false);
  expect(stored.has('callback_message_trace:traced_message')).toBe(false);
  expect((instance as unknown as { messages: SessionMessage[] }).messages).toHaveLength(1);
  expect((instance as unknown as { messages: SessionMessage[] }).messages[0]?.messageId).toBe(
    'prior_message'
  );
  expect(metadata.identity.sessionId).toBe(TRACE_SESSION_ID);
});

it('publishes a live sandbox status frame and broadcasts it as a non-persisted stream event', async () => {
  const snapshot = {
    status: 'active',
    provider: 'Cloudflare',
    observedAt: 1_700_000_000_000,
    detailCode: 'sandbox_ready',
    inactivityTimeoutMs: null,
    estimatedSleepAt: null,
  } as const;
  const publishSandboxStatus = vi.fn();
  const broadcastEvent = vi.fn(async () => {});
  const waitUntil = vi.fn<(task: Promise<unknown>) => void>();
  const sessionId = 'agent_sandbox_status';
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    sessionId,
    registration: null,
    liveState: { publishSandboxStatus },
    ctx: { waitUntil },
    streamHandler: () => ({ broadcastEvent }),
  }) as unknown as { onSandboxStatusFrame(data: unknown): void };

  instance.onSandboxStatusFrame(
    JSON.stringify({ streamEventType: 'cloud.sandbox.status', data: snapshot })
  );

  expect(publishSandboxStatus).toHaveBeenCalledExactlyOnceWith(snapshot, null);
  expect(waitUntil).toHaveBeenCalledOnce();
  await waitUntil.mock.calls[0]?.[0];
  expect(broadcastEvent).toHaveBeenCalledExactlyOnceWith({
    id: 0,
    execution_id: '',
    session_id: sessionId,
    stream_event_type: 'cloud.sandbox.status',
    payload: JSON.stringify(snapshot),
    timestamp: expect.any(Number),
  });
});

it('ignores an invalid sandbox status frame without publishing or broadcasting', () => {
  const publishSandboxStatus = vi.fn();
  const broadcastEvent = vi.fn(async () => {});
  const waitUntil = vi.fn();
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    sessionId: 'agent_sandbox_status',
    registration: null,
    liveState: { publishSandboxStatus },
    ctx: { waitUntil },
    streamHandler: () => ({ broadcastEvent }),
  }) as unknown as { onSandboxStatusFrame(data: unknown): void };

  instance.onSandboxStatusFrame(
    JSON.stringify({ streamEventType: 'cloud.sandbox.status', data: { status: 'starting' } })
  );

  expect(publishSandboxStatus).not.toHaveBeenCalled();
  expect(broadcastEvent).not.toHaveBeenCalled();
  expect(waitUntil).not.toHaveBeenCalled();
});

it('bounds a sandbox status snapshot read by the sandbox RPC deadline', async () => {
  vi.useFakeTimers();
  const openSandboxStatusSubscription = vi.fn(async () => {});
  const workspaceId = 'worktree_00000000-0000-4000-8000-000000000001';
  const getStatusSnapshot = vi.fn(() => new Promise(() => {}));
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    initialized: Promise.resolve(),
    registration: {
      sandboxId: 'sandbox-1',
      spec: { directory: '/workspace' },
      credentials: {
        userId: 'user-1',
        kiloSessionId: 'ses_1',
        orgId: 'org-1',
        workspaceId,
        scopeId: workspaceId,
      },
    },
    sessionTimers: () => ({ sandboxRpcDeadlineMs: 1_000 }),
    sandboxPeer: () => ({ getStatusSnapshot }),
    openSandboxStatusSubscription,
    ctx: { waitUntil: vi.fn() },
  }) as unknown as { getSandboxStatus(): Promise<Record<string, unknown>> };

  const pending = instance.getSandboxStatus();
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await Promise.resolve();
  await Promise.resolve();

  expect(getStatusSnapshot).toHaveBeenCalledExactlyOnceWith({
    sandboxId: 'sandbox-1',
    directory: '/workspace',
    workspaceId,
    userId: 'user-1',
    orgId: 'org-1',
  });
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1_000);

  await expect(pending).resolves.toMatchObject({
    status: 'unknown',
    detailCode: 'status_unavailable',
  });
  expect(openSandboxStatusSubscription).toHaveBeenCalledOnce();
});

it('persists the trace carrier through admitAnswerContinuation for the admitted continuation', async () => {
  const { instance, stored, priorMessage } = traceSession();
  const reply: ControlPlaneAnswerReply = {
    action: 'answer',
    questionId: 'q_1',
    answers: [['yes']],
  };
  const intent = answerMessageIntent([priorMessage], reply, 'answer_message', 'test/model');
  if (intent === null) throw new Error('Expected a continuation intent');

  await expect(
    instance.admitAnswerContinuation(
      { sessionId: TRACE_SESSION_ID, reply, intent },
      { traceparent: TRACE_PARENT, tracestate: TRACE_STATE }
    )
  ).resolves.toBe('sent');

  expect(stored.get('callback_message_trace:answer_message')).toEqual({
    traceparent: TRACE_PARENT,
    tracestate: TRACE_STATE,
  });
  expect(stored.has('callback_message_trace:prior_message')).toBe(false);
  expect(admittedPayload(intent).messageId).toBe('answer_message');
});

it('updates grouped metadata and registration together for a SHA-only base adoption', async () => {
  const worktreeId = 'worktree_00000000-0000-4000-8000-000000000001';
  const oldSha = 'a'.repeat(40);
  const newSha = 'b'.repeat(40);
  const metadata = CurrentSessionMetadataSchema.parse({
    metadataSchemaVersion: 2,
    identity: { sessionId: 'agent_adopt_sha', userId: 'user_adopt' },
    auth: { kiloSessionId: 'ses_adopt_sha' },
    repository: {
      type: 'github',
      repo: 'acme/widgets',
      baseBranch: 'feat/parent',
      baseSha: oldSha,
    },
    agent: {
      mode: 'code',
      model: 'kilo/test-model',
      appendSystemPrompt: 'Be concise.',
    },
    workspace: {
      worktreeId,
      branchName: 'kilo/stacked',
      sandboxId: `ses-${'0'.repeat(48)}`,
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
  const spec = {
    kiloSessionId: 'ses_adopt_sha',
    directory: '/workspace',
    baseBranch: 'feat/parent',
    baseSha: oldSha,
  };
  const registration = { sandboxId: 'sandbox_adopt_sha', spec };
  const stored = new Map<string, unknown>();
  const writeBatches: Array<Record<string, unknown>> = [];
  const put = vi.fn(async (batch: Record<string, unknown>) => {
    writeBatches.push(batch);
    for (const [key, value] of Object.entries(batch)) stored.set(key, value);
  });
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    initialized: Promise.resolve(),
    ctx: { storage: { put } },
    sessionId: 'agent_adopt_sha',
    metadata,
    registration,
    operations: { tail: Promise.resolve() },
    chainTiming: { record: vi.fn() },
    armAlarm: vi.fn(async () => {}),
  }) as {
    metadata: SessionMetadata;
    registration: typeof registration;
    adoptWorktreeBase(input: {
      expectedWorktreeId: string;
      baseBranch: string;
      baseSha: string;
    }): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
  };

  await expect(
    instance.adoptWorktreeBase({
      expectedWorktreeId: worktreeId,
      baseBranch: 'feat/parent',
      baseSha: newSha,
    })
  ).resolves.toEqual({ ok: true });

  expect(writeBatches).toHaveLength(1);
  expect(Object.keys(writeBatches[0] ?? {}).sort()).toEqual(
    ['control_plane_session', 'session_metadata'].sort()
  );
  const storedMetadata = CurrentSessionMetadataSchema.parse(stored.get('session_metadata'));
  expect(storedMetadata.repository).toMatchObject({ baseBranch: 'feat/parent', baseSha: newSha });
  expect(storedMetadata.agent?.appendSystemPrompt).toContain('--base feat/parent');
  expect(stored.get('control_plane_session')).toMatchObject({
    spec: { baseBranch: 'feat/parent', baseSha: newSha },
  });
  expect(instance.metadata.repository).toMatchObject({
    baseBranch: 'feat/parent',
    baseSha: newSha,
  });
  expect(instance.registration.spec).toMatchObject({ baseBranch: 'feat/parent', baseSha: newSha });

  const storedAfterFirst = stored.get('session_metadata');
  await expect(
    instance.adoptWorktreeBase({
      expectedWorktreeId: worktreeId,
      baseBranch: 'feat/parent',
      baseSha: newSha,
    })
  ).resolves.toEqual({ ok: true });
  expect(writeBatches).toHaveLength(1);
  expect(stored.get('session_metadata')).toBe(storedAfterFirst);
});
