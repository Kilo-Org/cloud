import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  PreviewSessionClaimsSchema,
  PreviewSessionIssueResultSchema,
  PreviewSessionOwnerSchema,
  PreviewParentSessionSchema,
  UTS_PREVIEW_PARENT_ISSUED_AT_HEADER,
  UTS_PREVIEW_PARENT_SID_HEADER,
  UTS_PREVIEW_SESSION_ISSUE_SCOPE,
  UTS_PREVIEW_SESSION_PATH,
  UTS_PREVIEW_SESSION_VERIFY_PATH,
  UTS_PREVIEW_SESSION_VERIFY_SCOPE,
} from '@kilocode/uts-contracts';
import type { PreviewEntryClaims } from '../auth.js';
import type { PreviewProviderCoordinates } from '../control-plane/sandbox/preview-target.js';
import type { Env } from '../types.js';
import type { UtsSocketRecord } from '../uts-socket-revocation.js';
import { requestUtsLocalCredential } from '../uts-local-credentials.js';
import { previewTargetId, type PreviewHostMatch } from './host.js';

type Answer<T> = { status: 'ok'; value: T } | { status: 'denied' | 'unavailable' };

/**
 * Positive UTS preview-session verifications are cached briefly to coalesce
 * bursts of HTTP requests for the same credential/host/target. WebSocket
 * upgrades bypass the cache (`bypassCache`) so they always hit the live UTS
 * endpoint, and any live denial evicts the cached key so a revoked credential
 * cannot keep authorizing HTTP requests through the remaining TTL window.
 */
export const UTS_PREVIEW_SESSION_VERIFY_TTL_MS = 2_000;
/** Above the longest legitimate STS mint plus UTS fetch, so a cancelled caller cannot leak. */
export const UTS_PREVIEW_SESSION_VERIFY_INFLIGHT_TTL_MS = 20_000;
export const UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES = 256;

export type VerifyUtsPreviewSessionOptions = { bypassCache?: boolean };

export async function inspectUtsPreviewEntry(
  env: Env,
  match: PreviewHostMatch,
  ticket: string,
  ctx?: SecretsExecutionContext
): Promise<Answer<PreviewEntryClaims>> {
  const targetId = previewTargetId(match);
  if (targetId === null) return { status: 'denied' };
  const result = await requestUtsLocalCredential(
    env,
    UTS_PREVIEW_SESSION_PATH,
    UTS_PREVIEW_SESSION_ISSUE_SCOPE,
    { ticket, target: { targetId, port: match.port } },
    ctx
  );
  if (result.status === 'unconfirmed') return { status: 'unavailable' };
  if (result.status !== 'ok') return result;
  const owner = PreviewSessionOwnerSchema.safeParse(result.body);
  if (!owner.success) return { status: 'unavailable' };
  return {
    status: 'ok',
    value: {
      ...(match.worktreeId !== undefined
        ? { worktreeId: match.worktreeId }
        : { cloudAgentSessionId: match.cloudAgentSessionId }),
      port: match.port,
      ...owner.data,
    },
  };
}

export async function issueUtsPreviewSession(
  env: Env,
  ticket: string,
  host: string,
  claims: PreviewEntryClaims,
  coordinates: PreviewProviderCoordinates,
  ctx?: SecretsExecutionContext
) {
  const targetId = previewTargetId(claims);
  if (targetId === null) return { status: 'denied' } as const;
  const { provider, logicalSandboxId, allocationRef } = coordinates;
  const result = await requestUtsLocalCredential(
    env,
    UTS_PREVIEW_SESSION_PATH,
    UTS_PREVIEW_SESSION_ISSUE_SCOPE,
    {
      ticket,
      binding: { targetId, host, port: claims.port, provider, logicalSandboxId, allocationRef },
    },
    ctx
  );
  if (result.status === 'unavailable' && result.dispatched) return { status: 'reopen' } as const;
  if (result.status === 'unconfirmed') return { status: 'unavailable' } as const;
  if (result.status !== 'ok') return result;
  const parsed = PreviewSessionIssueResultSchema.safeParse(result.body);
  return parsed.success
    ? ({ status: 'ok', value: parsed.data } as const)
    : ({ status: 'reopen' } as const);
}

type BoundPreviewClaims = PreviewEntryClaims &
  Pick<PreviewProviderCoordinates, 'logicalSandboxId' | 'allocationRef'> & {
    provider: string;
    /** Verified credential expiry, Unix seconds. */
    expiresAt: number;
    parentSession?: UtsSocketRecord;
  };

type OkVerification = Extract<Answer<BoundPreviewClaims>, { status: 'ok' }>;

type CachedVerification = {
  answer: OkVerification;
  targetId: string | null;
  expiresAtMs: number;
  globalEpoch: number;
  targetEpoch: number;
};

type InflightVerification = {
  promise: Promise<Answer<BoundPreviewClaims>>;
  targetId: string | null;
  globalEpoch: number;
  targetEpoch: number;
  expiresAtMs: number;
  isInvalidated: () => boolean;
  markInvalidated: () => void;
};

const verificationCache = new Map<string, CachedVerification>();
/**
 * In-flight verification promises are scoped to the invocation context that started them:
 * Cloudflare Workers reject awaiting another request's I/O promise, so coalescing must never
 * cross execution contexts. Callers without a context share a bounded default registry for
 * backward compatibility.
 *
 * Non-empty context registries are tracked so invalidation can reach them. Each registry and
 * the tracked set are bounded, with expired-entry pruning and oldest-entry eviction, so hung
 * promises cannot grow memory without bound.
 */
const verificationInflightDefault = new Map<string, InflightVerification>();
const verificationInflightByContext = new WeakMap<
  SecretsExecutionContext,
  Map<string, InflightVerification>
>();
const verificationInflightContexts = new Set<Map<string, InflightVerification>>();
let verificationGlobalEpoch = 0;
let verificationUntargetedEpoch = 0;
const verificationTargetEpochs = new Map<string, number>();

function verificationTargetEpoch(targetId: string | null): number {
  return targetId === null
    ? verificationUntargetedEpoch
    : (verificationTargetEpochs.get(targetId) ?? 0);
}

function verificationInflightRegistry(
  ctx: SecretsExecutionContext | undefined
): Map<string, InflightVerification> {
  if (ctx === undefined) return verificationInflightDefault;
  let registry = verificationInflightByContext.get(ctx);
  if (registry === undefined) {
    registry = new Map();
    verificationInflightByContext.set(ctx, registry);
  }
  return registry;
}

function detachEmptyInflightRegistry(registry: Map<string, InflightVerification>): void {
  if (registry.size === 0) verificationInflightContexts.delete(registry);
}

function forEachInflightRegistry(
  visit: (registry: Map<string, InflightVerification>) => void
): void {
  visit(verificationInflightDefault);
  for (const registry of verificationInflightContexts) visit(registry);
}

function inflightVerificationValid(entry: InflightVerification, now: number): boolean {
  return (
    !entry.isInvalidated() &&
    entry.expiresAtMs > now &&
    entry.globalEpoch === verificationGlobalEpoch &&
    entry.targetEpoch === verificationTargetEpoch(entry.targetId)
  );
}

function pruneInflightRegistry(registry: Map<string, InflightVerification>, now: number): void {
  for (const [key, entry] of registry) {
    if (!inflightVerificationValid(entry, now)) {
      entry.markInvalidated();
      registry.delete(key);
    }
  }
  detachEmptyInflightRegistry(registry);
}

function pruneActiveInflightContexts(now: number): void {
  for (const registry of verificationInflightContexts) pruneInflightRegistry(registry, now);
}

function clearInflightVerifications(): void {
  forEachInflightRegistry(registry => {
    for (const entry of registry.values()) entry.markInvalidated();
    registry.clear();
  });
  verificationInflightContexts.clear();
}

function evictInflightVerification(key: string): void {
  forEachInflightRegistry(registry => {
    const entry = registry.get(key);
    if (entry === undefined) return;
    entry.markInvalidated();
    registry.delete(key);
    detachEmptyInflightRegistry(registry);
  });
}

function invalidateTargetedInflightVerifications(targetId: string): void {
  forEachInflightRegistry(registry => {
    for (const [key, entry] of registry) {
      if (entry.targetId === null || entry.targetId === targetId) {
        entry.markInvalidated();
        registry.delete(key);
      }
    }
    detachEmptyInflightRegistry(registry);
  });
}

function evictOldestInflightContext(): void {
  const oldest = verificationInflightContexts.values().next().value;
  if (oldest === undefined) return;
  for (const entry of oldest.values()) entry.markInvalidated();
  oldest.clear();
  verificationInflightContexts.delete(oldest);
}

function trackInflightVerification(
  scoped: boolean,
  registry: Map<string, InflightVerification>,
  key: string,
  entry: InflightVerification,
  now: number
): void {
  pruneInflightRegistry(registry, now);
  if (scoped && !verificationInflightContexts.has(registry)) {
    if (verificationInflightContexts.size >= UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES) {
      pruneActiveInflightContexts(now);
      while (verificationInflightContexts.size >= UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES) {
        evictOldestInflightContext();
      }
    }
    verificationInflightContexts.add(registry);
  }
  while (registry.size >= UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES) {
    const oldestKey = registry.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = registry.get(oldestKey);
    if (oldest !== undefined) oldest.markInvalidated();
    registry.delete(oldestKey);
  }
  registry.set(key, entry);
}

/**
 * Drops cached UTS preview-session verifications. Bumping epochs also blocks any
 * already-in-flight verification from writing stale data back into the cache.
 */
export function invalidateUtsPreviewSessionCache(targetId?: string): void {
  if (targetId === undefined) {
    verificationGlobalEpoch += 1;
    verificationTargetEpochs.clear();
    verificationCache.clear();
    clearInflightVerifications();
    return;
  }
  if (
    !verificationTargetEpochs.has(targetId) &&
    verificationTargetEpochs.size >= UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES
  ) {
    verificationGlobalEpoch += 1;
    verificationTargetEpochs.clear();
    verificationCache.clear();
    clearInflightVerifications();
  }
  verificationTargetEpochs.set(targetId, verificationTargetEpoch(targetId) + 1);
  // An entry that cannot be attributed to a target must not survive a targeted
  // invalidation: it may belong to the invalidated target.
  verificationUntargetedEpoch += 1;
  for (const [key, entry] of verificationCache) {
    if (entry.targetId === null || entry.targetId === targetId) verificationCache.delete(key);
  }
  invalidateTargetedInflightVerifications(targetId);
}

function verificationKey(
  env: Env,
  credential: string,
  host: string,
  match: PreviewHostMatch,
  live = false
): string {
  return JSON.stringify({
    environment: env.ENVIRONMENT ?? null,
    credential,
    host,
    targetId: previewTargetId(match),
    port: match.port,
    kind: match.worktreeId !== undefined ? 'worktree' : 'session',
    ...(live ? { live: true } : {}),
  });
}

function cachedVerificationValid(entry: CachedVerification, now: number): boolean {
  return (
    entry.expiresAtMs > now &&
    entry.globalEpoch === verificationGlobalEpoch &&
    entry.targetEpoch === verificationTargetEpoch(entry.targetId)
  );
}

function readCachedVerification(key: string, now: number): OkVerification | undefined {
  const entry = verificationCache.get(key);
  if (entry === undefined) return undefined;
  if (!cachedVerificationValid(entry, now)) {
    verificationCache.delete(key);
    return undefined;
  }
  // Refresh the LRU position.
  verificationCache.delete(key);
  verificationCache.set(key, entry);
  return entry.answer;
}

function evictCachedVerification(key: string): void {
  verificationCache.delete(key);
  evictInflightVerification(key);
}

function writeCachedVerification(
  key: string,
  targetId: string | null,
  answer: OkVerification,
  captured: { globalEpoch: number; targetEpoch: number }
): void {
  if (
    captured.globalEpoch !== verificationGlobalEpoch ||
    captured.targetEpoch !== verificationTargetEpoch(targetId)
  ) {
    return;
  }
  const now = Date.now();
  const expiry = Math.min(now + UTS_PREVIEW_SESSION_VERIFY_TTL_MS, answer.value.expiresAt * 1000);
  if (expiry <= now) return;
  for (const [cachedKey, entry] of verificationCache) {
    if (!cachedVerificationValid(entry, now)) verificationCache.delete(cachedKey);
  }
  verificationCache.delete(key);
  while (verificationCache.size >= UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES) {
    const oldest = verificationCache.keys().next().value;
    if (oldest === undefined) break;
    verificationCache.delete(oldest);
  }
  verificationCache.set(key, {
    answer,
    targetId,
    expiresAtMs: expiry,
    ...captured,
  });
}

async function verifyUtsPreviewSessionLive(
  env: Env,
  credential: string,
  host: string,
  match: PreviewHostMatch,
  ctx?: SecretsExecutionContext
): Promise<Answer<BoundPreviewClaims>> {
  const result = await requestUtsLocalCredential(
    env,
    UTS_PREVIEW_SESSION_VERIFY_PATH,
    UTS_PREVIEW_SESSION_VERIFY_SCOPE,
    { credential, host },
    ctx
  );
  if (result.status === 'unconfirmed') return { status: 'unavailable' };
  if (result.status !== 'ok') return result;
  const parsed = PreviewSessionClaimsSchema.safeParse(result.body);
  if (!parsed.success) return { status: 'unavailable' };
  const { userId, organizationId, targetId, port, provider, logicalSandboxId, allocationRef } =
    parsed.data;
  if (
    parsed.data.host !== host ||
    targetId !== previewTargetId(match) ||
    port !== match.port ||
    parsed.data.expiresAt * 1000 <= Date.now()
  ) {
    return { status: 'denied' };
  }
  const sid = result.headers?.get(UTS_PREVIEW_PARENT_SID_HEADER) ?? null;
  const issuedAt = result.headers?.get(UTS_PREVIEW_PARENT_ISSUED_AT_HEADER) ?? null;
  const parent =
    sid === null && issuedAt === null
      ? undefined
      : PreviewParentSessionSchema.safeParse({ sub: userId, sid, issuedAt: Number(issuedAt) });
  if (parent?.success === false) return { status: 'unavailable' };
  return {
    status: 'ok',
    value: {
      ...(match.worktreeId !== undefined
        ? { worktreeId: match.worktreeId }
        : { cloudAgentSessionId: match.cloudAgentSessionId }),
      userId,
      ...(organizationId === undefined ? {} : { organizationId }),
      port,
      provider,
      logicalSandboxId,
      allocationRef,
      expiresAt: parsed.data.expiresAt,
      parentSession: parent?.success ? parent.data : undefined,
    },
  };
}

export async function verifyUtsPreviewSession(
  env: Env,
  credential: string,
  host: string,
  match: PreviewHostMatch,
  ctx?: SecretsExecutionContext,
  options?: VerifyUtsPreviewSessionOptions
): Promise<Answer<BoundPreviewClaims>> {
  const bypassCache = options?.bypassCache === true;
  const key = verificationKey(env, credential, host, match);
  const now = Date.now();
  if (!bypassCache) {
    const cached = readCachedVerification(key, now);
    if (cached !== undefined) return cached;
  }
  // Live rechecks coalesce with other live rechecks for the same key, but stay separate from
  // cacheable requests so a live recheck cannot inherit an older in-flight answer.
  const inflightKey = bypassCache ? verificationKey(env, credential, host, match, true) : key;
  const registry = verificationInflightRegistry(ctx);
  const existing = registry.get(inflightKey);
  if (existing !== undefined) {
    if (inflightVerificationValid(existing, now)) return existing.promise;
    existing.markInvalidated();
    registry.delete(inflightKey);
    detachEmptyInflightRegistry(registry);
  }
  const targetId = previewTargetId(match);
  const captured = {
    globalEpoch: verificationGlobalEpoch,
    targetEpoch: verificationTargetEpoch(targetId),
  };
  const expiresAtMs = now + UTS_PREVIEW_SESSION_VERIFY_INFLIGHT_TTL_MS;
  let created = verifyUtsPreviewSessionLive(env, credential, host, match, ctx);
  const invalidation = { invalidated: false };
  if (bypassCache) {
    created = created.then(result => {
      if (result.status === 'denied') evictCachedVerification(key);
      return result;
    });
  } else {
    created = created.then(result => {
      if (result.status === 'ok') {
        if (!invalidation.invalidated && Date.now() < expiresAtMs) {
          writeCachedVerification(key, targetId, result, captured);
        }
      } else if (result.status === 'denied') {
        evictCachedVerification(key);
      }
      return result;
    });
  }
  const entry: InflightVerification = {
    promise: created,
    targetId,
    ...captured,
    expiresAtMs,
    isInvalidated: () => invalidation.invalidated,
    markInvalidated: () => {
      invalidation.invalidated = true;
    },
  };
  trackInflightVerification(ctx !== undefined, registry, inflightKey, entry, now);
  created
    .finally(() => {
      if (registry.get(inflightKey) === entry) {
        registry.delete(inflightKey);
        detachEmptyInflightRegistry(registry);
      }
    })
    .catch(() => {});
  return created;
}
