import jwt from 'jsonwebtoken';
import { withCallScope } from '@kilocode/worker-utils';
import {
  createRuntimeAuthorization,
  sealRuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import { resolveRuntimeEnvironment } from '@kilocode/worker-utils/runtime-authorization-contract';
import { readCloudAgentNextSecret, secretReadFailure } from '../secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { getWorkspaceStub } from '../control-plane/workspace/workspace-stub.js';
import { logger } from '../logger.js';
import type { Env } from '../types.js';
import { logRuntimeAuthorizationDiagnostic } from './runtime-authorization-diagnostics.js';
import { runtimeAuthorizationLifetime } from './runtime-authorization-lifetime.js';
import type { WorkspaceAuthorityDescription } from '../control-plane/workspace/workspace-do.js';

type WorkspaceStatusCacheEntry = {
  status: WorkspaceAuthorityDescription;
  expiresAt: number;
};

type InFlightWorkspaceRenewal = {
  promise: Promise<void>;
  cancel: () => void;
};

const WORKSPACE_STATUS_CACHE_MAX_ENTRIES = 1024;
const WORKSPACE_STATUS_CACHE_TTL_MS = 60_000;
const WORKSPACE_AUTHORITY_RENEWAL_TIMEOUT_MS = 5_000;

/**
 * Isolate-level cache of workspace authority descriptions, keyed by
 * `ownerId:workspaceSessionId`. It avoids a serial cross-Durable-Object
 * `describe()` RPC on repeated user sends to a workspace that is already
 * active (or terminal). Bounded by entry count (LRU), short TTL, and an active
 * authority's delegation expiry, and explicitly invalidated when a workspace
 * is deleted or a chat recovers its runtime authorization.
 */
const workspaceStatusCache = new Map<string, WorkspaceStatusCacheEntry>();
const inFlightWorkspaceRenewals = new Map<string, InFlightWorkspaceRenewal>();
/**
 * Per-workspace generation token. A renewal writes cache state only while its
 * key still carries the token it captured, so invalidating one workspace never
 * cancels or de-coalesces an unrelated workspace's renewal.
 */
const workspaceCacheGenerations = new Map<string, number>();
let nextWorkspaceCacheGeneration = 0;

function workspaceCacheKey(ownerId: string, workspaceSessionId: string): string {
  return `${ownerId}:${workspaceSessionId}`;
}

function allocateWorkspaceCacheGeneration(key: string): number {
  const generation = ++nextWorkspaceCacheGeneration;
  workspaceCacheGenerations.set(key, generation);
  return generation;
}

function isCurrentWorkspaceRenewal(key: string, generation: number): boolean {
  return workspaceCacheGenerations.get(key) === generation;
}

function forgetWorkspaceCacheGenerationIfUnused(key: string): void {
  if (workspaceStatusCache.has(key) || inFlightWorkspaceRenewals.has(key)) return;
  workspaceCacheGenerations.delete(key);
}

function workspaceStatusCacheTtlMs(env: Env): number {
  const lifetimeMs = (runtimeAuthorizationLifetime(env) as { lifetimeMs?: number }).lifetimeMs;
  return lifetimeMs === undefined
    ? WORKSPACE_STATUS_CACHE_TTL_MS
    : Math.min(WORKSPACE_STATUS_CACHE_TTL_MS, Math.floor(lifetimeMs / 2));
}

function workspaceDelegationDeadlineMs(status: WorkspaceAuthorityDescription): number | null {
  const value = status.delegationExpiresAt;
  if (typeof value !== 'string') return null;
  const deadline = Date.parse(value);
  if (!Number.isFinite(deadline)) return null;
  // Credentials carry whole seconds, matching workspaceAuthorityUnavailableReason.
  return Math.floor(deadline / 1000) * 1000;
}

function workspaceStatusCacheExpiresAt(
  env: Env,
  status: WorkspaceAuthorityDescription,
  now: number
): number {
  const ttlDeadline = now + workspaceStatusCacheTtlMs(env);
  if (status.state !== 'active') return ttlDeadline;
  const delegationDeadline = workspaceDelegationDeadlineMs(status);
  return delegationDeadline === null ? ttlDeadline : Math.min(ttlDeadline, delegationDeadline);
}

function isFreshWorkspaceStatus(status: WorkspaceAuthorityDescription, now: number): boolean {
  if (status.state === 'expired' && status.authorizationId !== null) return false;
  if (status.state !== 'active') return true;
  const delegationDeadline = workspaceDelegationDeadlineMs(status);
  return delegationDeadline === null || delegationDeadline > now;
}

function readFreshWorkspaceStatus(key: string): WorkspaceAuthorityDescription | undefined {
  const entry = workspaceStatusCache.get(key);
  if (entry === undefined) return undefined;
  if (entry.expiresAt <= Date.now()) {
    workspaceStatusCache.delete(key);
    forgetWorkspaceCacheGenerationIfUnused(key);
    return undefined;
  }
  // Refresh insertion order so eviction is least-recently-used.
  workspaceStatusCache.delete(key);
  workspaceStatusCache.set(key, entry);
  return entry.status;
}

function writeWorkspaceStatusCache(
  key: string,
  status: WorkspaceAuthorityDescription,
  env: Env,
  generation: number
): void {
  if (workspaceCacheGenerations.get(key) !== generation) return;
  const now = Date.now();
  const expiresAt = workspaceStatusCacheExpiresAt(env, status, now);
  if (expiresAt <= now) {
    workspaceStatusCache.delete(key);
    return;
  }
  workspaceStatusCache.delete(key);
  workspaceStatusCache.set(key, { status, expiresAt });
  while (workspaceStatusCache.size > WORKSPACE_STATUS_CACHE_MAX_ENTRIES) {
    const oldest = workspaceStatusCache.keys().next().value;
    if (oldest === undefined) break;
    workspaceStatusCache.delete(oldest);
    forgetWorkspaceCacheGenerationIfUnused(oldest);
  }
}

function deleteWorkspaceStatusCacheEntry(key: string, generation: number): void {
  if (workspaceCacheGenerations.get(key) !== generation) return;
  workspaceStatusCache.delete(key);
}

/** Invalidates the cached workspace status for one workspace. */
export function invalidateWorkspaceAuthorityStatus(
  ownerId: string,
  workspaceSessionId: string
): void {
  const key = workspaceCacheKey(ownerId, workspaceSessionId);
  const inFlight = inFlightWorkspaceRenewals.get(key);
  workspaceStatusCache.delete(key);
  inFlightWorkspaceRenewals.delete(key);
  workspaceCacheGenerations.delete(key);
  inFlight?.cancel();
}

/** Invalidates every cached workspace status in this isolate. */
export function invalidateAllWorkspaceAuthorityStatuses(): void {
  const inFlight = [...inFlightWorkspaceRenewals.values()];
  workspaceStatusCache.clear();
  inFlightWorkspaceRenewals.clear();
  workspaceCacheGenerations.clear();
  for (const entry of inFlight) entry.cancel();
}

/**
 * Whether a send carries the owner's own user credential. Delegated runtime
 * tokens, Cloud Agent authority and automation admissions never renew a
 * workspace authority.
 */
function isUserAdmission(claims: unknown): boolean {
  if (claims === null || typeof claims !== 'object') return false;
  const admission: unknown = (claims as Record<string, unknown>).runtimeAdmission;
  return (
    !('cloudAgentAuthority' in claims) &&
    !('runtimeAuthorization' in claims) &&
    typeof admission === 'object' &&
    admission !== null &&
    'source' in admission &&
    admission.source === 'user'
  );
}

/**
 * A user send in any chat of a workspace is the owner re-authorizing that
 * workspace. When its Cloud Agent authority has expired, mint a new
 * delegation from the user's credential, with live owner, organization and
 * device-session checks, and hand it to the workspace. A revoked, deleted or
 * still active authority is left unchanged. MCP is optional, so a failure here
 * never fails the user's send.
 */
export function renewWorkspaceAuthorityForUserSend(input: {
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  authToken: string | undefined;
  /** Already-decoded claims from runtime-authorization preflight, avoiding a second decode. */
  decodedClaims?: unknown;
  workspaceSessionId: string | undefined;
  /** Stops only this caller from waiting; never cancels a shared in-flight renewal. */
  signal?: AbortSignal;
}): Promise<void> {
  const { userId, authToken, workspaceSessionId, signal } = input;
  if (signal?.aborted) return Promise.resolve();
  if (authToken === undefined || workspaceSessionId === undefined) return Promise.resolve();
  const claims = input.decodedClaims !== undefined ? input.decodedClaims : jwt.decode(authToken);
  if (!isUserAdmission(claims)) return Promise.resolve();
  const key = workspaceCacheKey(userId, workspaceSessionId);
  // Admission waits for the renewal commit so prompt delivery sees the renewed
  // authority, including when it refreshes the workspace MCP credential.
  const renewal = scheduleWorkspaceRenewal({ ...input, key });
  return waitForRenewalOrCallerAbort(renewal, signal);
}

function waitForRenewalOrCallerAbort(
  renewal: Promise<void>,
  signal: AbortSignal | undefined
): Promise<void> {
  if (signal === undefined) return renewal;
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    void renewal.then(
      () => {
        cleanup();
        resolve();
      },
      error => {
        cleanup();
        reject(error);
      }
    );
  });
}

function scheduleWorkspaceRenewal(
  input: Parameters<typeof performWorkspaceAuthorityRenewal>[0]
): Promise<void> {
  const now = Date.now();
  const fresh = readFreshWorkspaceStatus(input.key);
  if (fresh !== undefined && isFreshWorkspaceStatus(fresh, now)) {
    return Promise.resolve();
  }
  if (fresh !== undefined) {
    workspaceStatusCache.delete(input.key);
    forgetWorkspaceCacheGenerationIfUnused(input.key);
  }
  const existing = inFlightWorkspaceRenewals.get(input.key);
  if (existing !== undefined) return existing.promise;
  const generation = allocateWorkspaceCacheGeneration(input.key);
  const invalidationController = new AbortController();
  const cancel = () => invalidationController.abort();
  const promise = performWorkspaceAuthorityRenewal(
    input,
    generation,
    invalidationController.signal
  ).finally(() => {
    if (inFlightWorkspaceRenewals.get(input.key)?.cancel === cancel) {
      inFlightWorkspaceRenewals.delete(input.key);
      forgetWorkspaceCacheGenerationIfUnused(input.key);
    }
  });
  inFlightWorkspaceRenewals.set(input.key, { promise, cancel });
  return promise;
}

async function performWorkspaceAuthorityRenewal(
  input: {
    env: Env;
    ctx?: SecretsExecutionContext;
    userId: string;
    authToken: string | undefined;
    workspaceSessionId: string | undefined;
    key: string;
  },
  generation: number,
  invalidationSignal: AbortSignal
): Promise<void> {
  const { env, ctx, userId, authToken, workspaceSessionId, key } = input;
  if (authToken === undefined || workspaceSessionId === undefined) return;
  const stub = () => getWorkspaceStub(env, userId, workspaceSessionId);
  try {
    await withCallScope(
      {
        deadlineAt: Date.now() + WORKSPACE_AUTHORITY_RENEWAL_TIMEOUT_MS,
        signal: invalidationSignal,
      },
      async signal => {
        const isCancelled = () => signal.aborted || !isCurrentWorkspaceRenewal(key, generation);
        const status = await stub().describe();
        if (isCancelled()) return;
        if (status.state !== 'expired') {
          writeWorkspaceStatusCache(key, status, env, generation);
          return;
        }
        if (status.authorizationId === null) return;
        deleteWorkspaceStatusCacheEntry(key, generation);
        const expectedAuthorizationId = status.authorizationId;
        let secret: string;
        try {
          secret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx);
        } catch (error) {
          if (isCancelled()) return;
          deleteWorkspaceStatusCacheEntry(key, generation);
          const failure = secretReadFailure(error);
          logger
            .withFields({
              workspaceSessionId,
              secretReason: failure?.reason ?? 'unclassified',
              retryable: failure?.retryable ?? false,
              error: error instanceof Error ? error.name : 'unknown',
            })
            .warn('Workspace Cloud Agent authority renewal signing secret unavailable');
          return;
        }
        if (isCancelled()) return;
        if (!secret) {
          deleteWorkspaceStatusCacheEntry(key, generation);
          logger
            .withFields({
              workspaceSessionId,
              secretReason: 'empty',
              retryable: false,
              error: 'EmptySecret',
            })
            .warn('Workspace Cloud Agent authority renewal signing secret unavailable');
          return;
        }
        const created = await createRuntimeAuthorization({
          token: authToken,
          secret,
          connectionString: env.HYPERDRIVE.connectionString,
          resourceKind: 'cloud-agent-next',
          resourceId: workspaceSessionId,
          environment: resolveRuntimeEnvironment(env.ENVIRONMENT),
          ...runtimeAuthorizationLifetime(env),
          audienceMode: 'per-destination',
          ...(status.organizationId === null ? {} : { organizationId: status.organizationId }),
          onAdmissionRejected: reason =>
            logRuntimeAuthorizationDiagnostic(workspaceSessionId, 'admission', reason),
          onBindingRejected: reason =>
            logRuntimeAuthorizationDiagnostic(workspaceSessionId, 'workspace_authority', reason),
        });
        if (isCancelled()) return;
        const runtimeAuthorizationSeal = await sealRuntimeAuthorization(
          created.authorization,
          secret
        );
        if (isCancelled()) return;
        const result = await stub().reauthorize({
          expectedAuthorizationId,
          runtimeAuthorizationSeal,
        });
        if (isCancelled()) return;
        if (result.status === 'renewed') {
          writeWorkspaceStatusCache(
            key,
            {
              ...status,
              state: 'active',
              authorizationId: created.authorization.id,
              delegationExpiresAt: created.authorization.delegationExpiresAt,
            },
            env,
            generation
          );
        } else if (result.status !== 'not-needed') {
          deleteWorkspaceStatusCacheEntry(key, generation);
          logger
            .withFields({ workspaceSessionId, status: result.status })
            .warn('Workspace Cloud Agent authority renewal refused');
        } else {
          deleteWorkspaceStatusCacheEntry(key, generation);
        }
      }
    );
  } catch (error) {
    if (invalidationSignal.aborted) return;
    deleteWorkspaceStatusCacheEntry(key, generation);
    logger
      .withFields({
        workspaceSessionId,
        error: error instanceof Error ? error.name : 'unknown',
      })
      .warn('Workspace Cloud Agent authority renewal unavailable');
  }
}
