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
import type { SessionMetadata } from '../../persistence/session-metadata.js';
import { retryableMethodNames } from '../../utils/retryable-registry.js';
import {
  invalidateUtsRuntimeHandleVerificationCache,
  issueRuntimeCredentialProxyHandle,
  RUNTIME_PROXY_GRANT_KEY,
  runtimeProxyGrantSchema,
  verifyRuntimeCredentialProxyHandle,
} from '../../runtime-credential-proxy.js';
import { RuntimeProxyFenceTransportError } from './runtime-proxy-fence.js';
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
} from '../../session/preparation-history.js';
import {
  createMemoryEventQueries,
  readStep,
  seedRunningAttempt,
  storedEvent,
} from '../../session/preparation-test-helpers.js';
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

async function stalledFenceSessionFixture() {
  const secret = 'synthetic-session-do-fence-test-secret';
  const now = Math.floor(Date.now() / 1000);
  const sessionId = 'workspace_fence_stall';
  const kiloSessionId = 'kilo_fence_stall';
  const userId = 'user_fence_stall';
  const sandboxId = 'sandbox_fence_stall';
  const authorizationId = '22222222-2222-4222-8222-222222222222';
  const grantId = '11111111-1111-4111-8111-111111111111';
  const authorization = {
    id: authorizationId,
    state: 'active' as const,
    delegationExpiresAt: new Date((now + 1200) * 1000).toISOString(),
    userId,
    resourceId: kiloSessionId,
  };
  const grant = runtimeProxyGrantSchema.parse({
    version: 2,
    grantId,
    authorizationId,
    sessionId,
    kiloSessionId,
    userId,
    nonce: 'a'.repeat(43),
    mode: 'direct',
    plane: 'control',
    allocationId: 'allocation_fence',
    providerInstanceId: 'provider_fence',
    wrapperInstanceId: 'wrapper_fence',
    connectionId: 'connection_fence',
    connectionOrdinal: 0,
    leaseExpiresAt: (now + 600) * 1000,
    state: 'active',
  });
  const env = {
    ENVIRONMENT: 'development',
    SECRETS_SOURCE: 'secrets-store',
    NEXTAUTH_SECRET: secret,
    RUNTIME_HANDLE_ISSUER: 'legacy',
  } as never;
  const metadata = {
    metadataSchemaVersion: 2,
    identity: { sessionId, userId },
    auth: { kiloSessionId },
    workspace: { sandboxId, workspacePath: '/workspace/repo' },
    lifecycle: { timestamp: 1, version: 1 },
  } as unknown as SessionMetadata;
  const peer = {
    getRuntimeCredentialProxyFence: vi.fn(() => new Promise<never>(() => {})),
  };
  const stored = new Map<string, unknown>([[RUNTIME_PROXY_GRANT_KEY, grant]]);
  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    initialized: Promise.resolve(),
    env,
    ctx: {
      storage: { get: async (key: string) => stored.get(key) },
    },
    sessionId,
    metadata,
    registration: undefined,
    botRuntime: { read: async () => null },
    getMetadata: async () => metadata,
    hasFactoryGrant: () => false,
    runtimeHandleIssuer: async () => 'legacy',
    runtimeProxyBacking: async () => authorization,
    sandboxPeerFor: () => peer,
    sandboxGrantScope: async () => null,
    sessionTimers: () => ({ scopeResolutionMs: 50 }),
  }) as unknown as {
    authorizeGitCommitSigning(
      handle: string,
      originProof?: string
    ): Promise<{ type: string; reason?: string }>;
    resolveRuntimeProxyGrant(
      handle: string,
      originProof: string | undefined,
      destination: 'kilo-api' | 'kilo-gateway' | 'session-ingest' | 'ingest-binding' | undefined,
      allowUtsInference: boolean,
      purpose?: 'presence-runner'
    ): Promise<unknown>;
  };
  const handle = await issueRuntimeCredentialProxyHandle(env, grant, now * 1000);
  return { instance, peer, handle };
}

it('returns unavailable promptly when commit-signing fence lookup stalls', async () => {
  vi.useFakeTimers();
  const { instance, peer, handle } = await stalledFenceSessionFixture();
  let settled = false;
  const promise = instance.authorizeGitCommitSigning(handle, 'origin-proof');
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );

  await vi.advanceTimersByTimeAsync(49);
  expect(settled).toBe(false);
  expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(1);
  await expect(promise).resolves.toEqual({ type: 'unavailable' });
  expect(settled).toBe(true);
  expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);
});

it('rejects a stalled credential fence lookup as retryable unavailability', async () => {
  vi.useFakeTimers();
  const { instance, peer, handle } = await stalledFenceSessionFixture();
  let settled = false;
  const promise = instance.resolveRuntimeProxyGrant(handle, undefined, 'kilo-api', true);
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );

  await vi.advanceTimersByTimeAsync(49);
  expect(settled).toBe(false);
  expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(1);
  await expect(promise).rejects.toBeInstanceOf(RuntimeProxyFenceTransportError);
  expect(settled).toBe(true);
  expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);
});
