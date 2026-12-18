import jwt from 'jsonwebtoken';
import {
  RuntimeHandleClaimsSchema,
  RuntimeHandleIssueResultSchema,
  UTS_RUNTIME_HANDLE_ISSUE_SCOPE,
  UTS_RUNTIME_HANDLE_PATH,
} from '@kilocode/uts-contracts';
import {
  localCredentialIssuer,
  requestUtsLocalCredential,
  type UtsLocalCredentialsEnv,
} from './uts-local-credentials.js';
import type { HostedProducer } from '@kilocode/worker-utils/cloud-agent-session-sync';
import type { RuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization-contract';
import {
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
} from '@kilocode/worker-utils/runtime-authorization';
import { readCloudAgentNextSecret } from './secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  createRuntimeProxyGrant,
  issueRuntimeCredentialProxyHandle,
  matchesRuntimeProxyGrant,
  matchesRuntimeProxyGrantHandle,
  resolveRuntimeProxyCredential,
  RUNTIME_PROXY_GRANT_KEY,
  runtimeProxyGrantSchema,
  runtimeProxyClaimsMatchFence,
  sameRuntimeProxyControlBinding,
  sameRuntimeProxyGrantFence,
  invalidateUtsRuntimeHandleVerificationCache,
  isUtsRuntimeHandle,
  verifyRuntimeCredentialProxyHandle,
  verifyRuntimeCredentialProxyHandleWithSecret,
  type RuntimeProxyFence,
  type RuntimeProxyGrant,
} from './runtime-credential-proxy.js';
import type { SessionMetadata } from './persistence/session-metadata.js';
import type { ScopeGrantView } from './control-plane/sandbox/scope-view.js';
import type { AllocationView } from './control-plane/sandbox/allocation.js';
import type { ControlPlaneRouteView } from './shared/control-plane-protocol.js';
import {
  logRuntimeProxyRequestFailed,
  type RuntimeProxyRejectionStage,
} from './runtime-credential-proxy-diagnostics.js';
import {
  delegationMatchesMetadata,
  type RuntimeDelegationCustody,
} from './uts/runtime-delegation.js';

export type RuntimeProxyAuthorizationDenial = {
  type: 'denied';
  reason: 'revoked' | 'expired';
};

export type RuntimeProxyGrantDenial =
  | RuntimeProxyAuthorizationDenial
  | { type: 'denied'; reason: 'issuer_refused' };

export type RuntimeProxyGrantUnavailable = { type: 'unavailable' };

export type RuntimeProxyGrantIssuance =
  | string
  | RuntimeProxyGrantDenial
  | RuntimeProxyGrantUnavailable
  | null;

export type RuntimeProxyBacking = Pick<
  RuntimeAuthorization,
  'id' | 'userId' | 'resourceId' | 'state' | 'delegationExpiresAt'
>;

/** The issuance context the Sandbox DO sends with each handle request; not part of the handle. */
export type RuntimeProxyIssuance = { attemptId: string };

export type RuntimeProxyCredential = {
  token: string;
  organizationId?: string;
  botRuntime?: true;
  runtimeAuthorization: { userId: string; authorizationId: string; resourceId: string };
  scopeView?: ScopeGrantView;
  verifiedAllocationId?: string;
  /** The verified wrapper instance of the same fence as `verifiedAllocationId`. */
  verifiedWrapperInstanceId?: string;
  utsInference?: true;
  /**
   * The hosted producer this grant's verified runtime incarnation is bound to, for Session Sync's
   * epoch fence. Absent for a local (non-hosted) session, or while no lease can be committed.
   */
  hostedProducer?: HostedProducer;
};

export type RuntimeProxyGrantResolution =
  | RuntimeProxyCredential
  | RuntimeProxyAuthorizationDenial
  | RuntimeProxyGrantUnavailable
  | null;

export function runtimeProxyAuthorizationDenial(
  error: unknown
): RuntimeProxyAuthorizationDenial | null {
  if (error instanceof RuntimeAuthorizationRevokedError)
    return { type: 'denied', reason: 'revoked' };
  if (error instanceof RuntimeAuthorizationExpiredError)
    return { type: 'denied', reason: 'expired' };
  return null;
}

type Storage = {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
};

export async function confirmRuntimeProxyAuthorizationDenial(input: {
  env: UtsLocalCredentialsEnv;
  ctx?: SecretsExecutionContext;
  storage: Pick<Storage, 'get'>;
  handle: string;
  denial: RuntimeProxyAuthorizationDenial;
  admittedSandboxId: string | undefined;
  metadata: () => Promise<SessionMetadata | null>;
  authorization: () => Promise<Pick<RuntimeAuthorization, 'id'> | null>;
  allocation: (sandboxId: string) => Promise<AllocationView | null>;
  route: (sandboxId: string) => Promise<ControlPlaneRouteView['state']>;
  /** The session's handle issuer, chosen by its runtime kind; defaults to the selected one. */
  issuer?: 'legacy' | 'uts' | null;
}): Promise<RuntimeProxyAuthorizationDenial | null> {
  const issuer =
    input.issuer === undefined
      ? localCredentialIssuer(input.env.RUNTIME_HANDLE_ISSUER)
      : input.issuer;
  let claims;
  if (issuer === 'uts' && isUtsRuntimeHandle(input.handle)) {
    claims = await verifyRuntimeCredentialProxyHandle(input.env, input.handle, input.ctx);
  } else if (issuer !== null) {
    const secret = await readCloudAgentNextSecret(input.env, 'NEXTAUTH_SECRET', input.ctx);
    if (issuer === 'legacy' && secret.length === 0) {
      throw new Error('Runtime proxy signing secret is empty');
    }
    claims =
      secret.length === 0
        ? null
        : verifyRuntimeCredentialProxyHandleWithSecret(secret, input.handle);
  }
  if (!claims) return null;

  const sandboxId = (await input.metadata())?.workspace?.sandboxId;
  if (!sandboxId || sandboxId !== input.admittedSandboxId) return null;
  const allocation = await input.allocation(sandboxId);
  if (!allocation || (allocation.kind !== 'connected' && allocation.kind !== 'disconnected')) {
    return null;
  }
  const { allocationId, connectionId, providerRef, wrapperId } = allocation;
  if (
    allocationId === null ||
    connectionId === null ||
    providerRef === null ||
    wrapperId === null
  ) {
    return null;
  }
  if ((await input.route(sandboxId)) === 'unknown') return null;

  const [latestMetadata, authorization, storedGrant] = await Promise.all([
    input.metadata(),
    input.authorization(),
    input.storage.get<unknown>(RUNTIME_PROXY_GRANT_KEY),
  ]);
  const parsed = runtimeProxyGrantSchema.safeParse(storedGrant);
  if (!parsed.success || latestMetadata?.workspace?.sandboxId !== sandboxId) return null;
  const grant = parsed.data;
  if (
    grant.plane !== 'control' ||
    !sameRuntimeProxyControlBinding(grant, {
      allocationId,
      providerInstanceId: providerRef,
      wrapperInstanceId: wrapperId,
    }) ||
    !runtimeProxyClaimsMatchFence(claims, {
      plane: 'control',
      allocationId,
      connectionId,
      providerInstanceId: providerRef,
      wrapperInstanceId: wrapperId,
    }) ||
    !matchesRuntimeProxyGrantHandle(grant, claims) ||
    authorization?.id !== grant.authorizationId ||
    Date.now() >= claims.exp * 1000
  ) {
    return null;
  }
  return input.denial;
}

const RUNTIME_PROXY_LEASE_MS = 24 * 60 * 60_000;

function tokenExpiry(token: string): number | null {
  const decoded = jwt.decode(token);
  return typeof decoded === 'object' && decoded !== null && typeof decoded.exp === 'number'
    ? decoded.exp * 1000
    : null;
}

function context(metadata: SessionMetadata, fence: RuntimeProxyFence) {
  const kiloSessionId = metadata.auth.kiloSessionId;
  if (!kiloSessionId) return null;
  return {
    sessionId: metadata.identity.sessionId,
    kiloSessionId,
    userId: metadata.identity.userId,
    ...(metadata.identity.orgId ? { orgId: metadata.identity.orgId } : {}),
    fence,
  };
}

function upgradeLegacyGrantToV3(
  grant: RuntimeProxyGrant,
  instanceGeneration: number
): RuntimeProxyGrant {
  return runtimeProxyGrantSchema.parse({
    version: 3,
    plane: 'legacy',
    grantId: grant.grantId,
    authorizationId: grant.authorizationId,
    sessionId: grant.sessionId,
    kiloSessionId: grant.kiloSessionId,
    userId: grant.userId,
    ...(grant.orgId === undefined ? {} : { orgId: grant.orgId }),
    nonce: grant.nonce,
    mode: grant.mode,
    allocationId: grant.allocationId,
    issuedAt: grant.issuedAt,
    leaseExpiresAt: grant.leaseExpiresAt,
    state: 'active',
    instanceGeneration,
  });
}

/**
 * Shared private-DO grant lifecycle. The transport lease outlives individual
 * backing tokens so renewal remains transparent to Kilo, but proxy requests
 * can never lengthen the persisted lease.
 */
export async function issuePersistedRuntimeProxyGrant(input: {
  env: UtsLocalCredentialsEnv;
  ctx?: SecretsExecutionContext;
  storage: Storage;
  metadata: SessionMetadata | null;
  authorization: RuntimeProxyBacking | null;
  fence: RuntimeProxyFence | null;
  token: string | null;
  mode: RuntimeProxyGrant['mode'];
  delegation?: RuntimeDelegationCustody;
  /** The UTS sandbox grant's reserved session key; UTS refuses a handle without it. */
  sandboxSessionKey?: string;
  /** The session's handle issuer, chosen by its runtime kind; defaults to the selected one. */
  issuer?: 'legacy' | 'uts' | null;
  /** The session verified its stored bot reservation: the Worker-signed handle says so. */
  botRuntime?: boolean;
  now?: number;
}): Promise<RuntimeProxyGrantIssuance> {
  const now = input.now ?? Date.now();
  const current = input.metadata && input.fence ? context(input.metadata, input.fence) : null;
  const custody = input.delegation;
  const authorizationId = custody?.proxyAuthorizationId ?? input.authorization?.id;
  const delegationExpiresAt = custody
    ? custody.deadlineSeconds * 1000
    : Date.parse(input.authorization?.delegationExpiresAt ?? '');
  if (!current || !authorizationId || !(delegationExpiresAt > now)) return null;
  if (custody) {
    if (custody.revoked || !delegationMatchesMetadata(custody, input.metadata)) return null;
  } else if (
    input.authorization?.state !== 'active' ||
    !input.token ||
    !((tokenExpiry(input.token) ?? 0) > now)
  )
    return null;
  const issuer =
    input.issuer === undefined
      ? localCredentialIssuer(input.env.RUNTIME_HANDLE_ISSUER)
      : input.issuer;
  if (issuer === null) return null;
  const persistUtsHandle = async (grant: RuntimeProxyGrant, issuedAt: number) => {
    const { allocationId, ...fence } = current.fence;
    if (fence.plane === 'control' && fence.connectionOrdinal === undefined) return null;
    const previousHandle = grant.utsHandle;
    // UTS replaces the stored credential hash as soon as it handles an issue carrying `previous`,
    // even if the response, validation or persistence later fails. Clear the old positive cache
    // entry before sending so no cached verification survives a rotation UTS already committed.
    if (previousHandle !== undefined)
      invalidateUtsRuntimeHandleVerificationCache({ handle: previousHandle });
    let persistedHandle: string | undefined;
    let pending: ReturnType<typeof runtimeProxyGrantSchema.safeParse> | undefined;
    try {
      const answer = await requestUtsLocalCredential(
        input.env,
        UTS_RUNTIME_HANDLE_PATH,
        UTS_RUNTIME_HANDLE_ISSUE_SCOPE,
        {
          binding: {
            grantId: grant.grantId,
            sessionId: grant.sessionId,
            ...(input.sandboxSessionKey === undefined
              ? {}
              : { sandboxSessionKey: input.sandboxSessionKey }),
            kiloSessionId: grant.kiloSessionId,
            authorizationId: grant.authorizationId,
            allocationId,
            nonce: grant.nonce,
            mode: grant.mode,
            fence,
            iat: Math.floor(issuedAt / 1000),
            exp: Math.floor(grant.leaseExpiresAt / 1000),
          },
          ...(previousHandle ? { previous: previousHandle } : {}),
        },
        input.ctx
      );
      if (answer.status === 'denied') return { type: 'denied', reason: 'issuer_refused' } as const;
      if (answer.status === 'unavailable') return null;
      const response = RuntimeHandleIssueResultSchema.safeParse(answer.body);
      if (!response.success) return null;
      const { credential } = response.data;
      const claims = RuntimeHandleClaimsSchema.safeParse(jwt.decode(credential));
      if (!claims.success) return null;
      const leaseExpiresAt = claims.data.exp * 1000;
      const stored = { ...grant, leaseExpiresAt, utsHandle: credential };
      if (
        leaseExpiresAt <= Date.now() ||
        leaseExpiresAt > grant.leaseExpiresAt ||
        !matchesRuntimeProxyGrantHandle(stored, claims.data) ||
        !runtimeProxyClaimsMatchFence(claims.data, current.fence)
      )
        return null;
      pending = runtimeProxyGrantSchema.safeParse(await input.storage.get(RUNTIME_PROXY_GRANT_KEY));
      // A concurrent issuance may have stored a newer handle while UTS was rotating this grant.
      // Whatever this call replaces is now stale at UTS, so clear its verification too.
      if (pending.success && pending.data.utsHandle !== undefined) {
        const pendingHandle = pending.data.utsHandle;
        if (pendingHandle !== credential && pendingHandle !== previousHandle)
          invalidateUtsRuntimeHandleVerificationCache({ handle: pendingHandle });
      }
      if (
        !pending.success ||
        pending.data.grantId !== grant.grantId ||
        !sameRuntimeProxyGrantFence(pending.data, current.fence) ||
        (pending.data.plane === 'control' &&
          current.fence.plane === 'control' &&
          pending.data.connectionId !== current.fence.connectionId)
      )
        return null;
      await input.storage.put(RUNTIME_PROXY_GRANT_KEY, stored);
      persistedHandle = credential;
      return credential;
    } finally {
      // UTS replaces the stored credential hash as soon as it handles an issue carrying
      // `previous`, even when response validation or persistence later fails. Clear
      // `previousHandle` again because a verification that started after the pre-call
      // invalidation could have repopulated the cache while UTS was rotating. On failure, also
      // clear whatever handle is currently stored: a concurrent issuance may have written it
      // while UTS replaced it.
      if (previousHandle !== undefined && previousHandle !== persistedHandle)
        invalidateUtsRuntimeHandleVerificationCache({ handle: previousHandle });
      if (persistedHandle === undefined) {
        let current: unknown;
        try {
          current = await input.storage.get(RUNTIME_PROXY_GRANT_KEY);
        } catch {
          current = undefined;
        }
        if (current !== undefined) pending = runtimeProxyGrantSchema.safeParse(current);
      }
      // A verification may have repopulated the cache while the storage read was pending, so
      // close that race again before returning. On failure, also clear the currently stored
      // handle: a concurrent issuance may have written it while UTS replaced its predecessor.
      if (previousHandle !== undefined && previousHandle !== persistedHandle)
        invalidateUtsRuntimeHandleVerificationCache({ handle: previousHandle });
      const pendingHandle = pending?.success ? pending.data.utsHandle : undefined;
      if (
        pendingHandle !== undefined &&
        pendingHandle !== previousHandle &&
        pendingHandle !== persistedHandle
      )
        invalidateUtsRuntimeHandleVerificationCache({ handle: pendingHandle });
    }
  };
  const existing = await input.storage.get<unknown>(RUNTIME_PROXY_GRANT_KEY);
  const parsedExisting = runtimeProxyGrantSchema.safeParse(existing);
  const existingIssuedAt = parsedExisting.success ? parsedExisting.data.issuedAt : undefined;
  if (
    parsedExisting.success &&
    existingIssuedAt !== undefined &&
    parsedExisting.data.authorizationId === authorizationId &&
    parsedExisting.data.sessionId === current.sessionId &&
    parsedExisting.data.kiloSessionId === current.kiloSessionId &&
    parsedExisting.data.userId === current.userId &&
    parsedExisting.data.orgId === current.orgId &&
    parsedExisting.data.mode === input.mode &&
    parsedExisting.data.leaseExpiresAt > now &&
    parsedExisting.data.leaseExpiresAt <= delegationExpiresAt &&
    sameRuntimeProxyGrantFence(parsedExisting.data, current.fence)
  ) {
    const stored = parsedExisting.data;
    const upgraded =
      stored.plane === 'legacy' && current.fence.plane === 'legacy' && stored.version !== 3
        ? upgradeLegacyGrantToV3(stored, current.fence.instanceGeneration)
        : stored;
    const refreshed: RuntimeProxyGrant =
      upgraded.plane === 'control' &&
      current.fence.plane === 'control' &&
      upgraded.connectionId !== current.fence.connectionId
        ? { ...upgraded, connectionId: current.fence.connectionId }
        : upgraded;
    if (issuer === 'uts') {
      if (refreshed !== stored) await input.storage.put(RUNTIME_PROXY_GRANT_KEY, refreshed);
      return persistUtsHandle(refreshed, existingIssuedAt);
    }
    if (refreshed !== stored) await input.storage.put(RUNTIME_PROXY_GRANT_KEY, refreshed);
    return issueRuntimeCredentialProxyHandle(
      input.env,
      refreshed,
      existingIssuedAt,
      input.ctx,
      input.botRuntime
    );
  }
  const issuedAt = now;
  const { fence, ...identity } = current;
  const grant = createRuntimeProxyGrant({
    authorizationId,
    ...identity,
    ...fence,
    mode: input.mode,
    leaseExpiresAt: Math.min(issuedAt + RUNTIME_PROXY_LEASE_MS, delegationExpiresAt),
    state: 'active',
    issuedAt,
  });
  if (issuer === 'uts') {
    await input.storage.put(RUNTIME_PROXY_GRANT_KEY, grant);
    return persistUtsHandle(grant, issuedAt);
  }
  await input.storage.put(RUNTIME_PROXY_GRANT_KEY, grant);
  return issueRuntimeCredentialProxyHandle(input.env, grant, issuedAt, input.ctx, input.botRuntime);
}

export async function resolvePersistedRuntimeProxyCredential(input: {
  env: UtsLocalCredentialsEnv;
  ctx?: SecretsExecutionContext;
  storage: Storage;
  handle: string;
  metadata: () => Promise<SessionMetadata | null>;
  authorization: () => Promise<RuntimeProxyBacking | null>;
  delegation?: () => Promise<RuntimeDelegationCustody | undefined>;
  inferenceToken?: (custody: RuntimeDelegationCustody) => Promise<string | null>;
  allowUtsInference?: boolean;
  fence: () => Promise<RuntimeProxyFence | null>;
  token: (
    secret: string,
    beforeRenew: () => Promise<boolean>,
    issuer: 'legacy' | 'uts'
  ) => Promise<string | null>;
  /**
   * The token is minted fresh for this request (a C5 sandbox grant destination): the fence is read
   * before it, and the request mints exactly once and reuses that token.
   */
  mintsPerRequest?: boolean;
  /** The session's handle issuer, chosen by its runtime kind; defaults to the selected one. */
  issuer?: 'legacy' | 'uts' | null;
  now?: number;
}): Promise<RuntimeProxyCredential | null> {
  const now = input.now ?? Date.now();
  // Resolve the signing secret before the fence: Secrets Store can yield to external I/O.
  const secret = await readCloudAgentNextSecret(input.env, 'NEXTAUTH_SECRET', input.ctx).catch(
    () => null
  );
  const issuer =
    input.issuer === undefined
      ? localCredentialIssuer(input.env.RUNTIME_HANDLE_ISSUER)
      : input.issuer;
  // A wrapper draining through the issuer flip still presents its unexpired Worker handle, so a
  // UTS-selected session admits a legacy-signed handle until that handle expires.
  const claims =
    issuer === 'uts'
      ? isUtsRuntimeHandle(input.handle)
        ? await verifyRuntimeCredentialProxyHandle(input.env, input.handle, input.ctx)
        : verifyRuntimeCredentialProxyHandleWithSecret(secret, input.handle)
      : issuer === 'legacy'
        ? verifyRuntimeCredentialProxyHandleWithSecret(secret, input.handle)
        : null;
  if (!secret || !claims || !('sessionId' in claims)) {
    logRuntimeProxyRequestFailed({ upstreamAttempted: false, rejectionStage: 'handle' });
    return null;
  }
  // A draining Worker-signed handle carries no UTS grant, so its backing credential follows the
  // admitted mode rather than the session's current issuer preference.
  const admittedIssuer = isUtsRuntimeHandle(input.handle) ? 'uts' : 'legacy';
  const mintsPerRequest = input.mintsPerRequest && admittedIssuer === 'uts';
  const [metadata, authorization, grant, custody] = await Promise.all([
    input.metadata(),
    input.authorization(),
    input.storage.get<unknown>(RUNTIME_PROXY_GRANT_KEY),
    input.delegation?.(),
  ]);
  const reject = (
    stage: RuntimeProxyRejectionStage,
    source: { metadata: SessionMetadata | null; fence: RuntimeProxyFence | null }
  ): null => {
    logRuntimeProxyRequestFailed({
      upstreamAttempted: false,
      rejectionStage: stage,
      sessionId: source.metadata?.identity.sessionId || claims.sessionId,
      kiloSessionId: source.metadata?.auth.kiloSessionId || claims.kiloSessionId,
      allocationId: source.fence?.allocationId ?? null,
      ...(source.fence?.plane === 'control'
        ? {
            wrapperInstanceId: source.fence.wrapperInstanceId,
            connectionId: source.fence.connectionId,
          }
        : {}),
    });
    return null;
  };
  if (!metadata?.auth.kiloSessionId) return reject('context', { metadata, fence: null });
  if (!custody && !authorization) return reject('authorization', { metadata, fence: null });
  const parsedGrant = runtimeProxyGrantSchema.safeParse(grant);
  if (!parsedGrant.success || !matchesRuntimeProxyGrantHandle(parsedGrant.data, claims))
    return reject('grant', { metadata, fence: null });
  if (custody) {
    if (
      !input.allowUtsInference ||
      !input.inferenceToken ||
      custody.revoked ||
      custody.deadlineSeconds * 1000 <= now ||
      !delegationMatchesMetadata(custody, metadata)
    )
      return reject('authorization', { metadata, fence: null });
    const readLiveFence = async () => {
      const fence = await input.fence();
      const [latestCustody, latestMetadata, latestGrant] = await Promise.all([
        input.delegation?.(),
        input.metadata(),
        input.storage.get<unknown>(RUNTIME_PROXY_GRANT_KEY),
      ]);
      const timestamp = Date.now();
      if (
        !fence ||
        latestCustody?.delegation_id !== custody.delegation_id ||
        latestCustody.revoked ||
        latestCustody.deadlineSeconds * 1000 <= timestamp ||
        claims.exp * 1000 <= timestamp ||
        !delegationMatchesMetadata(latestCustody, latestMetadata)
      )
        return null;
      const bound = latestMetadata && context(latestMetadata, fence);
      return bound &&
        matchesRuntimeProxyGrant(latestGrant, claims, {
          ...bound,
          authorizationId: custody.proxyAuthorizationId,
          now: timestamp,
        })
        ? fence
        : null;
    };
    const fence = await readLiveFence();
    if (!fence) return reject('fence', { metadata, fence });
    const token = await input.inferenceToken(custody);
    if (!token) return reject('token', { metadata, fence });
    const latestFence = await readLiveFence();
    if (
      !latestFence ||
      (fence.plane === 'control' &&
        (latestFence.plane !== 'control' || latestFence.connectionId !== fence.connectionId))
    )
      return null;
    return {
      token,
      organizationId: custody.orgId,
      utsInference: true,
      runtimeAuthorization: {
        userId: custody.userId,
        authorizationId: custody.proxyAuthorizationId,
        resourceId: custody.sessionId,
      },
    };
  }
  if (!authorization) return null;

  const readGrantFence = async () => {
    const fence = await input.fence();
    const current = fence ? context(metadata, fence) : null;
    if (!current) return reject('fence', { metadata, fence });
    if (
      !matchesRuntimeProxyGrant(grant, claims, {
        ...current,
        authorizationId: authorization.id,
        now,
      })
    )
      return reject('grant', { metadata, fence });
    return current;
  };
  // Admit against the Sandbox DO after token lookup. Only external renewal needs a preflight fence.
  let grantFence: ReturnType<typeof readGrantFence> | undefined;
  let renewalStarted = false;
  const beforeRenew = async () => {
    const current = await (grantFence ??= readGrantFence());
    renewalStarted = current !== null;
    return renewalStarted;
  };
  const readToken = () => input.token(secret, beforeRenew, admittedIssuer);
  if (mintsPerRequest) {
    grantFence = readGrantFence();
    if (!(await grantFence)) return null;
  }
  const backingToken = await readToken().catch(async (error: unknown) => {
    if (grantFence) throw error;
    grantFence = readGrantFence();
    if (await grantFence) throw error;
    return null;
  });
  const current = await (grantFence ??= readGrantFence());
  if (!current) return null;
  const { fence } = current;
  if (!backingToken) return reject('token', { metadata, fence });
  const resolved = await resolveRuntimeProxyCredential({
    claims,
    grant,
    authorization,
    context: current,
    token: backingToken,
    now,
    renew: mintsPerRequest ? async () => backingToken : async () => (await readToken()) ?? '',
  });
  if (!resolved?.token) return reject('resolve', { metadata, fence });

  const latestFence =
    renewalStarted || mintsPerRequest || 'fence' in claims ? await input.fence() : fence;
  // A per-request mint is used only if the fence it was minted under still holds.
  if (mintsPerRequest && JSON.stringify(latestFence) !== JSON.stringify(fence)) {
    return reject('fence', { metadata, fence: latestFence });
  }
  const [latestMetadata, latestAuthorization, latestGrant] = await Promise.all([
    input.metadata(),
    input.authorization(),
    input.storage.get<unknown>(RUNTIME_PROXY_GRANT_KEY),
  ]);
  const latest = latestMetadata && latestFence ? context(latestMetadata, latestFence) : null;
  const latestNow = Date.now();
  if (
    !latest ||
    !latestAuthorization ||
    latestAuthorization.state !== 'active' ||
    Date.parse(latestAuthorization.delegationExpiresAt) <= latestNow ||
    !matchesRuntimeProxyGrant(latestGrant, claims, {
      ...latest,
      authorizationId: latestAuthorization.id,
      now: latestNow,
    })
  ) {
    const stage: RuntimeProxyRejectionStage = !latestMetadata?.auth.kiloSessionId
      ? 'context'
      : !latestFence
        ? 'fence'
        : !latest
          ? 'context'
          : !latestAuthorization ||
              latestAuthorization.state !== 'active' ||
              Date.parse(latestAuthorization.delegationExpiresAt) <= latestNow
            ? 'authorization'
            : 'grant';
    return reject(stage, { metadata: latestMetadata, fence: latestFence });
  }
  return {
    token: resolved.token,
    ...(latest.orgId ? { organizationId: latest.orgId } : {}),
    runtimeAuthorization: {
      userId: latestAuthorization.userId,
      authorizationId: latestAuthorization.id,
      resourceId: latestAuthorization.resourceId,
    },
  };
}
