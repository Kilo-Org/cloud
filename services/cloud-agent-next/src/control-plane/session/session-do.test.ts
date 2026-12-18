import { beforeEach, describe, afterEach, expect, it, vi } from 'vitest';
import { RuntimeHandleClaimsSchema, UTS_RUNTIME_HANDLE_AUDIENCE } from '@kilocode/uts-contracts';
import { RuntimeAuthorizationRevokedError } from '@kilocode/worker-utils/runtime-authorization';
import * as utsSocketRevocation from '../../uts-socket-revocation.js';
import type * as RuntimeCredentialProxyRpc from '../../runtime-credential-proxy-rpc.js';
import {
  invalidateUtsRuntimeHandleVerification,
  type VerifiedUtsRuntimeHandle,
} from '../../runtime-credential-proxy.js';
import { MAINTENANCE_ALARM_AT_KEY } from '../socket-alarm.js';
import { SandboxSessionV2 } from './session-do.js';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const rpc = vi.hoisted(() => ({
  resolvePersistedRuntimeProxyCredential: vi.fn(),
  confirmRuntimeProxyAuthorizationDenial: vi.fn(),
}));

vi.mock('../../runtime-credential-proxy-rpc.js', async importOriginal => {
  const actual = await importOriginal<typeof RuntimeCredentialProxyRpc>();
  return {
    ...actual,
    resolvePersistedRuntimeProxyCredential: rpc.resolvePersistedRuntimeProxyCredential,
    confirmRuntimeProxyAuthorizationDenial: rpc.confirmRuntimeProxyAuthorizationDenial,
  };
});

const { UTS_SOCKET_RECHECK_INTERVAL_MS } = utsSocketRevocation;

beforeEach(() => {
  rpc.resolvePersistedRuntimeProxyCredential.mockReset();
  rpc.confirmRuntimeProxyAuthorizationDenial.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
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

type ProxyGrantSession = {
  resolveRuntimeProxyGrant: (...args: unknown[]) => Promise<unknown>;
};

function utsHandleFixture(): { handle: string; proof: VerifiedUtsRuntimeHandle } {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const claims = RuntimeHandleClaimsSchema.parse({
    aud: UTS_RUNTIME_HANDLE_AUDIENCE,
    grantId: crypto.randomUUID(),
    sessionId: `agent_${crypto.randomUUID()}`,
    sandboxSessionKey: `agent_${crypto.randomUUID()}:0`,
    authorizationId: crypto.randomUUID(),
    allocationId: `allocation_${crypto.randomUUID()}`,
    kiloSessionId: `kilo_${crypto.randomUUID()}`,
    nonce: 'a'.repeat(43),
    mode: 'contained',
    fence: { plane: 'legacy', instanceGeneration: 1 },
    iat: nowSeconds,
    exp: nowSeconds + 300,
    userId: 'user_1',
  });
  const header = Buffer.from(
    JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })
  ).toString('base64url');
  const handle = `${header}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`;
  return {
    handle,
    proof: { handle, claims, verifiedAt: Date.now() - 1_000 },
  };
}

function proxyGrantSession(scopeHandle: ReturnType<typeof vi.fn>): ProxyGrantSession {
  const peer = { resolveScopeHandle: scopeHandle };
  return Object.assign(Object.create(SandboxSessionV2.prototype), {
    initialized: Promise.resolve(),
    env: {
      ENVIRONMENT: 'development',
      RUNTIME_HANDLE_ISSUER: 'uts',
      SANDBOX_GRANT_ISSUER: 'uts',
    },
    ctx: { storage: {} },
    sessionId: 'workspace_1',
    wipeLocator: null,
    metadata: {
      metadataSchemaVersion: 2,
      identity: { sessionId: 'workspace_1', userId: 'user_1' },
      auth: { kiloSessionId: 'kilo_1' },
      workspace: { sandboxId: 'sandbox_1', worktreeId: 'worktree_1' },
      lifecycle: { version: 1, timestamp: 0 },
    },
    registration: null,
    isReservedBot: async () => false,
    readUtsRuntimeDelegation: async () => undefined,
    sandboxGrantSelected: async () => true,
    sandboxGrantScope: async () => null,
    sandboxPeerFor: () => peer,
    sessionTimers: () => ({ scopeResolutionMs: 1_000 }),
  }) as unknown as ProxyGrantSession;
}

describe('SandboxSessionV2 runtime proxy proof forwarding', () => {
  it('re-evaluates a forwarded UTS proof before scope resolution and denial confirmation', async () => {
    const { handle, proof } = utsHandleFixture();
    const scopeHandle = vi.fn().mockResolvedValue({ type: 'denied' });
    const session = proxyGrantSession(scopeHandle);
    let ingressVerified: unknown;
    rpc.resolvePersistedRuntimeProxyCredential.mockImplementationOnce(
      async (input: { verified?: unknown }) => {
        ingressVerified = input.verified;
        invalidateUtsRuntimeHandleVerification(handle);
        throw new RuntimeAuthorizationRevokedError();
      }
    );
    rpc.confirmRuntimeProxyAuthorizationDenial.mockResolvedValueOnce(null);

    await expect(
      session.resolveRuntimeProxyGrant(
        handle,
        undefined,
        'kilo-api',
        false,
        undefined,
        undefined,
        undefined,
        proof
      )
    ).resolves.toBeNull();

    expect(ingressVerified).toEqual(proof);
    expect(scopeHandle).toHaveBeenCalledOnce();
    expect(scopeHandle.mock.calls[0]?.[0]).toMatchObject({ handle });
    expect(scopeHandle.mock.calls[0]?.[0]).not.toHaveProperty('verified');
    expect(rpc.confirmRuntimeProxyAuthorizationDenial).toHaveBeenCalledOnce();
    expect(rpc.confirmRuntimeProxyAuthorizationDenial.mock.calls[0]?.[0]).not.toHaveProperty(
      'verified'
    );
  });

  it('drops a stale UTS proof before local grant resolution', async () => {
    const { handle, proof } = utsHandleFixture();
    const staleProof = { ...proof, verifiedAt: Date.now() - 20_000 };
    const scopeHandle = vi.fn().mockResolvedValue({ type: 'denied' });
    const session = proxyGrantSession(scopeHandle);
    let ingressVerified: unknown = null;
    rpc.resolvePersistedRuntimeProxyCredential.mockImplementationOnce(
      async (input: { verified?: unknown }) => {
        ingressVerified = input.verified;
        return null;
      }
    );

    await expect(
      session.resolveRuntimeProxyGrant(
        handle,
        undefined,
        'kilo-api',
        false,
        undefined,
        undefined,
        undefined,
        staleProof
      )
    ).resolves.toBeNull();

    expect(ingressVerified).toBeUndefined();
    expect(scopeHandle).toHaveBeenCalledOnce();
    expect(scopeHandle.mock.calls[0]?.[0]).not.toHaveProperty('verified');
  });
});
