import { afterEach, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import * as utsSocketRevocation from '../../uts-socket-revocation.js';
import * as localCredentials from '../../uts-local-credentials.js';
import * as runtimeDelegation from '../../uts/runtime-delegation.js';
import {
  invalidateUtsRuntimeHandleVerificationCache,
  verifyRuntimeCredentialProxyHandle,
} from '../../runtime-credential-proxy.js';
import {
  recordSessionIngestRuntimeParent,
  sessionIngestRuntimeToken,
  type HeldRuntimeToken,
} from '../../session-ingest-runtime-token.js';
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

it('invalidates cached session-ingest runtime state immediately after deleting storage', async () => {
  const map = new Map<string, unknown>();
  let gets = 0;
  let blockPut = false;
  let rejectPut: ((error: Error) => void) | undefined;
  const storage = {
    get: async <T>(key: string) => {
      gets += 1;
      return map.get(key) as T | undefined;
    },
    put: async (key: string, value: unknown) => {
      if (blockPut) {
        blockPut = false;
        await new Promise<never>((_, reject) => {
          rejectPut = reject;
        });
      }
      map.set(key, value);
    },
    deleteAll: async () => {
      map.clear();
    },
  };
  const parent = {
    parentId: '0f1e2d3c-4b5a-4968-8776-655443322110',
    rootSessionId: 'ses_0123456789abcdefghijklmnop',
    orgId: null,
  };
  await recordSessionIngestRuntimeParent(storage, parent);
  const held = {
    current: {
      parentId: parent.parentId,
      token: 'cached-runtime',
      renewAt: Number.MAX_SAFE_INTEGER,
    } as HeldRuntimeToken,
  };
  const now = () => 1_000;
  expect(await sessionIngestRuntimeToken({ env: {} as never, storage, held, now })).toBe(
    'cached-runtime'
  );
  expect(gets).toBe(1);

  const instance = Object.assign(Object.create(SandboxSessionV2.prototype), {
    ctx: { storage },
    sessionIngestRuntimeHeld: held,
  }) as { resetSessionStorageByDeleteAll(): Promise<void> };
  blockPut = true;
  const reset = instance.resetSessionStorageByDeleteAll();
  await vi.waitFor(() => expect(rejectPut).toBeTypeOf('function'));

  // Invalidated while the generation write is still pending, not only after it succeeds.
  expect(held.current).toBeNull();
  expect(await sessionIngestRuntimeToken({ env: {} as never, storage, held, now })).toBeUndefined();
  expect(gets).toBe(2);

  rejectPut!(new Error('generation write failed'));
  await expect(reset).rejects.toThrow('generation write failed');
  expect(held.current).toBeNull();
  expect(await sessionIngestRuntimeToken({ env: {} as never, storage, held, now })).toBeUndefined();
});
