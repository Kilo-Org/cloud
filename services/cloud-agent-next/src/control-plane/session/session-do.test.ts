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
  verifyRuntimeCredentialProxyHandle,
} from '../../runtime-credential-proxy.js';
import { MAINTENANCE_ALARM_AT_KEY } from '../socket-alarm.js';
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

it('does not mark preparation readers that flush buffered output retryable', () => {
  const retryable = retryableMethodNames(SandboxSessionV2.prototype);
  expect(retryable.has('getPreparationAttempts')).toBe(false);
  expect(retryable.has('getLatestPreparationAttempt')).toBe(false);
});

it('flushes buffered part and preparation output before the chat feed read', async () => {
  const calls: string[] = [];
  type SelectChain = {
    from: () => SelectChain;
    where: () => SelectChain;
    orderBy: () => { toSQL: () => { sql: string; params: never[] } };
  };
  const selectChain: SelectChain = {
    from: () => selectChain,
    where: () => selectChain,
    orderBy: () => ({ toSQL: () => ({ sql: 'select', params: [] }) }),
  };
  const session = Object.assign(Object.create(SandboxSessionV2.prototype), {
    initialized: Promise.resolve(),
    registration: { spec: { kiloSessionId: 'ses_chat_feed' } },
    partText: { flush: () => calls.push('part') },
    preparationOutput: { flush: () => calls.push('preparation') },
    eventQueries: {
      getUpdateCursor: () => 0,
      getPrunedThrough: () => 0,
      hasCursor: () => false,
    },
    messages: [],
    pendingInteractions: undefined,
    ctx: {
      storage: {
        kv: { get: () => 'epoch', put: () => {} },
        sql: {
          exec: () => {
            calls.push('read');
            return [];
          },
        },
      },
    },
    db: { select: () => selectChain },
  }) as {
    pollChatEvents(input: {
      cursor: null;
      waitMs: number;
      limit: number;
    }): Promise<{ type: string }>;
  };

  await expect(
    session.pollChatEvents({ cursor: null, waitMs: 0, limit: 10 })
  ).resolves.toMatchObject({ type: 'page' });
  expect(calls).toEqual(['part', 'preparation', 'read']);
});

it('flushes buffered output before opening the stream handler', async () => {
  const calls: string[] = [];
  const session = Object.assign(Object.create(SandboxSessionV2.prototype), {
    initialized: Promise.resolve(),
    registration: { sandboxId: 'sandbox-1', spec: { kiloSessionId: 'ses_stream' } },
    ensureClientHistory: async () => {
      calls.push('history');
    },
    partText: { flush: () => calls.push('part') },
    preparationOutput: { flush: () => calls.push('preparation') },
    streamHandler: () => ({
      handleStreamRequest: () => {
        calls.push('handle');
        return new Response('stream', { status: 200 });
      },
    }),
  }) as { fetch(request: Request): Promise<Response> };

  const response = await session.fetch(new Request('https://example.test/stream'));
  expect(response.status).toBe(200);
  expect(calls).toEqual(['history', 'part', 'preparation', 'handle']);
});

it('buffers setup output during an event delivery and flushes it at the end', async () => {
  const calls: string[] = [];
  const session = Object.assign(Object.create(SandboxSessionV2.prototype), {
    initialized: Promise.resolve(),
    registration: {},
    hasFactoryGrant: () => false,
    enqueue: (_operation: string, task: () => Promise<void>) => task(),
    route: { state: 'preparing', attemptId: 'attempt-1' },
    preparationOutput: {
      append: (key: string, output: string) => {
        calls.push(`append:${key}:${output}`);
      },
      flush: () => calls.push('flush'),
    },
    ctx: { storage: { kv: { list: () => [] } } },
  }) as { onEvents(notification: { events: unknown[] }): Promise<void> };

  await session.onEvents({
    events: [
      {
        type: 'session.setup.output',
        properties: { command: 1, output: 'setup output' },
      },
    ],
  });
  expect(calls).toEqual([`append:${JSON.stringify(['attempt-1', null, 1])}:setup output`, 'flush']);
});

it('flushes buffered preparation output before a restarted route replaces the current route', async () => {
  const calls: string[] = [];
  const view = { state: 'ready' as const, attemptId: 'attempt-new' };
  const session = Object.assign(Object.create(SandboxSessionV2.prototype), {
    initialized: Promise.resolve(),
    registration: {},
    workspaceStop: { epoch: 0 },
    route: { state: 'preparing' as const, attemptId: 'attempt-old' },
    messages: [],
    preparationOutput: { flush: () => calls.push('flush') },
    enqueue: (_operation: string, task: () => Promise<void>) => task(),
    settleMessages: async () => {
      calls.push('settle');
    },
    clearPendingInteractions: async () => {
      calls.push('clear');
    },
    sandboxGrantSelected: async () => false,
    ctx: {
      storage: {
        put: async () => {
          calls.push('put');
        },
      },
    },
  }) as {
    route: { state: string; attemptId?: string };
    onRestartedAttempt(input: {
      lostAttemptId: string;
      view: typeof view;
      stopEpoch: number;
    }): Promise<void>;
  };

  await session.onRestartedAttempt({
    lostAttemptId: 'attempt-old',
    view,
    stopEpoch: 0,
  });
  expect(calls).toEqual(['flush', 'settle', 'clear', 'put']);
  expect(session.route).toEqual(view);
});
