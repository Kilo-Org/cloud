import { beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import type { RuntimeDelegationCustody } from './uts/runtime-delegation.js';
import {
  RuntimeHandleBindingSchema,
  RuntimeHandleIssueSchema,
  UTS_RUNTIME_HANDLE_AUDIENCE,
  UTS_RUNTIME_HANDLE_PATH,
  UTS_RUNTIME_HANDLE_VERIFY_PATH,
  type RuntimeHandleClaims,
} from '@kilocode/uts-contracts';
import * as localCredentials from './uts-local-credentials.js';
import type { RuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization-contract';
import {
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
} from '@kilocode/worker-utils/runtime-authorization';
import type { SessionMetadata } from './persistence/session-metadata.js';
import { initialAllocationState, type AllocationView } from './control-plane/sandbox/allocation.js';
import type { ControlPlaneRouteView } from './shared/control-plane-protocol.js';
import {
  confirmRuntimeProxyAuthorizationDenial,
  issuePersistedRuntimeProxyGrant,
  resolvePersistedRuntimeProxyCredential,
  runtimeProxyAuthorizationDenial,
} from './runtime-credential-proxy-rpc.js';
import {
  invalidateUtsRuntimeHandleVerificationCache,
  RUNTIME_PROXY_GRANT_KEY,
  verifyRuntimeCredentialProxyHandle,
  type RuntimeProxyFence,
  type RuntimeProxyGrant,
} from './runtime-credential-proxy.js';

const { loggerWarnMock, loggerWithFieldsMock } = vi.hoisted(() => ({
  loggerWarnMock: vi.fn(),
  loggerWithFieldsMock: vi.fn(),
}));

vi.mock('./logger.js', () => {
  const logger = {
    withFields: loggerWithFieldsMock,
    warn: loggerWarnMock,
  };
  loggerWithFieldsMock.mockReturnValue(logger);
  return { logger };
});

beforeEach(() => {
  loggerWarnMock.mockClear();
  loggerWithFieldsMock.mockClear();
  invalidateUtsRuntimeHandleVerificationCache();
});

const secret = 'test-secret';
const env = { NEXTAUTH_SECRET: secret } as never;
const authorizationId = '00000000-0000-4000-8000-000000000001';

type Fence = RuntimeProxyFence;
type ControlFence = Extract<RuntimeProxyFence, { plane: 'control' }>;

function authorization(state: 'active' | 'revoked' = 'active'): RuntimeAuthorization {
  const issuedAt = new Date(Date.now());
  return {
    version: 1,
    id: authorizationId,
    resourceKind: 'cloud-agent-next',
    resourceId: 'agent_1',
    userId: 'user_1',
    authorizationUserId: 'user_1',
    organizationId: 'org_1',
    issuedAt: issuedAt.toISOString(),
    delegationExpiresAt: new Date(issuedAt.getTime() + 24 * 60 * 60_000).toISOString(),
    state,
    bindings: { userPepperDigest: 'a'.repeat(64), authorizationPepperDigest: 'b'.repeat(64) },
    source: { admissionSource: 'user' },
  };
}

function metadata(kiloSessionId = 'kilo_1'): SessionMetadata {
  return {
    metadataSchemaVersion: 2,
    identity: { sessionId: 'agent_1', userId: 'user_1', orgId: 'org_1' },
    auth: { kiloSessionId },
    lifecycle: { version: 1, timestamp: 0 },
  };
}

function fence(variant = 1): Fence {
  return controlFence('connection_1', {
    connectionOrdinal: 1,
    wrapperInstanceId: `wrapper_${variant}`,
  });
}

function controlFence(connectionId: string, overrides: Partial<ControlFence> = {}): ControlFence {
  return {
    plane: 'control',
    allocationId: 'allocation_1',
    providerInstanceId: 'provider_1',
    connectionId,
    wrapperInstanceId: 'wrapper_1',
    ...overrides,
  };
}

function signedToken(expiresAt: number, nonce?: string): string {
  return jwt.sign({ exp: Math.floor(expiresAt / 1000), ...(nonce ? { nonce } : {}) }, secret, {
    noTimestamp: true,
  });
}

function utsHandleWithSecret(claims: Record<string, unknown>, credentialSecret: string): string {
  const header = Buffer.from(
    JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })
  ).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.${credentialSecret}`;
}

function storage() {
  const values = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async (key: string, value: unknown) => {
      values.set(key, value);
    },
  };
}

async function utsRuntimeFixture() {
  const sandboxId = 'sbx-proxy-fixture';
  const currentMetadata: SessionMetadata = { ...metadata(), workspace: { sandboxId } };
  const custody: RuntimeDelegationCustody = {
    ...currentMetadata.identity,
    sandboxId,
    kiloSessionId: 'kilo_1',
    delegation_id: '00000000-0000-4000-8000-000000000002',
    proxyAuthorizationId: authorizationId,
    deadlineSeconds: Math.floor(Date.now() / 1000) + 60,
  };
  const store = storage();
  const currentFence = controlFence('connection_1');
  const fixtureEnv = { ENVIRONMENT: 'development', NEXTAUTH_SECRET: secret };
  const handle = await issuePersistedRuntimeProxyGrant({
    env: fixtureEnv,
    storage: store,
    fence: currentFence,
    metadata: currentMetadata,
    authorization: null,
    token: null,
    mode: 'contained',
    delegation: custody,
    issuer: 'legacy' as const,
  });
  if (typeof handle !== 'string') throw new Error('Expected a proxy handle');
  return {
    custody,
    currentMetadata,
    currentFence,
    resolution: {
      env: fixtureEnv,
      storage: store,
      handle,
      allowUtsInference: true,
      issuer: 'legacy' as const,
      metadata: async () => currentMetadata,
      delegation: async () => custody,
      authorization: async () => null,
      fence: async () => currentFence,
      inferenceToken: vi.fn(async () => 'issued.inference.token'),
      token: vi.fn(async () => {
        throw new Error('Cannot read a legacy runtime token');
      }),
    },
  };
}

async function utsPersistedFixture() {
  const store = storage();
  const token = signedToken(Date.now() + 10 * 60_000);
  const orgId = '00000000-0000-4000-8000-000000000003';
  const baseMetadata = metadata();
  const currentMetadata: SessionMetadata = {
    ...baseMetadata,
    identity: { ...baseMetadata.identity, orgId },
  };
  const currentFence = fence(1);
  const utsEnv = {
    ENVIRONMENT: 'development',
    RUNTIME_HANDLE_ISSUER: 'uts',
    NEXTAUTH_SECRET: secret,
  };
  const request = vi
    .spyOn(localCredentials, 'requestUtsLocalCredential')
    .mockImplementation(async (_env, path, _scope, body) => {
      if (path !== UTS_RUNTIME_HANDLE_PATH) throw new Error(`Unexpected UTS request: ${path}`);
      const { binding } = RuntimeHandleIssueSchema.parse(body);
      const claims: RuntimeHandleClaims = {
        ...binding,
        aud: UTS_RUNTIME_HANDLE_AUDIENCE,
        userId: currentMetadata.identity.userId,
        ...(currentMetadata.identity.orgId ? { orgId: currentMetadata.identity.orgId } : {}),
      };
      return { status: 'ok', body: { credential: utsHandleWithSecret(claims, 'a'.repeat(43)) } };
    });
  const handle = await issuePersistedRuntimeProxyGrant({
    env: utsEnv,
    storage: store,
    metadata: currentMetadata,
    authorization: authorization(),
    fence: currentFence,
    token,
    mode: 'contained',
    sandboxSessionKey: `${currentMetadata.identity.sessionId}:3`,
    issuer: 'uts',
  });
  if (typeof handle !== 'string') throw new Error('Expected a proxy handle');
  const decoded = jwt.decode(handle);
  if (decoded === null || typeof decoded !== 'object') throw new Error('Expected handle claims');
  request.mockClear();
  return {
    request,
    token,
    orgId,
    utsEnv,
    currentFence,
    verifiedClaims: decoded as unknown as RuntimeHandleClaims,
    resolution: {
      issuer: 'uts' as const,
      env: utsEnv as never,
      storage: store,
      handle,
      metadata: async () => currentMetadata,
      authorization: async () => authorization(),
      fence: async () => currentFence,
      token: async () => token,
    },
  };
}

describe('UTS runtime custody', () => {
  it('does not renew outside inference or for a mismatched session binding', async () => {
    const { resolution, currentMetadata, custody } = await utsRuntimeFixture();
    await expect(
      resolvePersistedRuntimeProxyCredential({
        ...resolution,
        allowUtsInference: false,
      })
    ).resolves.toBeNull();
    for (const mismatched of [
      { ...custody, userId: 'different-user' },
      { ...custody, sessionId: 'different-session' },
      { ...custody, orgId: undefined },
      { ...custody, sandboxId: 'sbx-other' },
      { ...custody, kiloSessionId: 'different-kilo-session' },
      { ...custody, revoked: true },
    ]) {
      await expect(
        resolvePersistedRuntimeProxyCredential({
          ...resolution,
          metadata: async () => currentMetadata,
          delegation: async () => mismatched,
        })
      ).resolves.toBeNull();
    }
    expect(resolution.inferenceToken).not.toHaveBeenCalled();
  });

  it('discards a renewed bearer when the binding changes during the issuer call', async () => {
    const { resolution, currentFence } = await utsRuntimeFixture();
    let liveFence = currentFence;
    resolution.inferenceToken.mockImplementationOnce(async () => {
      liveFence = { ...currentFence, connectionId: 'connection_2' };
      return 'issued.inference.token';
    });
    await expect(
      resolvePersistedRuntimeProxyCredential({
        ...resolution,
        fence: async () => liveFence,
      })
    ).resolves.toBeNull();
    expect(resolution.inferenceToken).toHaveBeenCalledOnce();
  });

  it('reuses ingress-verified UTS claims without repeating remote verification', async () => {
    const fixture = await utsPersistedFixture();
    try {
      await expect(
        resolvePersistedRuntimeProxyCredential({
          ...fixture.resolution,
          verifiedClaims: fixture.verifiedClaims,
        })
      ).resolves.toEqual({
        token: fixture.token,
        organizationId: fixture.orgId,
        runtimeAuthorization: {
          userId: 'user_1',
          authorizationId,
          resourceId: 'agent_1',
        },
      });
      expect(fixture.request).not.toHaveBeenCalled();
    } finally {
      fixture.request.mockRestore();
    }
  });

  it('refuses expired, malformed, and issuer-mismatched verified UTS claims without remote fallback', async () => {
    const fixture = await utsPersistedFixture();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const expired = { ...fixture.verifiedClaims, iat: nowSeconds - 10, exp: nowSeconds - 1 };
    const malformed = {
      ...fixture.verifiedClaims,
      unexpected: true,
    } as unknown as RuntimeHandleClaims;
    const legacyShape = {
      aud: fixture.verifiedClaims.aud,
      grantId: fixture.verifiedClaims.grantId,
      authorizationId: fixture.verifiedClaims.authorizationId,
      sessionId: fixture.verifiedClaims.sessionId,
      kiloSessionId: fixture.verifiedClaims.kiloSessionId,
      userId: fixture.verifiedClaims.userId,
      nonce: fixture.verifiedClaims.nonce,
      iat: fixture.verifiedClaims.iat,
      exp: fixture.verifiedClaims.exp,
    } as unknown as RuntimeHandleClaims;
    try {
      for (const verifiedClaims of [expired, malformed, legacyShape]) {
        await expect(
          resolvePersistedRuntimeProxyCredential({ ...fixture.resolution, verifiedClaims })
        ).resolves.toBeNull();
      }
      await expect(
        resolvePersistedRuntimeProxyCredential({
          ...fixture.resolution,
          env: { ...fixture.utsEnv, RUNTIME_HANDLE_ISSUER: 'invalid' } as never,
          verifiedClaims: fixture.verifiedClaims,
        })
      ).resolves.toBeNull();
      await expect(
        resolvePersistedRuntimeProxyCredential({
          ...fixture.resolution,
          issuer: 'legacy',
          verifiedClaims: fixture.verifiedClaims,
        })
      ).resolves.toBeNull();
      expect(fixture.request).not.toHaveBeenCalled();
    } finally {
      fixture.request.mockRestore();
    }
  });

  it('resolves a UTS handle with one fence read on the non-renewing hot path', async () => {
    const fixture = await utsPersistedFixture();
    try {
      const readFence = vi.fn(async () => fixture.currentFence);
      const readToken = vi.fn(async () => fixture.token);
      await expect(
        resolvePersistedRuntimeProxyCredential({
          ...fixture.resolution,
          verifiedClaims: fixture.verifiedClaims,
          fence: readFence,
          token: readToken,
        })
      ).resolves.toEqual({
        token: fixture.token,
        organizationId: fixture.orgId,
        runtimeAuthorization: {
          userId: 'user_1',
          authorizationId,
          resourceId: 'agent_1',
        },
      });
      expect(readToken).toHaveBeenCalledOnce();
      expect(readFence).toHaveBeenCalledOnce();
      expect(readToken).toHaveBeenCalledBefore(readFence);
    } finally {
      fixture.request.mockRestore();
    }
  });

  it.each([
    ['connectionId', controlFence('connection_2', { connectionOrdinal: 1 })],
    ['connectionOrdinal', controlFence('connection_1', { connectionOrdinal: 2 })],
  ] as const)(
    'refuses a UTS handle whose %s mismatches the live fence',
    async (_field, liveFence) => {
      const fixture = await utsPersistedFixture();
      try {
        const readFence = vi.fn(async () => liveFence);
        await expect(
          resolvePersistedRuntimeProxyCredential({
            ...fixture.resolution,
            verifiedClaims: fixture.verifiedClaims,
            fence: readFence,
          })
        ).resolves.toBeNull();
        expect(readFence).toHaveBeenCalledOnce();
      } finally {
        fixture.request.mockRestore();
      }
    }
  );

  it('refuses a UTS handle when authorization is revoked during token resolution', async () => {
    const fixture = await utsPersistedFixture();
    let currentAuthorization = authorization();
    try {
      const readFence = vi.fn(async () => fixture.currentFence);
      await expect(
        resolvePersistedRuntimeProxyCredential({
          ...fixture.resolution,
          verifiedClaims: fixture.verifiedClaims,
          authorization: async () => currentAuthorization,
          fence: readFence,
          token: async () => {
            currentAuthorization = authorization('revoked');
            return fixture.token;
          },
        })
      ).resolves.toBeNull();
      expect(readFence).toHaveBeenCalledOnce();
    } finally {
      fixture.request.mockRestore();
    }
  });

  it.each([
    ['connectionId', controlFence('connection_2', { connectionOrdinal: 1 })],
    ['connectionOrdinal', controlFence('connection_1', { connectionOrdinal: 2 })],
  ] as const)(
    're-reads the fence and refuses a UTS handle when renewal changes %s',
    async (_field, changedFence) => {
      const fixture = await utsPersistedFixture();
      try {
        const nearExpiry = signedToken(Date.now() + 60_000);
        const renewed = signedToken(Date.now() + 10 * 60_000);
        let currentFence: Fence = fixture.currentFence;
        let tokenCalls = 0;
        const readFence = vi.fn(async () => currentFence);
        const readToken = vi.fn(async (_secret: string, beforeRenew: () => Promise<boolean>) => {
          tokenCalls += 1;
          if (tokenCalls === 1) return nearExpiry;
          expect(await beforeRenew()).toBe(true);
          currentFence = changedFence;
          return renewed;
        });
        await expect(
          resolvePersistedRuntimeProxyCredential({
            ...fixture.resolution,
            verifiedClaims: fixture.verifiedClaims,
            fence: readFence,
            token: readToken,
          })
        ).resolves.toBeNull();
        expect(readToken).toHaveBeenCalledTimes(2);
        expect(readFence).toHaveBeenCalledTimes(2);
      } finally {
        fixture.request.mockRestore();
      }
    }
  );

  it('re-reads the fence and refuses when a near-expiry token reread changes connectionId', async () => {
    const fixture = await utsPersistedFixture();
    try {
      const nearExpiry = signedToken(Date.now() + 60_000);
      const renewed = signedToken(Date.now() + 10 * 60_000);
      let currentFence: Fence = fixture.currentFence;
      let tokenCalls = 0;
      const readFence = vi.fn(async () => currentFence);
      const readToken = vi.fn(async () => {
        tokenCalls += 1;
        if (tokenCalls === 1) return nearExpiry;
        currentFence = controlFence('connection_2', { connectionOrdinal: 1 });
        return renewed;
      });
      await expect(
        resolvePersistedRuntimeProxyCredential({
          ...fixture.resolution,
          verifiedClaims: fixture.verifiedClaims,
          fence: readFence,
          token: readToken,
        })
      ).resolves.toBeNull();
      expect(readToken).toHaveBeenCalledTimes(2);
      expect(readFence).toHaveBeenCalledTimes(2);
    } finally {
      fixture.request.mockRestore();
    }
  });

  it('reads the fence before and after minting and refuses a changed fence', async () => {
    const fixture = await utsPersistedFixture();
    try {
      const minted = signedToken(Date.now() + 10 * 60_000);
      let currentFence: Fence = fixture.currentFence;
      const readFence = vi.fn(async () => currentFence);
      const readToken = vi.fn(async () => {
        currentFence = controlFence('connection_2', { connectionOrdinal: 1 });
        return minted;
      });
      await expect(
        resolvePersistedRuntimeProxyCredential({
          ...fixture.resolution,
          verifiedClaims: fixture.verifiedClaims,
          mintsPerRequest: true,
          fence: readFence,
          token: readToken,
        })
      ).resolves.toBeNull();
      expect(readToken).toHaveBeenCalledOnce();
      expect(readFence).toHaveBeenCalledTimes(2);
      const fenceOrder = readFence.mock.invocationCallOrder;
      const tokenOrder = readToken.mock.invocationCallOrder[0]!;
      expect(fenceOrder[0]!).toBeLessThan(tokenOrder);
      expect(tokenOrder).toBeLessThan(fenceOrder[1]!);
    } finally {
      fixture.request.mockRestore();
    }
  });

  it('round-trips a delegated-runtime Worker handle through proxy ingress', async () => {
    const { resolution, currentMetadata } = await utsRuntimeFixture();
    const claims = await verifyRuntimeCredentialProxyHandle(
      { NEXTAUTH_SECRET: secret } as never,
      resolution.handle
    );
    expect(claims).toMatchObject({
      grantId: expect.any(String),
      sessionId: currentMetadata.identity.sessionId,
      kiloSessionId: 'kilo_1',
      userId: currentMetadata.identity.userId,
    });
    expect(claims && 'runtime' in claims ? claims.runtime : undefined).not.toBe('bot');
  });
});

async function issue(input: {
  store: ReturnType<typeof storage>;
  currentMetadata?: SessionMetadata | null;
  currentAuthorization?: RuntimeAuthorization | null;
  currentFence?: Fence | null;
  token?: string | null;
}) {
  const result = await issuePersistedRuntimeProxyGrant({
    env,
    storage: input.store,
    metadata: input.currentMetadata === undefined ? metadata() : input.currentMetadata,
    authorization:
      input.currentAuthorization === undefined ? authorization() : input.currentAuthorization,
    fence: input.currentFence === undefined ? fence() : input.currentFence,
    token: input.token === undefined ? signedToken(Date.now() + 2 * 60 * 60_000) : input.token,
    mode: 'contained',
    issuer: 'legacy' as const,
  });
  if (result !== null && typeof result !== 'string') throw new Error('Unexpected legacy denial');
  return result;
}

it('recovers a lost first issue on the next connection at the original deadline', async () => {
  const store = storage();
  const auth = authorization();
  const session = metadata();
  delete session.identity.orgId;
  const issueAt = Date.now();
  let committed: unknown;
  const issuer = vi
    .spyOn(localCredentials, 'requestUtsLocalCredential')
    .mockImplementation(async (_env, _path, _scope, body) => {
      const { binding, previous } = RuntimeHandleIssueSchema.parse(body);
      if (committed === undefined) {
        committed = binding;
        return { status: 'unavailable' };
      }
      const first = RuntimeHandleBindingSchema.parse(committed);
      expect(binding).toEqual({
        ...first,
        fence: { ...first.fence, connectionId: 'connection_2', connectionOrdinal: 2 },
      });
      expect(previous).toBeUndefined();
      const claims = {
        ...binding,
        aud: UTS_RUNTIME_HANDLE_AUDIENCE,
        userId: session.identity.userId,
      };
      const credential = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`;
      return { status: 'ok', body: { credential } };
    });
  try {
    const options = {
      env,
      storage: store,
      metadata: session,
      authorization: auth,
      fence: controlFence('connection_1', { connectionOrdinal: 1 }),
      token: signedToken(issueAt + 60_000),
      mode: 'contained' as const,
      sandboxSessionKey: `${session.identity.sessionId}:3`,
      issuer: 'uts' as const,
    };
    expect(await issuePersistedRuntimeProxyGrant({ ...options, now: issueAt })).toBeNull();
    const recovered = await issuePersistedRuntimeProxyGrant({
      ...options,
      fence: controlFence('connection_2', { connectionOrdinal: 2 }),
      now: issueAt + 5_000,
    });
    const first = RuntimeHandleBindingSchema.parse(committed);
    expect(first.sandboxSessionKey).toBe(`${session.identity.sessionId}:3`);
    expect(typeof recovered === 'string' ? jwt.decode(recovered) : null).toMatchObject({
      grantId: first.grantId,
      sessionId: session.identity.sessionId,
      sandboxSessionKey: first.sandboxSessionKey,
      exp: first.exp,
    });
  } finally {
    issuer.mockRestore();
  }
});

async function denialFixture() {
  const store = storage();
  const originalFence = controlFence('connection_1');
  const signedExpiry = Math.floor(Date.now() / 1000) * 1000 + 10 * 60_000;
  const currentAuthorization = {
    ...authorization(),
    delegationExpiresAt: new Date(signedExpiry + 999).toISOString(),
  };
  const handle = await issue({ store, currentFence: originalFence, currentAuthorization });
  if (handle === null) throw new Error('expected issued handle');
  const denial = { type: 'denied', reason: 'revoked' } as const;
  const allocation: AllocationView = {
    ...initialAllocationState(),
    provider: 'cloudflare-containers',
    configuration: null,
    kind: 'connected',
    allocationId: originalFence.allocationId,
    connectionId: originalFence.connectionId,
    providerRef: originalFence.providerInstanceId,
    wrapperId: originalFence.wrapperInstanceId,
  };
  const admittedSandboxId = 'sbx-fixture-1';
  const currentMetadata: SessionMetadata = {
    ...metadata(),
    workspace: { sandboxId: admittedSandboxId },
  };
  const readSecret = vi.fn(async () => secret);
  const input = {
    env: { NEXTAUTH_SECRET: { get: readSecret } },
    storage: store,
    handle,
    denial,
    issuer: 'legacy' as const,
    admittedSandboxId,
    metadata: vi.fn<() => Promise<SessionMetadata | null>>().mockResolvedValue(currentMetadata),
    authorization: vi
      .fn<() => Promise<Pick<RuntimeAuthorization, 'id'> | null>>()
      .mockResolvedValue(currentAuthorization),
    allocation: vi.fn<() => Promise<AllocationView | null>>().mockResolvedValue(allocation),
    route: vi.fn<() => Promise<ControlPlaneRouteView['state']>>().mockResolvedValue('ready'),
  };
  return { input, allocation, currentMetadata, originalFence, signedExpiry, readSecret, store };
}

describe('runtime proxy authorization denial confirmation', () => {
  it('rejects a route that status reports as unknown', async () => {
    const { input } = await denialFixture();
    input.route.mockResolvedValue('unknown');
    await expect(confirmRuntimeProxyAuthorizationDenial(input)).resolves.toBeNull();
    expect(input.route).toHaveBeenCalledWith(input.admittedSandboxId);
    expect(input.authorization).not.toHaveBeenCalled();
  });

  it.each(['failed', 'ready', 'preparing', 'reconnecting'] as const)(
    'keeps the denial for a %s route',
    async state => {
      const { input } = await denialFixture();
      input.route.mockResolvedValue(state);
      await expect(confirmRuntimeProxyAuthorizationDenial(input)).resolves.toBe(input.denial);
    }
  );

  it('propagates a route read failure', async () => {
    const { input } = await denialFixture();
    const fault = new Error('route read unavailable');
    input.route.mockRejectedValue(fault);
    await expect(confirmRuntimeProxyAuthorizationDenial(input)).rejects.toBe(fault);
  });

  it.each([
    ['connected', {}],
    ['reconnected', { connectionId: 'connection_2' }],
    ['disconnected', { kind: 'disconnected' }],
  ] as const)('keeps the denial for an unchanged %s binding', async (_kind, change) => {
    const { input, allocation } = await denialFixture();
    input.allocation.mockResolvedValue({ ...allocation, ...change });
    await expect(confirmRuntimeProxyAuthorizationDenial(input)).resolves.toBe(input.denial);
    expect(input.allocation).toHaveBeenCalledWith(input.admittedSandboxId);
  });

  it.each([
    ['allocation id changed', { allocationId: 'allocation_2' }],
    ['provider changed', { providerRef: 'provider_2' }],
    ['wrapper changed', { wrapperId: 'wrapper_2' }],
    ['stopping', { kind: 'stopping' }],
    ['stopped', { kind: 'stopped' }],
    ['allocation id missing', { allocationId: null }],
    ['connection missing', { connectionId: null }],
    ['provider missing', { providerRef: null }],
    ['wrapper missing', { wrapperId: null }],
  ] as const)('rejects an allocation with %s', async (_scenario, change) => {
    const { input, allocation } = await denialFixture();
    input.allocation.mockResolvedValue({ ...allocation, ...change });
    await expect(confirmRuntimeProxyAuthorizationDenial(input)).resolves.toBeNull();
  });

  it.each(['before allocation lookup', 'during allocation lookup'] as const)(
    'rejects signed expiry %s while the grant lease is still live',
    async timing => {
      const { input, signedExpiry, allocation, store } = await denialFixture();
      const grant = await store.get<RuntimeProxyGrant>(RUNTIME_PROXY_GRANT_KEY);
      expect(grant?.leaseExpiresAt).toBe(signedExpiry + 999);
      const now = vi.spyOn(Date, 'now').mockReturnValue(signedExpiry - 1);
      if (timing === 'before allocation lookup') now.mockReturnValue(signedExpiry);
      else
        input.allocation.mockImplementation(async () => {
          now.mockReturnValue(signedExpiry);
          return allocation;
        });
      try {
        await expect(confirmRuntimeProxyAuthorizationDenial(input)).resolves.toBeNull();
        expect(input.allocation).toHaveBeenCalledTimes(
          timing === 'before allocation lookup' ? 0 : 1
        );
      } finally {
        now.mockRestore();
      }
    }
  );

  it.each([
    'grant replaced',
    'authorization replaced',
    'metadata missing',
    'sandbox missing',
    'sandbox changed',
    'sandbox changed during read',
  ] as const)('rejects when %s', async scenario => {
    const { input, store, originalFence, currentMetadata } = await denialFixture();
    if (scenario === 'grant replaced') {
      await issue({ store, currentFence: { ...originalFence, allocationId: 'allocation_2' } });
    } else if (scenario === 'authorization replaced') {
      input.authorization.mockResolvedValue({ id: crypto.randomUUID() });
    } else if (scenario === 'metadata missing') {
      input.metadata.mockResolvedValue(null);
    } else if (scenario === 'sandbox missing') {
      input.metadata.mockResolvedValue(metadata());
    } else {
      if (scenario === 'sandbox changed during read')
        input.metadata.mockResolvedValueOnce(currentMetadata);
      input.metadata.mockResolvedValue({
        ...currentMetadata,
        workspace: { sandboxId: 'sbx-fixture-2' },
      });
    }
    await expect(confirmRuntimeProxyAuthorizationDenial(input)).resolves.toBeNull();
  });

  it.each(['allocation transport', 'secret read', 'empty secret'] as const)(
    'throws on %s failure',
    async source => {
      const { input, readSecret } = await denialFixture();
      const fault = new Error('dependency unavailable');
      if (source === 'allocation transport') input.allocation.mockRejectedValue(fault);
      else if (source === 'secret read') readSecret.mockRejectedValue(fault);
      else readSecret.mockResolvedValue('');
      const confirming = confirmRuntimeProxyAuthorizationDenial(input);
      if (source === 'empty secret')
        await expect(confirming).rejects.toThrow('signing secret is empty');
      else await expect(confirming).rejects.toBe(fault);
    }
  );

  it('fails closed for an invalid deployment issuer without reading a secret', async () => {
    const { input, readSecret } = await denialFixture();
    Object.assign(input.env, { RUNTIME_HANDLE_ISSUER: 'invalid' });
    await expect(confirmRuntimeProxyAuthorizationDenial(input)).resolves.toBeNull();
    expect(readSecret).not.toHaveBeenCalled();
  });
});

describe('persisted runtime credential proxy RPC', () => {
  it('issues only for active authorization, current session metadata and fence, and a live token', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const valid = await issue({ store: storage() });
    expect(valid).toEqual(expect.any(String));

    const expired = signedToken(Date.now() - 1_000);
    for (const input of [
      { currentAuthorization: authorization('revoked') },
      { currentMetadata: null },
      { currentMetadata: metadata('') },
      { currentFence: null },
      { token: expired },
    ]) {
      await expect(issue({ store: storage(), ...input })).resolves.toBeNull();
    }
    vi.useRealTimers();
  });

  it('returns the same stable handle across backing-token renewal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const store = storage();
    const first = await issue({
      store,
      token: signedToken(Date.now() + 2 * 60 * 60_000, 'backing-token-before-renewal'),
    });
    vi.advanceTimersByTime(60_000);
    const second = await issue({
      store,
      token: signedToken(Date.now() + 4 * 60 * 60_000, 'backing-token-after-renewal'),
    });
    expect(second).toBe(first);
    vi.useRealTimers();
  });

  it('reuses the handle when physical binding is unchanged', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const first = await issue({ store, currentFence: fence(1), token });
    const second = await issue({ store, currentFence: fence(1), token });
    expect(second).toBe(first);
  });

  it('invalidates cached previous and concurrently replaced UTS handles when issuance rotates', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const session = metadata();
    delete session.identity.orgId;
    const utsEnv = { ENVIRONMENT: 'development', NEXTAUTH_SECRET: secret } as never;
    let issueCount = 0;
    let pendingReplacement: string | undefined;
    let storedGrant: RuntimeProxyGrant | undefined;
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementation(async (_env, path, _scope, body) => {
        if (path === UTS_RUNTIME_HANDLE_VERIFY_PATH) {
          const credential = (body as { credential: string }).credential;
          return { status: 'ok', body: jwt.decode(credential) };
        }
        expect(path).toBe(UTS_RUNTIME_HANDLE_PATH);
        const { binding } = RuntimeHandleIssueSchema.parse(body);
        const claims = {
          ...binding,
          aud: UTS_RUNTIME_HANDLE_AUDIENCE,
          userId: session.identity.userId,
          ...(session.identity.orgId ? { orgId: session.identity.orgId } : {}),
        };
        issueCount += 1;
        const credential = utsHandleWithSecret(claims, String(issueCount).repeat(43));
        if (issueCount === 2 && pendingReplacement !== undefined) {
          await store.put(RUNTIME_PROXY_GRANT_KEY, {
            ...storedGrant!,
            utsHandle: pendingReplacement,
          });
        }
        return { status: 'ok', body: { credential } };
      });
    const verifyCalls = () =>
      request.mock.calls.filter(([, path]) => path === UTS_RUNTIME_HANDLE_VERIFY_PATH).length;
    try {
      const options = {
        env: utsEnv,
        storage: store,
        metadata: session,
        authorization: authorization(),
        fence: fence(1),
        token,
        mode: 'contained' as const,
        sandboxSessionKey: `${session.identity.sessionId}:3`,
        issuer: 'uts' as const,
      };
      const first = await issuePersistedRuntimeProxyGrant(options);
      expect(typeof first).toBe('string');
      const previousHandle = first as string;
      const claims = jwt.decode(previousHandle);
      if (claims === null || typeof claims !== 'object') throw new Error('Expected handle claims');
      const racedHandle = utsHandleWithSecret(claims, 'b'.repeat(43));
      pendingReplacement = racedHandle;
      storedGrant = await store.get<RuntimeProxyGrant>(RUNTIME_PROXY_GRANT_KEY);

      await verifyRuntimeCredentialProxyHandle(utsEnv, previousHandle);
      await verifyRuntimeCredentialProxyHandle(utsEnv, racedHandle);
      expect(verifyCalls()).toBe(2);

      const rotated = await issuePersistedRuntimeProxyGrant(options);
      expect(typeof rotated).toBe('string');
      expect(rotated).not.toBe(previousHandle);
      expect(rotated).not.toBe(racedHandle);

      await verifyRuntimeCredentialProxyHandle(utsEnv, previousHandle);
      expect(verifyCalls()).toBe(3);
      await verifyRuntimeCredentialProxyHandle(utsEnv, racedHandle);
      expect(verifyCalls()).toBe(4);
    } finally {
      request.mockRestore();
    }
  });

  it('clears a previous handle verification that raced with issuance rotation', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const session = metadata();
    delete session.identity.orgId;
    const utsEnv = { ENVIRONMENT: 'development', NEXTAUTH_SECRET: secret } as never;
    let issueCount = 0;
    let previousHandle: string | undefined;
    let verifyDuringIssue: Promise<unknown> | undefined;
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementation(async (_env, path, _scope, body) => {
        if (path === UTS_RUNTIME_HANDLE_VERIFY_PATH) {
          const credential = (body as { credential: string }).credential;
          return { status: 'ok', body: jwt.decode(credential) };
        }
        expect(path).toBe(UTS_RUNTIME_HANDLE_PATH);
        issueCount += 1;
        const { binding } = RuntimeHandleIssueSchema.parse(body);
        const claims = {
          ...binding,
          aud: UTS_RUNTIME_HANDLE_AUDIENCE,
          userId: session.identity.userId,
          ...(session.identity.orgId ? { orgId: session.identity.orgId } : {}),
        };
        if (issueCount === 2 && previousHandle !== undefined) {
          // Verification starts after the pre-call invalidation but completes while UTS is
          // handling the rotation, so it repopulates the cache at the new epoch.
          verifyDuringIssue = verifyRuntimeCredentialProxyHandle(utsEnv, previousHandle);
          await verifyDuringIssue;
        }
        return {
          status: 'ok',
          body: { credential: utsHandleWithSecret(claims, String(issueCount).repeat(43)) },
        };
      });
    const verifyCalls = () =>
      request.mock.calls.filter(([, path]) => path === UTS_RUNTIME_HANDLE_VERIFY_PATH).length;
    try {
      const options = {
        env: utsEnv,
        storage: store,
        metadata: session,
        authorization: authorization(),
        fence: fence(1),
        token,
        mode: 'contained' as const,
        sandboxSessionKey: `${session.identity.sessionId}:3`,
        issuer: 'uts' as const,
      };
      const first = await issuePersistedRuntimeProxyGrant(options);
      expect(typeof first).toBe('string');
      previousHandle = first as string;
      await verifyRuntimeCredentialProxyHandle(utsEnv, previousHandle);
      expect(verifyCalls()).toBe(1);

      const rotated = await issuePersistedRuntimeProxyGrant(options);
      expect(typeof rotated).toBe('string');
      expect(rotated).not.toBe(previousHandle);
      expect(verifyDuringIssue).toBeDefined();
      expect(verifyCalls()).toBe(2);

      await verifyRuntimeCredentialProxyHandle(utsEnv, previousHandle);
      expect(verifyCalls()).toBe(3);
    } finally {
      request.mockRestore();
    }
  });

  it('invalidates the cached previous UTS handle when issuance fails after UTS was called', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const session = metadata();
    delete session.identity.orgId;
    const utsEnv = { ENVIRONMENT: 'development', NEXTAUTH_SECRET: secret } as never;
    let issueCount = 0;
    let handle: string | undefined;
    let verifyDuringIssue: Promise<unknown> | undefined;
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementation(async (_env, path, _scope, body) => {
        if (path === UTS_RUNTIME_HANDLE_VERIFY_PATH) {
          const credential = (body as { credential: string }).credential;
          return { status: 'ok', body: jwt.decode(credential) };
        }
        expect(path).toBe(UTS_RUNTIME_HANDLE_PATH);
        issueCount += 1;
        if (issueCount > 1) {
          const previousHandle = handle;
          if (previousHandle !== undefined) {
            verifyDuringIssue = verifyRuntimeCredentialProxyHandle(utsEnv, previousHandle);
            await verifyDuringIssue;
          }
          return { status: 'unavailable' };
        }
        const { binding } = RuntimeHandleIssueSchema.parse(body);
        const claims = {
          ...binding,
          aud: UTS_RUNTIME_HANDLE_AUDIENCE,
          userId: session.identity.userId,
          ...(session.identity.orgId ? { orgId: session.identity.orgId } : {}),
        };
        return {
          status: 'ok',
          body: { credential: utsHandleWithSecret(claims, 'c'.repeat(43)) },
        };
      });
    const verifyCalls = () =>
      request.mock.calls.filter(([, path]) => path === UTS_RUNTIME_HANDLE_VERIFY_PATH).length;
    try {
      const options = {
        env: utsEnv,
        storage: store,
        metadata: session,
        authorization: authorization(),
        fence: fence(1),
        token,
        mode: 'contained' as const,
        sandboxSessionKey: `${session.identity.sessionId}:3`,
        issuer: 'uts' as const,
      };
      const first = await issuePersistedRuntimeProxyGrant(options);
      expect(typeof first).toBe('string');
      const previousHandle = first as string;
      handle = previousHandle;
      await verifyRuntimeCredentialProxyHandle(utsEnv, previousHandle);
      expect(verifyCalls()).toBe(1);

      await expect(issuePersistedRuntimeProxyGrant(options)).resolves.toBeNull();
      expect(verifyDuringIssue).toBeDefined();
      expect(verifyCalls()).toBe(2);
      await verifyRuntimeCredentialProxyHandle(utsEnv, previousHandle);
      expect(verifyCalls()).toBe(3);
    } finally {
      request.mockRestore();
    }
  });

  it('invalidates a concurrently stored UTS handle when issuance fails after UTS was called', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const session = metadata();
    delete session.identity.orgId;
    const utsEnv = { ENVIRONMENT: 'development', NEXTAUTH_SECRET: secret } as never;
    let issueCount = 0;
    let racedHandle: string | undefined;
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementation(async (_env, path, _scope, body) => {
        if (path === UTS_RUNTIME_HANDLE_VERIFY_PATH) {
          const credential = (body as { credential: string }).credential;
          return { status: 'ok', body: jwt.decode(credential) };
        }
        expect(path).toBe(UTS_RUNTIME_HANDLE_PATH);
        issueCount += 1;
        const nextRacedHandle = racedHandle;
        if (issueCount > 1 && nextRacedHandle !== undefined) {
          // A concurrent issuance stores a replacement handle while this call's UTS issue is in
          // flight and caches its verification; the failure path must still clear it.
          const storedGrant = await store.get<RuntimeProxyGrant>(RUNTIME_PROXY_GRANT_KEY);
          if (storedGrant === undefined) throw new Error('Expected stored grant');
          await store.put(RUNTIME_PROXY_GRANT_KEY, { ...storedGrant, utsHandle: nextRacedHandle });
          await verifyRuntimeCredentialProxyHandle(utsEnv, nextRacedHandle);
          return { status: 'unavailable' };
        }
        if (issueCount > 1) return { status: 'unavailable' };
        const { binding } = RuntimeHandleIssueSchema.parse(body);
        const claims = {
          ...binding,
          aud: UTS_RUNTIME_HANDLE_AUDIENCE,
          userId: session.identity.userId,
          ...(session.identity.orgId ? { orgId: session.identity.orgId } : {}),
        };
        return {
          status: 'ok',
          body: { credential: utsHandleWithSecret(claims, 'd'.repeat(43)) },
        };
      });
    const verifyCalls = () =>
      request.mock.calls.filter(([, path]) => path === UTS_RUNTIME_HANDLE_VERIFY_PATH).length;
    try {
      const options = {
        env: utsEnv,
        storage: store,
        metadata: session,
        authorization: authorization(),
        fence: fence(1),
        token,
        mode: 'contained' as const,
        sandboxSessionKey: `${session.identity.sessionId}:3`,
        issuer: 'uts' as const,
      };
      const first = await issuePersistedRuntimeProxyGrant(options);
      expect(typeof first).toBe('string');
      const handle = first as string;
      const claims = jwt.decode(handle);
      if (claims === null || typeof claims !== 'object') throw new Error('Expected handle claims');
      const nextRacedHandle = utsHandleWithSecret(claims, 'e'.repeat(43));
      racedHandle = nextRacedHandle;

      await expect(issuePersistedRuntimeProxyGrant(options)).resolves.toBeNull();
      expect(verifyCalls()).toBe(1);
      await verifyRuntimeCredentialProxyHandle(utsEnv, nextRacedHandle);
      expect(verifyCalls()).toBe(2);
    } finally {
      request.mockRestore();
    }
  });

  it('invalidates the previous UTS handle before and after the failure-path storage read', async () => {
    const base = storage();
    let armedReads: number | undefined;
    let releaseRead: (() => void) | undefined;
    const readPending = new Promise<void>(resolve => {
      releaseRead = resolve;
    });
    let waiting: (() => void) | undefined;
    const readWaiting = new Promise<void>(resolve => {
      waiting = resolve;
    });
    const store = {
      get: async <T>(key: string) => {
        if (armedReads !== undefined && ++armedReads === 2) {
          waiting?.();
          await readPending;
        }
        return base.get<T>(key);
      },
      put: base.put,
    };
    const token = signedToken(Date.now() + 10 * 60_000);
    const session = metadata();
    delete session.identity.orgId;
    const utsEnv = { ENVIRONMENT: 'development', NEXTAUTH_SECRET: secret } as never;
    let issueCount = 0;
    let handle: string | undefined;
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementation(async (_env, path, _scope, body) => {
        if (path === UTS_RUNTIME_HANDLE_VERIFY_PATH) {
          const credential = (body as { credential: string }).credential;
          return { status: 'ok', body: jwt.decode(credential) };
        }
        expect(path).toBe(UTS_RUNTIME_HANDLE_PATH);
        issueCount += 1;
        if (issueCount > 1) {
          const previousHandle = handle;
          if (previousHandle !== undefined)
            await verifyRuntimeCredentialProxyHandle(utsEnv, previousHandle);
          return { status: 'unavailable' };
        }
        const { binding } = RuntimeHandleIssueSchema.parse(body);
        const claims = {
          ...binding,
          aud: UTS_RUNTIME_HANDLE_AUDIENCE,
          userId: session.identity.userId,
          ...(session.identity.orgId ? { orgId: session.identity.orgId } : {}),
        };
        return {
          status: 'ok',
          body: { credential: utsHandleWithSecret(claims, 'f'.repeat(43)) },
        };
      });
    const verifyCalls = () =>
      request.mock.calls.filter(([, path]) => path === UTS_RUNTIME_HANDLE_VERIFY_PATH).length;
    try {
      const options = {
        env: utsEnv,
        storage: store,
        metadata: session,
        authorization: authorization(),
        fence: fence(1),
        token,
        mode: 'contained' as const,
        sandboxSessionKey: `${session.identity.sessionId}:3`,
        issuer: 'uts' as const,
      };
      const first = await issuePersistedRuntimeProxyGrant(options);
      expect(typeof first).toBe('string');
      const previousHandle = first as string;
      handle = previousHandle;
      await verifyRuntimeCredentialProxyHandle(utsEnv, previousHandle);
      expect(verifyCalls()).toBe(1);

      armedReads = 0;
      const failing = issuePersistedRuntimeProxyGrant(options);
      await readWaiting;
      // The failure path must not wait for the storage read before clearing the old handle.
      expect(verifyCalls()).toBe(2);
      await verifyRuntimeCredentialProxyHandle(utsEnv, previousHandle);
      expect(verifyCalls()).toBe(3);

      releaseRead?.();
      await expect(failing).resolves.toBeNull();
      // A verification that repopulated the cache during the storage read must be cleared again.
      await verifyRuntimeCredentialProxyHandle(utsEnv, previousHandle);
      expect(verifyCalls()).toBe(4);
    } finally {
      releaseRead?.();
      request.mockRestore();
    }
  });

  it('resolves a persisted control credential across a connection-only change', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const handle = await issue({ store, currentFence: controlFence('connection_1'), token });
    expect(handle).toEqual(expect.any(String));

    const resolveWith = (currentFence: Fence) =>
      resolvePersistedRuntimeProxyCredential({
        issuer: 'legacy' as const,
        env,
        storage: store,
        handle: handle!,
        metadata: async () => metadata(),
        authorization: async () => authorization(),
        fence: async () => currentFence,
        token: async () => token,
      });

    await expect(resolveWith(controlFence('connection_2'))).resolves.toEqual({
      token,
      organizationId: 'org_1',
      runtimeAuthorization: {
        userId: 'user_1',
        authorizationId,
        resourceId: 'agent_1',
      },
    });
    await expect(
      resolveWith(controlFence('connection_2', { wrapperInstanceId: 'wrapper_2' }))
    ).resolves.toBeNull();
    await expect(
      resolveWith(controlFence('connection_2', { allocationId: 'allocation_2' }))
    ).resolves.toBeNull();
    await expect(
      resolveWith(controlFence('connection_2', { providerInstanceId: 'provider_2' }))
    ).resolves.toBeNull();
  });

  it('refreshes the persisted control connection pin on reuse without changing the handle', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const first = await issue({ store, currentFence: controlFence('connection_1'), token });
    const second = await issue({ store, currentFence: controlFence('connection_2'), token });

    expect(second).toBe(first);
    const stored = await store.get<RuntimeProxyGrant>(RUNTIME_PROXY_GRANT_KEY);
    expect(stored).toMatchObject({
      plane: 'control',
      allocationId: 'allocation_1',
      providerInstanceId: 'provider_1',
      wrapperInstanceId: 'wrapper_1',
      connectionId: 'connection_2',
    });
  });

  it('bounds its independent transport lease at one day even with a backing token beyond one hour', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const store = storage();
    await issue({ store, token: signedToken(Date.now() + 2 * 60 * 60_000) });

    const grant = await store.get<RuntimeProxyGrant>(RUNTIME_PROXY_GRANT_KEY);
    expect(grant?.leaseExpiresAt).toBe(Date.now() + 24 * 60 * 60_000);
    vi.useRealTimers();
  });

  it('caps a proxy lease to the remaining delegation duration and issues no handle at its deadline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T23:40:00.000Z'));
    const store = storage();
    const expiringAuthorization = authorization();
    expiringAuthorization.delegationExpiresAt = '2026-01-02T00:00:00.000Z';

    await expect(issue({ store, currentAuthorization: expiringAuthorization })).resolves.toEqual(
      expect.any(String)
    );
    const grant = await store.get<RuntimeProxyGrant>(RUNTIME_PROXY_GRANT_KEY);
    expect(grant?.leaseExpiresAt).toBe(Date.UTC(2026, 0, 2));

    vi.setSystemTime(new Date('2026-01-02T00:00:00.000Z'));
    await expect(
      issue({ store: storage(), currentAuthorization: expiringAuthorization })
    ).resolves.toBeNull();
    vi.useRealTimers();
  });

  it('fails closed on issuance and resolution when the deployment issuer is invalid', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const handle = await issue({ store, token });
    const invalidEnv = { NEXTAUTH_SECRET: secret, RUNTIME_HANDLE_ISSUER: 'invalid' };
    await expect(
      issuePersistedRuntimeProxyGrant({
        env: invalidEnv,
        storage: storage(),
        metadata: metadata(),
        authorization: authorization(),
        fence: controlFence('connection_1'),
        token,
        mode: 'contained',
        issuer: 'legacy' as const,
      })
    ).resolves.toBeNull();
    const getToken = vi.fn(async () => token);
    await expect(
      resolvePersistedRuntimeProxyCredential({
        issuer: 'legacy' as const,
        env: invalidEnv,
        storage: store,
        handle: handle!,
        metadata: async () => metadata(),
        authorization: async () => authorization(),
        fence: async () => fence(),
        token: getToken,
      })
    ).resolves.toBeNull();
    expect(getToken).not.toHaveBeenCalled();
  });

  it('resolves a valid handle with its existing backing token', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const handle = await issue({ store, token });
    const getSecret = vi.fn(async () => secret);
    const getToken = vi.fn(async () => token);
    const readFence = vi.fn(async () => fence());

    await expect(
      resolvePersistedRuntimeProxyCredential({
        issuer: 'legacy' as const,
        env: { NEXTAUTH_SECRET: { get: getSecret } },
        storage: store,
        handle: handle!,
        metadata: async () => metadata(),
        authorization: async () => authorization(),
        fence: readFence,
        token: getToken,
      })
    ).resolves.toEqual({
      token,
      organizationId: 'org_1',
      runtimeAuthorization: {
        userId: 'user_1',
        authorizationId,
        resourceId: 'agent_1',
      },
    });
    expect(getSecret).toHaveBeenCalledOnce();
    expect(getSecret).toHaveBeenCalledBefore(readFence);
    expect(getToken).toHaveBeenCalledExactlyOnceWith(secret, expect.any(Function), 'legacy');
    expect(getToken).toHaveBeenCalledBefore(readFence);
    expect(readFence).toHaveBeenCalledOnce();
  });

  it('renews a near-expiry backing token without changing the persisted handle grant lease', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const store = storage();
    const nearExpiry = signedToken(Date.now() + 5 * 60_000);
    const renewed = signedToken(Date.now() + 2 * 60 * 60_000);
    const handle = await issue({ store, token: nearExpiry });
    const before = await store.get<RuntimeProxyGrant>(RUNTIME_PROXY_GRANT_KEY);
    const getToken = vi
      .fn()
      .mockResolvedValueOnce(nearExpiry)
      .mockImplementationOnce(async (_secret, beforeRenew: () => Promise<boolean>) =>
        (await beforeRenew()) ? renewed : null
      );
    const readFence = vi.fn(async () => fence());

    await expect(
      resolvePersistedRuntimeProxyCredential({
        issuer: 'legacy' as const,
        env,
        storage: store,
        handle: handle!,
        metadata: async () => metadata(),
        authorization: async () => authorization(),
        fence: readFence,
        token: getToken,
      })
    ).resolves.toMatchObject({ token: renewed });
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(readFence).toHaveBeenCalledTimes(2);
    expect(await store.get(RUNTIME_PROXY_GRANT_KEY)).toEqual(before);
    vi.useRealTimers();
  });

  it('cannot extend a transport lease through repeated resolve calls', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const store = storage();
    const token = signedToken(Date.now() + 2 * 60 * 60_000);
    const handle = await issue({ store, token });
    const original = await store.get<RuntimeProxyGrant>(RUNTIME_PROXY_GRANT_KEY);
    const input = {
      env,
      storage: store,
      handle: handle!,
      metadata: async () => metadata(),
      authorization: async () => authorization(),
      fence: async () => fence(),
      token: async () => token,
      issuer: 'legacy' as const,
    };

    await resolvePersistedRuntimeProxyCredential(input);
    vi.advanceTimersByTime(60 * 60_000);
    await resolvePersistedRuntimeProxyCredential(input);
    expect(await store.get(RUNTIME_PROXY_GRANT_KEY)).toEqual(original);
    vi.useRealTimers();
  });

  it('denies a revoked authorization', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const handle = await issue({ store, token });

    await expect(
      resolvePersistedRuntimeProxyCredential({
        issuer: 'legacy' as const,
        env,
        storage: store,
        handle: handle!,
        metadata: async () => metadata(),
        authorization: async () => authorization('revoked'),
        fence: async () => fence(),
        token: async () => token,
      })
    ).resolves.toBeNull();
  });

  it('rejects a proxy credential when authorization is revoked while token I/O is pending', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const handle = await issue({ store, token });
    let currentAuthorization = authorization();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const result = resolvePersistedRuntimeProxyCredential({
      issuer: 'legacy' as const,
      env,
      storage: store,
      handle: handle!,
      metadata: async () => metadata(),
      authorization: async () => currentAuthorization,
      fence: async () => fence(),
      token: async (_secret, beforeRenew) => {
        if (!(await beforeRenew())) return null;
        started.resolve();
        await release.promise;
        return token;
      },
    });
    await started.promise;
    currentAuthorization = authorization('revoked');
    release.resolve();

    await expect(result).resolves.toBeNull();
  });

  it('rejects a proxy credential when authorization expires while token I/O is pending', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const store = storage();
    const expiringAuthorization = authorization();
    expiringAuthorization.delegationExpiresAt = new Date(Date.now() + 1_000).toISOString();
    const token = signedToken(Date.now() + 10 * 60_000);
    const handle = await issue({ store, currentAuthorization: expiringAuthorization, token });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const result = resolvePersistedRuntimeProxyCredential({
      issuer: 'legacy' as const,
      env,
      storage: store,
      handle: handle!,
      metadata: async () => metadata(),
      authorization: async () => expiringAuthorization,
      fence: async () => fence(),
      token: async (_secret, beforeRenew) => {
        if (!(await beforeRenew())) return null;
        started.resolve();
        await release.promise;
        return token;
      },
    });
    await started.promise;
    vi.advanceTimersByTime(1_000);
    release.resolve();

    await expect(result).resolves.toBeNull();
    vi.useRealTimers();
  });

  it('invalidates the previous handle when a new fence overwrites the persisted grant', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const handleA = await issue({ store, currentFence: fence(1), token });
    const handleB = await issue({ store, currentFence: fence(2), token });
    expect(handleA).toEqual(expect.any(String));
    expect(handleB).toEqual(expect.any(String));
    expect(handleB).not.toBe(handleA);

    const readFence = vi.fn(async () => fence(2));
    const resolveWith = (handle: string) =>
      resolvePersistedRuntimeProxyCredential({
        issuer: 'legacy' as const,
        env,
        storage: store,
        handle,
        metadata: async () => metadata(),
        authorization: async () => authorization(),
        fence: readFence,
        token: async () => token,
      });

    await expect(resolveWith(handleA!)).resolves.toBeNull();
    expect(readFence).not.toHaveBeenCalled();
    expect(loggerWithFieldsMock).toHaveBeenCalledExactlyOnceWith({
      logTag: 'runtime_proxy_request_failed',
      sessionId: 'agent_1',
      kiloSessionId: 'kilo_1',
      rejectionStage: 'grant',
      upstreamAttempted: false,
    });
    await expect(resolveWith(handleB!)).resolves.toEqual({
      token,
      organizationId: 'org_1',
      runtimeAuthorization: {
        userId: 'user_1',
        authorizationId,
        resourceId: 'agent_1',
      },
    });
  });

  it.each(['fence', 'grant'] as const)(
    '%s changes are handled according to the stable grant fence',
    async replacement => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const store = storage();
      const nearExpiry = signedToken(Date.now() + 5 * 60_000);
      const renewed = signedToken(Date.now() + 2 * 60 * 60_000);
      const handle = await issue({ store, token: nearExpiry });
      let currentFence = fence();
      let calls = 0;

      const resolved = await resolvePersistedRuntimeProxyCredential({
        issuer: 'legacy' as const,
        env,
        storage: store,
        handle: handle!,
        metadata: async () => metadata(),
        authorization: async () => authorization(),
        fence: async () => currentFence,
        token: async (_secret, beforeRenew) => {
          calls += 1;
          if (calls === 2 && !(await beforeRenew())) return null;
          if (calls === 2 && replacement === 'fence') currentFence = fence(2);
          if (calls === 2 && replacement === 'grant') {
            await issue({ store, token: renewed });
          }
          return calls === 1 ? nearExpiry : renewed;
        },
      });
      if (replacement === 'fence') {
        expect(resolved).toBeNull();
      } else {
        // Reissuing against the same runtime fence returns the original handle
        // and does not invalidate a request that is concurrently renewing.
        expect(resolved).toMatchObject({ token: renewed });
      }
      vi.useRealTimers();
    }
  );

  it('keeps a control handle valid when a concurrent issuance changes only the connection pin', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const store = storage();
    const nearExpiry = signedToken(Date.now() + 5 * 60_000);
    const renewed = signedToken(Date.now() + 2 * 60 * 60_000);
    const handle = await issue({
      store,
      currentFence: controlFence('connection_1'),
      token: nearExpiry,
    });
    const original = await store.get<RuntimeProxyGrant>(RUNTIME_PROXY_GRANT_KEY);
    let currentFence: Fence = controlFence('connection_1');
    let calls = 0;

    const resolved = await resolvePersistedRuntimeProxyCredential({
      issuer: 'legacy' as const,
      env,
      storage: store,
      handle: handle!,
      metadata: async () => metadata(),
      authorization: async () => authorization(),
      fence: async () => currentFence,
      token: async (_secret, beforeRenew) => {
        calls += 1;
        if (calls === 2) {
          if (!(await beforeRenew())) return null;
          currentFence = controlFence('connection_2');
          await issue({ store, currentFence, token: renewed });
        }
        return calls === 1 ? nearExpiry : renewed;
      },
    });

    expect(resolved).toMatchObject({ token: renewed });
    const stored = await store.get<RuntimeProxyGrant>(RUNTIME_PROXY_GRANT_KEY);
    expect(stored).toMatchObject({ plane: 'control', connectionId: 'connection_2' });
    expect(stored?.leaseExpiresAt).toBe(original?.leaseExpiresAt);
    vi.useRealTimers();
  });

  it('rejects a control handle when a concurrent issuance replaces the wrapper incarnation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const store = storage();
    const nearExpiry = signedToken(Date.now() + 5 * 60_000);
    const renewed = signedToken(Date.now() + 2 * 60 * 60_000);
    const handle = await issue({
      store,
      currentFence: controlFence('connection_1'),
      token: nearExpiry,
    });
    let currentFence: Fence = controlFence('connection_1');
    let calls = 0;

    const resolved = await resolvePersistedRuntimeProxyCredential({
      issuer: 'legacy' as const,
      env,
      storage: store,
      handle: handle!,
      metadata: async () => metadata(),
      authorization: async () => authorization(),
      fence: async () => currentFence,
      token: async (_secret, beforeRenew) => {
        calls += 1;
        if (calls === 2) {
          if (!(await beforeRenew())) return null;
          currentFence = controlFence('connection_2', { wrapperInstanceId: 'wrapper_2' });
          await issue({ store, currentFence, token: renewed });
        }
        return calls === 1 ? nearExpiry : renewed;
      },
    });

    expect(resolved).toBeNull();
    vi.useRealTimers();
  });

  it.each([
    ['allocation replaced', new RuntimeAuthorizationRevokedError(), false],
    ['grant replaced', new RuntimeAuthorizationRevokedError(), false],
    ['allocation read fails', new RuntimeAuthorizationRevokedError(), false],
    ['unchanged fence', new RuntimeAuthorizationRevokedError(), false],
    ['allocation replaced', new RuntimeAuthorizationExpiredError(), true],
    ['unchanged fence', new RuntimeAuthorizationExpiredError(), true],
  ] as const)(
    'confirms a renewal denial when %s (%s, near-expiry read: %s)',
    async (change, terminal, nearExpiryRead) => {
      const { input, allocation, store, originalFence } = await denialFixture();
      const now = Date.now();
      const replacementFence = controlFence('connection_2', { allocationId: 'allocation_2' });
      const arrived = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<void>();
      const allocationFault = new Error('allocation read unavailable');
      const expectedDenial = runtimeProxyAuthorizationDenial(terminal);
      const readFence = vi.fn(async () => originalFence);
      const readToken = vi.fn(async (_secret: string, beforeRenew: () => Promise<boolean>) => {
        if (nearExpiryRead && readToken.mock.calls.length === 1) return signedToken(now + 60_000);
        arrived.resolve(await beforeRenew());
        await release.promise;
        throw terminal;
      });
      const resolving = resolvePersistedRuntimeProxyCredential({
        issuer: 'legacy' as const,
        env,
        storage: store,
        handle: input.handle,
        metadata: async () => metadata(),
        authorization: async () => authorization(),
        fence: readFence,
        token: readToken,
        now,
      }).catch((error: unknown) => {
        const denial = runtimeProxyAuthorizationDenial(error);
        if (!denial) throw error;
        return confirmRuntimeProxyAuthorizationDenial({ ...input, denial });
      });
      const stale = change === 'allocation replaced' || change === 'grant replaced';
      const observed = stale
        ? expect(resolving).resolves.toBeNull()
        : change === 'allocation read fails'
          ? expect(resolving).rejects.toBe(allocationFault)
          : expect(resolving).resolves.toEqual(expectedDenial);
      try {
        expect(await arrived.promise).toBe(true);
        expect(readFence).toHaveBeenCalledOnce();
        if (change === 'allocation replaced') {
          input.allocation.mockResolvedValue({
            ...allocation,
            allocationId: replacementFence.allocationId,
          });
        }
        if (change === 'grant replaced') await issue({ store, currentFence: replacementFence });
        if (change === 'allocation read fails') input.allocation.mockRejectedValue(allocationFault);
      } finally {
        release.resolve();
      }
      await observed;
      expect(readFence).toHaveBeenCalledOnce();
      expect(input.allocation).toHaveBeenCalledOnce();
    }
  );

  it('emits one bounded local rejection diagnostic when the runtime fence is unavailable', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const handle = await issue({ store, token });

    await expect(
      resolvePersistedRuntimeProxyCredential({
        issuer: 'legacy' as const,
        env,
        storage: store,
        handle: handle!,
        metadata: async () => metadata(),
        authorization: async () => authorization(),
        fence: async () => null,
        token: async () => token,
      })
    ).resolves.toBeNull();

    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
    expect(loggerWithFieldsMock).toHaveBeenCalledTimes(1);
    expect(loggerWithFieldsMock).toHaveBeenCalledWith({
      logTag: 'runtime_proxy_request_failed',
      upstreamAttempted: false,
      rejectionStage: 'fence',
      sessionId: 'agent_1',
      kiloSessionId: 'kilo_1',
    });
  });

  it('names the grant stage and includes opaque allocation and wrapper correlation', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const handle = await issue({ store, currentFence: controlFence('connection_1'), token });

    await expect(
      resolvePersistedRuntimeProxyCredential({
        issuer: 'legacy' as const,
        env,
        storage: store,
        handle: handle!,
        metadata: async () => metadata(),
        authorization: async () => authorization(),
        fence: async () => controlFence('connection_1', { wrapperInstanceId: 'wrapper_2' }),
        token: async () => token,
      })
    ).resolves.toBeNull();

    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
    expect(loggerWithFieldsMock).toHaveBeenCalledWith({
      logTag: 'runtime_proxy_request_failed',
      upstreamAttempted: false,
      rejectionStage: 'grant',
      sessionId: 'agent_1',
      kiloSessionId: 'kilo_1',
      allocationId: 'allocation_1',
      wrapperInstanceId: 'wrapper_2',
      connectionId: 'connection_1',
    });
  });

  it('emits no diagnostic for a successful resolution', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const handle = await issue({ store, token });

    await expect(
      resolvePersistedRuntimeProxyCredential({
        issuer: 'legacy' as const,
        env,
        storage: store,
        handle: handle!,
        metadata: async () => metadata(),
        authorization: async () => authorization(),
        fence: async () => fence(),
        token: async () => token,
      })
    ).resolves.toMatchObject({ token });

    expect(loggerWarnMock).not.toHaveBeenCalled();
    expect(loggerWithFieldsMock).not.toHaveBeenCalled();
  });

  it('keeps the diagnostic payload to the allowlisted bounded fields', async () => {
    const store = storage();
    const token = signedToken(Date.now() + 10 * 60_000);
    const handle = await issue({ store, currentFence: controlFence('connection_1'), token });

    await resolvePersistedRuntimeProxyCredential({
      issuer: 'legacy' as const,
      env,
      storage: store,
      handle: handle!,
      metadata: async () => metadata(),
      authorization: async () => authorization(),
      fence: async () => controlFence('connection_1', { wrapperInstanceId: 'wrapper_2' }),
      token: async () => token,
    });

    const fields = loggerWithFieldsMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(fields).toBeDefined();
    expect(Object.keys(fields).sort()).toEqual(
      [
        'allocationId',
        'connectionId',
        'kiloSessionId',
        'logTag',
        'rejectionStage',
        'sessionId',
        'upstreamAttempted',
        'wrapperInstanceId',
      ].sort()
    );

    const serialized = JSON.stringify(fields);
    expect(serialized.length).toBeLessThan(1024);
    expect(serialized).not.toMatch(/token|secret|bearer|https?:|@/i);
  });
});
